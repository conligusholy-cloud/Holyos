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
const STAVY = ['oslovit', 'nedovolano', 'osloven', 'schuzka', 'jedna', 'dohodnuto', 'odmitl'];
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
    const spravceEmail = s(b.spravce_email, 160);
    if (spravceEmail && !EMAIL_RE.test(spravceEmail)) return res.status(400).json({ error: 'Neplatný e-mail správce' });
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
      // Správce kontaktu z naší strany: z jeho schránky odcházejí e-maily partnerovi
      spravce_email: b.spravce_email !== undefined ? spravceEmail : (p.spravce_email || ''),
      spravce_jmeno: b.spravce_email !== undefined ? s(b.spravce_jmeno, 120) : (p.spravce_jmeno || ''),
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

// POST /:id/stav {stav} — rychlá ruční změna stavu jednání přímo z tabulky (bez otevírání formuláře)
router.post('/:id(\\d+)/stav', async (req, res, next) => {
  try {
    const stav = req.body && req.body.stav;
    if (!STAVY.includes(stav)) return res.status(400).json({ error: 'Neplatný stav' });
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const now = new Date().toISOString();
    if (p.stav !== stav) {
      p.historie = (p.historie || []).concat([{ at: now, z: p.stav || null, na: stav }]).slice(-40);
      p.stav = stav; p.updated_at = now;
      await save(list);
    }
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

// ── E-mail partnerovi s jedinečným odkazem na stránky Laundromats ──
const crypto = require('crypto');
const BOT_RE = /bot|crawl|spider|preview|headless|python|curl|wget|safelinks|proofpoint|mimecast|barracuda|slurp|facebookexternalhit|whatsapp|telegram|skype|outlook|lighthouse/i;
const LINK_LABEL = { cs: 'Prohlédnout stránky Laundromats', en: 'Visit the Laundromats website', pl: 'Zobacz stronę Laundromats' };
const base = () => String(process.env.LM_URL || 'https://laundromats.eu').replace(/\/$/, '');

// GET /spravci — lidé, ze kterých schránek lze odesílat (aktivní s e-mailem)
router.get('/spravci', async (req, res, next) => {
  try {
    const { prisma } = require('../config/database');
    const ps = await prisma.person.findMany({ where: { active: true, email: { not: null } }, select: { first_name: true, last_name: true, email: true }, orderBy: { last_name: 'asc' }, take: 300 });
    res.set('Cache-Control', 'no-store').json({ spravci: ps.filter((p) => p.email && EMAIL_RE.test(p.email)).map((p) => ({ jmeno: (p.first_name + ' ' + p.last_name).trim(), email: p.email })) });
  } catch (e) { next(e); }
});

// POST /:id/email {komu, predmet, text, jazyk, odkaz, test, test_na, admin_email, admin_jmeno, kdo}
router.post('/:id(\\d+)/email', async (req, res, next) => {
  try {
    const b = req.body || {};
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const test = !!b.test;
    const komu = s(test ? b.test_na : b.komu, 160);
    if (!komu || !EMAIL_RE.test(komu)) return res.status(400).json({ error: test ? 'Zadejte e-mail pro test' : 'Vyberte příjemce s platným e-mailem' });
    const predmet = s(b.predmet, 200), text = s(b.text, 8000);
    if (!predmet) return res.status(400).json({ error: 'Vyplňte předmět' });
    if (!text) return res.status(400).json({ error: 'Napište text e-mailu' });
    const lang = ['cs', 'en', 'pl'].includes(b.jazyk) ? b.jazyk : 'cs';
    if (!p.token) p.token = crypto.randomBytes(16).toString('hex');
    // Test odkaz nepočítá návštěvy (?x=0)
    const link = b.odkaz === false || b.odkaz === 'false' ? null : base() + '/o/' + p.token + (test ? '?x=0' : '');
    // Odesílatel: správce partnera → přihlášený admin → výchozí schránka
    // Odchází z domény laundromats.eu (jmeno@laundromats.eu podle schránky správce), odpovědi jdou do jeho skutečné schránky
    const osobni = p.spravce_email || s(b.admin_email, 160) || null;
    const fromName = p.spravce_email ? (p.spravce_jmeno || '') : s(b.admin_jmeno, 120);
    const dom = process.env.LM_ORLEN_MAIL_DOMAIN || 'laundromats.eu';
    let from = null;
    if (osobni) {
      const lp = osobni.split('@')[0].toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9._-]/g, '');
      if (lp) from = lp + '@' + dom;
    }
    if (!from) from = process.env.LM_OFFER_FROM || process.env.GM_MAIL_FROM || null;
    if (!from) { try { from = await require('./compounder.routes').funnelMailFrom('schuzka', lang === 'pl' ? 'pl' : undefined); } catch (e) { from = null; } }
    from = from || process.env.COMPOUNDER_MAIL_FROM || undefined;
    const r = await require('../services/email').sendMail({
      to: komu, from, fromName: fromName ? fromName + ' · Laundromats.eu' : 'Laundromats.eu', brand: 'laundromats:' + lang, lang, // hlavička 💧 LAUNDROMATS 💧 i v češtině
      subject: (test ? '[TEST] ' : '') + predmet, body: text, link: link || undefined, noLink: !link, linkLabel: LINK_LABEL[lang],
      replyTo: osobni || from || undefined, unsubscribe: false,
      trackingPixel: test ? undefined : base() + '/o/' + p.token + '/p.gif?m=' + Date.now().toString(36), // pravděpodobně přečteno
    });
    console.log('[lm-orlen] e-mail #' + p.id + ' → ' + komu + (test ? ' (test)' : '') + ' z ' + from + ': ' + JSON.stringify({ sent: !!(r && r.sent), error: r && (r.error || r.skipped) }));
    if (!r || !r.sent) { await save(list); return res.status(502).json({ error: (r && (r.error || r.skipped)) || 'E-mail se nepodařilo odeslat' }); }
    if (!test) {
      const now = new Date().toISOString();
      const osoba = (p.osoby || []).find((o) => o.email && o.email.toLowerCase() === komu.toLowerCase());
      p.komunikace = (Array.isArray(p.komunikace) ? p.komunikace : []).concat([{ id: rid(), at: now, typ: 'email', smer: 'ven',
        osoba: osoba ? osoba.jmeno : (komu.toLowerCase() === String(p.email || '').toLowerCase() ? '' : komu),
        text: 'Předmět: ' + predmet + (link ? '\nOdkaz: ' + link : '') + '\nOd: ' + (r.from || from || '') + ' → ' + komu + '\n\n' + text, kdo: s(b.kdo, 120), created_at: now }]).slice(-1000);
      p.kontakt_at = now.slice(0, 10);
      p.koncept = null; // odesláno → rozepsaný koncept už není potřeba
      if (p.stav === 'oslovit') { p.historie = (p.historie || []).concat([{ at: now, z: 'oslovit', na: 'osloven' }]).slice(-40); p.stav = 'osloven'; }
      p.updated_at = now;
    }
    await save(list);
    res.json({ ok: true, partner: p, test, od: r.from || from || null, komu });
  } catch (e) { next(e); }
});

// GET /:id/aktivita — co partner dělal na webu po otevření odkazu (události z track.js: stránky, kliky, sekce, doba)
router.get('/:id(\\d+)/aktivita', async (req, res, next) => {
  try {
    const p = (await load()).find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    if (!p.token) return res.set('Cache-Control', 'no-store').json({ sessions: [] });
    const { prisma } = require('../config/database');
    const first = await prisma.compounderEvent.findMany({ where: { props: { path: ['o'], equals: p.token } }, select: { sid: true, created_at: true }, orderBy: { created_at: 'asc' }, take: 3000 });
    if (!first.length) return res.set('Cache-Control', 'no-store').json({ sessions: [] });
    const sids = [...new Set(first.map((e) => e.sid))].slice(0, 20);
    const since = first[0].created_at;
    const ev = await prisma.compounderEvent.findMany({ where: { sid: { in: sids }, created_at: { gte: since } }, orderBy: { created_at: 'asc' }, take: 5000 });
    const sessions = [];
    const bySid = {};
    ev.forEach((e) => {
      const arr = bySid[e.sid] || (bySid[e.sid] = []);
      const last = arr[arr.length - 1];
      let cur = last && last[last.length - 1];
      if (!cur || e.created_at - cur.created_at > 30 * 60000) arr.push([e]); else last.push(e);
    });
    Object.keys(bySid).forEach((sid) => bySid[sid].forEach((grp) => {
      const tl = []; let ms = 0, depth = 0; const pages = new Set(); let clicks = 0;
      grp.forEach((e) => {
        const pr = (e.props && typeof e.props === 'object') ? e.props : {};
        const at = e.created_at.toISOString();
        if (e.event === 'page_view') tl.push({ at, k: 'vstup', txt: 'Vstup na web' + (pr.ref ? ' z ' + String(pr.ref).slice(0, 80) : '') });
        else if (e.event === 'page_switch') { tl.push({ at, k: 'stranka', txt: String(pr.title || e.path || '').slice(0, 100), path: e.path || '' }); if (e.path) pages.add(e.path); }
        else if (e.event === 'click' || e.event === 'cta_click') { clicks++; tl.push({ at, k: 'klik', txt: String(pr.label || '').slice(0, 100), sec: pr.sec || '', cta: e.event === 'cta_click' }); }
        else if (e.event === 'section_view') tl.push({ at, k: 'sekce', txt: String(pr.section || '').slice(0, 100) });
        else if (e.event === 'visit_end') { ms += Number(pr.ms) || 0; depth = Math.max(depth, Number(pr.depth) || 0); tl.push({ at, k: 'konec', ms: Number(pr.ms) || 0, depth: Number(pr.depth) || 0 }); }
        else tl.push({ at, k: 'jine', txt: String(e.event).slice(0, 60) });
      });
      const ua = (grp[0].ua || '');
      const t0 = grp[0].created_at.getTime() - 5000, t1 = grp[grp.length - 1].created_at.getTime() + 10 * 60000;
      const zazn = (p.zaznamy || []).filter((z) => z.sid === sid && new Date(z.at).getTime() >= t0 && new Date(z.at).getTime() <= t1 && z.mvn).map((z) => ({ view: z.view, path: z.path, at: z.at, mvn: z.mvn }));
      const test = grp.some((e) => e.props && e.props.tst);
      sessions.push({ sid, test, zaznamy: zazn, start: grp[0].created_at.toISOString(), end: grp[grp.length - 1].created_at.toISOString(), ms, depth, pages: pages.size, clicks,
        device: /mobi|android|iphone/i.test(ua) ? 'mobil' : 'počítač', ip: grp[0].ip || null, bot: BOT_RE.test(ua), timeline: tl.slice(0, 400) });
    }));
    sessions.sort((a, b) => b.start.localeCompare(a.start));
    const skryte = new Set(p.skryte_sid || []);
    res.set('Cache-Control', 'no-store').json({ sessions: sessions.filter((x) => !x.bot && !skryte.has(x.sid)).slice(0, 30) });
  } catch (e) { next(e); }
});

// POST /:id/spravce {spravce_email, spravce_jmeno} — rychlá změna správce kontaktu ze seznamu
router.post('/:id(\\d+)/spravce', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const em = s((req.body || {}).spravce_email, 160);
    if (em && !EMAIL_RE.test(em)) return res.status(400).json({ error: 'Neplatný e-mail správce' });
    p.spravce_email = em; p.spravce_jmeno = em ? s((req.body || {}).spravce_jmeno, 120) : '';
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});

