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

// ── Statistika návštěvnosti bestseries.cz ─────────────────────────────────
// Web posílá události (zobrazení, čas, sekce, kliknutí) přes svůj server (/api/stat → sem).
// Ukládá se jen agregace po dnech do AppSetting `bsweb_stats` (žádné osobní údaje; návštěvník = hash
// anonymní cookie). Zápis se sbírá v paměti a ukládá 1× za minutu. Drží se 400 dní.
const STATS_KEY = 'bsweb_stats';
const MAPS = ['pages', 'lang', 'ref', 'utm', 'dev', 'tz', 'sec', 'cta', 'hour'];
let statsCache = null, statsDirty = false, statsLoading = null;
async function statsLoad() {
  if (statsCache) return statsCache;
  if (!statsLoading) statsLoading = getSetting(STATS_KEY, { type: 'json', defaultValue: {} }).catch(() => ({})).then((v) => { statsCache = v && typeof v === 'object' && !Array.isArray(v) ? v : {}; return statsCache; });
  return statsLoading;
}
const pragueDay = (d) => new Date(d || Date.now()).toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
const pragueHour = () => Number(new Date().toLocaleString('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', hour12: false }).slice(0, 2)) % 24;
function bucket(st, day) { day = day || pragueDay(); if (!st[day]) { st[day] = { pv: 0, vis: {}, nv: 0, sess: 0, time: 0, timeN: 0, form: 0 }; MAPS.forEach((m) => { st[day][m] = {}; }); } return st[day]; }
function inc(o, k, n) { k = s(k, 120); if (!k) return; if (!(k in o) && Object.keys(o).length >= 400) k = '(ostatní)'; o[k] = (o[k] || 0) + (n || 1); }
async function statsFlush() {
  if (!statsDirty || !statsCache) return; statsDirty = false;
  const keep = pragueDay(Date.now() - 400 * 86400e3);
  Object.keys(statsCache).forEach((d) => { if (d < keep) delete statsCache[d]; });
  try { await setSetting(STATS_KEY, statsCache, { type: 'json', description: 'Statistika návštěvnosti bestseries.cz (agregace po dnech)', scope: 'bsweb' }); }
  catch (e) { statsDirty = true; console.warn('[bs-web] statistika uložení:', e.message); }
}
setInterval(() => { statsFlush().catch(() => {}); }, 60000).unref();
async function statBumpForm() { try { const st = await statsLoad(); bucket(st).form++; statsDirty = true; } catch (e) { /* bez statistiky */ } }
const BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|curl|wget|python|axios/i;
const statHits = new Map();
function statLimited(ip) { const now = Date.now(), a = (statHits.get(ip) || []).filter((t) => now - t < 3600e3); a.push(now); statHits.set(ip, a); if (statHits.size > 20000) statHits.clear(); return a.length > 600; }

// ── Veřejné API (bez přihlášení): POST /api/public/bs-web/inquiry ──
const publicRouter = express.Router();
// POST /api/public/bs-web/hit — událost návštěvnosti (volá web-vyroba/server.js)
publicRouter.post('/hit', express.json({ limit: '8kb' }), async (req, res) => {
  res.status(204).end();
  try {
    const b = req.body || {};
    if (BOT.test(String(b.ua || ''))) return;
    const ip = s(b.ip || req.ip, 80).split(',')[0].trim();
    if (statLimited(ip)) return;
    const vid = s(b.vid, 40); if (!/^[a-z0-9]{6,40}$/.test(vid)) return;
    const st = await statsLoad(); const d = bucket(st);
    const t = String(b.t || '');
    if (t === 'pv') {
      d.pv++; d.vis[crypto.createHash('sha1').update(vid).digest('hex').slice(0, 10)] = 1;
      if (b.nv) d.nv++; if (b.ns) d.sess++;
      inc(d.pages, s(b.path, 80) || '/'); inc(d.lang, s(b.lang, 5) || 'cs');
      inc(d.ref, s(b.ref, 80) || (b.utm ? '(kampaň)' : '(přímý přístup)'));
      if (b.utm) inc(d.utm, s(b.utm, 100));
      const w = Number(b.w) || 0; inc(d.dev, w && w < 640 ? 'Mobil' : w && w < 1100 ? 'Tablet' : 'Počítač');
      inc(d.tz, s(b.tz, 60) || '(neznámé)'); inc(d.hour, String(pragueHour()));
    } else if (t === 'time') { const sec = Math.max(0, Math.min(1800, Number(b.s) || 0)); if (sec > 0) { d.time += sec; d.timeN++; } }
    else if (t === 'sec') inc(d.sec, s(b.id, 40));
    else if (t === 'cta') inc(d.cta, s(b.label, 60));
    else return;
    statsDirty = true;
  } catch (e) { /* statistika nesmí nic shodit */ }
});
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
    const list = await load(); list.unshift(rec); await save(list); statBumpForm();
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
// GET /api/bs-web/stats?days=30 — souhrn návštěvnosti za období
adminRouter.get('/stats', async (req, res, next) => {
  try {
    const days = Math.max(1, Math.min(400, parseInt(req.query.days, 10) || 30));
    await statsFlush().catch(() => {});
    const st = await statsLoad();
    const list = []; const uni = new Set(); const sum = { pv: 0, nv: 0, sess: 0, time: 0, timeN: 0, form: 0 }; const maps = {}; MAPS.forEach((m) => { maps[m] = {}; });
    for (let i = days - 1; i >= 0; i--) {
      const day = pragueDay(Date.now() - i * 86400e3); const d = st[day];
      if (!d) { list.push({ d: day, pv: 0, u: 0, form: 0 }); continue; }
      const u = Object.keys(d.vis || {}); u.forEach((h) => uni.add(h));
      list.push({ d: day, pv: d.pv || 0, u: u.length, form: d.form || 0 });
      Object.keys(sum).forEach((k) => { sum[k] += Number(d[k]) || 0; });
      MAPS.forEach((m) => { Object.entries(d[m] || {}).forEach(([k, v]) => { maps[m][k] = (maps[m][k] || 0) + v; }); });
    }
    const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n || 25);
    res.json({ ok: true, days, daily: list, unique: uni.size, ...sum, avg_time: sum.timeN ? Math.round(sum.time / sum.timeN) : 0,
      pages: top(maps.pages), lang: top(maps.lang), ref: top(maps.ref), utm: top(maps.utm), dev: top(maps.dev), tz: top(maps.tz, 20), sec: top(maps.sec, 30), cta: top(maps.cta, 25),
      hour: Array.from({ length: 24 }, (_, h) => maps.hour[String(h)] || 0), since: Object.keys(st).sort()[0] || null });
  } catch (e) { next(e); }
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
