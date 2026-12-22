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
Object.assign(S, require('./stranky2')); // stránky verze 2 (předlohy 12/2026)
const P = require('./portal');
const C = require('./cekarna');
const PREKLAD = require('./preklad');
const STAT = require('./statistika');

const PORT = process.env.PORT || 8080;
const PUBLIC_URL = String(process.env.PUBLIC_URL || 'https://www.elvios-corp.com').replace(/\/$/, '');
const KANON_HOST = PUBLIC_URL.replace(/^https?:\/\//, '');
const SESS_SECRET = process.env.ELVIOS_SESSION_SECRET || H.SECRET;
const COOKIE = 'elv_akc', ZCOOKIE = 'elv_zaj';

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
const cookieStr = (n, val, maxAge) => n + '=' + encodeURIComponent(val) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + maxAge;
const nastavCookie = (res, val, maxAge) => res.append('Set-Cookie', cookieStr(COOKIE, val, maxAge));
// relace registrovaného zájemce (investorská zóna / čekárna)
function zajemce(req) {
  const m = /(?:^|;\s*)elv_zaj=([^;]+)/.exec(req.headers.cookie || '');
  if (!m || !SESS_SECRET) return null;
  try { return jwt.verify(decodeURIComponent(m[1]), SESS_SECRET, { audience: 'elvios-zona' }).zid; } catch (e) { return null; }
}
const nastavZaj = (res, zid) => res.append('Set-Cookie', cookieStr(ZCOOKIE, zid ? jwt.sign({ zid }, SESS_SECRET, { audience: 'elvios-zona', expiresIn: '30d' }) : '', zid ? 30 * 86400 : 0));
const prihlasen = (req) => !!(akcionar(req) || zajemce(req));
// Statistiky návštěv (bez cookies a IP): role návštěvníka podle přihlášení
STAT.start();
app.use(STAT.middleware((req) => (akcionar(req) ? 'akcionar' : zajemce(req) ? 'zajemce' : 'anonym'), KANON_HOST.replace(/^www\./, '')));
// Fotky nahrané v HolyOS nahradí výchozí soubory; v HTML dostanou ?v=verze (obejití cache prohlížeče)
let FOTKY = {};
const obsahPuvodni = H.obsah; H.obsah = async () => { const o = await obsahPuvodni(); FOTKY = (o && o.fotky) || {}; return o; };
function sFotkami(html) { return Object.keys(FOTKY).length ? String(html).replace(/\/img\/foto\/([\w-]+)\.jpg/g, (m, n) => (FOTKY[n] ? m + '?v=' + FOTKY[n] : m)) : html; }
const posli = (res, html, soukrome) => res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', soukrome ? 'private, no-store' : 'public, max-age=60').send(sFotkami(html));
const w = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };

const STR = { '/': 'domu', '/o-spolecnosti': 'oSpolecnosti', '/vize': 'vize', '/proc-pradelny': 'procPradelny', '/reseni': 'reseni', '/investori': 'investori', '/udrzitelnost': 'udrzitelnost', '/media': 'media', '/zasady': 'zasady', '/oblasti': 'oblasti' };
Object.entries(STR).forEach(([cesta, fn]) => app.get(cesta, w(async (req, res) => posli(res, S[fn](await H.obsah(), prihlasen(req)), true))));
// ── Anglická verze veřejných stránek: /en/... = česká stránka přeložená slovníkem (preklad.js, HolyOS + Claude) ──
const naEn = (html) => {
  let h = PREKLAD.preloz(html, 'cs>en');
  h = h.replace('<html lang="cs">', '<html lang="en">').replace('content="cs_CZ"', 'content="en_GB"').replace('class="jcs on"', 'class="jcs"').replace('class="jen"', 'class="jen on"');
  h = h.replace(/(<link rel="canonical" href="https:\/\/www\.elvios-corp\.com)(\/[^"]*)"/, (m, a, c) => a + '/en' + (c === '/' ? '' : c) + '"')
    .replace(/(<meta property="og:url" content="https:\/\/www\.elvios-corp\.com)(\/[^"]*)"/, (m, a, c) => a + '/en' + (c === '/' ? '' : c) + '"');
  // interní odkazy na veřejné stránky → anglické verze
  return h.replace(/href="(\/[a-z-]*)((?:#[^"]*)?)"/g, (m, c, hash) => (c === '/' || STR[c] || c === '/kontakt' || c === '/oblasti') ? `href="/en${c === '/' ? '' : c}${hash}"` : m);
};
const EN = Object.assign({}, STR, { '/kontakt': 'kontakt' });
Object.entries(EN).forEach(([cesta, fn]) => app.get('/en' + (cesta === '/' ? '' : cesta), w(async (req, res) => posli(res, naEn(S[fn](await H.obsah(), prihlasen(req))), true))));
app.get('/en/', (req, res) => res.redirect(301, '/en'));
PREKLAD.start({ HOLYOS_URL: String(process.env.HOLYOS_URL || 'https://holyos.cz').replace(/\/$/, ''), SECRET: H.SECRET, zdroje: ['stranky.js', 'stranky2.js'].map((f) => path.join(__dirname, f)) });
// předehřátí: po startu projdeme všechny stránky, ať se chybějící věty přeloží dřív, než je někdo otevře
setTimeout(async () => { try { const o = await H.obsah(); Object.values(EN).forEach((fn) => { try { PREKLAD.preloz(S[fn](o, false), 'cs>en'); } catch (e) {} }); } catch (e) { console.warn('[elvios-i18n] předehřátí:', e.message); } }, 20000).unref();
['/oznameni', '/dokumenty'].forEach((c) => app.get(c, (req, res) => res.redirect(301, '/media')));
app.get('/kontakt', w(async (req, res) => posli(res, S.kontakt(await H.obsah(), prihlasen(req), req.query.ok ? { ok: true, text: 'Děkujeme, nabídku lokality jsme přijali. Ozveme se vám.' } : null), true)));
app.post('/kontakt/lokalita', express.json({ limit: '40mb' }), w(async (req, res) => {
  const b = req.body || {};
  if (b.web) return res.json({ ok: true }); // past na roboty
  if (b.souhlas !== '1') return res.status(400).json({ error: 'Potvrďte prosím souhlas se zpracováním údajů.' });
  try { await H.api('POST', '/poptavka/lokalita', Object.assign({}, b, { ip: req.ip })); res.json({ ok: true }); }
  catch (e) { res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.status && e.status < 500 ? e.message : 'Odeslání se teď nepodařilo. Zkuste to prosím za chvíli, nebo nám napište e-mail.' }); }
}));