// POST /:id/koncept {komu, jazyk, odkaz, predmet, text, zadani} — uloží rozepsaný e-mail (prázdný = smaže koncept)
router.post('/:id(\\d+)/koncept', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const b = req.body || {};
    const k = { komu: s(b.komu, 160), jazyk: ['cs', 'en', 'pl'].includes(b.jazyk) ? b.jazyk : 'cs', odkaz: String(b.odkaz) === 'false' ? 'false' : 'true',
      predmet: s(b.predmet, 200), text: String(b.text == null ? '' : b.text).slice(0, 8000), zadani: s(b.zadani, 1000), at: new Date().toISOString() };
    if (!k.predmet && !k.zadani && !k.text.trim()) p.koncept = null; else p.koncept = k; // updated_at se nemění, ať seznam neskáče
    await save(list);
    res.json({ ok: true, koncept: p.koncept });
  } catch (e) { next(e); }
});

// POST /:id/email-navrh {zadani, jazyk, komu, odkaz, od_jmeno} — AI sestaví předmět a text e-mailu z krátkého zadání
router.post('/:id(\\d+)/email-navrh', async (req, res, next) => {
  try {
    const b = req.body || {};
    const p = (await load()).find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const zadani = s(b.zadani, 1000);
    if (!zadani) return res.status(400).json({ error: 'Napište krátké zadání, o čem má e-mail být' });
    const lang = ['cs', 'en', 'pl'].includes(b.jazyk) ? b.jazyk : 'cs';
    const jazyk = { cs: 'česky', en: 'anglicky', pl: 'polsky' }[lang];
    const osoba = (p.osoby || []).find((o) => o.email && o.email.toLowerCase() === s(b.komu, 160).toLowerCase());
    const komuJm = osoba ? osoba.jmeno : (p.osoba || '');
    const posledni = (p.komunikace || []).slice(-3).map((k) => '- ' + String(k.at).slice(0, 10) + ' ' + k.typ + ': ' + String(k.text).slice(0, 300)).join('\n');
    const sys = 'Jsi obchodník značky Laundromats.eu (Best Series s.r.o.) a píšeš e-maily potenciálním investorům a partnerům. '
      + 'Kontext: Best Series vyrábí samoobslužné prádlomaty (laundromats). Hledáme strategického kapitálového partnera, který by nám pomohl projekt realizovat; model spolupráce s Orlenem počítá s tím, že partner prádlomaty zainvestuje a koupí, Best Series je vyrobí a dodá a Orlen poskytne místa u svých čerpacích stanic a prodejen. '
      + 'Piš ' + jazyk + ', věcně, lidsky, zdvořile, bez frází a bez přehnaných slibů; konkrétní čísla si nevymýšlej. Délka 90–170 slov, krátké odstavce. '
      + (b.odkaz === false ? 'V textu žádný odkaz nezmiňuj. ' : 'Pod e-mailem se automaticky zobrazí tlačítko s odkazem na stránky Laundromats — v textu na něj odkaž větou typu „Na odkazu níže se můžete podívat, jak projekt vypadá“, ale odkaz (URL) sám nevkládej. ')
      + 'Oslovení: ' + (komuJm ? 'osloví konkrétní osobu (' + komuJm + ')' : 'neznáme jméno adresáta, použij „Dobrý den,“') + '. Podpis: ' + (s(b.od_jmeno, 120) || 'Best Series') + '. '
      + 'Odpověz POUZE platným JSON bez markdownu: {"predmet":"<předmět do 70 znaků>","text":"<celý text e-mailu včetně oslovení a podpisu, odstavce odděl prázdným řádkem>"}.';
    const usr = 'Zadání: ' + zadani + '\nPartner: ' + [p.firma, p.osoba].filter(Boolean).join(' / ') + (p.region ? '\nRegion: ' + p.region : '') + (p.poznamka ? '\nPoznámka: ' + p.poznamka.slice(0, 500) : '') + (osoba ? '\nAdresát: ' + osoba.jmeno + (osoba.role ? ' (' + osoba.role + ')' : '') : '') + (posledni ? '\nPoslední komunikace:\n' + posledni : '\nDosud jsme se nekontaktovali.');
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const msg = await client.messages.create({ model: process.env.LM_ORLEN_MAIL_MODEL || 'claude-sonnet-4-6', max_tokens: 1200, system: sys, messages: [{ role: 'user', content: usr }] });
    const t = ((msg && msg.content && msg.content[0] && msg.content[0].text) || '').replace(/^```(json)?/i, '').replace(/```\s*$/, '').trim();
    let j; try { j = JSON.parse(t); } catch (e) { return res.status(502).json({ error: 'AI vrátila nečitelnou odpověď, zkuste to znovu' }); }
    res.json({ ok: true, predmet: s(j.predmet, 200), text: s(j.text, 8000) });
  } catch (e) { next(e); }
});

