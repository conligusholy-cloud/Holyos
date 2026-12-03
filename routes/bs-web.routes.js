// HolyOS — Poptávky z webu výroby (bestseries.cz → formulář „Poptejte Prádlomat").
// Web (web-vyroba/server.js) přepošle formulář sem na veřejné API; poptávky se ukládají do AppSetting
// `bsweb_inquiries` (pole, nejnovější první) a správa je v HolyOS → Soukromé → Poptávky webu.
// Nová poptávka = push do Velína + zvonek (stejní příjemci jako Compounder: Jan + Tomáš).
'use strict';

const express = require('express');
const crypto = require('crypto');
const { prisma } = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const { getSetting, setSetting } = require('../services/settings');

const KEY = 'bsweb_inquiries';
const STATUSES = ['new', 'contacted', 'offer', 'won', 'lost', 'spam'];
const MODELS = ['MINI', 'FLEX', 'MAX', 'Nevím, poraďte mi'];
const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

async function load() { const v = await getSetting(KEY, { type: 'json', defaultValue: [] }).catch(() => []); return Array.isArray(v) ? v : []; }
async function save(list, userId) { await setSetting(KEY, list.slice(0, 5000), { type: 'json', description: 'Poptávky z webu výroby bestseries.cz', scope: 'bsweb', userId }); }

// ── Veřejné API (bez přihlášení): POST /api/public/bs-web/inquiry ──
const publicRouter = express.Router();
const hits = new Map();
function limited(ip) { const now = Date.now(), a = (hits.get(ip) || []).filter((t) => now - t < 3600e3); a.push(now); hits.set(ip, a); if (hits.size > 5000) hits.clear(); return a.length > 8; }
publicRouter.post('/inquiry', express.json({ limit: '20kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    if (b.website) return res.json({ ok: true }); // honeypot (roboti)
    const ip = s(b.ip || req.headers['x-forwarded-for'] || req.ip, 80).split(',')[0].trim();
    if (limited(ip)) return res.status(429).json({ ok: false, error: 'Příliš mnoho poptávek, zkuste to prosím později.' });
    const name = s(b.name, 160), email = s(b.email, 160).toLowerCase(), phone = s(b.phone, 40);
    if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return res.status(400).json({ ok: false, error: 'Vyplňte jméno a platný e-mail.' });
    const qty = Math.max(1, Math.min(999, parseInt(b.qty, 10) || 1));
    const model = MODELS.includes(b.model) ? b.model : s(b.model, 40) || null;
    const now = new Date().toISOString();
    const rec = { id: 'w' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), created_at: now, updated_at: now, status: 'new',
      name, email, phone: phone || null, model, qty, message: s(b.message, 3000) || null,
      source: s(b.source, 120) || 'bestseries.cz', page: s(b.page, 300) || null, utm: b.utm && typeof b.utm === 'object' ? Object.fromEntries(Object.entries(b.utm).slice(0, 10).map(([k, v]) => [s(k, 40), s(v, 200)])) : null,
      ip, ua: s(b.ua || req.headers['user-agent'], 300) || null, note: '', log: [{ at: now, text: 'Poptávka přijata z webu' }] };
    const list = await load(); list.unshift(rec); await save(list);
    try {
      await require('../services/compounder/notify').notifyOwnersMessage(prisma, {
        title: '🧺 Poptávka z bestseries.cz — ' + (model || 'Prádlomat') + ' × ' + qty,
        body: name + ' · ' + email + (phone ? ' · ' + phone : '') + (rec.message ? ' — ' + rec.message.slice(0, 120) : ''),
        data: { type: 'bsweb_inquiry', id: rec.id, link: '/modules/bs-web-poptavky/index.html' } });
    } catch (e) { console.warn('[bs-web] notifikace:', e.message); }
    res.json({ ok: true, id: rec.id });
  } catch (e) { console.error('[bs-web] inquiry:', e.message); res.status(500).json({ ok: false, error: 'Poptávku se nepodařilo uložit, zkuste to prosím znovu.' }); }
});

// ── Správa (HolyOS, jen oprávnění): /api/bs-web/inquiries ──
const adminRouter = express.Router();
adminRouter.use(requireAuth);
adminRouter.use(async (req, res, next) => {
  try { if (await require('./auth.routes').bs2Allowed(req.user)) return next(); } catch (e) { /* bez přístupu */ }
  res.status(403).json({ error: 'Nemáte přístup k poptávkám webu.' });
});
adminRouter.get('/inquiries', async (req, res, next) => { try { res.json({ ok: true, items: await load(), statuses: STATUSES }); } catch (e) { next(e); } });
adminRouter.put('/inquiries/:id', express.json({ limit: '20kb' }), async (req, res, next) => {
  try {
    const list = await load(); const r = list.find((x) => x.id === req.params.id);
    if (!r) return res.status(404).json({ error: 'Poptávka nenalezena' });
    const b = req.body || {}, now = new Date().toISOString();
    const who = (req.user && req.user.person) ? ((req.user.person.first_name || '') + ' ' + (req.user.person.last_name || '')).trim() : (req.user && req.user.username) || '';
    r.log = Array.isArray(r.log) ? r.log : [];
    if (b.status !== undefined && STATUSES.includes(b.status) && b.status !== r.status) { r.log.unshift({ at: now, by: who, text: 'Stav: ' + r.status + ' → ' + b.status }); r.status = b.status; }
    if (b.note !== undefined) { const n = s(b.note, 4000); if (n !== (r.note || '')) { r.note = n; r.log.unshift({ at: now, by: who, text: 'Upravena poznámka' }); } }
    if (b.followup_at !== undefined) r.followup_at = /^\d{4}-\d{2}-\d{2}$/.test(String(b.followup_at || '')) ? b.followup_at : null;
    r.log = r.log.slice(0, 50); r.updated_at = now;
    await save(list, req.user && req.user.id);
    res.json({ ok: true, item: r });
  } catch (e) { next(e); }
});
adminRouter.delete('/inquiries/:id', async (req, res, next) => {
  try {
    const list = await load(); const i = list.findIndex((x) => x.id === req.params.id);
    if (i < 0) return res.status(404).json({ error: 'Poptávka nenalezena' });
    list.splice(i, 1); await save(list, req.user && req.user.id);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

module.exports = { publicRouter, adminRouter };