// ── Registrace a přihlášení do investorské zóny ──
app.get('/registrace', w(async (req, res) => {
  if (zajemce(req)) return res.redirect(302, '/zona');
  const q = req.query || {}, cele = String(q.jmeno || '').trim().split(/\s+/);
  posli(res, S.registrace(await H.obsah(), prihlasen(req), { data: { jmeno: cele.length > 1 ? cele.slice(0, -1).join(' ') : cele[0] || '', prijmeni: cele.length > 1 ? cele[cele.length - 1] : '', email: q.email, castka: q.castka } }), true);
}));
app.post('/registrace', w(async (req, res) => {
  const o = await H.obsah(), b = req.body || {}, data = { jmeno: b.jmeno, prijmeni: b.prijmeni, email: b.email, castka: b.castka, info: b.info === '1' ? '1' : '0' };
  const chyba = (text) => posli(res.status(400), S.registrace(o, false, { zprava: { ok: false, text }, data }), true);
  if (b.web) return posli(res, S.registrace(o, false, { zprava: { ok: true, text: 'Děkujeme. Poslali jsme vám e-mail s odkazem pro dokončení registrace.' } }), true);
  if (String(b.heslo || '') !== String(b.heslo2 || '')) return chyba('Hesla se neshodují.');
  if (b.souhlas !== '1') return chyba('Pro registraci je potřeba souhlas se zásadami ochrany osobních údajů.');
  try { await H.api('POST', '/registrace', { jmeno: b.jmeno, prijmeni: b.prijmeni, email: b.email, heslo: b.heslo, info: b.info === '1', castka: b.castka }); }
  catch (e) { return chyba(e.status === 400 ? e.message : 'Registrace je teď dočasně nedostupná. Zkuste to prosím za chvíli.'); }
  posli(res, S.registrace(o, false, { zprava: { ok: true, text: 'Děkujeme! Na váš e-mail jsme poslali odkaz pro potvrzení registrace.' } }), true);
}));
app.get('/registrace/overit', w(async (req, res) => {
  try { const r = await H.api('POST', '/registrace/overit', { t: String(req.query.t || '') }); nastavZaj(res, r.zid); res.redirect(302, '/zona?m=' + encodeURIComponent('ok:E-mail je potvrzený. Vítejte v investorské zóně!')); }
  catch (e) { posli(res, S.prihlaseniZona(await H.obsah(), { zprava: { ok: false, text: e.message || 'Odkaz je neplatný.' } }), true); }
}));
app.get('/investor', w(async (req, res) => {
  if (zajemce(req)) return res.redirect(302, '/zona');
  if (akcionar(req)) return res.redirect(302, '/akcionar');
  posli(res, S.prihlaseniZona(await H.obsah(), { rezim: req.query.zapomenute ? 'zapomenute' : '' }), true);
}));
app.post('/investor/prihlaseni', w(async (req, res) => {
  const email = String(req.body.email || '');
  try { const r = await H.api('POST', '/zajemce/prihlaseni', { email, heslo: String(req.body.heslo || '') }); nastavZaj(res, r.zid); res.redirect(303, '/zona'); }
  catch (e) { posli(res.status(e.status === 429 ? 429 : 401), S.prihlaseniZona(await H.obsah(), { email, zprava: { ok: false, text: e.status && e.status < 500 ? e.message : 'Přihlášení je teď dočasně nedostupné.' } }), true); }
}));
app.post('/investor/zapomenute', w(async (req, res) => {
  try { await H.api('POST', '/zajemce/zapomenute', { email: String(req.body.email || '') }); } catch (e) { console.warn('[elvios] zapomenuté heslo:', e.message); }
  posli(res, S.prihlaseniZona(await H.obsah(), { zprava: { ok: true, text: 'Pokud je e-mail registrovaný, poslali jsme na něj odkaz pro nastavení nového hesla. Platí 1 hodinu.' } }), true);
}));
app.get('/investor/nove-heslo', w(async (req, res) => posli(res, S.noveHeslo(await H.obsah(), String(req.query.t || '')), true)));
app.post('/investor/nove-heslo', w(async (req, res) => {
  const t = String(req.body.t || '');
  if (String(req.body.heslo || '') !== String(req.body.heslo2 || '')) return posli(res.status(400), S.noveHeslo(await H.obsah(), t, { ok: false, text: 'Hesla se neshodují.' }), true);
  try { const r = await H.api('POST', '/zajemce/nove-heslo', { t, heslo: String(req.body.heslo || '') }); nastavZaj(res, r.zid); res.redirect(303, '/zona?m=' + encodeURIComponent('ok:Heslo je nastavené.')); }
  catch (e) { posli(res.status(400), S.noveHeslo(await H.obsah(), t, { ok: false, text: e.message }), true); }
}));

// ── Čekárna pro registrované zájemce (/zona) ──
const zona = (sekce) => w(async (req, res) => {
  const zid = zajemce(req); if (!zid) return res.redirect(302, '/investor');
  let d;
  try { d = await H.api('GET', '/zajemce/' + encodeURIComponent(zid)); }
  catch (e) { if (e.status === 404) { nastavZaj(res, ''); return res.redirect(302, '/investor'); } throw e; }
  d.zprava = String(req.query.m || '').slice(0, 300);
  posli(res, C.SEKCE[sekce](d), true);
});
Object.keys(C.SEKCE).forEach((k) => app.get('/zona' + (k ? '/' + k : ''), zona(k)));
app.get('/zona/odhlasit', (req, res) => { nastavZaj(res, ''); res.redirect(302, '/'); });
const zonaAkce = (cesta, zpet, ok, telo) => w(async (req, res) => {
  const zid = zajemce(req); if (!zid) return res.redirect(302, '/investor');
  let m;
  try { await H.api('POST', '/zajemce/' + encodeURIComponent(zid) + cesta, telo(req)); m = 'ok:' + ok; }
  catch (e) { m = 'err:' + (e.status && e.status < 500 ? e.message : 'Nepodařilo se to. Zkuste to prosím znovu.'); }
  res.redirect(303, zpet + '?m=' + encodeURIComponent(m));
});
app.post('/zona/rezervace', zonaAkce('/rezervace', '/zona', 'Rezervace je uložená. Potvrzení jsme vám poslali e-mailem.', (req) => ({ pocet: req.body.pocet, poznamka: req.body.poznamka, souhlas: req.body.souhlas })));
app.post('/zona/overeni', zonaAkce('/overeni', '/zona/overeni', 'Žádost o ověření jsme přijali. Ozveme se vám.', (req) => ({ zpusob: req.body.zpusob, telefon: req.body.telefon, kdy_volat: req.body.kdy_volat })));
app.post('/zona/profil', zonaAkce('/profil', '/zona/profil', 'Uloženo.', (req) => ({ info: req.body.info === '1' })));
app.post('/zona/heslo', w(async (req, res, next) => {
  if (String(req.body.nove || '') !== String(req.body.nove2 || '')) return res.redirect(303, '/zona/bezpecnost?m=' + encodeURIComponent('err:Nová hesla se neshodují.'));
  return zonaAkce('/zmena-hesla', '/zona/bezpecnost', 'Heslo je změněné.', (r) => ({ stare: r.body.stare, nove: r.body.nove }))(req, res, next);
}));
app.post('/zona/zrusit', w(async (req, res) => {
  const zid = zajemce(req); if (!zid) return res.redirect(302, '/investor');
  try { await H.api('POST', '/zajemce/' + encodeURIComponent(zid) + '/zrusit', {}); } catch (e) { return res.redirect(303, '/zona/profil?m=' + encodeURIComponent('err:Účet se nepodařilo zrušit. Napište nám prosím e-mail.')); }
  nastavZaj(res, ''); posli(res, S.chyba(await H.obsah(), 'Účet je zrušený', 'Vaše údaje jsme odstranili z evidence zájemců. Děkujeme za váš zájem.'), true);
}));