// POST /public/:token/visit — návštěva z jedinečného odkazu (volá server Laundromats; IP a prohlížeč v X-Fwd-*)
// Zápisy z webu (návštěva, pixel, pohyb myši) chodí často naráz → po jednom, ať se neztratí data
let _chain = Promise.resolve();
const serial = (fn) => { const r = _chain.then(fn, fn); _chain = r.catch(() => {}); return r; };

router.post('/public/:token([a-f0-9]{32})/visit', async (req, res, next) => {
  try {
    const test = req.query.test === '1';
    const ua = s(req.headers['x-fwd-ua'], 300), ip = s(req.headers['x-fwd-ip'], 60).replace(/^::ffff:/, '');
    const bot = BOT_RE.test(ua);
    const out = await serial(async () => {
      const list = await load();
      const p = list.find((x) => x.token === req.params.token);
      if (!p) return null;
      const now = new Date().toISOString();
      p.navstevy = (Array.isArray(p.navstevy) ? p.navstevy : []).concat([{ at: now, ip: ip || null, ua: s(ua, 200), device: /mobi|android|iphone/i.test(ua) ? 'mobil' : 'počítač', bot, test }]).slice(-100);
      const prvni = !test && !bot && p.navstevy.filter((v) => !v.bot && !v.test).length === 1;
      await save(list);
      return { prvni, name: p.firma || p.osoba, who: p.osoba || p.firma };
    });
    if (!out) return res.status(404).json({ error: 'Odkaz nenalezen' });
    res.json({ ok: true });
    if (out.prvni) notifyBoss('👀 Orlen partner otevřel odkaz: ' + out.name, 'Stránky Laundromats z e-mailu otevřel(a) ' + out.who + '.');
  } catch (e) { next(e); }
});

