// Best Series — minimální statický server pro prezentační web (bez závislostí)
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = process.env.PORT || 3000;
const HOLYOS_URL = String(process.env.HOLYOS_URL || 'https://app.holyos.cz').replace(/\/$/, '');
const TYPY = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml'
};

http.createServer((req, res) => {
  // Poptávka z formuláře → HolyOS (Soukromé → Poptávky webu). Přeposílá se na veřejné API, IP návštěvníka jde s sebou.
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
  let url = decodeURIComponent(req.url.split('?')[0]);
  if (url === '/') url = '/index.html';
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
}).listen(PORT, () => console.log('Web běží na portu ' + PORT));
