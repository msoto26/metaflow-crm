const express = require('express');
const cors = require('cors');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || 'metaflow_2026';
const META_TOKEN = process.env.META_ACCESS_TOKEN;
const PHONE_ID = process.env.META_PHONE_ID;

async function sendWhatsAppPayload(cleanPhone, payload) {
  const response = await fetch(`https://graph.facebook.com/v21.0/${PHONE_ID}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${META_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const data = await response.json();
  return { ok: response.ok, data };
}

// 1. Verificación Webhook de Meta
app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === VERIFY_TOKEN) {
    console.log('Webhook verificado correctamente');
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

// 2. Recibir mensajes reales de WhatsApp
app.post('/webhook', async (req, res) => {
  try {
    console.log('POST /webhook recibido:', JSON.stringify(req.body));

    const changes = req.body.entry?.[0]?.changes?.[0]?.value;
    const msg = changes?.messages?.[0];

    if (msg && msg.type === 'text' && msg.from) {
      const rawDigits = String(msg.from).replace(/[^0-9]/g, '');
      const phoneWithPlus = '+' + rawDigits;
      const name = changes.contacts?.[0]?.profile?.name || phoneWithPlus;
      const text = msg.text.body;
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();

      console.log('Mensaje entrante de:', phoneWithPlus, 'Texto:', text);

      let { data: leadsFound, error: findErr } = await supabase
        .from('leads')
        .select('*')
        .in('phone', [phoneWithPlus, rawDigits]);

      if (findErr) {
        console.error('Error buscando lead en Supabase:', findErr);
      }

      let lead = leadsFound && leadsFound.length > 0 ? leadsFound[0] : null;

      if (!lead) {
        const newLead = {
          id: 'lead_' + nowMs,
          name,
          phone: phoneWithPlus,
          channel: 'whatsapp',
          stage: 'nuevo',
          value: 0,
          unread: true,
          last_incoming_at: nowMs
        };

        const { data: inserted, error: insertErr } = await supabase
          .from('leads')
          .insert(newLead)
          .select()
          .single();

        if (insertErr) {
          console.error('Error insertando nuevo lead en Supabase:', insertErr);
          return res.sendStatus(200);
        }
        lead = inserted;
        console.log('Lead creado:', lead.id);
      } else {
        const { error: updErr } = await supabase
          .from('leads')
          .update({
            name,
            unread: true,
            last_incoming_at: nowMs
          })
          .eq('id', lead.id);

        if (updErr) {
          console.error('Error actualizando lead:', updErr);
        }
      }

      const { error: msgErr } = await supabase
        .from('messages')
        .insert({
          lead_id: lead.id,
          sender: 'client',
          text,
          created_at: nowIso
        });

      if (msgErr) {
        console.error('Error guardando mensaje entrante en Supabase:', msgErr);
      } else {
        console.log('Mensaje entrante guardado en Supabase para lead:', lead.id);
      }
    } else {
      console.log('Evento en /webhook sin mensaje de texto (puede ser estado delivery/read u otro evento)');
    }

    res.sendStatus(200);
  } catch (err) {
    console.error('Error crítico en POST /webhook:', err);
    res.sendStatus(200);
  }
});

// 2.1 Marcar conversación como leída al abrirla en el CRM
app.post('/api/leads/:id/read', async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabase
      .from('leads')
      .update({ unread: false })
      .eq('id', id)
      .select()
      .single();

    if (error) {
      console.error('Error marcando lead como leído:', error);
      return res.status(400).json({ error });
    }

    res.json({ success: true, lead: data });
  } catch (err) {
    console.error('Error en POST /api/leads/:id/read:', err);
    res.status(500).json({ error: err.message });
  }
});

// 3. API para que el CRM cargue datos de Supabase
app.get('/api/data', async (req, res) => {
  const { data: leads, error: leadsErr } = await supabase
    .from('leads')
    .select('*')
    .order('created_at', { ascending: false });

  const { data: messages, error: msgsErr } = await supabase
    .from('messages')
    .select('*')
    .order('timestamp', { ascending: true });

  if (leadsErr) console.error('Error GET /api/data leads:', leadsErr);
  if (msgsErr) console.error('Error GET /api/data messages:', msgsErr);

  res.json({ leads: leads || [], messages: messages || [] });
});

// 4. API para crear o actualizar leads
app.post('/api/leads', async (req, res) => {
  const lead = req.body;
  const { error } = await supabase.from('leads').upsert(lead);
  if (error) return res.status(400).json({ error });
  res.json({ success: true });
});

// 5. Enviar mensaje real hacia WhatsApp Cloud API (texto o plantilla hello_world)
app.post('/api/send', async (req, res) => {
  const { lead_id, phone, text, useTemplate, templateName, languageCode } = req.body;
  try {
    const tplName = templateName || 'hello_world';
    const langCode = languageCode || 'en_US';

    if (!useTemplate && (!text || !text.trim())) {
      return res.status(400).json({ error: 'El mensaje no puede estar vacío' });
    }

    let targetPhone = phone || '';
    let cleanPhone = String(targetPhone).replace(/[^0-9]/g, '');

    if (!cleanPhone && lead_id) {
      const { data: leadRow } = await supabase
        .from('leads')
        .select('phone')
        .eq('id', lead_id)
        .single();
      if (leadRow?.phone) {
        cleanPhone = String(leadRow.phone).replace(/[^0-9]/g, '');
      }
    }

    if (!cleanPhone) {
      return res.status(400).json({
        error: 'El contacto no tiene un número de teléfono válido (revisa que no diga +undefined en Supabase)'
      });
    }

    if (!META_TOKEN || !PHONE_ID) {
      return res.status(400).json({
        error: 'Faltan META_ACCESS_TOKEN o META_PHONE_ID en las variables de entorno'
      });
    }

    const templatePayload = {
      messaging_product: 'whatsapp',
      to: cleanPhone,
      type: 'template',
      template: {
        name: tplName,
        language: { code: langCode }
      }
    };

    const textPayload = {
      messaging_product: 'whatsapp',
      to: cleanPhone,
      type: 'text',
      text: { body: text }
    };

    let result;
    let storedText = text;
    let usedFallbackTemplate = false;

    if (useTemplate) {
      console.log('Enviando plantilla', tplName, 'a:', cleanPhone);
      result = await sendWhatsAppPayload(cleanPhone, templatePayload);
      storedText = `[Plantilla: ${tplName}]`;
    } else {
      console.log('Enviando mensaje de texto a:', cleanPhone, 'desde PHONE_ID:', PHONE_ID);
      result = await sendWhatsAppPayload(cleanPhone, textPayload);

      // Si Meta rechaza por ventana de 24h (131047), reintenta automáticamente con plantilla hello_world
      if (!result.ok && result.data?.error?.code === 131047) {
        console.log('Ventana de 24h cerrada (131047). Reintentando con plantilla', tplName);
        result = await sendWhatsAppPayload(cleanPhone, templatePayload);
        storedText = `[Plantilla ${tplName} - fuera de 24h] ${text}`;
        usedFallbackTemplate = true;
      }
    }

    if (!result.ok) {
      console.error('Error de Meta API al enviar:', JSON.stringify(result.data));
      return res.status(400).json({
        error: result.data.error?.message || 'Error en Meta API',
        details: result.data
      });
    }

    if (lead_id) {
      const { error: insertMsgErr } = await supabase
        .from('messages')
        .insert({ lead_id, sender: 'agent', text: storedText });

      if (insertMsgErr) {
        console.error('Error guardando mensaje saliente en Supabase:', insertMsgErr);
      }
    }

    res.json({
      success: true,
      usedFallbackTemplate,
      meta: result.data
    });
  } catch (err) {
    console.error('Error en POST /api/send:', err);
    res.status(500).json({ error: err.message });
  }
});

app.listen(process.env.PORT || 3000, () => console.log('MetaFlow CRM activo'));