// POST /public/:token/pixel {m} — načtení neviditelného obrázku v e-mailu (= pravděpodobně přečteno; poštovní klienti ho často načtou předem)
router.post('/public/:token([a-f0-9]{32})/pixel', async (req, res, next) => {
  try {
    const ua = s(req.headers['x-fwd-ua'], 300), ip = s(req.headers['x-fwd-ip'], 60).replace(/^::ffff:/, '');
    const m = s((req.body || {}).m, 20);
    const prvni = await serial(async () => {
      const list = await load();
      const p = list.find((x) => x.token === req.params.token);
      if (!p) return null;
      const arr = Array.isArray(p.precteno) ? p.precteno : [];
      const jizByl = arr.some((x) => x.m === m);
      p.precteno = arr.concat([{ at: new Date().toISOString(), m, ua: s(ua, 160), ip: ip || null, proxy: /googleimageproxy|ggpht|apple|yahoo|mail\.ru|proxy/i.test(ua) }]).slice(-60);
      await save(list);
      return { first: !jizByl, name: p.firma || p.osoba };
    });
    res.json({ ok: true });
    if (prvni && prvni.first) notifyBoss('📬 Orlen e-mail otevřen: ' + prvni.name, 'E-mail se načetl v poštovním klientu (pravděpodobně přečten).');
  } catch (e) { next(e); }
});

