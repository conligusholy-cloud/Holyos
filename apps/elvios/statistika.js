// Statistiky webu: každé zobrazení HTML stránky se zapíše (bez cookies, bez IP adresy) a po dávkách odešle do HolyOS.
// Návštěvník = krátký otisk (IP + prohlížeč + den + sůl) — mění se každý den, nedá se dohledat ani spojit mezi dny.
'use strict';
const crypto = require('crypto');
const H = require('./holyos');

const SUL = process.env.ELVIOS_STAT_SALT || H.SECRET || 'elvios';
const BOT = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|preview|headless|lighthouse|pingdom|uptime|monitor|curl|wget|python|axios|node-fetch|go-http|java\/|scrapy|httpclient|okhttp|postman|ahrefs|semrush|mj12|dotbot|petalbot|yandex|baidu|duckduck|gptbot|claude|chatgpt|perplexity|bytespider|amazonbot|applebot/i;
let fronta = [];

function zarizeni(ua) {
  const device = /ipad|tablet|kindle|silk/i.test(ua) || (/android/i.test(ua) && !/mobile/i.test(ua)) ? 'tablet' : /mobi|iphone|ipod|android|windows phone/i.test(ua) ? 'mobil' : 'desktop';
  const browser = /edg\//i.test(ua) ? 'Edge' : /opr\/|opera/i.test(ua) ? 'Opera' : /samsungbrowser/i.test(ua) ? 'Samsung' : /firefox|fxios/i.test(ua) ? 'Firefox' : /chrome|crios/i.test(ua) ? 'Chrome' : /safari/i.test(ua) ? 'Safari' : 'jiný';
  const os = /windows/i.test(ua) ? 'Windows' : /iphone|ipad|ipod/i.test(ua) ? 'iOS' : /android/i.test(ua) ? 'Android' : /mac os|macintosh/i.test(ua) ? 'macOS' : /linux|x11/i.test(ua) ? 'Linux' : 'jiný';
  return { device, browser, os };
}
function referrer(req, vlastniHost) {
  const r = String(req.headers.referer || '');
  if (!r) return null;
  try { const h = new URL(r).hostname.replace(/^www\./, '').toLowerCase(); return h && h !== vlastniHost ? h.slice(0, 120) : null; } catch (e) { return null; }
}
function zaznam(req, res, role, vlastniHost) {
  const ua = String(req.headers['user-agent'] || '');
  const q = req.query || {};
  const cesta = String(req.path || '/').replace(/\/+$/, '') || '/';
  const jazyk = cesta === '/en' || cesta.startsWith('/en/') ? 'en' : 'cs';
  const den = new Date().toISOString().slice(0, 10);
  const ip = String(req.ip || req.headers['x-forwarded-for'] || '');
  const visitor = crypto.createHash('sha256').update(ip + '|' + ua + '|' + den + '|' + SUL).digest('hex').slice(0, 16);
  const z = zarizeni(ua);
  const c = (v) => (v ? String(v).slice(0, 80) : null);
  return { at: new Date().toISOString(), path: cesta.slice(0, 200), lang: jazyk, ref_host: referrer(req, vlastniHost),
    utm_source: c(q.utm_source), utm_medium: c(q.utm_medium), utm_campaign: c(q.utm_campaign),
    device: z.device, browser: z.browser, os: z.os, visitor, role, status: res.statusCode, is_bot: !ua || BOT.test(ua) };
}
async function odesli() {
  if (!fronta.length || !H.SECRET) return;
  const davka = fronta.splice(0, 500);
  try { await H.api('POST', '/stat', { zobrazeni: davka }); }
  catch (e) { if (fronta.length < 5000) fronta.unshift(...davka); console.warn('[elvios] statistiky se neodeslaly:', e.message); }
}
// middleware: zapíše jen úspěšné HTML stránky (ne soubory, obrázky ani API)
function middleware(role, vlastniHost) {
  return (req, res, next) => {
    if (req.method !== 'GET' || /^\/(img|api|soubor|favicon|robots|sitemap)/.test(req.path)) return next();
    res.on('finish', () => {
      try {
        if (!/text\/html/.test(String(res.getHeader('Content-Type') || ''))) return;
        fronta.push(zaznam(req, res, role(req), vlastniHost));
        if (fronta.length >= 50) odesli();
      } catch (e) { /* statistiky nikdy nesmí shodit web */ }
    });
    next();
  };
}
function start() { setInterval(odesli, 30000).unref(); process.on('SIGTERM', () => { odesli().finally(() => process.exit(0)); }); }

module.exports = { middleware, start };
