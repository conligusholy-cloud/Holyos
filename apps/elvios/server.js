// Elvios Corp a.s. (elvios-corp.com) — prezentační web a prostředí pro akcionáře.
// Samostatná Railway služba bez vlastní databáze: obsah, dokumenty a evidenci akcionářů
// spravuje Tomáš v HolyOS (Soukromé → Elvios Corp), web si je bere přes servisní JWT (holyos.js).
// Přihlášení akcionáře: odkaz v e-mailu (posílá HolyOS) → web si založí vlastní relaci (cookie).
'use strict';
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const H = require('./holyos');
const S = require('./stranky');
const P = require('./portal');

const PORT = process.env.PORT || 8080;
const PUBLIC_URL = String(process.env.PUBLIC_URL || 'https://www.elvios-corp.com').replace(/\/$/, '');
const KANON_HOST = PUBLIC_URL.replace(/^https?:\/\//, '');
const SESS_SECRET = process.env.ELVIOS_SESSION_SECRET || H.SECRET;
const COOKIE = 'elv_akc';

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false, limit: '20kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin'); res.setHeader('X-Frame-Options', 'DENY');
  // www a bez www = jeden web
  const host = String(req.headers.host || '').toLowerCase();
  const druha = KANON_HOST.startsWith('www.') ? KANON_HOST.slice(4) : 'www.' + KANON_HOST;
  if (host === druha) return res.redirect(301, PUBLIC_URL + req.originalUrl);
  next();
});

// relace akcionáře (podepsaná cookie, 30 dní)
function akcionar(req) {
  const m = /(?:^|;\s*)elv_akc=([^;]+)/.exec(req.headers.cookie || '');
  if (!m || !SESS_SECRET) return null;
  try { return jwt.verify(decodeURIComponent(m[1]), SESS_SECRET, { audience: 'elvios-web' }).sid; } catch (e) { return null; }
}
const nastavCookie = (res, val, maxAge) => res.setHeader('Set-Cookie', COOKIE + '=' + encodeURIComponent(val) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + maxAge);
const posli = (res, html, soukrome) => res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', soukrome ? 'private, no-store' : 'public, max-age=60').send(html);
const w = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };

app.get('/', w(async (req, res) => posli(res, S.domu(await H.obsah(), !!akcionar(req)), true)));
app.get('/oznameni', w(async (req, res) => posli(res, S.oznameni(await H.obsah(), !!akcionar(req)), true)));
app.get('/dokumenty', w(async (req, res) => posli(res, S.dokumenty(await H.obsah(), !!akcionar(req)), true)));
app.get('/kontakt', w(async (req, res) => posli(res, S.kontakt(await H.obsah(), !!akcionar(req)), true)));
app.get('/zasady', w(async (req, res) => posli(res, S.zasady(await H.obsah(), !!akcionar(req)), true)));

