// Kde pereme (kdepereme.cz) — veřejný web sítě samoobslužných prádelen.
// Samostatná Railway služba. Vlastní databázi nemá: obsah (provozovny, ceník,
// FAQ, texty) spravuje Tomáš v HolyOS v modulu „Kde pereme" a tenhle server si
// ho tahá přes servisní JWT (obsah.js).
'use strict';
const express = require('express');
const path = require('path');
const OBSAH = require('./obsah');
const S = require('./stranky');

const PORT = process.env.PORT || 8080;
const PUBLIC_URL = String(process.env.PUBLIC_URL || 'https://www.kdepereme.cz').replace(/\/$/, '');
const KANON_HOST = PUBLIC_URL.replace(/^https?:\/\//, '');
const url = { zaklad: PUBLIC_URL };

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin'); next(); });

// Jedna adresa, jedna stránka. www a bez www by jinak byly pro vyhledávač dva
// weby a síla odkazů by se mezi ně rozdělila. Přepisujeme jen druhou variantu
// téhož jména — Railway doména ani healthcheck se tím nedotknou.
app.use((req, res, next) => {
  const host = String(req.headers.host || '').toLowerCase();
  const druha = KANON_HOST.startsWith('www.') ? KANON_HOST.slice(4) : 'www.' + KANON_HOST;
  if (host === druha) return res.redirect(301, PUBLIC_URL + req.originalUrl);
  next();
});

// Staré adresy webu (/cs/map/ …) — ať odkazy odjinud a pozice ve vyhledávání nespadnou do 404.
const STARE = {
  '/cs': '/', '/cs/': '/',
  '/cs/map': '/provozovny', '/cs/map/': '/provozovny',
  '/cs/faq': '/faq', '/cs/faq/': '/faq',
  '/cs/pricing': '/cenik', '/cs/pricing/': '/cenik',
  '/cs/press': '/media', '/cs/press/': '/media',
  '/cs/contact': '/kontakt', '/cs/contact/': '/kontakt',
  '/mapa': '/provozovny', '/pricing': '/cenik', '/contact': '/kontakt',
};
app.use((req, res, next) => {
  const c = STARE[req.path];
  if (c) return res.redirect(301, c);
  // koncové lomítko pryč (/cenik/ → /cenik)
  if (req.path.length > 1 && req.path.endsWith('/')) return res.redirect(301, req.path.slice(0, -1) + (req.url.slice(req.path.length) || ''));
  next();
});

// Fotky (nepovinné) — co leží v public/foto/, to si stránky samy vyzvednou.
app.use('/fonty', express.static(path.join(__dirname, 'public', 'fonty'), { maxAge: '30d', fallthrough: false })); // písma u nás, ne z Google Fonts
app.use('/foto', express.static(path.join(__dirname, 'public', 'foto'), { maxAge: '7d', fallthrough: true }));

const posli = (res, html) => res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'public, max-age=60').send(html);
const stranka = (fn) => async (req, res, next) => { try { posli(res, fn(await OBSAH.obsah(), url)); } catch (e) { next(e); } };

