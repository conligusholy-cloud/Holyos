// HolyOS — Spolupráce Orlen: seznam partnerů pro laundromats.eu.
// Model spolupráce: partner prádlomaty koupí a zainvestuje, Best Series je vyrobí
// a dodá, Orlen poskytne místa u svých čerpacích stanic a prodejen. Tahle tabulka
// drží seznam lidí a firem, se kterými se o té roli investora jedná.
//
// Volá jen server Laundromats (servisní JWT LM_SSO_SECRET): administrace
// /admin/meetings → záložka 🛢 Orlen. Data v AppSetting lm_orlen_partneri (JSON pole).
// Žádné rozesílání ani veřejná stránka — zatím jen evidence.
'use strict';
const express = require('express');
const jwt = require('jsonwebtoken');
const settings = require('../services/settings');

const router = express.Router();
router.use(express.json({ limit: '256kb' }));
router.use((req, res, next) => {
  const secret = process.env.LM_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'holyos-api', issuer: 'laundromats' }); return next(); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
});

const KEY = 'lm_orlen_partneri';
// Stavy jednání, v pořadí, v jakém se jimi prochází. Odmítl je vedle nich:
// není to krok dozadu, je to konec cesty, a v součtech se nepočítá.
const STAVY = ['oslovit', 'osloven', 'schuzka', 'jedna', 'dohodnuto', 'odmitl'];
const load = async () => { const v = await settings.getSetting(KEY, { type: 'json', defaultValue: [] }).catch(() => []); return Array.isArray(v) ? v : []; };
const save = (list) => settings.setSetting(KEY, list.slice(0, 2000), { type: 'json',
  description: 'Laundromats — spolupráce Orlen: partneři, kteří by prádlomaty zainvestovali' });
const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const cele = (v) => { const x = parseInt(String(v == null ? '' : v).replace(/\s/g, ''), 10); return Number.isFinite(x) && x > 0 ? x : null; };
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// GET / — celý seznam. Řadí se tak, jak se s ním pracuje: nejdřív to, co se hýbe
// (naposledy upravené nahoře), odmítnutí až na konci.
router.get('/', async (req, res, next) => {
  try {
    const list = (await load()).slice().sort((a, b) => {
      const ka = a.stav === 'odmitl' ? 1 : 0, kb = b.stav === 'odmitl' ? 1 : 0;
      if (ka !== kb) return ka - kb;
      return String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || ''));
    });
    res.set('Cache-Control', 'no-store').json({ partneri: list, stavy: STAVY });
  } catch (e) { next(e); }
});

// POST / — založení nebo úprava {id?, firma, osoba, email, telefon, region, kusu, investice, stav, poznamka}
router.post('/', async (req, res, next) => {
  try {
    const b = req.body || {};
    const list = await load();
    const now = new Date().toISOString();
    let p = b.id ? list.find((x) => x.id === Number(b.id)) : null;
    if (b.id && !p) return res.status(404).json({ error: 'Partner nenalezen' });
    const firma = s(b.firma, 160);
    const osoba = s(b.osoba, 160);
    if (!firma && !osoba) return res.status(400).json({ error: 'Vyplňte firmu nebo jméno' });
    const email = s(b.email, 160);
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Neplatný e-mail' });
    if (!p) { p = { id: list.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1, created_at: now, historie: [] }; list.push(p); }
    const stav = STAVY.includes(b.stav) ? b.stav : (p.stav || 'oslovit');
    // Změna stavu se zapíše do historie — podle ní se pozná, kde jednání stojí
    // dlouho a kde se pohnulo včera.
    if (p.stav && p.stav !== stav) {
      p.historie = (p.historie || []).concat([{ at: now, z: p.stav, na: stav }]).slice(-40);
    }
    Object.assign(p, {
      firma, osoba, email, telefon: s(b.telefon, 60),
      region: s(b.region, 200),
      kusu: cele(b.kusu), investice: cele(b.investice),
      stav, poznamka: s(b.poznamka, 4000),
      kontakt_at: s(b.kontakt_at, 10) || p.kontakt_at || null,
      // Další krok: na čem jsme se domluvili + termín (datum a čas, místní čas „RRRR-MM-DDTHH:MM“)
      krok: b.krok !== undefined ? s(b.krok, 300) : (p.krok || ''),
      krok_at: b.krok_at !== undefined ? (/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(s(b.krok_at, 16)) ? s(b.krok_at, 16) : null) : (p.krok_at || null),
      updated_at: now,
    });
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});

// POST /:id/kontakt — „ozval jsem se dnes". Jedno kliknutí místo otevírání formuláře.
router.post('/:id(\\d+)/kontakt', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const now = new Date();
    p.kontakt_at = now.toISOString().slice(0, 10);
    p.updated_at = now.toISOString();
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});

