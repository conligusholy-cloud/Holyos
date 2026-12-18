// Best Series — minimální statický server pro prezentační web (bez závislostí)
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = process.env.PORT || 3000;
const HOLYOS_URL = String(process.env.HOLYOS_URL || 'https://app.holyos.cz').replace(/\/$/, '');
const LANGS = ['en', 'de', 'es', 'pl', 'sq', 'pt'];
const TYPY = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml'
};

function handle(req, res) {
  // Poptávka z formuláře → HolyOS (Soukromé → Poptávky webu). Přeposílá se na veřejné API, IP návštěvníka jde s sebou.
  // Statistika návštěvnosti → HolyOS (Best Series - WEB → Návštěvnost). Odpověď hned, přeposlání na pozadí.
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/stat') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 8000) req.destroy(); });
    req.on('end', () => {
      res.writeHead(204, { 'Cache-Control': 'no-store' }); res.end();
      try {
        const data = JSON.parse(body || '{}');
        data.ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        data.ua = String(req.headers['user-agent'] || '').slice(0, 300);
        fetch(HOLYOS_URL + '/api/public/bs-web/hit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(8000) }).catch(() => {});
      } catch (e) { /* neplatná data */ }
    });
    return;
  }
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/poptavka') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 30000) req.destroy(); });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body || '{}');
        data.ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        data.ua = String(req.headers['user-agent'] || '').slice(0, 300);
        data.source = 'bestseries.cz';
        const r = await fetch(HOLYOS_URL + '/api/public/bs-web/inquiry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(15000) });
        const txt = await r.text();
        res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(txt);
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Poptávku se nepodařilo odeslat, zkuste to prosím znovu.' }));
      }
    });
    return;
  }
  // Zásady ochrany osobních údajů a cookies: /zasady (česky), /en/zasady, /de/zasady… (ostatní jazyky anglicky)
  const mZ = req.url.split('?')[0].match(/^\/(?:([a-z]{2})\/)?zasady\/?$/);
  if (mZ && (req.method === 'GET' || req.method === 'HEAD') && (!mZ[1] || LANGS.includes(mZ[1]))) {
    const lang = mZ[1] || 'cs';
    const ZS = require('./zasady');
    const obsah = ZS.zasadyHtml({ lang, web: 'www.bestseries.cz',
      zpracovani: [
        { ucel: { cs: 'Vyřízení poptávky z formuláře', en: 'Handling your enquiry from the form' }, udaje: { cs: 'jméno, e-mail, telefon, firma, text zprávy, vybraný model', en: 'name, e-mail, phone, company, message, selected model' }, zaklad: 'smlouva', doba: { cs: '3 roky od posledního kontaktu', en: '3 years from last contact' } },
        { ucel: { cs: 'Statistika návštěvnosti (jen se souhlasem)', en: 'Visit statistics (consent only)' }, udaje: { cs: 'anonymní ID prohlížeče, navštívené části webu, kliknutí na tlačítka, zdroj návštěvy, IP adresa a prohlížeč', en: 'anonymous browser ID, sections visited, button clicks, traffic source, IP address and browser' }, zaklad: 'souhlas', doba: { cs: '12 měsíců', en: '12 months' } },
      ],
      cookies: [ZS.COOKIE_SOUHLAS,
        { nazev: 'bs_lang', kat: 'nez', ucel: { cs: 'Zapamatuje zvolený jazyk webu.', en: 'Remembers the chosen language.' }, doba: { cs: '1 rok', en: '1 year' } },
        { nazev: 'bs_vid', kat: 'stat', ucel: { cs: 'Anonymní ID návštěvníka pro statistiku návštěvnosti.', en: 'Anonymous visitor ID for visit statistics.' }, doba: { cs: '12 měsíců', en: '12 months' } },
        { nazev: 'bs_s (sessionStorage)', kat: 'stat', ucel: { cs: 'Rozlišení jedné návštěvy.', en: 'Identifies a single visit.' }, doba: { cs: 'do zavření prohlížeče', en: 'until the browser is closed' } }],
      tretistrany: [{ cs: 'Mapa: mapové podklady a knihovna pro zobrazení mapy se načítají od externích poskytovatelů — při zobrazení mapy se jim předá vaše IP adresa; cookies nenastavují.', en: 'Map: map tiles and the map library are loaded from external providers — your IP address is passed to them when the map loads; they set no cookies.' }],
      prijemci: [ZS.PRIJEMCI.railway, ZS.PRIJEMCI.holyos, ZS.PRIJEMCI.ms] });
    const titul = lang === 'cs' ? 'Ochrana osobních údajů a cookies — Best Series' : 'Privacy & cookies — Best Series';
    const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titul}</title><link rel="icon" href="/favicon.ico">
