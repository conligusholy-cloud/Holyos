// BS2 — soukromá sekce Best Series (www.bestseries2.cz). Samostatná aplikace oddělená od HolyOS:
// vlastní server, DB (DATABASE_URL) i doména. S HolyOS ji pojí jen SSO pro správce (Tomáš, Jan).
//
// Dva druhy přihlášení:
//   • SPRÁVCE — z HolyOS: GET /api/auth/sso/bs2 → /sso?t=<JWT, BS2_SSO_SECRET, 2 min> → cookie bs2_admin (12 h)
//   • UŽIVATEL — e-mail musí být v tabulce supporters (import CSV/XLSX). První přihlášení přes
//     /activate (e-mail → nick + heslo), pak /login nickem nebo e-mailem. Cookie bs2_user (30 dní).
// Env: PORT, DATABASE_URL, BS2_SSO_SECRET, BS2_SESSION_SECRET, HOLYOS_URL, BS2_PUBLIC_URL,
//      BS2_ALLOWED_PIDS (volitelně — čárkami person id správců z HolyOS)

const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const { q, migrate } = require('./db');
const V = require('./views');
const LOC = require('./location');
const LAPP = require('./location-app');
const FL = require('./findlocation');
const LADM = require('./location-admin');
const LSTUDY = require('./location-study');
const { importSupporters, prepareImport, writeImport } = require('./import');
const AI = require('./ai');
const BUILD = require('./build');
const ST = require('./stats');

const PORT = process.env.PORT || 3100;
const SSO_SECRET = process.env.BS2_SSO_SECRET;
const SESSION_SECRET = process.env.BS2_SESSION_SECRET || SSO_SECRET;
const HOLYOS_URL = (process.env.HOLYOS_URL || 'https://app.holyos.cz').replace(/\/$/, '');
const ALLOWED_PIDS = String(process.env.BS2_ALLOWED_PIDS || '').split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isFinite);
const ADMIN_COOKIE = 'bs2_admin', USER_COOKIE = 'bs2_user';

if (!SSO_SECRET) console.warn('[bs2] POZOR: BS2_SSO_SECRET není nastaven — SSO správců nebude fungovat.');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(cookieParser());
// Větší limit těla požadavku — nastavení AI chatu (znalosti po tématech) může mít stovky kB
app.use(express.json({ limit: '8mb', verify: (req, res, buf) => { if (req.originalUrl === '/api/location/stripe-webhook') req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false, limit: '8mb' }));
app.use((req, res, next) => {
  res.set('X-Frame-Options', 'DENY'); res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'same-origin');
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isHttps(req)) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  // CSP: cizí skripty se nespustí, formuláře nejdou odeslat jinam, stránku nelze vložit do iframe. Inline skripty/handlery aplikace jsou povoleny ('unsafe-inline').
  res.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://connect.facebook.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https://www.facebook.com https://connect.facebook.net; media-src 'self' blob:; frame-src https://www.youtube-nocookie.com https://www.youtube.com; object-src 'none'; base-uri 'self'; form-action 'self' https://checkout.stripe.com; frame-ancestors 'none'");
  next();
});
// ---- Meta Pixel + souhlas s cookies (pixel-client.js): vkládá se jen do VEŘEJNÝCH stránek, načte se až po souhlasu ----
const META_PIXEL_ID = String(process.env.META_PIXEL_ID || '1426721986233963').replace(/\D/g, '');
const PIXEL_PATHS = /^\/(cesta(\/|$)|location(\/|$)|findlocation\/?$|arena\/?$|lp\/[a-z0-9-]{1,60}\/?$|home\/?$)/;
app.get('/bs2-pixel.js', (req, res) => {
  let js = '';
  try { js = require('fs').readFileSync(require('path').join(__dirname, 'pixel-client.js'), 'utf8').split('__PIXEL_ID__').join(META_PIXEL_ID); } catch (e) { js = ''; }
  res.set('Cache-Control', 'public, max-age=300').type('application/javascript').send(js);
});
app.use((req, res, next) => {
  if (req.method !== 'GET' || !PIXEL_PATHS.test(req.path)) return next();
  const send = res.send.bind(res);
  res.send = function (body) {
    try {
      if (typeof body === 'string' && /<html/i.test(body) && body.indexOf('/bs2-pixel.js') < 0 && /text\/html/i.test(String(res.get('Content-Type') || 'text/html'))) {
        body = /<head[^>]*>/i.test(body) ? body.replace(/<head[^>]*>/i, (m) => m + '<script src="/bs2-pixel.js"></script>') : body.replace('</body>', '<script src="/bs2-pixel.js"></script></body>');
      }
    } catch (e) { /* stránka se pošle bez pixelu */ }
    return send(body);
  };
  next();
});
// ---- CSRF: každý POST musí přijít z našeho webu (Origin/Referer = náš host). Formuláře navíc nesou token svázaný s relací. ----
const CSRF_SECRET = (SESSION_SECRET || require('crypto').randomBytes(32).toString('hex')) + ':csrf'; // bez záložního předvídatelného klíče
// Token je svázaný s identitou přihlášení (admin uid / uživatel sid), ne se surovou cookie — ta se při SSO / obnovení relace
// přegeneruje a otevřené stránky by pak hlásily „Formulář vypršel". Pro /admin cesty se bere správcovská relace.
function csrfToken(req) {
  const dec = (n) => { try { return require('jsonwebtoken').decode((req.cookies || {})[n] || '') || null; } catch (e) { return null; } };
  const ad = dec('bs2_admin'), us = dec('bs2_user');
  const isAdm = String(req.path || '').startsWith('/admin');
  const id = isAdm && ad ? 'a:' + (ad.uid || ad.pid || ad.username || '') : us ? 'u:' + (us.sid || '') : ad ? 'a:' + (ad.uid || ad.pid || ad.username || '') : '';
  return require('crypto').createHmac('sha256', CSRF_SECRET).update(id).digest('hex').slice(0, 32);
}
app.use((req, res, next) => {
  if (req.method !== 'POST' || req.path === '/sso' || req.path.startsWith('/api/health')) return next();
  const host = req.get('host'); const src = req.get('origin') || req.get('referer') || '';
  if (src) { try { if (new URL(src).host !== host) return res.status(403).send('Požadavek odmítnut (CSRF).'); } catch (e) { return res.status(403).send('Požadavek odmítnut (CSRF).'); } }
  else if (!(req.get('content-type') || '').includes('application/json')) return res.status(403).send('Požadavek odmítnut (CSRF).');
  req.csrfToken = csrfToken(req); next();
});
app.use((req, res, next) => {
  req.csrfToken = req.csrfToken || csrfToken(req);
  if (req.method === 'POST' && (req.get('content-type') || '').includes('application/x-www-form-urlencoded') && req.path !== '/login' && req.path !== '/activate' && req.path !== '/activate/finish' && req.path !== '/forgot' && !req.path.startsWith('/join/') && !req.path.startsWith('/reset/')) {
    if (String((req.body || {})._csrf || '') !== req.csrfToken) return res.status(403).send('Formulář vypršel nebo byl odeslán odjinud — obnovte stránku a zkuste to znovu.');
  }
  next();
});
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// ── Sessions ───────────────────────────────────────────────────────────────
const isHttps = (req) => req.secure || req.get('x-forwarded-proto') === 'https';
function setCookie(req, res, name, payload, maxAgeSec) {
  const t = jwt.sign(payload, SESSION_SECRET, { expiresIn: maxAgeSec });
  res.cookie(name, t, { httpOnly: true, secure: isHttps(req), sameSite: 'lax', maxAge: maxAgeSec * 1000 });
}
function readCookie(req, name) { const t = req.cookies && req.cookies[name]; if (!t || !SESSION_SECRET) return null; try { return jwt.verify(t, SESSION_SECRET); } catch (e) { return null; } }
// Správce BS2 = jen Tomáš Holý a Jan Holý (nezávisle na nastavení HolyOS). BS2_ALLOWED_PIDS může seznam zúžit na konkrétní person id.
function isAllowedAdmin(p) {
  if (!p) return false;
  if (ALLOWED_PIDS.length && !ALLOWED_PIDS.includes(Number(p.pid))) return false;
  const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const parts = norm(p.name).split(/\s+/).filter(Boolean);
  const first = parts[0] || '', last = parts[parts.length - 1] || '';
  return last === 'holy' && (first === 'tomas' || first === 'jan');
}
// ── Volitelné 2FA pro správce (zapne se env BS2_ADMIN_2FA=1): TOTP (Google/Microsoft Authenticator), tajemství per správce v app_settings ──
const USER_2FA_REQUIRED = String(process.env.BS2_USER_2FA || '') !== '0'; // povinné 2FA pro investory (vypnout jen BS2_USER_2FA=0)
const ADMIN_2FA = String(process.env.BS2_ADMIN_2FA || '') !== '0'; // ve výchozím stavu ZAPNUTO (vypnout jen BS2_ADMIN_2FA=0)
const crypto = require('crypto');
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32enc(buf) { let bits = '', out = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)]; return out; }
function b32dec(str) { let bits = '', out = []; for (const c of String(str).toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += B32.indexOf(c).toString(2).padStart(5, '0'); for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); }
function totp(secret, t = Date.now(), step = 30) { const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(t / 1000 / step))); const h = crypto.createHmac('sha1', b32dec(secret)).update(ctr).digest(); const o = h[h.length - 1] & 0xf; const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1000000).toString().padStart(6, '0'); return code; }
function totpOk(secret, code) { const c = String(code || '').replace(/\s/g, ''); if (!/^\d{6}$/.test(c)) return false; for (const d of [-1, 0, 1]) if (totp(secret, Date.now() + d * 30000) === c) return true; return false; }
// Tajemství TOTP se v databázi ukládají šifrovaně (AES-256-GCM, klíč z relačního tajemství); starší čistý text se čte dál
const _tk = () => crypto.createHash('sha256').update('bs2-totp:' + (SESSION_SECRET || '')).digest();
function encSecret(p) { if (!SESSION_SECRET) return p; const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', _tk(), iv); const e = Buffer.concat([c.update(String(p), 'utf8'), c.final()]); return 'e1:' + Buffer.concat([iv, c.getAuthTag(), e]).toString('base64'); }
function decSecret(s) { s = String(s || ''); if (!s.startsWith('e1:')) return s || null; try { const raw = Buffer.from(s.slice(3), 'base64'); const d = crypto.createDecipheriv('aes-256-gcm', _tk(), raw.subarray(0, 12)); d.setAuthTag(raw.subarray(12, 28)); return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'); } catch (e) { return null; } }
const hashCode = (c) => crypto.createHash('sha256').update(String(c).replace(/[^A-Za-z0-9]/g, '').toUpperCase()).digest('hex');
async function adminTotpSecret(pid) { try { const r = await q("SELECT value FROM app_settings WHERE key=$1", ['admin_totp_' + pid]); return decSecret((r.rows[0] || {}).value); } catch (e) { return null; } }
function requireAdmin(req, res, next) {
  const s = readCookie(req, ADMIN_COOKIE);
  if (ADMIN_2FA && s && s.kind === 'admin' && !s.tfa && !req.path.startsWith('/admin/2fa')) return res.redirect('/admin/2fa');
  // Nepřihlášený nikdy nesmí být poslán do HolyOS — admin se dostane jen z menu HolyOS; návštěvník uvidí jen BS2 login
  if (!s || s.kind !== 'admin') return res.redirect('/login');
  if (!isAllowedAdmin(s)) { res.clearCookie(ADMIN_COOKIE); return res.status(403).send(V.errorPage('Přístup odepřen', 'Administrace je dostupná jen Tomáši a Janu Holému.', '/')); }
  req.admin = s; next();
}
async function requireUser(req, res, next, skipConsent) {
  const s = readCookie(req, USER_COOKIE);
  if (!s || s.kind !== 'user') return res.redirect('/login');
  const r = await q('SELECT * FROM supporters WHERE id=$1', [s.sid]);
  const u = r.rows[0];
  if (!u || u.status !== 'active') { res.clearCookie(USER_COOKIE); return res.redirect('/login'); }
  // Změna hesla / 2FA odvolá všechny starší relace
  if (u.pw_changed_at && s.iat && s.iat * 1000 < new Date(u.pw_changed_at).getTime() - 2000) { res.clearCookie(USER_COOKIE); return res.redirect('/login'); }
  // (/souhlas musí projít i bez 2FA — jinak smyčka /2fa → /souhlas → /2fa = ERR_TOO_MANY_REDIRECTS)
  // Povinné 2FA: kdo ho nemá, smí jen nastavit 2FA, zobrazit podmínky a odhlásit se (hned při dalším požadavku i u už přihlášených)
  if (USER_2FA_REQUIRED && !u.totp_enabled && !/^\/(2fa(\/|$)|souhlas|logout|vop|gdpr|img\/|favicon)/.test(req.path)) {
    if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Nejdřív si zapni dvoufázové ověření.', redirect: '/2fa' });
    return res.redirect('/2fa');
  }
  // Záložka AI chat se v menu ukáže jen když je chat zapnutý v Admin → AI chat (a je k dispozici API klíč)
  try { const cfg = await AI.loadConfig(); u.ai_chat_on = !!cfg.enabled && !!process.env.ANTHROPIC_API_KEY; } catch (e) { u.ai_chat_on = false; }
  // Kdo ještě nepotvrdil VOP a souhlas se zpracováním osobních údajů (např. přenesený ze starého systému), musí je nejdřív odsouhlasit
  if (!skipConsent && (!u.vop_consent_at || !u.gdpr_consent_at)) return res.redirect('/souhlas');
  try { const dd = await userDocs(u); u.new_docs = dd.filter(d => !d.seen).length; u.unpaid_docs = dd.filter(d => d.unpaid).length; } catch (e) { u.new_docs = 0; u.unpaid_docs = 0; }
  req.user = u; next();
}
// Doklady (odeslané faktury z HolyOS) k objednávkám uživatele; cache 60 s, aby se HolyOS nevolal při každém zobrazení stránky
const _docCache = new Map();
async function userDocs(u, fresh) {
  const c = _docCache.get(u.id);
  if (!fresh && c && Date.now() - c.t < 60e3) return c.docs;
  const ordRows = (await q('SELECT id, status FROM orders WHERE supporter_id=$1 ORDER BY id DESC LIMIT 100', [u.id])).rows;
  const ids = ordRows.map(r => r.id); const cancelled = new Set(ordRows.filter(r => r.status === 'cancelled').map(r => r.id));
  let docs = [];
  if (ids.length) {
    const r = await holyosFetch('GET', '/api/auth/bs2/invoices?refs=' + ids.join(','), null, 3500);
    if (r.ok) {
      const m = await r.json();
      Object.keys(m).forEach(ref => ['proforma', 'final'].forEach(w => {
        const i = m[ref][w];
        if (i && i.delivery_status === 'sent') {
          // Záloha čeká na zaplacení: není zaplacená, nemá finální fakturu a objednávka není zrušená
          const paid = i.status === 'cancelled' || i.status === 'paid' || Number(i.paid_amount || 0) + 0.01 >= Number(i.total) || !!m[ref].final;
          docs.push({ ref: Number(ref), which: w, id: i.id, number: i.invoice_number, total: i.total, currency: i.currency, sent_at: i.sent_at, due: i.date_due, unpaid: w === 'proforma' && !paid && !cancelled.has(Number(ref)) });
        }
      }));
    } else if (c) return c.docs;
  }
  const seen = new Set((await q('SELECT invoice_id FROM doc_seen WHERE supporter_id=$1', [u.id])).rows.map(r => r.invoice_id));
  docs.forEach(d => { d.seen = seen.has(d.id); });
  _docCache.set(u.id, { t: Date.now(), docs });
  return docs;
}
const requireUserNoConsent = (req, res, next) => requireUser(req, res, next, true);
// Obecný rate-limit v paměti: key (např. 'support:'+id), max pokusů za okno
const _rl = new Map();
function rateLimited(key, max, windowMs) { const now = Date.now(); const a = _rl.get(key) || { n: 0, t: now }; if (now - a.t > windowMs) { a.n = 0; a.t = now; } a.n++; _rl.set(key, a); if (_rl.size > 20000) _rl.clear(); return a.n > max; }
// Jednoduchý rate-limit přihlašování per IP (v paměti)
const attempts = new Map();
function tooMany(ip) { const a = attempts.get(ip) || { n: 0, t: Date.now() }; if (Date.now() - a.t > 15 * 60e3) { a.n = 0; a.t = Date.now(); } return a.n >= 20; }
function noteFail(ip) { const a = attempts.get(ip) || { n: 0, t: Date.now() }; a.n++; attempts.set(ip, a); }
// Přepínač prostředí Admin ⇄ Uživatel v hlavičce: obě přihlášení (bs2_admin a bs2_user) existují vedle sebe,
// takže se dá mezi nimi přepínat bez nového přihlášení. Značka <!--BS2-SWITCH--> se nahradí až při odeslání stránky.
app.use((req, res, next) => {
  const send = res.send.bind(res);
  res.send = (body) => {
    if (typeof body === 'string' && body.includes('<!--BS2-SWITCH-->')) {
      const a = readCookie(req, ADMIN_COOKIE), u = readCookie(req, USER_COOKIE);
      const hasAdmin = !!(a && a.kind === 'admin' && isAllowedAdmin(a)), hasUser = !!(u && u.kind === 'user');
      const inAdmin = req.path.startsWith('/admin');
      let html = '';
      if (false && (hasAdmin || (hasUser && inAdmin))) { // přepínač Admin/Uživatel vypnut — do administrace se chodí jen z menu HolyOS
        // z admina: „Uživatel" vede do uživatelského prostředí (bez uživatelského přihlášení na přihlašovací stránku)
        html = `<span class="envsw" role="group" aria-label="Prostředí"><a href="/admin" class="${inAdmin ? 'on' : ''}" title="Administrace">🛠 <span>Admin</span></a><a href="${hasUser ? '/' : '/login'}" class="${inAdmin ? '' : 'on'}" title="${hasUser ? 'Uživatelské prostředí' : 'Uživatelské prostředí — nejdřív se přihlas jako uživatel'}">👤 <span>Uživatel</span></a></span>`;
      }
      body = body.replace('<!--BS2-SWITCH-->', html);
    }
    if (typeof body === 'string' && body.includes('<form')) body = body.replace(/<form\b([^>]*method=["']?post["']?[^>]*)>/gi, (m) => m + '<input type="hidden" name="_csrf" value="' + csrfToken(req) + '">');
    // Formuláře vykreslené až v prohlížeči (řádky tabulek z JSON + ColFilters) serverová injekce nezachytí —
    // doplní se token při odeslání (zachycení v capture fázi, před vlastním submitem).
    if (typeof body === 'string' && body.includes('</body>') && /^\s*<!doctype html/i.test(body)) body = ((k) => body.slice(0, k) + '<script>(function(){var T="' + csrfToken(req) + '";document.addEventListener("submit",function(e){var f=e.target;if(!f||String(f.getAttribute("method")||"").toLowerCase()!=="post")return;var i=f.querySelector("input[name=_csrf]");if(!i){i=document.createElement("input");i.type="hidden";i.name="_csrf";f.appendChild(i);}i.value=T;},true);})();<\/script>' + body.slice(k))(body.lastIndexOf('</body>'));
    return send(body);
  };
  next();
});
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const LOC_STATUS_TXT = { pending: 'čeká na platbu', request: 'žádost', paid: 'zaplaceno', granted: 'přístup předán', cancelled: 'zrušeno' };
function velinForLog(admin, action, d) {
  d = d || {}; const who = (admin && admin.name) || '';
  if (action === 'order_new') notifyVelin('🛒 Nová objednávka #' + d.id, (d.product || d.service || 'objednávka') + (who ? ' · ' + who : ''), '/admin/orders', 'order');
  else if (action === 'order_confirm') notifyVelin('✅ Objednávka #' + d.id + ' potvrzena', (d.service ? 'služba ' + d.service : 'stav: potvrzeno') + (who ? ' · ' + who : ''), '/admin/orders', 'order');
  else if (action === 'order_cancel') notifyVelin('❌ Objednávka #' + d.id + ' zrušena', who ? 'zrušil(a) ' + who : 'stav: zrušeno', '/admin/orders', 'order');
  else if (action === 'location_status') notifyVelin('🌐 Online objednávka #' + d.id, 'nový stav: ' + (LOC_STATUS_TXT[d.status] || d.status) + (who ? ' · ' + who : ''), '/admin/online', 'order');
  else if (action === 'suggestion_new') notifyVelin('💡 Nový podnět na vylepšení', (who ? 'od ' + who : 'nový podnět'), '/admin/suggestions', 'suggestion');
}
async function log(admin, action, detail) { try { velinForLog(admin || {}, action, detail); } catch (e) { /* notifikace nejsou kritické */ } try { await q('INSERT INTO admin_log (admin_pid, admin_name, action, detail) VALUES ($1,$2,$3,$4)', [admin.pid || null, admin.name || null, action, detail ? JSON.stringify(detail) : null]); } catch (e) { /* log není kritický */ } }

// Zákazník aplikace vidí jen /lokalita*; ostatní uživatelé do /lokalita nesmí.
app.use((req, res, next) => {
  const s = readCookie(req, USER_COOKIE); if (!s || s.kind !== 'user') return next();
  // Správce přihlášený z HolyOS se do zákaznické aplikace nepřesměrovává nikdy,
  // i když má v prohlížeči navíc i zákaznickou relaci.
  const adm = readCookie(req, ADMIN_COOKIE); if (adm && adm.kind === 'admin') return next();
  // Přihlášení, SSO z HolyOS a nastavení 2FA musí projít vždy. Bez toho vznikala smyčka
  // (/sso → /lokalita → /2fa → /lokalita …) a prohlížeč hlásil ERR_TOO_MANY_REDIRECTS.
  if (!/^\/(odhlasit-rozesilku|lokalita|password|podpora|api\/support|support\/file|login|logout|sso|2fa|souhlas|api\/track|api\/presence|location|findlocation|lp\/|cesta|api\/cesta)/.test(req.path) && !req.path.startsWith('/admin') && !req.path.startsWith('/api/health') && !req.path.startsWith('/img') && !req.path.startsWith('/api/location')) {
    return q('SELECT user_type FROM supporters WHERE id=$1', [s.sid]).then((r) => { const u = r.rows[0]; if (u && u.user_type === 'location') return res.redirect('/lokalita'); next(); }).catch(() => next());
  }
  next();
});
// ── Health ─────────────────────────────────────────────────────────────────
app.get('/api/health', wrap(async (req, res) => {
  let db = false, db_error;
  try { await q('SELECT 1'); db = true; } catch (e) { db_error = e.message; }
  res.json({ ok: true, app: 'bs2', db, db_error, db_configured: !!process.env.DATABASE_URL, time: new Date().toISOString() });
}));

// ── SSO správce (z HolyOS) ─────────────────────────────────────────────────
app.get('/sso', (req, res) => {
  if (!SSO_SECRET) return res.status(500).send(V.errorPage('Služba není nakonfigurována', 'Zkus to prosím později.', '/login'));
  try {
    const p = jwt.verify(String(req.query.t || ''), SSO_SECRET, { audience: 'bs2', issuer: 'holyos' });
    if (!isAllowedAdmin(p)) return res.status(403).send(V.errorPage('Přístup odepřen', 'Administrace je dostupná jen Tomáši a Janu Holému.', '/login'));
    setCookie(req, res, ADMIN_COOKIE, { kind: 'admin', uid: p.uid, pid: p.pid, name: p.name, username: p.username }, 12 * 3600);
    res.redirect('/admin');
  } catch (e) {
    res.status(401).send(V.errorPage('Odkaz vypršel', 'Přihlašovací odkaz je neplatný nebo vypršel. Otevři sekci znovu z místa, odkud jsi přišel.', '/login'));
  }
});

// ── Uživatel: přihlášení / aktivace ─────────────────────────────────────
// Počet aktivních členů na přihlašovací stránce (cache 10 min, při chybě DB se číslo nezobrazí)
let _members = { n: null, at: 0 };
async function memberCount() {
  if (Date.now() - _members.at < 600000) return _members.n;
  // Číslo na přihlašovací stránce = lidé, kteří se do Best Series 2.0 aspoň jednou sami přihlásili (stejně jako admin → Přehled)
  try { const r = await q("SELECT count(*)::int AS n FROM supporters WHERE last_login_at IS NOT NULL"); _members = { n: r.rows[0].n, at: Date.now() }; } catch (e) { _members = { n: null, at: Date.now() }; }
  return _members.n;
}
// Favicon / logo (SVG, cache 1 den)
app.get('/favicon.svg', (req, res) => { res.set('Content-Type', 'image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(require('./logo').logoSvg(64, 'f')); });
app.get('/favicon.ico', (req, res) => res.redirect(301, '/favicon.svg'));
app.get('/img/pradlomat.webp', (req, res) => res.set('Cache-Control', 'public, max-age=604800').sendFile(require('path').join(__dirname, 'pradlomat.webp')));
// Profilové fotky živé podpory: soubor agents/<jmeno-prijmeni>.jpg (bez diakritiky) – přiřadí se podle jména agenta
const AGENT_DIR = require('path').join(__dirname, 'agents');
function agentSlug(n) { return String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
function agentPhoto(name) {
  const sl = agentSlug(name); if (!sl) return '';
  try { const files = require('fs').readdirSync(AGENT_DIR).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)); const stem = (f) => f.replace(/\.[^.]+$/, '').toLowerCase();
    const f = files.find((x) => stem(x) === sl) || files.find((x) => stem(x).startsWith(sl + '-')) || files.find((x) => sl.startsWith(stem(x) + '-')); return f ? '/img/agent/' + encodeURIComponent(f) : ''; } catch (e) { return ''; }
}
function agentPhotos(names) { const m = {}; (names || []).forEach((n) => { if (n && !(n in m)) { const u = agentPhoto(n); if (u) m[n] = u; } }); return m; }
app.get('/img/agent/:f', (req, res) => { const f = String(req.params.f || ''); if (!/^[a-z0-9-]+\.(jpe?g|png|webp)$/i.test(f)) return res.status(404).end(); res.set('Cache-Control', 'public, max-age=86400').sendFile(require('path').join(AGENT_DIR, f), (err) => { if (err && !res.headersSent) res.status(404).end(); }); });
app.get('/img/pradlomat-mini.webp', (req, res) => res.set('Cache-Control', 'public, max-age=604800').sendFile(require('path').join(__dirname, 'pradlomat-mini.webp')));
// Chyby přihlášení se předávají přes redirect (?e=kód), aby obnovení stránky nenabízelo „odeslat formulář znovu"
const LOGIN_ERRORS = { bad: 'Nesprávný nick/e-mail nebo heslo. Pokud účet ještě nemáš aktivovaný, otevři bestseries2.cz/activate.', inactive: 'Nesprávný nick/e-mail nebo heslo. Pokud účet ještě nemáš aktivovaný, otevři bestseries2.cz/activate.', many: 'Příliš mnoho pokusů. Zkus to za 15 minut.', locked: 'Účet je dočasně zamčený po opakovaných neúspěšných pokusech. Zkus to za chvíli.' };
app.get('/login', wrap(async (req, res) => {
  if (readCookie(req, USER_COOKIE)) return res.redirect('/');
  const e = String(req.query.e || ''); const error = LOGIN_ERRORS[e] ? LOGIN_ERRORS[e] + (e === 'locked' && req.query.min ? ' (' + parseInt(req.query.min, 10) + ' min)' : '') : '';
  res.send(V.loginPage({ members: await memberCount(), error, login: String(req.query.login || '').slice(0, 120), info: req.query.activated ? 'Účet je aktivní, můžeš se přihlásit.' : req.query.reset ? 'Heslo je změněné, můžeš se přihlásit.' : req.query.out ? 'Byl jsi odhlášen.' : '' }));
}));
// Zapomenuté heslo — zatím bez automatického e-mailu: žádost se zapíše do admin_log, Tomáš/Jan ji vyřídí ručně (reset v adminu)
app.get('/forgot', (req, res) => res.send(V.forgotPage()));
// Odeslání e-mailu přes HolyOS (Graph send-as); BS2 samo e-maily neodesílá.
async function sendBs2MailRaw({ to, subject, body, link, linkLabel, ics, sender }) {
  const secret = process.env.BS2_SSO_SECRET; if (!secret) throw new Error('Chybí BS2_SSO_SECRET');
  const token = jwt.sign({ aud: 'holyos-api', iss: 'bs2' }, secret, { expiresIn: '1m' });
  const r = await fetch(HOLYOS_URL + '/api/auth/bs2/send-mail', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ to, subject, body, link, linkLabel, ics, sender }), signal: AbortSignal.timeout(20000) });
  console.log('[bs2] HolyOS send-mail odpověď ' + r.status);
  if (!r.ok) throw new Error('HolyOS send-mail ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 200));
}
// Fakturace přes HolyOS (zálohová faktura k objednávce produktu / faktura po platbě online produktu). Fire-and-forget, selhání se jen zaloguje.
async function holyosFetch(method, path, body, timeoutMs) {
  const secret = process.env.BS2_SSO_SECRET; if (!secret) throw new Error('Chybí BS2_SSO_SECRET');
  const token = jwt.sign({ aud: 'holyos-api', iss: 'bs2' }, secret, { expiresIn: '1m' });
  return fetch(HOLYOS_URL + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs || 25000) });
}
function holyosInvoice(kind, payload) {
  try {
    const secret = process.env.BS2_SSO_SECRET; if (!secret || !HOLYOS_URL) return;
    const token = jwt.sign({ aud: 'holyos-api', iss: 'bs2' }, secret, { expiresIn: '1m' });
    fetch(HOLYOS_URL + '/api/auth/bs2/invoice/' + kind, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      .then(async (r) => { const t = await r.text().catch(() => ''); console.log('[bs2] faktura ' + kind + ' ref=' + payload.ref + ' → ' + r.status + ' ' + t.slice(0, 160)); })
      .catch((e) => console.warn('[bs2] faktura ' + kind + ':', e.message));
  } catch (e) { console.warn('[bs2] faktura ' + kind + ':', e.message); }
}
const invCustomer = (u) => ({ name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.nick || u.email, email: u.email, phone: u.phone || null });
function orderInvItems(name, net, disc) {
  const it = [{ description: name, quantity: 1, unit_price: Number(net) }];
  if (Number(disc) > 0) it.push({ description: 'Sleva (Discount Credit)', quantity: 1, unit_price: -Number(disc) });
  return it;
}
// Push do Velína (Tomáš + Jan Holý) přes HolyOS. Fire-and-forget; selhání nikdy neshodí požadavek.
function notifyVelin(title, body, path, type, extra) {
  try {
    const secret = process.env.BS2_SSO_SECRET; if (!secret || !HOLYOS_URL) return;
    const token = jwt.sign({ aud: 'holyos-api', iss: 'bs2' }, secret, { expiresIn: '1m' });
    fetch(HOLYOS_URL + '/api/auth/bs2/notify', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ title, body, path, type }, extra || {})) })
      .then(async (r) => { const t = await r.text().catch(() => ''); if (!r.ok) console.warn('[bs2] velín notify ' + r.status + ' ' + t.slice(0, 120)); else console.log('[bs2] velín notify OK: ' + title + ' → ' + t.slice(0, 80)); })
      .catch((e) => console.warn('[bs2] velín notify:', e.message));
  } catch (e) { console.warn('[bs2] velín notify:', e.message); }
}
// Odeslání + zápis do mail_log (úspěch i chyba), aby šlo e-maily vidět v aktivitě uživatele
async function sendBs2Mail(o) {
  try { await sendBs2MailRaw(o); logMail(o, 'sent', null); }
  catch (e) { logMail(o, 'failed', e.message); throw e; }
}
function logMail(o, status, error) {
  const to = String((o && o.to) || '').trim().toLowerCase(); if (!to) return;
  q('INSERT INTO mail_log (supporter_id, to_email, subject, status, error) VALUES ((SELECT id FROM supporters WHERE lower(email)=$1 LIMIT 1), $1, $2, $3, $4)', [to, String(o.subject || '').slice(0, 300), status, error ? String(error).slice(0, 300) : null]).catch(() => {});
}
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');
// Obnova hesla: ověří e-mail v databázi a pokud existuje, pošle odkaz (platí 1 hodinu, jednorázový). Odpověď je vždy stejná.
app.post('/forgot', wrap(async (req, res) => {
  const ip = req.ip;
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).send(V.forgotPage({ email, error: 'Zadej platný e-mail.' }));
  if (tooMany(ip)) return res.status(429).send(V.forgotPage({ email, error: 'Příliš mnoho pokusů. Zkus to za 15 minut.' }));
  noteFail(ip);
  const r = await q('SELECT id, nick, first_name, status, password_hash FROM supporters WHERE lower(email)=$1 LIMIT 1', [email]);
  const u = r.rows[0];
  let sent = false, why = '', resetRowId = null;
  if (u && u.status !== 'blocked') {
    if (!u.password_hash) { // účet ještě není aktivovaný → pošleme odkaz na aktivaci (tam se potvrdí VOP a GDPR)
      try { await sendBs2Mail({ to: email, subject: 'Aktivace účtu — Best Series 2.0', link: PUBLIC_URL + '/activate', linkLabel: 'Aktivovat účet', body: (u.first_name ? 'Ahoj ' + u.first_name + ',' : 'Ahoj,') + '\n\nTvůj účet v Best Series 2.0 ještě není aktivovaný. Aktivuješ ho přes odkaz níže — zadáš tento e-mail a zvolíš si nick a heslo.' }); sent = true; } catch (e) { why = 'mail_error'; console.error('[bs2] aktivační e-mail:', e.message); }
    } else {
    const recent = (await q("SELECT count(*)::int AS c FROM password_resets WHERE supporter_id=$1 AND created_at > now() - interval '15 minutes'", [u.id])).rows[0].c;
    if (recent >= 3) why = 'limit';
    else {
      try {
        const raw = crypto.randomBytes(32).toString('hex');
        const ins = await q("INSERT INTO password_resets (supporter_id, token_hash, expires_at) VALUES ($1,$2, now() + interval '1 hour') RETURNING id", [u.id, sha256(raw)]);
        resetRowId = ins.rows[0].id;
        const hello = u.first_name ? 'Ahoj ' + u.first_name + ',' : 'Ahoj,';
        await sendBs2Mail({ to: email, subject: 'Obnovení hesla — Best Series 2.0', link: PUBLIC_URL + '/reset/' + raw, linkLabel: 'Nastavit nové heslo',
          body: hello + '\n\nněkdo (doufáme, že Ty) požádal o obnovu hesla k účtu v Best Series 2.0' + (u.nick ? ' (nick ' + u.nick + ')' : '') + '. Nové heslo si nastavíš přes odkaz níže. Odkaz platí 1 hodinu a lze ho použít jen jednou.\n\nPokud jsi o obnovu nežádal, tento e-mail ignoruj — Tvoje heslo zůstane beze změny.' });
        sent = true;
      } catch (e) { why = 'mail_error'; if (resetRowId) await q('DELETE FROM password_resets WHERE id=$1', [resetRowId]).catch(() => {}); console.error('[bs2] obnova hesla — e-mail se nepodařilo odeslat:', e.message); }
    }
    }
  }
  console.log('[bs2] obnova hesla: e-mail=' + email + ' nalezen=' + !!u + (u ? ' stav=' + u.status + ' heslo=' + !!u.password_hash : '') + ' odesláno=' + sent + (why ? ' důvod=' + why : ''));
  if (u) ST.track(req, u.id, 'reset_request', { meta: { sent } });
  await log({ name: 'web' }, 'forgot_password', { email, known: !!u, sent, why: why || undefined, supporter_id: u ? u.id : null, ip });
  res.send(V.forgotPage({ email, done: true }));
}));
async function findReset(raw) {
  const r = await q("SELECT pr.id, pr.supporter_id, s.nick, s.email FROM password_resets pr JOIN supporters s ON s.id=pr.supporter_id WHERE pr.token_hash=$1 AND pr.used_at IS NULL AND pr.expires_at > now() AND s.status<>'blocked'", [sha256(String(raw || ''))]);
  return r.rows[0] || null;
}
app.get('/reset/:token', wrap(async (req, res) => {
  const t = await findReset(req.params.token);
  if (!t) return res.status(400).send(V.resetPage({ invalid: true }));
  res.send(V.resetPage({ token: req.params.token, nick: t.nick }));
}));
app.post('/reset/:token', wrap(async (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) return res.status(429).send(V.resetPage({ token: req.params.token, error: 'Příliš mnoho pokusů. Zkus to za 15 minut.' }));
  const t = await findReset(req.params.token);
  if (!t) { noteFail(ip); return res.status(400).send(V.resetPage({ invalid: true })); }
  const password = String(req.body.password || ''), password2 = String(req.body.password2 || '');
  const back = (error) => res.status(400).send(V.resetPage({ token: req.params.token, nick: t.nick, error }));
  if (password.length < 8) return back('Heslo musí mít aspoň 8 znaků.');
  if (password !== password2) return back('Hesla se neshodují.');
  const hash = await bcrypt.hash(password, 11);
  await q("UPDATE supporters SET password_hash=$1, updated_at=now(), pw_changed_at=now() WHERE id=$2", [hash, t.supporter_id]);
  await q('UPDATE password_resets SET used_at=now() WHERE supporter_id=$1 AND used_at IS NULL', [t.supporter_id]);
  await log({ name: 'web' }, 'password_reset_done', { supporter_id: t.supporter_id, ip });
  res.redirect('/login?reset=1');
}));
app.post('/login', wrap(async (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) return res.redirect('/login?e=many');
  const login = String(req.body.login || '').trim(), password = String(req.body.password || '');
  const r = await q('SELECT * FROM supporters WHERE lower(email)=lower($1) OR lower(nick)=lower($1) LIMIT 1', [login]);
  const u = r.rows[0];
  if (u && u.locked_until && new Date(u.locked_until) > new Date()) return res.redirect('/login?e=locked&min=' + Math.ceil((new Date(u.locked_until) - Date.now()) / 60000) + '&login=' + encodeURIComponent(login));
  if (!u || !u.password_hash || !(await bcrypt.compare(password, u.password_hash))) {
    noteFail(ip);
    ST.track(req, u && u.id, 'login_fail', { meta: { known: !!u, activated: !!(u && u.password_hash) } });
    if (u) await q("UPDATE supporters SET failed_logins=COALESCE(failed_logins,0)+1, locked_until=CASE WHEN COALESCE(failed_logins,0)+1>=10 THEN now()+interval '15 minutes' ELSE locked_until END WHERE id=$1", [u.id]).catch(() => {});
    return res.redirect('/login?e=bad&login=' + encodeURIComponent(login)); // stejná hláška pro neexistující i neaktivovaný účet (neprozrazuje, kdo je registrovaný)
  }
  if (u.status === 'blocked') return res.status(403).send(V.loginPage({ error: 'Účet je zablokovaný. Ozvi se nám.', login }));
  await q('UPDATE supporters SET failed_logins=0, locked_until=NULL WHERE id=$1', [u.id]);
  // Dvoufázové ověření: heslo sedí → krátká výzva (5 min), přihlášení se dokončí až po kódu z aplikace
  if (u.totp_enabled) { setCookie(req, res, 'bs2_tfa', { kind: 'tfa', sid: u.id, by: login.includes('@') ? 'email' : 'nick' }, 300); return res.redirect('/login/2fa'); }
  await finishUserLogin(req, res, u, login.includes('@') ? 'email' : 'nick');
}));
// Dokončení přihlášení investora: relace na 7 dní
async function finishUserLogin(req, res, u, by) {
  await q('UPDATE supporters SET last_login_at=now() WHERE id=$1', [u.id]);
  ST.track(req, u.id, 'login', { meta: { by } });
  setCookie(req, res, USER_COOKIE, { kind: 'user', sid: u.id, nick: u.nick }, 7 * 24 * 3600);
  res.redirect('/');
}
app.get('/login/2fa', wrap(async (req, res) => {
  const t = readCookie(req, 'bs2_tfa'); if (!t || t.kind !== 'tfa') return res.redirect('/login');
  res.send(V.userTfaLoginPage({ error: req.query.err ? 'Kód nesedí. Zkus to znovu.' : '' }));
}));
app.post('/login/2fa', wrap(async (req, res) => {
  const t = readCookie(req, 'bs2_tfa'); if (!t || t.kind !== 'tfa') return res.redirect('/login');
  if (rateLimited('utfa:' + req.ip, 20, 15 * 60e3) || rateLimited('utfa-u:' + t.sid, 8, 15 * 60e3)) return res.status(429).send(V.errorPage('Příliš mnoho pokusů', 'Zkus to za 15 minut.', '/login'));
  const u = (await q('SELECT * FROM supporters WHERE id=$1', [t.sid])).rows[0];
  if (!u || !u.totp_enabled || u.status !== 'active') return res.redirect('/login');
  const code = String(req.body.code || '');
  let ok = false; const sec = decSecret(u.totp_secret);
  if (sec && totpOk(sec, code)) ok = true;
  else { const h = hashCode(code); const list = Array.isArray(u.totp_backup) ? u.totp_backup : []; if (list.includes(h)) { ok = true; await q('UPDATE supporters SET totp_backup=$2 WHERE id=$1', [u.id, JSON.stringify(list.filter((x) => x !== h))]); } }
  if (!ok) { ST.track(req, u.id, 'login_fail', { meta: { stage: '2fa' } }); return res.redirect('/login/2fa?err=1'); }
  res.clearCookie('bs2_tfa');
  await finishUserLogin(req, res, u, t.by || 'nick');
}));

// ── Dvoufázové ověření investora (nastavení v Můj účet) ──
app.get('/2fa', wrap(requireUser), wrap(async (req, res) => {
  const u = req.user; let setup = null;
  if (!u.totp_enabled) { let secret = decSecret(u.totp_secret); if (!secret) { secret = b32enc(crypto.randomBytes(20)); await q('UPDATE supporters SET totp_secret=$2 WHERE id=$1', [u.id, encSecret(secret)]); } setup = { secret, uri: 'otpauth://totp/' + encodeURIComponent('Best Series 2.0:' + (u.nick || u.email)) + '?secret=' + secret + '&issuer=' + encodeURIComponent('Best Series 2.0') + '&digits=6&period=30' }; }
  res.send(V.tfaPage({ s: u, enabled: !!u.totp_enabled, setup, forced: USER_2FA_REQUIRED, left: Array.isArray(u.totp_backup) ? u.totp_backup.length : 0, error: req.query.err ? String(req.query.err).slice(0, 120) : '' }));
}));
app.post('/2fa/enable', wrap(requireUser), wrap(async (req, res) => {
  const u = req.user; if (u.totp_enabled) return res.redirect('/2fa');
  if (rateLimited('tfaen:' + u.id, 10, 15 * 60e3)) return res.status(429).send(V.errorPage('Příliš mnoho pokusů', 'Zkus to za 15 minut.', '/2fa'));
  const sec = decSecret(u.totp_secret);
  if (!sec || !totpOk(sec, req.body.code)) return res.redirect('/2fa?err=' + encodeURIComponent('Kód nesedí. Zkontroluj čas v telefonu a zkus to znovu.'));
  const codes = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex').toUpperCase().replace(/(.{5})(.{5})/, '$1-$2'));
  await q('UPDATE supporters SET totp_enabled=true, totp_backup=$2, pw_changed_at=now() WHERE id=$1', [u.id, JSON.stringify(codes.map(hashCode))]);
  setCookie(req, res, USER_COOKIE, { kind: 'user', sid: u.id, nick: u.nick }, 7 * 24 * 3600); // obnov relaci (ostatní zařízení se odhlásí)
  res.send(V.tfaPage({ s: u, enabled: true, codes, forced: USER_2FA_REQUIRED, left: codes.length }));
}));
app.post('/2fa/disable', wrap(requireUser), wrap(async (req, res) => {
  const u = req.user; if (!u.totp_enabled) return res.redirect('/2fa');
  if (USER_2FA_REQUIRED) return res.redirect('/2fa?err=' + encodeURIComponent('Dvoufázové ověření je povinné a nelze ho vypnout. Při ztrátě telefonu kontaktuj správce.'));
  if (rateLimited('tfadis:' + u.id, 8, 15 * 60e3)) return res.status(429).send(V.errorPage('Příliš mnoho pokusů', 'Zkus to za 15 minut.', '/2fa'));
  const code = String(req.body.code || ''); const sec = decSecret(u.totp_secret);
  const h = hashCode(code); const list = Array.isArray(u.totp_backup) ? u.totp_backup : [];
  const okPw = await bcrypt.compare(String(req.body.password || ''), u.password_hash);
  if (!okPw || !((sec && totpOk(sec, code)) || list.includes(h))) return res.redirect('/2fa?err=' + encodeURIComponent('Nesprávné heslo nebo kód.'));
  await q('UPDATE supporters SET totp_enabled=false, totp_secret=NULL, totp_backup=NULL, pw_changed_at=now() WHERE id=$1', [u.id]);
  res.clearCookie(USER_COOKIE); res.redirect('/login');
}));
app.get('/activate', (req, res) => res.send(V.activatePage({ step: 'email' })));
app.post('/activate', wrap(async (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) return res.status(429).send(V.activatePage({ error: 'Příliš mnoho pokusů. Zkus to za 15 minut.' }));
  const email = String(req.body.email || '').trim().toLowerCase();
  const r = await q('SELECT * FROM supporters WHERE email=$1', [email]);
  const u = r.rows[0];
  if (!u) { noteFail(ip); return res.status(404).send(V.activatePage({ step: 'email', email, error: 'Tento e-mail v seznamu uživatelů nemáme. Zkontroluj překlep, nebo nám napiš.' })); }
  if (u.status === 'blocked') return res.status(403).send(V.activatePage({ step: 'email', email, error: 'Tento účet je zablokovaný.' }));
  if (u.password_hash) return res.send(V.loginPage({ login: email, info: 'Tenhle účet už je aktivovaný — přihlas se heslem.' }));
  res.send(V.activatePage({ step: 'credentials', email, name: u.first_name, nick: (u.extra && u.extra.puvodni_nick) || '' }));
}));
app.post('/activate/finish', wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const nick = String(req.body.nick || '').trim(), password = String(req.body.password || ''), password2 = String(req.body.password2 || '');
  const r = await q('SELECT * FROM supporters WHERE email=$1', [email]);
  const u = r.rows[0];
  if (!u || u.status === 'blocked') return res.status(404).send(V.activatePage({ step: 'email', email, error: 'E-mail nenalezen.' }));
  if (u.password_hash) return res.send(V.loginPage({ login: email, info: 'Účet už je aktivovaný — přihlas se heslem.' }));
  const back = (error) => res.status(400).send(V.activatePage({ step: 'credentials', email, name: u.first_name, nick, error }));
  if (!/^[A-Za-z0-9._-]{3,30}$/.test(nick)) return back('Nick: 3–30 znaků, jen písmena, čísla, tečka, podtržítko, pomlčka.');
  if (nick.includes('@')) return back('Nick nesmí být e-mail.');
  if (password.length < 8) return back('Heslo musí mít aspoň 8 znaků.');
  if (password !== password2) return back('Hesla se neshodují.');
  if (String(req.body.vop || '') !== '1') return back('Pro aktivaci účtu je nutné odsouhlasit všeobecné obchodní podmínky.');
  if (String(req.body.gdpr || '') !== '1') return back('Pro aktivaci účtu je nutné odsouhlasit zpracování osobních údajů.');
  const taken = await q('SELECT 1 FROM supporters WHERE lower(nick)=lower($1) AND id<>$2', [nick, u.id]);
  if (taken.rows.length) return back('Tenhle nick už někdo má, zvol jiný.');
  const hash = await bcrypt.hash(password, 11);
  await q("UPDATE supporters SET nick=$1, password_hash=$2, status='active', activated_at=now(), last_login_at=now(), updated_at=now(), pw_changed_at=now(), gdpr_consent_at=now(), vop_consent_at=now() WHERE id=$3", [nick, hash, u.id]);
  setCookie(req, res, USER_COOKIE, { kind: 'user', sid: u.id, nick }, 7 * 24 * 3600);
  res.redirect('/');
}));
app.get('/logout', (req, res) => { try { const ls = readCookie(req, USER_COOKIE); if (ls && ls.kind === 'user') { ST.track(req, ls.sid, 'logout'); ST.leave(ls.sid); } } catch (e) {} res.clearCookie(USER_COOKIE); res.clearCookie(ADMIN_COOKIE); res.redirect('/login?out=1'); });

// ── Referenční program (prodejci) ───────────────────────────────────────
const PUBLIC_URL = (process.env.BS2_PUBLIC_URL || 'https://www.bestseries2.cz').replace(/\/$/, '');
function makeRefCode() { const a = 'abcdefghjkmnpqrstuvwxyz23456789'; const b = require('crypto').randomBytes(8); return Array.from(b, x => a[x % a.length]).join(''); }
async function ensureRefCode(u) {
  if (u.ref_code) return u.ref_code;
  for (let i = 0; i < 5; i++) {
    const code = makeRefCode();
    try { await q('UPDATE supporters SET ref_code=$1, updated_at=now() WHERE id=$2 AND ref_code IS NULL', [code, u.id]); const r = await q('SELECT ref_code FROM supporters WHERE id=$1', [u.id]); if (r.rows[0] && r.rows[0].ref_code) return r.rows[0].ref_code; } catch (e) { if (e.code !== '23505') throw e; }
  }
  throw new Error('Nepodařilo se vytvořit referenční kód.');
}
// První linie prodejce = lidé registrovaní přes jeho odkaz (referred_by) + historická vazba ze starého systému (extra.tab3 = nick)
async function loadFirstLine(u) {
  const r = await q(`SELECT id,email,first_name,last_name,nick,phone,status,user_type,created_at,activated_at,last_login_at,referred_by
    FROM supporters WHERE id<>$1 AND (referred_by=$1 ${u.nick ? "OR lower(trim(extra->>'tab3')) = lower($2)" : ''})
    ORDER BY created_at DESC LIMIT 500`, u.nick ? [u.id, u.nick] : [u.id]);
  return r.rows;
}
// Partnerská síť: nákupy prádlomatů lidí z první linie prodejce
async function loadNetwork(u) {
  const r = await q(`SELECT p.id AS purchase_id, p.product_name, p.price_czk, p.purchased_at, s.id, s.email, s.first_name, s.last_name, s.nick, s.phone
    FROM purchases p JOIN supporters s ON s.id=p.supporter_id
    WHERE s.id<>$1 AND (s.referred_by=$1 ${u.nick ? "OR lower(trim(s.extra->>'tab3')) = lower($2)" : ''})
    ORDER BY p.purchased_at DESC, p.id DESC LIMIT 1000`, u.nick ? [u.id, u.nick] : [u.id]);
  return r.rows;
}
async function loadSeller(code) {
  if (!/^[a-z0-9]{6,20}$/.test(String(code || ''))) return null;
  const r = await q("SELECT id, nick, first_name, last_name, status, user_type FROM supporters WHERE ref_code=$1", [code]);
  const s = r.rows[0];
  return s && s.status !== 'blocked' && ['seller', 'standard'].includes(s.user_type) ? s : null; // doporučovat mohou typy Může prodávat i Stávající
}
app.get('/join/:code', wrap(async (req, res) => {
  const seller = await loadSeller(req.params.code);
  if (!seller) return res.status(404).send(V.errorPage('Odkaz neplatí', 'Tenhle registrační odkaz není platný. Požádej toho, kdo ti ho poslal, o nový.', '/login'));
  if (readCookie(req, USER_COOKIE)) return res.redirect('/');
  res.send(V.joinPage({ code: req.params.code, seller }));
}));
app.get('/gdpr', (req, res) => res.send(V.gdprPage()));
// Sběr událostí z prohlížeče přihlášeného uživatele (stránky, kliknutí, čas, scroll) — vždy 204, chyby se ignorují
const TRACK_TYPES = ['pageview', 'click', 'time', 'scroll', 'section', 'interact', 'ping'];
// Živý počet lidí na webu pro lištu (přihlášení uživatelé; ping každých 30 s). Za hodinu = unikátní uživatelé s aktivitou do 60 min.
// Číslo v liště = online právě teď (ping do 90 s) + aktivní lidé za posledních 60 minut z databáze událostí (stejně jako admin Živě); cache 10 s
let _presCache = { at: 0, data: null };
// Anonymní ping z veřejných stránek (bez přihlášení): jen náhodné sid z prohlížeče, žádné osobní údaje
const PUBLIC_HIT_PATHS = ['/cesta', '/cesta/info', '/cesta/vlastni-kapital', '/cesta/financovani', '/cesta/schuzka','/location', '/findlocation', '/login', '/activate', '/home', '/location/vop', '/location/gdpr', '/arena'];
app.post('/api/presence/ping', (req, res) => {
  const sid = String((req.body || {}).sid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  if (sid && !rateLimited('pp:' + req.ip, 240, 3600e3)) {
    ST.anonTouch(sid);
    const path = String((req.body || {}).path || '').split('?')[0].replace(/\/+$/, '') || '/';
    if (PUBLIC_HIT_PATHS.includes(path) || /^\/lp\/[a-z0-9-]{1,60}$/.test(path)) q('INSERT INTO page_hits (d, path, sid) VALUES (CURRENT_DATE, $1, $2) ON CONFLICT DO NOTHING', [path, sid]).catch(() => {});
  }
  res.json({ ok: true });
});
// Statistiky pro HolyOS Centrum reklamy (JWT iss=holyos, aud=bs2-api, sdílený BS2_SSO_SECRET)
// Atribuce objednávky: první dotyk (UTM, ID reklamy, click id) z prohlížeče – jen texty, žádné osobní údaje
async function saveAttribution(orderId, body) {
  const b = body || {}; const t = b.attr && typeof b.attr === 'object' ? b.attr : {}; const c = (v) => (v == null || v === '' ? null : String(v).slice(0, 160));
  const ft = t.ft && !isNaN(new Date(t.ft)) ? new Date(t.ft) : null;
  await q('UPDATE location_orders SET sid=$2, utm_source=$3, utm_medium=$4, utm_campaign=$5, utm_content=$6, utm_term=$7, ad_id=$8, click_id=$9, first_touch_at=$10 WHERE id=$1', [orderId, c(b.sid), c(t.utm_source), c(t.utm_medium), c(t.utm_campaign), c(t.utm_content), c(t.utm_term), c(t.ad_id), c(t.fbclid || t.gclid), ft]);
}
// Rozšířená data o chování pro redesign: zdroje/kampaně, formulář po polích, balíčky, frustrace, interakce, video, výkon, technika, odpovědi z ankety, denní řada
function behaviorExtras(ev) {
  const med = (a) => { const x = a.filter((v) => Number.isFinite(v)).sort((p, q2) => p - q2); return x.length ? x[Math.floor(x.length / 2)] : null; };
  const dayK = (d) => { const x = new Date(d); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
  const sidInfo = {}; const info = (sid) => (sidInfo[sid] = sidInfo[sid] || { m: null, camp: null, day: null, ev: new Set(), scroll100: false });
  const byLabel = {}, pkg = { pick: {}, switches: [], checkout: {}, fail: 0 }, field = { focus: {}, error: {}, last: {}, submit: new Set(), abandon: new Set(), order: {} };
  const frus = { rage: {}, dead: {} }, inter = {}, perf = { m: { load: [], lcp: [], cls: [], fcp: [], ttfb: [] }, d: { load: [], lcp: [], cls: [], fcp: [], ttfb: [] } };
  const tech = { widths: {}, langs: {}, browsers: {}, conn: {} }, survey = [], videoEv = {}, ttc = [];
  const bump = (o, k, sid) => { const e = o[k] = o[k] || { sids: new Set(), total: 0 }; if (sid) e.sids.add(sid); e.total++; };
  const sz = (o) => Object.keys(o).map((k) => ({ name: k, sessions: o[k].sids.size, total: o[k].total })).sort((a, b) => b.sessions - a.sessions);
  ev.forEach((r) => { const m = r.meta || {}; const I = info(r.sid); if (!I.day) I.day = dayK(r.created_at);
    if (r.kind === 'view') { I.m = m.ua === 'm'; const qs = String(m.q || '').replace(/^\?/, ''); let camp = null; try { const u = new URLSearchParams(qs); const src = u.get('utm_source'), cmp = u.get('utm_campaign'); if (src || cmp) camp = [src || '–', cmp || '–', u.get('utm_content') || ''].join(' / '); else if (u.get('fbclid')) camp = 'Facebook (fbclid bez UTM)'; else if (u.get('gclid')) camp = 'Google (gclid bez UTM)'; } catch (e) { camp = null; } I.camp = camp || ((m.ref || '').replace(/^https?:\/\//, '').split('/')[0] ? 'odkaz: ' + (m.ref || '').replace(/^https?:\/\//, '').split('/')[0] : 'přímo / neznámé');
      const w = Number(m.w) || 0; const wb = w ? (w < 400 ? '<400 px' : w < 600 ? '400–599' : w < 800 ? '600–799' : w < 1100 ? '800–1099' : w < 1500 ? '1100–1499' : '1500+') : null; if (wb) bump(tech.widths, wb, r.sid); if (m.lang) bump(tech.langs, String(m.lang).slice(0, 2).toLowerCase(), r.sid); if (m.br) bump(tech.browsers, m.br, r.sid); if (m.conn) bump(tech.conn, m.conn, r.sid); }
    if (r.kind === 'scroll' && r.label === '100') I.scroll100 = true;
    if (r.kind !== 'custom' || !r.label) return;
    const l = r.label; I.ev.add(l); bump(byLabel, l, r.sid);
    if (l === 'pkg_pick') { bump(pkg.pick, String(m.v || '?'), r.sid); if (Number(m.n) > 1) pkg.switches.push(Number(m.n)); }
    else if (l === 'misto_checkout') { bump(pkg.checkout, String(m.variant || '?'), r.sid); if (Number.isFinite(r.t_ms)) ttc.push(r.t_ms / 1000); }
    else if (l === 'misto_checkout_fail') pkg.fail++;
    else if (l === 'field_focus') { const k = String(m.f || '?'); bump(field.focus, k, r.sid); if (Number.isFinite(r.t_ms)) (field.order[k] = field.order[k] || []).push(r.t_ms); }
    else if (l === 'field_error') bump(field.error, String(m.f || '?'), r.sid);
    else if (l === 'form_submit') field.submit.add(r.sid);
    else if (l === 'form_abandon') { field.abandon.add(r.sid); bump(field.last, String(m.last || '?'), r.sid); }
    else if (l === 'rage_click') bump(frus.rage, (m.sec || '–') + ' · ' + (m.el || '') + (m.txt ? ' „' + m.txt + '“' : ''), r.sid);
    else if (l === 'dead_click') bump(frus.dead, (m.sec || '–') + ' · ' + (m.el || '') + (m.txt ? ' „' + m.txt + '“' : ''), r.sid);
    else if (l === 'interact') bump(inter, String(m.f || '?') + (m.sec ? ' @ ' + m.sec : ''), r.sid);
    else if (l === 'perf') { const o = I.m ? perf.m : perf.d; ['load', 'lcp', 'cls', 'fcp', 'ttfb'].forEach((k) => { if (m[k] != null) o[k].push(Number(m[k])); }); }
    else if (l === 'survey') survey.push({ a: String(m.a || '').slice(0, 60), t: String(m.t || '').slice(0, 200), ua: m.ua === 'm' ? 'm' : 'd', at: r.created_at });
    else if (/^video_/.test(l)) bump(videoEv, l, r.sid); });
  // kampaně: relace, klik na CTA, vstup do platby, zaplaceno
  const camps = {}; Object.keys(sidInfo).forEach((sid) => { const I = sidInfo[sid]; if (!I.camp) return; const c = camps[I.camp] = camps[I.camp] || { name: I.camp, sessions: 0, scroll100: 0, cta: 0, checkout: 0, paid: 0, mobile: 0 }; c.sessions++; if (I.scroll100) c.scroll100++; if (I.ev.has('misto_cta')) c.cta++; if (I.ev.has('misto_checkout')) c.checkout++; if (I.ev.has('misto_paid_return')) c.paid++; if (I.m) c.mobile++; });
  // po dnech (kvůli porovnání s úpravami stránky)
  const days = {}; Object.keys(sidInfo).forEach((sid) => { const I = sidInfo[sid]; if (!I.day) return; const d = days[I.day] = days[I.day] || { d: I.day, sessions: 0, scroll100: 0, cta: 0, checkout: 0, paid: 0, mobile: 0 }; d.sessions++; if (I.scroll100) d.scroll100++; if (I.ev.has('misto_cta')) d.cta++; if (I.ev.has('misto_checkout')) d.checkout++; if (I.ev.has('misto_paid_return')) d.paid++; if (I.m) d.mobile++; });
  const fieldRows = Object.keys(field.focus).map((k) => ({ name: k, focus: field.focus[k].sids.size, error: field.error[k] ? field.error[k].sids.size : 0, last: field.last[k] ? field.last[k].sids.size : 0, first_ms: med(field.order[k] || []) })).sort((a, b) => (a.first_ms == null ? 1e12 : a.first_ms) - (b.first_ms == null ? 1e12 : b.first_ms));
  const pm = (o) => ({ n: o.load.length, load: med(o.load), lcp: med(o.lcp), fcp: med(o.fcp), ttfb: med(o.ttfb), cls: med(o.cls) });
  return { events: sz(byLabel).map((e) => ({ name: e.name, sessions: e.sessions, total: e.total })), campaigns: Object.values(camps).sort((a, b) => b.sessions - a.sessions).slice(0, 25), daily: Object.values(days).sort((a, b) => a.d < b.d ? -1 : 1), packages: { picked: sz(pkg.pick), checkout: sz(pkg.checkout), avg_switches: pkg.switches.length ? Math.round(pkg.switches.reduce((a, b) => a + b, 0) / pkg.switches.length * 10) / 10 : 0, checkout_fail: pkg.fail, median_secs_to_checkout: med(ttc) != null ? Math.round(med(ttc)) : null }, form: { fields: fieldRows, submitted: field.submit.size, abandoned: field.abandon.size }, frustration: { rage: sz(frus.rage).slice(0, 12), dead: sz(frus.dead).slice(0, 12) }, interactions: sz(inter).slice(0, 15), video: sz(videoEv), perf: { mobile: pm(perf.m), desktop: pm(perf.d) }, tech: { widths: sz(tech.widths), langs: sz(tech.langs).slice(0, 6), browsers: sz(tech.browsers), conn: sz(tech.conn) }, survey: survey.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 60) };
}
app.get('/api/holyos/ads-stats', wrap(async (req, res) => {
  const secret = process.env.BS2_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'bs2-api', issuer: 'holyos' }); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
  const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
  // ?since=ISO → přesný čas začátku (objednávky, přihlášení); návštěvy jsou jen po dnech (page_hits má datum).
  const since = req.query.since && !isNaN(new Date(req.query.since)) ? new Date(req.query.since) : null;
  const sinceTs = since ? since.toISOString() : new Date(Date.now() - days * 86400000).toISOString();
  const until = req.query.until && !isNaN(new Date(req.query.until)) ? new Date(req.query.until) : null; const untilTs = until ? until.toISOString() : '2999-01-01T00:00:00Z'; // ?until= → konec okna (např. včera)
  const visits = since ? (await q("SELECT path, to_char(d,'YYYY-MM-DD') AS d, count(*)::int AS n FROM page_hits WHERE d >= ($1::timestamptz AT TIME ZONE 'Europe/Prague')::date AND d < ($2::timestamptz AT TIME ZONE 'Europe/Prague')::date GROUP BY path, d ORDER BY d", [sinceTs, untilTs])).rows : (await q("SELECT path, to_char(d,'YYYY-MM-DD') AS d, count(*)::int AS n FROM page_hits WHERE d > CURRENT_DATE - $1::int GROUP BY path, d ORDER BY d", [days])).rows;
  const uniques = since ? (await q("SELECT path, count(DISTINCT sid)::int AS n FROM page_hits WHERE d >= ($1::timestamptz AT TIME ZONE 'Europe/Prague')::date AND d < ($2::timestamptz AT TIME ZONE 'Europe/Prague')::date GROUP BY path", [sinceTs, untilTs])).rows : (await q("SELECT path, count(DISTINCT sid)::int AS n FROM page_hits WHERE d > CURRENT_DATE - $1::int GROUP BY path", [days])).rows;
  const orders = (await q("SELECT count(*)::int AS total, count(*) FILTER (WHERE status IN ('paid','granted'))::int AS paid, COALESCE(sum(amount_czk) FILTER (WHERE status IN ('paid','granted')),0) AS revenue, count(*) FILTER (WHERE status IN ('pending','request'))::int AS pending FROM location_orders WHERE created_at > $1::timestamptz AND created_at < $2::timestamptz", [sinceTs, untilTs])).rows[0];
  const ordersByDay = (await q("SELECT to_char(created_at,'YYYY-MM-DD') AS d, count(*)::int AS n, count(*) FILTER (WHERE status IN ('paid','granted'))::int AS paid FROM location_orders WHERE created_at > $1::timestamptz AND created_at < $2::timestamptz GROUP BY 1 ORDER BY 1", [sinceTs, untilTs])).rows;
  const customers = Number(((await q('SELECT count(*)::int AS n FROM supporters WHERE location_package IS NOT NULL')).rows[0] || {}).n || 0);
  const logins = (await q("SELECT count(DISTINCT supporter_id)::int AS n FROM user_events WHERE type='login' AND created_at > $1::timestamptz AND created_at < $2::timestamptz", [sinceTs, untilTs])).rows[0];
  const ordersByAttr = (await q("SELECT COALESCE(NULLIF(utm_source,''),'(bez značky)') AS source, COALESCE(NULLIF(utm_campaign,''),'(bez značky)') AS campaign, COALESCE(NULLIF(utm_content,''),'') AS content, COALESCE(ad_id,'') AS ad_id, count(*)::int AS total, count(*) FILTER (WHERE status IN ('paid','granted'))::int AS paid, COALESCE(sum(amount_czk) FILTER (WHERE status IN ('paid','granted')),0) AS revenue FROM location_orders WHERE created_at > $1::timestamptz AND created_at < $2::timestamptz GROUP BY 1,2,3,4 ORDER BY revenue DESC", [sinceTs, untilTs]).catch(() => ({ rows: [] }))).rows;
  // detail pro marketing: tržba po dnech, balíčky (zaplacené), hodiny objednávek
  const revenueByDay = (await q("SELECT to_char(created_at,'YYYY-MM-DD') AS d, COALESCE(sum(amount_czk) FILTER (WHERE status IN ('paid','granted')),0) AS revenue FROM location_orders WHERE created_at > $1::timestamptz AND created_at < $2::timestamptz GROUP BY 1 ORDER BY 1", [sinceTs, untilTs])).rows;
  const ordersByPackage = (await q("SELECT package, count(*)::int AS total, count(*) FILTER (WHERE status IN ('paid','granted'))::int AS paid, COALESCE(sum(amount_czk) FILTER (WHERE status IN ('paid','granted')),0) AS revenue FROM location_orders WHERE created_at > $1::timestamptz AND created_at < $2::timestamptz GROUP BY package ORDER BY paid DESC", [sinceTs, untilTs])).rows;
  const oh = (await q("SELECT extract(hour from created_at AT TIME ZONE 'Europe/Prague')::int AS h, count(*)::int AS n FROM location_orders WHERE created_at > $1::timestamptz AND created_at < $2::timestamptz GROUP BY 1", [sinceTs, untilTs])).rows; const orderHours = new Array(24).fill(0); oh.forEach((r) => { if (r.h >= 0 && r.h < 24) orderHours[r.h] = r.n; });
  // chování na stránce (?path=) – jen když si HolyOS vyžádá detail
  let behavior = null; const bp = String(req.query.path || '').slice(0, 120);
  if (bp) { const ev = (await q("SELECT sid, kind, label, meta, t_ms, created_at FROM page_events WHERE path = $1 AND created_at > $2::timestamptz AND created_at < $3::timestamptz ORDER BY created_at", [bp, sinceTs, untilTs])).rows;
    const sess = new Set(), scroll = { 25: new Set(), 50: new Set(), 75: new Set(), 100: new Set() }, sections = {}, dwell = {}, clicks = {}, exits = {}, grid = {}, time = {}, dev = { m: 0, d: 0 }, refs = {}; const evs = {}, devSids = { m: new Set(), d: new Set() };
    ev.forEach((r) => { sess.add(r.sid); const m = r.meta || {};
      if (r.kind === 'view') { dev[m.ua === 'm' ? 'm' : 'd']++; devSids[m.ua === 'm' ? 'm' : 'd'].add(r.sid); const ref = (m.ref || '').replace(/^https?:\/\//, '').split('/')[0] || 'přímo'; refs[ref] = (refs[ref] || 0) + 1; }
      else if (r.kind === 'scroll' && scroll[r.label]) scroll[r.label].add(r.sid);
      else if (r.kind === 'section' && r.label) (sections[r.label] = sections[r.label] || new Set()).add(r.sid);
      else if (r.kind === 'dwell' && Array.isArray(m.secs)) m.secs.forEach((d) => { if (!d || !d.l) return; const o = dwell[d.l] = dwell[d.l] || { s: 0, sids: new Set() }; o.s += Number(d.s) || 0; o.sids.add(r.sid); });
      else if (r.kind === 'click' && r.label) { const k = r.label + (m.sec ? ' @ ' + m.sec : ''); (clicks[k] = clicks[k] || new Set()).add(r.sid); }
      else if (r.kind === 'custom' && r.label) { const o = evs[r.label] = evs[r.label] || { sids: new Set(), total: 0 }; o.sids.add(r.sid); o.total++; }
      else if (r.kind === 'exit') exits[r.label || '(nahoře)'] = (exits[r.label || '(nahoře)'] || 0) + 1;
      else if (r.kind === 'mouse' && m.g) Object.keys(m.g).forEach((k) => { grid[k] = (grid[k] || 0) + Number(m.g[k] || 0); });
      else if (r.kind === 'time') time[r.sid] = (time[r.sid] || 0) + (Number(m.s) || 0); });
    const n = sess.size; const sec = Object.keys(sections).map((k) => ({ name: k, seen: sections[k].size, avg_secs: dwell[k] ? Math.round(dwell[k].s / Math.max(1, dwell[k].sids.size)) : 0 })).sort((a, b) => b.seen - a.seen);
    behavior = { sessions: n, scroll: { 25: scroll[25].size, 50: scroll[50].size, 75: scroll[75].size, 100: scroll[100].size }, sections: sec, clicks: Object.keys(clicks).map((k) => ({ name: k, n: clicks[k].size })).sort((a, b) => b.n - a.n).slice(0, 25), exits: Object.keys(exits).map((k) => ({ name: k, n: exits[k] })).sort((a, b) => b.n - a.n), avg_time: Object.keys(time).length ? Math.round(Object.values(time).reduce((a, b) => a + b, 0) / Object.keys(time).length) : null, devices: dev, device_sessions: { m: devSids.m.size, d: devSids.d.size }, events: Object.keys(evs).map((k) => ({ name: k, sessions: evs[k].sids.size, total: evs[k].total })).sort((a, b) => b.sessions - a.sessions), referrers: Object.keys(refs).map((k) => ({ name: k, n: refs[k] })).sort((a, b) => b.n - a.n).slice(0, 10), mouse: grid }; }
  if (behavior) { try { Object.assign(behavior, behaviorExtras(ev)); } catch (e) { /* rozšířená data jsou nepovinná */ } }
  // Unikátní návštěvníci stránky z reklamy (UTM zdroj fb/ig/meta/google, fbclid, gclid, utm_medium cpc/paid) — samostatný dotaz, nezávislý na rozšířené analýze
  let adSessions = null;
  if (bp) { try { adSessions = Number(((await q("SELECT count(DISTINCT COALESCE(substring(meta->>'q' from 'fbclid=([^&]+)'), 'sid:' || sid))::int AS n FROM page_events WHERE path = $1 AND kind = 'view' AND created_at > $2::timestamptz AND created_at < $3::timestamptz AND (meta->>'q') ~* $4", [bp, sinceTs, untilTs, '(utm_source=(fb|facebook|ig|instagram|meta|google)|fbclid=|gclid=|utm_medium=(cpc|paid))'])).rows[0] || {}).n || 0); } catch (e) { adSessions = null; } }
  // Atribuce schůzek: u každé rezervace (leads.kind='meeting', ref_id = id rezervace v HolyOS) značky reklamy z prvního dotyku
  let meetingAttr = null;
  if (bp) { try { meetingAttr = (await q("SELECT ref_id, source FROM leads WHERE kind = 'meeting' AND created_at > $1::timestamptz AND created_at < $2::timestamptz", [sinceTs, untilTs])).rows.map((r) => { const s = r.source || {}; return { ref_id: r.ref_id, utm_source: s.utm_source || null, utm_campaign: s.utm_campaign || null, utm_content: s.utm_content || null, utm_term: s.utm_term || null, ad_id: s.ad_id || null, fbclid: s.fbclid ? true : false }; }); } catch (e) { meetingAttr = null; } }
  res.json({ days, ordersByAttr, visits, uniques, orders, ordersByDay, revenueByDay, ordersByPackage, orderHours, customers, logins: Number(logins.n || 0), behavior, ad_sessions: adSessions, meeting_attr: meetingAttr });
}));
// Živý přehled návštěvníků záchytné stránky pro HolyOS Centrum reklamy: kdo je teď na stránce a co dělá (anonymně, bez obsahu polí)
const LIVE_LBL = { misto_cta: 'klik na CTA', misto_checkout: 'vstoupil do platby', misto_checkout_fail: 'platba selhala', misto_paid_return: 'vrátil se po zaplacení ✔', misto_pay_canceled: 'zrušil platbu', form_submit: 'odeslal formulář', form_abandon: 'opustil rozepsaný formulář' };
function liveAction(r) {
  const m = r.meta || {};
  if (r.kind === 'view') return 'otevřel stránku';
  if (r.kind === 'click') return 'klik: ' + (r.label || '?');
  if (r.kind === 'section') return 'čte: ' + (r.label || '?');
  if (r.kind === 'scroll') return 'doscrolloval na ' + r.label + ' %';
  if (r.kind !== 'custom') return null;
  const l = r.label || '';
  if (l === 'pkg_pick') return 'vybral balíček ' + (m.v || '?');
  if (l === 'field_focus') return 'vyplňuje pole „' + (m.f || '?') + '"';
  if (l === 'rage_click') return 'opakovaně klikal (' + (m.sec || '–') + ')';
  if (l === 'dead_click') return 'klik mimo tlačítko (' + (m.sec || '–') + ')';
  if (l === 'interact') return 'ovládá prvek „' + (m.f || '?') + '"';
  if (l === 'misto_checkout') return 'vstoupil do platby' + (m.variant ? ' (' + m.variant + ')' : '');
  if (LIVE_LBL[l]) return LIVE_LBL[l];
  if (/^(perf|survey)$/.test(l) || /^video_/.test(l)) return null;
  return l;
}
app.get('/api/holyos/ads-live', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const secret = process.env.BS2_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'bs2-api', issuer: 'holyos' }); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
  const bp = String(req.query.path || '').slice(0, 120); if (!bp) return res.json({ now: 0, visitors: [], feed: [] });
  const ev = (await q("SELECT sid, kind, label, meta, t_ms, created_at FROM page_events WHERE (path = $1 OR ($1 <> '/' AND path LIKE $1 || '/%')) AND created_at > now() - interval '60 minutes' ORDER BY created_at", [bp])).rows;
  const now = Date.now(); const by = {};
  ev.forEach((r) => { (by[r.sid] = by[r.sid] || []).push(r); });
  const visitors = [], feed = [], recentAll = []; let last5 = 0, last30 = 0;
  Object.keys(by).forEach((sid) => {
    const list = by[sid]; const lastR = list[list.length - 1]; const ago = (now - new Date(lastR.created_at).getTime()) / 1000;
    const hidden = lastR.kind === 'exit'; const id = '#' + require('crypto').createHash('md5').update(sid).digest('hex').slice(0, 4);
    const view = list.find((r) => r.kind === 'view'); const vm = (view && view.meta) || {};
    const acts = list.map((r) => ({ at: new Date(r.created_at).getTime(), text: liveAction(r), r })).filter((a) => a.text);
    acts.slice(-12).forEach((a) => feed.push({ id, at: a.at, text: a.text }));
    if (ago <= 300 && !hidden) last5++; if (ago <= 1800) last30++;
    const camp = (() => { try { const u = new URLSearchParams(String(vm.q || '').replace(/^\?/, '')); const s = u.get('utm_source'), c = u.get('utm_campaign'); if (s || c) return (s || '–') + (c ? ' / ' + c : ''); if (u.get('fbclid')) return 'Facebook'; if (u.get('gclid')) return 'Google'; } catch (e) { /* bez zdroje */ } const rf = String(vm.ref || '').replace(/^https?:\/\//, '').split('/')[0]; return rf || 'přímo'; })();
    recentAll.push({ id, source: camp, last_at: new Date(lastR.created_at).getTime(), last_ago: Math.round(ago), hidden, active: !hidden && ago <= 60 }); // všichni z posledních 60 min (i ti, kteří už odešli) – pro počty „za 5 / 30 min" v aplikaci
    if (ago > 60 && !(ago <= 300 && !hidden)) return;
    const pings = list.filter((r) => r.kind === 'ping'); const lp = pings[pings.length - 1]; const secEv = list.filter((r) => r.kind === 'section'); const section = (lp && lp.label) || (secEv.length ? secEv[secEv.length - 1].label : '');
    const scroll = Math.max(0, ...list.filter((r) => r.kind === 'scroll').map((r) => Number(r.label) || 0), lp && lp.meta ? Number(lp.meta.s) || 0 : 0);
    const lastCustom = [...list].reverse().find((r) => r.kind === 'custom' && !/^(perf|survey)$/.test(r.label || '') && !/^video_/.test(r.label || ''));
    const recent = (r) => r && (now - new Date(r.created_at).getTime()) < 120e3;
    let status = section ? 'čte: ' + section : 'prohlíží stránku';
    if (lastCustom && recent(lastCustom)) { const l = lastCustom.label; if (l === 'misto_checkout') status = '💳 v platební bráně'; else if (l === 'field_focus' || l === 'form_submit') status = '✍️ vyplňuje formulář'; else if (l === 'pkg_pick') status = '📦 vybírá balíček'; else if (l === 'misto_paid_return') status = '✅ zaplatil'; }
    const lastAct = acts.length ? acts[acts.length - 1] : null;
    const first = new Date(list[0].created_at).getTime();
    visitors.push({ id, device: vm.ua === 'm' ? 'mobil' : vm.ua === 'd' ? 'počítač' : '?', browser: vm.br || '', source: camp, secs: Math.round((now - first) / 1000), scroll, section, status, active: !hidden && ago <= 60, hidden, last_ago: Math.round(ago), last_action: lastAct ? lastAct.text : '', actions: acts.slice(-6).reverse().map((a) => ({ ago: Math.round((now - a.at) / 1000), text: a.text })) });
  });
  feed.sort((a, b) => b.at - a.at);
  const nowCount = visitors.filter((v) => v.active).length;
  res.json({ at: new Date().toISOString(), now: nowCount, last5, last30, recent: recentAll, visitors: visitors.sort((a, b) => (b.active - a.active) || a.last_ago - b.last_ago).slice(0, 40), feed: feed.slice(0, 25).map((f) => ({ id: f.id, ago: Math.round((now - f.at) / 1000), text: f.text })) });
}));
// Skutečné návštěvy záchytné stránky z odkazů v oslovení: kódy leadů (?l=<kód>) z OPRAVDOVÉHO zobrazení stránky v prohlížeči (JS sledování),
// ne z automatických otevření odkazu (poštovní skenery, náhledy). HolyOS podle toho počítá „otevřel odkaz" ve funelu.
// ── Záchytné stránky z HolyOS: zveřejnění / stažení (JWT jako ostatní /api/holyos/*) a servírování na /lp/<slug> ──
function holyosAuth(req, res) { const secret = process.env.BS2_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); if (!secret || !m) { res.status(401).json({ error: 'Neautorizováno' }); return false; } try { jwt.verify(m[1], secret, { audience: 'bs2-api', issuer: 'holyos' }); return true; } catch (e) { res.status(401).json({ error: 'Neplatný token' }); return false; } }
const LP_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const LP_RESERVED = ['location', 'findlocation', 'login', 'activate', 'home', 'admin', 'api', 'img', 'arena', 'app'];
app.post('/api/holyos/landing', wrap(async (req, res) => {
  if (!holyosAuth(req, res)) return;
  const b = req.body || {}; const slug = String(b.slug || '').toLowerCase();
  if (!LP_SLUG.test(slug) || LP_RESERVED.includes(slug)) return res.status(400).json({ error: 'Neplatný název adresy (jen malá písmena, číslice a pomlčky).' });
  const html = String(b.html || ''); if (!/<html/i.test(html) || html.length > 3000000) return res.status(400).json({ error: 'Chybí HTML stránky' });
  await q('INSERT INTO landing_pages (slug, title, html, published, source, updated_at) VALUES ($1,$2,$3,true,$4,now()) ON CONFLICT (slug) DO UPDATE SET title=EXCLUDED.title, html=EXCLUDED.html, published=true, source=EXCLUDED.source, updated_at=now()', [slug, String(b.title || '').slice(0, 200), html, String(b.source || 'holyos').slice(0, 80)]);
  res.json({ ok: true, slug, path: '/lp/' + slug });
}));
app.delete('/api/holyos/landing/:slug', wrap(async (req, res) => {
  if (!holyosAuth(req, res)) return;
  await q('UPDATE landing_pages SET published=false, updated_at=now() WHERE slug=$1', [String(req.params.slug || '').toLowerCase()]);
  res.json({ ok: true });
}));
app.get('/lp/:slug', wrap(async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase(); if (!LP_SLUG.test(slug)) return res.status(404).send('Stránka nenalezena');
  const r = (await q('SELECT html FROM landing_pages WHERE slug=$1 AND published=true', [slug])).rows[0];
  if (!r) return res.status(404).send('Stránka nenalezena');
  // Měření návštěv (page_hits jako u ostatních stránek) + odkazy/formuláře bez cíle → registrace do BS2
  const inj = '<script>(function(){var sid;try{sid=localStorage.getItem("bs2pv");if(!sid){sid=Math.random().toString(36).slice(2)+Date.now().toString(36);localStorage.setItem("bs2pv",sid);}}catch(e){sid="x"+Date.now();}'
    + 'try{fetch("/api/presence/ping",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sid:sid,path:location.pathname}),keepalive:true});}catch(e){}'
    + 'var go=function(){location.href="/login?from=lp-' + slug + '"+(location.search?"&"+location.search.slice(1):"");};'
    + 'document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a,button");if(!a)return;var h=a.getAttribute("href");if((a.tagName==="A"&&(!h||h==="#"||h.indexOf("javascript:")===0))||(a.tagName==="BUTTON"&&!a.closest("form")&&/\\b(ú[čc]et|registr|za[čc]ít|zjistit|vyzkou|chci|zaregistr|vytvo)/i.test(a.textContent||""))){e.preventDefault();go();}},true);'
    + 'document.addEventListener("submit",function(e){e.preventDefault();go();},true);})();<\/script>';
  const inj2 = inj + '<script>' + require('./stats-track').PUB_TRACK_JS + '<\/script>'; // chování návštěvníka (scroll, sekce, kliky…) + první dotyk pro lead
  let html = r.html; const i = html.toLowerCase().lastIndexOf('</body>'); html = i >= 0 ? html.slice(0, i) + inj2 + html.slice(i) : html + inj2;
  res.set('Cache-Control', 'public, max-age=60'); res.type('html').send(html);
}));
// Aktuální ceník online produktů (Prověření lokality, Vyhledávač míst, dokupy) pro AI ředitele v HolyOS – ceny v Kč vč. úprav z admin → Online produkty
app.get('/api/holyos/catalog', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const secret = process.env.BS2_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'bs2-api', issuer: 'holyos' }); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
  const kc = (a) => Math.round(Number(a || 0)) / 100;
  res.json({
    location: Object.entries(LOC.PACKAGES).map(([k, v]) => ({ key: k, name: v.name, desc: v.desc, price_czk: kc(v.amount) })),
    finder: Object.entries(LOC.FINDER_PRICES).map(([k, a]) => ({ key: k, name: 'Vyhledávač míst – ' + ((LOC.PACKAGES[k] || {}).label || k), desc: 'Přístup do aplikace Vyhledávač míst na 12 měsíců', price_czk: kc(a) })),
    addons: Object.entries(LOC.EVAL_PACKS).map(([k, v]) => ({ key: k, name: v.name, desc: v.desc, price_czk: kc(v.amount) })),
    upgrades: 'Přechod na vyšší balíček = doplatek rozdílu ceny',
  });
}));
app.get('/api/holyos/ads-landing-codes', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const secret = process.env.BS2_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'bs2-api', issuer: 'holyos' }); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
  const bp = String(req.query.path || '').slice(0, 120); if (!bp) return res.json({ codes: [] });
  const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 90));
  const rows = (await q("SELECT meta, created_at, sid FROM page_events WHERE path = $1 AND kind = 'view' AND created_at > now() - ($2::int * interval '1 day') ORDER BY created_at", [bp, days])).rows;
  const seen = {};
  rows.forEach((r) => { const qs = String((r.meta || {}).q || '').replace(/^\?/, ''); let code = null; try { code = new URLSearchParams(qs).get('l'); } catch (e) { code = null; } if (!code || code.length > 40) return; if (!seen[code]) seen[code] = { code, first_at: r.created_at, n: 0, ua: (r.meta || {}).ua || '' }; seen[code].n++; });
  res.json({ codes: Object.values(seen) });
}));
app.get('/api/presence', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!_presCache.data || Date.now() - _presCache.at > 10e3) {
    const c = ST.presenceCounts();
    let hour = 0; try { hour = Number(((await q("SELECT count(DISTINCT supporter_id)::int AS c FROM user_events WHERE created_at > now() - interval '60 minutes' AND supporter_id IS NOT NULL")).rows[0] || {}).c || 0); } catch (e) { hour = 0; }
    const now = c.now + c.anon_now, hr = Math.max(hour, c.hour) + c.anon_hour;
    _presCache = { at: Date.now(), data: { now, hour: hr, total: now + hr } };
  }
  res.json(_presCache.data);
}));
// Veřejné sledování chování na záchytných stránkách (bez přihlášení) – dávka událostí z PUB_TRACK_JS
const PUB_EV = ['view', 'scroll', 'section', 'dwell', 'click', 'mouse', 'time', 'exit', 'custom', 'ping'];
app.post('/api/public/track', wrap(async (req, res) => {
  res.status(204); const b = req.body || {}; const sid = String(b.sid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64); const path = String(b.path || '').split('?')[0].replace(/\/+$/, '').slice(0, 120) || '/';
  if (!sid || !(PUBLIC_HIT_PATHS.includes(path) || /^\/lp\/[a-z0-9-]{1,60}$/.test(path)) || !Array.isArray(b.ev) || rateLimited('ptk:' + req.ip, 3000, 3600e3)) return res.end();
  // známý lead (po rezervaci/objednávce) – každé další sezení se mu připíše, ať vidíme celé jeho chování
  const leadId = parseInt(b.lead, 10); if (leadId > 0) q('UPDATE leads SET sids = array_append(sids, $2) WHERE id=$1 AND NOT ($2 = ANY(sids)) AND cardinality(sids) < 200', [leadId, sid]).catch(() => {});
  const rows = b.ev.slice(0, 40).filter((e) => e && PUB_EV.includes(e.k)).map((e) => [sid, path, e.k, e.l != null ? String(e.l).slice(0, 80) : null, e.m && typeof e.m === 'object' && JSON.stringify(e.m).length <= 4000 ? JSON.stringify(e.m) : null, Number.isFinite(e.t) ? Math.round(e.t) : null]);
  if (rows.length) { const vals = []; const ph = rows.map((r, i) => { vals.push(...r); const o = i * 6; return '($' + (o + 1) + ',$' + (o + 2) + ',$' + (o + 3) + ',$' + (o + 4) + ',$' + (o + 5) + '::jsonb,$' + (o + 6) + ')'; }).join(','); await q('INSERT INTO page_events (sid, path, kind, label, meta, t_ms) VALUES ' + ph, vals).catch(() => {}); }
  res.end();
}));
app.post('/api/track', (req, res) => {
  try {
    const s = readCookie(req, USER_COOKIE); const b = req.body || {};
    if (!s || s.kind !== 'user' || !TRACK_TYPES.includes(b.type) || rateLimited('trk:' + s.sid, 900, 60e3)) return res.status(204).end();
    let meta = b.meta && typeof b.meta === 'object' ? b.meta : null; if (meta && JSON.stringify(meta).length > 1200) meta = null;
    if (b.type === 'ping') ST.ping(req, s.sid, { sid: b.sid, path: b.path }); else ST.track(req, s.sid, b.type, { sid: b.sid, path: b.path, label: b.label, meta });
  } catch (e) { /* ignoruj */ }
  res.status(204).end();
});
app.get('/vop', (req, res) => res.send(V.vopPage()));

// ── Prověření lokality (/location): veřejná prodejní stránka, Stripe Checkout, webhook, admin ──
// Stripe bez SDK (REST přes fetch). Env: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, BS2_LOCATION_NOTIFY_EMAIL.
const PUBT = '<script>' + require('./stats-track').PUB_TRACK_JS + '</script></body>';
app.get('/findlocation', (req, res) => { res.set('Cache-Control', 'no-cache'); res.send(FL.findLocationPage(LAPP.LIMITS, LAPP.SEARCH_LIMITS).replace('</body>', PUBT)); });
app.get('/location', (req, res) => { res.set('Cache-Control', 'no-cache'); res.send(LOC.locationPage(LAPP.LIMITS, LAPP.SEARCH_LIMITS).replace('</body>', PUBT)); });
// Cesta k rozhodnutí (záchytná stránka funelu, značka Best Series 2.0): 3 kroky k prádlomatu → CTA na vytvoření účtu
// Společný obal stránek cesty: logo, počítadlo „právě si prohlíží", měření návštěv
const CI18N = require('./cesta-i18n');
const cestaShell = (html) => CI18N.addSwitch(html.replace('@@LOGO@@', '<span style="margin-right:10px;display:inline-flex">' + require('./logo').logoSvg(34, 'cs') + '</span>').replace('@@FOOTER@@', '<div style="max-width:720px;margin:0 auto;padding:0 22px 40px">' + require('./footer').siteFooter() + '</div>').replace('</style>', require('./footer').FOOTER_CSS + V.PRESENCE_CSS + '</style>').replace('<!--PRESENCE-->', V.PRESENCE_HTML).replace('</body>', '<script>' + V.PRESENCE_JS + '</script>' + PUBT));
app.get('/cesta', wrap(async (req, res) => {
  const fs = require('fs'), path = require('path');
  res.set('Cache-Control', 'no-cache').type('html').send(cestaShell(fs.readFileSync(path.join(__dirname, 'cesta.html'), 'utf8')));
}));
// Navazující stránky cesty (dříve pradlomaty.info/info, /vlastni-kapital, /financovani, /schuzka) – stejný obsah v designu BS2
const CP = require('./cesta-pages');
app.get('/cesta/info', (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(cestaShell(CP.infoPage())));
app.get('/cesta/vlastni-kapital', (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(cestaShell(CP.vlastniPage())));
app.get('/cesta/financovani', (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(cestaShell(CP.financovaniPage())));
app.get('/cesta/schuzka', (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(cestaShell(CP.schuzkaPage())));
app.get('/cesta/booking.js', (req, res) => res.set('Cache-Control', 'no-cache').type('application/javascript').send(CP.bookingJs()));
// Polská verze (/cesta/pl…): stejné stránky přeložené slovníkem (cesta-i18n.js) + přepínač CZ | PL v hlavičce
const plSend = (res, html) => res.set('Cache-Control', 'no-cache').type('html').send(CI18N.toPl(cestaShell(html)));
app.get('/cesta/pl', wrap(async (req, res) => { plSend(res, require('fs').readFileSync(require('path').join(__dirname, 'cesta.html'), 'utf8')); }));
app.get('/cesta/pl/info', (req, res) => plSend(res, CP.infoPage()));
app.get('/cesta/pl/vlastni-kapital', (req, res) => plSend(res, CP.vlastniPage()));
app.get('/cesta/pl/financovani', (req, res) => plSend(res, CP.financovaniPage()));
app.get('/cesta/pl/schuzka', (req, res) => plSend(res, CP.schuzkaPage()));
app.get('/cesta/booking.pl.js', (req, res) => res.set('Cache-Control', 'no-cache').type('application/javascript').send(CI18N.bookingToPl(CP.bookingJs())));
// Rezervace schůzky: proxy na HolyOS /api/compounder/* (termíny a rezervace žijí v HolyOS, lead se páruje tokenem t z SMS)
async function holyosMeeting(req, res, method, sub) {
  try {
    const r = await fetch(HOLYOS_URL + '/api/compounder/' + sub, { method, headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {}, body: method === 'POST' ? JSON.stringify(req.body || {}) : undefined, signal: AbortSignal.timeout(15000) });
    const txt = await r.text(); res.status(r.status).type('application/json').send(txt);
  } catch (e) { console.warn('[bs2] cesta meeting proxy:', e.message); res.status(502).json({ ok: false, error: 'Rezervace je teď nedostupná. Zkuste to prosím za chvíli.' }); }
}
app.get('/api/cesta/meeting-slots', (req, res) => holyosMeeting(req, res, 'GET', 'meeting-slots?days=' + (parseInt(req.query.days, 10) || 15)));
app.get('/api/cesta/meeting-contact', (req, res) => holyosMeeting(req, res, 'GET', 'meeting-contact?t=' + encodeURIComponent(String(req.query.t || '')) + '&l=' + encodeURIComponent(String(req.query.l || ''))));
app.get('/api/cesta/meeting-reservation', (req, res) => holyosMeeting(req, res, 'GET', 'meeting-reservation?t=' + encodeURIComponent(String(req.query.t || '')) + '&l=' + encodeURIComponent(String(req.query.l || ''))));
// Rezervace z /cesta: kontakt (jméno, příjmení, e-mail, telefon) → rezervace v HolyOS + účet v BS2 (pozvaný) + e-mail s přihlášením
app.post('/api/cesta/meeting-reservation', wrap(async (req, res) => {
  if (rateLimited('cmr:' + req.ip, 20, 3600e3)) return res.status(429).json({ ok: false, error: 'Příliš mnoho pokusů. Zkuste to prosím později.' });
  const b = req.body || {};
  const f = { first_name: String(b.first_name || '').trim().slice(0, 80), last_name: String(b.last_name || '').trim().slice(0, 80), email: String(b.email || '').trim().toLowerCase().slice(0, 160), phone: String(b.phone || '').trim().slice(0, 30) };
  if (!f.first_name || !f.last_name) return res.status(400).json({ ok: false, error: 'Vyplňte prosím jméno a příjmení.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)) return res.status(400).json({ ok: false, error: 'Zadejte prosím platný e-mail.' });
  if (!/^[+0-9 ()./-]{6,25}$/.test(f.phone) || f.phone.replace(/\D/g, '').length < 9) return res.status(400).json({ ok: false, error: 'Zadejte prosím platný telefon.' });
  if (b.gdpr !== true && String(b.gdpr) !== '1') return res.status(400).json({ ok: false, error: 'Pro rezervaci je potřeba souhlas se zpracováním osobních údajů.' });
  // Je to už existující podporovatel v BS2? Takový se do kontaktů Compounderu NEzakládá (jen noví zájemci z kalendáře).
  let existingAccount = false;
  try { existingAccount = !!(await q('SELECT 1 FROM supporters WHERE lower(email)=$1', [f.email])).rows.length; } catch (e) { /* bez příznaku = nový */ }
  // 1) rezervace v HolyOS
  let d;
  try {
    const r = await fetch(HOLYOS_URL + '/api/compounder/meeting-reservation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ slot_id: b.slot_id, t: b.t || undefined, l: b.l || undefined, change: b.change || undefined, mode: b.mode, path: b.path, lang: b.lang === 'pl' ? 'pl' : undefined, name: f.first_name + ' ' + f.last_name, email: f.email, phone: f.phone, existing_account: existingAccount }) });
    d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) return res.status(r.status >= 400 ? r.status : 400).json({ ok: false, error: d.error || 'Rezervaci se nepodařilo dokončit.' });
  } catch (e) { console.warn('[bs2] cesta rezervace:', e.message); return res.status(502).json({ ok: false, error: 'Rezervace je teď nedostupná. Zkuste to prosím za chvíli.' }); }
  // 2) účet v BS2 (když ještě neexistuje) – pozvaný; nick + heslo si zvolí přes odkaz z e-mailu
  let account = 'exists', u = null;
  try {
    u = (await q('SELECT id, password_hash, status FROM supporters WHERE email=$1', [f.email])).rows[0];
    if (!u) {
      const tail = f.phone.replace(/\D/g, '').slice(-9);
      const phoneTaken = (await q("SELECT 1 FROM supporters WHERE phone IS NOT NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 9)=$1", [tail])).rows.length > 0;
      u = (await q("INSERT INTO supporters (email, first_name, last_name, phone, status, user_type, source, gdpr_consent_at) VALUES ($1,$2,$3,$4,'invited','new','cesta',now()) RETURNING id, password_hash, status", [f.email, f.first_name, f.last_name, phoneTaken ? null : f.phone])).rows[0];
      account = 'created';
    }
  } catch (e) { console.warn('[bs2] cesta účet:', e.message); account = 'error'; }
  // 3) e-mail: potvrzení termínu + přihlášení / aktivace účtu
  const MON = ['ledna', 'února', 'března', 'dubna', 'května', 'června', 'července', 'srpna', 'září', 'října', 'listopadu', 'prosince'];
  const dt = new Date(d.starts_at); const p = new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).formatToParts(dt).reduce((a, x) => (a[x.type] = x.value, a), {});
  const when = p.weekday + ' ' + p.day + '. ' + MON[(+p.month) - 1] + ' v ' + p.hour + ':' + p.minute;
  const modeTxt = d.mode === 'online' ? 'online video hovor (odkaz vám pošleme před schůzkou)' : d.mode === 'osobne' ? 'osobní schůzka (místo upřesníme)' : 'schůzka';
  // Polská verze (zájemce rezervoval na /cesta/pl): potvrzení i kalendářová pozvánka v polštině
  const isPl = b.lang === 'pl';
  const PL_MON = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'];
  const PL_DAY = { Sunday: 'niedziela', Monday: 'poniedziałek', Tuesday: 'wtorek', Wednesday: 'środa', Thursday: 'czwartek', Friday: 'piątek', Saturday: 'sobota' };
  const pp = isPl ? new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Prague', weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(dt).reduce((a, x) => (a[x.type] = x.value, a), {}) : null;
  const whenPl = isPl ? PL_DAY[pp.weekday] + ' ' + pp.day + ' ' + PL_MON[(+pp.month) - 1] + ' o ' + pp.hour + ':' + pp.minute : '';
  const modeTxtPl = d.mode === 'online' ? 'rozmowa wideo online (link wyślemy przed spotkaniem)' : d.mode === 'osobne' ? 'spotkanie osobiste (miejsce ustalimy)' : 'spotkanie';
  const activated = !!(u && u.password_hash);
  // Kalendářová pozvánka (.ics) — přidá se do e-mailu jako příloha (Outlook / Google / Apple kalendář)
  const icsDt = (x) => x.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const icsEsc = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  const durMin = Number(d.duration_min) || 17;
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Best Series//Schuzka//CS', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
    'UID:schuzka-' + (d.id || Date.now()) + '@bestseries2.cz', 'DTSTAMP:' + icsDt(new Date()), 'DTSTART:' + icsDt(dt), 'DTEND:' + icsDt(new Date(dt.getTime() + durMin * 60000)),
    'SUMMARY:' + icsEsc(isPl ? 'Spotkanie Best Series – automat pralniczy' : 'Schůzka Best Series – prádlomat'), 'DESCRIPTION:' + icsEsc(isPl ? 'Potwierdzone spotkanie (' + modeTxtPl + '). Potrwa około ' + durMin + ' minut. Best Series s.r.o.' : 'Potvrzená schůzka (' + modeTxt + '). Potrvá zhruba ' + durMin + ' minut. Best Series s.r.o.'),
    'STATUS:CONFIRMED', 'BEGIN:VALARM', 'TRIGGER:-PT1H', 'ACTION:DISPLAY', 'DESCRIPTION:' + (isPl ? 'Spotkanie Best Series za godzinę' : 'Schůzka Best Series za hodinu'), 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const body = 'Dobrý den, ' + require('./vocative').vocFirst(f.first_name, require('./vocative').isFemale(f.first_name, f.last_name)) + ',\n\nvaši schůzku potvrzujeme: ' + when + ' – ' + modeTxt + '. Potrvá zhruba ' + durMin + ' minut.\n\nTermín jsme si pro vás pevně vyhradili a rádi bychom, abyste ho využili – berte to prosím jako domluvu, na které nám záleží. Pozvánku do kalendáře najdete v příloze tohoto e-mailu (stačí na ni kliknout). Kdyby vám termín přesto nevyhovoval, můžete ho jedním kliknutím změnit pomocí tlačítka níže.\n\n'
    + (activated ? '' : 'Zároveň jsme vám založili účet v Best Series 2.0 – aktivujete ho na ' + PUBLIC_URL + '/activate (zadejte tento e-mail ' + f.email + ' a zvolte si nick a heslo).')
    + '\n\nBest Series s.r.o.';
  const bodyPl = 'Dzień dobry,\n\npotwierdzamy Twoje spotkanie: ' + whenPl + ' – ' + modeTxtPl + '. Potrwa około ' + durMin + ' minut.\n\nTen termin zarezerwowaliśmy specjalnie dla Ciebie i bardzo zależy nam na tym, abyś z niego skorzystał – potraktuj to proszę jako umowę, na której nam zależy. Zaproszenie do kalendarza znajdziesz w załączniku tego e-maila (wystarczy w nie kliknąć). Gdyby termin jednak Ci nie odpowiadał, możesz go zmienić jednym kliknięciem za pomocą przycisku poniżej.\n\n'
    + (activated ? '' : 'Jednocześnie założyliśmy Ci konto w Best Series 2.0 – aktywujesz je na ' + PUBLIC_URL + '/activate (podaj ten adres e-mail ' + f.email + ' i wybierz nick oraz hasło).')
    + '\n\nBest Series s.r.o.';
  sendBs2Mail({ to: f.email, subject: isPl ? 'Potwierdzenie spotkania ' + whenPl + (activated ? '' : ' · dostęp do Best Series 2.0') : 'Potvrzení schůzky ' + when + (activated ? '' : ' · přístup do Best Series 2.0'), body: isPl ? bodyPl : body, ics, link: PUBLIC_URL + (isPl ? '/cesta/pl/schuzka' : '/cesta/schuzka') + (d.change_token ? '?zmena=' + encodeURIComponent(d.change_token) : ''), linkLabel: isPl ? 'Zmień termin' : 'Změnit termín', sender: 'pradlomaty' }).catch((e) => console.warn('[bs2] cesta mail:', e.message));
  const leadId = await recordLead({ kind: 'meeting', refId: d.id, supporterId: u && u.id, name: f.first_name + ' ' + f.last_name, email: f.email, phone: f.phone, lead: b.lead,
    detail: { termin: when, forma: d.mode || null, cesta: d.financing_path || b.path || null, ucet: account === 'created' ? 'nový' : 'existující', sms_token: !!b.t },
    title: '📅 Schůzka ' + when + (account === 'created' ? ' + nový účet' : '') });
  res.json(Object.assign({}, d, { account: account === 'error' ? 'exists' : account, lead_id: leadId }));
}));
// Aréna – kvízová záchytná stránka (Milionář): jméno → 5 otázek → virtuální kapitál → CTA na Prověření lokality
app.get('/arena', (req, res) => { res.set('Cache-Control', 'no-cache'); res.send(require('./arena').arenaPage().replace('</body>', PUBT)); });
// Aréna – online kolo o slevové kupony (30 s): připojení, stav kola, uplatnění kuponu
const ARENA = require('./arena-game');
function arenaPresence() { try { const d = _presCache && _presCache.data; return d ? Math.round(Number(d.total != null ? d.total : d.hour || 0) * 8) : 0; } catch (e) { return 0; } }
app.post('/api/arena/join', (req, res) => { const b = req.body || {}; const sid = String(b.sid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64); const name = String(b.name || '').trim().slice(0, 40); if (!sid || !name) return res.status(400).json({ error: 'Chybí jméno' }); if (rateLimited('aj:' + req.ip, 120, 3600e3)) return res.status(429).json({ error: 'Příliš mnoho pokusů' }); res.set('Cache-Control', 'no-store'); res.json(ARENA.join({ sid, name, bank: b.bank, presence: arenaPresence() })); });
app.get('/api/arena/round', (req, res) => { const sid = String(req.query.sid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64); res.set('Cache-Control', 'no-store'); ARENA.ensureRound(arenaPresence()); res.json(ARENA.state(sid)); });
app.post('/api/arena/bid', (req, res) => { const b = req.body || {}; const sid = String(b.sid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64); if (rateLimited('ab:' + req.ip, 600, 3600e3)) return res.status(429).json({ error: 'Příliš mnoho příhozů' }); res.set('Cache-Control', 'no-store'); res.json(ARENA.bid({ sid, amount: Number(b.amount) })); });
app.post('/api/arena/claim', wrap(async (req, res) => {
  const b = req.body || {}; const sid = String(b.sid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64); const rid = parseInt(b.round, 10); if (!sid || !rid) return res.status(400).json({ error: 'Chybí kolo' });
  const c = ARENA.couponFor(sid, rid); if (!c || !c.pct || !c.code) return res.status(400).json({ error: 'Kupon pro toto kolo nenalezen' });
  const email = String(b.email || '').trim().toLowerCase().slice(0, 160); const phone = String(b.phone || '').trim().slice(0, 40); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Zadejte platný e-mail' }); const digits = phone.replace(/\D/g, ''); if (digits.length < 9) return res.status(400).json({ error: 'Zadejte platný telefon' });
  const name = String(b.name || '').trim().slice(0, 40) || 'Hráč';
  await q('INSERT INTO arena_coupons (sid, round, name, pct, code, email, phone) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (code) DO UPDATE SET email = EXCLUDED.email, phone = EXCLUDED.phone', [sid, rid, name, c.pct, c.code, email, phone || null]);
  try { notifyVelin('Aréna: kupon ' + c.pct + ' %', name + ' · ' + email + (phone ? ' · ' + phone : '') + ' · ' + c.code, '/arena', 'arena'); } catch (e) { /* best-effort */ }
  res.json({ ok: true, code: c.code, pct: c.pct });
}));
app.post('/api/arena/result', wrap(async (req, res) => {
  const b = req.body || {}; if (rateLimited('arena:' + req.ip, 30, 3600e3)) return res.status(429).json({ error: 'Příliš mnoho pokusů' });
  const name = String(b.name || '').trim().slice(0, 40); if (!name) return res.status(400).json({ error: 'Chybí jméno' });
  const sid = String(b.sid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || null;
  await q('INSERT INTO arena_runs (sid, name, score, bank, answers, ms) VALUES ($1,$2,$3,$4,$5,$6)', [sid, name, Math.max(0, Math.min(20, parseInt(b.score, 10) || 0)), Math.max(0, parseInt(b.bank, 10) || 0), JSON.stringify(Array.isArray(b.answers) ? b.answers.slice(0, 20) : []), Math.max(0, parseInt(b.ms, 10) || 0)]);
  res.json({ ok: true });
}));
// Ceník online produktů z app_settings (přepisuje výchozí ceny/limity za běhu)
async function loadPricing() { try { const r = await q('SELECT value FROM app_settings WHERE key=$1', [LADM.PRICING_KEY]); const p = JSON.parse((r.rows[0] || {}).value || 'null'); LADM.applyPricing(p || {}); return p; } catch (e) { console.warn('[bs2] ceník:', e.message); LADM.applyPricing({}); return null; } }
app.get('/location/vop', (req, res) => res.send(V.locVopPage()));
app.get('/location/gdpr', (req, res) => res.send(V.locGdprPage()));
const LT = require('./location-terms');
function stripeForm(obj, prefix, out) {
  out = out || [];
  Object.keys(obj).forEach((k) => { const key = prefix ? prefix + '[' + k + ']' : k; const v = obj[k]; if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === 'object' ? stripeForm(x, key + '[' + i + ']', out) : out.push(encodeURIComponent(key + '[' + i + ']') + '=' + encodeURIComponent(x))));
    else if (typeof v === 'object') stripeForm(v, key, out); else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(v)); });
  return out.join('&');
}
async function stripePost(path, body) {
  const r = await fetch('https://api.stripe.com/v1/' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' }, body: stripeForm(body), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Stripe ' + r.status + ': ' + ((j.error && j.error.message) || 'chyba'));
  return j;
}
const locBase = (req) => (process.env.BS2_BASE_URL || ((isHttps(req) ? 'https' : 'http') + '://' + req.get('host'))).replace(/\/+$/, '');
function locParse(b) {
  const t = (x, n) => String(x == null ? '' : x).trim().slice(0, n);
  const name = t(b.name, 255), email = t(b.email, 255).toLowerCase(), phone = t(b.phone, 40).replace(/[^\d+ ()\/-]/g, ''), company = t(b.company, 255);
  const pkg = LOC.PACKAGES[b.variant] ? b.variant : 'basic';
  if (name.length < 2 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { error: 'Vyplňte prosím jméno a e-mail.' };
  if (!b.terms) return { error: 'Před platbou je třeba souhlasit s obchodními podmínkami.' };
  if (!b.consent) return { error: 'Bez potvrzení informací o zpracování osobních údajů nemůžeme objednávku vyřídit.' };
  return { name, email, phone: phone || null, company: company || null, pkg, marketing: !!b.marketing };
}
app.get('/api/location/pay-config', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ stripe: !!process.env.STRIPE_SECRET_KEY, packages: Object.fromEntries(Object.entries(LOC.PACKAGES).map(([k, v]) => [k, v.amount / 100])) }); });
// ── Leady z veřejných stránek: záznam (kdo + odkud) + notifikace do Velína Tomášovi a Janovi ──
function leadSource(a) {
  a = a || {}; const host = (u) => { try { return new URL(u).host.replace(/^www\./, ''); } catch (e) { return ''; } };
  const parts = [];
  if (a.utm_source || a.utm_medium || a.utm_campaign) parts.push([a.utm_source, a.utm_medium].filter(Boolean).join(' / ') + (a.utm_campaign ? ' · kampaň „' + a.utm_campaign + '“' : '') + (a.utm_content ? ' · ' + a.utm_content : ''));
  else if (a.fbclid) parts.push('Facebook / Instagram (reklama)');
  else if (a.gclid) parts.push('Google Ads');
  else if (a.ref) parts.push('odkaz z ' + host(a.ref));
  else parts.push('přímý vstup');
  if (a.ad_id) parts.push('reklama ' + a.ad_id);
  return parts.join(' · ');
}
async function recordLead({ kind, refId, supporterId, name, email, phone, lead, detail, title }) {
  const lb = lead && typeof lead === 'object' ? lead : {};
  const attr = lb.attr && typeof lb.attr === 'object' ? lb.attr : {};
  const clean = {}; Object.keys(attr).slice(0, 20).forEach((k) => { if (/^[a-z_]{1,20}$/.test(k) && attr[k] != null) clean[k] = String(attr[k]).slice(0, 240); });
  const sids = (Array.isArray(lb.sids) ? lb.sids : []).map((s) => String(s).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)).filter(Boolean).slice(-40);
  const landing = clean.landing || null;
  let id = null;
  try { id = (await q('INSERT INTO leads (kind, ref_id, supporter_id, name, email, phone, source, landing, sids, detail) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb) RETURNING id', [kind, refId || null, supporterId || null, name || null, email || null, phone || null, JSON.stringify(clean), landing, sids, detail ? JSON.stringify(detail) : null])).rows[0].id; } catch (e) { console.warn('[bs2] lead:', e.message); }
  // kudy prošel: vstupní stránka + navštívené stránky (z page_events jeho sezení)
  let pathTxt = '';
  try { if (sids.length) { const ps = (await q("SELECT path, min(created_at) AS f FROM page_events WHERE sid = ANY($1) AND kind='view' GROUP BY path ORDER BY f LIMIT 6", [sids])).rows.map((r) => r.path.replace('/lp/zachytna-stranka-velka-myslenka-bestseries2-cz-start', '/lp (záchytná)')); if (ps.length) pathTxt = ' · cesta: ' + ps.join(' → '); } } catch (e) {}
  notifyVelin((title || '🎯 Nový lead') + ': ' + (name || email || 'zájemce'), 'Zdroj: ' + leadSource(clean) + (landing ? ' · vstup ' + landing.split('?')[0] : '') + pathTxt + (phone ? ' · ' + phone : ''), id ? '/admin/leads/' + id : '/admin/leads', 'order');
  return id;
}
// Platba kartou: založí objednávku (pending) a vrátí URL Stripe Checkout.
app.post('/api/location/checkout', wrap(async (req, res) => {
  if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ ok: false, error: 'Online platba není dostupná.' });
  if (rateLimited('loc:' + req.ip, 10, 10 * 60e3)) return res.status(429).json({ ok: false, error: 'Příliš mnoho požadavků. Zkuste to prosím za chvíli.' });
  const d = locParse(req.body || {}); if (d.error) return res.status(400).json({ ok: false, error: d.error });
  const isFinder = (req.body || {}).product === 'finder'; // objednávka z /findlocation má vlastní ceny
  const pkg = isFinder ? Object.assign({}, LOC.PACKAGES[d.pkg], { amount: LOC.FINDER_PRICES[d.pkg], name: 'Vyhledávač míst – ' + LOC.PACKAGES[d.pkg].label, desc: 'Přístup do aplikace Vyhledávač míst na 12 měsíců' }) : LOC.PACKAGES[d.pkg];
  const ins = await q('INSERT INTO location_orders (name,email,phone,company,package,amount_czk,status,consent,marketing,ip,terms_version) VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8,$9,$10) RETURNING id',
    [d.name, d.email, d.phone, d.company, d.pkg, pkg.amount / 100, 'pending', d.marketing, String(req.ip || '').slice(0, 64), LT.TERMS_VERSION]);
  const oid = ins.rows[0].id; saveAttribution(oid, req.body).catch(() => {}); const base = locBase(req);
  if (isFinder) await q("UPDATE location_orders SET product='finder' WHERE id=$1", [oid]);
  const retPath = isFinder || (req.body || {}).ret === '/findlocation' ? '/findlocation' : '/location'; // návrat ze Stripe na správnou záchytnou stránku
  const leadId = await recordLead({ kind: 'order', refId: oid, name: d.name, email: d.email, phone: d.phone, lead: (req.body || {}).lead || { attr: (req.body || {}).attr, sids: [(req.body || {}).sid] }, detail: { produkt: isFinder ? 'Vyhledávač míst' : 'Prověření lokality', balicek: d.pkg, castka_czk: pkg.amount / 100, stav: 'čeká na platbu' }, title: '🌐 Online objednávka #' + oid + ' (' + (isFinder ? 'Vyhledávač' : 'Prověření') + ' ' + d.pkg + ', ' + (pkg.amount / 100) + ' Kč)' });
  const session = await stripePost('checkout/sessions', {
    mode: 'payment', customer_email: d.email, locale: 'cs',
    success_url: base + retPath + '?paid=1&s={CHECKOUT_SESSION_ID}#objednat', cancel_url: base + retPath + '?canceled=1#objednat',
    line_items: [{ quantity: 1, price_data: { currency: 'czk', unit_amount: pkg.amount, product_data: { name: pkg.name, description: pkg.desc } } }],
    metadata: { order_id: String(oid), package: d.pkg, source: 'bs2-location' },
    payment_intent_data: { description: pkg.name + ' – ' + d.name, metadata: { order_id: String(oid), package: d.pkg } },
    invoice_creation: { enabled: 'true' },
  });
  await q('UPDATE location_orders SET stripe_session=$1 WHERE id=$2', [session.id, oid]);
  console.log('[bs2] /location checkout #' + oid + ' ' + d.pkg + ' → ' + session.id);
  res.json({ ok: true, url: session.url, lead_id: leadId });
}));
// Ověření platby pro Meta Purchase: vrací jen částku/CZK/ID objednávky (žádné osobní údaje). Platba musí být potvrzená (DB po webhooku, nebo přímo u Stripe).
app.get('/api/location/paid-info', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const sid = String(req.query.s || '');
  if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(sid)) return res.status(400).json({ paid: false });
  if (rateLimited('pi:' + req.ip, 60, 600e3)) return res.status(429).json({ paid: false });
  const row = (await q('SELECT id, package, product, amount_czk, status FROM location_orders WHERE stripe_session=$1', [sid])).rows[0];
  if (!row) return res.json({ paid: false });
  const name = (row.product === 'finder' ? 'Vyhledávač míst – ' : 'Prověření lokality – ') + String(row.package || '');
  if (['paid', 'granted'].includes(row.status) && Number(row.amount_czk) > 0) return res.json({ paid: true, value: Number(row.amount_czk), currency: 'CZK', order_id: row.id, package: row.package, name });
  if (process.env.STRIPE_SECRET_KEY && !['refunded', 'canceled'].includes(row.status)) { // webhook ještě nedoběhl → ověř přímo u Stripe
    try {
      const r = await fetch('https://api.stripe.com/v1/checkout/sessions/' + encodeURIComponent(sid), { headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY }, signal: AbortSignal.timeout(10000) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.payment_status === 'paid' && String(j.currency || '').toLowerCase() === 'czk' && j.amount_total > 0) return res.json({ paid: true, value: Math.round(j.amount_total) / 100, currency: 'CZK', order_id: row.id, package: row.package, name });
    } catch (e) { /* nepotvrzeno */ }
  }
  res.json({ paid: false });
}));
// Náhradní režim bez Stripe: žádost o objednávku (admin pošle platební údaje ručně).
app.post('/api/location/interest', wrap(async (req, res) => {
  if (rateLimited('loc:' + req.ip, 10, 10 * 60e3)) return res.status(429).json({ ok: false, error: 'Příliš mnoho požadavků. Zkuste to prosím za chvíli.' });
  const d = locParse(req.body || {}); if (d.error) return res.status(400).json({ ok: false, error: d.error });
  const pkg = (req.body || {}).product === 'finder' ? Object.assign({}, LOC.PACKAGES[d.pkg], { amount: LOC.FINDER_PRICES[d.pkg] }) : LOC.PACKAGES[d.pkg];
  const insReq = await q('INSERT INTO location_orders (name,email,phone,company,package,amount_czk,status,consent,marketing,ip,terms_version) VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8,$9,$10) RETURNING id',
    [d.name, d.email, d.phone, d.company, d.pkg, pkg.amount / 100, 'request', d.marketing, String(req.ip || '').slice(0, 64), LT.TERMS_VERSION]);
  saveAttribution(insReq.rows[0].id, req.body).catch(() => {});
  if ((req.body || {}).product === 'finder') await q("UPDATE location_orders SET product='finder' WHERE id=$1", [insReq.rows[0].id]);
  const isF = (req.body || {}).product === 'finder';
  const leadId = await recordLead({ kind: 'interest', refId: insReq.rows[0].id, name: d.name, email: d.email, phone: d.phone, lead: (req.body || {}).lead || { attr: (req.body || {}).attr, sids: [(req.body || {}).sid] }, detail: { produkt: isF ? 'Vyhledávač míst' : 'Prověření lokality', balicek: d.pkg, stav: 'žádost bez online platby – poslat platební údaje' }, title: '🌐 Žádost o balíček ' + (pkg.label || d.pkg) });
  res.json({ ok: true, lead_id: leadId });
}));
async function locNotify(subject, body) {
  notifyVelin('🌐 ' + subject, String(body || '').slice(0, 200), '/admin/online', 'order');
  // Admin e-maily jsou volitelné (jen když je nastavené BS2_LOCATION_NOTIFY_EMAIL); výchozí = jen notifikace do Velína výše
  const to = String(process.env.BS2_LOCATION_NOTIFY_EMAIL || '').split(',').map((x) => x.trim()).filter(Boolean);
  for (const t of to) { try { await sendBs2Mail({ to: t, subject: '[BS2] ' + subject, body, link: (process.env.BS2_BASE_URL || 'https://www.bestseries2.cz').replace(/\/+$/, '') + '/admin/location', linkLabel: 'Otevřít administraci' }); } catch (e) { console.warn('[bs2] location notify:', e.message); } }
}
// Stripe webhook: ověří podpis (raw body) a označí objednávku jako zaplacenou.
app.post('/api/location/stripe-webhook', wrap(async (req, res) => {
  const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (secret) {
    const sig = String(req.get('stripe-signature') || ''); const parts = Object.fromEntries(sig.split(',').map((kv) => kv.split('=')).filter((a) => a.length === 2));
    if (!parts.t || !parts.v1) return res.status(400).send('Chybí podpis');
    const expected = crypto.createHmac('sha256', secret).update(parts.t + '.' + raw).digest('hex');
    const ok = expected.length === parts.v1.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
    if (!ok || Math.abs(Date.now() / 1000 - Number(parts.t)) > 600) return res.status(400).send('Neplatný podpis');
  } else console.warn('[bs2] STRIPE_WEBHOOK_SECRET chybí — webhook bez ověření podpisu');
  let ev; try { ev = JSON.parse(raw); } catch (e) { return res.status(400).send('Bad JSON'); }
  if (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') {
    const sess = (ev.data && ev.data.object) || {};
    if (!sess.payment_status || sess.payment_status === 'paid') {
      const oid = Number(sess.metadata && sess.metadata.order_id);
      const r = await q("UPDATE location_orders SET status=CASE WHEN status IN ('pending','request') THEN 'paid' ELSE status END, paid_at=COALESCE(paid_at, now()), stripe_session=COALESCE(stripe_session,$2), stripe_payment_intent=COALESCE($3, stripe_payment_intent), amount_czk=COALESCE($4, amount_czk) WHERE id=$1 OR stripe_session=$2 RETURNING *",
        [oid || 0, sess.id || null, typeof sess.payment_intent === 'string' ? sess.payment_intent : null, sess.amount_total != null ? Math.round(sess.amount_total / 100) : null]);
      const o = r.rows[0];
      if (o) {
        console.log('[bs2] /location ZAPLACENO #' + o.id + ' ' + o.package + ' ' + o.amount_czk + ' Kč');
        const pkg = LOC.PACKAGES[o.package] || LOC.EVAL_PACKS[o.package] || LOC.UPGRADE_PACKS[o.package] || {};
        holyosInvoice('online', { ref: o.id, currency: 'CZK', gross: true, paid_at: o.paid_at, customer: { name: o.company || o.name, email: o.email, phone: o.phone || null }, items: [{ description: (pkg.label || o.package) + ' — Best Series 2.0 online', quantity: 1, unit_price: Number(o.amount_czk) }] });
        try { await locGrantAccess(o, req); } catch (e) { console.error('[bs2] location grant:', e.message); }
        locNotify('Zaplaceno: ' + (pkg.label || o.package) + ' – ' + o.name, o.name + ' (' + o.email + (o.phone ? ', ' + o.phone : '') + ') zaplatil ' + o.amount_czk + ' Kč za balíček ' + (pkg.label || o.package) + '. Předejte přístup do aplikace a označte v administraci.').catch(() => {});
      }
    }
  }
  res.json({ received: true });
}));
// Zpřístupnění aplikace: účet typu 'location' (12 měsíců), aktivační e-mail, objednávka → granted.
async function locGrantAccess(o, req) {
  const base0 = (process.env.BS2_BASE_URL || 'https://www.bestseries2.cz').replace(/\/+$/, '');
  // Přechod na vyšší balíček: změnit balíček účtu (platnost zůstává, dokoupená vyhodnocení zůstávají)
  const upg = LOC.UPGRADE_PACKS[o.package];
  if (upg) {
    const u = o.supporter_id ? (await q('SELECT * FROM supporters WHERE id=$1', [o.supporter_id])).rows[0] : (await q('SELECT * FROM supporters WHERE email=$1', [o.email])).rows[0];
    if (!u) throw new Error('Účet pro přechod nenalezen (' + o.email + ')');
    if ((LOC.PKG_RANK[upg.to] || 0) > (LOC.PKG_RANK[u.location_package] || 0)) await q('UPDATE supporters SET location_package=$2, updated_at=now() WHERE id=$1', [u.id, upg.to]);
    await q("UPDATE location_orders SET supporter_id=$2, status='granted', access_granted_at=COALESCE(access_granted_at, now()) WHERE id=$1", [o.id, u.id]);
    const pl = LOC.PACKAGES[upg.to];
    await sendBs2Mail({ to: u.email, subject: 'Balíček ' + pl.label + ' je aktivní', body: 'Dobrý den, děkujeme za doplatek ' + Number(o.amount_czk).toLocaleString('cs-CZ') + ' Kč. Váš účet v aplikaci Prověření lokality má nyní balíček ' + pl.label + ' (' + pl.desc + '). Platnost přístupu se nemění. Doklad o platbě přijde samostatně ze Stripe.\n\nBest Series s.r.o.', link: base0 + '/lokalita', linkLabel: 'Otevřít aplikaci' }).catch((e) => console.warn('[bs2] upgrade mail:', e.message));
    if (upg.to === 'premium') locNotify('Přechod na Premium – ' + (u.first_name || '') + ' ' + (u.last_name || '') + ' (' + u.email + ')', 'Zákazník doplatil přechod na Premium. Domluvte místní šetření technikem a zapište termín v administraci.').catch(() => {});
    console.log('[bs2] /lokalita přechod na ' + upg.to + ': účet #' + u.id);
    return;
  }
  // Dokoupení vyhodnocení: jen připsat k účtu (balíček ani platnost se nemění)
  const ep = LOC.EVAL_PACKS[o.package];
  if (ep) {
    const u = o.supporter_id ? (await q('SELECT * FROM supporters WHERE id=$1', [o.supporter_id])).rows[0] : (await q('SELECT * FROM supporters WHERE email=$1', [o.email])).rows[0];
    if (!u) throw new Error('Účet pro dokoupení nenalezen (' + o.email + ')');
    const isSearch = !!ep.searches, n = ep.searches || ep.evals;
    await q(isSearch ? 'UPDATE supporters SET location_extra_searches=COALESCE(location_extra_searches,0)+$2, updated_at=now() WHERE id=$1' : 'UPDATE supporters SET location_extra_evals=COALESCE(location_extra_evals,0)+$2, updated_at=now() WHERE id=$1', [u.id, n]);
    await q("UPDATE location_orders SET supporter_id=$2, status='granted', access_granted_at=COALESCE(access_granted_at, now()) WHERE id=$1", [o.id, u.id]);
    await sendBs2Mail({ to: u.email, subject: 'Připsáno: ' + n + (isSearch ? ' vyhledání ve Vyhledávači míst' : ' vyhodnocení lokalit'), body: 'Dobrý den, děkujeme za platbu ' + Number(o.amount_czk).toLocaleString('cs-CZ') + ' Kč. K vašemu účtu v aplikaci Prověření lokality jsme připsali ' + n + (isSearch ? ' vyhledání navíc.' : ' vyhodnocení navíc.') + ' Doklad o platbě přijde samostatně ze Stripe.\n\nBest Series s.r.o.', link: base0 + (isSearch ? '/lokalita/analyza' : '/lokalita'), linkLabel: isSearch ? 'Otevřít Vyhledávač míst' : 'Otevřít Moje lokality' }).catch((e) => console.warn('[bs2] topup mail:', e.message));
    console.log('[bs2] /lokalita dokoupení připsáno: účet #' + u.id + ' +' + n + (isSearch ? ' vyhledání' : ' vyhodnocení'));
    return;
  }
  const pkg = LOC.PACKAGES[o.package] || LOC.PACKAGES.basic;
  const parts = String(o.name || '').trim().split(/\s+/); const first = parts.shift() || null, last = parts.join(' ') || null;
  let u = (await q('SELECT * FROM supporters WHERE email=$1', [o.email])).rows[0];
  const prev = u ? Object.assign({}, u) : null; // stav účtu před tímto nákupem (pro location_finder_only)
  if (!u) {
    u = (await q("INSERT INTO supporters (email, first_name, last_name, phone, status, user_type, source, location_package, location_expires_at) VALUES ($1,$2,$3,$4,'invited','location','location',$5, now() + interval '12 months') RETURNING *", [o.email, first, last, o.phone || null, o.package])).rows[0];
  } else {
    // existující účet (např. starý uživatel): typ ponechat, jen přidat balíček a platnost; typ 'new' povýšit na location
    u = (await q("UPDATE supporters SET location_package=$2, location_expires_at=GREATEST(COALESCE(location_expires_at, now()), now()) + interval '12 months', user_type=CASE WHEN user_type IN ('new') THEN 'location' ELSE user_type END, phone=COALESCE(phone,$3), updated_at=now() WHERE id=$1 RETURNING *", [u.id, o.package, o.phone || null])).rows[0];
  }
  // Vyhledávač míst (/findlocation) = bez vyhodnocení adres v ceně; nákup Prověření lokality (/location) je vždy zahrnuje.
  // Účet, který už měl plný balíček (finder_only=false s balíčkem), o vyhodnocení nepřijde.
  const prevFull = !!(prev && prev.location_package && !prev.location_finder_only && (!prev.location_expires_at || new Date(prev.location_expires_at) > new Date()));
  const finderOnly = o.product === 'finder' && !prevFull;
  if (!!u.location_finder_only !== finderOnly) u = (await q('UPDATE supporters SET location_finder_only=$2, updated_at=now() WHERE id=$1 RETURNING *', [u.id, finderOnly])).rows[0];
  await q("UPDATE location_orders SET supporter_id=$2, status='granted', access_granted_at=COALESCE(access_granted_at, now()) WHERE id=$1", [o.id, u.id]);
  q("UPDATE leads SET supporter_id=$2, detail = coalesce(detail,'{}'::jsonb) || '{\"stav\":\"zaplaceno – přístup předán\"}'::jsonb WHERE kind IN ('order','interest') AND ref_id=$1", [o.id, u.id]).catch(() => {}); // lead → účet (chování po přihlášení)
  const base = (process.env.BS2_BASE_URL || 'https://www.bestseries2.cz').replace(/\/+$/, '');
  const activated = !!u.password_hash;
  const fnd = o.product === 'finder'; const appName = fnd ? 'Vyhledávač míst' : 'Prověření lokality'; const appPath = fnd ? '/lokalita/analyza' : '/lokalita';
  const body = 'Dobrý den, děkujeme za platbu ' + Number(o.amount_czk).toLocaleString('cs-CZ') + ' Kč za ' + (fnd ? 'balíček Vyhledávače míst ' : 'balíček ') + pkg.label + '.\n\n'
    + (activated ? 'Aplikace ' + appName + ' je zpřístupněna ve vašem účtu Best Series 2.0 – po přihlášení ji najdete v nabídce' + (fnd ? ' Vyhledávač míst.' : ' Moje lokality.') : 'Váš přístup je připraven. Aktivujte si účet: na stránce Aktivace zadejte tento e-mail (' + o.email + '), zvolte si nick a heslo. Pak se přihlásíte a aplikace ' + appName + ' bude hned k dispozici.')
    + '\n\nPřístup platí 12 měsíců. Doklad o platbě přijde samostatně ze Stripe.\n\nBest Series s.r.o.';
  await sendBs2Mail({ to: o.email, subject: 'Přístup do aplikace ' + appName + ' (' + pkg.label + ')', body, link: activated ? base + appPath : base + '/activate', linkLabel: activated ? 'Otevřít aplikaci' : 'Aktivovat účet' });
  console.log('[bs2] /location přístup předán: účet #' + u.id + ' ' + o.email);
}
async function requireLocation(req, res, next) {
  return requireUser(req, res, async () => {
    const u = req.user;
    if (!u.location_package) {
      // Zpřístupněno v adminu, ale bez balíčku → nabídka ke koupi (jen stránky aplikace, ne API)
      const finder = /^\/lokalita\/analyza/.test(req.path);
      if (req.method === 'GET' && /^\/lokalita/.test(req.path) && (finder ? u.loc_app_finder : u.loc_app_location)) return res.send(LAPP.buyPage(u, finder ? 'finder' : 'location'));
      if (req.method === 'GET' && /^\/lokalita/.test(req.path) && (u.loc_app_finder || u.loc_app_location)) return res.send(LAPP.buyPage(u, u.loc_app_finder ? 'finder' : 'location'));
    }
    if (!u.location_package) return res.status(403).send(V.errorPage('Bez přístupu', 'Aplikace Prověření lokality není součástí vašeho účtu.', '/'));
    if (u.location_expires_at && new Date(u.location_expires_at) < new Date()) return res.send(LAPP.expiredPage(u));
    next();
  });
}
// Limit vyhodnocení = balíček + dokoupená vyhodnocení (supporters.location_extra_evals)
// Balíček koupený jen přes /findlocation (Vyhledávač míst) neobsahuje vyhodnocení adres – jen dokoupená.
const locLimit = (u) => (u.location_finder_only ? 0 : (LAPP.LIMITS[u.location_package] || 3)) + Number(u.location_extra_evals || 0);
const locSearchLimit = (u) => (LAPP.SEARCH_LIMITS[u.location_package] || 3) + Number(u.location_extra_searches || 0);
const locAreaNorm = (t) => { const m = String(t || '').trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/); if (m) return (+m[1]).toFixed(4) + ',' + (+m[2]).toFixed(4); return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim(); };
const locIsCoords = (t) => /^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/.test(String(t || '').trim());
// Špendlík v mapě → čitelný název místa (Nominatim reverse), např. „Praha 4 – Nusle, Křesomyslova"
async function locReverseLabel(area) {
  const m = String(area).trim().split(','); const lat = +m[0], lon = +m[1];
  try {
    const r = await fetch('https://nominatim.openstreetmap.org/reverse?format=json&zoom=16&addressdetails=1&lat=' + lat + '&lon=' + lon, { headers: { 'User-Agent': 'BestSeries2/1.0 (+https://www.bestseries2.cz)', Accept: 'application/json', 'Accept-Language': 'cs' }, signal: AbortSignal.timeout(9000) });
    const j = await r.json().catch(() => ({})); const a = j.address || {};
    const town = a.city || a.town || a.village || a.municipality || a.county || ''; const part = a.suburb || a.neighbourhood || a.city_district || a.quarter || ''; const street = a.road || '';
    const label = [town, part && part !== town ? part : '', street].filter(Boolean).join(' – ');
    return (label || (j.display_name || '').split(',').slice(0, 2).join(',').trim() || null);
  } catch (e) { return null; }
}
async function locSearchUsed(uid) { return Number(((await q('SELECT count(*)::int AS c FROM location_searches WHERE supporter_id=$1', [uid])).rows[0] || {}).c || 0); }
const locPacks = (kind) => process.env.STRIPE_SECRET_KEY ? Object.fromEntries(Object.entries(LOC.EVAL_PACKS).filter(([, p]) => p[kind])) : {};
async function locInfo(u, msg) {
  const o = (await q("SELECT survey_date, survey_tech, survey_report FROM location_orders WHERE supporter_id=$1 AND package='premium' ORDER BY id DESC LIMIT 1", [u.id])).rows[0] || {};
  return { package: u.location_package, expires_at: u.location_expires_at, limit: locLimit(u), packs: locPacks('evals'), msg: msg || '', survey_date: o.survey_date, survey_tech: o.survey_tech, survey_report: o.survey_report };
}
// Dokoupení vyhodnocení: objednávka vázaná na účet → Stripe Checkout → webhook připíše vyhodnocení (locGrantAccess)
app.post('/lokalita/dokoupit', wrap(requireLocation), wrap(async (req, res) => {
  const key = String((req.body || {}).pack || ''); let pk = LOC.EVAL_PACKS[key];
  if (!(req.body || {}).terms) return res.redirect((LOC.UPGRADE_PACKS[key] ? '/lokalita/balicek' : LOC.EVAL_PACKS[key] && LOC.EVAL_PACKS[key].searches ? '/lokalita/analyza' : '/lokalita') + '?msg=' + encodeURIComponent('Před platbou je třeba zaškrtnout souhlas s obchodními podmínkami.'));
  const up = LOC.UPGRADE_PACKS[key];
  if (up) {
    // přechod na vyšší balíček: doplatek = cena cílového − cena stávajícího balíčku
    const cur = req.user.location_package || 'basic';
    if ((LOC.PKG_RANK[up.to] || 0) <= (LOC.PKG_RANK[cur] || 0)) return res.redirect('/lokalita/balicek?msg=' + encodeURIComponent('Tento balíček už máte nebo máte vyšší.'));
    const diff = LADM.testMode() ? LADM.TEST_AMOUNT : LOC.PACKAGES[up.to].amount - (LOC.PACKAGES[cur] ? LOC.PACKAGES[cur].amount : 0);
    if (diff <= 0) return res.redirect('/lokalita/balicek');
    pk = { name: up.name, desc: up.desc + ' (' + (LOC.PACKAGES[cur] || {}).label + ' → ' + LOC.PACKAGES[up.to].label + ')', amount: diff, upgrade: true };
  }
  if (!pk) return res.redirect('/lokalita?msg=' + encodeURIComponent('Neznámý balíček.'));
  if (!process.env.STRIPE_SECRET_KEY) return res.redirect('/lokalita?msg=' + encodeURIComponent('Online platba momentálně není dostupná – napište nám přes Podporu.'));
  if (rateLimited('loctop:' + req.user.id, 10, 10 * 60e3)) return res.redirect('/lokalita?msg=' + encodeURIComponent('Příliš mnoho požadavků, zkuste to za chvíli.'));
  const u = req.user, name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.nick || u.email;
  const oid = (await q('INSERT INTO location_orders (name,email,phone,package,amount_czk,status,consent,marketing,ip,supporter_id,terms_version) VALUES ($1,$2,$3,$4,$5,$6,true,false,$7,$8,$9) RETURNING id',
    [name, u.email, u.phone || null, key, pk.amount / 100, 'pending', String(req.ip || '').slice(0, 64), u.id, LT.TERMS_VERSION])).rows[0].id;
  notifyVelin('🌐 Nová online objednávka #' + oid, name + ' · balíček ' + key + ' · ' + (pk.amount / 100) + ' Kč (čeká na platbu)', '/admin/online', 'order');
  const base = locBase(req);
  const session = await stripePost('checkout/sessions', {
    mode: 'payment', customer_email: u.email, locale: 'cs',
    success_url: base + (pk.upgrade ? '/lokalita/balicek' : pk.searches ? '/lokalita/analyza' : '/lokalita') + '?topup=1', cancel_url: base + (pk.upgrade ? '/lokalita/balicek' : pk.searches ? '/lokalita/analyza' : '/lokalita') + '?topup=0',
    line_items: [{ quantity: 1, price_data: { currency: 'czk', unit_amount: pk.amount, product_data: { name: pk.name, description: pk.desc } } }],
    metadata: { order_id: String(oid), package: key, source: 'bs2-location-topup', supporter_id: String(u.id) },
    payment_intent_data: { description: pk.name + ' – ' + name, metadata: { order_id: String(oid), package: key } },
    invoice_creation: { enabled: 'true' },
  });
  await q('UPDATE location_orders SET stripe_session=$1 WHERE id=$2', [session.id, oid]);
  console.log('[bs2] /lokalita dokoupení #' + oid + ' ' + key + ' účet #' + u.id + ' → ' + session.id);
  res.redirect(303, session.url);
}));
app.get('/lokalita', wrap(requireLocation), wrap(async (req, res) => {
  const sites = (await q('SELECT id, name, address, city, calc, result, evaluated_at, study_status, study_error, (study IS NOT NULL) AS has_study FROM location_sites WHERE supporter_id=$1 ORDER BY created_at', [req.user.id])).rows;
  const msg = req.query.topup === '1' ? 'Platba přijata – dokoupená vyhodnocení se připisují k účtu (obvykle do minuty, případně obnovte stránku).' : req.query.topup === '0' ? 'Platba byla zrušena, nic nebylo účtováno.' : req.query.msg;
  const info = await locInfo(req.user, msg); info.used = await locUsed(req.user.id); info.evaluating = Number(req.query.evaluating) || 0;
  res.send(LAPP.listPage(req.user, sites, info));
}));
// Můj balíček: přehled + přechod na vyšší balíček doplatkem rozdílu přes Stripe
app.get('/lokalita/balicek', wrap(requireLocation), wrap(async (req, res) => {
  const u = req.user; const cur = u.location_package || 'basic';
  const msg = req.query.topup === '1' ? 'Platba přijata – balíček se aktivuje během chvíle (případně obnovte stránku).' : req.query.topup === '0' ? 'Platba byla zrušena, nic nebylo účtováno.' : (req.query.msg || '');
  const used = await locUsed(u.id), sUsed = await locSearchUsed(u.id);
  const upgrades = Object.entries(LOC.UPGRADE_PACKS).filter(([, x]) => (LOC.PKG_RANK[x.to] || 0) > (LOC.PKG_RANK[cur] || 0)).map(([k, x]) => ({ key: k, to: x.to, label: LOC.PACKAGES[x.to].label, desc: LOC.PACKAGES[x.to].desc, full: LOC.PACKAGES[x.to].amount / 100, diff: (LOC.PACKAGES[x.to].amount - (LOC.PACKAGES[cur] ? LOC.PACKAGES[cur].amount : 0)) / 100 }));
  res.send(LAPP.packagePage(u, { current: cur, label: (LOC.PACKAGES[cur] || {}).label || cur, desc: (LOC.PACKAGES[cur] || {}).desc || '', expires_at: u.location_expires_at, used, limit: locLimit(u), sUsed, sLimit: locSearchLimit(u), extraEvals: Number(u.location_extra_evals || 0), extraSearches: Number(u.location_extra_searches || 0), upgrades, stripe: !!process.env.STRIPE_SECRET_KEY, msg }));
}));
app.get('/lokalita/checklist', wrap(requireLocation), (req, res) => res.send(LAPP.checklistPage(req.user)));
app.get('/lokalita/analyza', wrap(requireLocation), wrap(async (req, res) => {
  const u = req.user;
  const credits = { used: await locSearchUsed(u.id), limit: locSearchLimit(u), base: LAPP.SEARCH_LIMITS[u.location_package] || 3, packs: locPacks('searches') };
  credits.saved = (await q('SELECT area, label, created_at, (candidates IS NOT NULL) AS has_cands, (SELECT count(*) FROM jsonb_object_keys(contacts)) AS n_contacts FROM location_searches WHERE supporter_id=$1 ORDER BY updated_at DESC', [u.id])).rows;
  // Otevření uloženého vyhledávání: výsledek jde rovnou do stránky, nic se znovu neanalyzuje
  const qq = String(req.query.q || '').trim().slice(0, 80);
  if (qq.length >= 2) { const cur = (await q('SELECT result, candidates, contacts, label FROM location_searches WHERE supporter_id=$1 AND area_norm=$2', [u.id, locAreaNorm(qq)])).rows[0]; if (cur && cur.result) credits.current = { result: Object.assign({}, cur.result, { label: cur.label || null }), candidates: cur.candidates, contacts: cur.contacts || {} }; }
  const msg = req.query.topup === '1' ? 'Platba přijata – dokoupená vyhledání se připisují k účtu (obvykle do minuty, případně obnovte stránku).' : req.query.topup === '0' ? 'Platba byla zrušena, nic nebylo účtováno.' : String(req.query.msg || '').slice(0, 200);
  res.send(LAPP.analyzerPage(u, String(req.query.q || '').slice(0, 80), credits, msg));
}));
// Proxy na veřejné API HolyOS (spádová oblast, provozované prádlomaty) — jen pro přihlášené zákazníky aplikace
async function holyosPublic(path) { try { const r = await fetch(HOLYOS_URL + path, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(60000) }); const j = await r.json().catch(() => ({})); return { ok: r.ok, status: r.status, j }; } catch (e) { return { ok: false, status: 502, j: { error: 'Analýza momentálně není dostupná, zkuste to prosím později.' } }; } }
app.get('/api/location/area', wrap(requireLocation), wrap(async (req, res) => {
  const area = String(req.query.area || '').trim().slice(0, 80); if (area.length < 2) return res.status(400).json({ error: 'Zadejte město.' });
  if (rateLimited('area:' + req.user.id, 40, 3600e3)) return res.status(429).json({ error: 'Příliš mnoho analýz, zkuste to za chvíli.' });
  // Kredity: nové město = 1 vyhledání; již hledané město je zdarma
  const norm = locAreaNorm(area), limit = locSearchLimit(req.user);
  const row = (await q('SELECT id, result, label FROM location_searches WHERE supporter_id=$1 AND area_norm=$2', [req.user.id, norm])).rows[0];
  let used = await locSearchUsed(req.user.id);
  // Uložené vyhledávání → vrátit rovnou (zákazník se k výsledku vrací bez dalšího kreditu i bez čekání)
  if (row && row.result && req.query.refresh !== '1') return res.json(Object.assign({}, row.result, { credits: { used, limit }, saved: true, label: row.label || null }));
  if (!row && used >= limit) return res.status(402).json({ error: 'Vyhledání v balíčku jsou vyčerpána (' + used + ' / ' + limit + ').', buy: true, credits: { used, limit } });
  const r = await holyosPublic('/api/pradlomat-spots/public/area-analysis?area=' + encodeURIComponent(area) + '&radius_km=15');
  let label = null;
  if (r.ok && r.j && typeof r.j === 'object') {
    if (locIsCoords(area)) label = (await locReverseLabel(area)) || ('Špendlík ' + area);
    await q('INSERT INTO location_searches (supporter_id, area_norm, area, result, label) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (supporter_id, area_norm) DO UPDATE SET result=EXCLUDED.result, label=COALESCE(EXCLUDED.label, location_searches.label), updated_at=now()', [req.user.id, norm, area, JSON.stringify(r.j), label]);
    used = await locSearchUsed(req.user.id);
  }
  res.status(r.ok ? 200 : (r.status || 502)).json(r.ok && r.j && typeof r.j === 'object' ? Object.assign({}, r.j, { credits: { used, limit }, label }) : r.j);
}));
// Geokódování adresy (Nominatim, server-side, limit 1 req/s per Nominatim pravidla → rate-limit per uživatel)
app.get('/api/location/geocode', wrap(requireLocation), wrap(async (req, res) => {
  const addr = String(req.query.address || req.query.q || '').trim().slice(0, 200), city = String(req.query.city || '').trim().slice(0, 100);
  if (addr.length < 2 && city.length < 2) return res.status(400).json({ error: 'Zadejte adresu.' });
  if (rateLimited('geo:' + req.user.id, 60, 3600e3)) return res.status(429).json({ error: 'Příliš mnoho dotazů, zkuste to za chvíli.' });
  const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  // 1) RÚIAN (ČÚZK) – přesná adresní místa v ČR včetně č.p. bez ulice. Kandidáty seřadíme: adresní místo + shoda obce nahoru.
  try {
    const q1 = [addr, city].filter(Boolean).join(', ');
    const r = await fetch('https://ags.cuzk.cz/arcgis/rest/services/RUIAN/Vyhledavaci_sluzba_nad_daty_RUIAN/MapServer/exts/GeocodeSOE/findAddressCandidates?outSR=4326&maxLocations=10&f=json&SingleLine=' + encodeURIComponent(q1), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(9000) });
    const j = await r.json().catch(() => ({}));
    let cands = Array.isArray(j.candidates) ? j.candidates : [];
    if (cands.length) {
      const cn = norm(city);
      const score = (c) => ((c.attributes && c.attributes.Type) === 'AdresniMisto' ? 2 : 0) + (cn && norm(c.address).includes(cn) ? 4 : 0) + (cn && norm(c.address).endsWith(cn) ? 1 : 0);
      cands = cands.map((c) => ({ lat: c.location.y, lon: c.location.x, display_name: c.address, type: (c.attributes && c.attributes.Type) || '', s: score(c) })).sort((a, b) => b.s - a.s).slice(0, 8);
      const best = cands[0];
      return res.json({ lat: best.lat, lon: best.lon, display_name: best.display_name, level: 'exact', source: 'RÚIAN', candidates: cands.map(({ lat, lon, display_name }) => ({ lat, lon, display_name })) });
    }
  } catch (e) { /* RÚIAN nedostupný → Nominatim */ }
  // 2) Nominatim – záloha (SK, cizí adresy) + obec
  const H = { 'User-Agent': 'BestSeries2/1.0 (+https://www.bestseries2.cz)', Accept: 'application/json', 'Accept-Language': 'cs' };
  async function nom(params) { try { const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=cz,sk&' + params, { headers: H, signal: AbortSignal.timeout(9000) }); const j = await r.json().catch(() => []); return Array.isArray(j) && j.length ? j[0] : null; } catch (e) { return null; } }
  const tries = [];
  if (addr) tries.push(['exact', 'q=' + encodeURIComponent([addr, city].filter(Boolean).join(', '))]);
  if (city) tries.push(['town', 'city=' + encodeURIComponent(city)]);
  for (const [level, params] of tries) { const x = await nom(params); if (x) return res.json({ lat: parseFloat(x.lat), lon: parseFloat(x.lon), display_name: x.display_name, level, source: 'OSM' }); await new Promise((r) => setTimeout(r, 1100)); }
  res.json({ error: 'Adresa nenalezena – přibližte mapu a klikněte na místo ručně.' });
}));
// Místa, kde by prádlomat mohl stát (HolyOS finder). Nestojí další kredit – jen pro město, které už bylo analyzováno.
app.get('/api/location/candidates', wrap(requireLocation), wrap(async (req, res) => {
  const area = String(req.query.area || '').trim().slice(0, 80); if (area.length < 2) return res.status(400).json({ error: 'Zadejte město.' });
  const row = (await q('SELECT id, candidates, contacts FROM location_searches WHERE supporter_id=$1 AND area_norm=$2', [req.user.id, locAreaNorm(area)])).rows[0];
  if (!row) return res.status(402).json({ error: 'Nejdřív spusťte analýzu města.' });
  if (row.candidates && req.query.refresh !== '1') return res.json(Object.assign({}, row.candidates, { contacts: row.contacts || {}, saved: true }));
  if (rateLimited('cand:' + req.user.id, 40, 3600e3)) return res.status(429).json({ error: 'Příliš mnoho dotazů, zkuste to za chvíli.' });
  const r = await holyosPublic('/api/pradlomat-spots/public/candidates?area=' + encodeURIComponent(area));
  if (r.ok && r.j && Array.isArray(r.j.candidates)) await q('UPDATE location_searches SET candidates=$2, updated_at=now() WHERE id=$1', [row.id, JSON.stringify(r.j)]);
  res.status(r.ok ? 200 : (r.status || 502)).json(r.ok && r.j && typeof r.j === 'object' ? Object.assign({}, r.j, { contacts: row.contacts || {} }) : r.j);
}));
// AI dohledání kontaktu na provozovatele místa (HolyOS → Claude web search). Limit 30/h na účet.
app.get('/api/location/contact', wrap(requireLocation), wrap(async (req, res) => {
  const name = String(req.query.name || '').trim().slice(0, 120); if (name.length < 2) return res.status(400).json({ error: 'Chybí název místa.' });
  if (rateLimited('contact:' + req.user.id, 30, 3600e3)) return res.status(429).json({ error: 'Příliš mnoho dotazů, zkuste to za chvíli.' });
  const qs = ['name', 'city', 'lat', 'lon', 'kind', 'address'].filter((k) => req.query[k]).map((k) => k + '=' + encodeURIComponent(String(req.query[k]).slice(0, 200))).join('&');
  const r = await holyosPublic('/api/pradlomat-spots/public/contact?' + qs);
  if (r.ok && r.j && typeof r.j === 'object' && req.query.city && isFinite(+req.query.lat) && isFinite(+req.query.lon)) {
    const key = (+req.query.lat).toFixed(5) + ',' + (+req.query.lon).toFixed(5);
    await q('UPDATE location_searches SET contacts = COALESCE(contacts, \'{}\'::jsonb) || jsonb_build_object($3::text, $4::jsonb), updated_at=now() WHERE supporter_id=$1 AND area_norm=$2', [req.user.id, locAreaNorm(String(req.query.city)), key, JSON.stringify(r.j)]).catch((e) => console.warn('[bs2] contact save:', e.message));
  }
  res.status(r.ok ? 200 : (r.status || 502)).json(r.j);
}));
app.get('/api/location/existing', wrap(requireLocation), wrap(async (req, res) => { const r = await holyosPublic('/api/pradlomat-spots/public/existing-laundromats'); res.json(r.ok && Array.isArray(r.j) ? r.j : []); }));
// Případové studie: 3 anonymizované lokality s živými daty ze SIS (přes HolyOS public API), cache 1 h
let _caseStudies = { at: 0, data: null };
app.get('/lokalita/studie', wrap(requireLocation), wrap(async (req, res) => {
  if (!isAllowedAdmin(req.user)) return res.redirect('/lokalita'); // stránka vypnuta pro zákazníky (jen správce pro kontrolu dat)
  if (!_caseStudies.data || Date.now() - _caseStudies.at > 3600e3) {
    const r = await holyosPublic('/api/pradlomat-spots/public/case-studies');
    if (r.ok && r.j && Array.isArray(r.j.studies)) _caseStudies = { at: Date.now(), data: r.j };
  }
  // Investice = prádlomat z nabídky Best Series 2.0 (cena + obrázek): k verzi stroje (V2/V3) se přiřadí nabízený produkt
  // podle názvu (obsahuje V2/V3), jinak nejbližší cenou k ceníkové ceně verze. Návratnost se přepočítá z této ceny.
  let data = _caseStudies.data;
  if (data && Array.isArray(data.studies)) {
    try {
      const out = await loadProducts(); const set = await offeredSet();
      const prods = (out.items || []).filter((p) => set.has(p.id) && p.price_czk > 0);
      const productImg = (p) => p && p.image_ext ? '/img/product/' + p.id + '?v=' + encodeURIComponent(p.image_updated_at ? new Date(p.image_updated_at).getTime() : '') : null;
      data = Object.assign({}, data, { studies: data.studies.map((x) => {
        const ver = String(x.machine_version || '').toUpperCase();
        let p = prods.find((q0) => new RegExp('\\b' + ver + '\\b', 'i').test(q0.name_cs || q0.name || ''));
        if (!p && x.machine_price_czk) p = prods.slice().sort((a, b) => Math.abs(a.price_czk - x.machine_price_czk) - Math.abs(b.price_czk - x.machine_price_czk))[0];
        if (!p) return x;
        const price = Number(p.price_czk), op = Number(x.operating_month || 0);
        return Object.assign({}, x, { product: { id: p.id, name: p.name_cs || p.name, price_czk: price, img: productImg(p) }, machine_price_czk: price, payback_years: op > 0 ? Math.round(price / (op * 12) * 10) / 10 : null, roi_pct: op > 0 ? Math.round(op * 12 / price * 1000) / 10 : null });
      }) });
    } catch (e) { console.warn('[bs2] studie produkty:', e.message); }
  }
  res.send(LAPP.studiesPage(req.user, data));
}));
app.get('/lokalita/new', wrap(requireLocation), wrap(async (req, res) => {
  const pre = { city: String(req.query.city || '').slice(0, 120), address: String(req.query.address || '').slice(0, 300) };
  if (isFinite(+req.query.lat) && isFinite(+req.query.lng) && +req.query.lat) { pre.lat = String(+req.query.lat); pre.lng = String(+req.query.lng); if (pre.address) pre.name = pre.address; } // předvyplnění z Vyhledávače míst
  res.send(LAPP.siteForm(req.user, null, pre, '', false, false, await locProducts()));
}));
// Nabídka prádlomatů pro výběr v lokalitě = stroje nabízené v BS2 (Produkty → nabízet), cena bez DPH
async function locProducts() {
  try { const out = await loadProducts(); const set = await offeredSet(); return (out.items || []).filter((p) => set.has(p.id)).map((p) => ({ id: p.id, name: p.name_cs || p.name, price_czk: p.price_czk })); } catch (e) { return []; }
}
async function locUsed(uid) { return Number(((await q('SELECT count(*)::int AS c FROM location_sites WHERE supporter_id=$1 AND evaluated_at IS NOT NULL', [uid])).rows[0] || {}).c || 0); }
// Uložit = jen data (koncept). Vyhodnotit = data + výpočet + report; první vyhodnocení adresy odečte lokalitu z balíčku.
async function locSave(req, res, site) {
  const d = LAPP.clean(req.body || {});
  if (!d.name || !d.address) return res.status(400).send(LAPP.siteForm(req.user, site, d, 'Vyplňte název a adresu lokality.', false, false, await locProducts()));
  const mode = String(req.body.goto || 'save'); // 'save' | 'form' | 'eval'
  const evalNow = mode === 'eval' && !(site && site.evaluated_at); // každá lokalita jen jednou
  let c = null, ev = null, calcSummary = null, result = null;
  if (evalNow) {
    c = LAPP.calc(d); ev = LAPP.evaluate(d, c);
    calcSummary = { mid_operating: c.S.mid.operating, mid_cash: c.S.mid.cash, weak_cash: c.S.weak.cash, strong_cash: c.S.strong.cash, be_operating: c.be_operating, be_cash: c.be_cash, invest: c.invest, payment: c.payment };
    result = { result: ev.result, cls: ev.cls, at: new Date().toISOString() };
    const alreadyEvaluated = !!(site && site.evaluated_at);
    if (!alreadyEvaluated) {
      const used = await locUsed(req.user.id), limit = locLimit(req.user);
      if (used >= limit) {
        // uložit data, ale nevyhodnocovat
        if (site) await q('UPDATE location_sites SET name=$2, address=$3, city=$4, data=$5, updated_at=now() WHERE id=$1 AND supporter_id=$6', [site.id, d.name, d.address, d.city || null, JSON.stringify(d), req.user.id]);
        else site = { id: (await q('INSERT INTO location_sites (supporter_id, name, address, city, data) VALUES ($1,$2,$3,$4,$5) RETURNING id', [req.user.id, d.name, d.address, d.city || null, JSON.stringify(d)])).rows[0].id };
        return res.redirect('/lokalita/' + site.id + '?saved=1&limit=1');
      }
    }
  }
  let id;
  if (site) {
    await q('UPDATE location_sites SET name=$2, address=$3, city=$4, data=$5, calc=COALESCE($6, calc), result=COALESCE($7, result), evaluated_at=CASE WHEN $9 THEN COALESCE(evaluated_at, now()) ELSE evaluated_at END, updated_at=now() WHERE id=$1 AND supporter_id=$8',
      [site.id, d.name, d.address, d.city || null, JSON.stringify(d), calcSummary ? JSON.stringify(calcSummary) : null, result ? JSON.stringify(result) : null, req.user.id, evalNow]);
    id = site.id;
  } else {
    id = (await q('INSERT INTO location_sites (supporter_id, name, address, city, data, calc, result, evaluated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [req.user.id, d.name, d.address, d.city || null, JSON.stringify(d), calcSummary ? JSON.stringify(calcSummary) : null, result ? JSON.stringify(result) : null, evalNow ? new Date() : null])).rows[0].id;
  }
  if (evalNow) {
    // AI studie běží na pozadí; zákazník vidí obrazovku „zpracováváme (cca 15 min)" a v seznamu běžící kolečko
    await locStartStudy(id, req.user);
    return res.redirect('/lokalita?evaluating=' + id);
  }
  return res.redirect('/lokalita/' + id + '?saved=1' + (mode === 'form' ? '#najem' : ''));
}
app.post('/lokalita/new', wrap(requireLocation), wrap(async (req, res) => locSave(req, res, null)));
// Spuštění AI studie na pozadí (jedna lokalita = jedno vyhodnocení). Po dokončení e-mail zákazníkovi.
const locStudyRunning = new Set();
async function locStartStudy(id, user) {
  if (locStudyRunning.has(id)) return;
  await q("UPDATE location_sites SET study_status='running', study_error=NULL WHERE id=$1", [id]);
  locStudyRunning.add(id);
  const base = (process.env.BS2_BASE_URL || 'https://www.bestseries2.cz').replace(/\/+$/, '');
  (async () => {
    const site = (await q('SELECT * FROM location_sites WHERE id=$1', [id])).rows[0];
    const d = site.data || {}; const c = LAPP.calc(d), ev = LAPP.evaluate(d, c);
    try {
      const study = await locBuildStudy(site, d, c, ev);
      await q("UPDATE location_sites SET study=$2, study_at=now(), study_status='done', study_error=NULL WHERE id=$1", [id, JSON.stringify(study)]);
      console.log('[bs2] studie hotova #' + id);
      if (user && user.email) sendBs2Mail({ to: user.email, subject: 'Studie lokality „' + site.name + '" je hotová', body: 'Dobrý den, vyhodnocení lokality „' + site.name + '" je dokončené. Studii s hodnocením, spádovostí, odhadem poptávky a ekonomickými scénáři najdete v aplikaci.\n\nBest Series s.r.o.', link: base + '/lokalita/' + id + '/studie', linkLabel: 'Otevřít studii' }).catch((e) => console.warn('[bs2] studie mail:', e.message));
    } catch (e) {
      console.error('[bs2] studie #' + id + ':', e.message);
      await q("UPDATE location_sites SET study_status='error', study_error=$2 WHERE id=$1", [id, String(e.message || e).slice(0, 500)]).catch(() => {});
    } finally { locStudyRunning.delete(id); }
  })();
}
app.get('/api/location/sites-status', wrap(requireLocation), wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const rows = (await q('SELECT id, study_status FROM location_sites WHERE supporter_id=$1 AND evaluated_at IS NOT NULL', [req.user.id])).rows;
  res.json(rows.map((r) => ({ id: r.id, status: r.study_status || 'done' })));
}));
async function locSite(req) { return (await q('SELECT * FROM location_sites WHERE id=$1 AND supporter_id=$2', [parseInt(req.params.id, 10), req.user.id])).rows[0]; }
app.get('/lokalita/:id(\\d+)', wrap(requireLocation), wrap(async (req, res) => { const site = await locSite(req); if (!site) return res.redirect('/lokalita'); const dd = Object.assign({}, site.data || {}); if (req.query.ai === '1' && site.study && site.study.demand && site.study.demand.washes_per_day) { const w = site.study.demand.washes_per_day; if (w.weak) dd.washes_weak = String(w.weak); if (w.mid) dd.washes_mid = String(w.mid); if (w.strong) dd.washes_strong = String(w.strong); }
  res.send(LAPP.siteForm(req.user, site, dd, req.query.limit === '1' ? 'Uloženo, ale vyhodnocení neproběhlo: vyhodnocení v balíčku jsou vyčerpána. Dokoupit je můžete v Moje lokality.' : '', req.query.saved === '1', req.query.noeval === '1', await locProducts())); }));
app.post('/lokalita/:id(\\d+)', wrap(requireLocation), wrap(async (req, res) => { const site = await locSite(req); if (!site) return res.redirect('/lokalita'); return locSave(req, res, site); }));
app.get('/lokalita/:id(\\d+)/report', wrap(requireLocation), wrap(async (req, res) => { const site = await locSite(req); if (!site) return res.redirect('/lokalita'); if (!site.evaluated_at) return res.redirect('/lokalita/' + site.id + '?noeval=1'); if (site.study_status === 'running') return res.redirect('/lokalita?evaluating=' + site.id); const d = site.data || {}; const c = LAPP.calc(d); res.send(LAPP.reportPage(req.user, site, d, c, LAPP.evaluate(d, c), req.query.study_err ? String(req.query.study_err).slice(0, 300) : '')); }));
async function locBuildStudy(site, d, c, ev) {
  // Spádová oblast: přesně kolem prádlomatu (lat,lng); když HolyOS souřadnice nezpracuje nebo nevrátí obce, zkusit město
  let area = null;
  try { const r = await holyosPublic('/api/pradlomat-spots/public/area-analysis?area=' + encodeURIComponent(d.lat + ',' + d.lng) + '&radius_km=15'); if (r.ok && r.j && (r.j.places || []).length) area = r.j; } catch (e) { area = null; }
  if (!area) { try { const r2 = await holyosPublic('/api/pradlomat-spots/public/area-analysis?area=' + encodeURIComponent((d.city || d.address || '').trim()) + '&radius_km=15'); if (r2.ok && r2.j && !r2.j.error) area = r2.j; } catch (e) { /* bez spádové oblasti */ } }
  const study = await LSTUDY.runStudy({ site, d, c, ev, area });
  // Scénáře kalkulace = odhad AI (zákazníků/den slabý/střední/silný; 1 zákazník = 1 praní vč. sušení), aby studie a ekonomika korespondovaly
  const w = study && study.demand && (study.demand.customers_per_day || study.demand.washes_per_day);
  if (w && Number(w.weak) > 0 && Number(w.mid) > 0 && Number(w.strong) > 0) {
    const nd = Object.assign({}, d, { washes_weak: String(Math.round(Number(w.weak) * 10) / 10), washes_mid: String(Math.round(Number(w.mid) * 10) / 10), washes_strong: String(Math.round(Number(w.strong) * 10) / 10) });
    const nc = LAPP.calc(nd), nev = LAPP.evaluate(nd, nc);
    const calcSummary = { mid_operating: nc.S.mid.operating, mid_cash: nc.S.mid.cash, weak_cash: nc.S.weak.cash, strong_cash: nc.S.strong.cash, be_operating: nc.be_operating, be_cash: nc.be_cash, invest: nc.invest, payment: nc.payment };
    await q('UPDATE location_sites SET data=$2, calc=$3, result=$4, updated_at=now() WHERE id=$1', [site.id, JSON.stringify(nd), JSON.stringify(calcSummary), JSON.stringify({ result: nev.result, cls: nev.cls, at: new Date().toISOString() })]);
    study._applied_washes = { weak: nd.washes_weak, mid: nd.washes_mid, strong: nd.washes_strong };
  }
  return study;
}
// AI studie lokality: sběr OSM + spádová oblast + Claude → uloží se k lokalitě
app.post('/lokalita/:id(\\d+)/studie', wrap(requireLocation), wrap(async (req, res) => {
  const site = await locSite(req); if (!site) return res.redirect('/lokalita');
  if (!site.evaluated_at) return res.redirect('/lokalita/' + site.id + '?noeval=1');
  // Každá lokalita se vyhodnocuje jen jednou; znovu jen po chybě nebo pro správce (Tomáš/Jan)
  if (site.study && site.study_status !== 'error' && !isAllowedAdmin(req.user)) return res.redirect('/lokalita/' + site.id + '/studie');
  if (site.study_status === 'running') return res.redirect('/lokalita?evaluating=' + site.id);
  if (rateLimited('study:' + req.user.id, 6, 3600e3)) return res.redirect('/lokalita?msg=' + encodeURIComponent('Příliš mnoho studií za hodinu, zkuste to později.'));
  await locStartStudy(site.id, req.user);
  res.redirect('/lokalita?evaluating=' + site.id);
}));
app.get('/lokalita/:id(\\d+)/studie', wrap(requireLocation), wrap(async (req, res) => { const site = await locSite(req); if (!site) return res.redirect('/lokalita'); if (!site.study && site.study_status === 'running') return res.redirect('/lokalita?evaluating=' + site.id); if (!site.study) return res.redirect('/lokalita/' + site.id + '/report'); site.can_refresh = isAllowedAdmin(req.user); const d = Object.assign({}, site.data || {});
  // Ekonomické scénáře ve studii vždy odpovídají odhadu poptávky (zákazníků/den slabý/střední/silný)
  const cd = site.study && site.study.demand && (site.study.demand.customers_per_day || site.study.demand.washes_per_day);
  if (cd && Number(cd.weak) > 0 && Number(cd.mid) > 0 && Number(cd.strong) > 0) { d.washes_weak = String(cd.weak); d.washes_mid = String(cd.mid); d.washes_strong = String(cd.strong); if (!site.study._applied_washes) site.study._applied_washes = { weak: d.washes_weak, mid: d.washes_mid, strong: d.washes_strong }; }
  const c = LAPP.calc(d), ev = LAPP.evaluate(d, c); res.send(LSTUDY.studyPage(req.user, site, site.study, LAPP.NAV(req.user), LAPP.reportSections(site, d, c, ev), (d.lat && d.lng) ? { lat: +d.lat, lng: +d.lng } : null, d)); }));
app.get('/lokalita/:id(\\d+)/studie/tisk', wrap(requireLocation), wrap(async (req, res) => { const site = await locSite(req); if (!site) return res.redirect('/lokalita'); if (!site.study) return res.redirect('/lokalita/' + site.id + '/report'); const d = Object.assign({}, site.data || {});
  // Ekonomické scénáře ve studii vždy odpovídají odhadu poptávky (zákazníků/den slabý/střední/silný)
  const cd = site.study && site.study.demand && (site.study.demand.customers_per_day || site.study.demand.washes_per_day);
  if (cd && Number(cd.weak) > 0 && Number(cd.mid) > 0 && Number(cd.strong) > 0) { d.washes_weak = String(cd.weak); d.washes_mid = String(cd.mid); d.washes_strong = String(cd.strong); if (!site.study._applied_washes) site.study._applied_washes = { weak: d.washes_weak, mid: d.washes_mid, strong: d.washes_strong }; }
  const c = LAPP.calc(d), ev = LAPP.evaluate(d, c); res.send(LSTUDY.studyPrintPage(req.user, site, site.study, LAPP.reportSections(site, d, c, ev), (d.lat && d.lng) ? { lat: +d.lat, lng: +d.lng } : null, d)); }));
app.post('/lokalita/:id(\\d+)/delete', wrap(requireLocation), wrap(async (req, res) => { await q('DELETE FROM location_sites WHERE id=$1 AND supporter_id=$2', [parseInt(req.params.id, 10), req.user.id]); res.redirect('/lokalita?msg=' + encodeURIComponent('Lokalita smazána.')); }));
// Admin: objednávky balíčků
// ── Online produkty (admin): přehled, objednávky, zákazníci, ceník ──
app.get('/admin/online', requireAdmin, wrap(async (req, res) => {
  const tab = String(req.query.tab || ''), msg = String(req.query.msg || '');
  if (tab === 'orders') return res.redirect('/admin/location' + (req.query.status ? '?status=' + encodeURIComponent(req.query.status) : ''));
  if (tab === 'customers') {
    const qq = String(req.query.q || '').trim().slice(0, 80);
    const rows = (await q(`SELECT s.id, s.email, s.nick, s.first_name, s.last_name, s.phone, s.status, s.location_package, s.location_expires_at, s.location_extra_evals, s.location_extra_searches, s.location_finder_only,
        (SELECT count(*)::int FROM location_sites ls WHERE ls.supporter_id=s.id) AS sites_count,
        (SELECT count(*)::int FROM location_sites ls WHERE ls.supporter_id=s.id AND ls.evaluated_at IS NOT NULL) AS evals_used,
        (SELECT count(*)::int FROM location_searches x WHERE x.supporter_id=s.id) AS searches_used,
        (SELECT count(*)::int FROM location_orders o WHERE o.supporter_id=s.id) AS orders_count,
        (SELECT COALESCE(sum(o.amount_czk),0) FROM location_orders o WHERE o.supporter_id=s.id AND o.status IN ('paid','granted')) AS paid_sum
      FROM supporters s WHERE s.location_package IS NOT NULL ${qq ? "AND (s.email ILIKE $1 OR s.nick ILIKE $1 OR s.first_name ILIKE $1 OR s.last_name ILIKE $1)" : ''} ORDER BY s.location_expires_at DESC NULLS LAST, s.id DESC LIMIT 500`, qq ? ['%' + qq + '%'] : [])).rows;
    return res.send(LADM.customers({ adminLayout: V.adminLayout, admin: req.admin, holyosUrl: HOLYOS_URL, msg, rows, q: qq }));
  }
  const one = async (sql, p) => (await q(sql, p || [])).rows[0] || {};
  const savedAt = async () => { const r = (await q('SELECT value FROM app_settings WHERE key=$1', [LADM.PRICING_KEY + '_saved_at'])).rows[0]; return r && r.value; };
  const savedPrices = async () => { try { const r = (await q('SELECT value FROM app_settings WHERE key=$1', [LADM.PRICING_KEY])).rows[0]; return JSON.parse((r || {}).value || '{}') || {}; } catch (e) { return {}; } };
  if (tab === 'pricing') return res.send(LADM.pricing({ adminLayout: V.adminLayout, admin: req.admin, holyosUrl: HOLYOS_URL, msg, saved: await savedAt() }));
  if (tab === 'product:location') {
    const stats = {
      customers: Number((await one('SELECT count(*)::int AS v FROM supporters WHERE location_package IS NOT NULL')).v || 0),
      sites: Number((await one('SELECT count(*)::int AS v FROM location_sites')).v || 0),
      sites_eval: Number((await one('SELECT count(*)::int AS v FROM location_sites WHERE evaluated_at IS NOT NULL')).v || 0),
      running: Number((await one("SELECT count(*)::int AS v FROM location_sites WHERE study_status='running'")).v || 0),
      errors: Number((await one("SELECT count(*)::int AS v FROM location_sites WHERE study_status='error'")).v || 0),
      revenue: Number((await one("SELECT COALESCE(sum(amount_czk),0) AS v FROM location_orders WHERE status IN ('paid','granted') AND package NOT LIKE 'search%'")).v || 0),
    };
    return res.send(LADM.productLocation({ adminLayout: V.adminLayout, admin: req.admin, holyosUrl: HOLYOS_URL, msg, saved: await savedAt(), stats, saved_prices: await savedPrices() }));
  }
  if (tab === 'product:finder') {
    const stats = {
      searches: Number((await one('SELECT count(*)::int AS v FROM location_searches')).v || 0),
      searches_30: Number((await one("SELECT count(*)::int AS v FROM location_searches WHERE created_at > now() - interval '30 days'")).v || 0),
      with_cands: Number((await one('SELECT count(*)::int AS v FROM location_searches WHERE candidates IS NOT NULL')).v || 0),
      contacts: Number((await one("SELECT COALESCE(sum((SELECT count(*) FROM jsonb_object_keys(contacts))),0)::int AS v FROM location_searches")).v || 0),
      revenue: Number((await one("SELECT COALESCE(sum(amount_czk),0) AS v FROM location_orders WHERE status IN ('paid','granted') AND package LIKE 'search%'")).v || 0),
    };
    return res.send(LADM.productFinder({ adminLayout: V.adminLayout, admin: req.admin, holyosUrl: HOLYOS_URL, msg, saved: await savedAt(), stats, saved_prices: await savedPrices() }));
  }
  const st = {
    revenue_total: Number((await one("SELECT COALESCE(sum(amount_czk),0) AS v FROM location_orders WHERE status IN ('paid','granted')")).v || 0),
    revenue_30: Number((await one("SELECT COALESCE(sum(amount_czk),0) AS v FROM location_orders WHERE status IN ('paid','granted') AND COALESCE(paid_at, created_at) > now() - interval '30 days'")).v || 0),
    customers: Number((await one('SELECT count(*)::int AS v FROM supporters WHERE location_package IS NOT NULL')).v || 0),
    active: Number((await one("SELECT count(*)::int AS v FROM supporters WHERE location_package IS NOT NULL AND status='active' AND (location_expires_at IS NULL OR location_expires_at > now())")).v || 0),
    pending: Number((await one("SELECT count(*)::int AS v FROM location_orders WHERE status IN ('pending','request')")).v || 0),
    sites_eval: Number((await one('SELECT count(*)::int AS v FROM location_sites WHERE evaluated_at IS NOT NULL')).v || 0),
    searches: Number((await one('SELECT count(*)::int AS v FROM location_searches')).v || 0),
    premium_pending: Number((await one("SELECT count(*)::int AS v FROM location_orders WHERE package IN ('premium','up_premium') AND status='granted' AND (survey_date IS NULL OR survey_date='')")).v || 0),
    by_item: (await q("SELECT package, count(*)::int AS n, COALESCE(sum(amount_czk),0) AS sum FROM location_orders WHERE status IN ('paid','granted') GROUP BY package ORDER BY sum DESC")).rows.map((r) => ({ label: (LOC.PACKAGES[r.package] || LOC.EVAL_PACKS[r.package] || LOC.UPGRADE_PACKS[r.package] || { label: r.package }).label, n: r.n, sum: Number(r.sum) })),
  };
  res.send(LADM.overview({ adminLayout: V.adminLayout, admin: req.admin, holyosUrl: HOLYOS_URL, msg, stats: st, stripeOn: !!process.env.STRIPE_SECRET_KEY, termsVersion: LT.TERMS_VERSION }));
}));
app.post('/admin/online/pricing', requireAdmin, wrap(async (req, res) => {
  let curSaved = {}; try { const r = (await q('SELECT value FROM app_settings WHERE key=$1', [LADM.PRICING_KEY])).rows[0]; curSaved = JSON.parse((r || {}).value || '{}') || {}; } catch (e) { curSaved = {}; }
  const p = req.body.reset ? {} : LADM.parsePricing(Object.assign({}, req.body || {}, { _current: curSaved }));
  await q('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [LADM.PRICING_KEY, JSON.stringify(p)]);
  await q('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [LADM.PRICING_KEY + '_saved_at', new Date().toISOString()]);
  LADM.applyPricing(p);
  const back = /^product:(location|finder)$/.test(String(req.query.back || '')) ? String(req.query.back) : 'pricing';
  res.redirect('/admin/online?tab=' + encodeURIComponent(back) + '&msg=' + encodeURIComponent(req.body.reset ? 'Ceník vrácen na výchozí hodnoty.' : ((p.test_loc || p.test_find) ? 'Ceník uložen – TESTOVACÍ CENY ZAPNUTY (' + [p.test_loc ? 'Prověření lokality' : '', p.test_find ? 'Vyhledávač míst' : ''].filter(Boolean).join(' + ') + ', vše za ' + (LADM.TEST_AMOUNT / 100) + ' Kč).' : 'Ceník uložen.')));
}));
app.post('/admin/online/customer/:id(\\d+)', requireAdmin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10); const u = (await q('SELECT * FROM supporters WHERE id=$1', [id])).rows[0]; if (!u) return res.redirect('/admin/online?tab=customers');
  const b = req.body || {}; const changes = [];
  if (b.package && LOC.PACKAGES[b.package] && b.package !== u.location_package) { await q('UPDATE supporters SET location_package=$2, updated_at=now() WHERE id=$1', [id, b.package]); changes.push('balíček ' + LOC.PACKAGES[b.package].label); }
  const ae = parseInt(b.add_evals, 10), as = parseInt(b.add_searches, 10);
  if (Number.isFinite(ae) && ae) { await q('UPDATE supporters SET location_extra_evals=GREATEST(0, COALESCE(location_extra_evals,0)+$2), updated_at=now() WHERE id=$1', [id, ae]); changes.push((ae > 0 ? '+' : '') + ae + ' vyhodnocení'); }
  if (Number.isFinite(as) && as) { await q('UPDATE supporters SET location_extra_searches=GREATEST(0, COALESCE(location_extra_searches,0)+$2), updated_at=now() WHERE id=$1', [id, as]); changes.push((as > 0 ? '+' : '') + as + ' vyhledání'); }
  if (b.extend === 'expire') { await q('UPDATE supporters SET location_expires_at=now(), updated_at=now() WHERE id=$1', [id]); changes.push('přístup ukončen'); }
  else if (['1', '3', '12'].includes(String(b.extend))) { await q("UPDATE supporters SET location_expires_at=GREATEST(COALESCE(location_expires_at, now()), now()) + ($2 || ' months')::interval, updated_at=now() WHERE id=$1", [id, String(b.extend)]); changes.push('platnost +' + b.extend + ' měs.'); }
  try { await q('INSERT INTO admin_log (admin_pid, admin_name, action, detail) VALUES ($1,$2,$3,$4)', [req.admin.pid || null, req.admin.name || '', 'online_customer_update', JSON.stringify({ supporter_id: id, changes })]); } catch (e) { /* log není kritický */ }
  res.redirect('/admin/online?tab=customers&msg=' + encodeURIComponent(changes.length ? 'Uloženo: ' + changes.join(', ') + '.' : 'Beze změny.'));
}));
app.get('/admin/location', requireAdmin, wrap(async (req, res) => {
  const status = Object.keys(LOC.STATUS).includes(req.query.status) ? req.query.status : '';
  const rows = (await q('SELECT o.*, (SELECT count(*)::int FROM location_sites ls WHERE ls.supporter_id=o.supporter_id) AS sites_count FROM location_orders o ' + (status ? 'WHERE o.status=$1 ' : '') + "ORDER BY (o.status='paid') DESC, o.created_at DESC LIMIT 500", status ? [status] : [])).rows;
  const counts = {}; (await q('SELECT status, count(*)::int AS c FROM location_orders GROUP BY status')).rows.forEach((r) => { counts[r.status] = r.c; });
  const wrapLayout = (title, active, admin, body, h) => LADM.shell(V.adminLayout, admin, h, 'orders', '', body.replace(/<h1[\s\S]*?<\/h1>\s*<p class="muted"[\s\S]*?<\/p>/, ''));
  res.send(LOC.adminLocationOrders({ adminLayout: wrapLayout, admin: req.admin, rows, counts, status, msg: req.query.msg || '', holyosUrl: HOLYOS_URL, stripeOn: !!process.env.STRIPE_SECRET_KEY }));
}));
app.post('/admin/location/:id(\\d+)/status', requireAdmin, wrap(async (req, res) => {
  const st = String(req.body.status || ''); if (!Object.keys(LOC.STATUS).includes(st)) return res.redirect('/admin/location');
  const o = (await q('SELECT * FROM location_orders WHERE id=$1', [parseInt(req.params.id, 10)])).rows[0]; if (!o) return res.redirect('/admin/location');
  if (st === 'granted') { try { await locGrantAccess(o, req); } catch (e) { return res.redirect('/admin/location?msg=' + encodeURIComponent('Účet se nepodařilo založit: ' + e.message)); } }
  else await q('UPDATE location_orders SET status=$1 WHERE id=$2', [st, o.id]);
  await log(req.admin, 'location_status', { id: req.params.id, status: st });
  res.redirect('/admin/location?msg=' + encodeURIComponent('Stav objednávky #' + req.params.id + ' změněn.'));
}));
app.post('/admin/location/:id(\\d+)/note', requireAdmin, wrap(async (req, res) => {
  const b = req.body || {}; const t = (k, n) => (b[k] == null ? undefined : (String(b[k]).trim().slice(0, n) || null));
  await q('UPDATE location_orders SET note=$1, survey_date=COALESCE($3, survey_date), survey_tech=COALESCE($4, survey_tech), survey_report=COALESCE($5, survey_report) WHERE id=$2', [t('note', 2000), parseInt(req.params.id, 10), t('survey_date', 100), t('survey_tech', 100), t('survey_report', 8000)]);
  res.redirect('/admin/location?msg=' + encodeURIComponent('Poznámka uložena.'));
}));
// Povinné potvrzení VOP + ochrany údajů po prvním přihlášení
app.get('/souhlas', wrap(requireUserNoConsent), (req, res) => {
  if (req.user.vop_consent_at && req.user.gdpr_consent_at) return res.redirect('/');
  res.send(V.consentPage({ name: req.user.first_name || req.user.nick || '' }));
});
app.post('/souhlas', wrap(requireUserNoConsent), wrap(async (req, res) => {
  if (String(req.body.vop || '') !== '1' || String(req.body.gdpr || '') !== '1') return res.status(400).send(V.consentPage({ name: req.user.first_name || req.user.nick || '', error: 'Pro pokračování je nutné odsouhlasit obě podmínky.' }));
  await q('UPDATE supporters SET vop_consent_at=COALESCE(vop_consent_at, now()), gdpr_consent_at=COALESCE(gdpr_consent_at, now()), updated_at=now() WHERE id=$1', [req.user.id]);
  ST.track(req, req.user.id, 'consent');
  await log({ name: req.user.nick || req.user.email }, 'consent_accepted', { supporter_id: req.user.id, ip: req.ip });
  res.redirect('/');
}));
app.post('/join/:code', wrap(async (req, res) => {
  const seller = await loadSeller(req.params.code);
  if (!seller) return res.status(404).send(V.errorPage('Odkaz neplatí', 'Tenhle registrační odkaz není platný.', '/login'));
  const ip = req.ip;
  if (tooMany(ip)) return res.status(429).send(V.joinPage({ code: req.params.code, seller, error: 'Příliš mnoho pokusů. Zkus to za 15 minut.' }));
  const f = { first_name: String(req.body.first_name || '').trim(), last_name: String(req.body.last_name || '').trim(), email: String(req.body.email || '').trim().toLowerCase(), phone: String(req.body.phone || '').trim(), nick: String(req.body.nick || '').trim() };
  const password = String(req.body.password || ''), password2 = String(req.body.password2 || '');
  const back = (error) => res.status(400).send(V.joinPage({ code: req.params.code, seller, f, error }));
  f.gdpr = String(req.body.gdpr || '') === '1'; f.vop = String(req.body.vop || '') === '1';
  if (!f.first_name || !f.last_name) return back('Vyplň jméno a příjmení.');
  if (!f.vop) return back('Pro registraci je nutné odsouhlasit všeobecné obchodní podmínky.');
  if (!f.gdpr) return back('Pro registraci je nutné odsouhlasit zpracování osobních údajů.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)) return back('Zadej platný e-mail.');
  if (f.phone && !/^[+0-9 ()./-]{6,25}$/.test(f.phone)) return back('Telefon má neplatný formát.');
  if (!/^[A-Za-z0-9._-]{3,30}$/.test(f.nick)) return back('Nick: 3–30 znaků, jen písmena, čísla, tečka, podtržítko, pomlčka.');
  if (password.length < 8) return back('Heslo musí mít aspoň 8 znaků.');
  if (password !== password2) return back('Hesla se neshodují.');
  if ((await q('SELECT 1 FROM supporters WHERE email=$1', [f.email])).rows.length) return back('Tento e-mail už u nás účet má — přihlas se, nebo použij Zapomenuté heslo.');
  if ((await q('SELECT 1 FROM supporters WHERE lower(nick)=lower($1)', [f.nick])).rows.length) return back('Tenhle nick už někdo má, zvol jiný.');
  // Telefon musí být jedinečný (porovnává se jen podle číslic, posledních 9)
  if (f.phone) { const tail = f.phone.replace(/\D/g, '').slice(-9); if (tail.length >= 9 && (await q("SELECT 1 FROM supporters WHERE phone IS NOT NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 9)=$1", [tail])).rows.length) return back('Tento telefon už u nás účet má.'); }
  const hash = await bcrypt.hash(password, 11);
  const r = await q(`INSERT INTO supporters (email, first_name, last_name, phone, nick, password_hash, status, user_type, referred_by, source, activated_at, last_login_at, gdpr_consent_at, vop_consent_at)
    VALUES ($1,$2,$3,$4,$5,$6,'active','new',$7,'referral',now(),now(),now(),now()) RETURNING id`, [f.email, f.first_name, f.last_name, f.phone || null, f.nick, hash, seller.id]);
  await log({ name: 'web' }, 'join_via_referral', { id: r.rows[0].id, email: f.email, seller_id: seller.id, seller_nick: seller.nick, ip });
  setCookie(req, res, USER_COOKIE, { kind: 'user', sid: r.rows[0].id, nick: f.nick }, 7 * 24 * 3600);
  res.redirect('/?welcome=1');
}));

// ── Uživatel: domů + heslo ──────────────────────────────────────────────
app.get('/', (req, res, next) => {
  if (isAllowedAdmin(readCookie(req, ADMIN_COOKIE))) return res.redirect('/admin');
  return requireUser(req, res, async () => {
    res.send(V.supporterHome(req.user));
  });
});
async function eurRate() { const r = await q("SELECT value FROM app_settings WHERE key='eur_czk_rate'"); const n = Number(r.rows[0] && r.rows[0].value); return n > 0 ? n : 25; }
app.post('/currency', wrap(requireUser), wrap(async (req, res) => {
  const cur = req.body.cur === 'EUR' ? 'EUR' : 'CZK';
  await q('UPDATE supporters SET currency=$1, updated_at=now() WHERE id=$2', [cur, req.user.id]);
  const back = ['/pradlomaty', '/discount-credit'].includes(req.body.back) ? req.body.back : '/pradlomaty';
  res.redirect(back);
}));
app.post('/admin/settings/eur-rate', requireAdmin, wrap(async (req, res) => {
  const n = Number(String(req.body.rate || '').replace(/\s/g, '').replace(',', '.'));
  if (n > 0 && n < 1000) await q("INSERT INTO app_settings (key,value) VALUES ('eur_czk_rate',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [String(n)]);
  res.redirect('/admin/products?msg=' + encodeURIComponent('Kurz uložen.'));
}));
app.get('/compounder', wrap(requireUser), (req, res) => res.send(V.supporterCompounder(req.user)));
// Služby (Najít místo, Přípojky): nastavení v app_settings 'services' (admin → Produkty)
const SERVICE_DEFAULTS = [
  { key: 'find_place', name: 'Najít místo', desc: 'Pomůžeme ti najít vhodné místo pro tvůj prádlomat — analýza lokality, oslovení majitelů a doporučení. Na tuto položku nelze uplatnit DC.', price_czk: 25000, quote: false, dc_use_pct: 0, offered: true, no_dc: true },
  { key: 'connections', name: 'Přípojky', desc: 'Zajištění přípojek pro prádlomat (voda, elektřina, odpad). Cena se vytváří podle konkrétní situace — individuální nacenění. Na tuto položku nelze uplatnit DC.', price_czk: null, quote: true, dc_use_pct: 0, offered: true, no_dc: true },
  { key: 'place_free', name: 'Místo zdarma', desc: 'Místo i přípojky zajišťuje Best Series na vlastní smlouvu — zákazník neplatí Najít místo ani Přípojky, ale k místu nemá žádnou právní vazbu.', price_czk: null, quote: true, dc_use_pct: 0, offered: true, no_dc: true, hidden_card: true },
  { key: 'extended_warranty', section: 'warranty', name: 'Prodloužená záruka', desc: 'Záruka na prádlomat celkem 2 až 5 let. První rok je ze zákona zdarma, každý další rok stojí 15 000 Kč bez DPH.', price_czk: 15000, per_year_czk: 15000, years_min: 2, years_max: 5, free_years: 1, quote: false, dc_use_pct: 100, offered: true },
  { key: 'service_contract', section: 'warranty', mode: 'percent', percent: 13, name: 'Servisní smlouva', desc: 'Pravidelný servis a údržba prádlomatu. Cena je procento z obratu stroje (s DPH). Na tuto položku nelze uplatnit DC.', price_czk: null, quote: false, dc_use_pct: 0, offered: true, no_dc: true }
];
async function loadServices() {
  let saved = []; try { const r = await q("SELECT value FROM app_settings WHERE key='services'"); saved = JSON.parse((r.rows[0] || {}).value || '[]'); } catch (e) { saved = []; }
  return SERVICE_DEFAULTS.map(d => { const s = saved.find(x => x && x.key === d.key) || {}; return { ...d, ...s, key: d.key }; });
}
app.get('/pradlomaty', wrap(requireUser), wrap(async (req, res) => {
  let offers = [];
  try { const out = await loadProducts(); const set = await offeredSet(); offers = (out.items || []).filter(p => set.has(p.id)); } catch (e) { /* bez nabídky */ }
  try { const mins = new Map((await q('SELECT holyos_item_id, min_price_czk, min_price_eur, dc_use_pct FROM product_offers')).rows.map(r => [r.holyos_item_id, r])); offers = offers.map(p => { const m = mins.get(p.id) || {}; return { ...p, min_price_czk: m.min_price_czk, min_price_eur: m.min_price_eur, dc_use_pct: m.dc_use_pct }; }); } catch (e) { /* bez minima */ }
  const sum = Number(((await q('SELECT COALESCE(SUM(amount_czk),0) AS b FROM credits WHERE supporter_id=$1', [req.user.id])).rows[0] || {}).b || 0);
  const balance = sum; // DC jsou vždy stejné (1 DC = 1 Kč) bez ohledu na zobrazenou měnu
  const cur = req.user.currency === 'EUR' ? 'EUR' : 'CZK', rateV = cur === 'EUR' ? await eurRate() : 1;
  const services = (await loadServices()).filter(x => x.offered).map(x => ({ ...x, net: (x.mode === 'percent' || x.quote || x.price_czk == null) ? null : Math.round(Number(x.price_czk) / rateV * 100) / 100, per_year_net: x.per_year_czk ? Math.round(Number(x.per_year_czk) / rateV) : null }));
  // Služby a záruka jdou objednat až po koupi prádlomatu (potvrzený nákup v purchases, nebo typ „Koupil prádlomat")
  const hasMachine = req.user.user_type === 'owner' || Number(((await q('SELECT count(*)::int AS c FROM purchases WHERE supporter_id=$1', [req.user.id])).rows[0] || {}).c || 0) > 0;
  res.send(V.supporterProducts(req.user, offers, { balance, rate: await eurRate(), msg: req.query.msg || '', services, hasMachine }));
}));
// Koupit (+ případně uplatnit DC): vše se přepočítá na serveru, DC se hned odečtou, objednávku potvrdí admin
app.post('/order', wrap(requireUser), wrap(async (req, res) => {
  if (rateLimited('order:' + req.user.id, 5, 60 * 60e3)) return res.redirect('/pradlomaty?msg=' + encodeURIComponent('Příliš mnoho objednávek za hodinu. Zkuste to později.'));
  const back = (m) => res.redirect('/pradlomaty?msg=' + encodeURIComponent(m));
  const cur = req.user.currency === 'EUR' ? 'EUR' : 'CZK';
  if (String(req.body.item || '').startsWith('svc:')) {
    const parts = String(req.body.item).split(':'); const svKey = parts[1], svVariant = parts[2] || '';
    const hasMachineS = req.user.user_type === 'owner' || Number(((await q('SELECT count(*)::int AS c FROM purchases WHERE supporter_id=$1', [req.user.id])).rows[0] || {}).c || 0) > 0;
    if (!hasMachineS) return res.redirect('/pradlomaty?msg=' + encodeURIComponent('Služby a záruku lze objednat až po koupi prádlomatu.'));
    const sv0 = (await loadServices()).find(x => x.key === svKey && x.offered);
    const sv = sv0 && svVariant === 'own' ? Object.assign({}, sv0, { quote: true, name: 'Vlastní místo (Najít místo + Přípojky)' }) : sv0;
    if (!sv) return back('Tuto službu teď nelze objednat.');
    const rateS = cur === 'EUR' ? await eurRate() : 1;
    if (sv.mode === 'percent' || sv.quote || sv.price_czk == null) {
      const ex = await q("SELECT id FROM orders WHERE supporter_id=$1 AND service_key=$2 AND status='new' LIMIT 1", [req.user.id, sv.key]);
      if (ex.rows[0]) return back('Poptávka „' + sv.name + '" už byla odeslána, ozveme se.');
      const ins0 = await q("INSERT INTO orders (supporter_id, product_name, currency, price_net, dc_used, final_net, kind, service_key) VALUES ($1,$2,$3,0,0,0,'service',$4) RETURNING id", [req.user.id, sv.name + (sv.mode === 'percent' ? ' — zájem (' + Number(sv.percent) + ' % z obratu s DPH)' : (sv.key === 'place_free' ? ' — zájem (místo a přípojky zajistí Best Series, bez právní vazby zákazníka)' : ' — poptávka nacenění')), cur, sv.key]);
      await log({ name: req.user.nick }, 'order_new', { id: ins0.rows[0].id, service: sv.key, quote: true, variant: svVariant || null });
      return res.redirect('/moje-pradlomaty?ordered=1');
    }
    // Prodloužená záruka: počet let (2–5) × cena za rok
    let yearsS = null, nameS = sv.name;
    if (sv.per_year_czk) { yearsS = Math.min(sv.years_max || 5, Math.max(sv.years_min || 2, parseInt(req.body.years, 10) || (sv.years_min || 2))); nameS = sv.name + ' — ' + yearsS + ' ' + (yearsS === 1 ? 'rok' : yearsS < 5 ? 'roky' : 'let') + ' (1. rok zdarma, placeno ' + (yearsS - (sv.free_years || 0)) + ')'; }
    const netS = Math.round(Number(yearsS ? sv.per_year_czk * Math.max(0, yearsS - (sv.free_years || 0)) : sv.price_czk) / rateS * 100) / 100;
    const roomS = Math.max(0, Math.floor(netS * (sv.dc_use_pct == null ? 100 : Number(sv.dc_use_pct)) / 100));
    const balS = Number(((await q('SELECT COALESCE(SUM(amount_czk),0) AS b FROM credits WHERE supporter_id=$1', [req.user.id])).rows[0] || {}).b || 0); // v DC (Kč)
    const dcS = Math.min(Math.max(0, parseInt(req.body.dc, 10) || 0), Math.floor(roomS * rateS), Math.floor(balS)); // uplatněné DC
    const discS = Math.round(dcS / rateS * 100) / 100; // sleva v měně objednávky
    const insS = await q("INSERT INTO orders (supporter_id, product_name, currency, price_net, dc_used, final_net, kind, service_key) VALUES ($1,$2,$3,$4,$5,$6,'service',$7) RETURNING id", [req.user.id, nameS, cur, netS, discS, netS - discS, sv.key]);
    if (dcS > 0) await q('INSERT INTO credits (supporter_id, amount_czk, note, order_id) VALUES ($1,$2,$3,$4)', [req.user.id, -dcS, 'Uplatnění DC: ' + nameS + ' (objednávka #' + insS.rows[0].id + ')', insS.rows[0].id]);
    await log({ name: req.user.nick }, 'order_new', { id: insS.rows[0].id, service: sv.key, dc: dcS });
  holyosInvoice('proforma', { ref: insS.rows[0].id, currency: cur, customer: invCustomer(req.user), items: orderInvItems(nameS, netS, discS), note: 'Objednávka služby.' });
    return res.redirect('/moje-pradlomaty?ordered=1');
  }
  const items = (await loadProducts()).items || [];
  const set = await offeredSet();
  const p = items.find(x => String(x.id) === String(req.body.item) && set.has(x.id));
  if (!p) return back('Tento prádlomat teď nelze objednat.');
  const net = Number(cur === 'EUR' ? p.price_eur : p.price_czk);
  if (!isFinite(net) || net <= 0) return back('Prádlomat nemá cenu v zvolené měně.');
  const o = (await q('SELECT credit_pct, min_price_czk, min_price_eur, dc_use_pct FROM product_offers WHERE holyos_item_id=$1', [p.id])).rows[0] || {};
  const min = Number(cur === 'EUR' ? o.min_price_eur : o.min_price_czk) || 0;
  let room = Math.max(0, Math.round(net - min)); if (o.dc_use_pct != null) room = Math.min(room, Math.floor(net * Number(o.dc_use_pct) / 100));
  const rate = cur === 'EUR' ? await eurRate() : 1;
  const bal = Number(((await q('SELECT COALESCE(SUM(amount_czk),0) AS b FROM credits WHERE supporter_id=$1', [req.user.id])).rows[0] || {}).b || 0); // v DC (Kč)
  let dc = Math.max(0, parseInt(req.body.dc, 10) || 0); // DC jsou vždy v Kč; v eurech se sleva přepočítá kurzem
  dc = Math.min(dc, Math.floor(room * rate), Math.floor(bal));
  const disc = Math.round(dc / rate * 100) / 100; // sleva v měně objednávky
  const ins = await q('INSERT INTO orders (supporter_id, holyos_item_id, product_name, currency, price_net, dc_used, final_net) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [req.user.id, p.id, p.name_cs, cur, net, disc, net - disc]);
  if (dc > 0) await q('INSERT INTO credits (supporter_id, amount_czk, note, order_id) VALUES ($1,$2,$3,$4)', [req.user.id, -dc, 'Uplatnění DC: ' + p.name_cs + ' (objednávka #' + ins.rows[0].id + ')', ins.rows[0].id]);
  await log({ name: req.user.nick }, 'order_new', { id: ins.rows[0].id, product: p.name_cs, dc });
  holyosInvoice('proforma', { ref: ins.rows[0].id, currency: cur, customer: invCustomer(req.user), items: orderInvItems(p.name_cs, net, disc), note: 'Objednávka prádlomatu.' });
  res.redirect('/moje-pradlomaty?ordered=1');
}));
app.get('/moje-pradlomaty', wrap(requireUser), wrap(async (req, res) => {
  const rows = (await q('SELECT * FROM purchases WHERE supporter_id=$1 ORDER BY purchased_at DESC, id DESC', [req.user.id])).rows;
  let byId = new Map(); try { byId = new Map(((await loadProducts()).items || []).map(p => [p.id, p])); } catch (e) { /* bez parametrů stroje */ }
  rows.forEach(r => { r.machine = byId.get(r.holyos_item_id) || null; });
  const orders = (await q('SELECT * FROM orders WHERE supporter_id=$1 ORDER BY created_at DESC, id DESC LIMIT 100', [req.user.id])).rows;
  // Doklady k objednávkám; po zobrazení stránky se označí jako viděné (zelená tečka v menu zmizí)
  let docs = []; try { docs = await userDocs(req.user, true); } catch (e) { docs = []; }
  orders.forEach(o => { o.docs = {}; docs.filter(d => d.ref === o.id).forEach(d => { o.docs[d.which] = d; }); });
  const unseen = docs.filter(d => !d.seen);
  if (unseen.length) { for (const d of unseen) await q('INSERT INTO doc_seen (supporter_id, invoice_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.user.id, d.id]).catch(() => {}); _docCache.delete(req.user.id); req.user.new_docs = 0; }
  req.user.unpaid_docs = docs.filter(d => d.unpaid).length;
  res.send(V.supporterMine(req.user, { rows, orders, msg: req.query.ordered ? 'Objednávka odeslána. Ozveme se s potvrzením.' : '' }));
}));
// Stažení dokladu (faktury) uživatelem — jen doklady k jeho vlastním objednávkám, které už byly odeslány
app.get('/moje-pradlomaty/doklad/:id(\\d+)/pdf', wrap(requireUser), wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const docs = await userDocs(req.user);
  if (!docs.some(d => d.id === id)) return res.status(404).send(V.errorPage('Doklad', 'Doklad nenalezen.', '/moje-pradlomaty'));
  const r = await holyosFetch('GET', '/api/auth/bs2/invoice/' + id + '/pdf');
  if (!r.ok) return res.status(502).send(V.errorPage('Doklad', 'Doklad se teď nepodařilo načíst. Zkuste to prosím za chvíli.', '/moje-pradlomaty'));
  const d = docs.find(x => x.id === id);
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="' + String(d.number || 'doklad').replace(/[^\w.-]/g, '_') + '.pdf"' }).send(Buffer.from(await r.arrayBuffer()));
}));
app.get('/vybery', wrap(requireUser), wrap(async (req, res) => {
  if (!V.vyberyVisible(req.user)) return res.status(404).send(V.errorPage('Stránka nenalezena', 'Tato stránka neexistuje.', '/'));
  if (await VYB_CHECK.gate(req, res)) return; // nejdřív kontrola údajů ze starého portálu (vybery-check.js)
  const rows = (await q(`SELECT * FROM withdrawal_requests WHERE supporter_id=$1 ORDER BY id DESC LIMIT 100`, [req.user.id])).rows;
  let payout = null; try { payout = await VYR.payoutFor(req.user.id); } catch (e) { console.warn('[bs2] payoutFor:', e.message); }
  res.send(V.supporterVybery(req.user, { rows, payout, msg: String(req.query.msg || '').slice(0, 200), err: String(req.query.err || '').slice(0, 200) }));
}));
// Žádost o výběr (tester) — měna podle účtu: Kč u korunových, € u eurových
// Převod podílu na vyrovnávací účet na žádost uživatele (jen když nemá nárok na výběr — pod 100 Kč / 4 €)
app.post('/vybery/prevod', wrap(requireUser), wrap(async (req, res) => {
  if (!V.vyberyVisible(req.user)) return res.status(404).send(V.errorPage('Stránka nenalezena', 'Tato stránka neexistuje.', '/'));
  const r = await VYR.bookPending(req.user.id);
  if (!r.booked) return res.redirect('/vybery?err=' + encodeURIComponent('Není co převádět.'));
  try { await log({ name: 'uživatel ' + (req.user.nick || req.user.id) }, 'balance_transfer', { id: req.user.id, amount: r.amount, months: r.booked }); } catch (e) { /* log nepovinný */ }
  res.redirect('/vybery?msg=' + encodeURIComponent('Převedeno na vyrovnávací účet: ' + r.amount.toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + (r.cur === 'EUR' ? ' €' : ' Kč') + '. Úročí se ode dne rozdělení výplaty.'));
}));

app.post('/vybery/request', wrap(requireUser), wrap(async (req, res) => {
  if (!V.vyberyVisible(req.user)) return res.status(404).send(V.errorPage('Stránka nenalezena', 'Tato stránka neexistuje.', '/'));
  if (!(await VYB_CHECK.allowed(req.user.id))) return res.redirect('/vybery');
  const amount = Math.round(Number(String(req.body.amount || '').replace(/\s/g, '').replace(',', '.')) * 100) / 100;
  if (!isFinite(amount) || amount <= 0 || amount > 10000000) return res.redirect('/vybery?err=' + encodeURIComponent('Zadejte platnou částku.'));
  const pending = (await q(`SELECT count(*)::int AS n FROM withdrawal_requests WHERE supporter_id=$1 AND status='requested'`, [req.user.id])).rows[0].n;
  if (pending >= 3) return res.redirect('/vybery?err=' + encodeURIComponent('Máte už 3 nevyřízené žádosti. Počkejte na jejich vyřízení.'));
  // Měna = měna účtu ze starého portálu; částka nejvýš to, co je k výplatě za minulý měsíc (krizový režim: jen podíl výplaty)
  let po = null; try { po = await VYR.payoutFor(req.user.id); } catch (e) { /* bez limitu */ }
  const cur = po ? po.cur : (req.user.currency === 'EUR' ? 'EUR' : 'CZK');
  if (po && po.available != null && amount > po.available + 0.005) return res.redirect('/vybery?err=' + encodeURIComponent('Můžete požádat nejvýš o ' + po.available.toLocaleString('cs-CZ', { maximumFractionDigits: 2 }) + (cur === 'EUR' ? ' €' : ' Kč') + '.'));
  if (po && po.available == null) return res.redirect('/vybery?err=' + encodeURIComponent('Částka k výplatě za ' + po.period + ' ještě není spočítaná. Zkuste to prosím později.'));
  // Minimální výběr 100 Kč (4 €) — menší částky se akumulují do dalších měsíců
  if (po && po.min && amount < po.min - 0.005) return res.redirect('/vybery?err=' + encodeURIComponent('Výběr je možný od ' + po.min + (cur === 'EUR' ? ' €' : ' Kč') + '. Menší částka se vám převádí do dalších měsíců.'));
  // Bankovní účet: CZK = číslo účtu/kód banky, EUR = IBAN; volitelně uložit k účtu uživatele
  const VYRM = require('./vyrovnavaci');
  const accRaw = String(req.body.account || '').trim();
  const account = cur === 'EUR' ? VYRM.normIban(accRaw) : VYRM.normCzAccount(accRaw);
  if (!account) return res.redirect('/vybery?err=' + encodeURIComponent(cur === 'EUR' ? 'Zadejte platný IBAN (např. CZ65 0800 0000 1920 0014 5399).' : 'Zadejte platné číslo účtu ve tvaru 123456789/0100 (případně s předčíslím 19-123456789/0100).'));
  if (req.body.save_account) await q(`UPDATE supporters SET ${cur === 'EUR' ? 'payout_iban' : 'payout_account'}=$2 WHERE id=$1`, [req.user.id, account]);
  const ins = await q(`INSERT INTO withdrawal_requests (supporter_id, amount, currency, note, account) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [req.user.id, amount, cur, String(req.body.note || '').trim().slice(0, 300) || null, account]);
  const vs = await VYRM.assignRandomVs(q, ins.rows[0].id);
  // Vyrovnávací účet: zbytek z K výplatě (+ zhodnocení zůstatku) se připíše automaticky při žádosti (za měsíc jen jednou)
  try { await VYR.bookOnRequest(req.user.id, ins.rows[0].id); } catch (e) { console.warn('[bs2] vyrovnávací účet při žádosti:', e.message); }
  res.redirect('/vybery?msg=' + encodeURIComponent('Žádost o výběr byla odeslána. Variabilní symbol platby: ' + vs));
}));
// BS – starý systém (jen uživatelé typu Stávající)
app.get('/stary-system', wrap(requireUser), wrap(async (req, res) => {
  if (req.user.user_type !== 'standard') return res.status(404).send(V.errorPage('Stránka nenalezena', 'Tato stránka neexistuje.', '/'));
  res.send(V.supporterOldSystem(req.user));
}));
app.get('/discount-credit', wrap(requireUser), wrap(async (req, res) => {
  const rows = (await q('SELECT * FROM credits WHERE supporter_id=$1 ORDER BY created_at DESC, id DESC LIMIT 500', [req.user.id])).rows;
  let sellable = [];
  try {
    const items = (await loadProducts()).items || [];
    const off = new Map((await q('SELECT holyos_item_id, offered, credit_pct FROM product_offers')).rows.map(r => [r.holyos_item_id, r]));
    sellable = items.filter(p => off.get(p.id) && off.get(p.id).offered).map(p => ({ ...p, credit_pct: Number(off.get(p.id).credit_pct) }));
  } catch (e) { /* bez tabulky */ }
  const transfers = (await q('SELECT * FROM support_transfers WHERE supporter_id=$1 ORDER BY created_at DESC, id DESC LIMIT 50', [req.user.id])).rows;
  res.send(V.supporterCredit(req.user, { rows, sellable, rate: await eurRate(), transfers, msg: req.query.msg || '', tfEv: await tfEventsFor(transfers.map(t => t.id)) }));
}));
app.get('/sit', wrap(requireUser), wrap(async (req, res) => {
  if (!['seller', 'standard'].includes(req.user.user_type)) return res.redirect('/');
  const [rows, line] = await Promise.all([loadNetwork(req.user), loadFirstLine(req.user)]);
  res.send(V.supporterNetwork(req.user, { rows, lineCount: line.length }));
}));
app.get('/team', wrap(requireUser), wrap(async (req, res) => {
  if (!['seller', 'standard'].includes(req.user.user_type)) return res.redirect('/');
  const code = await ensureRefCode(req.user);
  res.send(V.supporterTeam(req.user, { team: await loadFirstLine(req.user), refUrl: PUBLIC_URL + '/join/' + code }));
}));
// ── Živá podpora (uživatel) ──────────────────────────────────────────────
async function supportAgents() { try { const r = await q("SELECT value FROM app_settings WHERE key='support_agents'"); const a = JSON.parse((r.rows[0] || {}).value || '[]'); return Array.isArray(a) ? a.filter(x => x && x.name) : []; } catch (e) { return []; } }
async function supportAgent() { try { const r = await q("SELECT value FROM app_settings WHERE key='support_agent'"); return (r.rows[0] || {}).value || ''; } catch (e) { return ''; } }
async function supportOnline() { try { const r = await q("SELECT value FROM app_settings WHERE key='support_online'"); return (r.rows[0] || {}).value === '1'; } catch (e) { return false; } }
app.get('/podpora', wrap(requireUser), wrap(async (req, res) => {
  const online = await supportOnline();
  const msgs = (await q('SELECT ' + SUP_COLS + ' FROM support_messages WHERE supporter_id=$1 ORDER BY created_at, id', [req.user.id])).rows;
  await q('UPDATE support_messages SET read_by_user=true WHERE supporter_id=$1 AND sender=$2 AND read_by_user=false', [req.user.id, 'agent']);
  const agent = await supportAgent(); const photos = agentPhotos(msgs.filter((m) => m.sender === 'agent').map((m) => m.agent_name).concat([agent], (await supportAgents()).map((a) => a.name)));
  res.send(V.supportPage(req.user, { online, msgs, agent, photos }));
}));
app.get('/api/support/state', wrap(async (req, res) => {
  const s = readCookie(req, USER_COOKIE); if (!s || s.kind !== 'user') return res.status(401).json({});
  const online = await supportOnline();
  const unread = Number(((await q("SELECT count(*)::int AS c FROM support_messages WHERE supporter_id=$1 AND sender='agent' AND read_by_user=false", [s.sid])).rows[0] || {}).c || 0);
  const after = parseInt(req.query.after, 10);
  let msgs = [];
  if (Number.isFinite(after)) { msgs = (await q('SELECT ' + SUP_COLS + ' FROM support_messages WHERE supporter_id=$1 AND id>$2 ORDER BY id', [s.sid, after])).rows; if (msgs.length) await q('UPDATE support_messages SET read_by_user=true WHERE supporter_id=$1 AND sender=$2', [s.sid, 'agent']); }
  const agent = await supportAgent();
  res.set('Cache-Control', 'no-store').json({ online, unread, msgs, agent, photos: agentPhotos(msgs.filter((m) => m.sender === 'agent').map((m) => m.agent_name).concat([agent])) });
}));
const SUP_COLS = 'id, supporter_id, sender, agent_name, body, read_by_agent, read_by_user, created_at, file_name, file_type, file_size, order_id';
const supUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
// Skutečný typ souboru podle hlavičky (magic bytes) — nevěříme příponě ani MIME od prohlížeče
function sniffType(buf) {
  if (!buf || buf.length < 4) return null;
  const h = buf.subarray(0, 12);
  if (h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47) return 'image/png';
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'image/jpeg';
  if (h[0] === 0x47 && h[1] === 0x49 && h[2] === 0x46) return 'image/gif';
  if (h.toString('ascii', 0, 4) === 'RIFF' && h.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (h.toString('ascii', 0, 4) === '%PDF') return 'application/pdf';
  if (h[0] === 0x50 && h[1] === 0x4b && h[2] === 0x03 && h[3] === 0x04) return 'application/zip'; // zip / docx / xlsx
  if (h[0] === 0xd0 && h[1] === 0xcf && h[2] === 0x11 && h[3] === 0xe0) return 'application/msoffice'; // doc / xls
  const txt = buf.subarray(0, 512).toString('utf8'); if (!/[\x00-\x08\x0e-\x1f]/.test(txt)) return 'text/plain';
  return null;
}
function checkedFile(f) {
  if (!f) return { ok: true, f: null };
  const real = sniffType(f.buffer); if (!real) return { ok: false, error: 'Tento typ souboru nelze přiložit (povoleno: obrázky, PDF, Word, Excel, TXT, ZIP).' };
  const name = String(f.originalname || 'soubor').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 200);
  const safeType = real.startsWith('image/') || real === 'application/pdf' ? real : 'application/octet-stream'; // ostatní jen ke stažení
  return { ok: true, f: { originalname: name, mimetype: safeType, size: f.size, buffer: f.buffer } };
}
app.post('/api/support/send', wrap(requireUser), supUpload.single('file'), wrap(async (req, res) => {
  if (rateLimited('support:' + req.user.id, 30, 10 * 60e3)) return res.status(429).json({ error: 'Příliš mnoho zpráv za sebou. Zkuste to za chvíli.' });
  if (!(await supportOnline())) return res.status(403).json({ error: 'Podpora je momentálně offline.' });
  const body = String((req.body || {}).body || '').trim().slice(0, 2000);
  const chk = checkedFile(req.file || null); if (!chk.ok) return res.status(400).json({ error: chk.error }); const f = chk.f;
  if (!body && !f) return res.status(400).json({ error: 'Prázdná zpráva.' });
  const r = await q('INSERT INTO support_messages (supporter_id, sender, body, file_name, file_type, file_size, file_data) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ' + SUP_COLS, [req.user.id, 'user', body || (f ? '📎 ' + f.originalname : ''), f ? f.originalname.slice(0, 200) : null, f ? f.mimetype : null, f ? f.size : null, f ? f.buffer : null]);
  // Odznak na ikoně Velínu = počet všech nepřečtených zpráv podpory (včetně této)
  const _supUnread = Number(((await q("SELECT count(*)::int AS c FROM support_messages WHERE sender='user' AND read_by_agent=false").catch(() => ({ rows: [{ c: 0 }] }))).rows[0] || {}).c || 0);
  notifyVelin('💬 Nová zpráva v podpoře', (req.user.nick || req.user.email) + ': ' + (body || 'příloha').slice(0, 120), '/admin/podpora?u=' + req.user.id, 'support', { badge: _supUnread });
  res.json({ ok: true, msg: r.rows[0] });
}));
// Stažení přílohy — uživatel jen své, admin vše
app.get('/support/file/:id(\\d+)', wrap(async (req, res) => {
  const a = readCookie(req, ADMIN_COOKIE), u = readCookie(req, USER_COOKIE);
  const isAdmin = !!(a && a.kind === 'admin' && isAllowedAdmin(a)), uid = u && u.kind === 'user' ? u.sid : null;
  if (!isAdmin && !uid) return res.status(401).end();
  const r = await q('SELECT supporter_id, file_name, file_type, file_data FROM support_messages WHERE id=$1', [parseInt(req.params.id, 10)]);
  const m = r.rows[0]; if (!m || !m.file_data) return res.status(404).end();
  if (!isAdmin && m.supporter_id !== uid) return res.status(403).end();
  const inlineOk = /^image\/(png|jpeg|gif|webp)$/.test(m.file_type || '') || m.file_type === 'application/pdf';
  res.set('Content-Type', inlineOk ? m.file_type : 'application/octet-stream').set('X-Content-Type-Options', 'nosniff').set('Content-Security-Policy', "default-src 'none'; sandbox").set('Content-Disposition', (req.query.dl || !inlineOk ? 'attachment' : 'inline') + '; filename*=UTF-8\'\'' + encodeURIComponent(m.file_name || 'soubor')).set('Cache-Control', 'private, max-age=86400').send(m.file_data);
}));

app.get('/ai-chat', wrap(requireUser), (req, res) => { if (!req.user.ai_chat_on) return res.redirect('/'); res.send(V.aiChatPage(req.user)); });
// Historie nákupů aplikace Prověření lokality (balíčky, dokupy, přechody) – jen u účtů, které balíček mají
async function locPurchases(u) {
  if (!u || !u.location_package) return null;
  const rows = (await q("SELECT id, package, amount_czk, status, created_at, paid_at, stripe_payment_intent FROM location_orders WHERE supporter_id=$1 OR (supporter_id IS NULL AND email=$2) ORDER BY created_at DESC LIMIT 100", [u.id, u.email])).rows;
  return rows.map((o) => { const p = LOC.PACKAGES[o.package], e = LOC.EVAL_PACKS[o.package], up = LOC.UPGRADE_PACKS[o.package];
    const item = p ? 'Balíček ' + p.label : e ? (e.evals ? 'Dokoupení vyhodnocení – ' + e.evals + ' ks' : 'Dokoupení vyhledání – ' + e.searches + ' ks') : up ? 'Přechod na balíček ' + LOC.PACKAGES[up.to].label : o.package;
    const detail = p ? p.desc : e ? e.desc : up ? up.desc : '';
    return { id: o.id, item, detail, amount_czk: o.amount_czk, status: o.status, created_at: o.created_at, paid_at: o.paid_at, receipt_url: null }; });
}
app.get('/password', wrap(requireUser), wrap(async (req, res) => res.send(V.passwordPage({ s: req.user, purchases: await locPurchases(req.user) }))));
app.post('/password', wrap(requireUser), wrap(async (req, res) => {
  const { old = '', password = '', password2 = '' } = req.body;
  const back = async (error, ok) => res.send(V.passwordPage({ s: req.user, error, ok, purchases: await locPurchases(req.user) }));
  if (!(await bcrypt.compare(String(old), req.user.password_hash))) return back('Současné heslo nesouhlasí.');
  if (String(password).length < 8) return back('Nové heslo musí mít aspoň 8 znaků.');
  if (password !== password2) return back('Nová hesla se neshodují.');
  await q('UPDATE supporters SET password_hash=$1, updated_at=now(), pw_changed_at=now() WHERE id=$2', [await bcrypt.hash(String(password), 11), req.user.id]);
  setCookie(req, res, USER_COOKIE, { kind: 'user', sid: req.user.id, nick: req.user.nick }, 7 * 24 * 3600); // aktuální relace zůstane, ostatní se odvolají
  await back('', 'Heslo změněno.');
}));

// ── Správa (SSO) ───────────────────────────────────────────────────────────
app.get('/admin', requireAdmin, wrap(async (req, res) => {
  const st = (await q("SELECT count(*)::int AS total, count(*) FILTER (WHERE status='active')::int AS active, count(*) FILTER (WHERE status='invited')::int AS invited, count(*) FILTER (WHERE status='blocked')::int AS blocked, count(*) FILTER (WHERE last_login_at IS NOT NULL)::int AS logged, count(*) FILTER (WHERE last_login_at > now() - interval '30 days')::int AS logged30 FROM supporters")).rows[0];
  const recent = (await q('SELECT nick, email, last_login_at FROM supporters WHERE last_login_at IS NOT NULL ORDER BY last_login_at DESC LIMIT 8')).rows;
  // Historie aktivních uživatelů po dnech: noví (první přihlášení ten den), přihlášení ten den (unikátní) a kumulativně celkem
  let history = [];
  try {
    history = (await q(`WITH days AS (SELECT generate_series(date_trunc('day', now()) - interval '59 days', date_trunc('day', now()), interval '1 day')::date AS d),
      first AS (SELECT s.id AS supporter_id, LEAST(COALESCE((SELECT min(e.created_at) FROM user_events e WHERE e.type='login' AND e.supporter_id=s.id), s.last_login_at), COALESCE(s.activated_at, s.last_login_at))::date AS d FROM supporters s WHERE s.last_login_at IS NOT NULL),
      daily AS (SELECT created_at::date AS d, count(DISTINCT supporter_id)::int AS n FROM user_events WHERE type='login' AND supporter_id IS NOT NULL AND created_at > now() - interval '60 days' GROUP BY 1)
      SELECT to_char(days.d,'YYYY-MM-DD') AS d, COALESCE((SELECT count(*)::int FROM first WHERE first.d=days.d),0) AS new_users, COALESCE(daily.n,0) AS logins,
        (SELECT count(*)::int FROM first WHERE first.d<=days.d) AS cumulative FROM days LEFT JOIN daily ON daily.d=days.d ORDER BY days.d`)).rows;
  } catch (e) { history = []; }
  res.send(V.adminDash({ admin: req.admin, stats: st, recent, history, holyosUrl: HOLYOS_URL }));
}));
// Volba sloupců seznamu (cookie, 1 rok). Klíče údajů z importu se načítají z DB (cache 5 min).
const COLS_COOKIE = 'bs2_cols';
function readCols(req) {
  let cols;
  try { const a = JSON.parse(req.cookies[COLS_COOKIE] || 'null'); cols = Array.isArray(a) && a.length ? a.filter(x => typeof x === 'string').slice(0, 60) : V.DEFAULT_COLS; } catch (e) { cols = V.DEFAULT_COLS; }
  // nový sloupec „Celkem podpořil (Kč)" ukázat i těm, kdo už mají uložený vlastní výběr (značka _seen_czk = už o něm rozhodli)
  if (!cols.includes('_seen_czk') && !cols.includes('support_czk')) cols = cols.concat('support_czk');
  if (!cols.includes('_seen_pos') && !cols.includes('legacy_position')) cols = cols.concat('legacy_position');
  if (!cols.includes('_seen_piv') && !cols.includes('piv')) cols = cols.concat('piv');
  // „Expanze" a „Standardní podpora" nahradily sloupce EX podpora / ST podpora → ze starých uložených výběrů je vyřadit
  cols = cols.filter(c => c !== 'expansion' && c !== 'standard');
  if (!cols.includes('_seen_es') && !cols.includes('exp_std')) cols = cols.concat('exp_std');
  if (!cols.includes('_seen_stex')) { if (!cols.includes('st_podpora')) cols = cols.concat('st_podpora'); if (!cols.includes('ex_podpora')) cols = cols.concat('ex_podpora'); }
  if (!cols.includes('_seen_eur') && !cols.includes('exp_std_eur')) cols = cols.concat('exp_std_eur');
  if (!cols.includes('_seen_tfa') && !cols.includes('tfa')) cols = cols.concat('tfa');
  return cols;
}
let extraKeysCache = { at: 0, keys: [] };
async function extraKeys() {
  if (Date.now() - extraKeysCache.at < 5 * 60e3) return extraKeysCache.keys;
  const r = await q('SELECT DISTINCT k FROM supporters, LATERAL jsonb_object_keys(extra) AS k ORDER BY k');
  extraKeysCache = { at: Date.now(), keys: r.rows.map(x => x.k) };
  return extraKeysCache.keys;
}
app.post('/admin/supporters/columns', requireAdmin, (req, res) => {
  const back = String(req.body.back || '/admin/supporters').startsWith('/admin/supporters') ? String(req.body.back) : '/admin/supporters';
  if (req.body.reset) { res.clearCookie(COLS_COOKIE); return res.redirect(back); }
  let cols = req.body.cols || []; if (!Array.isArray(cols)) cols = [cols];
  cols = cols.map(String).filter(c => /^(x:.{1,80}|[a-z_]{1,40})$/.test(c)).slice(0, 60);
  res.cookie(COLS_COOKIE, JSON.stringify(cols), { httpOnly: true, secure: isHttps(req), sameSite: 'lax', maxAge: 365 * 24 * 3600 * 1000 });
  res.redirect(back);
});
// Otevřít účet uživatele ve starém systému (partner.bestseries.cz) rovnou na konkrétní stránce.
// fake-login.php neumí cílovou stránku parametrem ovlivnit (jen přihlásí a hodí na dashboard),
// tak tu mezistránku zavoláme na pozadí (nastaví session cookie) a pak prohlížeč sám přesměrujeme
// na požadovanou URL ve stejné záložce — bez nutnosti znát mechanismus toho PHP skriptu.
// Pozn.: dřívější /admin/goto-legacy (přihlášení přes fetch no-cors) se odstranilo — cookie session
// se cross-site fetchem nenastavovala spolehlivě (SameSite), takže se otevřela stránka pod jiným,
// už dřív přihlášeným uživatelem. Řeší se teď na klientovi v adminSupporters (window.open + JS
// přesměrování TÉHOŽ okna) — viz .legacy-btn skript ve views.js.
const USER_TYPES = ['new', 'standard', 'owner', 'seller', 'location'];
// Souhrn podpory ze starého portálu (nad celou databází, cache 60 s): koruny, eura a vše v Kč
// (eura přepočtená uloženým kurzem ČNB z načtení; kde přepočet ještě chybí, aktuálním kurzem ČNB)
let SUPPORT_STATS = { at: 0, v: null };
// EX podpora v Kč = součet expanze za všechny roky (std_expanze_all; u eurových účtů × uložený kurz), jinak vloženo v expanzi
const EX_CZK = `(CASE WHEN partner_support->>'std_expanze_czk' ~ '^-?[0-9.]+$' THEN (partner_support->>'std_expanze_czk')::numeric WHEN partner_support->>'std_expanze_all' ~ '^-?[0-9.]+$' THEN (partner_support->>'std_expanze_all')::numeric * (CASE WHEN partner_support->>'std_currency'='EUR' THEN (CASE WHEN partner_support->>'std_eur_rate' ~ '^[0-9.]+$' THEN (partner_support->>'std_eur_rate')::numeric ELSE 0 END) ELSE 1 END) WHEN partner_support->>'exp_invested_czk' ~ '^-?[0-9.]+$' THEN (partner_support->>'exp_invested_czk')::numeric END)`;
async function supportStats() {
  if (SUPPORT_STATS.v && Date.now() - SUPPORT_STATS.at < 60e3) return SUPPORT_STATS.v;
  // eurový účet; staré záznamy před opravou měnu nemají — poznají se podle chybějícího roku
  const EUR = "(coalesce(partner_support->>'currency','') = 'EUR' OR (partner_support->>'currency' IS NULL AND partner_support->>'year' IS NULL))"; // coalesce: NULL by jinak v NOT (…) vyřadil i korunové účty
  try {
    const r = (await q(`SELECT
      count(*) FILTER (WHERE NOT ${EUR})::int AS czk_n,
      coalesce(sum((partner_support->>'total_all')::numeric) FILTER (WHERE NOT ${EUR}),0) AS czk_sum,
      count(*) FILTER (WHERE ${EUR})::int AS eur_n,
      coalesce(sum((partner_support->>'total_all')::numeric) FILTER (WHERE ${EUR}),0) AS eur_sum,
      coalesce(sum((partner_support->>'total_all_czk')::numeric) FILTER (WHERE ${EUR} AND partner_support->>'total_all_czk' IS NOT NULL),0) AS eur_czk_sum,
      coalesce(sum((partner_support->>'total_all')::numeric) FILTER (WHERE ${EUR} AND partner_support->>'total_all_czk' IS NULL),0) AS eur_unconv,
      max(partner_support->>'eur_rate_date') AS rate_date
      FROM supporters WHERE partner_support IS NOT NULL AND partner_support->>'total_all' IS NOT NULL AND partner_support->>'total_all' ~ '^-?[0-9.]+$'`)).rows[0];
    let rate = null; if (Number(r.eur_unconv) > 0) { try { rate = (await LEGACY.cnbEurRate()).rate; } catch (e) { /* bez kurzu */ } }
    const eurCzk = Number(r.eur_czk_sum) + (rate ? Number(r.eur_unconv) * rate : 0);
    // Expanze + standardní podpora (palety + opakovačky) v Kč — z hromadných načtení
    let es = {}; try { es = (await q(`SELECT coalesce(sum(${EX_CZK}),0)::float AS exp_czk, coalesce(sum(CASE WHEN partner_support->>'std_total_czk' ~ '^-?[0-9.]+$' THEN (partner_support->>'std_total_czk')::numeric END),0)::float AS std_czk, count(*) FILTER (WHERE ${EX_CZK} IS NOT NULL OR partner_support->>'std_total_czk' ~ '^-?[0-9.]+$')::int AS n FROM supporters WHERE partner_support IS NOT NULL`)).rows[0]; } catch (e) { /* jen info */ }
    SUPPORT_STATS = { at: Date.now(), v: { czk_n: r.czk_n, czk_sum: Number(r.czk_sum), eur_n: r.eur_n, eur_sum: Number(r.eur_sum), eur_czk: eurCzk, total_czk: Number(r.czk_sum) + eurCzk, rate_date: r.rate_date, partial: Number(r.eur_unconv) > 0 && !rate, exp_czk: Number(es.exp_czk) || 0, std_czk: Number(es.std_czk) || 0, es_n: es.n || 0 } };
  } catch (e) { console.warn('[bs2] supportStats', e.message); return null; }
  return SUPPORT_STATS.v;
}
app.get('/admin/supporters', requireAdmin, wrap(async (req, res) => {
  const qs = String(req.query.q || '').trim(), status = String(req.query.status || ''), utype = String(req.query.type || '');
  const where = [], params = [];
  if (qs) { params.push('%' + qs.toLowerCase() + '%'); where.push(`(lower(email) LIKE $${params.length} OR lower(coalesce(first_name,'')) LIKE $${params.length} OR lower(coalesce(last_name,'')) LIKE $${params.length} OR lower(coalesce(nick,'')) LIKE $${params.length})`); }
  if (['invited', 'active', 'blocked'].includes(status)) { params.push(status); where.push(`status=$${params.length}`); }
  if (USER_TYPES.includes(utype)) { params.push(utype); where.push(`user_type=$${params.length}`); }
  const sql = `FROM supporters ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  const cols = readCols(req);
  const keys = await extraKeys();
  const needExtra = cols.some(c => c.startsWith('x:'));
  const total = (await q('SELECT count(*)::int AS c ' + sql, params)).rows[0].c;
  const rows = (await q(`SELECT id,email,first_name,last_name,nick,status,user_type,totp_enabled,last_login_at,activated_at,created_at,source,support_snapshot_at,partner_support->>'currency' AS support_currency, partner_support->>'position' AS legacy_position, partner_support->>'piv_total' AS piv_total, partner_support->>'piv_currency' AS piv_currency, partner_support->>'piv_total_czk' AS piv_total_czk, partner_support->>'piv_rate' AS piv_rate, partner_support->>'piv_tier_visits' AS piv_tier_visits, partner_support->>'exp_invested' AS exp_invested, partner_support->>'exp_currency' AS exp_currency, partner_support->>'exp_rate' AS exp_rate, partner_support->>'exp_limit_from' AS exp_limit_from, partner_support->>'exp_eligible' AS exp_eligible, partner_support->>'std_total' AS std_total, partner_support->>'std_currency' AS std_currency, partner_support->>'std_palety_all' AS std_palety_all, partner_support->>'std_opakovacky_all' AS std_opakovacky_all, partner_support->>'std_expanze_all' AS std_expanze_all, partner_support->'std_check'->>'ok' AS std_check_ok, partner_support->'std_check'->>'bad' AS std_check_bad, partner_support->>'std_cur_mismatch' AS std_cur_mismatch, partner_support->>'std_cur_flags' AS std_cur_flags, CASE WHEN ${EX_CZK} IS NOT NULL OR partner_support->>'std_total_czk' ~ '^-?[0-9.]+$' THEN coalesce(${EX_CZK},0) + coalesce(CASE WHEN partner_support->>'std_total_czk' ~ '^-?[0-9.]+$' THEN (partner_support->>'std_total_czk')::numeric END,0) END AS exp_std_czk, CASE WHEN partner_support->>'currency'='EUR' THEN partner_support->>'total_all_czk' ELSE partner_support->>'total_all' END AS support_czk${needExtra ? ',extra' : ''} ` + sql + " ORDER BY lower(coalesce(last_name,'')), lower(coalesce(first_name,'')), email LIMIT 500", params)).rows;
  res.send(V.adminSupporters({ admin: req.admin, rows, qstr: qs, status, utype, total, msg: req.query.msg || '', holyosUrl: HOLYOS_URL, cols, extraKeys: keys, supportStats: await supportStats() }));
}));
// Produkty = aktivní stroje z prodejního ceníku HolyOS (jen čtení; cache 5 min)
let productsCache = { at: 0, items: null };
async function loadProducts() {
  if (productsCache.items && Date.now() - productsCache.at < 5 * 60e3) return { items: productsCache.items };
  const secret = process.env.BS2_SSO_SECRET;
  if (!secret) return { error: 'Chybí BS2_SSO_SECRET.' };
  const token = jwt.sign({ aud: 'holyos-api', iss: 'bs2' }, secret, { expiresIn: '1m' });
  const r = await fetch(HOLYOS_URL + '/api/auth/bs2/products', { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return { error: 'HolyOS vrátil chybu ' + r.status + '.' };
  productsCache = { at: Date.now(), items: await r.json() };
  return { items: productsCache.items };
}
// ── Kalendář schůzek (admin) — data v HolyOS (MeetingSlot/MeetingReservation), BS2 je spravuje přes /api/auth/bs2/meetings* ──
async function holyosSvc(method, p, body) {
  const secret = process.env.BS2_SSO_SECRET; if (!secret) throw new Error('Chybí BS2_SSO_SECRET.');
  const token = jwt.sign({ aud: 'holyos-api', iss: 'bs2' }, secret, { expiresIn: '1m' });
  const r = await fetch(HOLYOS_URL + p, { method, headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || ('HolyOS vrátil chybu ' + r.status)); e.status = r.status; throw e; }
  return j;
}
// Leady z webu: seznam + detail s chováním (page_events všech sezení + user_events účtu)
const LA = require('./leads-admin');
app.get('/admin/leads', requireAdmin, wrap(async (req, res) => {
  const qs = String(req.query.q || '').trim().slice(0, 80);
  const where = qs ? "WHERE (name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1 OR source::text ILIKE $1 OR landing ILIKE $1)" : '';
  const rows = (await q(`SELECT id, kind, name, email, phone, source, landing, detail, created_at, cardinality(sids) AS sessions FROM leads ${where} ORDER BY created_at DESC LIMIT 300`, qs ? ['%' + qs + '%'] : [])).rows;
  res.send(LA.listPage(V, { admin: req.admin, holyosUrl: HOLYOS_URL, rows, leadSource, q: qs }));
}));
app.get('/admin/leads/:id(\\d+)', requireAdmin, wrap(async (req, res) => {
  const lead = (await q('SELECT * FROM leads WHERE id=$1', [req.params.id])).rows[0];
  if (!lead) return res.status(404).send(V.errorPage('Lead nenalezen', 'Tenhle lead neexistuje.', '/admin/leads'));
  const events = lead.sids && lead.sids.length ? (await q('SELECT sid, path, kind, label, meta, created_at FROM page_events WHERE sid = ANY($1) ORDER BY created_at LIMIT 4000', [lead.sids])).rows : [];
  const userEvents = lead.supporter_id ? (await q('SELECT type, path, label, created_at FROM user_events WHERE supporter_id=$1 ORDER BY created_at DESC LIMIT 300', [lead.supporter_id])).rows : [];
  const related = (await q('SELECT id, kind, created_at FROM leads WHERE id<>$1 AND ((email IS NOT NULL AND lower(email)=lower($2)) OR (phone IS NOT NULL AND phone=$3)) ORDER BY created_at DESC LIMIT 10', [lead.id, lead.email || '', lead.phone || ''])).rows;
  res.send(LA.detailPage(V, { admin: req.admin, holyosUrl: HOLYOS_URL, lead, events, userEvents, leadSource, related }));
}));
const MA = require('./meetings-admin');
app.get('/admin/meetings', requireAdmin, (req, res) => res.send(MA.meetingsPage(V, { admin: req.admin, holyosUrl: HOLYOS_URL })));
const meetApi = (fn) => wrap(async (req, res) => { try { res.json(await fn(req)); } catch (e) { res.status(e.status && e.status < 500 ? e.status : 502).json({ ok: false, error: e.message }); } });
// Dohrání dřívějších schůzek do Compounderu: jen NOVÍ zájemci (účet založen rezervací, detail.ucet='nový'), ne stávající podporovatelé
app.post('/admin/api/meetings/backfill-compounder', requireAdmin, meetApi(async (req) => {
  const rows = (await q("SELECT DISTINCT ON (lower(email)) name, email, phone, detail->>'forma' AS mode FROM leads WHERE kind='meeting' AND detail->>'ucet' = 'nový' AND email IS NOT NULL ORDER BY lower(email), created_at")).rows;
  const r = await holyosSvc('POST', '/api/auth/bs2/meeting-contacts', { contacts: rows });
  log(req.admin, 'meeting_backfill_compounder', { candidates: rows.length, ...r });
  return Object.assign({ ok: true, candidates: rows.length }, r);
}));
// Automatické uvolňování termínů (nastavení žije v HolyOS)
app.get('/admin/api/meetings/auto', requireAdmin, meetApi(async () => holyosSvc('GET', '/api/auth/bs2/meetings-auto')));
app.post('/admin/api/meetings/auto', requireAdmin, meetApi(async (req) => { const r = await holyosSvc('PUT', '/api/auth/bs2/meetings-auto', req.body || {}); log(req.admin, 'meeting_autorelease_save', { enabled: !!(r.config && r.config.enabled), created: r.created || 0 }); return r; }));
app.post('/admin/api/meetings/auto/run', requireAdmin, meetApi(async (req) => { const r = await holyosSvc('POST', '/api/auth/bs2/meetings-auto/run', {}); log(req.admin, 'meeting_autorelease_run', { created: r.created || 0 }); return r; }));
app.get('/admin/api/meetings', requireAdmin, meetApi(async (req) => ({ ok: true, slots: await holyosSvc('GET', '/api/auth/bs2/meetings?from=' + encodeURIComponent(String(req.query.from || '')) + '&to=' + encodeURIComponent(String(req.query.to || ''))) })));
app.post('/admin/api/meetings/slots', requireAdmin, meetApi(async (req) => { const r = await holyosSvc('POST', '/api/auth/bs2/meetings/slots', { slots: (req.body || {}).slots || [] }); log(req.admin, 'meeting_slots_create', { count: (r.created || []).length }); return r; }));
app.post('/admin/api/meetings/slots/:id(\\d+)/update', requireAdmin, meetApi(async (req) => holyosSvc('PATCH', '/api/auth/bs2/meetings/slots/' + req.params.id, req.body || {})));
app.post('/admin/api/meetings/slots/:id(\\d+)/delete', requireAdmin, meetApi(async (req) => holyosSvc('DELETE', '/api/auth/bs2/meetings/slots/' + req.params.id)));
app.post('/admin/api/meetings/reservations/:id(\\d+)', requireAdmin, meetApi(async (req) => { const r = await holyosSvc('PATCH', '/api/auth/bs2/meetings/reservations/' + req.params.id, { status: (req.body || {}).status }); log(req.admin, 'meeting_reservation_status', { id: +req.params.id, status: (req.body || {}).status }); return r; }));
// Obrázek produktu — proxy z HolyOS (uživatel BS2 nemá do HolyOS přístup), cache v paměti 1 h
const productImgCache = new Map(); // id → { at, buf, type }
app.get('/img/product/:id(\\d+)', wrap(async (req, res) => {
  const id = req.params.id, key = id + '|' + (req.query.v || '');
  const c = productImgCache.get(key);
  if (c && Date.now() - c.at < 3600e3) return res.set('Content-Type', c.type).set('Cache-Control', 'public, max-age=86400').send(c.buf);
  const secret = process.env.BS2_SSO_SECRET; if (!secret) return res.status(404).end();
  const token = jwt.sign({ aud: 'holyos-api', iss: 'bs2' }, secret, { expiresIn: '1m' });
  const r = await fetch(HOLYOS_URL + '/api/auth/bs2/products/' + id + '/image', { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return res.status(404).end();
  const buf = Buffer.from(await r.arrayBuffer()), type = r.headers.get('content-type') || 'image/png';
  productImgCache.set(key, { at: Date.now(), buf, type });
  res.set('Content-Type', type).set('Cache-Control', 'public, max-age=86400').send(buf);
}));
async function offeredSet() { const r = await q('SELECT holyos_item_id FROM product_offers WHERE offered'); return new Set(r.rows.map(x => x.holyos_item_id)); }
app.get('/admin/products', requireAdmin, wrap(async (req, res) => {
  if (req.query.refresh) productsCache = { at: 0, items: null };
  let out; try { out = await loadProducts(); } catch (e) { out = { error: 'Nepodařilo se načíst ceník z HolyOS: ' + e.message }; }
  const offered = await offeredSet();
  const po = new Map((await q('SELECT holyos_item_id, credit_pct, min_price_czk, min_price_eur, dc_use_pct FROM product_offers')).rows.map(r => [r.holyos_item_id, r]));
  const rows = (out.items || []).map(p => { const o = po.get(p.id) || {}; return { ...p, offered: offered.has(p.id), credit_pct: Number(o.credit_pct || 0), min_price_czk: o.min_price_czk, min_price_eur: o.min_price_eur, dc_use_pct: o.dc_use_pct }; });
  res.send(V.adminProducts({ admin: req.admin, rows, error: out.error || '', msg: req.query.msg || '', holyosUrl: HOLYOS_URL, rate: await eurRate(), services: await loadServices() }));
}));
// Jedno tlačítko Uložit u řádku: Discount Credit %, minimální cena Kč/€ a využití DC % najednou
// Jedno tlačítko Uložit na celou skupinu (např. L1 · H2): pole jsou pojmenována <pole>_<id položky>
app.post('/admin/products/save-group', requireAdmin, wrap(async (req, res) => {
  const num = (x, max) => { const t = String(x == null ? '' : x).replace(/\s/g, '').replace(',', '.'); if (t === '') return null; const n = Number(t); return isFinite(n) && n >= 0 ? (max ? Math.min(max, n) : n) : null; };
  const b = req.body, ids = [...new Set(Object.keys(b).map(k => (/^(?:credit_pct|min_czk|min_eur|dc_use_pct)_(\d+)$/.exec(k) || [])[1]).filter(Boolean))];
  for (const id of ids) {
    await q('INSERT INTO product_offers (holyos_item_id, offered, credit_pct, min_price_czk, min_price_eur, dc_use_pct, updated_at) VALUES ($1,false,$2,$3,$4,$5,now()) ON CONFLICT (holyos_item_id) DO UPDATE SET credit_pct=EXCLUDED.credit_pct, min_price_czk=EXCLUDED.min_price_czk, min_price_eur=EXCLUDED.min_price_eur, dc_use_pct=EXCLUDED.dc_use_pct, updated_at=now()',
      [id, num(b['credit_pct_' + id], 100) || 0, num(b['min_czk_' + id]), num(b['min_eur_' + id]), num(b['dc_use_pct_' + id], 100)]);
  }
  await log(req.admin, 'product_save_group', { ids });
  res.redirect('/admin/products?msg=' + encodeURIComponent('Uloženo (' + ids.length + ' ' + (ids.length === 1 ? 'produkt' : ids.length < 5 ? 'produkty' : 'produktů') + ').'));
}));
app.post('/admin/products/:id(\\d+)/save', requireAdmin, wrap(async (req, res) => {
  const num = (x, max) => { const t = String(x == null ? '' : x).replace(/\s/g, '').replace(',', '.'); if (t === '') return null; const n = Number(t); return isFinite(n) && n >= 0 ? (max ? Math.min(max, n) : n) : null; };
  const b = req.body, credit = num(b.credit_pct, 100) || 0, mc = num(b.min_czk), me = num(b.min_eur), du = num(b.dc_use_pct, 100);
  await q('INSERT INTO product_offers (holyos_item_id, offered, credit_pct, min_price_czk, min_price_eur, dc_use_pct, updated_at) VALUES ($1,false,$2,$3,$4,$5,now()) ON CONFLICT (holyos_item_id) DO UPDATE SET credit_pct=EXCLUDED.credit_pct, min_price_czk=EXCLUDED.min_price_czk, min_price_eur=EXCLUDED.min_price_eur, dc_use_pct=EXCLUDED.dc_use_pct, updated_at=now()', [req.params.id, credit, mc, me, du]);
  await log(req.admin, 'product_save', { holyos_item_id: Number(req.params.id), credit_pct: credit, min_czk: mc, min_eur: me, dc_use_pct: du });
  res.redirect('/admin/products?msg=' + encodeURIComponent('Produkt uložen.'));
}));
app.post('/admin/products/:id(\\d+)/min', requireAdmin, wrap(async (req, res) => {
  const num = (x) => { const t = String(x || '').replace(/\s/g, '').replace(',', '.'); if (t === '') return null; const n = Number(t); return isFinite(n) && n >= 0 ? n : null; };
  const mc = num(req.body.min_czk), me = num(req.body.min_eur);
  await q('INSERT INTO product_offers (holyos_item_id, offered, min_price_czk, min_price_eur, updated_at) VALUES ($1,false,$2,$3,now()) ON CONFLICT (holyos_item_id) DO UPDATE SET min_price_czk=EXCLUDED.min_price_czk, min_price_eur=EXCLUDED.min_price_eur, updated_at=now()', [req.params.id, mc, me]);
  await log(req.admin, 'product_min_price', { holyos_item_id: Number(req.params.id), min_czk: mc, min_eur: me });
  res.redirect('/admin/products?msg=' + encodeURIComponent('Minimální cena uložena.'));
}));
app.post('/admin/products/:id(\\d+)/dcuse', requireAdmin, wrap(async (req, res) => {
  const t = String(req.body.pct || '').replace(/\s/g, '').replace(',', '.');
  let pct = t === '' ? null : Number(t); if (pct != null) pct = isFinite(pct) ? Math.min(100, Math.max(0, pct)) : null;
  await q('INSERT INTO product_offers (holyos_item_id, offered, dc_use_pct, updated_at) VALUES ($1,false,$2,now()) ON CONFLICT (holyos_item_id) DO UPDATE SET dc_use_pct=EXCLUDED.dc_use_pct, updated_at=now()', [req.params.id, pct]);
  await log(req.admin, 'product_dc_use_pct', { holyos_item_id: Number(req.params.id), pct });
  res.redirect('/admin/products?msg=' + encodeURIComponent('Využití DC uloženo.'));
}));
app.post('/admin/products/:id(\\d+)/credit', requireAdmin, wrap(async (req, res) => {
  let pct = Number(String(req.body.pct || '0').replace(/\s/g, '').replace(',', '.'));
  if (!isFinite(pct) || pct < 0) pct = 0; if (pct > 100) pct = 100;
  await q('INSERT INTO product_offers (holyos_item_id, offered, credit_pct, updated_at) VALUES ($1,false,$2,now()) ON CONFLICT (holyos_item_id) DO UPDATE SET credit_pct=EXCLUDED.credit_pct, updated_at=now()', [req.params.id, pct]);
  await log(req.admin, 'product_credit_pct', { holyos_item_id: Number(req.params.id), pct });
  res.redirect('/admin/products?msg=' + encodeURIComponent('Discount Credit uložen.'));
}));
// Přepínač „Nabízet uživatelům" u stroje (id = položka ceníku HolyOS)
app.post('/admin/products/:id(\\d+)/offer', requireAdmin, wrap(async (req, res) => {
  const on = req.body.on === '1';
  await q('INSERT INTO product_offers (holyos_item_id, offered, updated_at) VALUES ($1,$2,now()) ON CONFLICT (holyos_item_id) DO UPDATE SET offered=EXCLUDED.offered, updated_at=now()', [req.params.id, on]);
  await log(req.admin, on ? 'product_offer_on' : 'product_offer_off', { holyos_item_id: Number(req.params.id) });
  res.redirect('/admin/products');
}));
app.post('/admin/services/save', requireAdmin, wrap(async (req, res) => {
  const b = req.body, out = [];
  for (const d of SERVICE_DEFAULTS) {
    const t = String(b['price_' + d.key] == null ? '' : b['price_' + d.key]).replace(/\s/g, '').replace(',', '.'), n = Number(t);
    const quote = b['quote_' + d.key] === '1' || t === '' || !isFinite(n) || n <= 0;
    const dp = Number(String(b['dc_' + d.key] || '').replace(',', '.'));
    if (d.mode === 'percent') { const pc = Number(String(b['percent_' + d.key] || '').replace(',', '.')); out.push({ key: d.key, name: String(b['name_' + d.key] || d.name).trim().slice(0, 80) || d.name, desc: String(b['desc_' + d.key] || '').trim().slice(0, 600), percent: isFinite(pc) && pc > 0 ? Math.min(100, pc) : d.percent, offered: b['offered_' + d.key] === '1' }); continue; }
    out.push({ key: d.key, name: String(b['name_' + d.key] || d.name).trim().slice(0, 80) || d.name, desc: String(b['desc_' + d.key] || '').trim().slice(0, 600), price_czk: quote ? null : n, quote, dc_use_pct: isFinite(dp) ? Math.min(100, Math.max(0, dp)) : 100, offered: b['offered_' + d.key] === '1' });
  }
  await q("INSERT INTO app_settings (key, value) VALUES ('services', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify(out)]);
  await log(req.admin, 'services_save', out);
  res.redirect('/admin/products?msg=' + encodeURIComponent('Služby uloženy.'));
}));

// Evidence pohybů žádosti o převod podpory
async function tfEvent(tid, event, actor, detail) { try { await q('INSERT INTO support_transfer_events (transfer_id, event, actor, detail) VALUES ($1,$2,$3,$4)', [tid, event, actor || null, detail || null]); } catch (e) { /* evidence není kritická */ } }
async function tfEventsFor(ids) {
  const out = {}; if (!ids.length) return out;
  (await q('SELECT * FROM support_transfer_events WHERE transfer_id = ANY($1::int[]) ORDER BY created_at, id', [ids])).rows.forEach(e => { (out[e.transfer_id] = out[e.transfer_id] || []).push(e); });
  return out;
}
// Žádost o převod podpory ze starého systému (jen uživatelé typu Stávající) — zpracovává admin ručně
app.post('/discount-credit/transfer', wrap(requireUser), wrap(async (req, res) => {
  const back = (m) => res.redirect('/discount-credit?msg=' + encodeURIComponent(m));
  if (req.user.user_type !== 'standard') return back('Převod podpory je dostupný jen pro uživatele typu Stávající.');
  if (String(req.body.confirm || '') !== '1') return back('Potvrď, že rozumíš, že je žádost závazná a nelze ji zrušit.');
  const amount = Math.round(Number(String(req.body.amount || '').replace(/\s/g, '').replace(',', '.')) * 100) / 100;
  if (!(amount > 0) || amount > 100000000) return back('Zadej částku větší než 0.');
  const cur = req.body.cur === 'EUR' ? 'EUR' : 'CZK';
  const kind = req.body.kind === 'withdrawal' ? 'withdrawal' : 'support'; // zdroj částky ve starém systému; vždy se převádí na DC
  const pending = (await q("SELECT count(*)::int AS c FROM support_transfers WHERE supporter_id=$1 AND status='pending'", [req.user.id])).rows[0].c;
  if (pending >= 5) return back('Máš už několik nevyřízených žádostí. Počkej prosím na jejich zpracování.');
  const rate = cur === 'EUR' ? await eurRate() : 1;
  const dc = Math.round(amount * rate * 100) / 100;
  const note = String(req.body.note || '').trim().slice(0, 300) || null;
  const ins = await q('INSERT INTO support_transfers (supporter_id, amount, currency, rate, dc_amount, note, kind) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [req.user.id, amount, cur, rate, dc, note, kind]);
  await tfEvent(ins.rows[0].id, 'created', req.user.nick || req.user.email, (kind === 'withdrawal' ? 'z výběru ' : 'z podpory ') + amount.toLocaleString('cs-CZ') + ' ' + (cur === 'EUR' ? '€' : 'Kč') + ' = ' + dc.toLocaleString('cs-CZ') + ' DC (kurz ' + rate + ')');
  notifyVelin('💸 Nová žádost o převod podpory', (req.user.nick || req.user.email) + ' · ' + amount.toLocaleString('cs-CZ') + ' ' + (cur === 'EUR' ? '€' : 'Kč') + ' = ' + dc.toLocaleString('cs-CZ') + ' DC', '/admin/transfers', 'transfer');
  try { await q('INSERT INTO admin_log (admin_pid, admin_name, action, detail) VALUES ($1,$2,$3,$4)', [null, req.user.nick || req.user.email, 'support_transfer_request', JSON.stringify({ id: ins.rows[0].id, supporter_id: req.user.id, kind, amount, cur, dc })]); } catch (e) { /* log není kritický */ }
  back('Žádost o převod ' + (kind === 'withdrawal' ? 'z výběru ' : 'z podpory ') + amount.toLocaleString('cs-CZ') + ' ' + (cur === 'EUR' ? '€' : 'Kč') + ' (' + dc.toLocaleString('cs-CZ') + ' DC) byla odeslána a je ve stavu zpracovává se. Dáme Ti vědět.');
}));
// Admin: Převody podpory
// ── Živá podpora (admin) ─────────────────────────────────────────────────
// 2FA správce: nastavení (QR) a ověření kódu
app.get('/admin/2fa', wrap(async (req, res) => {
  const s = readCookie(req, ADMIN_COOKIE); if (!s || s.kind !== 'admin' || !isAllowedAdmin(s)) return res.redirect('/login');
  if (!ADMIN_2FA || s.tfa) return res.redirect('/admin');
  let secret = await adminTotpSecret(s.pid); let setup = false;
  if (!secret) { secret = b32enc(crypto.randomBytes(20)); setup = true; await q("INSERT INTO app_settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", ['admin_totp_pending_' + s.pid, encSecret(secret)]); }
  const uri = 'otpauth://totp/' + encodeURIComponent('Best Series 2.0:' + (s.name || s.username || 'admin')) + '?secret=' + secret + '&issuer=' + encodeURIComponent('Best Series 2.0') + '&digits=6&period=30';
  res.send(V.admin2faPage({ setup, secret, uri, error: req.query.err ? 'Kód nesedí. Zkuste to znovu.' : '' }));
}));
app.post('/admin/2fa', wrap(async (req, res) => {
  const s = readCookie(req, ADMIN_COOKIE); if (!s || s.kind !== 'admin' || !isAllowedAdmin(s)) return res.redirect('/login');
  if (rateLimited('2fa:' + s.pid, 10, 15 * 60e3)) return res.status(429).send(V.errorPage('Příliš mnoho pokusů', 'Zkuste to za 15 minut.', '/admin/2fa'));
  let secret = await adminTotpSecret(s.pid); let pending = false;
  if (!secret) { const r = await q("SELECT value FROM app_settings WHERE key=$1", ['admin_totp_pending_' + s.pid]); secret = decSecret((r.rows[0] || {}).value); pending = true; }
  if (!secret || !totpOk(secret, req.body.code)) return res.redirect('/admin/2fa?err=1');
  if (pending) { await q("INSERT INTO app_settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", ['admin_totp_' + s.pid, encSecret(secret)]); await q("DELETE FROM app_settings WHERE key=$1", ['admin_totp_pending_' + s.pid]); await log(s, '2fa_setup', { pid: s.pid }); }
  const fresh = Object.assign({}, s, { tfa: true }); delete fresh.iat; delete fresh.exp; // jwt.sign odmítne payload s iat/exp (i undefined)
  setCookie(req, res, ADMIN_COOKIE, fresh, 12 * 3600);
  res.redirect('/admin');
}));

app.get('/admin/podpora', requireAdmin, wrap(async (req, res) => {
  const online = await supportOnline();
  const threads = (await q(`SELECT s.id, s.nick, s.first_name, s.last_name, s.email,
      (SELECT count(*)::int FROM support_messages m WHERE m.supporter_id=s.id AND m.sender='user' AND m.read_by_agent=false) AS unread,
      (SELECT max(created_at) FROM support_messages m WHERE m.supporter_id=s.id) AS last_at,
      (SELECT body FROM support_messages m WHERE m.supporter_id=s.id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_body,
      (s.support_followup_at IS NOT NULL) AS followup
    FROM supporters s WHERE EXISTS (SELECT 1 FROM support_messages m WHERE m.supporter_id=s.id) ORDER BY unread DESC, last_at DESC LIMIT 200`)).rows;
  const fu = req.query.f === '1', fuCount = threads.filter((t) => t.followup).length;
  const shown = fu ? threads.filter((t) => t.followup) : threads;
  const sid = parseInt(req.query.u, 10) || (shown[0] && shown[0].id) || null;
  let msgs = [], who = null;
  if (sid) {
    who = (await q('SELECT id, nick, first_name, last_name, email, phone, (support_followup_at IS NOT NULL) AS followup FROM supporters WHERE id=$1', [sid])).rows[0] || null;
    msgs = (await q('SELECT ' + SUP_COLS + ' FROM support_messages WHERE supporter_id=$1 ORDER BY created_at, id', [sid])).rows;
    await q("UPDATE support_messages SET read_by_agent=true WHERE supporter_id=$1 AND sender='user' AND read_by_agent=false", [sid]);
  }
  let ord = null; const oid = parseInt(req.query.order, 10);
  if (sid && Number.isFinite(oid)) ord = (await q('SELECT id, product_name FROM orders WHERE id=$1 AND supporter_id=$2', [oid, sid])).rows[0] || null;
  res.send(V.adminSupport({ admin: req.admin, online, threads: shown, fu, fuCount, who, msgs, holyosUrl: HOLYOS_URL, msg: req.query.msg || '', agents: await supportAgents(), agent: await supportAgent(), order: ord }));
}));
app.post('/admin/podpora/agents', requireAdmin, wrap(async (req, res) => {
  const b = req.body || {}; let agents = await supportAgents();
  if (b.add) { const n = String(b.add).trim().slice(0, 60); if (n && !agents.some(a => a.name === n)) agents.push({ name: n }); }
  if (b.remove) agents = agents.filter(a => a.name !== String(b.remove));
  await q("INSERT INTO app_settings (key,value) VALUES ('support_agents',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify(agents)]);
  if (b.current !== undefined) await q("INSERT INTO app_settings (key,value) VALUES ('support_agent',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [String(b.current || '').slice(0, 60)]);
  res.redirect('/admin/podpora?msg=' + encodeURIComponent('Profily podpory uloženy.'));
}));
app.post('/admin/podpora/online', requireAdmin, wrap(async (req, res) => {
  const on = String((req.body || {}).online) === '1';
  if (on && (req.body || {}).agent !== undefined) await q("INSERT INTO app_settings (key,value) VALUES ('support_agent',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [String(req.body.agent || '').slice(0, 60)]);
  await q("INSERT INTO app_settings (key,value) VALUES ('support_online',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [on ? '1' : '0']);
  await log(req.admin, 'support_online', { online: on });
  res.redirect('/admin/podpora?msg=' + encodeURIComponent(on ? 'Podpora je ONLINE — uživatelé mohou psát.' : 'Podpora je OFFLINE.'));
}));
// Odeslání zprávy podpory uživateli (společné pro web admin i Velín): uloží zprávu + e-mail, když uživatel není online
async function agentSend(sid, body, oidIn, f, fallbackName) {
  let row = null;
  // Zpráva k objednávce (tlačítko Chat v Objednávkách): ověř, že objednávka patří uživateli, a předřaď číslo objednávky
  let ord = null;
  if (Number.isFinite(oidIn)) ord = (await q('SELECT id, product_name FROM orders WHERE id=$1 AND supporter_id=$2', [oidIn, sid])).rows[0] || null;
  const bodyOut = ord && body ? 'K objednávce č. ' + ord.id + ' (' + ord.product_name + '): ' + body : body;
  if (bodyOut || f) row = (await q('INSERT INTO support_messages (supporter_id, sender, agent_name, body, read_by_agent, file_name, file_type, file_size, file_data, order_id) VALUES ($1,$2,$3,$4,true,$5,$6,$7,$8,$9) RETURNING ' + SUP_COLS, [sid, 'agent', (await supportAgent()) || fallbackName || 'Podpora', bodyOut || (f ? '📎 ' + f.originalname : ''), f ? f.originalname.slice(0, 200) : null, f ? f.mimetype : null, f ? f.size : null, f ? f.buffer : null, ord ? ord.id : null])).rows[0];
  // E-mail uživateli o nové zprávě v chatu — vždy, když není právě online na webu (nejvýš 1× za 10 min na uživatele, ať se nespamuje)
  if (row) {
    try {
      const online = ST.isOnline(sid);
      const recent = (await q("SELECT count(*)::int AS c FROM support_messages WHERE supporter_id=$1 AND sender='agent' AND created_at > now() - interval '10 minutes' AND id<>$2", [sid, row.id])).rows[0].c;
      const u = (await q('SELECT email, first_name FROM supporters WHERE id=$1', [sid])).rows[0];
      if (!online && !recent && u && u.email) {
        const hello = u.first_name ? 'Dobrý den ' + u.first_name + ',' : 'Dobrý den,';
        sendBs2Mail({ to: u.email, subject: ord ? 'Nová zpráva k objednávce č. ' + ord.id + ' — Best Series 2.0' : 'Nová zpráva z podpory — Best Series 2.0', link: PUBLIC_URL + '/podpora', linkLabel: 'Otevřít chat',
          body: hello + '\n\n' + (ord ? 'máte novou zprávu v chatu, která se týká vaší objednávky č. ' + ord.id + ' (' + ord.product_name + ').' : 'máte novou zprávu z podpory Best Series 2.0.') + '\n\nPřihlaste se do aplikace a odpovězte v chatu.\n\nBest Series s.r.o.' })
          .catch((e) => console.warn('[bs2] chat mail:', e.message));
      }
    } catch (e) { console.warn('[bs2] chat mail:', e.message); }
  }
  return row;
}
app.post('/admin/podpora/:id(\\d+)/send', requireAdmin, supUpload.single('file'), wrap(async (req, res) => {
  const sid = parseInt(req.params.id, 10); const body = String((req.body || {}).body || '').trim().slice(0, 4000);
  const chk = checkedFile(req.file || null); if (!chk.ok) return res.status(400).json({ error: chk.error }); const f = chk.f;
  const row = await agentSend(sid, body, parseInt((req.body || {}).order_id, 10), f, req.admin.name);
  if ((req.headers.accept || '').includes('application/json')) return res.json({ ok: true, msg: row });
  res.redirect('/admin/podpora?u=' + sid);
}));

// ── Servisní API podpory pro Velín (volá jen HolyOS; Bearer JWT podepsaný BS2_SSO_SECRET, aud 'bs2-api', iss 'holyos') ──
function requireSvc(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!SSO_SECRET || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { req.svc = jwt.verify(m[1], SSO_SECRET, { audience: 'bs2-api', issuer: 'holyos' }); next(); } catch (e) { res.status(401).json({ error: 'Neplatný token' }); }
}
app.get('/api/svc/support/threads', requireSvc, wrap(async (req, res) => {
  const threads = (await q(`SELECT s.id, s.nick, s.first_name, s.last_name, s.email,
      (SELECT count(*)::int FROM support_messages m WHERE m.supporter_id=s.id AND m.sender='user' AND m.read_by_agent=false) AS unread,
      (SELECT max(created_at) FROM support_messages m WHERE m.supporter_id=s.id) AS last_at,
      (SELECT body FROM support_messages m WHERE m.supporter_id=s.id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_body,
      (SELECT sender FROM support_messages m WHERE m.supporter_id=s.id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_sender,
      (s.support_followup_at IS NOT NULL) AS followup
    FROM supporters s WHERE EXISTS (SELECT 1 FROM support_messages m WHERE m.supporter_id=s.id) ORDER BY last_at DESC NULLS LAST LIMIT 200`)).rows;
  threads.forEach((t) => { t.online = ST.isOnline(t.id); }); // je zákazník právě na webu (ping do 90 s)
  // Právě přihlášení na webu, kteří ještě nikdy nepsali – aby jim šlo napsat první (filtr „Online" ve Velínu)
  try {
    const have = new Set(threads.map((t) => t.id)); const ids = ST.onlineIds().map(Number).filter((n) => Number.isInteger(n) && !have.has(n));
    if (ids.length) (await q('SELECT id, nick, first_name, last_name, email FROM supporters WHERE id = ANY($1::int[])', [ids])).rows.forEach((u) => threads.push({ id: u.id, nick: u.nick, first_name: u.first_name, last_name: u.last_name, email: u.email, unread: 0, last_at: null, last_body: null, last_sender: null, followup: false, online: true }));
  } catch (e) { /* online bez vlákna je jen bonus */ }
  // Kde právě je (stránka, od kdy, zařízení) – pro „Na stránce" ve Velínu
  threads.forEach((t) => { if (t.online) { const p = ST.presenceOf(t.id); if (p) { t.page_path = p.path; t.page_since = p.since ? new Date(p.since).toISOString() : null; t.device = p.device; } } });
  res.set('Cache-Control', 'no-store').json({ online: await supportOnline(), agent: await supportAgent(), agents: await supportAgents(), threads });
}));
app.get('/api/svc/support/threads/:id(\\d+)', requireSvc, wrap(async (req, res) => {
  const sid = parseInt(req.params.id, 10); const after = parseInt(req.query.after, 10);
  const who = (await q('SELECT id, nick, first_name, last_name, email, phone, created_at FROM supporters WHERE id=$1', [sid])).rows[0];
  if (!who) return res.status(404).json({ error: 'Uživatel neexistuje' });
  const msgs = Number.isFinite(after)
    ? (await q('SELECT ' + SUP_COLS + ' FROM support_messages WHERE supporter_id=$1 AND id>$2 ORDER BY id', [sid, after])).rows
    : (await q('SELECT ' + SUP_COLS + ' FROM (SELECT ' + SUP_COLS + ' FROM support_messages WHERE supporter_id=$1 ORDER BY id DESC LIMIT 200) t ORDER BY id', [sid])).rows;
  await q("UPDATE support_messages SET read_by_agent=true WHERE supporter_id=$1 AND sender='user' AND read_by_agent=false", [sid]);
  const orders = Number(((await q('SELECT count(*)::int AS c FROM orders WHERE supporter_id=$1', [sid])).rows[0] || {}).c || 0);
  const followup = !!((await q('SELECT support_followup_at FROM supporters WHERE id=$1', [sid])).rows[0] || {}).support_followup_at;
  res.set('Cache-Control', 'no-store').json({ who, msgs, orders, followup, online: ST.isOnline(sid), supportOnline: await supportOnline(), agent: await supportAgent() });
}));
app.post('/api/svc/support/threads/:id(\\d+)/send', requireSvc, wrap(async (req, res) => {
  const sid = parseInt(req.params.id, 10); const body = String((req.body || {}).body || '').trim().slice(0, 4000);
  if (!body) return res.status(400).json({ error: 'Prázdná zpráva' });
  const row = await agentSend(sid, body, parseInt((req.body || {}).order_id, 10), null, req.svc.name);
  res.json({ ok: true, msg: row });
}));
app.post('/api/svc/support/threads/:id(\\d+)/followup', requireSvc, wrap(async (req, res) => {
  const sid = parseInt(req.params.id, 10); const on = !!(req.body || {}).on;
  await q('UPDATE supporters SET support_followup_at = ' + (on ? 'now()' : 'NULL') + ' WHERE id=$1', [sid]);
  res.json({ ok: true, followup: on });
}));
app.post('/api/svc/support/online', requireSvc, wrap(async (req, res) => {
  const on = !!(req.body || {}).online;
  if (on && (req.body || {}).agent !== undefined) await q("INSERT INTO app_settings (key,value) VALUES ('support_agent',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [String(req.body.agent || '').slice(0, 60)]);
  await q("INSERT INTO app_settings (key,value) VALUES ('support_online',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [on ? '1' : '0']);
  await log({ pid: null, name: req.svc.name || 'Velín' }, 'support_online', { online: on, via: 'velin' });
  res.json({ ok: true, online: on });
}));
app.get('/api/svc/support/file/:id(\\d+)', requireSvc, wrap(async (req, res) => {
  const r = (await q('SELECT file_name, file_type, file_data FROM support_messages WHERE id=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!r || !r.file_data) return res.status(404).end();
  res.set('Content-Type', r.file_type || 'application/octet-stream').set('Cache-Control', 'private, max-age=3600').send(r.file_data);
}));
app.post('/admin/podpora/:id(\\d+)/followup', requireAdmin, wrap(async (req, res) => {
  const on = !!(req.body && (req.body.on === true || req.body.on === '1' || req.body.on === 1 || req.body.on === 'true'));
  await q('UPDATE supporters SET support_followup_at = ' + (on ? 'now()' : 'NULL') + ' WHERE id=$1', [parseInt(req.params.id, 10)]);
  res.json({ ok: true, followup: on });
}));
app.get('/admin/podpora/poll', requireAdmin, wrap(async (req, res) => {
  const unread = Number(((await q("SELECT count(*)::int AS c FROM support_messages WHERE sender='user' AND read_by_agent=false")).rows[0] || {}).c || 0);
  const sid = parseInt(req.query.u, 10) || 0; const after = parseInt(req.query.after, 10); let msgs = [];
  if (sid && Number.isFinite(after)) { msgs = (await q('SELECT ' + SUP_COLS + ' FROM support_messages WHERE supporter_id=$1 AND id>$2 ORDER BY id', [sid, after])).rows; if (msgs.length) await q("UPDATE support_messages SET read_by_agent=true WHERE supporter_id=$1 AND sender='user'", [sid]); }
  res.set('Cache-Control', 'no-store').json({ unread, msgs });
}));

// ── Výběry: kontrola údajů ze starého portálu před prvním výběrem ──
const VYB_CHECK = require('./vybery-check')(app, { q, wrap, requireUser, requireAdmin, V, log, notifyVelin });
const VYR = require('./vyrovnavaci')(app, { q, wrap, requireAdmin, V, log }); // vyrovnávací účet (krizový režim výplat)
require('./navstevnost')(app, { q, wrap, requireAdmin, requireUser, V, log, holyosFetch, HOLYOS_URL }); // Admin → Návštěvnost kiosků (praní/den ze SIS)
// ── Rozesílky (hromadné e-maily přes Amazon SES) + odhlášení z rozesílek ──
require('./mailing')(app, { q, requireAdmin, wrap, V, PUBLIC_URL, HOLYOS_URL, SSO_SECRET, log, upload, esc: (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) });

// ── Podněty na vylepšení ──────────────────────────────────────────────
app.post('/api/suggestion', wrap(async (req, res) => {
  const s = readCookie(req, USER_COOKIE);
  if (!s || s.kind !== 'user') return res.status(401).json({ error: 'Přihlas se prosím.' });
  const text = String((req.body || {}).text || '').trim();
  if (text.length < 3) return res.status(400).json({ error: 'Napiš prosím alespoň pár slov.' });
  if (text.length > 3000) return res.status(400).json({ error: 'Text je příliš dlouhý (max. 3000 znaků).' });
  if (rateLimited('sug:' + s.sid, 10, 60 * 60e3)) return res.status(429).json({ error: 'Příliš mnoho podnětů za hodinu. Zkus to později.' });
  const page = String((req.body || {}).page || '').slice(0, 200) || null;
  const r = await q('INSERT INTO suggestions (supporter_id, body, page, device) VALUES ($1,$2,$3,$4) RETURNING id', [s.sid, text, page, ST.deviceOf(req.get('user-agent'))]);
  ST.track(req, s.sid, 'suggestion', { path: page, label: text.slice(0, 80) });
  await log({ name: s.nick || String(s.sid) }, 'suggestion_new', { id: r.rows[0].id, supporter_id: s.sid });
  res.json({ ok: true });
}));
app.get('/admin/suggestions', requireAdmin, wrap(async (req, res) => {
  const status = ['new', 'done', 'dismissed'].includes(req.query.status) ? req.query.status : '';
  const rows = (await q(`SELECT g.*, s.email, s.nick, s.first_name, s.last_name FROM suggestions g LEFT JOIN supporters s ON s.id=g.supporter_id ${status ? 'WHERE g.status=$1' : ''} ORDER BY (g.status='new') DESC, g.created_at DESC LIMIT 500`, status ? [status] : [])).rows;
  const counts = Object.fromEntries((await q('SELECT status, count(*)::int n FROM suggestions GROUP BY status')).rows.map(r => [r.status, r.n]));
  res.send(V.adminSuggestions({ admin: req.admin, rows, status, counts, msg: req.query.msg || '', holyosUrl: HOLYOS_URL }));
}));
app.post('/admin/suggestions/:id(\\d+)/status', requireAdmin, wrap(async (req, res) => {
  const st = ['new', 'done', 'dismissed'].includes(req.body.status) ? req.body.status : null;
  if (!st) return res.redirect('/admin/suggestions');
  await q('UPDATE suggestions SET status=$2, admin_note=$3, handled_at=CASE WHEN $2=\'new\' THEN NULL ELSE now() END, handled_by=CASE WHEN $2=\'new\' THEN NULL ELSE $4 END WHERE id=$1', [parseInt(req.params.id, 10), st, String(req.body.admin_note || '').trim().slice(0, 1000) || null, req.admin.name || req.admin.username || 'admin']);
  res.redirect('/admin/suggestions' + (req.body.back ? '?status=' + encodeURIComponent(req.body.back) : '') + (req.body.back ? '&' : '?') + 'msg=' + encodeURIComponent('Uloženo.'));
}));
app.post('/admin/suggestions/:id(\\d+)/delete', requireAdmin, wrap(async (req, res) => {
  await q('DELETE FROM suggestions WHERE id=$1', [parseInt(req.params.id, 10)]);
  res.redirect('/admin/suggestions?msg=' + encodeURIComponent('Podnět smazán.'));
}));
app.get('/admin/stats/live', requireAdmin, (req, res) => res.send(V.adminLive({ admin: req.admin, holyosUrl: HOLYOS_URL })));
app.get('/admin/stats/live.json', requireAdmin, wrap(async (req, res) => { res.set('Cache-Control', 'no-store'); res.json(await ST.loadLive(req.query.since)); }));
app.get('/admin/stats', requireAdmin, wrap(async (req, res) => {
  const days = req.query.days === 'all' ? 3650 : Math.max(1, Math.min(parseInt(req.query.days, 10) || 30, 3650));
  res.send(V.adminStats({ admin: req.admin, data: await ST.loadOverview(days), days, holyosUrl: HOLYOS_URL }));
}));
app.get('/admin/stats/user/:id(\\d+)', requireAdmin, wrap(async (req, res) => {
  const days = req.query.days === 'all' ? 3650 : Math.max(1, Math.min(parseInt(req.query.days, 10) || 90, 3650));
  const data = await ST.loadUser(Number(req.params.id), days);
  if (!data) return res.status(404).send(V.errorPage('Uživatel nenalezen', 'Takový uživatel neexistuje.', '/admin/stats'));
  res.send(V.adminStatsUser({ admin: req.admin, data, days, holyosUrl: HOLYOS_URL }));
}));
// Výběry — admin sekce zatím jako zástupná stránka (funkce se připravuje)
// Sdílený filtr tabulek (kopie js/column-filters.js z HolyOS) — standardní filtry a řazení
app.get('/column-filters.js', (req, res) => {
  try { res.type('application/javascript').set('Cache-Control', 'public, max-age=3600').send(require('fs').readFileSync(require('path').join(__dirname, 'column-filters.js'), 'utf8')); }
  catch (e) { res.status(404).type('application/javascript').send('/* column-filters.js nenalezen */'); }
});
// BIC k IBAN (pro SEPA QR u zahraničních účtů) — openiban.com, s pamětí; při chybě vrací prázdno
const BIC_CACHE = new Map();
app.get('/admin/vybery/bic', requireAdmin, async (req, res) => {
  const iban = String(req.query.iban || '').replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return res.json({ bic: '' });
  if (BIC_CACHE.has(iban)) return res.json({ bic: BIC_CACHE.get(iban) });
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 5000);
    const r = await fetch('https://openiban.com/validate/' + iban + '?getBIC=true&validateBankCode=true', { signal: ctl.signal }); clearTimeout(t);
    const j = await r.json(); const bic = String((j && j.bankData && j.bankData.bic) || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (bic) BIC_CACHE.set(iban, bic);
    res.json({ bic });
  } catch (e) { res.json({ bic: '' }); }
});
const VYBERY_PAY_SQL =`SELECT w.*, s.mig_status, s.email, s.nick, s.first_name, s.last_name, to_char(w.requested_at AT TIME ZONE 'Europe/Prague','YYYY-MM') AS req_month, to_char(w.paid_at AT TIME ZONE 'Europe/Prague','YYYY-MM') AS paid_month, s.partner_support->>'std_total' AS st_total, s.partner_support->>'std_expanze_all' AS ex_total, s.partner_support->>'std_currency' AS st_cur, s.partner_support->>'ov_exrate' AS ov_exrate, partner_support->>'ov_minvis' AS ov_minvis, (SELECT pv.avg_visits FROM vybery_periods pv WHERE pv.period = to_char((w.requested_at AT TIME ZONE 'Europe/Prague') - interval '1 month','YYYY-MM')) AS per_avg, coalesce(nullif(s.partner_support->>'ov_pos',''), nullif(s.partner_support->>'position',''), nullif(s.mig_position,'')) AS pos, (SELECT coalesce(sum(coalesce(w2.paid_amount, w2.amount)),0) FROM withdrawal_requests w2 WHERE w2.supporter_id = w.supporter_id AND w2.status = 'paid' AND w2.currency = w.currency) AS paid_sum FROM withdrawal_requests w JOIN supporters s ON s.id = w.supporter_id`;
async function vyberyPayoutRows(tab, m) {
  const curM = (await q(`SELECT to_char(now() AT TIME ZONE 'Europe/Prague','YYYY-MM') AS m`)).rows[0].m;
  const month = /^\d{4}(-\d{2})?$/.test(m || '') ? m : (m === 'all' ? 'all' : (tab === 'vyplata' ? curM : 'all'));
  let rows;
  if (tab === 'vyplata') rows = (await q(`${VYBERY_PAY_SQL} WHERE w.status='requested' ${month === 'all' ? '' : `AND to_char(w.requested_at AT TIME ZONE 'Europe/Prague','YYYY-MM') LIKE '${month}%'`} ORDER BY w.requested_at, w.id LIMIT 2000`)).rows;
  else if (tab === 'zadosti') rows = (await q(`${VYBERY_PAY_SQL} WHERE w.status='requested' ${month === 'all' ? '' : `AND to_char(w.requested_at AT TIME ZONE 'Europe/Prague','YYYY-MM') LIKE '${month}%'`} ORDER BY w.requested_at ASC, w.id ASC LIMIT 5000`)).rows;
  else rows = (await q(`${VYBERY_PAY_SQL} WHERE w.status IN ('paid','rejected') ${month === 'all' ? '' : `AND to_char(coalesce(w.paid_at, w.decided_at) AT TIME ZONE 'Europe/Prague','YYYY-MM') LIKE '${month}%'`} ORDER BY coalesce(w.paid_at, w.decided_at) DESC, w.id DESC LIMIT 2000`)).rows;
  return { rows, month, curM };
}
// Koeficient K: plná výplata při V = 1 pro každé ø (1,0–10,0) z reálných podporovatelů, kteří prošli kontrolou (účty v Kč)
async function koefCurve() {
  const us = (await q(`SELECT s.id, s.mig_position, partner_support->>'std_currency' AS std_currency, partner_support->>'std_total' AS std_total, partner_support->>'std_expanze_all' AS std_expanze_all, partner_support->>'exp_invested' AS exp_invested,
      partner_support->>'position' AS legacy_position, partner_support->>'ov_exrate' AS ov_exrate, partner_support->>'ov_minvis' AS ov_minvis, partner_support->>'ov_pos' AS ov_pos
      FROM supporters s WHERE s.mig_status IN ('ok','reviewed') LIMIT 5000`)).rows.filter((u) => u.std_currency !== 'EUR');
  const curve = [];
  for (let i = 0; i < 91; i++) { const a = Math.round((1 + i / 10) * 10) / 10; let sum = 0; us.forEach((u) => { const pp = V.provizeVyplaty(u, { period: '2026-01', avgVisits: a }); if (pp && pp.total != null && isFinite(pp.total)) sum += pp.total; }); curve.push({ a, S: Math.round(sum) }); }
  return { curve, nUsers: us.length };
}
app.get('/admin/koeficient-k-zaklad.xlsx', requireAdmin, wrap(async (req, res) => {
  const { buildKoefBaseWorkbook } = require('./koef-xlsx');
  const XLSX = require('xlsx');
  const mx = Number(String(req.query.mx || '48').replace(',', '.')); 
  const wb = buildKoefBaseWorkbook(isFinite(mx) && mx > 0 ? mx : 48);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="koeficient-k-zaklad-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}));
app.get('/admin/koeficient-k.xlsx', requireAdmin, wrap(async (req, res) => {
  const { buildKoefWorkbook } = require('./koef-xlsx');
  const XLSX = require('xlsx');
  const n = (v, d) => { const x = Number(String(v == null ? '' : v).replace(/\s/g, '').replace(',', '.')); return isFinite(x) && x > 0 ? x : d; };
  const { curve } = await koefCurve();
  const wb = buildKoefWorkbook(curve, { cap: n(req.query.cap, 1000000), ref: n(req.query.ref, 4.2), s: n(req.query.s, ''), mx: n(req.query.mx, 48), min: n(req.query.min, 0.3) });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="koeficient-k-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}));
app.get('/admin/vybery', requireAdmin, wrap(async (req, res, next) => {
  const tab = ['vyplata', 'vyplaceno', 'zadosti', 'schvaleni', 'koeficient'].includes(req.query.tab) ? req.query.tab : 'seznam';
  const pendingCount = (await q(`SELECT count(*)::int AS n FROM withdrawal_requests WHERE status='requested'`)).rows[0].n;
  req.vyberyPending = pendingCount;
  try { req.vyberyPaid = (await q(`SELECT count(*)::int AS n FROM withdrawal_requests WHERE status='paid'`)).rows[0].n; } catch (e) { req.vyberyPaid = 0; }
  try { const c = (await q(`SELECT count(*) FILTER (WHERE mig_status='mismatch')::int AS mig, count(*) FILTER (WHERE mig_status IN ('ok','reviewed'))::int AS ok FROM supporters`)).rows[0]; req.vyberyMig = c.mig; req.vyberyOk = c.ok; } catch (e) { req.vyberyMig = 0; req.vyberyOk = 0; }
  if (tab === 'seznam' || tab === 'schvaleni') return next();
  // Záložka Koeficient K: plná výplata při V = 1 pro každé ø (1,0–10,0) z reálných podporovatelů, kteří prošli kontrolou (účty v Kč)
  if (tab === 'koeficient') {
    const { curve, nUsers } = await koefCurve();
    return res.send(V.adminVyberyKoef({ admin: req.admin, curve, nUsers, pendingCount, migCount: req.vyberyMig || 0, okCount: req.vyberyOk || 0, paidCount: req.vyberyPaid || 0 }));
  }
  const { rows, month, curM } = await vyberyPayoutRows(tab, req.query.m);
  const sums = {}; rows.forEach((r) => { const v = Number(tab === 'vyplaceno' && r.status === 'paid' ? (r.paid_amount != null ? r.paid_amount : r.amount) : r.amount); if (tab === 'vyplaceno' && r.status !== 'paid') return; sums[r.currency] = (sums[r.currency] || 0) + v; });
  const olderPending = tab === 'vyplata' && month === curM ? (await q(`SELECT count(*)::int AS n FROM withdrawal_requests WHERE status='requested' AND to_char(requested_at AT TIME ZONE 'Europe/Prague','YYYY-MM') <> $1`, [curM])).rows[0].n : 0;
  let period = null, periodRow = null;
  if (tab === 'vyplata') {
    period = (await q(`SELECT to_char((now() AT TIME ZONE 'Europe/Prague') - interval '1 month', 'YYYY-MM') AS p`)).rows[0].p;
    periodRow = (await q(`SELECT * FROM vybery_periods WHERE period=$1`, [period])).rows[0] || null;
  }
  // Uživatelé, kteří vyplnili kontrolu a sedí se systémem / byli ručně ověřeni → možno vyplácet
  let verified = [];
  if (tab === 'vyplata') {
    try { await VYB_CHECK.recheckStale(false); } catch (e) { /* přepočet nevadí */ }
    verified = (await q(`SELECT s.id, s.email, s.nick, s.first_name, s.last_name, s.mig_status, s.mig_at, s.mig_reviewed_by, s.mig_reviewed_at, s.mig_position, s.payout_pct,
      partner_support->>'std_currency' AS std_currency, partner_support->>'std_mixed' AS std_mixed, partner_support->>'std_total' AS std_total, partner_support->>'std_expanze_all' AS std_expanze_all, partner_support->>'exp_invested' AS exp_invested,
      partner_support->>'exp_rate' AS exp_rate, partner_support->>'exp_limit_from' AS exp_limit_from, partner_support->>'piv_total' AS piv_total, partner_support->>'piv_currency' AS piv_currency, partner_support->>'piv_rate' AS piv_rate, partner_support->>'piv_tier_visits' AS piv_tier_visits, partner_support->>'position' AS legacy_position, partner_support->>'ov_exrate' AS ov_exrate, partner_support->>'ov_minvis' AS ov_minvis, partner_support->>'ov_exrate_by' AS ov_exrate_by, partner_support->>'ov_exrate_at' AS ov_exrate_at, partner_support->>'ov_st' AS ov_st, partner_support->>'ov_ex' AS ov_ex, partner_support->>'ov_pos' AS ov_pos, partner_support->>'man_checked' AS man_checked, partner_support->>'man_note' AS man_note,
      (SELECT count(*)::int FROM withdrawal_requests w WHERE w.supporter_id = s.id AND w.status = 'requested') AS pending
      FROM supporters s WHERE s.mig_status IN ('ok','reviewed') ORDER BY coalesce(s.mig_reviewed_at, s.mig_at) DESC LIMIT 2000`)).rows;
    try { const bm = await VYR.balances(verified.map((v) => v.id)); verified.forEach((v) => { v.balance = bm.get(v.id) || {}; }); } catch (e) { /* tabulka ještě není */ }
  }
  let booked = 0; if (tab === 'vyplata' && period) { try { booked = await VYR.bookedPeriod(period); } catch (e) { /* tabulka ještě není */ } }
  res.send(V.adminVyberyPayouts({ paidCount: req.vyberyPaid || 0, migCount: req.vyberyMig || 0, okCount: req.vyberyOk || 0, verified, booked, vyr: { pct: VYR.DEFAULT_PCT, rate: VYR.RATE_PA }, period, periodRow, admin: req.admin, tab, rows, month, curM, sums, olderPending, pendingCount, msg: String(req.query.msg || '').slice(0, 200), holyosUrl: HOLYOS_URL }));
}));
// Ruční hodnoty ST/EX u účtu (přežijí nové načtení z portálu) + označení „skontrolováno“
app.post('/admin/vybery/override/:id(\\d+)', requireAdmin, wrap(async (req, res) => {
  const b = req.body || {}; const id = Number(req.params.id);
  const sp = (await q(`SELECT id,email,partner_support AS p FROM supporters WHERE id=$1`, [id])).rows[0];
  if (!sp) return res.status(404).json({ ok: false, error: 'Uživatel nenalezen' });
  const who = String((req.admin && (req.admin.email || req.admin.name || req.admin.username)) || 'admin').slice(0, 80);
  const num = (v) => { if (v == null || v === '') return null; const x = Number(String(v).replace(/\s/g, '').replace(',', '.')); return isFinite(x) ? Math.round(x * 100) / 100 : null; };
  if (b.clear) {
    await q(`UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) - 'ov_ex' - 'ov_st' - 'ov_cur' - 'ov_rate' - 'ov_by' - 'ov_at' - 'ov_pos' WHERE id=$1`, [id]);
    let reread = false;
    try { const r = await LEGACY.fetchLegacyStandard(sp.email); if (r.ok) { await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [id, JSON.stringify({ ...r.data, ex_v: 8, ex_checked_at: new Date().toISOString() })]); reread = true; } } catch (e) { /* bez znovunačtení */ }
    await log(req.admin, 'vybery_override_clear', { id, reread });
    return res.json({ ok: true, reread });
  }
  const patch = {};
  if (b.exrate !== undefined) { // ruční % zhodnocení expanze (p.m.); prázdné = zpět na automatické pásmo
    if (b.exrate === '' || b.exrate === null) {
      await q(`UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) - 'ov_exrate' - 'ov_exrate_by' - 'ov_exrate_at' WHERE id=$1`, [id]);
      await log(req.admin, 'vybery_exrate_clear', { id });
      if (b.minvis === undefined && b.ex == null && b.st == null && b.pos === undefined && b.checked === undefined && b.note === undefined) return res.json({ ok: true });
    } else {
      const x = num(b.exrate);
      if (x == null || x < 0 || x > 20) return res.status(400).json({ ok: false, error: 'Zadejte % zhodnocení expanze p.m. (0 – 20).' });
      patch.ov_exrate = x; patch.ov_exrate_by = who; patch.ov_exrate_at = new Date().toISOString();
      await log(req.admin, 'vybery_exrate', { id, rate: x });
    }
  }
  if (b.minvis !== undefined) { // ruční min. ø návštěvnost pro expanzi; prázdné = zpět na tabulku podle objemu
    if (b.minvis === '' || b.minvis === null) {
      await q(`UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) - 'ov_minvis' - 'ov_minvis_by' - 'ov_minvis_at' WHERE id=$1`, [id]);
      await log(req.admin, 'vybery_minvis_clear', { id });
      if (b.exrate === undefined && b.ex == null && b.st == null && b.pos === undefined && b.checked === undefined && b.note === undefined) return res.json({ ok: true });
    } else {
      const x = num(b.minvis);
      if (x == null || x < 0 || x > 20) return res.status(400).json({ ok: false, error: 'Zadejte min. ø návštěvnost (0 – 20), např. 3,6.' });
      patch.ov_minvis = x; patch.ov_minvis_by = who; patch.ov_minvis_at = new Date().toISOString();
      await log(req.admin, 'vybery_minvis', { id, min: x });
    }
  }
  if (b.ex != null || b.st != null) {
    const ex = num(b.ex), st = num(b.st);
    if (ex == null || st == null || ex < 0 || st < 0) return res.status(400).json({ ok: false, error: 'Zadejte EX i ST podporu (čísla).' });
    const cur = b.cur === 'EUR' ? 'EUR' : 'CZK';
    let rate = null;
    if (cur === 'EUR') { rate = Number(sp.p && sp.p.std_eur_rate) || null; if (!rate) { try { rate = (await LEGACY.cnbEurRate()).rate; } catch (e) { /* níž */ } } if (!rate) return res.status(400).json({ ok: false, error: 'Kurz ČNB není dostupný, zkuste to za chvíli.' }); }
    Object.assign(patch, { ov_ex: ex, ov_st: st, ov_cur: cur, ov_rate: rate, ov_by: who, ov_at: new Date().toISOString() });
  }
  if (b.pos !== undefined) {
    const P = String(b.pos || '').trim();
    if (P && !['Partner', 'VIP', 'VIP 2'].includes(P)) return res.status(400).json({ ok: false, error: 'Neplatná pozice.' });
    if (P) { patch.ov_pos = P; patch.position = P; }
    else { await q(`UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) - 'ov_pos' WHERE id=$1`, [id]); if (!Object.keys(patch).length && b.checked === undefined && b.note === undefined) return res.json({ ok: true }); }
  }
  if (b.checked !== undefined) { patch.man_checked = b.checked ? 'true' : 'false'; if (b.checked) { patch.man_checked_at = new Date().toISOString(); patch.man_checked_by = who; } }
  if (b.note !== undefined) patch.man_note = String(b.note || '').slice(0, 300);
  if (!Object.keys(patch).length) return res.json({ ok: true });
  await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [id, JSON.stringify(patch)]);
  await log(req.admin, 'vybery_override', { id, ov: patch.ov_st != null, checked: patch.man_checked || null });
  res.json({ ok: true });
}));
app.post('/admin/vybery/period', requireAdmin, wrap(async (req, res) => {
  const period = String(req.body.period || '');
  const avg = Number(String(req.body.avg_visits || '').replace(/\s/g, '').replace(',', '.'));
  if (!/^\d{4}-\d{2}$/.test(period) || !isFinite(avg) || avg < 0 || avg > 1000) return res.redirect('/admin/vybery?tab=vyplata&msg=' + encodeURIComponent('Zadejte platnou průměrnou návštěvnost.'));
  const who = String((req.admin && (req.admin.email || req.admin.name || req.admin.username)) || 'admin').slice(0, 80);
  await q(`INSERT INTO vybery_periods (period, avg_visits, updated_by) VALUES ($1,$2,$3) ON CONFLICT (period) DO UPDATE SET avg_visits=EXCLUDED.avg_visits, updated_at=now(), updated_by=EXCLUDED.updated_by`, [period, Math.round(avg * 100) / 100, who]);
  await log(req.admin, 'vybery_period', { period, avg });
  res.redirect('/admin/vybery?tab=vyplata&msg=' + encodeURIComponent('Průměrná návštěvnost za ' + period + ' uložena.'));
}));
app.post('/admin/vybery/request/:id(\\d+)/pay', requireAdmin, wrap(async (req, res) => {
  const method = String(req.body.pay_method || '').trim().slice(0, 40) || null;
  const note = String(req.body.pay_note || '').trim().slice(0, 300) || null;
  const amt = req.body.paid_amount ? Math.round(Number(String(req.body.paid_amount).replace(/\s/g, '').replace(',', '.')) * 100) / 100 : null;
  const who = String((req.admin && (req.admin.email || req.admin.name || req.admin.username)) || 'admin').slice(0, 80);
  const r = await q(`UPDATE withdrawal_requests SET status='paid', paid_at=now(), decided_at=now(), paid_by=$2, pay_method=$3, pay_note=$4, paid_amount=coalesce($5, amount) WHERE id=$1 AND status='requested' RETURNING id`, [req.params.id, who, method, note, amt && amt > 0 ? amt : null]);
  await log(req.admin, 'vybery_paid', { id: Number(req.params.id), ok: !!r.rows.length });
  res.redirect(vyberyBack(req) + 'msg=' + encodeURIComponent(r.rows.length ? 'Označeno jako vyplaceno.' : 'Žádost už byla vyřízena.'));
}));
app.post('/admin/vybery/request/:id(\\d+)/reject', requireAdmin, wrap(async (req, res) => {
  const reason = String(req.body.reason || '').trim().slice(0, 300) || null;
  const r = await q(`UPDATE withdrawal_requests SET status='rejected', decided_at=now(), reject_reason=$2 WHERE id=$1 AND status='requested' RETURNING id`, [req.params.id, reason]);
  await log(req.admin, 'vybery_rejected', { id: Number(req.params.id), ok: !!r.rows.length });
  res.redirect(vyberyBack(req) + 'msg=' + encodeURIComponent(r.rows.length ? 'Žádost zamítnuta.' : 'Žádost už byla vyřízena.'));
}));
// Zpět na záložku, ze které akce přišla (Výplata / Žádosti)
function vyberyBack(req) { const ref = String(req.get('Referer') || ''); return '/admin/vybery?tab=' + (/tab=zadosti/.test(ref) ? 'zadosti' : 'vyplata') + '&'; }
// Smazání čekající žádosti (po potvrzení): uživatel může znovu požádat; automatické připsání na vyrovnávací účet
// za daný měsíc se vrátí, pokud mu nezůstala jiná žádost ze stejného měsíce.
app.post('/admin/vybery/request/:id(\\d+)/delete', requireAdmin, wrap(async (req, res) => {
  const w = (await q(`SELECT id, supporter_id, amount, currency, vs, to_char(requested_at AT TIME ZONE 'Europe/Prague','YYYY-MM') AS m, to_char((requested_at AT TIME ZONE 'Europe/Prague') - interval '1 month','YYYY-MM') AS p FROM withdrawal_requests WHERE id=$1 AND status='requested'`, [req.params.id])).rows[0];
  if (!w) return res.redirect(vyberyBack(req) + 'msg=' + encodeURIComponent('Smazat jde jen čekající žádost.'));
  await q('DELETE FROM withdrawal_requests WHERE id=$1', [w.id]);
  const left = (await q(`SELECT count(*)::int AS n FROM withdrawal_requests WHERE supporter_id=$1 AND status IN ('requested','paid') AND to_char(requested_at AT TIME ZONE 'Europe/Prague','YYYY-MM')=$2`, [w.supporter_id, w.m])).rows[0].n;
  let unbooked = 0;
  if (!left) unbooked = (await q(`DELETE FROM balance_entries WHERE supporter_id=$1 AND period=$2 AND kind='credit' AND created_by='automaticky při žádosti o výběr'`, [w.supporter_id, w.p])).rowCount;
  await log(req.admin, 'vybery_request_deleted', { id: w.id, supporter_id: w.supporter_id, amount: Number(w.amount), currency: w.currency, vs: w.vs, unbooked });
  res.redirect(vyberyBack(req) + 'msg=' + encodeURIComponent('Žádost VS ' + (w.vs || w.id) + ' smazána — uživatel může znovu požádat o výběr.' + (unbooked ? ' Připsání na vyrovnávací účet za ' + w.p + ' vráceno.' : '')));
}));
app.get('/admin/vybery-vyplaty.xlsx', requireAdmin, wrap(async (req, res) => {
  const XLSX = require('xlsx');
  const tab = ['vyplaceno', 'zadosti'].includes(req.query.tab) ? req.query.tab : 'vyplata';
  const { rows } = await vyberyPayoutRows(tab, req.query.m);
  const fmt = (d) => (d ? new Date(d).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague' }) : '');
  const data = rows.map((r, i) => ({ '#': i + 1, 'Příjmení': r.last_name || '', 'Jméno': r.first_name || '', 'Nick': r.nick || '', 'E-mail': r.email, 'Částka': Number(r.status === 'paid' && r.paid_amount != null ? r.paid_amount : r.amount), 'Měna': r.currency, 'ST podpora': r.st_total != null && r.st_total !== '' ? Number(r.st_total) : '', 'EX podpora': r.ex_total != null && r.ex_total !== '' ? Number(r.ex_total) : '', '% z podpory': (() => { const t = (Number(r.st_total) || 0) + (Number(r.ex_total) || 0); const a = Number(r.status === 'paid' && r.paid_amount != null ? r.paid_amount : r.amount); return t > 0 && (r.currency === (r.st_cur === 'EUR' ? 'EUR' : 'CZK')) ? Math.round(a / t * 10000) / 100 : ''; })(), 'Pozice': r.pos || '', 'Vyplaceno ze ST (odhad)': (() => { const q = V.splitPaid(r); return q ? q.st : ''; })(), 'Vyplaceno z Expanze (odhad)': (() => { const q = V.splitPaid(r); return q ? q.ex : ''; })(), 'Vyplaceno z VIP / VIP 2 (odhad)': (() => { const q = V.splitPaid(r); return q ? q.vip : ''; })(), 'Podpořeno celkem (ST+EX)': (r.st_total != null || r.ex_total != null) ? Math.round(((Number(r.st_total) || 0) + (Number(r.ex_total) || 0)) * 100) / 100 : '', 'Účet / IBAN': r.account || '', 'Variabilní symbol': r.vs || '', 'Stav': r.status === 'requested' ? 'čeká na výplatu' : r.status === 'paid' ? 'vyplaceno' : 'zamítnuto', 'Žádost podána': fmt(r.requested_at), 'Poznámka uživatele': r.note || '', 'Vyplaceno': fmt(r.paid_at), 'Způsob výplaty': r.pay_method || '', 'Poznámka k výplatě': r.pay_note || r.reject_reason || '', 'Vyplatil': r.paid_by || '' }));
  const wb = XLSX.utils.book_new(); const ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = [4, 16, 14, 16, 30, 12, 6, 12, 12, 11, 14, 18, 18, 18, 18, 30, 14, 16, 20, 30, 20, 16, 30, 24].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws, tab === 'vyplata' ? 'Výplata' : tab === 'zadosti' ? 'Žádosti' : 'Vyplaceno');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="vybery-${tab}-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}));
// Chytrý export: jeden řádek na uživatele (a měnu) — vyplacené částky se sečtou, i když se vyplácelo vícekrát (např. ruční opravy)
app.get('/admin/vybery-vyplaty-chytry.xlsx', requireAdmin, wrap(async (req, res) => {
  const XLSX = require('xlsx');
  const { rows, month } = await vyberyPayoutRows('vyplaceno', req.query.m);
  const paid = rows.filter((r) => r.status === 'paid');
  const fmt = (d) => (d ? new Date(d).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague' }) : '');
  const r2 = (v) => Math.round(v * 100) / 100;
  const amtOf = (r) => Number(r.paid_amount != null ? r.paid_amount : r.amount) || 0;
  const g = new Map();
  paid.forEach((r) => { const k = r.supporter_id + '|' + (r.currency || 'CZK'); if (!g.has(k)) g.set(k, []); g.get(k).push(r); });
  const uniq = (a) => [...new Set(a.filter(Boolean).map(String))];
  const data = [...g.values()].map((a) => {
    a.sort((x, y) => new Date(x.paid_at || x.decided_at || 0) - new Date(y.paid_at || y.decided_at || 0));
    const f = a[0], l = a[a.length - 1], sum = r2(a.reduce((t, r) => t + amtOf(r), 0));
    const st = f.st_total != null && f.st_total !== '' ? Number(f.st_total) : null, ex = f.ex_total != null && f.ex_total !== '' ? Number(f.ex_total) : null;
    const tot = (st != null || ex != null) ? r2((st || 0) + (ex || 0)) : null;
    const sameCur = (f.currency || 'CZK') === (f.st_cur === 'EUR' ? 'EUR' : 'CZK');
    return { 'Příjmení': f.last_name || '', 'Jméno': f.first_name || '', 'Nick': f.nick || '', 'E-mail': f.email, 'Měna': f.currency, 'Vyplaceno celkem': sum, 'Počet výplat': a.length,
      'První výplata': fmt(f.paid_at || f.decided_at), 'Poslední výplata': fmt(l.paid_at || l.decided_at), 'Jednotlivé částky': a.map((r) => amtOf(r)).join(' + '),
      'VS': uniq(a.map((r) => r.vs)).join(', '), 'Účet / IBAN': uniq(a.map((r) => r.account)).join(', '), 'Způsob': uniq(a.map((r) => r.pay_method)).join(', '),
      'Poznámky': uniq(a.map((r) => r.pay_note || r.note)).join(' | '), 'ST podpora': st != null ? st : '', 'EX podpora': ex != null ? ex : '', 'Podpořeno celkem (ST+EX)': tot != null ? tot : '',
      '% z podpory (vše vyplaceno)': tot > 0 && sameCur ? Math.round(sum / tot * 10000) / 100 : '', 'Pozice': f.pos || '',
      'Vyplaceno ze ST (odhad)': (() => { const q = a.map((r) => V.splitPaid(r)); return q.every(Boolean) ? r2(q.reduce((t, x) => t + x.st, 0)) : ''; })(),
      'Vyplaceno z Expanze (odhad)': (() => { const q = a.map((r) => V.splitPaid(r)); return q.every(Boolean) ? r2(q.reduce((t, x) => t + x.ex, 0)) : ''; })(),
      'Vyplaceno z VIP / VIP 2 (odhad)': (() => { const q = a.map((r) => V.splitPaid(r)); return q.every(Boolean) ? r2(q.reduce((t, x) => t + x.vip, 0)) : ''; })() };
  }).sort((x, y) => String(x['Příjmení']).localeCompare(String(y['Příjmení']), 'cs') || String(x['Jméno']).localeCompare(String(y['Jméno']), 'cs'));
  const det = paid.map((r) => ({ 'Příjmení': r.last_name || '', 'Jméno': r.first_name || '', 'E-mail': r.email, 'Částka': amtOf(r), 'Měna': r.currency, 'VS': r.vs || '', 'Účet / IBAN': r.account || '', 'Vyřízeno': fmt(r.paid_at || r.decided_at), 'Způsob': r.pay_method || '', 'Poznámka': r.pay_note || r.note || '', 'Vyplatil': r.paid_by || '' }));
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = [16, 14, 16, 30, 6, 16, 11, 20, 20, 30, 24, 30, 16, 30, 14, 14, 18, 14, 12].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws, 'Po uživatelích');
  const ws2 = XLSX.utils.json_to_sheet(det);
  ws2['!cols'] = [16, 14, 30, 12, 6, 14, 30, 20, 16, 30, 16].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws2, 'Jednotlivé výplaty');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="vybery-po-uzivatelich-${month === 'all' ? 'vse' : month}-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}));
// Export modelu: každý podporovatel z dané záložky (1 řádek) — celková podpora a průměrné roční % z podpory
// při průměrné návštěvnosti po měsících (stejný výpočet jako tlačítko „📈 Model"). Nic se neukládá.
const MODEL_AVG_2026 = [2.93, 3.49, 3.81, 3.75, 4.02, 3.94, 4.71, 4.99, 4.46, 4.27, 3.68];   // leden–listopad (prosinec zatím není)
app.get('/admin/vybery-model.xlsx', requireAdmin, wrap(async (req, res) => {
  const XLSX = require('xlsx');
  const tab = ['vyplaceno', 'zadosti'].includes(req.query.tab) ? req.query.tab : 'vyplaceno';
  const { rows, month } = await vyberyPayoutRows(tab, req.query.m);
  const MN = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad'];
  const r2 = (v) => Math.round(v * 100) / 100;
  const seen = new Map();
  rows.forEach((r) => { const k = r.supporter_id + '|' + (r.st_cur === 'EUR' ? 'EUR' : 'CZK'); if (!seen.has(k)) seen.set(k, r); });
  const lines = [];
  seen.forEach((f) => {
    const st = f.st_total != null && f.st_total !== '' ? Number(f.st_total) : null, ex = f.ex_total != null && f.ex_total !== '' ? Number(f.ex_total) : null;
    if (st == null && ex == null) return;
    const tot = r2((st || 0) + (ex || 0)); if (!(tot > 0)) return;
    const u = { std_total: st, std_expanze_all: ex, std_currency: f.st_cur === 'EUR' ? 'EUR' : 'CZK', legacy_position: f.pos || '' };
    const pm = MODEL_AVG_2026.map((a, i) => { const p = V.provizeVyplaty(u, { period: '2026-' + String(i + 1).padStart(2, '0'), avgVisits: a }); return p.total == null ? null : p.total / tot * 100; });
    const ok = pm.filter((x) => x != null), avg = ok.length ? ok.reduce((a, x) => a + x, 0) / ok.length : null;
    lines.push({ name: [f.last_name, f.first_name].filter(Boolean).join(' ') || f.nick || f.email, email: f.email, pos: f.pos || '', cur: u.std_currency, st, ex, tot, annual: avg == null ? '' : r2(avg * 12), pm });
  });
  lines.sort((a, b) => String(a.name).localeCompare(String(b.name), 'cs'));
  const s1 = lines.map((l) => ({ 'Podporovatel': l.name, 'E-mail': l.email, 'Pozice': l.pos, 'Měna': l.cur, 'Celková podpora (ST+EX)': l.tot, 'Průměrné roční % z podpory': l.annual }));
  const s2 = lines.map((l) => { const o = { 'Podporovatel': l.name, 'Pozice': l.pos, 'Celková podpora (ST+EX)': l.tot }; MN.forEach((m, i) => { o['% ' + m] = l.pm[i] == null ? '' : r2(l.pm[i]); }); o['Průměr měsíčně %'] = l.pm.filter((x) => x != null).length ? r2(l.pm.filter((x) => x != null).reduce((a, x) => a + x, 0) / l.pm.filter((x) => x != null).length) : ''; o['Průměrné roční % (×12)'] = l.annual; return o; });
  const s3 = MODEL_AVG_2026.map((a, i) => ({ 'Měsíc 2026': MN[i], 'Průměrná návštěvnost': a }));
  const wb = XLSX.utils.book_new();
  const w1 = XLSX.utils.json_to_sheet(s1); w1['!cols'] = [28, 30, 10, 6, 22, 24].map((w) => ({ wch: w }));
  const w2 = XLSX.utils.json_to_sheet(s2); w2['!cols'] = [28, 10, 22].concat(MN.map(() => 11), [16, 22]).map((w) => ({ wch: w }));
  const w3 = XLSX.utils.json_to_sheet(s3); w3['!cols'] = [14, 20].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, w1, 'Podporovatelé'); XLSX.utils.book_append_sheet(wb, w2, 'Po měsících'); XLSX.utils.book_append_sheet(wb, w3, 'Předpoklad návštěvnosti');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="vybery-model-rocni-procento-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}));
// Export tabulky „roční % podle ø návštěvnosti (1,0–10,0)" pro jednoho podporovatele — jen výpočet, nic se neukládá.
app.get('/admin/vybery-model-citlivost.xlsx', requireAdmin, wrap(async (req, res) => {
  const XLSX = require('xlsx');
  const num = (v) => { const n = Number(String(v || '0').replace(',', '.')); return isFinite(n) && n >= 0 && n < 1e12 ? n : 0; };
  const st = num(req.query.st), ex = num(req.query.ex), tot = Math.round((st + ex) * 100) / 100;
  const cur = req.query.cur === 'EUR' ? 'EUR' : 'CZK', pos = ['VIP', 'VIP 2', 'PARTNER'].includes(String(req.query.pos)) ? String(req.query.pos) : 'PARTNER';
  const name = String(req.query.name || '').slice(0, 80);
  const r2 = (v) => Math.round(v * 100) / 100, u = { std_total: st, std_expanze_all: ex, std_currency: cur, legacy_position: pos };
  const data = [];
  for (let i = 10; i <= 100; i++) {
    const a = i / 10, p = V.provizeVyplaty(u, { period: '2026-01', avgVisits: a }), t = p.total == null ? 0 : p.total, c = (v) => (v == null ? 0 : v);
    data.push({ 'Ø návštěvnost': a, 'ST úrok p.a. (%)': p.st_rate == null ? 0 : p.st_rate, ['ST podpora (' + cur + '/měs.)']: c(p.st), ['Expanze (' + cur + '/měs.)']: c(p.expanze), ['VIP (' + cur + '/měs.)']: c(pos === 'VIP 2' ? p.vip2 : p.vip), ['Výplata měsíčně (' + cur + ')']: t, '% z podpory měsíčně': tot > 0 ? r2(t / tot * 100) : '', '% z podpory ročně (×12)': tot > 0 ? r2(t / tot * 1200) : '' });
  }
  const wb = XLSX.utils.book_new(), ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = [14, 16, 20, 20, 20, 22, 20, 22].map((w) => ({ wch: w }));
  const info = XLSX.utils.json_to_sheet([{ 'Podporovatel': name, 'Pozice': pos, 'Měna': cur, 'ST podpora': st, 'EX podpora': ex, 'Celková podpora': tot }]);
  info['!cols'] = [28, 10, 6, 16, 16, 18].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws, 'Roční % podle návštěvnosti'); XLSX.utils.book_append_sheet(wb, info, 'Podporovatel');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="model-rocni-procento-podle-navstevnosti-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}));
app.get('/admin/vybery', requireAdmin, wrap(async (req, res) => {
  try { await VYB_CHECK.recheckStale(false); } catch (e) { /* přepočet kontrol není kritický */ }
  const qs = String(req.query.q || '').trim().slice(0, 80);
  const params = [], where = ["status='active'"];
  const onlySup = req.query.s === '1';
  if (onlySup) where.push(`(coalesce(CASE WHEN partner_support->>'std_total' ~ '^-?[0-9.]+$' THEN (partner_support->>'std_total')::numeric END,0) > 0 OR coalesce(${EX_CZK},0) > 0)`);
  const onlyBad = req.query.n === '1';
  if (onlyBad) where.push(`partner_support->'std_check'->>'ok' = 'false'`);
  const onlyCur = req.query.c === '1';
  if (onlyCur) where.push(`partner_support->>'std_cur_mismatch' = 'true'`);
  const onlyUnchk = req.query.u === '1';
  if (onlyUnchk) where.push(`coalesce(partner_support->>'man_checked','false') <> 'true'`);
  const onlyMig = req.query.mig === '1' || req.query.tab === 'schvaleni'; // záložka Ke schválení = jen ruční kontrola
  if (onlyMig) where.push(`mig_status = 'mismatch'`);
  const onlyEur = req.query.e === '1';
  if (onlyEur) where.push(`(partner_support->>'std_currency' = 'EUR' OR partner_support->>'currency' = 'EUR' OR partner_support->>'std_mixed' = 'true' OR partner_support->>'std_cur_mismatch' = 'true')`);
  if (qs) { params.push('%' + qs.toLowerCase() + '%'); where.push(`(lower(email) LIKE $1 OR lower(coalesce(first_name,'')) LIKE $1 OR lower(coalesce(last_name,'')) LIKE $1 OR lower(coalesce(nick,'')) LIKE $1)`); }
  const rows = (await q(`SELECT id,email,first_name,last_name,nick,mig_status,mig_diff,mig_at,mig_palety_czk,mig_palety_eur,mig_expanze_czk,mig_expanze_eur,mig_balicky_czk,mig_balicky_eur,mig_opakovacky_czk,mig_opakovacky_eur,mig_position,mig_reviewed_by,mig_reviewed_at, partner_support->>'std_mixed' AS std_mixed,
    partner_support->>'position' AS legacy_position, partner_support->>'ov_pos' AS ov_pos, partner_support->>'ov_exrate' AS ov_exrate, partner_support->>'ov_minvis' AS ov_minvis, partner_support->>'ov_exrate_by' AS ov_exrate_by, partner_support->>'ov_exrate_at' AS ov_exrate_at, partner_support->>'piv_total' AS piv_total, partner_support->>'piv_currency' AS piv_currency, partner_support->>'piv_rate' AS piv_rate, partner_support->>'piv_tier_visits' AS piv_tier_visits,
    partner_support->>'exp_invested' AS exp_invested, partner_support->>'exp_currency' AS exp_currency, partner_support->>'exp_rate' AS exp_rate, partner_support->>'exp_limit_from' AS exp_limit_from, partner_support->>'exp_eligible' AS exp_eligible,
    ${EX_CZK} AS ex_czk, partner_support->>'std_total_czk' AS std_total_czk,
    partner_support->>'std_total' AS std_total, partner_support->>'std_currency' AS std_currency, partner_support->>'std_palety_all' AS std_palety_all, partner_support->>'std_opakovacky_all' AS std_opakovacky_all, partner_support->>'std_expanze_all' AS std_expanze_all, partner_support->'std_check'->>'ok' AS std_check_ok, partner_support->'std_check'->>'bad' AS std_check_bad, partner_support->>'std_cur_mismatch' AS std_cur_mismatch, partner_support->>'std_cur_flags' AS std_cur_flags, partner_support->>'ov_ex' AS ov_ex, partner_support->>'ov_st' AS ov_st, partner_support->>'ov_cur' AS ov_cur, partner_support->>'man_checked' AS man_checked, partner_support->>'man_checked_at' AS man_checked_at, partner_support->>'man_note' AS man_note,
    CASE WHEN ${EX_CZK} IS NOT NULL OR partner_support->>'std_total_czk' ~ '^-?[0-9.]+$' THEN coalesce(${EX_CZK},0) + coalesce(CASE WHEN partner_support->>'std_total_czk' ~ '^-?[0-9.]+$' THEN (partner_support->>'std_total_czk')::numeric END,0) END AS exp_std_czk
    FROM supporters WHERE ${where.join(' AND ')} ORDER BY lower(coalesce(last_name,'')), lower(coalesce(first_name,'')), email LIMIT 10000`, params)).rows;
  // počty podle pozice (za celý filtr, ne jen za zobrazených 1000 řádků)
  const posCounts = {}; let totalCount = 0;
  try { (await q(`SELECT coalesce(partner_support->>'position','—') AS pos, count(*)::int AS n FROM supporters WHERE ${where.join(' AND ')} GROUP BY 1`, params)).rows.forEach(r => { posCounts[r.pos] = r.n; totalCount += r.n; }); } catch (e) { /* jen info */ }
  let badKinds = {};
  try { badKinds = (await q(`SELECT count(*) FILTER (WHERE ex AND NOT st)::int AS ex, count(*) FILTER (WHERE st AND NOT ex)::int AS st, count(*) FILTER (WHERE ex AND st)::int AS both, count(*) FILTER (WHERE NOT ex AND NOT st)::int AS yr, count(*)::int AS n FROM (SELECT bool_or(coalesce(b->>'section','') ~* 'expanz') AS ex, bool_or(coalesce(b->>'section','') <> '' AND coalesce(b->>'section','') !~* 'expanz') AS st, bool_or(coalesce(b->>'section','') = '') AS yr FROM supporters s, jsonb_array_elements(CASE WHEN jsonb_typeof(s.partner_support->'std_check'->'bad')='array' THEN s.partner_support->'std_check'->'bad' ELSE '[]'::jsonb END) b WHERE s.partner_support->'std_check'->>'ok'='false' GROUP BY s.id) t`)).rows[0]; } catch (e) { /* jen info */ }
  let curN = null; try { curN = (await q(`SELECT count(*) FILTER (WHERE partner_support->>'std_cur_mismatch'='true')::int AS n, count(*) FILTER (WHERE partner_support->>'std_v' = '8')::int AS read8 FROM supporters WHERE partner_support IS NOT NULL`)).rows[0]; } catch (e) { /* jen info */ }
  let fc = null;
  try { fc = (await q(`SELECT count(*) FILTER (WHERE (coalesce(CASE WHEN partner_support->>'std_total' ~ '^-?[0-9.]+$' THEN (partner_support->>'std_total')::numeric END,0) > 0 OR coalesce(${EX_CZK},0) > 0))::int AS sup,
      count(*) FILTER (WHERE partner_support->'std_check'->>'ok' = 'false')::int AS bad,
      count(*) FILTER (WHERE (partner_support->>'std_currency' = 'EUR' OR partner_support->>'currency' = 'EUR' OR partner_support->>'std_mixed' = 'true' OR partner_support->>'std_cur_mismatch' = 'true'))::int AS eur,
      count(*) FILTER (WHERE partner_support->>'std_cur_mismatch' = 'true')::int AS cur,
      count(*) FILTER (WHERE coalesce(partner_support->>'man_checked','false') <> 'true')::int AS unchk,
      count(*) FILTER (WHERE partner_support->>'man_checked' = 'true')::int AS chk
      FROM supporters WHERE status='active'`)).rows[0]; } catch (e) { /* jen info */ }
  res.send(V.adminVybery({ paidCount: req.vyberyPaid || 0, activeTab: req.query.tab === 'schvaleni' ? 'schvaleni' : 'seznam', migCount: req.vyberyMig || 0, okCount: req.vyberyOk || 0, fc, onlyUnchk, curN, onlyCur, onlyEur, pendingCount: req.vyberyPending || 0, badKinds, admin: req.admin, rows, qstr: qs, onlySup, onlyBad, posCounts, totalCount, holyosUrl: HOLYOS_URL }));
}));
app.get('/admin/transfers', requireAdmin, wrap(async (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : '';
  const rows = (await q("SELECT t.*, s.first_name, s.last_name, s.email, s.nick FROM support_transfers t JOIN supporters s ON s.id=t.supporter_id " + (status ? 'WHERE t.status=$1 ' : '') + "ORDER BY (t.status='pending') DESC, t.created_at DESC LIMIT 500", status ? [status] : [])).rows;
  const counts = {}; (await q('SELECT status, count(*)::int AS c FROM support_transfers GROUP BY status')).rows.forEach(r => { counts[r.status] = r.c; });
  res.send(V.adminTransfers({ admin: req.admin, rows, msg: req.query.msg || '', holyosUrl: HOLYOS_URL, status, counts, rate: await eurRate(), tfEv: await tfEventsFor(rows.map(t => t.id)) }));
}));
app.post('/admin/transfers/:id(\\d+)/approve', requireAdmin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const adminNote = String(req.body.admin_note || '').trim().slice(0, 300) || null;
  const who = req.admin.name || req.admin.username || null;
  const cur0 = (await q("SELECT kind, dc_amount FROM support_transfers WHERE id=$1 AND status='pending'", [id])).rows[0];
  if (!cur0) return res.redirect('/admin/transfers?msg=' + encodeURIComponent('Žádost už byla zpracována.'));
  const dc = Math.round(Number(String(req.body.dc || '').replace(/\s/g, '').replace(',', '.')) * 100) / 100;
  if (!(dc > 0)) return res.redirect('/admin/transfers?msg=' + encodeURIComponent('Zadej počet DC větší než 0.'));
  const t = (await q("UPDATE support_transfers SET status='approved', dc_amount=$2, admin_note=$3, processed_at=now(), processed_by=$4 WHERE id=$1 AND status='pending' RETURNING *", [id, dc, adminNote, who])).rows[0];
  if (!t) return res.redirect('/admin/transfers?msg=' + encodeURIComponent('Žádost už byla zpracována.'));
  const cr = await q('INSERT INTO credits (supporter_id, amount_czk, note) VALUES ($1,$2,$3) RETURNING id', [t.supporter_id, dc, 'Převod ' + (t.kind === 'withdrawal' ? 'z výběru' : 'z podpory') + ' ze starého systému (žádost #' + t.id + ')']);
  await q('UPDATE support_transfers SET credit_id=$2 WHERE id=$1', [t.id, cr.rows[0].id]);
  if (Number(cur0.dc_amount) !== dc) await tfEvent(t.id, 'amount_changed', who, Number(cur0.dc_amount).toLocaleString('cs-CZ') + ' → ' + dc.toLocaleString('cs-CZ') + ' DC');
  await tfEvent(t.id, 'approved', who, 'připsáno ' + dc.toLocaleString('cs-CZ') + ' DC' + (adminNote ? ' — ' + adminNote : ''));
  await log(req.admin, 'support_transfer_approve', { id: t.id, supporter_id: t.supporter_id, dc });
  res.redirect('/admin/transfers?msg=' + encodeURIComponent('Převod #' + t.id + ' schválen, připsáno ' + dc.toLocaleString('cs-CZ') + ' DC.'));
}));
app.post('/admin/transfers/:id(\\d+)/reject', requireAdmin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const adminNote = String(req.body.admin_note || '').trim().slice(0, 300) || null;
  const t = (await q("UPDATE support_transfers SET status='rejected', admin_note=$2, processed_at=now(), processed_by=$3 WHERE id=$1 AND status='pending' RETURNING id, supporter_id", [id, adminNote, req.admin.name || req.admin.username || null])).rows[0];
  if (t) { await log(req.admin, 'support_transfer_reject', { id: t.id, supporter_id: t.supporter_id }); await tfEvent(t.id, 'rejected', req.admin.name || req.admin.username || null, adminNote); }
  res.redirect('/admin/transfers?msg=' + encodeURIComponent(t ? 'Žádost #' + t.id + ' zamítnuta.' : 'Žádost už byla zpracována.'));
}));
app.get('/admin/orders', requireAdmin, wrap(async (req, res) => {
  const status = ['new', 'confirmed', 'cancelled'].includes(req.query.status) ? req.query.status : '';
  const pctKeys = new Set((await loadServices()).filter(x => x.mode === 'percent').map(x => x.key));
  const rows = (await q("SELECT o.*, s.first_name, s.last_name, s.email, s.nick FROM orders o JOIN supporters s ON s.id=o.supporter_id " + (status ? 'WHERE o.status=$1 ' : '') + "ORDER BY (o.status='new') DESC, o.created_at DESC LIMIT 500", status ? [status] : [])).rows;
  rows.forEach(o => { o.no_price = pctKeys.has(o.service_key); });
  // Faktury k objednávkám (záloha + finální) z HolyOS: stav, odeslání e-mailem
  let invErr = '';
  try {
    const r = await holyosFetch('GET', '/api/auth/bs2/invoices?refs=' + rows.map(o => o.id).join(','));
    if (r.ok) {
      const m = await r.json(); rows.forEach(o => { o.inv = m[String(o.id)] || {}; });
      // Sjednocení: zrušená objednávka v BS2 nesmí mít aktivní zálohu v HolyOS (zruší se nezaplacená záloha)
      for (const o of rows) {
        const pf = o.inv && o.inv.proforma;
        if (o.status === 'cancelled' && pf && pf.status !== 'cancelled' && pf.status !== 'paid') {
          try { const rc = await holyosFetch('POST', '/api/auth/bs2/invoice/cancel', { ref: o.id }, 8000); if (rc.ok) pf.status = 'cancelled'; } catch (e) { /* zkusí se příště */ }
        }
      }
    } else invErr = 'HolyOS ' + r.status;
  } catch (e) { invErr = e.message; }
  const counts = {}; (await q('SELECT status, count(*)::int AS c FROM orders GROUP BY status')).rows.forEach(r => { counts[r.status] = r.c; });
  res.send(V.adminOrders({ admin: req.admin, rows, msg: req.query.msg || (invErr ? 'Faktury se nepodařilo načíst z HolyOS (' + invErr + ').' : ''), holyosUrl: HOLYOS_URL, status, counts }));
}));
// PDF faktury z HolyOS (proxy s tokenem BS2)
app.get('/admin/orders/invoice/:id(\\d+)/pdf', requireAdmin, wrap(async (req, res) => {
  const r = await holyosFetch('GET', '/api/auth/bs2/invoice/' + parseInt(req.params.id, 10) + '/pdf');
  if (!r.ok) return res.status(502).send(V.errorPage('Faktura', 'Fakturu se nepodařilo načíst z HolyOS (' + r.status + ').', '/admin/orders'));
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': r.headers.get('content-disposition') || 'inline' }).send(Buffer.from(await r.arrayBuffer()));
}));
// Ruční odeslání faktury e-mailem odběrateli
app.post('/admin/orders/invoice/:id(\\d+)/send', requireAdmin, wrap(async (req, res) => {
  let msg = '';
  try { const r = await holyosFetch('POST', '/api/auth/bs2/invoice/' + parseInt(req.params.id, 10) + '/send'); const j = await r.json().catch(() => ({})); msg = r.ok ? 'Faktura odeslána na ' + (j.to || 'e-mail odběratele') + '.' : 'Odeslání selhalo: ' + (j.error || r.status); }
  catch (e) { msg = 'Odeslání selhalo: ' + e.message; }
  await log(req.admin, 'invoice_send', { invoice_id: req.params.id });
  res.redirect('/admin/orders?msg=' + encodeURIComponent(msg));
}));
// Vystavení zálohové faktury ručně (objednávky vzniklé před zapnutím fakturace)
app.post('/admin/orders/:id(\\d+)/invoice', requireAdmin, wrap(async (req, res) => {
  const o = (await q('SELECT o.*, s.first_name, s.last_name, s.email, s.nick, s.phone FROM orders o JOIN supporters s ON s.id=o.supporter_id WHERE o.id=$1', [parseInt(req.params.id, 10)])).rows[0];
  let msg = 'Objednávka nenalezena.';
  if (o) {
    try {
      const r = await holyosFetch('POST', '/api/auth/bs2/invoice/proforma', { ref: o.id, currency: o.currency, customer: invCustomer(o), items: orderInvItems(o.product_name, o.price_net, o.dc_used), note: 'Objednávka produktu.', send: false });
      const j = await r.json().catch(() => ({}));
      msg = r.ok ? 'Zálohová faktura ' + (j.invoice_number || '') + (j.existing ? ' už existovala.' : ' je vystavena a ještě NEODESLANÁ — zkontroluj ji (ikona 📄) a pak ji odešli tlačítkem Odeslat.') : 'Vystavení selhalo: ' + (j.error || j.reason || r.status);
    } catch (e) { msg = 'Vystavení selhalo: ' + e.message; }
  }
  res.redirect('/admin/orders?msg=' + encodeURIComponent(msg));
}));
app.post('/admin/orders/:id(\\d+)/confirm', requireAdmin, wrap(async (req, res) => {
  const oid = parseInt(req.params.id, 10);
  const cur0 = (await q("SELECT * FROM orders WHERE id=$1 AND status='new'", [oid])).rows[0];
  if (!cur0) return res.redirect('/admin/orders');
  if (cur0.kind === 'service') {
    // Služba: žádný stroj ani provize. U poptávky (cena 0) admin zadá cenu a případné DC.
    const num = (x) => { const t = String(x == null ? '' : x).replace(/\s/g, '').replace(',', '.'); const n = Number(t); return t !== '' && isFinite(n) && n >= 0 ? n : null; };
    let price = Number(cur0.price_net), dc = Number(cur0.dc_used);
    const svc = (await loadServices()).find(x => x.key === cur0.service_key) || {};
    if (svc.mode === 'percent') {
      // cena = % z obratu (nevyčísluje se); admin může uplatnit DC, která uživatel zaplatil kreditem
      const rate = cur0.currency === 'EUR' ? await eurRate() : 1;
      const bal = Number(((await q('SELECT COALESCE(SUM(amount_czk),0) AS b FROM credits WHERE supporter_id=$1', [cur0.supporter_id])).rows[0] || {}).b || 0) / rate;
      dc = Math.min(Math.floor(num(req.body.dc) || 0), Math.floor(bal));
      if (dc > 0) await q('INSERT INTO credits (supporter_id, amount_czk, note, order_id) VALUES ($1,$2,$3,$4)', [cur0.supporter_id, -Math.round(dc * rate * 100) / 100, 'Uplatnění DC: ' + cur0.product_name + ' (objednávka #' + oid + ')', oid]);
      await q("UPDATE orders SET status='confirmed', decided_at=now(), dc_used=$2 WHERE id=$1", [oid, dc]);
      await log(req.admin, 'order_confirm', { id: oid, service: cur0.service_key, dc });
      return res.redirect('/admin/orders?msg=' + encodeURIComponent('Služba #' + oid + ' potvrzena.'));
    }
    else if (!(price > 0)) {
      const pr = num(req.body.price);
      if (!(pr > 0)) return res.redirect('/admin/orders?msg=' + encodeURIComponent('Zadej cenu bez DPH pro nacenění (číslo větší než 0).'));
      price = pr;
      const rate = cur0.currency === 'EUR' ? await eurRate() : 1;
      const bal = Number(((await q('SELECT COALESCE(SUM(amount_czk),0) AS b FROM credits WHERE supporter_id=$1', [cur0.supporter_id])).rows[0] || {}).b || 0) / rate;
      dc = Math.min(Math.floor(num(req.body.dc) || 0), Math.floor(price), Math.floor(bal));
      if (dc > 0) await q('INSERT INTO credits (supporter_id, amount_czk, note, order_id) VALUES ($1,$2,$3,$4)', [cur0.supporter_id, -Math.round(dc * rate * 100) / 100, 'Uplatnění DC: ' + cur0.product_name + ' (objednávka #' + oid + ')', oid]);
    }
    await q("UPDATE orders SET status='confirmed', decided_at=now(), price_net=$2, dc_used=$3, final_net=$4 WHERE id=$1", [oid, price, dc, price - dc]);
    await log(req.admin, 'order_confirm', { id: oid, service: cur0.service_key, price, dc });
    return res.redirect('/admin/orders?msg=' + encodeURIComponent('Služba #' + oid + ' potvrzena.'));
  }
  const o = (await q("UPDATE orders SET status='confirmed', decided_at=now() WHERE id=$1 AND status='new' RETURNING *", [oid])).rows[0];
  if (!o) return res.redirect('/admin/orders');
  const s = await loadSupporter(o.supporter_id);
  const rate = o.currency === 'EUR' ? await eurRate() : 1;
  const priceCzk = Math.round(Number(o.final_net) * rate * 100) / 100;
  let m = null; try { m = ((await loadProducts()).items || []).find(p => p.id === o.holyos_item_id) || null; } catch (e) { /* bez parametrů */ }
  const ins = await q('INSERT INTO purchases (supporter_id, holyos_item_id, product_name, price_czk, note) VALUES ($1,$2,$3,$4,$5) RETURNING id', [s.id, o.holyos_item_id, o.product_name, priceCzk, 'Objednávka #' + o.id + (Number(o.dc_used) > 0 ? ' · uplatněno ' + Number(o.dc_used).toLocaleString('cs-CZ') + ' DC' : '')]);
  const creditMsg = await grantSellerCredit(s, m ? { id: m.id } : (o.holyos_item_id ? { id: o.holyos_item_id } : null), priceCzk, o.product_name, ins.rows[0].id);
  if (['standard', 'new'].includes(s.user_type)) await q("UPDATE supporters SET user_type='owner', updated_at=now() WHERE id=$1", [s.id]);
  await log(req.admin, 'order_confirm', { id: o.id });
  res.redirect('/admin/orders?msg=' + encodeURIComponent('Objednávka #' + o.id + ' potvrzena, nákup zapsán.' + creditMsg));
}));
app.post('/admin/orders/:id(\\d+)/cancel', requireAdmin, wrap(async (req, res) => {
  const o = (await q("UPDATE orders SET status='cancelled', decided_at=now() WHERE id=$1 AND status='new' RETURNING id", [parseInt(req.params.id, 10)])).rows[0];
  if (o) { await q('DELETE FROM credits WHERE order_id=$1', [o.id]); await log(req.admin, 'order_cancel', { id: o.id }); holyosFetch('POST', '/api/auth/bs2/invoice/cancel', { ref: o.id }, 10000).catch((e) => console.warn('[bs2] zrušení zálohy:', e.message)); }
  res.redirect('/admin/orders?msg=' + encodeURIComponent(o ? 'Objednávka zrušena, DC vráceny.' : 'Objednávku nelze zrušit.'));
}));
app.get('/admin/supporters/new', requireAdmin, (req, res) => res.send(V.adminSupporterDetail({ admin: req.admin, s: null, isNew: true, holyosUrl: HOLYOS_URL })));
app.post('/admin/supporters/new', requireAdmin, wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).send(V.adminSupporterDetail({ admin: req.admin, s: { email, first_name: req.body.first_name, last_name: req.body.last_name }, isNew: true, error: 'Neplatný e-mail.', holyosUrl: HOLYOS_URL }));
  try {
    const r = await q('INSERT INTO supporters (email, first_name, last_name, source) VALUES ($1,$2,$3,$4) RETURNING id', [email, String(req.body.first_name || '').trim() || null, String(req.body.last_name || '').trim() || null, 'ručně']);
    await log(req.admin, 'create', { id: r.rows[0].id, email });
    res.redirect('/admin/supporters/' + r.rows[0].id + '?msg=' + encodeURIComponent('Uživatel založen.'));
  } catch (e) {
    const error = e.code === '23505' ? 'Uživatel s tímto e-mailem už existuje.' : e.message;
    res.status(400).send(V.adminSupporterDetail({ admin: req.admin, s: { email, first_name: req.body.first_name, last_name: req.body.last_name }, isNew: true, error, holyosUrl: HOLYOS_URL }));
  }
}));
async function loadSupporter(id) { const r = await q('SELECT * FROM supporters WHERE id=$1', [parseInt(id, 10) || 0]); return r.rows[0] || null; }
app.get('/admin/supporters/:id(\\d+)', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.status(404).send(V.errorPage('Nenalezeno', 'Uživatel neexistuje.', '/admin/supporters'));
  const firstLine = s.nick ? (await q("SELECT id,email,first_name,last_name,nick,status,extra FROM supporters WHERE id<>$1 AND lower(trim(extra->>'tab3')) = lower($2) ORDER BY lower(coalesce(last_name,'')), lower(coalesce(first_name,'')), email LIMIT 2000", [s.id, s.nick])).rows : [];
  const purchases = (await q('SELECT * FROM purchases WHERE supporter_id=$1 ORDER BY purchased_at DESC, id DESC', [s.id])).rows;
  let machines = []; try { machines = (await loadProducts()).items || []; } catch (e) { /* bez výběru */ }
  const credits = (await q('SELECT * FROM credits WHERE supporter_id=$1 ORDER BY created_at DESC, id DESC', [s.id])).rows;
  let timeline = []; try { timeline = await loadTimeline(s); } catch (e) { console.warn('[bs2] timeline:', e.message); }
  let legacy = []; try { legacy = (await q('SELECT section, data, fetched_at FROM legacy_snapshots WHERE supporter_id=$1', [s.id])).rows; } catch (e) { /* tabulka ještě není */ }
  let vyrHtml = ''; try { vyrHtml = await VYR.detailHtml(s); } catch (e) { console.warn('[bs2] vyrovnávací účet:', e.message); }
  res.send(V.adminSupporterDetail({ admin: req.admin, s, msg: req.query.msg || '', holyosUrl: HOLYOS_URL, firstLine, purchases, machines, credits, timeline, legacy, legacySections: COLLECT.SECTIONS, vyrHtml }));
}));
// Kompletní časová osa aktivity uživatele: přihlášení, chování na webu, chat, e-maily, objednávky, převody, DC, podněty, zásahy admina
const EV_TXT = { login: 'Přihlášení', login_fail: 'Neúspěšné přihlášení', logout: 'Odhlášení', consent: 'Souhlas s VOP a GDPR', reset_request: 'Žádost o obnovu hesla', suggestion: 'Podnět na vylepšení', pageview: 'Zobrazil stránku', click: 'Klikl', section: 'Četl sekci', interact: 'Použil prvek' };
async function loadTimeline(s) {
  const id = s.id, T = [];
  const add = (at, kind, text, extra) => { if (at) T.push(Object.assign({ at, kind, text }, extra || {})); };
  (await q("SELECT type, path, label, device, ip, created_at FROM user_events WHERE supporter_id=$1 AND type NOT IN ('ping','time','scroll') ORDER BY created_at DESC LIMIT 600", [id])).rows.forEach(e => {
    const login = ['login', 'login_fail', 'logout', 'consent', 'reset_request'].includes(e.type);
    add(e.created_at, login ? 'login' : 'web', (EV_TXT[e.type] || e.type) + (e.label ? ': ' + e.label : '') + (e.path && !login ? ' (' + e.path + ')' : ''), { meta: [e.device, login ? e.ip : null].filter(Boolean).join(' · ') });
  });
  (await q('SELECT sender, agent_name, body, file_name, order_id, created_at FROM support_messages WHERE supporter_id=$1 ORDER BY created_at DESC LIMIT 300', [id])).rows.forEach(m =>
    add(m.created_at, 'chat', (m.sender === 'agent' ? 'Podpora' + (m.agent_name ? ' (' + m.agent_name + ')' : '') + ' → uživateli: ' : 'Uživatel → podpoře: ') + String(m.body || '').slice(0, 300) + (m.file_name ? ' 📎 ' + m.file_name : '')));
  (await q('SELECT subject, status, error, to_email, created_at FROM mail_log WHERE supporter_id=$1 OR lower(to_email)=lower($2) ORDER BY created_at DESC LIMIT 200', [id, s.email || ''])).rows.forEach(m =>
    add(m.created_at, 'mail', 'E-mail ' + (m.status === 'sent' ? 'odeslán' : 'NEODESLÁN') + ': ' + (m.subject || '(bez předmětu)'), { meta: m.to_email + (m.error ? ' · ' + m.error : '') }));
  (await q('SELECT id, product_name, status, created_at, decided_at, final_net, currency FROM orders WHERE supporter_id=$1 ORDER BY created_at DESC LIMIT 100', [id])).rows.forEach(o => {
    add(o.created_at, 'order', 'Objednávka #' + o.id + ': ' + o.product_name + ' (' + Number(o.final_net).toLocaleString('cs-CZ') + ' ' + (o.currency === 'EUR' ? '€' : 'Kč') + ')');
    if (o.decided_at) add(o.decided_at, 'order', 'Objednávka #' + o.id + ' ' + (o.status === 'confirmed' ? 'potvrzena' : o.status === 'cancelled' ? 'zrušena' : o.status));
  });
  (await q('SELECT id, kind, dc_amount, status, created_at, processed_at, processed_by FROM support_transfers WHERE supporter_id=$1 ORDER BY created_at DESC LIMIT 100', [id])).rows.forEach(t => {
    add(t.created_at, 'transfer', 'Žádost o převod #' + t.id + ': ' + Number(t.dc_amount).toLocaleString('cs-CZ') + ' DC (' + (t.kind === 'withdrawal' ? 'z výběru' : 'z podpory') + ')');
    if (t.processed_at) add(t.processed_at, 'transfer', 'Převod #' + t.id + ' ' + (t.status === 'approved' ? 'schválen' : 'zamítnut') + (t.processed_by ? ' (' + t.processed_by + ')' : ''));
  });
  (await q('SELECT amount_czk, note, created_at FROM credits WHERE supporter_id=$1 ORDER BY created_at DESC LIMIT 150', [id])).rows.forEach(c =>
    add(c.created_at, 'dc', 'DC ' + (Number(c.amount_czk) > 0 ? '+' : '') + Number(c.amount_czk).toLocaleString('cs-CZ') + ': ' + (c.note || '—')));
  (await q('SELECT body, status, created_at FROM suggestions WHERE supporter_id=$1 ORDER BY created_at DESC LIMIT 50', [id])).rows.forEach(x => add(x.created_at, 'suggestion', 'Podnět: ' + String(x.body).slice(0, 300)));
  (await q('SELECT created_at, used_at FROM password_resets WHERE supporter_id=$1 ORDER BY created_at DESC LIMIT 30', [id])).rows.forEach(r => { add(r.created_at, 'login', 'Odkaz na obnovu hesla vygenerován'); if (r.used_at) add(r.used_at, 'login', 'Heslo změněno přes odkaz'); });
  (await q("SELECT package, status, amount_czk, created_at, paid_at FROM location_orders WHERE supporter_id=$1 ORDER BY created_at DESC LIMIT 50", [id])).rows.forEach(o => { add(o.created_at, 'order', 'Online objednávka: balíček ' + o.package + ' (' + o.amount_czk + ' Kč)'); if (o.paid_at) add(o.paid_at, 'order', 'Online objednávka zaplacena: ' + o.package); });
  (await q("SELECT admin_name, action, detail, created_at FROM admin_log WHERE detail->>'supporter_id' = $1 ORDER BY created_at DESC LIMIT 100", [String(id)])).rows.forEach(a => add(a.created_at, 'admin', 'Správa: ' + a.action + (a.admin_name ? ' (' + a.admin_name + ')' : '')));
  if (s.created_at) add(s.created_at, 'login', 'Účet založen'); if (s.activated_at) add(s.activated_at, 'login', 'Účet aktivován');
  T.sort((x, y) => new Date(y.at) - new Date(x.at));
  return T.slice(0, 1000);
}
// Discount Credit prodejci: % z ceny bez DPH podle nastavení typu stroje; prodejce = kdo zákazníka přivedl (referred_by) nebo nick v tab3
async function grantSellerCredit(s, m, price, name, purchaseId) {
  let creditMsg = '';
  try {
    if (m && price != null) {
      const pct = Number(((await q('SELECT credit_pct FROM product_offers WHERE holyos_item_id=$1', [m.id])).rows[0] || {}).credit_pct || 0);
      const seller = (await q("SELECT id, nick FROM supporters WHERE id<>$1 AND (id=$2 OR ($3::text IS NOT NULL AND lower(nick)=lower($3))) ORDER BY (id=$2) DESC NULLS LAST LIMIT 1", [s.id, s.referred_by || 0, (s.extra && s.extra.tab3 && String(s.extra.tab3).trim()) || null])).rows[0];
      if (pct > 0 && seller) {
        const amount = Math.round(Number(price) * pct) / 100;
        await q('INSERT INTO credits (supporter_id, amount_czk, note, purchase_id) VALUES ($1,$2,$3,$4)', [seller.id, amount, 'Prodej: ' + name + ' (' + ([s.first_name, s.last_name].filter(Boolean).join(' ') || s.email) + '), ' + pct + ' % z ceny bez DPH', purchaseId]);
        creditMsg = ' Prodejci ' + (seller.nick || '') + ' připsáno ' + amount.toLocaleString('cs-CZ') + ' DC.';
      }
    }
  } catch (e) { console.error('credit auto', e.message); }
  return creditMsg;
}
app.post('/admin/supporters/:id(\\d+)/purchases', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.redirect('/admin/supporters');
  let m = null; try { m = ((await loadProducts()).items || []).find(p => String(p.id) === String(req.body.item)); } catch (e) { /* ruční název */ }
  const name = m ? m.name_cs : String(req.body.custom || '').trim().slice(0, 200);
  if (!name) return res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent('Vyber prádlomat nebo zadej název.'));
  const pr = String(req.body.price || '').replace(/\s/g, '').replace(',', '.');
  const price = pr !== '' && !isNaN(Number(pr)) ? Number(pr) : (m && m.price_czk != null ? m.price_czk : null);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body.date || '') ? req.body.date : new Date().toISOString().slice(0, 10);
  const ins = await q('INSERT INTO purchases (supporter_id, holyos_item_id, product_name, price_czk, purchased_at, note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [s.id, m ? m.id : null, name, price, date, String(req.body.note || '').trim().slice(0, 500) || null]);
  const creditMsg = await grantSellerCredit(s, m, price, name, ins.rows[0].id);
  if (['standard', 'new'].includes(s.user_type)) await q("UPDATE supporters SET user_type='owner', updated_at=now() WHERE id=$1", [s.id]);
  await log(req.admin, 'purchase_add', { id: s.id, product: name });
  res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent('Nákup přidán.' + creditMsg));
}));
app.post('/admin/supporters/:id(\\d+)/credits', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.redirect('/admin/supporters');
  const amt = Number(String(req.body.amount || '').replace(/\s/g, '').replace(',', '.'));
  if (!isFinite(amt) || amt === 0) return res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent('Zadej nenulovou částku.'));
  await q('INSERT INTO credits (supporter_id, amount_czk, note) VALUES ($1,$2,$3)', [s.id, amt, String(req.body.note || '').trim().slice(0, 300) || null]);
  await log(req.admin, 'credit_add', { id: s.id, amount: amt });
  res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent('Kredit zapsán.'));
}));
app.post('/admin/credits/:cid(\\d+)/delete', requireAdmin, wrap(async (req, res) => {
  const r = await q('DELETE FROM credits WHERE id=$1 RETURNING supporter_id', [parseInt(req.params.cid, 10)]);
  await log(req.admin, 'credit_delete', { id: req.params.cid });
  res.redirect(r.rows[0] ? '/admin/supporters/' + r.rows[0].supporter_id + '?msg=' + encodeURIComponent('Pohyb smazán.') : '/admin/supporters');
}));
app.post('/admin/purchases/:pid(\\d+)', requireAdmin, wrap(async (req, res) => {
  const b = req.body, st = ['ordered', 'production', 'delivered', 'running'].includes(b.status) ? b.status : 'ordered';
  const t = (x, n) => String(x || '').trim().slice(0, n) || null;
  const r = await q('UPDATE purchases SET status=$1, serial_no=$2, location=$3, note=$4 WHERE id=$5 RETURNING supporter_id', [st, t(b.serial_no, 100), t(b.location, 300), t(b.note, 500), parseInt(req.params.pid, 10)]);
  await log(req.admin, 'purchase_update', { id: req.params.pid, status: st });
  res.redirect(r.rows[0] ? '/admin/supporters/' + r.rows[0].supporter_id + '?msg=' + encodeURIComponent('Nákup uložen.') : '/admin/supporters');
}));
app.post('/admin/purchases/:pid(\\d+)/delete', requireAdmin, wrap(async (req, res) => {
  const r = await q('DELETE FROM purchases WHERE id=$1 RETURNING supporter_id', [parseInt(req.params.pid, 10)]);
  await log(req.admin, 'purchase_delete', { id: req.params.pid });
  res.redirect(r.rows[0] ? '/admin/supporters/' + r.rows[0].supporter_id + '?msg=' + encodeURIComponent('Nákup smazán.') : '/admin/supporters');
}));
app.post('/admin/supporters/:id(\\d+)', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.status(404).send(V.errorPage('Nenalezeno', 'Uživatel neexistuje.', '/admin/supporters'));
  const email = String(req.body.email || '').trim().toLowerCase();
  try {
    const utype = USER_TYPES.includes(String(req.body.user_type)) ? String(req.body.user_type) : (s.user_type || 'standard');
    await q('UPDATE supporters SET email=$1, first_name=$2, last_name=$3, user_type=$5, updated_at=now() WHERE id=$4', [email, String(req.body.first_name || '').trim() || null, String(req.body.last_name || '').trim() || null, s.id, utype]);
    // Balíček Prověření lokality (ruční nastavení/testování): zvolený balíček → platnost 12 měsíců, pokud chybí nebo vypršela
    if (req.body.location_package !== undefined) {
      const lp = ['basic', 'plus', 'premium'].includes(String(req.body.location_package)) ? String(req.body.location_package) : null;
      if (lp) await q("UPDATE supporters SET location_package=$2, location_expires_at=CASE WHEN location_expires_at IS NULL OR location_expires_at < now() THEN now() + interval '12 months' ELSE location_expires_at END WHERE id=$1", [s.id, lp]);
      else await q('UPDATE supporters SET location_package=NULL WHERE id=$1', [s.id]);
    }
    await q('UPDATE supporters SET vybery_tester=$2, loc_app_location=$3, loc_app_finder=$4 WHERE id=$1', [s.id, req.body.vybery_tester === '1', req.body.loc_app_location === '1', req.body.loc_app_finder === '1']);
    await log(req.admin, 'update', { id: s.id, email, user_type: utype, vybery_tester: req.body.vybery_tester === '1', loc_app_location: req.body.loc_app_location === '1', loc_app_finder: req.body.loc_app_finder === '1' });
    // Ruční nastavení zůstatku DC: rozdíl proti aktuálnímu zůstatku se zapíše jako pohyb v credits (historie zůstává)
    let dcMsg = '';
    if (req.body.dc_balance != null && String(req.body.dc_balance).trim() !== '') {
      const target = Number(String(req.body.dc_balance).replace(/\s/g, '').replace(',', '.'));
      if (isFinite(target)) {
        const cur = Number(((await q('SELECT COALESCE(SUM(amount_czk),0) AS b FROM credits WHERE supporter_id=$1', [s.id])).rows[0] || {}).b || 0);
        const diff = Math.round((target - cur) * 100) / 100;
        if (diff !== 0) {
          await q('INSERT INTO credits (supporter_id, amount_czk, note) VALUES ($1,$2,$3)', [s.id, diff, 'Ruční úprava zůstatku adminem (' + (req.admin.name || req.admin.username || 'admin') + '): ' + cur.toLocaleString('cs-CZ') + ' → ' + target.toLocaleString('cs-CZ') + ' DC']);
          await log(req.admin, 'credit_set', { id: s.id, from: cur, to: target });
          dcMsg = ' DC nastaveno na ' + target.toLocaleString('cs-CZ') + '.';
        }
      }
    }
    res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent('Uloženo.' + dcMsg));
  } catch (e) { res.status(400).send(V.adminSupporterDetail({ admin: req.admin, s, error: e.code === '23505' ? 'Tento e-mail už má jiný uživatel.' : e.message, holyosUrl: HOLYOS_URL })); }
}));
// Podpora ze starého partnerského portálu (partner.bestseries.cz) — ručně zapsané souhrny
app.post('/admin/supporters/:id(\\d+)/partner-support', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.redirect('/admin/supporters');
  const num = (v) => { const t = String(v == null ? '' : v).replace(/\s|\u00a0/g, '').replace(/k[čc]|czk/ig, '').replace(',', '.'); if (t === '') return null; const n = Number(t); return isFinite(n) ? n : null; };
  const data = {
    year: parseInt(req.body.year, 10) || new Date().getFullYear(),
    total_all: num(req.body.total_all), total_year: num(req.body.total_year),
    palety: num(req.body.palety), expanze: num(req.body.expanze), neurawash: num(req.body.neurawash), opakovacky: num(req.body.opakovacky),
    network_all: num(req.body.network_all), network_year: num(req.body.network_year),
    note: String(req.body.note || '').trim().slice(0, 500) || null,
    // ruční uložení nesmí smazat měnu a údaje o načtení ze starého portálu
    currency: (s.partner_support && s.partner_support.currency) || 'CZK', network_currency: (s.partner_support && s.partner_support.network_currency) || undefined,
    synced_at: (s.partner_support && s.partner_support.synced_at) || undefined, legacy_name: (s.partner_support && s.partner_support.legacy_name) || undefined, source: (s.partner_support && s.partner_support.source) || undefined,
    updated_at: new Date().toISOString(), updated_by: req.admin.name || req.admin.username || 'admin',
  };
  // eurový účet: přepočet na Kč stejným kurzem ČNB, jaký byl uložen (bez kurzu → aktuální ČNB)
  { const pv = s.partner_support || {}; await require('./legacy-support').addCzk(data, pv.eur_rate ? { rate: pv.eur_rate, date: pv.eur_rate_date } : null); }
  await q('UPDATE supporters SET partner_support=$2, updated_at=now() WHERE id=$1', [s.id, JSON.stringify(data)]);
  await log(req.admin, 'partner_support', { id: s.id, ...data });
  res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent('Podpora z partnerského portálu uložena.'));
}));
// Načtení podpory ze starého portálu — jeden uživatel / všichni s nenulovým obratem (běží na pozadí)
const LEGACY = require('./legacy-support');
async function syncLegacySupport(s, admin) {
  const r = await LEGACY.fetchLegacySupport(s.email);
  if (!r.ok) return r;
  const prev = s.partner_support || {};
  const data = { ...prev, ...r.data, source: 'partner.bestseries.cz', synced_at: new Date().toISOString(), updated_at: new Date().toISOString(), updated_by: (admin && (admin.name || admin.username)) || 'synchronizace' };
  await q('UPDATE supporters SET partner_support=$2, updated_at=now() WHERE id=$1', [s.id, JSON.stringify(data)]);
  return { ok: true, data };
}
app.post('/admin/supporters/:id(\\d+)/partner-support/sync', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.redirect('/admin/supporters');
  const r = await syncLegacySupport(s, req.admin);
  await log(req.admin, 'partner_support_sync', { id: s.id, ok: r.ok, error: r.error || null });
  res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent(r.ok ? 'Načteno ze starého portálu: celkem ' + Number(r.data.total_all || 0).toLocaleString('cs-CZ') + ' Kč.' : 'Nepodařilo se načíst: ' + r.error));
}));
let LEGACY_JOB = { running: false, total: 0, done: 0, ok: 0, failed: 0, errors: [], started_at: null, finished_at: null };
app.post('/admin/partner-support/sync-all', requireAdmin, wrap(async (req, res) => {
  if (LEGACY_JOB.running) return res.json(LEGACY_JOB);
  // mode=missing_year → znovu jen ti, u kterých se nenačetl rok/sekce (např. eurové účty), bez ohledu na 24 h
  const missingYear = (req.body && req.body.mode) === 'missing_year';
  const rows = (await q("SELECT * FROM supporters WHERE email IS NOT NULL AND NULLIF(regexp_replace(coalesce(extra->>'obrat',''), '[^0-9.-]', '', 'g'), '') IS NOT NULL AND NULLIF(regexp_replace(coalesce(extra->>'obrat',''), '[^0-9.-]', '', 'g'), '')::numeric <> 0 AND " + (missingYear ? "partner_support IS NOT NULL AND partner_support->>'year' IS NULL" : "(partner_support IS NULL OR partner_support->>'synced_at' IS NULL OR (partner_support->>'synced_at')::timestamptz < now() - interval '24 hours')") + " ORDER BY id")).rows; // už načtené za posledních 24 h přeskočit → po restartu/redeployi se jen pokračuje
  LEGACY_JOB = { running: true, total: rows.length, done: 0, ok: 0, failed: 0, errors: [], started_at: new Date().toISOString(), finished_at: null };
  await log(req.admin, 'partner_support_sync_all', { total: rows.length });
  res.json(LEGACY_JOB);
  (async () => {
    // více souběžných „pracovníků" (každý má vlastní přihlášení/cookie) — výchozí 4, env LEGACY_SYNC_CONCURRENCY
    const queue = rows.slice();
    const workers = Math.max(1, Math.min(10, parseInt(process.env.LEGACY_SYNC_CONCURRENCY || '4', 10) || 4));
    let stop = false;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (queue.length && !stop) {
        const s = queue.shift();
        try { const r = await syncLegacySupport(s, req.admin); if (r.ok) LEGACY_JOB.ok++; else { LEGACY_JOB.failed++; if (LEGACY_JOB.errors.length < 50) LEGACY_JOB.errors.push((s.nick || s.email) + ': ' + r.error); } }
        catch (e) { LEGACY_JOB.failed++; if (LEGACY_JOB.errors.length < 50) LEGACY_JOB.errors.push((s.nick || s.email) + ': ' + e.message); }
        LEGACY_JOB.done++; LEGACY_JOB.last = s.nick || s.email; LEGACY_JOB.last_at = new Date().toISOString();
        await new Promise((r) => setTimeout(r, 150)); // šetrně ke starému serveru
        if (LEGACY_JOB.failed >= 10 && LEGACY_JOB.ok === 0) { stop = true; LEGACY_JOB.errors.push('Zastaveno — prvních 10 pokusů selhalo.'); }
      }
    }));
    LEGACY_JOB.running = false; LEGACY_JOB.finished_at = new Date().toISOString();
    console.log('[bs2] sync podpory hotovo', JSON.stringify({ ...LEGACY_JOB, errors: LEGACY_JOB.errors.slice(0, 5) }));
  })().catch((e) => { LEGACY_JOB.running = false; LEGACY_JOB.errors.push(e.message); });
}));
// celkový stav: kolik uživatelů s nenulovým obratem už má podporu načtenou (i z dřívějších běhů)
const OBRAT_NONZERO = "email IS NOT NULL AND NULLIF(regexp_replace(coalesce(extra->>'obrat',''), '[^0-9.-]', '', 'g'), '') IS NOT NULL AND NULLIF(regexp_replace(coalesce(extra->>'obrat',''), '[^0-9.-]', '', 'g'), '')::numeric <> 0";
async function legacyOverall() {
  try { const r = (await q(`SELECT count(*)::int AS eligible, count(*) FILTER (WHERE partner_support->>'synced_at' IS NOT NULL)::int AS synced FROM supporters WHERE ${OBRAT_NONZERO}`)).rows[0]; return r; }
  catch (e) { return { eligible: null, synced: null }; }
}
app.get('/admin/partner-support/sync-all', requireAdmin, wrap(async (req, res) => res.json({ ...LEGACY_JOB, overall: await legacyOverall() })));
// Hromadné zjištění pozice (Partner / VIP / VIP 2) ze starého portálu u všech s nenulovým obratem.
// Do partner_support se jen PŘIMÍCHAJÍ pole position* (jsonb ||), ostatní hodnoty podpory zůstanou.
let POS_JOB = { running: false, total: 0, done: 0, ok: 0, failed: 0, counts: {}, errors: [], started_at: null, finished_at: null };
app.post('/admin/partner-support/positions/sync-all', requireAdmin, wrap(async (req, res) => {
  if (POS_JOB.running) return res.json(POS_JOB);
  const rows = (await q(`SELECT id,email,nick FROM supporters WHERE ${OBRAT_NONZERO} AND (partner_support IS NULL OR partner_support->>'position_checked_at' IS NULL OR (partner_support->>'position_checked_at')::timestamptz < now() - interval '24 hours') ORDER BY id`)).rows;
  POS_JOB = { running: true, total: rows.length, done: 0, ok: 0, failed: 0, counts: {}, errors: [], started_at: new Date().toISOString(), finished_at: null };
  await log(req.admin, 'partner_position_sync_all', { total: rows.length });
  res.json(POS_JOB);
  (async () => {
    const queue = rows.slice();
    const workers = Math.max(1, Math.min(10, parseInt(process.env.LEGACY_SYNC_CONCURRENCY || '6', 10) || 6));
    let stop = false;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (queue.length && !stop) {
        const s = queue.shift();
        try {
          const r = await LEGACY.fetchLegacyPosition(s.email);
          if (r.ok) {
            await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [s.id, JSON.stringify(r.data)]);
            POS_JOB.ok++; const k = r.data.position || 'nezjištěno'; POS_JOB.counts[k] = (POS_JOB.counts[k] || 0) + 1;
          } else { POS_JOB.failed++; if (POS_JOB.errors.length < 50) POS_JOB.errors.push((s.nick || s.email) + ': ' + r.error); }
        } catch (e) { POS_JOB.failed++; if (POS_JOB.errors.length < 50) POS_JOB.errors.push((s.nick || s.email) + ': ' + e.message); }
        POS_JOB.done++; POS_JOB.last = s.nick || s.email;
        await new Promise((r) => setTimeout(r, 100));
        if (POS_JOB.failed >= 10 && POS_JOB.ok === 0) { stop = true; POS_JOB.errors.push('Zastaveno — prvních 10 pokusů selhalo.'); }
      }
    }));
    POS_JOB.running = false; POS_JOB.finished_at = new Date().toISOString();
    console.log('[bs2] pozice hotovo', JSON.stringify({ ...POS_JOB, errors: POS_JOB.errors.slice(0, 5) }));
  })().catch((e) => { POS_JOB.running = false; POS_JOB.finished_at = new Date().toISOString(); POS_JOB.errors.push(e.message); });
}));
app.get('/admin/partner-support/positions/sync-all', requireAdmin, wrap(async (req, res) => {
  let overall = {};
  try { overall = Object.fromEntries((await q(`SELECT coalesce(partner_support->>'position','nezjištěno') AS k, count(*)::int AS n FROM supporters WHERE ${OBRAT_NONZERO} GROUP BY 1`)).rows.map((r) => [r.k, r.n])); } catch (e) { /* jen info */ }
  res.json({ ...POS_JOB, overall });
}));
// Hromadné načtení PIV („Máte vloženo" + aktivní úroveň) ze starého portálu u všech s nenulovým obratem
let PIV_JOB = { running: false, total: 0, done: 0, ok: 0, failed: 0, withPiv: 0, sum_czk: 0, errors: [], started_at: null, finished_at: null };
app.post('/admin/partner-support/piv/sync-all', requireAdmin, wrap(async (req, res) => {
  if (PIV_JOB.running) return res.json(PIV_JOB);
  const rows = (await q(`SELECT id,email,nick FROM supporters WHERE ${OBRAT_NONZERO} AND (partner_support IS NULL OR partner_support->>'piv_checked_at' IS NULL OR (partner_support->>'piv_checked_at')::timestamptz < now() - interval '24 hours') ORDER BY id`)).rows;
  PIV_JOB = { running: true, total: rows.length, done: 0, ok: 0, failed: 0, withPiv: 0, sum_czk: 0, errors: [], started_at: new Date().toISOString(), finished_at: null };
  await log(req.admin, 'partner_piv_sync_all', { total: rows.length });
  res.json(PIV_JOB);
  (async () => {
    const queue = rows.slice();
    const workers = Math.max(1, Math.min(10, parseInt(process.env.LEGACY_SYNC_CONCURRENCY || '6', 10) || 6));
    let stop = false;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (queue.length && !stop) {
        const s = queue.shift();
        try {
          const r = await LEGACY.fetchLegacyPiv(s.email);
          if (r.ok) {
            await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [s.id, JSON.stringify(r.data)]);
            PIV_JOB.ok++; if (r.data.piv_total > 0) { PIV_JOB.withPiv++; PIV_JOB.sum_czk += Number(r.data.piv_total_czk) || 0; }
          } else { PIV_JOB.failed++; if (PIV_JOB.errors.length < 50) PIV_JOB.errors.push((s.nick || s.email) + ': ' + r.error); }
        } catch (e) { PIV_JOB.failed++; if (PIV_JOB.errors.length < 50) PIV_JOB.errors.push((s.nick || s.email) + ': ' + e.message); }
        PIV_JOB.done++; PIV_JOB.last = s.nick || s.email;
        await new Promise((r) => setTimeout(r, 100));
        if (PIV_JOB.failed >= 10 && PIV_JOB.ok === 0) { stop = true; PIV_JOB.errors.push('Zastaveno — prvních 10 pokusů selhalo.'); }
      }
    }));
    PIV_JOB.running = false; PIV_JOB.finished_at = new Date().toISOString();
    console.log('[bs2] PIV hotovo', JSON.stringify({ ...PIV_JOB, errors: PIV_JOB.errors.slice(0, 5) }));
  })().catch((e) => { PIV_JOB.running = false; PIV_JOB.finished_at = new Date().toISOString(); PIV_JOB.errors.push(e.message); });
}));
app.get('/admin/partner-support/piv/sync-all', requireAdmin, wrap(async (req, res) => {
  let overall = {};
  try { overall = (await q(`SELECT count(*) FILTER (WHERE (partner_support->>'piv_total')::numeric > 0)::int AS n, coalesce(sum((partner_support->>'piv_total_czk')::numeric) FILTER (WHERE (partner_support->>'piv_total')::numeric > 0),0)::float AS sum_czk FROM supporters WHERE partner_support->>'piv_total' ~ '^-?[0-9.]+$'`)).rows[0]; } catch (e) { /* jen info */ }
  res.json({ ...PIV_JOB, overall });
}));
app.post('/admin/supporters/:id(\\d+)/partner-piv', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.redirect('/admin/supporters');
  const r = await LEGACY.fetchLegacyPiv(s.email);
  if (r.ok) await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [s.id, JSON.stringify(r.data)]);
  res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent(r.ok ? 'PIV vloženo: ' + (r.data.piv_total != null ? Number(r.data.piv_total).toLocaleString('cs-CZ') + ' ' + (r.data.piv_currency === 'EUR' ? '€' : 'Kč') : 'nezjištěno') : 'PIV se nepodařilo načíst: ' + r.error));
}));
// Hromadné načtení úroku z EXPANZE (vloženo v expanzi, nárok od ø, % úroku, návštěvnost) u všech s nenulovým obratem
let EXP_JOB = { running: false, total: 0, done: 0, ok: 0, failed: 0, eligible: 0, errors: [], started_at: null, finished_at: null };
app.post('/admin/partner-support/expansion/sync-all', requireAdmin, wrap(async (req, res) => {
  if (EXP_JOB.running) return res.json(EXP_JOB);
  const rows = (await q(`SELECT id,email,nick FROM supporters WHERE ${OBRAT_NONZERO} AND (partner_support IS NULL OR partner_support->>'exp_checked_at' IS NULL OR (partner_support->>'exp_checked_at')::timestamptz < now() - interval '24 hours') ORDER BY id`)).rows;
  EXP_JOB = { running: true, total: rows.length, done: 0, ok: 0, failed: 0, eligible: 0, errors: [], started_at: new Date().toISOString(), finished_at: null };
  await log(req.admin, 'partner_expansion_sync_all', { total: rows.length });
  res.json(EXP_JOB);
  (async () => {
    const queue = rows.slice();
    const workers = Math.max(1, Math.min(10, parseInt(process.env.LEGACY_SYNC_CONCURRENCY || '6', 10) || 6));
    let stop = false;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (queue.length && !stop) {
        const s = queue.shift();
        try {
          const r = await LEGACY.fetchLegacyExpansion(s.email);
          if (r.ok) {
            await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [s.id, JSON.stringify(r.data)]);
            EXP_JOB.ok++; if (r.data.exp_eligible) EXP_JOB.eligible++;
          } else { EXP_JOB.failed++; if (EXP_JOB.errors.length < 50) EXP_JOB.errors.push((s.nick || s.email) + ': ' + r.error); }
        } catch (e) { EXP_JOB.failed++; if (EXP_JOB.errors.length < 50) EXP_JOB.errors.push((s.nick || s.email) + ': ' + e.message); }
        EXP_JOB.done++; EXP_JOB.last = s.nick || s.email;
        await new Promise((r) => setTimeout(r, 100));
        if (EXP_JOB.failed >= 10 && EXP_JOB.ok === 0) { stop = true; EXP_JOB.errors.push('Zastaveno — prvních 10 pokusů selhalo.'); }
      }
    }));
    EXP_JOB.running = false; EXP_JOB.finished_at = new Date().toISOString();
    console.log('[bs2] expanze hotovo', JSON.stringify({ ...EXP_JOB, errors: EXP_JOB.errors.slice(0, 5) }));
  })().catch((e) => { EXP_JOB.running = false; EXP_JOB.finished_at = new Date().toISOString(); EXP_JOB.errors.push(e.message); });
}));
app.get('/admin/partner-support/expansion/sync-all', requireAdmin, wrap(async (req, res) => {
  let overall = {};
  try { overall = (await q(`SELECT count(*) FILTER (WHERE (partner_support->>'exp_invested')::numeric > 0)::int AS n, count(*) FILTER (WHERE partner_support->>'exp_eligible' = 'true')::int AS eligible, coalesce(sum((partner_support->>'exp_invested_czk')::numeric) FILTER (WHERE (partner_support->>'exp_invested')::numeric > 0),0)::float AS sum_czk FROM supporters WHERE partner_support->>'exp_invested' ~ '^-?[0-9.]+$'`)).rows[0]; } catch (e) { /* jen info */ }
  res.json({ ...EXP_JOB, overall });
}));
app.post('/admin/supporters/:id(\\d+)/partner-expansion', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.redirect('/admin/supporters');
  const r = await LEGACY.fetchLegacyExpansion(s.email);
  if (r.ok) await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [s.id, JSON.stringify(r.data)]);
  res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent(r.ok ? 'Expanze: vloženo ' + (r.data.exp_invested != null ? Number(r.data.exp_invested).toLocaleString('cs-CZ') + (r.data.exp_currency === 'EUR' ? ' €' : ' Kč') : '?') + (r.data.exp_rate ? ', úrok ' + r.data.exp_rate : '') : 'Expanzi se nepodařilo načíst: ' + r.error));
}));
// Hromadné načtení STANDARDNÍ podpory (palety + opakovačky přes všechny roky) u všech s nenulovým obratem
let STD_JOB = { running: false, total: 0, done: 0, ok: 0, failed: 0, errors: [], started_at: null, finished_at: null };
app.post('/admin/partner-support/standard/sync-all', requireAdmin, wrap(async (req, res) => {
  if (STD_JOB.running) return res.json(STD_JOB);
  const rows = (await q(`SELECT id,email,nick FROM supporters WHERE ${OBRAT_NONZERO} AND (partner_support IS NULL OR partner_support->>'std_checked_at' IS NULL OR coalesce(partner_support->>'std_v','1') <> '8' OR (partner_support->>'std_checked_at')::timestamptz < now() - interval '24 hours') ORDER BY id`)).rows;
  STD_JOB = { running: true, total: rows.length, done: 0, ok: 0, failed: 0, errors: [], started_at: new Date().toISOString(), finished_at: null };
  await log(req.admin, 'partner_standard_sync_all', { total: rows.length });
  res.json(STD_JOB);
  (async () => {
    const queue = rows.slice();
    const workers = Math.max(1, Math.min(10, parseInt(process.env.LEGACY_SYNC_CONCURRENCY || '6', 10) || 6));
    let stop = false;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (queue.length && !stop && !STD_JOB.cancel) {
        const s = queue.shift();
        try {
          const r = await LEGACY.fetchLegacyStandard(s.email);
          if (r.ok) { await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [s.id, JSON.stringify(r.data)]); STD_JOB.ok++; }
          else { STD_JOB.failed++; if (STD_JOB.errors.length < 50) STD_JOB.errors.push((s.nick || s.email) + ': ' + r.error); }
        } catch (e) { STD_JOB.failed++; if (STD_JOB.errors.length < 50) STD_JOB.errors.push((s.nick || s.email) + ': ' + e.message); }
        STD_JOB.done++; STD_JOB.last = s.nick || s.email;
        await new Promise((r) => setTimeout(r, 100));
        if (STD_JOB.failed >= 10 && STD_JOB.ok === 0) { stop = true; STD_JOB.errors.push('Zastaveno — prvních 10 pokusů selhalo.'); }
      }
    }));
    STD_JOB.running = false; STD_JOB.finished_at = new Date().toISOString();
    console.log('[bs2] standardní podpora hotovo', JSON.stringify({ ...STD_JOB, errors: STD_JOB.errors.slice(0, 5) }));
  })().catch((e) => { STD_JOB.running = false; STD_JOB.finished_at = new Date().toISOString(); STD_JOB.errors.push(e.message); });
}));
app.get('/admin/partner-support/standard/sync-all', requireAdmin, wrap(async (req, res) => {
  let overall = {};
  try { overall = (await q(`SELECT count(*) FILTER (WHERE (partner_support->>'std_total')::numeric > 0)::int AS n, coalesce(sum((partner_support->>'std_total_czk')::numeric),0)::float AS sum_czk FROM supporters WHERE partner_support->>'std_total' ~ '^-?[0-9.]+$'`)).rows[0]; } catch (e) { /* jen info */ }
  res.json({ ...STD_JOB, overall });
}));
// Hromadný součet nákupů EXPANZE (EX podpora) — samostatná úloha; čte stejný Přehled podpory po letech, ale značí si vlastní průchod (ex_v / ex_checked_at)
let EXN_JOB = { running: false, total: 0, done: 0, ok: 0, failed: 0, errors: [], started_at: null, finished_at: null };
app.post('/admin/partner-support/expanze/sync-all', requireAdmin, wrap(async (req, res) => {
  if (EXN_JOB.running) return res.json(EXN_JOB);
  const onlyBadRun = req.query.only === 'bad';
  const rows = onlyBadRun ? (await q(`SELECT id,email,nick FROM supporters WHERE partner_support->'std_check'->>'ok' = 'false' ORDER BY id`)).rows : (await q(`SELECT id,email,nick FROM supporters WHERE ${OBRAT_NONZERO} AND (partner_support IS NULL OR partner_support->>'ex_checked_at' IS NULL OR coalesce(partner_support->>'ex_v','1') <> '8' OR (partner_support->>'ex_checked_at')::timestamptz < now() - interval '24 hours') ORDER BY id`)).rows;
  EXN_JOB = { running: true, total: rows.length, done: 0, ok: 0, failed: 0, sedi: 0, nesedi: 0, errors: [], started_at: new Date().toISOString(), finished_at: null };
  await log(req.admin, 'partner_expanze_sync_all', { total: rows.length });
  res.json(EXN_JOB);
  (async () => {
    const queue = rows.slice();
    const workers = Math.max(1, Math.min(10, parseInt(process.env.LEGACY_SYNC_CONCURRENCY || '6', 10) || 6));
    let stop = false;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (queue.length && !stop && !EXN_JOB.cancel) {
        const s = queue.shift();
        try {
          const r = await LEGACY.fetchLegacyStandard(s.email);
          if (r.ok) { await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [s.id, JSON.stringify({ ...r.data, ex_v: 8, ex_checked_at: new Date().toISOString() })]); EXN_JOB.ok++; if (r.data.std_check && r.data.std_check.ok) EXN_JOB.sedi++; else EXN_JOB.nesedi++; }
          else { EXN_JOB.failed++; if (EXN_JOB.errors.length < 50) EXN_JOB.errors.push((s.nick || s.email) + ': ' + r.error); }
        } catch (e) { EXN_JOB.failed++; if (EXN_JOB.errors.length < 50) EXN_JOB.errors.push((s.nick || s.email) + ': ' + e.message); }
        EXN_JOB.done++; EXN_JOB.last = s.nick || s.email;
        await new Promise((r) => setTimeout(r, 100));
        if (EXN_JOB.failed >= 10 && EXN_JOB.ok === 0) { stop = true; EXN_JOB.errors.push('Zastaveno — prvních 10 pokusů selhalo.'); }
      }
    }));
    EXN_JOB.running = false; EXN_JOB.finished_at = new Date().toISOString();
    console.log('[bs2] EX podpora hotovo', JSON.stringify({ ...EXN_JOB, errors: EXN_JOB.errors.slice(0, 5) }));
  })().catch((e) => { EXN_JOB.running = false; EXN_JOB.finished_at = new Date().toISOString(); EXN_JOB.errors.push(e.message); });
}));
// Zastavení běžící úlohy ST/EX (dokončí rozdělané účty a skončí)
app.post('/admin/partner-support/sync-stop', requireAdmin, wrap(async (req, res) => {
  STD_JOB.cancel = true; EXN_JOB.cancel = true;
  res.json({ ok: true });
}));
app.get('/admin/partner-support/expanze/sync-all', requireAdmin, wrap(async (req, res) => {
  let overall = {};
  try { overall = (await q(`SELECT count(*) FILTER (WHERE ${EX_CZK} > 0)::int AS n, coalesce(sum(${EX_CZK}),0)::float AS sum_czk, count(*) FILTER (WHERE partner_support->'std_check'->>'ok' = 'true')::int AS chk_ok, count(*) FILTER (WHERE partner_support->'std_check'->>'ok' = 'false')::int AS chk_bad, count(*) FILTER (WHERE partner_support->'std_check' IS NULL AND partner_support->>'std_checked_at' IS NOT NULL)::int AS chk_none FROM supporters WHERE partner_support IS NOT NULL`)).rows[0]; } catch (e) { /* jen info */ }
  res.json({ ...EXN_JOB, overall });
}));
app.post('/admin/supporters/:id(\\d+)/partner-standard', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.redirect('/admin/supporters');
  const r = await LEGACY.fetchLegacyStandard(s.email);
  if (r.ok) await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [s.id, JSON.stringify(r.data)]);
  res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent(r.ok ? 'Standardní podpora (palety + opakovačky + balíčky, všechny roky): ' + Number(r.data.std_total).toLocaleString('cs-CZ') + (r.data.std_currency === 'EUR' ? ' €' : ' Kč') : 'Standardní podporu se nepodařilo načíst: ' + r.error));
}));
// ── Přenos VŠECH dat ze starého portálu (všechny stránky menu + podpora po letech + AJAX hodnoty) ──
const COLLECT = require('./legacy-collect');
async function saveLegacyCollect(sid, r) {
  for (const [key, data] of Object.entries(r.sections || {})) {
    await q("INSERT INTO legacy_snapshots (supporter_id, section, data, fetched_at) VALUES ($1,$2,$3,now()) ON CONFLICT (supporter_id, section) DO UPDATE SET data=EXCLUDED.data, fetched_at=now()", [sid, key, JSON.stringify(data)]);
  }
  const cur = (await q('SELECT partner_support FROM supporters WHERE id=$1', [sid])).rows[0];
  const m = { ...((cur && cur.partner_support) || {}), ...(r.partner || {}) };
  if (r.partner && r.partner.std_currency) m.currency = r.partner.std_currency;
  m.synced_at = new Date().toISOString(); m.source = 'partner.bestseries.cz';
  try { await LEGACY.addCzk(m, m.eur_rate ? { rate: m.eur_rate, date: m.eur_rate_date } : null); } catch (e) { /* bez kurzu */ }
  await q('UPDATE supporters SET partner_support=$2 WHERE id=$1', [sid, JSON.stringify(m)]);
}
let COLLECT_JOB = { running: false, total: 0, done: 0, ok: 0, failed: 0, pages_ok: 0, pages_failed: 0, errors: [], started_at: null, finished_at: null };
app.post('/admin/legacy/collect-all', requireAdmin, wrap(async (req, res) => {
  if (COLLECT_JOB.running) return res.json(COLLECT_JOB);
  const b = req.body || {}; const all = !!b.all; const force = !!b.force;
  const where = [all ? 'email IS NOT NULL' : OBRAT_NONZERO];
  if (!force) where.push("(partner_support IS NULL OR partner_support->>'legacy_collected_at' IS NULL OR (partner_support->>'legacy_collected_at')::timestamptz < now() - interval '24 hours')");
  const rows = (await q(`SELECT id,email,nick FROM supporters WHERE ${where.join(' AND ')} ORDER BY id`)).rows;
  COLLECT_JOB = { running: true, scope: all ? 'všichni' : 'obrat ≠ 0', total: rows.length, done: 0, ok: 0, failed: 0, pages_ok: 0, pages_failed: 0, errors: [], started_at: new Date().toISOString(), finished_at: null };
  await log(req.admin, 'legacy_collect_all', { total: rows.length, all, force });
  res.json(COLLECT_JOB);
  (async () => {
    const queue = rows.slice();
    const workers = Math.max(1, Math.min(10, parseInt(process.env.LEGACY_COLLECT_CONCURRENCY || '4', 10) || 4));
    let stop = false;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (queue.length && !stop) {
        const s = queue.shift();
        try {
          const r = await COLLECT.collectAll(s.email, { concurrency: 3 });
          if (r.ok) {
            await saveLegacyCollect(s.id, r); COLLECT_JOB.ok++;
            for (const v of Object.values(r.sections)) { if (v.ok) COLLECT_JOB.pages_ok++; else COLLECT_JOB.pages_failed++; }
            if (r.errors.length && COLLECT_JOB.errors.length < 80) COLLECT_JOB.errors.push((s.nick || s.email) + ': ' + r.errors.slice(0, 3).join(', '));
          } else { COLLECT_JOB.failed++; if (COLLECT_JOB.errors.length < 80) COLLECT_JOB.errors.push((s.nick || s.email) + ': ' + r.error); }
        } catch (e) { COLLECT_JOB.failed++; if (COLLECT_JOB.errors.length < 80) COLLECT_JOB.errors.push((s.nick || s.email) + ': ' + e.message); }
        COLLECT_JOB.done++; COLLECT_JOB.last = s.nick || s.email;
        if (COLLECT_JOB.failed >= 10 && COLLECT_JOB.ok === 0) { stop = true; COLLECT_JOB.errors.push('Zastaveno — prvních 10 uživatelů selhalo.'); }
      }
    }));
    COLLECT_JOB.running = false; COLLECT_JOB.finished_at = new Date().toISOString();
    console.log('[bs2] přenos všech dat hotovo', JSON.stringify({ ...COLLECT_JOB, errors: COLLECT_JOB.errors.slice(0, 5) }));
  })().catch((e) => { COLLECT_JOB.running = false; COLLECT_JOB.finished_at = new Date().toISOString(); COLLECT_JOB.errors.push(e.message); });
}));
app.get('/admin/legacy/collect-all', requireAdmin, wrap(async (req, res) => {
  let overall = {};
  try { overall = (await q(`SELECT count(*) FILTER (WHERE partner_support->>'legacy_collected_at' IS NOT NULL)::int AS collected, count(*) FILTER (WHERE ${OBRAT_NONZERO})::int AS eligible FROM supporters`)).rows[0]; } catch (e) { /* jen info */ }
  res.json({ ...COLLECT_JOB, errors: (COLLECT_JOB.errors || []).slice(-30), overall });
}));
app.post('/admin/supporters/:id(\\d+)/legacy-collect', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.redirect('/admin/supporters');
  const r = await COLLECT.collectAll(s.email, { concurrency: 3 });
  if (r.ok) await saveLegacyCollect(s.id, r);
  await log(req.admin, 'legacy_collect', { id: s.id, ok: r.ok, error: r.error || null });
  const okN = r.ok ? Object.values(r.sections).filter((v) => v.ok).length : 0;
  res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent(r.ok ? 'Starý portál: načteno ' + okN + '/' + COLLECT.SECTIONS.length + ' oblastí' + (r.errors.length ? ' (problémy: ' + r.errors.slice(0, 3).join(', ') + ')' : '') : 'Nepodařilo se načíst: ' + r.error));
}));
// Pozice jednoho uživatele (tlačítko v detailu)
app.post('/admin/supporters/:id(\\d+)/partner-position', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id); if (!s) return res.redirect('/admin/supporters');
  const r = await LEGACY.fetchLegacyPosition(s.email);
  if (r.ok) await q("UPDATE supporters SET partner_support = coalesce(partner_support,'{}'::jsonb) || $2::jsonb WHERE id=$1", [s.id, JSON.stringify(r.data)]);
  res.redirect('/admin/supporters/' + s.id + '?msg=' + encodeURIComponent(r.ok ? 'Pozice ve starém portálu: ' + (r.data.position || 'nezjištěno') : 'Pozici se nepodařilo zjistit: ' + r.error));
}));
// Seznam uživatelů s načtenou podporou (od posledně načtených) — ruční kontrola
// Export do Excelu: všichni uživatelé s nenulovou podporou ze starého portálu (seřazeno podle Celkem v Kč)
app.get('/admin/partner-support/export.xlsx', requireAdmin, wrap(async (req, res) => {
  const XLSX = require('xlsx');
  const rows = (await q("SELECT id,email,first_name,last_name,nick,status,user_type,extra->>'obrat' AS obrat,partner_support AS p FROM supporters WHERE partner_support IS NOT NULL AND partner_support->>'total_all' ~ '^-?[0-9.]+$' AND (partner_support->>'total_all')::numeric > 0")).rows;
  const n = (v) => (v == null || v === '' || !isFinite(Number(v)) ? null : Number(v));
  // jména ze starého importu obsahují HTML entity (&Scaron;trbka, Blah&aacute;č) a text „NULL"
  const ENT = { aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', yacute: 'ý', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Yacute: 'Ý', scaron: 'š', Scaron: 'Š', ccaron: 'č', Ccaron: 'Č', rcaron: 'ř', Rcaron: 'Ř', zcaron: 'ž', Zcaron: 'Ž', ecaron: 'ě', Ecaron: 'Ě', ncaron: 'ň', Ncaron: 'Ň', tcaron: 'ť', Tcaron: 'Ť', dcaron: 'ď', Dcaron: 'Ď', uring: 'ů', Uring: 'Ů', ouml: 'ö', uuml: 'ü', auml: 'ä', Ouml: 'Ö', Uuml: 'Ü', Auml: 'Ä', ocirc: 'ô', lcaron: 'ľ', Lcaron: 'Ľ', lacute: 'ĺ', racute: 'ŕ', amp: '&', quot: '"', apos: "'", nbsp: ' ', lt: '<', gt: '>' };
  const txt = (v) => { const s = String(v == null ? '' : v).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e] || m)).trim(); return /^null$/i.test(s) ? '' : s; };
  const czkOf = (p) => (p.currency === 'EUR' ? n(p.total_all_czk) : n(p.total_all));
  rows.sort((a, b) => (czkOf(b.p) || 0) - (czkOf(a.p) || 0));
  const data = rows.map((r, i) => { const p = r.p || {}; const eur = p.currency === 'EUR';
    return { '#': i + 1, 'Příjmení': txt(r.last_name), 'Jméno': txt(r.first_name), 'Nick': txt(r.nick), 'E-mail': r.email, 'Stav': r.status, 'Typ': r.user_type || '',
      'Pozice (starý portál)': p.position || '', 'PIV vloženo (v měně účtu)': n(p.piv_total), 'PIV vloženo (Kč)': n(p.piv_total_czk), 'PIV úrok měsíčně': p.piv_rate || '', 'PIV nárok od ø': p.piv_tier_visits || '', 'Standardní podpora — palety (všechny roky)': n(p.std_palety_all), 'Standardní podpora — opakovačky (všechny roky)': n(p.std_opakovacky_all), 'Standardní podpora — balíčky (všechny roky)': n(p.std_balicky_all), 'Standardní podpora — likvidní (všechny roky)': n(p.std_likvidni_all), 'Standardní podpora — ostatní sekce': n(p.std_ostatni_all), 'Standardní podpora celkem (v měně účtu)': n(p.std_total), 'Standardní podpora celkem (Kč)': n(p.std_total_czk), 'Expanze + standardní podpora (Kč)': (p.exp_invested_czk != null || p.std_total_czk != null) ? (Number(p.exp_invested_czk) || 0) + (Number(p.std_total_czk) || 0) : null, 'Standardní podpora po letech': p.std_by_year ? Object.keys(p.std_by_year).sort().reverse().map((y) => y + ': ' + Math.round((Number(p.std_by_year[y].palety) || 0) + (Number(p.std_by_year[y].opakovacky) || 0))).join('; ') : '', 'Vloženo v expanzi (v měně účtu)': n(p.exp_invested), 'Vloženo v expanzi (Kč)': n(p.exp_invested_czk), 'Expanze úrok měsíčně': p.exp_rate || '', 'Expanze nárok od ø': n(p.exp_limit_from), 'Expanze nárok tento měsíc': p.exp_eligible == null ? '' : (p.exp_eligible ? 'ano' : 'ne'), 'Návštěvnost tento měsíc ø': n(p.exp_visits_month), 'Návštěvnost minulý měsíc ø': n(p.exp_visits_prev), 'Expanze zbývá podpořit': n(p.exp_remaining), 'Celkem podpořil (v měně účtu: Kč nebo €)': n(p.total_all), 'Měna účtu': eur ? 'EUR' : 'CZK', 'Celkem podpořil (Kč)': czkOf(p),
      'Kurz ČNB': eur ? n(p.eur_rate) : null, 'Datum kurzu': eur ? (p.eur_rate_date || '') : '',
      'Aktuální rok': n(p.year), 'V aktuálním roce (v měně účtu)': n(p.total_year), 'V aktuálním roce (Kč)': eur ? n(p.total_year_czk) : n(p.total_year),
      'Palety': n(p.palety), 'Expanze': n(p.expanze), 'NeuraWash': n(p.neurawash), 'Opakovačky': n(p.opakovacky),
      'Obrat sítě od počátku': n(p.network_all), 'Obrat ze starého importu (není podpora)': n(String(r.obrat || '').replace(/[^0-9.-]/g, '')), 'Načteno ze starého portálu': p.synced_at ? new Date(p.synced_at).toLocaleString('cs-CZ') : '',
      'Odkaz BS2': (process.env.BS2_PUBLIC_URL || 'https://www.bestseries2.cz') + '/admin/supporters/' + r.id };
  });
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = [4, 18, 14, 16, 30, 9, 10, 12, 8, 16, 16, 9, 11, 6, 14, 12, 11, 11, 11, 11, 14, 20, 42].map((w) => ({ wch: w }));
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: data.length, c: Object.keys(data[0] || { a: 1 }).length - 1 } }) };
  XLSX.utils.book_append_sheet(wb, ws, 'Podpora');
  const sum = (f) => data.reduce((a, d) => a + (Number(d[f]) || 0), 0);
  const cz = data.filter((d) => d['Měna účtu'] === 'CZK'), eu = data.filter((d) => d['Měna účtu'] === 'EUR');
  const sumWs = XLSX.utils.aoa_to_sheet([
    ['Souhrn podpory ze starého portálu', ''], ['Export', new Date().toLocaleString('cs-CZ')], ['', ''],
    ['Korunové účty', cz.length], ['Podpořili v Kč', cz.reduce((a, d) => a + (d['Celkem podpořil (v měně účtu: Kč nebo €)'] || 0), 0)],
    ['Eurové účty', eu.length], ['Podpořili v €', eu.reduce((a, d) => a + (d['Celkem podpořil (v měně účtu: Kč nebo €)'] || 0), 0)], ['Eura přepočtená na Kč (ČNB)', eu.reduce((a, d) => a + (d['Celkem podpořil (Kč)'] || 0), 0)],
    ['', ''], ['Celkem v Kč', sum('Celkem podpořil (Kč)')], ['Uživatelů celkem', data.length],
  ]);
  sumWs['!cols'] = [{ wch: 32 }, { wch: 20 }];
  XLSX.utils.book_append_sheet(wb, sumWs, 'Souhrn');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  await log(req.admin, 'partner_support_export', { rows: data.length });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="podpora-uzivatelu-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(buf);
}));
// Diagnostika: které sekce Přehledu podpory BS2 u uživatelů našlo (součet a počet lidí podle názvu sekce)
app.get('/admin/support-sections', requireAdmin, wrap(async (req, res) => {
  const rows = (await q(`SELECT sec.name AS name, count(DISTINCT s.id)::int AS users, count(*)::int AS year_rows, coalesce(sum(CASE WHEN sec.val ~ '^-?[0-9.]+$' THEN sec.val::numeric END),0)::float AS total
    FROM supporters s, jsonb_each(s.partner_support->'std_by_year') y(year, rec), jsonb_each_text(y.rec->'sections') sec(name, val)
    WHERE s.partner_support ? 'std_by_year' GROUP BY sec.name ORDER BY total DESC`)).rows;
  const n0 = (v) => Math.round(Number(v) || 0).toLocaleString('cs-CZ');
  const known = { palety: 'ST (palety)', 'opakovačky': 'ST (opakovačky)', opakovacky: 'ST (opakovačky)', expanze: 'EX (expanze)', neurawash: 'NeuraWash (mimo ST i EX)' };
  res.send(V.adminLayout('Sekce podpory', 'vyb', req.admin, `<h1 style="margin:0 0 6px">Sekce Přehledu podpory <span class="muted" style="font-size:14px;font-weight:500">co BS2 našlo u uživatelů</span></h1>
  <p class="small muted">Součty za všechny roky a uživatele podle názvu sekce na starém portálu. Do ST podpory se počítají jen palety a opakovačky, do EX jen expanze. Cokoli jiného (balíčky, likvidní, neznámé názvy) se nezapočítává.</p>
  <div class="card" style="overflow-x:auto"><table><thead><tr><th>Název sekce na portálu</th><th>Započítá se jako</th><th style="text-align:right">Uživatelů</th><th style="text-align:right">Součet (měna účtu)</th></tr></thead><tbody>${rows.map(r => `<tr><td><b>${V.esc(r.name)}</b></td><td>${V.esc(known[String(r.name).toLowerCase()] || 'NEZAPOČÍTÁVÁ SE')}</td><td style="text-align:right">${n0(r.users)}</td><td style="text-align:right">${n0(r.total)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Žádná data.</td></tr>'}</tbody></table></div>`, HOLYOS_URL));
}));
// Export nákupů EXPANZE: list „Souhrn" (součet po letech, kontrola proti „Celkem" portálu) + list „Nákupy" (každý jednotlivý nákup)
app.get('/admin/expanze.xlsx', requireAdmin, wrap(async (req, res) => {
  const XLSX = require('xlsx');
  const rows = (await q("SELECT id,email,first_name,last_name,nick,partner_support AS p FROM supporters WHERE partner_support ? 'std_by_year' ORDER BY lower(coalesce(last_name,'')), lower(coalesce(first_name,'')), email")).rows;
  const ENT = { aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', yacute: 'ý', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Yacute: 'Ý', scaron: 'š', Scaron: 'Š', ccaron: 'č', Ccaron: 'Č', rcaron: 'ř', Rcaron: 'Ř', zcaron: 'ž', Zcaron: 'Ž', ecaron: 'ě', Ecaron: 'Ě', ncaron: 'ň', Ncaron: 'Ň', tcaron: 'ť', Tcaron: 'Ť', dcaron: 'ď', Dcaron: 'Ď', uring: 'ů', Uring: 'Ů', amp: '&', quot: '"', apos: "'", nbsp: ' ' };
  const txt = (v) => { const s = String(v == null ? '' : v).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e] || m)).trim(); return /^null$/i.test(s) ? '' : s; };
  const r2 = (n) => Math.round(Number(n) * 100) / 100;
  const yearSet = new Set(); rows.forEach(r => Object.keys((r.p && r.p.std_by_year) || {}).forEach(y => yearSet.add(y)));
  const years = [...yearSet].sort();
  const summary = [], purchases = [];
  for (const r of rows) {
    const p = r.p || {}, by = p.std_by_year || {};
    const rec = { 'Příjmení': txt(r.last_name), 'Jméno': txt(r.first_name), 'E-mail': r.email, 'Měna': p.std_currency || 'CZK' };
    let total = 0, count = 0, portal = 0, bad = false, haveRows = true;
    for (const y of years) {
      const yr = by[y];
      if (!yr) { rec['EX ' + y] = null; continue; }
      const er = Array.isArray(yr.expanze_rows) ? yr.expanze_rows : null;
      let sum;
      if (er && er.length) { sum = r2(er.reduce((a, x) => a + Number(x[1] || 0), 0)); er.forEach(x => purchases.push({ 'E-mail': r.email, 'Příjmení': txt(r.last_name), 'Jméno': txt(r.first_name), 'Rok': Number(y), 'Datum': x[0], 'Částka': Number(x[1]) })); count += er.length; }
      else { sum = r2(yr.expanze || 0); if (sum > 0) haveRows = false; }
      rec['EX ' + y] = sum; total += sum;
      const chk = (yr.checks || []).find(c => /^expanze$/i.test(c.s));
      if (chk) { portal += Number(chk.p || 0); if (!chk.ok) bad = true; } else if (sum > 0) { haveRows = false; }
    }
    rec['EX podpora celkem (součet nákupů)'] = r2(total); rec['Počet nákupů'] = count;
    rec['Celkem expanze podle portálu (součet „Celkem" sekcí)'] = r2(portal); rec['Rozdíl (portál − součet nákupů)'] = r2(portal - total);
    rec['Kontrola'] = !haveRows ? 'neověřeno (načti znovu)' : (bad || Math.abs(portal - total) > 0.5) ? 'NESEDÍ' : 'sedí';
    rec['Odkaz BS2'] = (process.env.BS2_PUBLIC_URL || 'https://www.bestseries2.cz') + '/admin/supporters/' + r.id;
    summary.push(rec);
  }
  const wb = XLSX.utils.book_new();
  const ws1 = XLSX.utils.json_to_sheet(summary);
  ws1['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: summary.length, c: Object.keys(summary[0] || { a: 1 }).length - 1 } }) };
  XLSX.utils.book_append_sheet(wb, ws1, 'Souhrn');
  const ws2 = XLSX.utils.json_to_sheet(purchases);
  ws2['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: purchases.length, c: 5 } }) };
  XLSX.utils.book_append_sheet(wb, ws2, 'Nákupy');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  await log(req.admin, 'expanze_export', { users: summary.length, purchases: purchases.length });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="expanze-nakupy-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(buf);
}));
// Náhodný vzorek účtů k ruční kontrole proti portálu (Excel: souhrn + rozpis po letech) — míchá korunové, eurové a smíšené účty
app.get('/admin/vybery-vzorek.xlsx', requireAdmin, wrap(async (req, res) => {
  const XLSX = require('xlsx');
  const n = Math.min(40, Math.max(3, parseInt(req.query.n || '15', 10) || 15));
  const base = `partner_support->>'std_checked_at' IS NOT NULL AND partner_support->'std_by_year' IS NOT NULL`;
  const pick = async (cond, lim) => (await q(`SELECT id,nick,email,first_name,last_name, partner_support AS p FROM supporters WHERE ${base} AND ${cond} AND (coalesce((partner_support->>'std_total')::numeric,0) > 0 OR coalesce((partner_support->>'std_expanze_all')::numeric,0) > 0) ORDER BY random() LIMIT ${lim}`)).rows;
  const nMixed = Math.max(1, Math.round(n / 5)), nEur = Math.round(n * 0.4);
  let rows = await pick(`(partner_support->>'std_mixed') = 'true'`, nMixed);
  rows = rows.concat(await pick(`coalesce(partner_support->>'std_mixed','false') <> 'true' AND partner_support->>'std_currency' = 'EUR'`, nEur));
  const have = new Set(rows.map((r) => r.id));
  const czk = (await pick(`coalesce(partner_support->>'std_mixed','false') <> 'true' AND coalesce(partner_support->>'std_currency','CZK') <> 'EUR'`, n)).filter((r) => !have.has(r.id));
  rows = rows.concat(czk).slice(0, n);
  const nn = (v) => (v == null || v === '' || !isFinite(Number(v)) ? null : Number(v));
  const sum = [], years = [];
  rows.forEach((r, i) => {
    const p = r.p || {};
    sum.push({ '#': i + 1, 'Jméno': [r.last_name, r.first_name].filter(Boolean).join(' '), 'Nick': r.nick || '', 'E-mail': r.email, 'Měna účtu': p.std_mixed ? 'SMÍŠENÉ (v Kč)' : (p.std_currency || 'CZK'),
      'ST podpora (měna)': nn(p.std_total), 'EX podpora (měna)': nn(p.std_expanze_all), 'ST podpora (Kč)': nn(p.std_total_czk), 'EX podpora (Kč)': nn(p.std_expanze_czk != null ? p.std_expanze_czk : p.std_expanze_all),
      'Palety': nn(p.std_palety_all), 'Opakovačky': nn(p.std_opakovacky_all), 'Balíčky': nn(p.std_balicky_all), 'Likvidní (není v ST)': nn(p.std_likvidni_all), 'Ostatní (není v ST)': nn(p.std_ostatni_all), 'NeuraWash (není v ST)': nn(p.std_neurawash_all),
      'Kontrola čtení': p.std_check && p.std_check.ok ? 'sedí' : 'NESEDÍ',
      'ST podle portálu (vyplnit)': '', 'EX podle portálu (vyplnit)': '', 'Sedí? (ano/ne)': '' });
    const by = p.std_by_year || {};
    for (const y of Object.keys(by).sort()) { const b = by[y]; const cur = b.cur || {};
      years.push({ '#': i + 1, 'Nick': r.nick || r.email, 'Rok': Number(y), 'Měna palet': cur.palety || '', 'Palety': nn(b.palety), 'Opakovačky': nn(b.opakovacky), 'Balíčky': nn(b.balicky), 'ST součet (palety+opak.+balíčky)': (nn(b.palety) || 0) + (nn(b.opakovacky) || 0) + (nn(b.balicky) || 0),
        'Likvidní': nn(b.likvidni), 'Ostatní': nn(b.ostatni), 'Expanze (EX)': nn(b.expanze), 'NeuraWash': nn(b.neurawash), 'Podpořil v roce (portál)': nn(b.total_year),
        'Kontrola sekcí': Array.isArray(b.checks) ? b.checks.map((c) => `${c.s}: ${c.n}× ${c.ok ? 'sedí' : 'NESEDÍ'}`).join('; ') : '' }); }
  });
  const wb = XLSX.utils.book_new();
  const w1 = XLSX.utils.json_to_sheet(sum); w1['!cols'] = [4, 24, 16, 30, 14, 14, 14, 14, 14, 12, 12, 12, 14, 14, 14, 12, 16, 16, 12].map((w) => ({ wch: w }));
  const w2 = XLSX.utils.json_to_sheet(years); w2['!cols'] = [4, 18, 7, 10, 12, 12, 12, 16, 12, 12, 14, 12, 16, 50].map((w) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, w1, 'Vzorek'); XLSX.utils.book_append_sheet(wb, w2, 'Po letech');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  await log(req.admin, 'vybery_vzorek_export', { n: rows.length });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="vybery-vzorek-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(buf);
}));
// Diagnostika nesedících: souhrn podle sekce + vzorky řádků, které se nepodařilo přečíst (JSON)
app.get('/admin/vybery-diag', requireAdmin, wrap(async (req, res) => {
  const rows = (await q(`SELECT id,nick,email,partner_support->>'std_currency' AS cur, partner_support->'std_check'->'bad' AS bad FROM supporters WHERE partner_support->'std_check'->>'ok' = 'false'`)).rows;
  const bySec = {}, samples = []; let entries = 0;
  for (const r of rows) for (const b of (Array.isArray(r.bad) ? r.bad : [])) {
    entries++;
    const key = (b.section || '(rok celkem)') + ' · ' + (r.cur || 'CZK');
    bySec[key] = (bySec[key] || 0) + 1;
    samples.push({ id: r.id, nick: r.nick, cur: r.cur, y: b.y, section: b.section, portal: b.portal, parsed: b.parsed, diff: b.diff, rows: b.rows, sample: b.sample || null });
  }
  samples.sort((a, b2) => Math.abs(b2.diff || 0) - Math.abs(a.diff || 0));
  const withSample = samples.filter((x) => x.sample);
  const cm = (await q(`SELECT id,nick,partner_support->>'std_currency' AS cur, partner_support->'std_cur_flags' AS f FROM supporters WHERE partner_support->>'std_cur_mismatch'='true' ORDER BY id LIMIT 300`)).rows;
  const curMismatch = cm.map((r) => ({ id: r.id, nick: r.nick, cur: r.cur, flags: r.f }));
  res.json({ cur_mismatch_users: curMismatch.length, cur_mismatch: curMismatch.slice(0, 40), users_nesedi: rows.length, entries, by_section: bySec, samples_with_text: withSample.slice(0, 25), samples_largest_diff: samples.slice(0, 15) });
}));
// Export seznamu Výběry s aktuálním filtrem (q, s=jen s podporou, n=jen nesedí) do Excelu
app.get('/admin/vybery.xlsx', requireAdmin, wrap(async (req, res) => {
  const XLSX = require('xlsx');
  const qs = String(req.query.q || '').trim().slice(0, 80);
  const params = [], where = ["status='active'"];
  if (req.query.s === '1') where.push(`(coalesce(CASE WHEN partner_support->>'std_total' ~ '^-?[0-9.]+$' THEN (partner_support->>'std_total')::numeric END,0) > 0 OR coalesce(${EX_CZK},0) > 0)`);
  if (req.query.n === '1') where.push(`partner_support->'std_check'->>'ok' = 'false'`);
  if (req.query.c === '1') where.push(`partner_support->>'std_cur_mismatch' = 'true'`);
  if (req.query.u === '1') where.push(`coalesce(partner_support->>'man_checked','false') <> 'true'`);
  if (req.query.e === '1') where.push(`(partner_support->>'std_currency' = 'EUR' OR partner_support->>'currency' = 'EUR' OR partner_support->>'std_mixed' = 'true' OR partner_support->>'std_cur_mismatch' = 'true')`);
  if (qs) { params.push('%' + qs.toLowerCase() + '%'); where.push(`(lower(email) LIKE $1 OR lower(coalesce(first_name,'')) LIKE $1 OR lower(coalesce(last_name,'')) LIKE $1 OR lower(coalesce(nick,'')) LIKE $1)`); }
  const rows = (await q(`SELECT id,email,first_name,last_name,nick, partner_support->>'std_cur_mismatch' AS cur_mm, partner_support->'std_cur_flags' AS cur_flags, partner_support->>'ov_st' AS ov_st, partner_support->>'man_checked' AS man_checked, partner_support->>'man_checked_at' AS man_at, partner_support->>'man_note' AS man_note,
      partner_support->>'position' AS pos, partner_support->>'piv_total' AS piv_total, partner_support->>'piv_currency' AS piv_currency,
      partner_support->>'std_currency' AS cur, partner_support->>'std_total' AS std_total, partner_support->>'std_total_czk' AS std_total_czk,
      partner_support->>'std_palety_all' AS palety, partner_support->>'std_opakovacky_all' AS opak, partner_support->>'std_expanze_all' AS expanze,
      ${EX_CZK} AS ex_czk, partner_support->'std_check'->>'ok' AS std_check_ok, partner_support->'std_check'->'bad' AS bad
      FROM supporters WHERE ${where.join(' AND ')} ORDER BY lower(coalesce(last_name,'')), lower(coalesce(first_name,'')), email LIMIT 10000`, params)).rows;
  const n = (v) => (v == null || v === '' || !isFinite(Number(v)) ? null : Number(v));
  const data = rows.map((r, i) => {
    const st = n(r.std_total_czk), ex = n(r.ex_czk);
    let bad = ''; try { bad = Array.isArray(r.bad) ? r.bad.map((b) => (typeof b === 'string' ? b : JSON.stringify(b))).join(' | ') : ''; } catch (e) { /* bez detailu */ }
    return { '#': i + 1, 'Pozice': r.pos || '', 'Příjmení': r.last_name || '', 'Jméno': r.first_name || '', 'Nick': r.nick || '', 'E-mail': r.email,
      'Měna účtu': r.cur || 'CZK', 'Palety (měna účtu)': n(r.palety), 'Opakovačky (měna účtu)': n(r.opak), 'ST podpora (měna účtu)': n(r.std_total), 'Expanze / EX (měna účtu)': n(r.expanze),
      'ST podpora (Kč)': st, 'EX podpora (Kč)': ex, 'EX + ST podpora (Kč)': (st != null || ex != null) ? (st || 0) + (ex || 0) : null,
      'EX + ST podpora (EUR, jen účty v EUR)': r.cur === 'EUR' ? Math.round(((n(r.expanze) || 0) + (n(r.std_total) || 0)) * 100) / 100 : null,
      'PIV vloženo': n(r.piv_total), 'Kontrola čtení': r.std_check_ok === 'true' ? 'sedí' : r.std_check_ok === 'false' ? 'NESEDÍ' : 'neověřeno', 'Detail nesouladu': bad, 'Nesoulad měn (řádky × Celkem)': r.cur_mm === 'true' ? 'ANO' : '', 'Ruční hodnoty ST/EX': r.ov_st != null ? 'ANO' : '', 'Skontrolováno ručně': r.man_checked === 'true' ? 'ANO ' + (r.man_at ? new Date(r.man_at).toLocaleDateString('cs-CZ') : '') : '', 'Poznámka ke kontrole': r.man_note || '', 'Detail měn': Array.isArray(r.cur_flags) ? r.cur_flags.map((f) => `${f.y} ${f.section}: řádky ${f.rows}, Celkem ${f.celkem}`).join(' | ') : '',
      'Odkaz BS2': (process.env.BS2_PUBLIC_URL || 'https://www.bestseries2.cz') + '/admin/supporters/' + r.id };
  });
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = [4, 8, 18, 14, 16, 30, 8, 16, 16, 16, 16, 16, 16, 18, 20, 14, 14, 50, 18, 50, 16, 18, 30, 42].map((w) => ({ wch: w }));
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: data.length, c: Object.keys(data[0] || { a: 1 }).length - 1 } }) };
  XLSX.utils.book_append_sheet(wb, ws, 'Výběry');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  await log(req.admin, 'vybery_export', { rows: data.length, s: req.query.s || '', n: req.query.n || '', q: qs });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="vybery-${req.query.n === '1' ? 'nesedi-' : ''}${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(buf);
}));
// Export VIP a VIP 2 členů (pozice ze starého portálu) do Excelu — s ST podporou, EX podporou a součtem
app.get('/admin/vip.xlsx', requireAdmin, wrap(async (req, res) => {
  const XLSX = require('xlsx');
  const rows = (await q(`SELECT id,email,first_name,last_name,nick,status,
      partner_support->>'position' AS pos, partner_support->>'piv_total' AS piv_total, partner_support->>'piv_currency' AS piv_currency,
      partner_support->>'std_total' AS std_total, partner_support->>'std_currency' AS std_currency, partner_support->>'std_total_czk' AS std_total_czk,
      partner_support->>'std_expanze_all' AS std_expanze_all, partner_support->>'exp_invested' AS exp_invested,
      ${EX_CZK} AS ex_czk,
      CASE WHEN partner_support->>'currency'='EUR' THEN partner_support->>'total_all_czk' ELSE partner_support->>'total_all' END AS celkem_czk,
      partner_support->'std_check'->>'ok' AS std_check_ok
      FROM supporters WHERE partner_support->>'position' IN ('VIP','VIP 2') ORDER BY partner_support->>'position' DESC, lower(coalesce(last_name,'')), lower(coalesce(first_name,''))`)).rows;
  const ENT = { aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', yacute: 'ý', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Yacute: 'Ý', scaron: 'š', Scaron: 'Š', ccaron: 'č', Ccaron: 'Č', rcaron: 'ř', Rcaron: 'Ř', zcaron: 'ž', Zcaron: 'Ž', ecaron: 'ě', Ecaron: 'Ě', ncaron: 'ň', Ncaron: 'Ň', tcaron: 'ť', Tcaron: 'Ť', dcaron: 'ď', Dcaron: 'Ď', uring: 'ů', Uring: 'Ů', ouml: 'ö', uuml: 'ü', auml: 'ä', amp: '&', quot: '"', apos: "'", nbsp: ' ' };
  const txt = (v) => { const s = String(v == null ? '' : v).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e] || m)).trim(); return /^null$/i.test(s) ? '' : s; };
  const n = (v) => (v == null || v === '' || !isFinite(Number(v)) ? null : Number(v));
  const data = rows.map((r, i) => {
    const st = n(r.std_total_czk), ex = n(r.ex_czk);
    return { '#': i + 1, 'Pozice': r.pos, 'Příjmení': txt(r.last_name), 'Jméno': txt(r.first_name), 'Nick': txt(r.nick), 'E-mail': r.email, 'Stav účtu': r.status,
      'ST podpora (Kč)': st, 'EX podpora (Kč)': ex, 'EX + ST podpora (Kč)': (st != null || ex != null) ? (st || 0) + (ex || 0) : null,
      'PIV vloženo (v měně účtu)': n(r.piv_total), 'Měna PIV': r.piv_total != null ? (r.piv_currency || 'CZK') : '',
      'Celkem podpořil (Kč)': n(r.celkem_czk), 'Kontrola čtení': r.std_check_ok === 'true' ? 'sedí' : r.std_check_ok === 'false' ? 'NESEDÍ' : 'neověřeno',
      'Odkaz BS2': (process.env.BS2_PUBLIC_URL || 'https://www.bestseries2.cz') + '/admin/supporters/' + r.id };
  });
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = [4, 8, 18, 14, 16, 30, 9, 16, 16, 18, 16, 8, 16, 12, 42].map((w) => ({ wch: w }));
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: data.length, c: Object.keys(data[0] || { a: 1 }).length - 1 } }) };
  XLSX.utils.book_append_sheet(wb, ws, 'VIP');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  await log(req.admin, 'vip_export', { rows: data.length });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="vip-clenove-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(buf);
}));
app.get('/admin/partner-support', requireAdmin, wrap(async (req, res) => {
  const qs = String(req.query.q || '').trim(); const onlyDiff = req.query.diff === '1';
  const params = []; let where = "partner_support->>'synced_at' IS NOT NULL";
  if (qs) { params.push('%' + qs.toLowerCase() + '%'); where += ` AND (lower(email) LIKE $1 OR lower(coalesce(first_name,'')) LIKE $1 OR lower(coalesce(last_name,'')) LIKE $1 OR lower(coalesce(nick,'')) LIKE $1)`; }
  let rows = (await q(`SELECT id,email,first_name,last_name,nick,extra,partner_support FROM supporters WHERE ${where} ORDER BY (partner_support->>'synced_at') DESC LIMIT 3500`, params)).rows;
  if (onlyDiff) rows = rows.filter(r => { const p = r.partner_support || {}; const s = ['palety', 'expanze', 'neurawash', 'opakovacky'].reduce((a, k) => a + (Number(p[k]) || 0), 0); return p.total_all_error || (p.total_year != null && Math.abs(s - Number(p.total_year)) > 0.5); });
  res.send(V.adminPartnerSupport({ admin: req.admin, rows, job: LEGACY_JOB, overall: await legacyOverall(), q: qs, onlyDiff }));
}));
// Screenshot „Přehledu podpory" ze starého portálu — vizuální důkaz vedle textového syncu výše.
// Jeden klik = jeden uživatel (headless Chromium, ne hromadné procházení).
const SUPPORT_SNAP = require('./support-snapshot');
// Hodnota přečtená z vykreslené stránky (to, co je na screenshotu) → porovnat s uloženou podporou a případně opravit.
// Vrací { status: 'unread'|'placeholder'|'matched'|'corrected', before, after, currency }.
async function applySnapshotRead(supporterId, rd) {
  rd = rd || {};
  if (rd.total == null) return { status: 'unread' };
  const cur = (await q('SELECT partner_support FROM supporters WHERE id=$1', [supporterId])).rows[0];
  const p = (cur && cur.partner_support) || {};
  // Starý portál u části účtů „Celkem" nedopočítá (AJAX neproběhne) a ukáže jen částku za aktuální rok — takovou hodnotu nebrat jako opravu.
  const placeholder = rd.year_total != null && Math.abs(rd.total - rd.year_total) < 0.01 && p.total_all != null && Number(p.total_all) > rd.total + 0.01;
  const differs = !placeholder && (p.total_all == null || Math.abs(Number(p.total_all) - rd.total) > 0.01 || (rd.currency && (p.currency || 'CZK') !== rd.currency));
  const np = { ...p, snapshot_total: rd.total, snapshot_currency: rd.currency, snapshot_checked_at: new Date().toISOString() };
  const before = p.total_all != null ? p.total_all : null;
  if (differs) {
    np.total_all_before_snapshot = before;
    np.total_all = rd.total; if (rd.currency) np.currency = rd.currency;
    np.corrected_from_snapshot = true;
    await LEGACY.addCzk(np, np.eur_rate ? { rate: np.eur_rate, date: np.eur_rate_date } : null);
  }
  await q('UPDATE supporters SET partner_support=$2 WHERE id=$1', [supporterId, JSON.stringify(np)]);
  return { status: differs ? 'corrected' : placeholder ? 'placeholder' : 'matched', before, after: rd.total, currency: np.currency };
}
app.post('/admin/supporters/:id(\\d+)/support-snapshot', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id);
  if (!s) return res.status(404).json({ error: 'Uživatel nenalezen.' });
  if (!s.email) return res.status(400).json({ error: 'Uživatel nemá e-mail.' });
  let browser;
  try {
    browser = await SUPPORT_SNAP.openBrowser();
    const buf = await SUPPORT_SNAP.captureWith(browser, s.email, { type: 'png' });
    const r = await q('UPDATE supporters SET support_snapshot=$2, support_snapshot_at=now() WHERE id=$1 RETURNING support_snapshot_at', [s.id, buf]);
    const ap = await applySnapshotRead(s.id, buf.read);
    await log(req.admin, 'support_snapshot', { id: s.id, email: s.email, bytes: buf.length, read: buf.read, result: ap });
    res.json({ ok: true, at: r.rows[0].support_snapshot_at, result: ap });
  } catch (e) {
    await log(req.admin, 'support_snapshot_error', { id: s.id, email: s.email, error: e.message });
    res.status(502).json({ error: 'Nepodařilo se pořídit screenshot: ' + e.message });
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}));
app.get('/admin/supporters/:id(\\d+)/support-snapshot.png', requireAdmin, wrap(async (req, res) => {
  const r = await q('SELECT support_snapshot, support_snapshot_at FROM supporters WHERE id=$1', [req.params.id]);
  const row = r.rows[0];
  if (!row || !row.support_snapshot) return res.status(404).send('Zatím není žádný screenshot.');
  const b0 = row.support_snapshot; // hromadné snímky jsou JPEG, ruční PNG — poznat podle hlavičky souboru
  res.set('Content-Type', b0[0] === 0xff && b0[1] === 0xd8 ? 'image/jpeg' : 'image/png');
  res.set('Cache-Control', 'private, no-store');
  res.set('Last-Modified', new Date(row.support_snapshot_at).toUTCString());
  res.send(row.support_snapshot);
}));
// Hromadné screenshoty podpory u všech s nenulovým obratem (na pozadí, v paměti — redeploy běh ukončí;
// po restartu stačí spustit znovu, přeskočí ty se screenshotem mladším 24 h)
let SNAP_JOB = { running: false, total: 0, done: 0, ok: 0, failed: 0, errors: [], started_at: null, finished_at: null };
app.post('/admin/support-snapshots/sync-all', requireAdmin, wrap(async (req, res) => {
  if (SNAP_JOB.running) return res.json(SNAP_JOB);
  // mode=verify → znovu všichni, kdo už screenshot mají a ještě nebyli zkontrolováni čtením hodnoty ze stránky
  const verify = (req.body && req.body.mode) === 'verify';
  const rows = (await q(verify
    ? `SELECT id,email,nick FROM supporters WHERE ${OBRAT_NONZERO} AND email IS NOT NULL AND (partner_support IS NULL OR partner_support->>'snapshot_checked_at' IS NULL) ORDER BY id`
    : `SELECT id,email,nick FROM supporters WHERE ${OBRAT_NONZERO} AND (support_snapshot_at IS NULL OR support_snapshot_at < now() - interval '24 hours') ORDER BY id`)).rows;
  SNAP_JOB = { running: true, total: rows.length, done: 0, ok: 0, failed: 0, errors: [], started_at: new Date().toISOString(), finished_at: null };
  await log(req.admin, 'support_snapshot_all', { total: rows.length });
  res.json(SNAP_JOB);
  (async () => {
    const workers = Math.max(1, Math.min(16, parseInt(process.env.SNAP_CONCURRENCY || '10', 10) || 10));
    const queue = rows.slice(); let stop = false; let browser = null, uses = 0, opening = null;
    const getBrowser = async () => {
      if (browser && uses < 150 && browser.connected !== false) return browser;
      if (opening) return opening;
      opening = (async () => { const old = browser; browser = await SUPPORT_SNAP.openBrowser(); uses = 0; if (old) setTimeout(() => old.close().catch(() => {}), 60000); opening = null; return browser; })();
      return opening;
    };
    await Promise.all(Array.from({ length: workers }, async () => {
      while (queue.length && !stop) {
        const s = queue.shift();
        try {
          const br = await getBrowser(); uses++;
          const buf = await SUPPORT_SNAP.captureWith(br, s.email);
          await q('UPDATE supporters SET support_snapshot=$2, support_snapshot_at=now() WHERE id=$1', [s.id, buf]);
          SNAP_JOB.ok++;
          // Hodnota přečtená ze screenshotu (vykreslená stránka) → porovnat s uloženou podporou a případně opravit
          const rd = buf.read || {};
          if (rd.total != null) {
            const cur = (await q('SELECT partner_support FROM supporters WHERE id=$1', [s.id])).rows[0];
            const p = (cur && cur.partner_support) || {};
            // Pozor: starý portál u části účtů „Celkem" nedopočítá (AJAX neproběhne) a ukáže jen částku za aktuální rok
            // (např. Kovar: stránka 0 €, ale v roce 2020 podpořil 144 €). Takovou hodnotu nebrat jako opravu.
            const placeholder = rd.year_total != null && Math.abs(rd.total - rd.year_total) < 0.01 && p.total_all != null && Number(p.total_all) > rd.total + 0.01;
            const differs = !placeholder && (p.total_all == null || Math.abs(Number(p.total_all) - rd.total) > 0.01 || (rd.currency && (p.currency || 'CZK') !== rd.currency));
            if (placeholder) SNAP_JOB.placeholder = (SNAP_JOB.placeholder || 0) + 1;
            const np = { ...p, snapshot_total: rd.total, snapshot_currency: rd.currency, snapshot_checked_at: new Date().toISOString() };
            if (differs) {
              np.total_all_before_snapshot = p.total_all != null ? p.total_all : null;
              np.total_all = rd.total; if (rd.currency) np.currency = rd.currency;
              np.corrected_from_snapshot = true;
              await LEGACY.addCzk(np, np.eur_rate ? { rate: np.eur_rate, date: np.eur_rate_date } : null);
              SNAP_JOB.corrected = (SNAP_JOB.corrected || 0) + 1;
              if ((SNAP_JOB.corrections || (SNAP_JOB.corrections = [])).length < 200) SNAP_JOB.corrections.push({ id: s.id, who: s.nick || s.email, before: np.total_all_before_snapshot, after: rd.total, currency: np.currency });
            } else if (!placeholder) SNAP_JOB.matched = (SNAP_JOB.matched || 0) + 1;
            await q('UPDATE supporters SET partner_support=$2 WHERE id=$1', [s.id, JSON.stringify(np)]);
          } else SNAP_JOB.unread = (SNAP_JOB.unread || 0) + 1;
        } catch (e) {
          SNAP_JOB.failed++; if (SNAP_JOB.errors.length < 50) SNAP_JOB.errors.push((s.nick || s.email) + ': ' + e.message);
          if (/Target closed|Protocol error|disconnected/i.test(e.message)) uses = 999; // spadlý prohlížeč → otevřít nový
        }
        SNAP_JOB.done++; SNAP_JOB.last = s.nick || s.email;
        if (SNAP_JOB.failed >= 10 && SNAP_JOB.ok === 0) { stop = true; SNAP_JOB.errors.push('Zastaveno — prvních 10 pokusů selhalo.'); }
      }
    }));
    if (browser) await browser.close().catch(() => {});
    SNAP_JOB.running = false; SNAP_JOB.finished_at = new Date().toISOString();
    console.log('[bs2] hromadné screenshoty hotovo', JSON.stringify({ ...SNAP_JOB, errors: SNAP_JOB.errors.slice(0, 5) }));
  })().catch((e) => { SNAP_JOB.running = false; SNAP_JOB.finished_at = new Date().toISOString(); SNAP_JOB.errors.push(e.message); });
}));
app.get('/admin/support-snapshots/sync-all', requireAdmin, (req, res) => res.json({ ...SNAP_JOB, corrections: (SNAP_JOB.corrections || []).slice(-20) }));
// Nové dočasné heslo — nick zůstává, heslo se zobrazí JEDNOU adminovi (předá uživateli), ten si ho pak změní v Můj účet
app.post('/admin/supporters/:id(\\d+)/password', requireAdmin, wrap(async (req, res) => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = require('crypto').randomBytes(10);
  const pwd = Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
  const hash = await bcrypt.hash(pwd, 10);
  const r = await q("UPDATE supporters SET password_hash=$2, status=CASE WHEN status='blocked' THEN 'blocked' ELSE 'active' END, activated_at=COALESCE(activated_at, now()), updated_at=now(), pw_changed_at=now() WHERE id=$1 RETURNING nick, email", [req.params.id, hash]);
  await log(req.admin, 'new_password', { id: Number(req.params.id) });
  const u = r.rows[0] || {};
  res.redirect('/admin/supporters/' + req.params.id + '?msg=' + encodeURIComponent('Nové dočasné heslo pro ' + (u.nick || u.email) + ': ' + pwd + ' — pošli ho uživateli, ať si ho po přihlášení změní.'));
}));
// „Reset přihlášení" (smazání nicku + hesla) odstraněn 2026-10-05 na přání Tomáše — nahrazen akcí Nové heslo. Endpoint záměrně neexistuje.
app.post('/admin/supporters/:id(\\d+)/2fa-reset', requireAdmin, wrap(async (req, res) => {
  await q('UPDATE supporters SET totp_enabled=false, totp_secret=NULL, totp_backup=NULL, pw_changed_at=now(), updated_at=now() WHERE id=$1', [req.params.id]); await log(req.admin, '2fa-reset', { id: Number(req.params.id) });
  res.redirect('/admin/supporters/' + req.params.id + '?msg=' + encodeURIComponent('2FA zrušeno — při dalším přihlášení si ho uživatel nastaví znovu.'));
}));
app.post('/admin/supporters/:id(\\d+)/block', requireAdmin, wrap(async (req, res) => {
  await q("UPDATE supporters SET status='blocked', updated_at=now() WHERE id=$1", [req.params.id]); await log(req.admin, 'block', { id: Number(req.params.id) });
  res.redirect('/admin/supporters/' + req.params.id + '?msg=' + encodeURIComponent('Účet zablokován.'));
}));
app.post('/admin/supporters/:id(\\d+)/unblock', requireAdmin, wrap(async (req, res) => {
  await q("UPDATE supporters SET status=CASE WHEN password_hash IS NULL THEN 'invited' ELSE 'active' END, updated_at=now() WHERE id=$1", [req.params.id]); await log(req.admin, 'unblock', { id: Number(req.params.id) });
  res.redirect('/admin/supporters/' + req.params.id + '?msg=' + encodeURIComponent('Účet odblokován.'));
}));
app.post('/admin/supporters/:id(\\d+)/delete', requireAdmin, wrap(async (req, res) => {
  const s = await loadSupporter(req.params.id);
  await q('DELETE FROM supporters WHERE id=$1', [req.params.id]); await log(req.admin, 'delete', { id: Number(req.params.id), email: s && s.email });
  res.redirect('/admin/supporters?msg=' + encodeURIComponent('Uživatel smazán.'));
}));
// Import běží na pozadí (28k řádků by přes proxy vypršelo) — úloha v paměti + průběh přes /admin/import/status/:id
const importJobs = new Map();
// ── AI chat (admin nastavení + zkušební chat) ─────────────────────────────
async function aiProductsText() {
  try {
    const out = await loadProducts(); const set = await offeredSet();
    return (out.items || []).filter(p => set.has(p.id)).map(p => {
      const parts = [];
      if (p.price_czk != null) parts.push(Number(p.price_czk).toLocaleString('cs-CZ') + ' Kč');
      if (p.price_eur != null) parts.push(Number(p.price_eur).toLocaleString('cs-CZ') + ' €');
      return '- ' + p.name + (parts.length ? ': ' + parts.join(' / ') : '');
    }).join('\n');
  } catch (e) { return ''; }
}
async function renderAiPage(req, cfg, extra) {
  return V.adminAiChat({ admin: req.admin, cfg, models: AI.MODELS, tones: AI.TONES, limits: AI.LIMITS, holyosUrl: HOLYOS_URL, keyOk: !!process.env.ANTHROPIC_API_KEY, preview: AI.buildSystem(cfg, await aiProductsText()), ...extra });
}
app.get('/admin/ai-chat', requireAdmin, wrap(async (req, res) => {
  res.send(await renderAiPage(req, await AI.loadConfig(), { msg: req.query.msg || '' }));
}));
app.post('/admin/ai-chat', requireAdmin, wrap(async (req, res) => {
  const { cfg, errors } = AI.sanitize(req.body || {});
  // Překročený limit = nic se neuloží ani neořízne; stránka se vrátí s vyplněnými hodnotami a seznamem chyb
  if (errors.length) return res.status(400).send(await renderAiPage(req, cfg, { errors }));
  await AI.saveConfig(cfg);
  await log(req.admin, 'ai_chat_save', null);
  res.redirect('/admin/ai-chat?msg=' + encodeURIComponent('Nastavení AI chatu uloženo.'));
}));
// ── AI chat pro uživatele (plovoucí okno na stránkách) ──
const aiHits = new Map(); // sid → časy zpráv (limit 30 / 10 min)
async function aiChatUser(req, res) {
  const s = readCookie(req, USER_COOKIE);
  if (!s || s.kind !== 'user') { res.status(401).json({ error: 'Pro chat se prosím přihlas.' }); return null; }
  const r = await q('SELECT id, status FROM supporters WHERE id=$1', [s.sid]);
  if (!r.rows[0] || r.rows[0].status !== 'active') { res.status(401).json({ error: 'Pro chat se prosím přihlas.' }); return null; }
  return s;
}
app.get('/api/ai-chat/config', wrap(async (req, res) => {
  const s = readCookie(req, USER_COOKIE);
  if (!s || s.kind !== 'user') return res.status(401).json({ enabled: false });
  const cfg = await AI.loadConfig();
  const keyOk = !!process.env.ANTHROPIC_API_KEY, enabled = !!cfg.enabled && keyOk;
  // Správce (platné přihlášení do adminu) vidí tlačítko i když chat nejede — a v něm důvod, ať ví, co zapnout
  const a = readCookie(req, ADMIN_COOKIE), isAdmin = !!(a && a.kind === 'admin' && isAllowedAdmin(a));
  const reason = enabled ? '' : (!cfg.enabled ? 'Chat je zatím vypnutý. Zapni ho v Admin → AI chat (políčko „Chat je zapnutý na stránkách") a ulož.' : 'Na serveru BS2 chybí proměnná ANTHROPIC_API_KEY (Railway → projekt BS2 → Variables).');
  res.set('Cache-Control', 'no-store').json({ enabled, name: cfg.name, greeting: cfg.greeting, reason: isAdmin ? reason : '' });
}));
app.post('/api/ai-chat', wrap(async (req, res) => {
  const s = await aiChatUser(req, res); if (!s) return;
  const cfg = await AI.loadConfig();
  if (!cfg.enabled) return res.status(403).json({ error: 'Chat je momentálně vypnutý.' });
  const now = Date.now(), hits = (aiHits.get(s.sid) || []).filter(t => now - t < 10 * 60e3);
  if (hits.length >= 30) return res.status(429).json({ error: 'Příliš mnoho zpráv, zkus to prosím za několik minut.' });
  const msgs = (Array.isArray(req.body && req.body.messages) ? req.body.messages : []).slice(-12)
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
    .map(m => ({ role: m.role, content: String(m.content).slice(0, 1500) }));
  while (msgs.length && msgs[0].role !== 'user') msgs.shift(); // historie musí začínat dotazem uživatele
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return res.status(400).json({ error: 'Prázdný dotaz.' });
  hits.push(now); aiHits.set(s.sid, hits);
  // Osobní údaje (zůstatek DC, objednávky) chat nemá → odkáže na sekce, nevymýšlí si
  const system = AI.buildSystem(cfg, await aiProductsText()) +
    '\n\nKONTEXT: Mluvíš s přihlášeným uživatelem. Jeho osobní údaje (zůstatek Discount Creditu, objednávky, doporučení) NEMÁŠ k dispozici — nikdy je neuváděj ani neodhaduj, odkaž ho na sekce Discount Credit, Moje svoboda, Moje doporučení nebo Můj účet.';
  try {
    const out = await AI.chat(cfg, system, msgs);
    if (out.error) { console.warn('[bs2] AI chat:', out.error); return res.status(502).json({ error: 'Chat je teď nedostupný, zkus to prosím za chvíli.' }); }
    res.json({ reply: out.reply });
  } catch (e) { console.warn('[bs2] AI chat výjimka:', e.message); res.status(502).json({ error: 'Chat je teď nedostupný, zkus to prosím za chvíli.' }); }
}));
app.post('/admin/ai-chat/test', requireAdmin, wrap(async (req, res) => {
  const cfg = await AI.loadConfig();
  const msgs = (Array.isArray(req.body && req.body.messages) ? req.body.messages : []).slice(-20)
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
    .map(m => ({ role: m.role, content: String(m.content).slice(0, 2000) }));
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return res.json({ error: 'Prázdný dotaz.' });
  try { res.json(await AI.chat(cfg, AI.buildSystem(cfg, await aiProductsText()), msgs)); }
  catch (e) { res.json({ error: 'Chyba volání AI: ' + e.message }); }
}));
app.get('/admin/import', requireAdmin, (req, res) => {
  const job = req.query.job ? importJobs.get(String(req.query.job)) : null;
  if (job && job.done) return res.send(V.adminImport({ admin: req.admin, result: job.result, holyosUrl: HOLYOS_URL }));
  res.send(V.adminImport({ admin: req.admin, job, holyosUrl: HOLYOS_URL }));
});
app.get('/admin/import/status/:id', requireAdmin, (req, res) => {
  const j = importJobs.get(req.params.id);
  if (!j) return res.status(404).json({ error: 'Úloha nenalezena (server se mezitím restartoval?)' });
  res.json({ id: j.id, total: j.total, processed: j.processed, done: j.done, error: j.error || null, started_at: j.started_at, finished_at: j.finished_at || null,
    created: j.result.created, updated: j.result.updated, skipped: j.result.skipped, errors: j.result.errors.length });
});
app.post('/admin/import', requireAdmin, upload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).send(V.adminImport({ admin: req.admin, error: 'Vyber soubor.', holyosUrl: HOLYOS_URL }));
  let prep;
  try { prep = prepareImport(req.file.buffer, req.file.originalname); }
  catch (e) { return res.status(400).send(V.adminImport({ admin: req.admin, error: 'Soubor se nepodařilo zpracovat: ' + e.message, holyosUrl: HOLYOS_URL })); }
  const { result, prepared } = prep;
  if (req.body.dry === '1' || !prepared.length) {
    result.created = prepared.length; result.file += req.body.dry === '1' ? ' (jen zkouška, nic neuloženo)' : '';
    return res.send(V.adminImport({ admin: req.admin, result, holyosUrl: HOLYOS_URL }));
  }
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const job = { id, total: prepared.length, processed: 0, done: false, started_at: new Date().toISOString(), result };
  importJobs.set(id, job);
  // po hodině uklidit
  setTimeout(() => importJobs.delete(id), 3600e3).unref();
  const admin = req.admin;
  setImmediate(async () => {
    try { await writeImport(prepared, result, { onProgress: (n) => { job.processed = n; } }); }
    catch (e) { job.error = e.message; result.errors.unshift('Import přerušen: ' + e.message); }
    finally {
      job.done = true; job.finished_at = new Date().toISOString();
      await log(admin, 'import', { file: req.file.originalname, rows: result.rows, created: result.created, updated: result.updated, skipped: result.skipped, nick_conflicts: result.nick_conflicts, error: job.error || null });
    }
  });
  res.redirect('/admin/import?job=' + id);
}));

// ── Chyby ──────────────────────────────────────────────────────────────────
app.use((req, res) => res.status(404).send(V.errorPage('Stránka nenalezena', 'Tahle adresa neexistuje.', '/')));
app.use((err, req, res, next) => { console.error('[bs2]', err); res.status(500).send(V.errorPage('Chyba serveru', process.env.NODE_ENV === 'production' ? 'Něco se pokazilo, zkus to znovu.' : err.message, '/')); });

migrate().then(() => loadPricing()).then(() => BUILD.init().then(b => V.setBuild(b)).catch(e => console.warn('[bs2] verze:', e.message))).then(() => app.listen(PORT, () => console.log(`[bs2] běží na portu ${PORT}`)))
  .catch((e) => { console.error('[bs2] DB migrace selhala:', e.message); app.listen(PORT, () => console.log(`[bs2] běží na portu ${PORT} (BEZ DB — nastav DATABASE_URL)`)); });