// Hledání místa (město / adresa → souřadnice) pro „nejbližší prádelnu". Prohlížeč se neptá
// OpenStreetMap napřímo: odpovědi držíme v paměti a hlídáme počet dotazů (Nominatim: max ~1/s).
const GEO_CACHE = new Map();
let geoPosledni = 0;
const geoIp = new Map();
const ZEME_OK = new Set(['CZ', 'SK', 'PL', 'IE']);
async function nominatim(q) {
  const u = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=cs&countrycodes=cz,sk,pl,ie&q=' + encodeURIComponent(q);
  const r = await fetch(u, { headers: { 'User-Agent': 'kdepereme.cz (vyhledani nejblizsi pradelny)' }, signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  return Array.isArray(j) && j[0] ? { lat: Number(j[0].lat), lng: Number(j[0].lon), nazev: String(j[0].display_name || q).split(',').slice(0, 2).join(',') } : null;
}
// Photon (komoot) — toleruje překlepy a chybějící diakritiku; přednost má Česko (bias na střed ČR)
async function photonVse(q, limit) {
  const u = 'https://photon.komoot.io/api/?limit=' + (limit || 8) + '&lat=49.8&lon=15.5&q=' + encodeURIComponent(q);
  const r = await fetch(u, { headers: { 'User-Agent': 'kdepereme.cz (vyhledani nejblizsi pradelny)' }, signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  return (j.features || []).filter((f) => f && f.properties && ZEME_OK.has(String(f.properties.countrycode || '').toUpperCase())).map((f) => {
    const pr = f.properties, c = f.geometry.coordinates;
    const misto = pr.name || pr.city || pr.town || pr.village || '';
    const kde = [pr.street && pr.housenumber ? pr.street + ' ' + pr.housenumber : pr.street, pr.city && pr.city !== misto ? pr.city : '', pr.county || pr.state].filter(Boolean)[0] || '';
    return { lat: c[1], lng: c[0], nazev: misto, popis: kde, typ: pr.osm_value || '' };
  });
}
async function photon(q) { const a = await photonVse(q, 5).catch(() => []); return a[0] || null; }

// Našeptávač pro pole „Město nebo adresa" (od 3 znaků, toleruje překlepy)
const NAS_CACHE = new Map();
app.get('/api/naseptat', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q.length < 3) return res.json([]);
  const k = q.toLowerCase();
  if (NAS_CACHE.has(k)) return res.json(NAS_CACHE.get(k));
  try {
    const a = (await photonVse(q, 10)).filter((x) => x.nazev).slice(0, 6);
    if (NAS_CACHE.size > 3000) NAS_CACHE.clear();
    NAS_CACHE.set(k, a); res.json(a);
  } catch (e) { res.json([]); }
});

app.get('/api/geo', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (q.length < 2) return res.status(400).json({ error: 'Zadejte město nebo adresu.' });
  const klic = q.toLowerCase();
  if (GEO_CACHE.has(klic)) return res.json(GEO_CACHE.get(klic));
  const ip = req.ip || 'x', ted = Date.now();
  const z = (geoIp.get(ip) || []).filter((t) => ted - t < 60000);
  if (z.length >= 20) return res.status(429).json({ error: 'Příliš mnoho hledání, zkuste to za chvíli.' });
  z.push(ted); geoIp.set(ip, z);
  const cekej = Math.max(0, geoPosledni + 1100 - ted); geoPosledni = ted + cekej;
  if (cekej) await new Promise((r) => setTimeout(r, cekej));
  try {
    let v = await nominatim(q);
    if (!v) v = await photon(q); // překlepy: Photon (OpenStreetMap) hledá i „podobné" názvy
    if (!v) v = { nenalezeno: true };
    if (GEO_CACHE.size > 2000) GEO_CACHE.clear();
    GEO_CACHE.set(klic, v);
    res.json(v);
  } catch (e) { res.status(502).json({ error: 'Hledání místa teď nefunguje, zkuste prosím „Moje poloha".' }); }
});

// Vzdálenost po silnici (autem) z hledaného místa k nejbližším prádelnám — OSRM (OpenStreetMap).
// GET /api/trasy?z=lat,lng&do=lat,lng;lat,lng;…  (max 10 cílů) → { km:[…], min:[…] }
const TRASY_CACHE = new Map();
app.get('/api/trasy', async (req, res) => {
  const num = (t) => { const [a, b] = String(t || '').split(',').map(Number); return isFinite(a) && isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 ? [a, b] : null; };
  const z = num(req.query.z); const cile = String(req.query.do || '').split(';').map(num).filter(Boolean).slice(0, 10);
  if (!z || !cile.length) return res.status(400).json({ error: 'Chybí souřadnice' });
  const zr = (x) => x.map((v) => v.toFixed(4)).join(',');
  const klic = zr(z) + '|' + cile.map(zr).join(';');
  if (TRASY_CACHE.has(klic)) return res.json(TRASY_CACHE.get(klic));
  try {
    const body = [z].concat(cile).map(([la, ln]) => ln.toFixed(5) + ',' + la.toFixed(5)).join(';');
    const u = 'https://router.project-osrm.org/table/v1/driving/' + body + '?sources=0&annotations=distance,duration';
    const r = await fetch(u, { headers: { 'User-Agent': 'kdepereme.cz (vzdalenost k pradelne)' }, signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (j.code !== 'Ok') throw new Error(j.code || 'OSRM');
    const out = { km: j.distances[0].slice(1).map((m) => (m == null ? null : m / 1000)), min: j.durations[0].slice(1).map((s2) => (s2 == null ? null : s2 / 60)) };
    if (TRASY_CACHE.size > 3000) TRASY_CACHE.clear();
    TRASY_CACHE.set(klic, out);
    res.json(out);
  } catch (e) { res.status(502).json({ error: 'Trasy teď nejdou spočítat' }); }
});

app.get('/', stranka(S.domu));
const GEO = require('./geo');
app.get('/provozovny', async (req, res, next) => {
  try {
    const o = await OBSAH.obsah();
    const o2 = Object.assign({}, o, { provozovny: GEO.doplnit(o.provozovny), _geo: GEO.pocty(o.provozovny) }); GEO.spust();
    posli(res, S.provozovny(o2, url));
  } catch (e) { next(e); }
});
// při startu rovnou dohledat chybějící souřadnice (na pozadí)
setTimeout(() => { OBSAH.obsah().then((o) => { GEO.doplnit(o.provozovny); GEO.spust(); }).catch(() => {}); }, 5000);
app.get('/cenik', stranka(S.cenik));
app.get('/faq', stranka(S.faq));
app.get('/kontakt', stranka(S.kontakt));
app.get('/zasady', stranka(S.zasady));
app.get('/media', stranka(S.media));

// ── Co čte robot ──────────────────────────────────────────────────────────
const STRANKY = [
  { cesta: '/', priorita: '1.0', zmena: 'weekly' },
  { cesta: '/provozovny', priorita: '0.9', zmena: 'weekly' },
  { cesta: '/cenik', priorita: '0.8', zmena: 'monthly' },
  { cesta: '/faq', priorita: '0.7', zmena: 'monthly' },
  { cesta: '/kontakt', priorita: '0.5', zmena: 'yearly' },
  { cesta: '/media', priorita: '0.3', zmena: 'yearly' },
];

app.get('/sitemap.xml', (req, res) => {
  const dnes = new Date().toISOString().slice(0, 10);
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    STRANKY.map((s) => `  <url><loc>${PUBLIC_URL}${s.cesta === '/' ? '/' : s.cesta}</loc><lastmod>${dnes}</lastmod><changefreq>${s.zmena}</changefreq><priority>${s.priorita}</priority></url>`).join('\n') +
    '\n</urlset>\n';
  res.set('Content-Type', 'application/xml; charset=utf-8').set('Cache-Control', 'public, max-age=3600').send(xml);
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send('User-agent: *\nAllow: /\n\nSitemap: ' + PUBLIC_URL + '/sitemap.xml\n');
});

app.get('/favicon.svg', (req, res) => {
  res.set('Content-Type', 'image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(
    // stejné jako logo v hlavičce: zaoblený čtverec s přechodem + kapka
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#5eead4"/><stop offset="1" stop-color="#0ea5a4"/></linearGradient></defs>' +
    '<rect width="64" height="64" rx="20" fill="url(#g)"/>' +
    '<g transform="translate(14 13) scale(1.5)" fill="none" stroke="#06231f" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 3s6 6.4 6 10.3A6 6 0 0 1 6 13.3C6 9.4 12 3 12 3z"/></g></svg>');
});

app.get('/api/health', async (req, res) => {
  // Obsah si vyžádáme, ne jen nakoukneme do cache: po restartu kontejneru je
  // cache prazdna a healthcheck by hlasil nouzovy obsah i tam, kde je vse v poradku.
  try { await OBSAH.obsah(); } catch (e) { /* stav si prebereme nize */ }
  const st = OBSAH.stav();
  res.json({ ok: true, obsah: st.maData ? 'načten' : 'nouzový', chyba: st.chyba || null, cas: new Date().toISOString() });
});

// Ruční shození cache (po úpravě obsahu v HolyOS se dá vynutit okamžitě).
app.get('/api/obnovit', (req, res) => {
  if (!process.env.KP_SSO_SECRET || req.query.k !== process.env.KP_SSO_SECRET) return res.status(403).json({ error: 'Neautorizováno' });
  OBSAH.zahodCache();
  res.json({ ok: true });
});

app.use(async (req, res) => {
  try { res.status(404); posli(res, S.nenalezeno(await OBSAH.obsah(), url)); }
  catch (e) { res.status(404).type('text/plain').send('Stránka nenalezena'); }
});

app.use((err, req, res, next) => {
  console.error('[kdepereme]', err && err.stack || err);
  res.status(500).type('text/plain; charset=utf-8').send('Na webu se něco pokazilo. Zkuste to prosím za chvíli znovu.');
});

app.listen(PORT, () => console.log('[kdepereme] poslouchám na ' + PORT + ', veřejná adresa ' + PUBLIC_URL));