<style>body{margin:0;background:#0b0f17;color:#c9d2df;font:16px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}.w{padding:32px 22px 60px}.zpet{color:#6aa8ff;text-decoration:none;display:inline-block;margin:0 0 22px}h1,h2,b{color:#fff}a{color:#6aa8ff}${ZS.ZASADY_CSS}</style></head>
<body><div class="w"><div class="zasady" style="margin-bottom:0"><a class="zpet" href="${lang === 'cs' ? '/' : '/' + lang + '/'}">← Best Series</a></div>${obsah}</div>
<script src="/cookie-consent.js" data-policy="${lang === 'cs' ? '' : '/' + lang}/zasady" data-accent="#2f7bff" data-bez-marketingu></script></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(req.method === 'HEAD' ? '' : html);
  }
  const query = new URLSearchParams(req.url.split('?')[1] || '');
  // Skenery posílají vadné adresy (nulové bajty, neplatné %-kódování, .aws, .env…) — takové požadavky jen odmítneme
  let url;
  try { url = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); return res.end('Chybný požadavek'); }
  if (url.includes('\0') || /(^|\/)\.(?!well-known(\/|$))/.test(url) || url.includes('..')) { res.writeHead(404); return res.end('Nenalezeno'); }

  // Jazykové verze: /en/, /de/, /es/, /pl/, /sq/, /pt/ (čeština je na /)
  const cookies = Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]));
  const setLang = (l) => 'bs_lang=' + l + '; Path=/; Max-Age=31536000; SameSite=Lax';
  if (url === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
    // Ruční volba jazyka (přepínač) se pamatuje v cookie
    if (query.get('lang') === 'cs') { res.writeHead(302, { Location: '/', 'Set-Cookie': setLang('cs'), 'Cache-Control': 'no-store' }); return res.end(); }
    // Nový návštěvník: jazyk podle prohlížeče, jinak čeština (roboti bez Accept-Language dostanou češtinu)
    let want = LANGS.includes(cookies.bs_lang) || cookies.bs_lang === 'cs' ? cookies.bs_lang : '';
    if (!want) {
      const al = String(req.headers['accept-language'] || '').toLowerCase().split(',').map((x) => x.trim().split(/[;-]/)[0]);
      want = al.find((x) => x === 'cs' || x === 'sk' || LANGS.includes(x)) || '';
      if (want === 'sk') want = 'cs';
    }
    if (want && want !== 'cs') { res.writeHead(302, { Location: '/' + want + '/', Vary: 'Accept-Language, Cookie', 'Cache-Control': 'no-store' }); return res.end(); }
  }
  const mLang = url.match(/^\/([a-z]{2})(\/.*)?$/);
  if (mLang && LANGS.includes(mLang[1])) {
    if (!mLang[2]) { res.writeHead(301, { Location: '/' + mLang[1] + '/' }); return res.end(); }
    res.setHeader('Set-Cookie', setLang(mLang[1]));
  }
  if (url.endsWith('/')) url += 'index.html';
  const file = path.normalize(path.join(ROOT, url));
  // Ochrana proti úniku mimo složku a zákaz servírování zdrojů serveru
  if (!file.startsWith(ROOT) || /server\.js$|package\.json$/.test(file)) {
    res.writeHead(404); return res.end('Nenalezeno');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Nenalezeno'); }
    const ext = path.extname(file).toLowerCase();
    const hlavicky = {
      'Content-Type': TYPY[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400'
    };
    // Podpora Range (potřebné pro přehrávání videa)
    const range = req.headers.range;
    if (range && ext === '.mp4') {
      const [s, e] = range.replace('bytes=', '').split('-');
      const start = parseInt(s, 10);
      const end = e ? parseInt(e, 10) : st.size - 1;
      res.writeHead(206, { ...hlavicky, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...hlavicky, 'Content-Length': st.size });
    fs.createReadStream(file).pipe(res);
  });
}

// Server se nesmí zhroutit kvůli jednomu vadnému požadavku
http.createServer((req, res) => {
  try { handle(req, res); } catch (e) {
    console.error('Chyba požadavku:', e && e.message);
    if (!res.headersSent) res.writeHead(500);
    res.end('Chyba serveru');
  }
}).listen(PORT, () => console.log('Web běží na portu ' + PORT));
process.on('uncaughtException', (e) => console.error('Neošetřená chyba:', e && e.message));
process.on('unhandledRejection', (e) => console.error('Neošetřený slib:', e && e.message));
