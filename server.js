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

// 1. Verificación Webhook de Meta
app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === VERIFY_TOKEN) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

// 2. Recibir mensajes reales de WhatsApp
app.post('/webhook', async (req, res) => {
  try {
    const changes = req.body.entry?.[0]?.changes?.[0]?.value;
    const msg = changes?.messages?.[0];

    if (msg && msg.type === 'text' && msg.from) {
      const phone = '+' + String(msg.from).replace(/[^0-9]/g, '');
      const name = changes.contacts?.[0]?.profile?.name || phone;
      const text = msg.text.body;

      let { data: lead } = await supabase.from('leads').select('*').eq('phone', phone).single();
      if (!lead) {
        const newLead = {
          id: 'lead_' + Date.now(),
          name,
          phone,
          channel: 'whatsapp',
          stage: 'nuevo',
          value: 0,
          last_incoming_at: Date.now()
        };
        const { data: inserted, error: insertErr } = await supabase
          .from('leads')
          .insert(newLead)
          .select()
          .single();
        lead = insertErr ? newLead : inserted;
      } else {
        await supabase
          .from('leads')
          .update({ last_incoming_at: Date.now(), name })
          .eq('id', lead.id);
      }

      await supabase.from('messages').insert({
        lead_id: lead.id,
        sender: 'client',
        text
      });
    }
    res.sendStatus(200);
  } catch (err) {
    console.error('Error webhook:', err);
    res.sendStatus(200);
  }
});

// 3. API para que el CRM cargue datos de Supabase
app.get('/api/data', async (req, res) => {
  const { data: leads } = await supabase.from('leads').select('*').order('created_at', { ascending: false });
  const { data: messages } = await supabase.from('messages').select('*').order('timestamp', { ascending: true });
  res.json({ leads: leads || [], messages: messages || [] });
});

// 4. API para crear o actualizar leads
app.post('/api/leads', async (req, res) => {
  const lead = req.body;
  const { error } = await supabase.from('leads').upsert(lead);
  if (error) return res.status(400).json({ error });
  res.json({ success: true });
});

// 5. Enviar mensaje real hacia WhatsApp Cloud API
app.post('/api/send', async (req, res) => {
  const { lead_id, phone, text } = req.body;
  try {
    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'El mensaje no puede estar vacío' });
    }

    let targetPhone = phone || '';
    let cleanPhone = String(targetPhone).replace(/[^0-9]/g, '');

    // Si el teléfono viene vacío o corrupto (como "+undefined"), intentamos obtenerlo del lead en Supabase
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

    const response = await fetch(`https://graph.facebook.com/v21.0/${PHONE_ID}/messages`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${META_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: cleanPhone,
        type: 'text',
        text: { body: text }
      })
    });

    const data = await response.json();
    if (!response.ok) {
      return res.status(400).json({ error: data.error?.message || 'Error en Meta API' });
    }

    await supabase.from('messages').insert({ lead_id, sender: 'agent', text });
    res.json({ success: true, meta: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(process.env.PORT || 3000, () => console.log('MetaFlow CRM activo'));