// POST /public/:token/mv {view, sid, path, vw, vh, mv:[[ms,druh,a,b]]} — záznam pohybu myši / prstu na jedné stránce
// druhy: 0 pohyb (x,y na stránce), 1 scroll (y), 2 klik/dotek (x,y), 3 velikost okna (šířka,výška)
const MV_KEY = (id, view) => 'lm_orlen_mv.' + id + '.' + view;
const MV_MAX = 3000;
router.post('/public/:token([a-f0-9]{32})/mv', async (req, res, next) => {
  try {
    const b = req.body || {};
    const view = s(b.view, 40);
    if (!/^[a-z0-9-]{6,40}$/.test(view)) return res.status(400).json({ error: 'Chybí záznam' });
    const mv = (Array.isArray(b.mv) ? b.mv : []).slice(0, 320).map((m) => Array.isArray(m) ? [Math.round(Number(m[0])) || 0, Math.round(Number(m[1])) || 0, Math.round(Number(m[2])) || 0, Math.round(Number(m[3])) || 0] : null).filter((m) => m && m[1] >= 0 && m[1] <= 3);
    const out = await serial(async () => {
      const list = await load();
      const p = list.find((x) => x.token === req.params.token);
      if (!p) return null;
      if (mv.length) {
        const cur = await settings.getSetting(MV_KEY(p.id, view), { type: 'json', defaultValue: null }).catch(() => null) || { mv: [] };
        if (cur.mv.length < MV_MAX) { cur.mv = cur.mv.concat(mv).slice(0, MV_MAX); await settings.setSetting(MV_KEY(p.id, view), cur, { type: 'json', scope: 'laundromats' }); }
        p.zaznamy = Array.isArray(p.zaznamy) ? p.zaznamy : [];
        let z = p.zaznamy.find((x) => x.view === view);
        if (!z) { z = { view, at: new Date().toISOString(), sid: s(b.sid, 64), path: s(b.path, 200), vw: Math.round(Number(b.vw)) || null, vh: Math.round(Number(b.vh)) || null, test: !!b.tst }; p.zaznamy.push(z); if (p.zaznamy.length > 200) p.zaznamy = p.zaznamy.slice(-200); }
        z.mvn = cur.mv.length;
        await save(list);
      }
      return true;
    });
    if (!out) return res.status(404).json({ error: 'Odkaz nenalezen' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// GET /:id/zaznam/:view — záznam pohybu jedné stránky (přehrání v administraci)
router.get('/:id(\\d+)/zaznam/:view([a-z0-9-]{6,40})', async (req, res, next) => {
  try {
    const p = (await load()).find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const z = (p.zaznamy || []).find((x) => x.view === req.params.view);
    const t = await settings.getSetting(MV_KEY(p.id, req.params.view), { type: 'json', defaultValue: null }).catch(() => null);
    res.set('Cache-Control', 'no-store').json({ mv: (t && t.mv) || [], vw: z && z.vw, vh: z && z.vh, path: z && z.path });
  } catch (e) { next(e); }
});

// POST /:id/skryt-relaci {sid} — „tohle nebyl partner" (např. vaše vlastní otevření odkazu): relace se skryje
router.post('/:id(\\d+)/skryt-relaci', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const sid = s((req.body || {}).sid, 64);
    if (!sid) return res.status(400).json({ error: 'Chybí relace' });
    p.skryte_sid = Array.from(new Set((p.skryte_sid || []).concat([sid]))).slice(-100);
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});

// POST /:id/smazat-navstevu {at} — odebere zapsané otevření odkazu (např. vaše vlastní)
router.post('/:id(\\d+)/smazat-navstevu', async (req, res, next) => {
  try {
    const list = await load();
    const p = list.find((x) => x.id === Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Partner nenalezen' });
    const at = s((req.body || {}).at, 40);
    p.navstevy = (p.navstevy || []).filter((v) => v.at !== at);
    await save(list);
    res.json({ ok: true, partner: p });
  } catch (e) { next(e); }
});

async function notifyBoss(title, body) {
  try {
    const { prisma } = require('../config/database');
    const { notifyPerson } = require('../services/push/expo-push');
    const ps = await prisma.person.findMany({ where: { active: true, last_name: { equals: 'Holý', mode: 'insensitive' }, first_name: { in: ['Jan', 'Tomáš'], mode: 'insensitive' } }, select: { id: true } });
    for (const x of ps) notifyPerson(prisma, x.id, { title, body, data: { type: 'lm_orlen' }, sound: 'default' }).catch(() => {});
  } catch (e) { console.warn('[lm-orlen] notifikace:', e.message); }
}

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