// POST /:id/krok-hotovo — další krok je splněný: zapíše se do historie a pole se vyprázdní
router.post('/:id(\\d+)/krok-hotovo', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const now = new Date().toISOString();
    if (p.krok) p.historie = (p.historie || []).concat([{ at: now, krok: p.krok, krok_at: p.krok_at || null }]).slice(-40);
    p.krok = ''; p.krok_at = null; p.kontakt_at = now.slice(0, 10); p.updated_at = now;
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});

// ── Kontaktní osoby a historie komunikace u partnera ──
// Obecný kontakt firmy často přeposlal na kompetentní osobu: ta se založí jako osoba u firmy
// a komunikace se zapisuje s vazbou na ni (hovor, e-mail, schůzka …).
const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const TYPY = ['hovor', 'email', 'schuzka', 'zprava', 'jine'];
const SMERY = ['ven', 'dovnitr']; // ven = my jim, dovnitř = oni nám

// POST /:id/osoba — {oid?, jmeno, role, email, telefon, poznamka}
router.post('/:id(\\d+)/osoba', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const b = req.body || {};
    const jmeno = s(b.jmeno, 160);
    if (!jmeno) return res.status(400).json({ error: 'Vyplňte jméno osoby' });
    const email = s(b.email, 160);
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Neplatný e-mail' });
    p.osoby = Array.isArray(p.osoby) ? p.osoby : [];
    let o = b.oid ? p.osoby.find((x) => x.id === String(b.oid)) : null;
    if (b.oid && !o) return res.status(404).json({ error: 'Osoba nenalezena' });
    if (!o) { o = { id: rid(), created_at: new Date().toISOString() }; p.osoby.push(o); }
    Object.assign(o, { jmeno, role: s(b.role, 120), email, telefon: s(b.telefon, 60), poznamka: s(b.poznamka, 1000) });
    p.osoby = p.osoby.slice(0, 60);
    p.updated_at = new Date().toISOString();
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});
router.delete('/:id(\\d+)/osoba/:oid', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    p.osoby = (p.osoby || []).filter((x) => x.id !== req.params.oid);
    p.updated_at = new Date().toISOString();
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});

// POST /:id/komunikace — {typ, smer, osoba, text, at?, kdo?}
router.post('/:id(\\d+)/komunikace', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const b = req.body || {};
    const text = s(b.text, 4000);
    if (!text) return res.status(400).json({ error: 'Napište, co se řešilo' });
    const now = new Date().toISOString();
    const at = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(s(b.at, 16)) ? s(b.at, 16) : now;
    const e = { id: rid(), at, typ: TYPY.includes(b.typ) ? b.typ : 'jine', smer: SMERY.includes(b.smer) ? b.smer : 'ven',
      osoba: s(b.osoba, 160), text, kdo: s(b.kdo, 120), created_at: now };
    p.komunikace = (Array.isArray(p.komunikace) ? p.komunikace : []).concat([e]).slice(-1000);
    const den = at.slice(0, 10);
    if (!p.kontakt_at || den > p.kontakt_at) p.kontakt_at = den;
    p.updated_at = now;
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});
router.delete('/:id(\\d+)/komunikace/:kid', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    p.komunikace = (p.komunikace || []).filter((x) => x.id !== req.params.kid);
    p.updated_at = new Date().toISOString();
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});

// DELETE /:id
router.delete('/:id(\\d+)', async (req, res, next) => {
  try {
    const list = await load();
    const i = list.findIndex((x) => x.id === Number(req.params.id));
    if (i < 0) return res.status(404).json({ error: 'Partner nenalezen' });
    list.splice(i, 1);
    await save(list);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

module.exports = router;
module.exports._STAVY = STAVY;