// Akcionářský účet: /akcionar (přehled) a /akcionar/<sekce>
const ucet = (sekce) => w(async (req, res) => {
  const o = await H.obsah(), sid = akcionar(req);
  if (!sid) return res.redirect(302, '/investor');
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

const fotoCache = new Map();
app.get('/img/foto/:jmeno.jpg', async (req, res, next) => {
  const n = req.params.jmeno; try { await H.obsah(); } catch (e) { /* nevadí */ }
  if (!FOTKY[n]) return next();
  let f = fotoCache.get(n);
  if (!f || f.v !== FOTKY[n]) {
    try {
      const j = await H.api('GET', '/foto/' + encodeURIComponent(n)); let buf = Buffer.from(j.data, 'base64'), typ = j.typ;
      // velké originály (zvětšené 4×) zmenšíme na max. 2400 px a uložíme jako kvalitní JPEG
      try { const sharp = require('sharp'); buf = await sharp(buf).rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 86, progressive: true, mozjpeg: true }).toBuffer(); typ = 'image/jpeg'; } catch (e) { /* bez sharp pošleme originál */ }
      f = { v: FOTKY[n], typ, buf }; fotoCache.set(n, f);
    } catch (e) { return next(); }
  }
  res.set('Content-Type', f.typ || 'image/jpeg').set('Cache-Control', 'public, max-age=604800').send(f.buf);
});
app.use('/img', express.static(path.join(__dirname, 'public'), { maxAge: '7d' }));
app.get(['/favicon.ico', '/favicon.svg'], (req, res) => res.redirect(301, '/img/favicon.png'));
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /akcionar\nDisallow: /zona\nDisallow: /soubor/\nDisallow: /investor/\nAllow: /\nSitemap: ' + PUBLIC_URL + '/sitemap.xml\n'));
app.get('/sitemap.xml', (req, res) => res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + Object.keys(STR).concat(['/kontakt', '/registrace']).map((c) => '<url><loc>' + PUBLIC_URL + c + '</loc></url>').join('') + Object.keys(EN).map((c) => '<url><loc>' + PUBLIC_URL + '/en' + (c === '/' ? '' : c) + '</loc></url>').join('') + '</urlset>'));
app.get('/api/health', async (req, res) => { try { await H.obsah(); } catch (e) { /* nevadí */ } res.json({ ok: true, holyos: H.stav() }); });

app.use(w(async (req, res) => posli(res.status(404), S.chyba(await H.obsah(), 'Stránka nenalezena', 'Tahle stránka neexistuje.'), true)));
app.use((err, req, res, next) => { console.error('[elvios]', err); res.status(500).send('Chyba serveru'); });

app.listen(PORT, () => console.log('[elvios] běží na portu ' + PORT));