// Akcionářský účet: /akcionar (přehled) a /akcionar/<sekce>
const ucet = (sekce) => w(async (req, res) => {
  const o = await H.obsah(), sid = akcionar(req);
  if (!sid) return sekce ? res.redirect(302, '/akcionar') : posli(res, S.prihlaseni(o), true);
  let d;
  try { d = await H.api('GET', '/akcionar/' + encodeURIComponent(sid)); }
  catch (e) {
    if (e.status === 404 || e.status === 401 || e.status === 403) { nastavCookie(res, '', 0); return posli(res, S.prihlaseni(o, { ok: false, text: 'Přihlášení vypršelo nebo účet není aktivní. Přihlaste se prosím znovu.' }), true); }
    throw e;
  }
  d.zprava = String(req.query.m || '').slice(0, 300);
  posli(res, P.SEKCE[sekce](d), true);
});
app.get('/akcionar', ucet(''));
app.post('/akcionar/prihlaseni', w(async (req, res) => {
  const o = await H.obsah();
  try { await H.api('POST', '/prihlaseni', { email: String(req.body.email || '') }); }
  catch (e) {
    if (e.status === 400) return posli(res, S.prihlaseni(o, { ok: false, text: e.message }), true);
    console.error('[elvios] přihlášení:', e.status, e.message);
    return posli(res, S.prihlaseni(o, { ok: false, text: 'Přihlášení je teď dočasně nedostupné. Zkuste to prosím za chvíli.' }), true);
  }
  posli(res, S.prihlaseni(o, { ok: true, text: 'Pokud je e-mail evidovaný u akcionáře, poslali jsme na něj odkaz pro přihlášení. Platí 30 minut.' }), true);
}));
app.get('/akcionar/vstup', w(async (req, res) => {
  const o = await H.obsah();
  try {
    const r = await H.api('POST', '/vstup', { t: String(req.query.t || '') });
    nastavCookie(res, jwt.sign({ sid: r.sid }, SESS_SECRET, { audience: 'elvios-web', expiresIn: '30d' }), 30 * 86400);
    res.redirect(302, '/akcionar');
  } catch (e) { posli(res, S.prihlaseni(o, { ok: false, text: e.message || 'Odkaz je neplatný.' }), true); }
}));
app.get('/akcionar/odhlasit', (req, res) => { nastavCookie(res, '', 0); res.redirect(302, '/'); });
Object.keys(P.SEKCE).filter(Boolean).forEach((k) => app.get('/akcionar/' + k, ucet(k)));
// Sekundární trh: vložení / stažení nabídky a projev zájmu (formuláře → HolyOS → zpět na stránku se zprávou)
const trhAkce = (cesta) => w(async (req, res) => {
  const sid = akcionar(req); if (!sid) return res.redirect(302, '/akcionar');
  let msg;
  try { await H.api('POST', cesta(sid, req), req.body || {}); msg = 'ok:' + ({ nova: 'Nabídka je zveřejněná.', stahnout: 'Nabídka je stažená.', zajem: 'Autorovi nabídky jsme poslali váš kontakt. Ozve se vám.' }[req.trhTyp]); }
  catch (e) { msg = 'err:' + (e.message || 'Nepodařilo se to.'); }
  res.redirect(303, '/akcionar/trh?m=' + encodeURIComponent(msg));
});
app.post('/akcionar/trh', (req, res, next) => { req.trhTyp = 'nova'; next(); }, trhAkce((sid) => '/trh/' + encodeURIComponent(sid)));
app.post('/akcionar/trh/:id/stahnout', (req, res, next) => { req.trhTyp = 'stahnout'; next(); }, trhAkce((sid, req) => '/trh/' + encodeURIComponent(sid) + '/' + encodeURIComponent(req.params.id) + '/stahnout'));
app.post('/akcionar/trh/:id/zajem', (req, res, next) => { req.trhTyp = 'zajem'; next(); }, trhAkce((sid, req) => '/trh/' + encodeURIComponent(sid) + '/' + encodeURIComponent(req.params.id) + '/zajem'));

// Soubory dokumentů (veřejné všem, „pro akcionáře" jen přihlášeným)
app.get('/soubor/:id', w(async (req, res) => {
  const sid = akcionar(req);
  try {
    const f = await H.api('GET', '/soubor/' + encodeURIComponent(req.params.id) + (sid ? '?sid=' + encodeURIComponent(sid) : ''));
    res.set('Content-Type', f.typ || 'application/octet-stream').set('Cache-Control', 'private, max-age=300')
      .set('Content-Disposition', 'inline; filename*=UTF-8\'\'' + encodeURIComponent(f.jmeno || 'dokument')).send(Buffer.from(f.data, 'base64'));
  } catch (e) {
    if (e.status === 403) return res.redirect(302, '/akcionar');
    posli(res.status(404), S.chyba(await H.obsah(), 'Dokument nenalezen', 'Dokument už není k dispozici.'), true);
  }
}));

app.use('/img', express.static(path.join(__dirname, 'public'), { maxAge: '7d' }));
app.get(['/favicon.ico', '/favicon.svg'], (req, res) => res.redirect(301, '/img/favicon.png'));
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /akcionar\nDisallow: /soubor/\nAllow: /\n'));
app.get('/api/health', async (req, res) => { try { await H.obsah(); } catch (e) { /* nevadí */ } res.json({ ok: true, holyos: H.stav() }); });

app.use(w(async (req, res) => posli(res.status(404), S.chyba(await H.obsah(), 'Stránka nenalezena', 'Tahle stránka neexistuje.'), true)));
app.use((err, req, res, next) => { console.error('[elvios]', err); res.status(500).send('Chyba serveru'); });

app.listen(PORT, () => console.log('[elvios] běží na portu ' + PORT));
