// Laundry Unlimited — veřejný web pro hledání regionálních partnerů + administrace poptávek.
// Samostatná Railway služba s vlastní databází (PostgreSQL). Admin se otevírá přes SSO z HolyOS (LU_SSO_SECRET).
const express = require('express');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { LANGS, NAMES, T, QSEC } = require('./i18n');
const PREKLAD = require('./preklad');
const AUD = require('./audit');
const QS_FIELDS = QSEC.en.flatMap((sec) => sec.f.filter(Array.isArray));
const QS_KEYS = QS_FIELDS.map((f) => f[0]); const QS_LABELS = QS_FIELDS.map((f) => f[2]);

const PORT = process.env.PORT || 8080;
const HOLYOS_URL = String(process.env.HOLYOS_URL || 'https://app.holyos.cz').replace(/\/$/, '');
const PUBLIC_URL = String(process.env.PUBLIC_URL || 'https://laundry-unlimited.com').replace(/\/$/, '');
const LU_SECRET = process.env.LU_SSO_SECRET || '';
const SESSION_KEY = LU_SECRET ? crypto.createHmac('sha256', LU_SECRET).update('lu-admin-session').digest('hex') : '';
const COOKIE = 'lu_admin';

const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: /railway\.internal/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false } }) : null;
const q = (sql, params) => { if (!pool) throw new Error('DATABASE_URL není nastaven'); return pool.query(sql, params); };

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
// Async obslužné funkce: chyby se předají error handleru (Express 4 je jinak neodchytí → request by visel)
for (const m of ['get', 'post']) {
  const orig = app[m].bind(app);
  app[m] = (p, ...hs) => (typeof p === 'string' && hs.length ? orig(p, ...hs.map((h) => (typeof h === 'function' && h.constructor.name === 'AsyncFunction' ? (req, res, next) => h(req, res, next).catch(next) : h))) : orig(p, ...hs));
}

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const readCookie = (req, name) => { const m = String(req.headers.cookie || '').split(/;\s*/).map((c) => c.split('=')).find((p) => p[0] === name); return m ? decodeURIComponent(m.slice(1).join('=')) : ''; };
const rate = new Map();
function limited(key, max, windowMs) { const now = Date.now(); const a = (rate.get(key) || []).filter((t) => now - t < windowMs); a.push(now); rate.set(key, a); return a.length > max; }
setInterval(() => { const now = Date.now(); for (const [k, a] of rate) if (!a.some((t) => now - t < 3600e3)) rate.delete(k); }, 600e3).unref();

// ── Databáze ───────────────────────────────────────────────────────────────
async function initDb() {
  if (!pool) { console.warn('[lu] DATABASE_URL chybí — poptávky se neukládají'); return; }
  await AUD.init(q); // auditní log (historie změn)
  await q(`CREATE TABLE IF NOT EXISTS inquiries (
    id SERIAL PRIMARY KEY,
    token TEXT UNIQUE NOT NULL,
    lang TEXT NOT NULL DEFAULT 'en',
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT,
    company TEXT,
    country TEXT,
    status TEXT NOT NULL DEFAULT 'new',
    note TEXT,
    answers JSONB,
    answered_at TIMESTAMPTZ,
    ip TEXT,
    user_agent TEXT,
    utm JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS inquiries_status_idx ON inquiries (status, created_at DESC)');
  // Uživatelé administrace (týmové účty) — odděleně od leadů
  await q(`CREATE TABLE IF NOT EXISTS admin_users (
    id SERIAL PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ
  )`);
  await q('CREATE UNIQUE INDEX IF NOT EXISTS admin_users_email_idx ON admin_users (lower(email))');
  await q('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS first_name TEXT');
  await q('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS last_name TEXT');
  await q('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS phone TEXT');
  await q('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS password_hash TEXT');
  // Modelace business modelu: plátna (myšlenkové mapy) sdílená v administraci
  await q(`CREATE TABLE IF NOT EXISTS model_boards (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    data JSONB NOT NULL DEFAULT '{"nodes":[],"edges":[]}',
    rev INT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by TEXT
  )`);
  // Rozdělení financí: jedna sdílená tabulka (řádky = co se dělí, sloupce = pozice, buňky = podíl v %)
  await q(`CREATE TABLE IF NOT EXISTS finance_split (
    id INT PRIMARY KEY,
    data JSONB NOT NULL,
    rev INT NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by TEXT
  )`);
  // Úkoly týmu (agenda): kdo komu co zadal, stav řešení; lu_task_log = historie + komentáře
  await q(`CREATE TABLE IF NOT EXISTS lu_tasks (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'todo',
    priority TEXT NOT NULL DEFAULT 'normal',
    assignee_key TEXT,
    assignee_name TEXT,
    creator_key TEXT,
    creator_name TEXT,
    due_date DATE,
    done_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS lu_tasks_assignee_idx ON lu_tasks (assignee_key, status)');
  await q(`CREATE TABLE IF NOT EXISTS lu_task_log (
    id SERIAL PRIMARY KEY,
    task_id INT NOT NULL REFERENCES lu_tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'comment',
    author_key TEXT,
    author_name TEXT,
    text TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS lu_task_log_task_idx ON lu_task_log (task_id)');
  // Přílohy tasků (libovolný soubor, v databázi)
  await q(`CREATE TABLE IF NOT EXISTS lu_task_files (
    id SERIAL PRIMARY KEY,
    task_id INT NOT NULL REFERENCES lu_tasks(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime TEXT,
    size INT NOT NULL DEFAULT 0,
    data BYTEA NOT NULL,
    author_key TEXT,
    author_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS lu_task_files_task_idx ON lu_task_files (task_id)');
  // Kdo se přihlásil z HolyOS (SSO) — aby šel vybrat jako řešitel úkolu
  await q(`CREATE TABLE IF NOT EXISTS sso_people (
    pid INT PRIMARY KEY,
    name TEXT,
    email TEXT,
    last_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS invite_sent_at TIMESTAMPTZ');
  await q('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS invite_count INT NOT NULL DEFAULT 0');
  await q('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS invite_error TEXT');
  // Partnerský portál: přístup a viditelné sekce nastavuje admin v detailu leadu
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS portal_access BOOLEAN NOT NULL DEFAULT false');
  await q("ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS portal_sections JSONB NOT NULL DEFAULT '[]'::jsonb");
  // Sledování chování návštěvníků webu (TRACK_JS) — připojuje se k leadu přes inquiries.vid
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS vid TEXT');
  await q(`CREATE TABLE IF NOT EXISTS lu_events (id BIGSERIAL PRIMARY KEY, vid TEXT NOT NULL, sid TEXT, inquiry_id INTEGER, at TIMESTAMPTZ NOT NULL DEFAULT now(), type TEXT NOT NULL, path TEXT, label TEXT, data JSONB, ip TEXT)`);
  await q('CREATE INDEX IF NOT EXISTS lu_events_vid ON lu_events (vid, at)');
  await q('CREATE INDEX IF NOT EXISTS lu_events_inq ON lu_events (inquiry_id, at)');
  await q('CREATE INDEX IF NOT EXISTS inquiries_vid ON inquiries (vid)');
  await q(`CREATE TABLE IF NOT EXISTS lu_replays (id BIGSERIAL PRIMARY KEY, vid TEXT NOT NULL, sid TEXT, pv TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, inquiry_id INTEGER, at TIMESTAMPTZ NOT NULL DEFAULT now(), path TEXT, n INTEGER, bytes INTEGER, data BYTEA NOT NULL)`);
  await q('CREATE INDEX IF NOT EXISTS lu_replays_vid ON lu_replays (vid, at)');
  await q('CREATE INDEX IF NOT EXISTS lu_replays_inq ON lu_replays (inquiry_id, at)');
  await q('CREATE INDEX IF NOT EXISTS lu_replays_pv ON lu_replays (pv, seq)');
  // Úklid: záznamy nepřiřazené k leadu po 14 dnech, přiřazené po 180 dnech
  const rrClean = () => q("DELETE FROM lu_replays WHERE (inquiry_id IS NULL AND at < now() - interval '14 days') OR at < now() - interval '180 days'").catch(() => {});
  rrClean(); setInterval(rrClean, 24 * 3600e3);
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS portal_login_at TIMESTAMPTZ');
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS portal_link_at TIMESTAMPTZ');
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS portal_password_hash TEXT'); // heslo partnera do portálu (scrypt)
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS portal_invite_at TIMESTAMPTZ');
  // Zdroj leadu: web = online kampaň / formulář na webu, akvizice = ručně zadaný z vlastní akviziční práce
  await q("ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'web'");
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS created_by TEXT');
  // Region: město u leadu; tasky můžou patřit k leadu a mají zemi + město (regionální filtr ve 2 úrovních)
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS city TEXT');
  // Follow-up: datum dalšího kontaktu + detail, s čím se vrátíme do diskuse
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS followup_at DATE');
  await q('ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS followup_note TEXT');
  await q('ALTER TABLE lu_tasks ADD COLUMN IF NOT EXISTS lead_id INT');
  await q('ALTER TABLE lu_task_log ADD COLUMN IF NOT EXISTS file_ids JSONB'); // přílohy u komentáře
  await q('ALTER TABLE lu_tasks ADD COLUMN IF NOT EXISTS country TEXT');
  await q('ALTER TABLE lu_tasks ADD COLUMN IF NOT EXISTS city TEXT');
}

// ── Notifikace do HolyOS (Velín) ───────────────────────────────────────────
function notifyHolyos(title, body, p) {
  try {
    if (!LU_SECRET) return;
    const token = jwt.sign({ aud: 'holyos-api', iss: 'laundry-unlimited' }, LU_SECRET, { expiresIn: '1m' });
    fetch(HOLYOS_URL + '/api/auth/lu/notify', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ title, body, path: p }) })
      .then((r) => { if (!r.ok) console.warn('[lu] notify ' + r.status); }).catch((e) => console.warn('[lu] notify:', e.message));
  } catch (e) { console.warn('[lu] notify:', e.message); }
}

// ── Logo ───────────────────────────────────────────────────────────────────
// Pokud existuje public/logo.png (nebo .svg / .webp), použije se; jinak vektorová náhrada.
function logoHtml(h) {
  for (const ext of ['png', 'svg', 'webp', 'jpg']) if (fs.existsSync(path.join(__dirname, 'public', 'logo.' + ext))) return `<img src="/logo.${ext}" alt="Laundry Unlimited" style="height:${h}px;width:auto;display:block">`;
  return `<svg height="${h}" viewBox="0 0 580 140" role="img" aria-label="Laundry Unlimited" xmlns="http://www.w3.org/2000/svg">
  <defs><linearGradient id="lg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#b9c4d2"/></linearGradient></defs>
  <path d="M89 17.4 A56 56 0 1 0 124 84.5" fill="none" stroke="#00e5ff" stroke-width="8"/>
  <path d="M79.3 35.2 A36 36 0 0 0 46.9 97.6" fill="none" stroke="#1e7cff" stroke-width="8"/>
  <rect x="94" y="8" width="11" height="11" fill="#00e5ff"/>
  <text x="152" y="78" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="52" font-weight="300" letter-spacing="5" fill="url(#lg)">LAUNDRY</text>
  <text x="156" y="116" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="17" font-weight="300" letter-spacing="13" fill="#a9b6c7">UNLIMITED</text></svg>`;
}

// ── Šablona stránek ────────────────────────────────────────────────────────
// Veřejný web: světlý „papírový“ vzhled s fotkami reálných prádlomatů (serif nadpisy, tenké linky, plochá tlačítka).
// Administrace má vlastní tmavé CSS (ADMIN_CSS) níž.
const ADMIN_CSS = `
:root{--bg:#050a14;--bg2:#0a1424;--card:#0d1b30;--line:#1b2d4a;--text:#e8eef7;--mut:#9fb0c6;--cy:#00e5ff;--bl:#1e7cff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 Inter,"Segoe UI",system-ui,-apple-system,Arial,sans-serif}
a{color:var(--cy)}h2{font-size:24px;margin:0;font-weight:700}
.btn{display:inline-block;background:linear-gradient(135deg,var(--bl),var(--cy));color:#03101f;font-weight:800;border:0;border-radius:10px;padding:11px 20px;font-size:15px;text-decoration:none;cursor:pointer}
.btn.ghost{background:transparent;color:var(--text);border:1px solid var(--line)}.btn.sm{padding:7px 13px;font-size:13px;border-radius:9px}
input,select,textarea{width:100%;background:#07111f;border:1px solid var(--line);color:var(--text);border-radius:10px;padding:10px 12px;font:inherit}
`;
const SITE_CSS = `
:root{--bg:#050a18;--card:rgba(255,255,255,.045);--card2:rgba(255,255,255,.08);--line:rgba(255,255,255,.12);--txt:#eaf1ff;--mut:#9fb0cc;--blue:#2f7bff;--cy:#22e6ff;--vio:#7a5cff;--grad:linear-gradient(110deg,#2f7bff,#22e6ff);--ease:cubic-bezier(.16,1,.3,1);--sys:"Inter","Segoe UI Variable Display","Segoe UI",system-ui,-apple-system,Roboto,Helvetica,Arial,sans-serif}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--txt);font:17px/1.7 var(--sys);font-weight:300;-webkit-font-smoothing:antialiased;overflow-x:hidden}
a{color:inherit}.wrap{max-width:1240px;margin:0 auto;padding:0 32px;position:relative}
::selection{background:rgba(34,230,255,.35)}
.aur{position:fixed;inset:0;z-index:-1;overflow:hidden;background:radial-gradient(1200px 700px at 80% -10%,#0d2155,transparent 60%),var(--bg)}
.aur i{position:absolute;border-radius:50%;filter:blur(90px);opacity:.55;will-change:transform}
.aur i:nth-child(1){width:60vmax;height:60vmax;left:-18vmax;top:10vh;background:radial-gradient(circle,#1f5cff,transparent 65%);animation:fl1 26s ease-in-out infinite alternate}
.aur i:nth-child(2){width:50vmax;height:50vmax;right:-14vmax;top:-12vmax;background:radial-gradient(circle,#18d6ff,transparent 65%);opacity:.38;animation:fl2 31s ease-in-out infinite alternate}
.aur i:nth-child(3){width:46vmax;height:46vmax;left:30vw;bottom:-22vmax;background:radial-gradient(circle,#7a5cff,transparent 65%);opacity:.34;animation:fl3 36s ease-in-out infinite alternate}
@keyframes fl1{to{transform:translate(14vw,-8vh) scale(1.15)}}@keyframes fl2{to{transform:translate(-12vw,16vh) scale(.9)}}@keyframes fl3{to{transform:translate(-18vw,-10vh) scale(1.2)}}
.prog{position:fixed;left:0;top:0;height:3px;width:0;background:linear-gradient(90deg,#7a5cff,#2f7bff,#22e6ff);z-index:70;box-shadow:0 0 14px rgba(34,230,255,.8)}
.bar{position:fixed;top:14px;left:0;right:0;z-index:60;pointer-events:none}
.bar .wrap{display:flex;align-items:center;gap:26px;height:68px;padding:0 12px 0 26px;max-width:1240px;border-radius:999px;background:rgba(10,18,42,.55);backdrop-filter:blur(22px) saturate(1.4);-webkit-backdrop-filter:blur(22px) saturate(1.4);border:1px solid var(--line);box-shadow:0 20px 60px -24px rgba(0,0,0,.7),inset 0 1px 0 rgba(255,255,255,.08);pointer-events:auto}
.bar nav{margin-left:auto;display:flex;align-items:center;gap:30px;font-size:13.5px;font-weight:400}
.bar nav a{color:var(--mut);text-decoration:none;position:relative;transition:color .25s}.bar nav a:not(.btn):hover{color:#fff}.bar nav a.btn{color:#03101c;font-weight:700}
.bar nav a.hide:after{content:"";position:absolute;left:0;right:0;bottom:-6px;height:2px;border-radius:2px;background:var(--grad);transform:scaleX(0);transform-origin:left;transition:transform .35s var(--ease)}.bar nav a.hide:hover:after{transform:scaleX(1)}
.lang{display:flex;gap:4px;font-size:11px;letter-spacing:.12em;padding:4px;border-radius:999px;background:rgba(255,255,255,.05)}.lang a{padding:6px 10px;border-radius:999px;opacity:.6;text-decoration:none}.lang a.on{opacity:1;color:#04101f!important;background:var(--grad);font-weight:600}
.chev{display:inline-block;width:1.15em;height:1.15em;vertical-align:-.2em;margin-left:.6em;transition:transform .35s var(--ease)}
.btn{display:inline-flex;align-items:center;justify-content:center;background:var(--grad);color:#03101c;font:600 14px/1 var(--sys);letter-spacing:.02em;border:0;padding:19px 32px;border-radius:999px;text-decoration:none;cursor:pointer;position:relative;overflow:hidden;box-shadow:0 14px 44px -12px rgba(34,230,255,.6),inset 0 1px 0 rgba(255,255,255,.45);transition:transform .4s var(--ease),box-shadow .4s var(--ease)}
.btn>span{position:relative;display:inline-flex;align-items:center;z-index:1}
.btn:before{content:"";position:absolute;top:0;left:-60%;width:40%;height:100%;background:linear-gradient(100deg,transparent,rgba(255,255,255,.55),transparent);transform:skewX(-20deg);transition:left .8s var(--ease)}
.btn:hover{transform:translateY(-3px);box-shadow:0 22px 60px -14px rgba(34,230,255,.8),inset 0 1px 0 rgba(255,255,255,.5)}.btn:hover:before{left:130%}.btn:hover .chev{transform:translateX(6px)}
.btn.line{background:var(--card);color:#fff;box-shadow:inset 0 0 0 1px rgba(255,255,255,.26);backdrop-filter:blur(10px)}.btn.line:hover{box-shadow:inset 0 0 0 1px var(--cy),0 16px 50px -18px rgba(34,230,255,.5)}
.btn.dark,.btn.o{background:var(--grad);color:#03101c}
.bar .btn{padding:14px 24px;font-size:12.5px}
.lbl,.tag{display:inline-flex;align-items:center;gap:10px;padding:9px 18px;border:1px solid var(--line);border-radius:999px;background:var(--card);backdrop-filter:blur(10px);font:500 11.5px/1 var(--sys);letter-spacing:.2em;text-transform:uppercase;color:#bfeeff}
.lbl:before,.tag:before{content:"";width:7px;height:7px;border-radius:50%;background:var(--cy);box-shadow:0 0 0 0 rgba(34,230,255,.7);animation:pulse 2.2s infinite}
@keyframes pulse{70%{box-shadow:0 0 0 10px rgba(34,230,255,0)}100%{box-shadow:0 0 0 0 rgba(34,230,255,0)}}
h1,h2,h3{margin:0;font-weight:300;letter-spacing:-.03em;color:#fff;font-family:var(--sys)}
h1{font-size:clamp(40px,6.2vw,96px);line-height:1.03;margin:30px 0 30px;max-width:980px;letter-spacing:-.04em;background:linear-gradient(100deg,#fff 0%,#fff 38%,#8eeaff 50%,#fff 62%,#fff 100%);background-size:260% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:sheen 7s ease-in-out infinite}
@keyframes sheen{0%{background-position:120% 0}60%,100%{background-position:-60% 0}}
h2{font-size:clamp(32px,4.4vw,64px);line-height:1.06;margin:24px 0 0;background:linear-gradient(180deg,#fff,#b6cdf5);-webkit-background-clip:text;background-clip:text;color:transparent}
h3{font-size:clamp(19px,1.7vw,24px);line-height:1.25;font-weight:400;margin-bottom:10px;letter-spacing:-.015em}
p{margin:0 0 14px}.lead{font-size:clamp(18px,1.5vw,22px);line-height:1.6;color:var(--mut);max-width:600px;margin-bottom:44px}
.cta{display:flex;gap:14px;flex-wrap:wrap;align-items:center}
.gl{position:relative;border-radius:26px;background:linear-gradient(160deg,rgba(255,255,255,.075),rgba(255,255,255,.02));border:1px solid var(--line);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);box-shadow:0 30px 80px -40px rgba(0,0,0,.8),inset 0 1px 0 rgba(255,255,255,.07);overflow:hidden;transition:border-color .4s,transform .5s var(--ease)}
.gl:before{content:"";position:absolute;inset:0;border-radius:inherit;background:radial-gradient(420px circle at var(--mx,50%) var(--my,0%),rgba(34,230,255,.2),transparent 60%);opacity:0;transition:opacity .4s;pointer-events:none}
.gl:hover{border-color:rgba(34,230,255,.45)}.gl:hover:before{opacity:1}
.hero{position:relative;padding:200px 0 70px;overflow:hidden}
.drum{position:absolute;right:-9%;top:46%;width:min(68vw,860px);aspect-ratio:1;transform:translateY(-50%);pointer-events:none}
.ring{position:absolute;border-radius:50%;inset:0;background:conic-gradient(from 0deg,transparent 0,rgba(34,230,255,.95) 14%,transparent 34%,rgba(47,123,255,.9) 56%,transparent 74%,rgba(122,92,255,.8) 90%,transparent);-webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 1px));mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 1px));animation:spin 24s linear infinite;filter:drop-shadow(0 0 14px rgba(34,230,255,.55))}
.ring.r2{inset:9%;animation-duration:17s;animation-direction:reverse;opacity:.85}.ring.r3{inset:20%;animation-duration:11s;opacity:.7}
.core{position:absolute;inset:30%;border-radius:50%;background:radial-gradient(circle at 35% 30%,rgba(120,200,255,.35),rgba(30,90,255,.12) 55%,transparent 70%);box-shadow:inset 0 0 80px rgba(34,230,255,.18),0 0 120px rgba(47,123,255,.25);animation:breathe 7s ease-in-out infinite}
@keyframes spin{to{transform:rotate(360deg)}}@keyframes breathe{50%{transform:scale(1.07);opacity:.8}}
.bb{position:absolute;bottom:-60px;border-radius:50%;border:1px solid rgba(160,235,255,.55);background:radial-gradient(circle at 32% 28%,rgba(255,255,255,.75),rgba(120,220,255,.12) 45%,transparent 70%);animation:rise linear infinite;opacity:0;z-index:1}
@keyframes rise{0%{transform:translate(0,0) scale(.6);opacity:0}12%{opacity:.9}50%{transform:translate(18px,-45vh) scale(1)}100%{transform:translate(-14px,-105vh) scale(1.1);opacity:0}}
.hw{z-index:2}
.facts{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-top:90px}
.facts .gl{padding:26px 28px 24px;font-size:17px;line-height:1.5;color:#dfe9fb}
.mach .mimg{margin:-6px -8px 14px;height:220px;display:flex;align-items:center;justify-content:center;border-radius:18px;background:radial-gradient(60% 60% at 50% 55%,rgba(79,209,255,.16),transparent 70%)}.mach .mimg img{max-width:100%;max-height:100%;object-fit:contain;filter:drop-shadow(0 18px 30px rgba(0,0,0,.45))}
.ic{display:grid;place-items:center;width:46px;height:46px;border-radius:14px;background:var(--grad);color:#03101c;margin-bottom:18px;box-shadow:0 10px 30px -10px rgba(34,230,255,.7)}.ic svg{width:22px;height:22px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.tick{overflow:hidden;border-block:1px solid var(--line);padding:26px 0;background:rgba(255,255,255,.02);-webkit-mask:linear-gradient(90deg,transparent,#000 8%,#000 92%,transparent);mask:linear-gradient(90deg,transparent,#000 8%,#000 92%,transparent)}
.tick div{display:flex;gap:44px;width:max-content;align-items:center;animation:mq 46s linear infinite}
.tick span{font:200 clamp(26px,3.2vw,44px)/1 var(--sys);letter-spacing:-.02em;color:#dce8ff;white-space:nowrap}.tick i{width:12px;height:12px;border-radius:50%;background:var(--grad);box-shadow:0 0 16px rgba(34,230,255,.8);flex:none}
@keyframes mq{to{transform:translateX(-50%)}}
section{padding:130px 0;position:relative}
.sec-h{display:flex;justify-content:space-between;align-items:flex-end;gap:60px;margin-bottom:64px;flex-wrap:wrap}.sec-h p{max-width:460px;font-size:18px;margin:0;color:var(--mut)}
.brands{display:grid;grid-template-columns:1.25fr .8fr 1.25fr;gap:20px;align-items:stretch}
.brands figure{margin:0;position:relative;border-radius:30px;overflow:hidden;border:1px solid var(--line);box-shadow:0 40px 90px -40px rgba(0,0,0,.9)}
.brands figure:after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,transparent 50%,rgba(5,10,24,.75)),linear-gradient(120deg,rgba(47,123,255,.18),transparent 50%);pointer-events:none}
.brands img{display:block;width:100%;height:100%;min-height:420px;object-fit:cover;transition:transform 1.4s var(--ease)}.brands figure:hover img{transform:scale(1.07)}
.brands figure:nth-child(2){margin-top:44px;margin-bottom:-44px}
.galerie{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px;margin-top:70px}.galerie figure{margin:0;border-radius:18px;overflow:hidden;border:1px solid var(--line);aspect-ratio:4/3}.galerie img{width:100%;height:100%;object-fit:cover;display:block;transition:transform 1s var(--ease)}.galerie figure:hover img{transform:scale(1.06)}
ul.ck.key li span{font-weight:600;font-size:1.06em;color:#fff}ul.ck.key{margin-bottom:6px;padding-bottom:10px;border-bottom:1px solid var(--line)}
.mgrid{display:grid;grid-template-columns:5fr 6fr;gap:22px;align-items:stretch}
.flow{display:flex;flex-direction:column}
.node{padding:30px 32px}.node small{display:block;font:200 14px/1 var(--sys);letter-spacing:.3em;color:var(--cy);margin-bottom:16px}.node p{margin:0;color:var(--mut);font-size:16.5px}
.node.hot{background:linear-gradient(150deg,rgba(47,123,255,.34),rgba(34,230,255,.1));border-color:rgba(34,230,255,.4)}
.wire{height:46px;width:2px;margin:0 auto;background:linear-gradient(180deg,transparent,var(--cy),transparent);background-size:100% 200%;animation:wire 2.2s linear infinite;border-radius:2px}
@keyframes wire{to{background-position:0 -200%}}
.big{padding:44px 46px}.big h3{font-size:clamp(26px,2.6vw,38px);font-weight:200;margin-bottom:8px}.big small{display:block;color:var(--cy);letter-spacing:.14em;text-transform:uppercase;font-size:12px;margin-bottom:26px;font-weight:500}
.ck{list-style:none;margin:0;padding:0}.ck li{display:grid;grid-template-columns:34px 1fr;gap:14px;padding:17px 0;border-top:1px solid var(--line);color:#d3dff4;font-size:17px;line-height:1.5}
.ck li svg{width:26px;height:26px;padding:5px;border-radius:50%;background:rgba(34,230,255,.14);stroke:var(--cy);fill:none;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;margin-top:1px}
.bento{display:grid;grid-template-columns:repeat(6,1fr);gap:16px}
.b{padding:36px 36px 34px;min-height:240px;display:flex;flex-direction:column}.b0{grid-column:span 4}.b1{grid-column:span 2}.b2{grid-column:span 2}.b3{grid-column:span 4}.b4,.b5{grid-column:span 3}
.num{font:200 clamp(48px,5vw,76px)/1 var(--sys);letter-spacing:-.04em;background:var(--grad);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:auto;padding-bottom:28px}
.b p{margin:0;color:var(--mut);font-size:16.5px;max-width:520px}
.duo{display:grid;grid-template-columns:1fr 1fr;gap:20px}
.pan{padding:44px 46px 28px}.pan:after{content:"";position:absolute;left:0;top:0;right:0;height:2px;background:var(--grad)}
.pan h3.col{font:500 12px/1 var(--sys);letter-spacing:.26em;text-transform:uppercase;color:var(--cy);margin-bottom:12px}
.it{display:grid;grid-template-columns:48px 1fr;gap:12px;padding:24px 0;border-top:1px solid var(--line)}.it:first-of-type{border-top:0}
.it .n{font:200 22px/1.3 var(--sys);color:var(--cy);letter-spacing:.06em}.it h3{font-size:22px;margin-bottom:6px}.it p{margin:0;color:var(--mut);font-size:16.5px}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;position:relative;padding-top:34px}
.steps .line{position:absolute;left:0;right:0;top:0;height:3px;border-radius:3px;background:var(--line)}.steps .line i{display:block;height:100%;width:var(--p,0%);border-radius:3px;background:var(--grad);box-shadow:0 0 18px rgba(34,230,255,.9);transition:width .2s linear}
.st{padding:34px 34px 30px}.st .big{display:block;font:200 clamp(80px,8vw,130px)/.9 var(--sys);letter-spacing:-.05em;color:transparent;-webkit-text-stroke:1.5px rgba(34,230,255,.75);margin-bottom:22px;padding:0}.st p{margin:0;color:var(--mut);font-size:16.5px}
.fin{padding:60px 0 130px}.cta-card{padding:80px 70px;display:flex;justify-content:space-between;align-items:center;gap:50px;flex-wrap:wrap;background:radial-gradient(800px 360px at 80% 0,rgba(47,123,255,.55),transparent 60%),linear-gradient(160deg,rgba(255,255,255,.08),rgba(255,255,255,.02))}
.cta-card h2{max-width:760px;margin:0;position:relative;z-index:1}.cta-card .btn{position:relative;z-index:1}
.cta-card .ring{width:520px;height:520px;inset:auto;right:-140px;top:-170px;opacity:.55;pointer-events:none}.cta-card .ring.r2{width:380px;height:380px;right:-70px;top:-100px}
form.box{max-width:820px;padding:50px 52px;border-radius:30px;background:linear-gradient(160deg,rgba(255,255,255,.07),rgba(255,255,255,.02));border:1px solid var(--line);backdrop-filter:blur(18px);position:relative;box-shadow:0 40px 100px -50px #000}
form.box:before{content:"";position:absolute;left:0;top:0;height:2px;width:100%;background:var(--grad);border-radius:30px 30px 0 0}
label{display:block;font:500 11px/1.2 var(--sys);letter-spacing:.18em;text-transform:uppercase;margin:28px 0 10px;color:var(--mut)}
input,select,textarea{width:100%;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.16);color:#fff;padding:17px 20px;font:300 16px/1.4 var(--sys);border-radius:16px;transition:border-color .25s,background .25s,box-shadow .25s}
input:focus,select:focus,textarea:focus{outline:0;border-color:var(--cy);background:rgba(34,230,255,.06);box-shadow:0 0 0 4px rgba(34,230,255,.12)}
textarea{min-height:130px;resize:vertical}.row2{display:grid;grid-template-columns:1fr 1fr;gap:22px}
.chk{display:flex;gap:14px;align-items:flex-start;font-weight:300;text-transform:none;letter-spacing:0;font-size:15px;margin:30px 0 6px;color:var(--mut)}.chk input{width:auto;margin-top:6px;accent-color:#22e6ff}
.opts{display:flex;flex-wrap:wrap;gap:10px}.opts label{margin:0;border:1px solid rgba(255,255,255,.18);padding:13px 20px;font:300 15px/1.2 var(--sys);letter-spacing:0;text-transform:none;cursor:pointer;display:flex;gap:10px;align-items:center;color:#d8e1ee;border-radius:999px;background:var(--card);transition:all .25s}
.opts label:hover{border-color:var(--cy)}.opts label:has(input:checked){border-color:var(--cy);background:rgba(34,230,255,.15);color:#fff;box-shadow:0 0 24px -6px rgba(34,230,255,.6)}.opts input{width:auto;accent-color:#22e6ff}
.err{background:rgba(255,90,90,.12);border:1px solid rgba(255,120,120,.6);padding:14px 18px;margin:0 0 8px;color:#ffd6d6;border-radius:14px}.hp{position:absolute;left:-9999px;opacity:0;height:0;overflow:hidden}
.page{padding:190px 0 140px;position:relative}.page .sub{max-width:660px;margin:22px 0 50px;font-size:20px;color:var(--mut)}
footer{padding:46px 0;color:#7f8fab;font-size:13.5px;border-top:1px solid var(--line);background:rgba(2,5,12,.6);backdrop-filter:blur(10px)}footer b{color:#fff;font-weight:500}
.js .rv{opacity:0;transform:translateY(50px) scale(.98);transition:opacity .9s var(--ease),transform 1.1s var(--ease);transition-delay:calc(var(--i,0)*90ms)}.js .rv.in{opacity:1;transform:none}
@media(prefers-reduced-motion:reduce){.aur i,.ring,.core,.bb,.tick div,.wire,h1,.lbl:before,.tag:before{animation:none}.js .rv{opacity:1;transform:none;transition:none}}
/* Horní lišta na menších obrazovkách: odkazy se nikdy nelámou na dva řádky, postupně se zkracuje a skrývá */
.bar nav a,.lang a{white-space:nowrap}.bar .wrap>a{flex:none}.bar nav{flex-wrap:nowrap}
@media(max-width:1340px){.bar .wrap{gap:16px;padding-left:20px}.bar nav{gap:18px;font-size:13px}.bar .btn{padding:12px 18px}.lang a{padding:6px 8px}}
@media(max-width:1140px){.bar nav a.hide{display:none}.bar nav{gap:12px}}
@media(max-width:600px){.bar{top:8px}.bar .wrap{height:54px;padding:0 6px 0 14px;gap:8px}.bar .wrap>a img,.bar .wrap>a svg{height:34px!important;width:auto}.lang{padding:3px}.lang a{padding:5px 6px;font-size:10px;letter-spacing:.06em}.bar .btn{padding:10px 13px;font-size:12px}.bar .btn svg{display:none}.lgi{width:36px;height:36px;margin-left:2px}.lgi svg{width:18px;height:18px}}
@media(max-width:430px){.bar nav a.btn{display:none}.bar .wrap>a img,.bar .wrap>a svg{height:30px!important}}
@media(max-width:900px){.facts,.mgrid,.duo,.steps,.brands,.row2{grid-template-columns:1fr}.bento{grid-template-columns:1fr}.bento>.b{grid-column:auto!important;min-height:0}
section{padding:80px 0}.hero{padding:140px 0 40px}.facts{margin-top:50px}.sec-h{margin-bottom:36px;gap:18px}.bar{top:10px}.bar .wrap{height:58px;padding:0 8px 0 18px;gap:12px}.bar nav a.hide{display:none}.bar nav{gap:10px}
.drum{right:-45%;top:22%;width:120vw;opacity:.55}.big,.pan{padding:30px 24px 16px}.cta-card{padding:44px 28px}form.box{padding:32px 22px}.page{padding:120px 0 80px}.brands figure:nth-child(2){margin:0}.brands img{min-height:280px}.tick span{font-size:26px}.steps .line{display:none}.steps{padding-top:0}}
`;

const CHEV = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h17M14 5l7 7-7 7"/></svg>';

const LGI_CSS = `.lgi{display:inline-flex;align-items:center;justify-content:center;width:42px;height:42px;margin-left:10px;border-radius:50%;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.05);color:#e8f0ff;transition:.2s;flex:none}.lgi svg{width:20px;height:20px}.lgi:hover{border-color:#22e6ff;color:#22e6ff;box-shadow:0 0 18px rgba(34,230,255,.35)}.lgmsg{padding:12px 14px;border-radius:12px;border:1px solid rgba(34,230,255,.4);background:rgba(34,230,255,.08);margin:0 0 16px}.lgalt{margin-top:22px;padding-top:18px;border-top:1px solid rgba(255,255,255,.1);font-size:14px;opacity:.85}.lgalt a{color:#22e6ff}`;
// Texty přihlašovací stránky (společné přihlášení pro partnery i tým)
const LG = {
  en: { h: 'Sign in', lead: 'Enter your e-mail. We will send you a sign-in link — it works for partners and for the team.', email: 'E-mail', send: 'Send sign-in link', sent: 'If this e-mail has access, we have sent you a sign-in link. It is valid for 1 hour.', team: 'Team member?', holyos: 'Sign in with HolyOS' },
  cs: { h: 'Přihlášení', lead: 'Zadejte e-mail. Pošleme vám přihlašovací odkaz — platí pro partnery i pro tým.', email: 'E-mail', send: 'Poslat přihlašovací odkaz', sent: 'Pokud k e-mailu existuje přístup, poslali jsme vám přihlašovací odkaz. Platí 1 hodinu.', team: 'Člen týmu?', holyos: 'Přihlásit přes HolyOS' },
  pl: { h: 'Logowanie', lead: 'Podaj e-mail. Wyślemy Ci link do logowania — dla partnerów i zespołu.', email: 'E-mail', send: 'Wyślij link', sent: 'Jeśli ten e-mail ma dostęp, wysłaliśmy link do logowania. Ważny 1 godzinę.', team: 'Członek zespołu?', holyos: 'Zaloguj przez HolyOS' },
  de: { h: 'Anmelden', lead: 'E-Mail eingeben. Wir senden Ihnen einen Anmeldelink — für Partner und Team.', email: 'E-Mail', send: 'Anmeldelink senden', sent: 'Wenn diese E-Mail Zugang hat, haben wir Ihnen einen Anmeldelink gesendet. Gültig 1 Stunde.', team: 'Teammitglied?', holyos: 'Mit HolyOS anmelden' },
};
// ── Sledování chování návštěvníků (vlastní, first-party) ─────────────────────
// Cookie lu_vid = anonymní ID návštěvníka. Události: zobrazení stránky, kliknutí, scroll 25/50/75/100 %,
// čas strávený v sekcích webu, aktivní čas na stránce, kliknutí do polí formuláře (bez hodnot).
// Jakmile návštěvník vyplní kontakt v poptávce, celá jeho historie (i zpětně) se připojí k leadu.
const TRACK_JS = `(function(){try{if(navigator.webdriver)return;var m=document.cookie.match(/(?:^|; )lu_vid=([a-z0-9]+)/),vid=m?m[1]:(Date.now().toString(36)+Math.random().toString(36).slice(2,10));
if(!m)document.cookie='lu_vid='+vid+'; Path=/; Max-Age=31536000; SameSite=Lax'+(location.protocol==='https:'?'; Secure':'');
var sid;try{sid=sessionStorage.getItem('lu_sid');if(!sid){sid=Math.random().toString(36).slice(2,12);sessionStorage.setItem('lu_sid',sid)}}catch(x){sid='x'}
var q=[],act=0,last=Date.now(),vis=!document.hidden,ff={};
function ev(t,l,d){q.push({t:t,p:location.pathname+location.hash,l:String(l||'').slice(0,160),d:d||null,at:Date.now()});if(q.length>=20)flush()}
function flush(){if(!q.length)return;var b=JSON.stringify({vid:vid,sid:sid,ev:q.splice(0)});try{if(navigator.sendBeacon&&navigator.sendBeacon('/t',b))return}catch(x){}try{fetch('/t',{method:'POST',body:b,keepalive:true})}catch(x){}}
ev('view',document.title,{ref:(document.referrer||'').slice(0,200),q:location.search.slice(0,200),w:innerWidth});
document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a,button,summary,label,[data-track]');if(!a)return;var txt=(a.getAttribute('data-track')||a.innerText||a.getAttribute('aria-label')||a.title||'').replace(/\\s+/g,' ').trim();var sec=a.closest('section[id]');ev('click',txt||'(bez textu)',{href:a.getAttribute('href')||null,sec:sec?sec.id:null})},true);
var marks=[25,50,75,100];addEventListener('scroll',function(){var h=document.documentElement,p=Math.round((h.scrollTop+innerHeight)/Math.max(1,h.scrollHeight)*100);while(marks.length&&p>=marks[0])ev('scroll',marks.shift()+' %')},{passive:true});
if('IntersectionObserver' in window){var st={};var io=new IntersectionObserver(function(es){es.forEach(function(x){var id=x.target.id;if(x.isIntersecting){st[id]=Date.now()}else if(st[id]){var s=Math.round((Date.now()-st[id])/1000);delete st[id];if(s>=3)ev('section',id,{s:s})}})},{threshold:.4});document.querySelectorAll('section[id]').forEach(function(s){io.observe(s)});
addEventListener('pagehide',function(){Object.keys(st).forEach(function(id){var s=Math.round((Date.now()-st[id])/1000);if(s>=3)ev('section',id,{s:s})});st={}})}
document.addEventListener('focusin',function(e){var n=e.target&&e.target.name;if(n&&n!=='website'&&/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)&&!ff[n]){ff[n]=1;var lb=e.target.closest('label')||(e.target.previousElementSibling&&e.target.previousElementSibling.tagName==='LABEL'?e.target.previousElementSibling:null);ev('field',lb?lb.textContent.trim():n,{n:n})}});
function tick(){var n=Date.now();if(vis&&n-last<30000)act+=n-last;last=n}
['mousemove','keydown','scroll','touchstart','click'].forEach(function(t){addEventListener(t,tick,{passive:true})});
function tm(){tick();var s=Math.round(act/1000);if(s>=2)ev('time',s+' s',{s:s});act=0}
document.addEventListener('visibilitychange',function(){if(document.hidden){tm();flush()}else{last=Date.now()}vis=!document.hidden});
addEventListener('pagehide',function(){tm();flush()});setInterval(function(){flush()},15000);
}catch(e){}})();`;
// Záznam obrazovky (rrweb): co přesně návštěvník na stránce dělá — přehrává se v detailu leadu.
// Knihovna je hostovaná u nás (/rr/rrweb-record.min.js); hesla se maskují.
const REPLAY_JS = `(function(){try{if(navigator.webdriver||!window.fetch)return;var m=document.cookie.match(/(?:^|; )lu_vid=([a-z0-9]+)/);if(!m)return;var vid=m[1],sid='x';try{sid=sessionStorage.getItem('lu_sid')||'x'}catch(x){}
var pv=Date.now().toString(36)+Math.random().toString(36).slice(2,8),seq=0,buf=[],busy=false;
function send(final){if(!buf.length)return;var ev=buf.splice(0),body=JSON.stringify({vid:vid,sid:sid,pv:pv,seq:seq++,path:location.pathname,ev:ev});
if(final){try{if(body.length<60000&&navigator.sendBeacon&&navigator.sendBeacon('/rr',body))return}catch(x){}try{fetch('/rr',{method:'POST',body:body,keepalive:body.length<60000})}catch(x){}return}
if(window.CompressionStream){try{var cs=new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'));new Response(cs).blob().then(function(b){return fetch('/rr?z=1',{method:'POST',body:b})}).catch(function(){});return}catch(x){}}
fetch('/rr',{method:'POST',body:body}).catch(function(){})}
var s=document.createElement('script');s.src='/rr/rrweb-record.min.js';s.async=true;s.onload=function(){try{rrwebRecord({emit:function(e){buf.push(e);if(buf.length>400)send(false)},maskInputOptions:{password:true},sampling:{mousemove:60,scroll:150,input:'last'},recordCanvas:false,collectFonts:false});
setInterval(function(){send(false)},5000);addEventListener('pagehide',function(){send(true)});document.addEventListener('visibilitychange',function(){if(document.hidden)send(true)})}catch(x){}};document.head.appendChild(s)}catch(e){}})();`;
// Měření i záznam běží až po souhlasu se statistickými cookies (cookie-consent.js); při odvolání se lu_vid smaže
const TRACK_TAG = `<script>cc.po('stat',function(){${TRACK_JS}});cc.po('stat',function(){${REPLAY_JS}});
addEventListener('cc:zmena',function(e){if(!e.detail.stat){document.cookie='lu_vid=; Path=/; Max-Age=0';try{sessionStorage.removeItem('lu_sid')}catch(x){}}});</script>`;
const ZS = require('./zasady');
const ccTag = (base) => `<script src="/cookie-consent.js" data-policy="${base}/privacy" data-accent="#2f7bff" data-bez-marketingu></script>`;
const PRIV = { cs: 'Ochrana osobních údajů a cookies', en: 'Privacy & cookies', pl: 'Prywatność i cookies', de: 'Datenschutz & Cookies' };
const TRACK_TYPES = ['view', 'click', 'scroll', 'section', 'field', 'time'];
// Připojí historii návštěvníka (cookie lu_vid) k leadu — i zpětně
async function linkVisitor(req, token) {
  const vid = readCookie(req, 'lu_vid'); if (!/^[a-z0-9]{8,30}$/.test(vid)) return;
  try {
    const r = (await q('UPDATE inquiries SET vid=COALESCE(vid,$2) WHERE token=$1 RETURNING id, vid', [token, vid])).rows[0];
    if (r) { await q('UPDATE lu_events SET inquiry_id=$1 WHERE vid=$2 AND inquiry_id IS NULL', [r.id, r.vid]); await q('UPDATE lu_replays SET inquiry_id=$1 WHERE vid=$2 AND inquiry_id IS NULL', [r.id, r.vid]); }
  } catch (e) { console.warn('[lu] linkVisitor:', e.message); }
}
function page({ lang, title, desc, body, canonicalPath, noindex }) {
  const t = T[lang];
  const alts = LANGS.map((l) => `<link rel="alternate" hreflang="${l}" href="${PUBLIC_URL}${l === 'en' ? '' : '/' + l}${canonicalPath === '/' ? '' : canonicalPath}">`).join('');
  const sw = LANGS.map((l) => `<a class="${l === lang ? 'on' : ''}" href="${l === 'en' ? '' : '/' + l}${canonicalPath === '/' ? (l === 'en' ? '/' : '') : canonicalPath}" hreflang="${l}">${NAMES[l]}</a>`).join('');
  const base = lang === 'en' ? '' : '/' + lang;
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title || t.title)}</title><meta name="description" content="${esc(desc || t.desc)}">
${noindex ? '<meta name="robots" content="noindex">' : alts}<meta name="theme-color" content="#04080f">
<meta property="og:title" content="${esc(title || t.title)}"><meta property="og:description" content="${esc(desc || t.desc)}"><meta property="og:type" content="website"><meta property="og:image" content="${PUBLIC_URL}/img/ireland.webp">
<script>document.documentElement.className+=' js'</script><style>${SITE_CSS}${LGI_CSS}</style></head><body>
<div class="aur"><i></i><i></i><i></i></div><div class="prog" id="prog"></div>
<div class="bar"><div class="wrap"><a href="${base || '/'}" style="display:block">${logoHtml(50)}</a>
<nav><a class="hide" href="${base}/#about">${esc(t.nav_about)}</a><a class="hide" href="${base}/#machines">${esc(t.nav_machines)}</a><a class="hide" href="${base}/#model">${esc(t.nav_model)}</a><a class="hide" href="${base}/#offer">${esc(t.nav_offer)}</a><a class="hide" href="${base}/#who">${esc(t.nav_who)}</a>
<div class="lang">${sw}</div><a class="btn" href="${base}/apply"><span>${esc(t.nav_apply)}${CHEV}</span></a><a class="lgi" href="${base}/login" rel="nofollow" aria-label="${esc((LG[lang] || LG.en).h)}" title="${esc((LG[lang] || LG.en).h)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/></svg></a></nav></div></div>
${body}
<footer><div class="wrap"><b>Laundry Unlimited</b> — ${esc(t.foot.replace(/^Laundry Unlimited\s*·\s*/, ''))}<span style="display:block;margin-top:8px;font-size:13px"><a href="${base}/privacy" style="color:inherit">${esc(PRIV[lang] || PRIV.en)}</a> · <a href="#" data-cc-nastaveni style="color:inherit"></a></span></div></footer>
<script>(function(){var els=[].slice.call(document.querySelectorAll('.rv')),pg=document.getElementById('prog'),sf=document.getElementById('sfill'),st=document.getElementById('steps');
function up(){var h=document.documentElement.scrollHeight-innerHeight;pg.style.width=(h>0?scrollY/h*100:0)+'%';if(sf&&st){var r=st.getBoundingClientRect(),p=Math.max(0,Math.min(1,(innerHeight*.75-r.top)/(r.height+innerHeight*.2)));st.style.setProperty('--p',(p*100)+'%')}}
addEventListener('scroll',up,{passive:true});up();
if(!('IntersectionObserver' in window)){els.forEach(function(e){e.classList.add('in')})}else{var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){e.target.classList.add('in');io.unobserve(e.target)}})},{threshold:.12});els.forEach(function(e){io.observe(e)})}
var fine=matchMedia('(hover:hover) and (pointer:fine)').matches&&!matchMedia('(prefers-reduced-motion:reduce)').matches;
if(fine){document.addEventListener('pointermove',function(e){var g=e.target.closest&&e.target.closest('.gl');if(g){var r=g.getBoundingClientRect();g.style.setProperty('--mx',(e.clientX-r.left)+'px');g.style.setProperty('--my',(e.clientY-r.top)+'px')}
var t=e.target.closest&&e.target.closest('.tilt');if(t){var q=t.getBoundingClientRect(),x=(e.clientX-q.left)/q.width-.5,y=(e.clientY-q.top)/q.height-.5;t.style.transition='transform .1s';t.style.transform='perspective(900px) rotateY('+(x*7)+'deg) rotateX('+(-y*7)+'deg) translateZ(0)'}});
document.addEventListener('pointerout',function(e){var t=e.target.closest&&e.target.closest('.tilt');if(t&&!t.contains(e.relatedTarget)){t.style.transition='transform .6s cubic-bezier(.16,1,.3,1)';t.style.transform=''}})}
})()</script>${ccTag(base)}${noindex ? '' : TRACK_TAG}
</body></html>`;
}

const ICO = {
  pin: '<path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18"/>',
  check: '<path d="M5 12.5l4.2 4.2L19 7"/>',
};
const ico = (n) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICO[n]}</svg>`;

function landing(lang) {
  const t = T[lang]; const base = lang === 'en' ? '' : '/' + lang;
  const nn = (i) => String(i + 1).padStart(2, '0');
  const li = (a) => a.map((x) => `<li>${ico('check')}<span>${esc(x)}</span></li>`).join('');
  // Další fotky instalací: stačí nahrát do public/img/instalace (jpg/png/webp), zobrazí se menší v mřížce
  const galerie = () => { let f = []; try { f = fs.readdirSync(path.join(__dirname, 'public', 'img', 'instalace')).filter((x) => /\.(jpe?g|png|webp)$/i.test(x)).sort(); } catch (e) { /* složka nemusí existovat */ }
    return f.length ? `<div class="galerie rv">${f.map((x) => `<figure><img src="/img/instalace/${encodeURIComponent(x)}" alt="" loading="lazy" decoding="async"></figure>`).join('')}</div>` : ''; };
  let sd = 21; const rnd = () => { sd = (sd * 16807) % 2147483647; return sd / 2147483647; };
  let bub = '';
  for (let i = 0; i < 18; i++) {
    const z = (8 + rnd() * 34).toFixed(0);
    bub += `<i class="bb" style="left:${(rnd() * 100).toFixed(1)}%;width:${z}px;height:${z}px;animation-duration:${(9 + rnd() * 12).toFixed(1)}s;animation-delay:-${(rnd() * 16).toFixed(1)}s"></i>`;
  }
  const words = [...t.offer.map((o) => o[0]), ...t.who.map((o) => o[0]), ...t.exp.map((o) => o[0])];
  const tk = words.map((w) => `<span>${esc(w)}</span><i></i>`).join('');
  const icons = ['pin', 'sliders', 'globe'];
  const stats = [t.stat1, t.stat2, t.stat3].map((s, i) => `<div class="gl tilt rv" style="--i:${i}"><span class="ic">${ico(icons[i])}</span>${esc(s)}</div>`).join('');
  const item = (o, i) => `<div class="it"><span class="n">${nn(i)}</span><div><h3>${esc(o[0])}</h3><p>${esc(o[1])}</p></div></div>`;
  const body = `
<div class="hero"><div class="drum"><i class="ring"></i><i class="ring r2"></i><i class="ring r3"></i><i class="core"></i></div>${bub}
<div class="wrap hw"><span class="lbl">${esc(t.hero_kicker)}</span><h1>${esc(t.hero_h)}</h1><p class="lead"><b>${esc(t.hero_sub)}</b><br>${esc(t.hero_p)}</p>
<div class="cta"><a class="btn" href="${base}/apply"><span>${esc(t.hero_cta)}${CHEV}</span></a><a class="btn line" href="#model"><span>${esc(t.hero_cta2)}</span></a></div>
<div class="facts">${stats}</div></div></div>
<div class="tick"><div>${tk}${tk}</div></div>
<section id="about"><div class="wrap"><div class="sec-h rv"><div><span class="lbl">${esc(t.nav_about)}</span><h2>${esc(t.about_h)}</h2></div><p>${esc(t.about_p)}</p></div>
<div class="facts" style="margin-top:0">${t.about_facts.map((f, i) => `<div class="gl tilt rv" style="--i:${i % 3}"><h3 style="font-size:44px;margin:0 0 8px">${esc(f[0])}</h3>${esc(f[1])}</div>`).join('')}</div>
<div class="gl rv" style="padding:34px 38px;margin-top:16px"><h3>${esc(t.about_prod)}</h3><p>${esc(t.about_prod_p)}</p></div>
${t.perf && t.perf.length ? `<div class="gl rv" style="padding:34px 38px;margin-top:16px"><h3>${esc(t.perf_h)}</h3><ul class="ck">${li(t.perf)}</ul></div>` : ''}</div></section>
<section id="machines"><div class="wrap"><div class="sec-h rv"><div><span class="lbl">${esc(t.mach_lbl)}</span><h2>${esc(t.mach_h)}</h2></div><p>${esc(t.mach_p)}</p></div>
<div class="facts" style="margin-top:0">${t.machines.map((m, i) => `<div class="gl tilt rv mach" style="--i:${i}"><div class="mimg"><img src="/img/stroj/${['mini', 'midi', 'max'][i]}" alt="${esc(m[0])}" loading="lazy" decoding="async" onerror="this.parentNode.remove()"></div><h3 style="font-size:38px;margin:0 0 4px">${esc(m[0])}</h3><small>${esc(m[1])}</small><p>${esc(m[2])}</p></div>`).join('')}</div>
<div class="duo" style="margin-top:16px"><div class="gl pan rv node hot"><h3 class="col">${esc(t.ben_h)}</h3>${t.ben_key && t.ben_key.length ? `<ul class="ck key">${li(t.ben_key)}</ul>` : ''}<ul class="ck">${li(t.ben)}</ul>${t.mach_cmp ? `<p>${esc(t.mach_cmp)}</p>` : ''}</div>
<div class="gl pan rv" style="--i:1"><h3 class="col">${esc(t.feat_h)}</h3><ul class="ck">${li(t.feat)}</ul></div></div>
<div class="sec-h rv" style="margin-top:70px"><div><h2 style="font-size:clamp(26px,3vw,40px)">${esc(t.inst_h)}</h2></div><p>${esc(t.inst_p)}</p></div>
<div class="brands rv"><figure class="tilt"><img src="/img/ireland.webp" alt="" loading="lazy" width="1200" height="900"></figure><figure class="tilt"><img src="/img/blue.webp" alt="" loading="lazy" width="900" height="1200"></figure><figure class="tilt"><img src="/img/orlen.webp" alt="" loading="lazy" width="1200" height="900"></figure></div>${galerie()}</div></section>
<section id="model"><div class="wrap"><div class="sec-h rv"><div><span class="lbl">${esc(t.nav_model)}</span><h2>${esc(t.model_h)}</h2></div><p>${esc(t.model_p)}</p></div>
<div class="facts" style="margin-top:0">${t.fr_cols.map((c, i) => `<div class="gl rv${i === 1 ? ' node hot' : ''}" style="--i:${i};padding:34px 30px"><h3>${esc(c[0])}</h3><p>${esc(c[1])}</p><ul class="ck">${li(c[2])}</ul></div>`).join('')}</div>
<div class="duo" style="margin-top:16px"><div class="gl node hot rv"><small>${esc(t.market_h)}</small><h3>${esc(t.market_h)}</h3><p>${esc(t.market_p)}</p></div>
<div class="gl pan rv" style="--i:1"><h3 class="col">${esc(t.rev_h)}</h3><ul class="ck">${li(t.rev)}</ul></div></div></div></section>
<section id="offer"><div class="wrap"><div class="sec-h rv"><div><span class="lbl">${esc(t.nav_offer)}</span><h2>${esc(t.offer_h)}</h2></div></div>
<div class="bento">${t.offer.map((o, i) => `<div class="gl b b${i} rv" style="--i:${i % 3}"><span class="num">${nn(i)}</span><h3>${esc(o[0])}</h3><p>${esc(o[1])}</p></div>`).join('')}</div></div></section>
<section id="who"><div class="wrap"><div class="sec-h rv"><div><span class="lbl">${esc(t.nav_who)}</span><h2>${esc(t.who_h)}</h2></div></div>
<div class="duo"><div class="gl pan rv"><h3 class="col">${esc(t.who_do)}</h3>${t.who.map(item).join('')}</div>
<div class="gl pan rv" style="--i:1"><h3 class="col">${esc(t.who_exp)}</h3>${t.exp.map(item).join('')}</div></div></div></section>
<section><div class="wrap"><div class="sec-h rv"><div><span class="lbl">${esc(t.steps_h)}</span><h2>${esc(t.steps_h)}</h2></div></div>
<div class="steps" id="steps"><div class="line"><i id="sfill"></i></div>${t.steps.map((o, i) => `<div class="gl st rv" style="--i:${i}"><span class="big">${i + 1}</span><h3>${esc(o[0])}</h3><p>${esc(o[1])}</p></div>`).join('')}</div></div></section>
<section class="fin"><div class="wrap"><div class="gl cta-card rv"><i class="ring"></i><i class="ring r2"></i><h2>${esc(t.cta_h)}</h2><a class="btn" href="${base}/apply"><span>${esc(t.hero_cta)}${CHEV}</span></a></div></div></section>`;
  return page({ lang, body, canonicalPath: '/' });
}

// Poptávka ve 2 krocích: nejdřív kontakt, po „Pokračovat" se ukáže dotazník
const STEP1 = { en: 'Continue to the questionnaire', cs: 'Pokračovat k dotazníku', pl: 'Przejdź do kwestionariusza', de: 'Weiter zum Fragebogen' };
function applyPage(lang, err, v) {
  const t = T[lang]; const base = lang === 'en' ? '' : '/' + lang; v = v || {};
  const body = `<div class="page"><div class="wrap"><span class="tag w">${esc(t.nav_apply)}</span><h2>${esc(t.form_h)}</h2><p class="sub">${esc(t.form_p)}</p>
<form class="box" method="post" action="${base}/apply" id="f">${err ? `<div class="err">${esc(err)}</div>` : ''}
<div class="hp"><label>Website<input name="website" tabindex="-1" autocomplete="off"></label></div>
<label style="margin-top:0">${esc(t.f_name)} *</label><input name="name" required maxlength="120" value="${esc(v.name)}" autocomplete="name">
<div class="row2"><div><label>${esc(t.f_email)} *</label><input name="email" type="email" required maxlength="160" value="${esc(v.email)}" autocomplete="email"></div>
<div><label>${esc(t.f_phone)}</label><input name="phone" maxlength="40" value="${esc(v.phone)}" autocomplete="tel"></div></div>
<div class="row2"><div><label>${esc(t.f_company)}</label><input name="company" maxlength="160" value="${esc(v.company)}" autocomplete="organization"></div>
<div><label>${esc(t.f_country)}</label><input name="country" maxlength="80" value="${esc(v.country)}" autocomplete="country-name"></div></div>
<div id="s1n" style="margin-top:26px${err ? ';display:none' : ''}"><button class="btn o" type="button" id="s1b"><span>${esc(STEP1[lang] || STEP1.en)}${CHEV}</span></button></div>
<div id="s2"${err ? '' : ' hidden'}>${QSTYLE}<div class="qwrap" style="margin-top:34px">${qFields(lang)}</div>
<label class="chk" style="margin-top:34px"><input type="checkbox" name="consent" value="1" id="cons"${err ? ' required' : ''}> <span>${esc(t.f_consent)}</span></label>
<div style="margin-top:26px"><button class="btn o" type="submit"><span>${esc(t.f_submit)}${CHEV}</span></button></div></div>
<input type="hidden" name="utm" id="utm" value=""><input type="hidden" name="lead" id="lead" value="${esc(v.lead || '')}"></form></div></div>
<script>(function(){var f=document.getElementById('f'),s2=document.getElementById('s2'),nb=document.getElementById('s1n'),b=document.getElementById('s1b');
function save(){try{var d=new URLSearchParams();['name','email','phone','company','country','utm','lead','website'].forEach(function(k){if(f.elements[k])d.append(k,f.elements[k].value)});fetch(f.getAttribute('action')+'/contact',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:d.toString()}).then(function(r){return r.ok?r.json():null}).then(function(j){if(j&&j.lead)f.elements.lead.value=j.lead}).catch(function(){})}catch(x){}}
function go(){var n=f.elements.name,e=f.elements.email;if(!n.reportValidity()||!e.reportValidity())return;save();s2.hidden=false;nb.style.display='none';document.getElementById('cons').required=true;var h=s2.querySelector('.qs');if(h)h.scrollIntoView({behavior:'smooth',block:'start'});}
b.addEventListener('click',go);f.addEventListener('keydown',function(ev){if(ev.key==='Enter'&&s2.hidden&&ev.target.tagName==='INPUT'){ev.preventDefault();go();}});
f.addEventListener('submit',function(ev){if(s2.hidden){ev.preventDefault();go();}});})();</script>
<script>try{var u={},p=new URLSearchParams(location.search);['utm_source','utm_medium','utm_campaign','gclid','fbclid'].forEach(function(k){if(p.get(k))u[k]=p.get(k)});if(document.referrer)u.ref=document.referrer.slice(0,200);document.getElementById('utm').value=JSON.stringify(u)}catch(e){}</script>`;
  return page({ lang, title: t.form_h + ' — Laundry Unlimited', body, canonicalPath: '/apply' });
}

const QSTYLE = `<style>.qs{font-size:26px;margin:46px 0 4px;padding-top:26px;border-top:1px solid var(--line)}.qs:first-of-type{margin-top:0;border:0;padding:0}.qg{font-size:17px;color:var(--cy);margin:26px 0 0}.qh{color:var(--mut);text-transform:none;letter-spacing:0;font-weight:300}.qi{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 18px;margin:10px 0 6px;color:#d8e1ee;font-size:15px;line-height:1.7}</style>`;
function qFields(lang) {
  const fld = (f) => f.group ? `<h3 class="qg">${esc(f.group)}</h3>` : `<label>${esc(f[2])}${f[3] ? ` <span class="qh">· ${esc(f[3])}</span>` : ''}</label>` + (f[1] === 'area' ? `<textarea name="f_${f[0]}" maxlength="2000"></textarea>` : `<input name="f_${f[0]}" maxlength="300"${f[1] === 'num' ? ' inputmode="decimal"' : ''}>`);
  return QSEC[lang].map((sec) => `<h3 class="qs">${esc(sec.h)}</h3>${sec.intro ? `<div class="qi">${sec.intro.map((x) => `<div>${esc(x)}</div>`).join('')}</div>` : ''}${sec.f.map(fld).join('')}`).join('');
}
function qAnswers(b) {
  const s = (x, n) => String(x == null ? '' : x).slice(0, n); const answers = {};
  for (const sec of QSEC.en) for (const f of sec.f) if (Array.isArray(f)) { const v = s(b['f_' + f[0]], f[1] === 'area' ? 2000 : 300).trim(); if (v) answers[f[0]] = v; }
  return answers;
}
function questionnairePage(lang, token, err) {
  const t = T[lang]; const base = lang === 'en' ? '' : '/' + lang;
  const radios = (name, opts) => `<div class="opts">${opts.map((o) => `<label><input type="radio" name="${name}" value="${esc(o)}"> ${esc(o)}</label>`).join('')}</div>`;
  const checks = (name, opts) => `<div class="opts">${opts.map((o) => `<label><input type="checkbox" name="${name}" value="${esc(o)}"> ${esc(o)}</label>`).join('')}</div>`;
  const qfields = qFields(lang);
  const body = `<style>.qs{font-size:26px;margin:46px 0 4px;padding-top:26px;border-top:1px solid var(--line)}.qs:first-of-type{margin-top:0;border:0;padding:0}.qg{font-size:17px;color:var(--cy);margin:26px 0 0}.qh{color:var(--mut);text-transform:none;letter-spacing:0;font-weight:300}.qi{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 18px;margin:10px 0 6px;color:#d8e1ee;font-size:15px;line-height:1.7}</style><div class="page"><div class="wrap"><span class="tag w">${esc(t.nav_apply)}</span><h2>${esc(t.q_h)}</h2><p class="sub">${esc(t.q_p)}</p>
<form class="box" method="post" action="${base}/questionnaire/${esc(token)}">${err ? `<div class="err">${esc(err)}</div>` : ''}
${qfields}
<div style="margin-top:28px;display:flex;gap:14px;flex-wrap:wrap;align-items:center"><button class="btn o" type="submit"><span>${esc(t.q_submit)}${CHEV}</span></button><a class="btn line" href="${base}/thanks"><span>${esc(t.q_skip)}</span></a></div></form></div></div>`;
  return page({ lang, title: t.q_h + ' — Laundry Unlimited', body, canonicalPath: '/questionnaire', noindex: true });
}

function simplePage(lang, h, p, path0, noindex) {
  const t = T[lang]; const base = lang === 'en' ? '' : '/' + lang;
  return page({ lang, title: h + ' — Laundry Unlimited', body: `<div class="page"><div class="wrap"><h2>${esc(h)}</h2><p class="sub">${esc(p)}</p><a class="btn dark" href="${base || '/'}"><span>${esc(t.back)}</span></a></div></div>`, canonicalPath: path0, noindex: noindex !== false });
}

// ── Jazyk: / = EN, /cs /pl /de ─────────────────────────────────────────────
app.get('/api/health', async (req, res) => { let db = false; try { await q('SELECT 1'); db = true; } catch (e) { /* bez DB */ } res.json({ ok: true, app: 'laundry-unlimited', db }); });
// HTML stránky se nikdy necachují, aby se po nasazení hned projevily změny
app.use((req, res, next) => { if (!/\.(webp|png|jpe?g|svg|ico|css|js|woff2?)$/i.test(req.path)) res.set('Cache-Control', 'no-cache'); next(); });
// Fotky strojů MINI / MIDI / MAX z Best Series 2.0 (BS2 je bere z ceníku HolyOS). Id položek ceníku jde přenastavit
// v env LU_MACHINE_IMG="mini,midi,max" (výchozí 11,12,20). V paměti drží 6 h; při chybě se vrátí 404 a karta zůstane bez fotky.
const BS2_URL = String(process.env.BS2_URL || 'https://www.bestseries2.cz').replace(/\/$/, '');
const MACH_IDS = (() => { const a = String(process.env.LU_MACHINE_IMG || '11,12,20').split(',').map((x) => parseInt(x, 10)); return { mini: a[0] || 11, midi: a[1] || 12, max: a[2] || 20 }; })();
const machImg = new Map();
app.get('/img/stroj/:kind(mini|midi|max)', async (req, res) => {
  const k = req.params.kind, c = machImg.get(k);
  if (c && Date.now() - c.at < 6 * 3600e3) return res.set('Content-Type', c.type).set('Cache-Control', 'public, max-age=86400').send(c.buf);
  try {
    const r = await fetch(BS2_URL + '/img/product/' + MACH_IDS[k], { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('BS2 ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer()), type = r.headers.get('content-type') || 'image/png';
    machImg.set(k, { at: Date.now(), buf, type });
    res.set('Content-Type', type).set('Cache-Control', 'public, max-age=86400').send(buf);
  } catch (e) { if (c) return res.set('Content-Type', c.type).send(c.buf); res.status(404).end(); }
});
// ── Překlad stránek: web EN → DE/PT, administrace CS → EN/DE/PT (viz preklad.js) ──
const ADMIN_LANGS = ['cs', 'en', 'de', 'pt'];
const adminLang = (req) => { const l = String(readCookie(req, 'lu_alang') || ''); return ADMIN_LANGS.includes(l) ? l : 'cs'; };
app.use((req, res, next) => {
  const send = res.send.bind(res);
  res.send = function (body) {
    try {
      if (typeof body === 'string' && body.length) {
        const ct = String(res.get('Content-Type') || ''), js = /javascript/.test(ct), html = !ct || /html/.test(ct);
        if (js || html) {
          const cil = /^\/admin/.test(req.path) ? adminLang(req) : (res.locals.prekladCs || '');
          if (cil && cil !== 'cs') {
            body = PREKLAD.preloz(body, 'cs>' + cil, js);
            if (html) body = body.replace(/<html lang="cs"/i, '<html lang="' + cil + '"');
            // Portál: lišta s menu je anglicky (pro DE/PT) — doložíme i překlad z angličtiny.
            if (html && res.locals.prekladCs && (cil === 'de' || cil === 'pt')) body = PREKLAD.preloz(body, 'en>' + cil);
          }
          if (html && /^\/admin/.test(req.path)) body = body.replace('<a data-al="' + (cil || 'cs') + '"', '<a class="on" data-al="' + (cil || 'cs') + '"');
          if ((!cil || cil === 'cs') && html && !js) {
            const m = /<html lang="(de|pt)"/i.exec(body.slice(0, 300));
            if (m) body = PREKLAD.preloz(body, 'en>' + m[1].toLowerCase());
          }
        }
      }
    } catch (e) { console.warn('[lu-i18n] překlad:', e.message); }
    return send(body);
  };
  next();
});
{
  const F = ['server.js', 'i18n.js', 'tasks-client.js', 'finance-client.js', 'model-client.js', 'audit-client.js', 'audit.js', 'tabulka01.html'].map((f) => path.join(__dirname, f));
  PREKLAD.start({ HOLYOS_URL, SECRET: LU_SECRET, zdroje: F });
  // Předehřátí: texty webu (EN) do DE/PT a české texty administrace do EN/DE/PT.
  const ploch = (v, out) => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach((x) => ploch(x, out)); else if (v && typeof v === 'object') Object.values(v).forEach((x) => ploch(x, out)); return out; };
  const webEn = ploch([T.en, QSEC.en], []).filter((x) => !/^[a-z_]+$/.test(x) && !/^(text|num|area)$/.test(x));
  PREKLAD.predehrej('en>de', webEn); PREKLAD.predehrej('en>pt', webEn);
  const adminCs = [].concat(...F.filter((f) => !/i18n\.js$/.test(f)).map((f) => { try { return PREKLAD.extrahujJs(fs.readFileSync(f, 'utf8')); } catch (e) { return []; } }));
  ['cs>en', 'cs>de', 'cs>pt'].forEach((p) => PREKLAD.predehrej(p, adminCs));
}
app.get('/admin/lang', (req, res) => {
  const l = String(req.query.l || ''); if (ADMIN_LANGS.includes(l)) res.setHeader('Set-Cookie', 'lu_alang=' + l + '; Path=/; Max-Age=31536000; SameSite=Lax' + (PUBLIC_URL.startsWith('https') ? '; Secure' : ''));
  let zpet = String(req.query.r || ''); if (!zpet) { try { const u = new URL(String(req.headers.referer || '')); zpet = u.pathname + u.search; } catch (e) { zpet = '/admin'; } } res.redirect(302, /^\/(admin|portal)(\/|$|\?)/.test(zpet) ? zpet : '/admin');
});
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', index: false }));
// Finanční report master franšízy (z „fin report master franchise.xlsx", všechny listy) — neindexuje se
// Záložka „Ekonomika prádlomatu" v /tabulka01 = kalkulačka z laundromats.eu (skripty se načítají odtamtud);
// její relativní volání API a fotky přeposíláme na laundromats.eu
const LM_URL = String(process.env.LM_URL || 'https://laundromats.eu').replace(/\/$/, '');
const lmJson = (p) => async (req, res) => {
  try { const r = await fetch(LM_URL + p, { signal: AbortSignal.timeout(15000) }); const j = await r.json();
    (j.machines || []).forEach((m) => { if (m && m.photo && m.photo.charAt(0) === '/') m.photo = LM_URL + m.photo; });
    res.set('Cache-Control', 'public, max-age=1800').json(j);
  } catch (e) { res.json({}); }
};
app.get('/api/ekonomika/fx', lmJson('/api/ekonomika/fx'));
app.get('/api/compounder/portal/machines', lmJson('/api/compounder/portal/machines'));
app.get('/media/:f([\\w.-]+)', (req, res) => res.redirect(302, LM_URL + '/media/' + req.params.f));
// Finanční report je jen v administraci (dřív veřejně na /tabulka01)
app.get('/tabulka01', (req, res) => res.redirect(302, '/admin/m/report'));
const BEZ_JAZYKA = /^\/(api|admin|portal|login|sso|robots\.txt|sitemap\.xml)/;
app.use((req, res, next) => {
  const m = /^\/(en|cs|pl|de|pt)(\/|$)/.exec(req.path);
  if (m) { req.lang = m[1]; req.url = req.url.slice(m[0].length - (m[2] === '/' ? 1 : 0)) || '/'; if (req.url.charAt(0) === '?') req.url = '/' + req.url; return next(); }
  req.lang = 'en';
  if (req.method === 'GET' && !BEZ_JAZYKA.test(req.path) && req.path === '/' && !req.query.l) {
    const al = String(req.headers['accept-language'] || '').toLowerCase();
    const first = /^\s*([a-z]{2})/.exec(al);
    const want = first && ['cs', 'sk'].includes(first[1]) ? 'cs' : first && LANGS.includes(first[1]) ? first[1] : 'en';
    const bot = /bot|crawl|spider|slurp|facebookexternalhit|bingpreview/i.test(req.headers['user-agent'] || '');
    if (!bot && want !== 'en') return res.redirect(302, '/' + want);
  }
  next();
});

// ── Veřejné stránky ────────────────────────────────────────────────────────
app.get('/', (req, res) => res.send(landing(req.lang)));
app.get('/apply', (req, res) => res.send(applyPage(req.lang)));
app.get('/privacy', (req, res) => res.send(page({ lang: req.lang, title: (PRIV[req.lang] || PRIV.en) + ' — Laundry Unlimited', canonicalPath: '/privacy',
  body: `<style>${ZS.ZASADY_CSS}.zasady{color:#c9d6ea}.zasady h1,.zasady h2,.zasady b{color:#fff}.zasady a{color:#4fd1ff}</style><div class="page"><div class="wrap">${ZS.zasadyHtml({ lang: req.lang, web: 'laundry-unlimited (franšízový web)',
    zpracovani: [
      { ucel: { cs: 'Vyřízení poptávky a jednání o franšíze', en: 'Handling your enquiry and franchise negotiations' }, udaje: { cs: 'jméno, e-mail, telefon, firma, země, město, odpovědi z dotazníku', en: 'name, e-mail, phone, company, country, city, questionnaire answers' }, zaklad: 'smlouva', doba: { cs: '3 roky od posledního kontaktu', en: '3 years from last contact' } },
      { ucel: { cs: 'Partnerský portál (přihlášení)', en: 'Partner portal (login)' }, udaje: { cs: 'e-mail, jméno, záznamy o přihlášení', en: 'e-mail, name, login records' }, zaklad: 'smlouva', doba: { cs: 'po dobu spolupráce + 3 roky', en: 'for the duration of the cooperation + 3 years' } },
      { ucel: { cs: 'Statistika návštěvnosti a záznam průchodu webem (jen se souhlasem)', en: 'Visit statistics and recording of website use (consent only)' }, udaje: { cs: 'anonymní ID prohlížeče, navštívené stránky, kliknutí, posun, záznam obrazovky (bez hesel); po odeslání poptávky propojeno s vaším kontaktem', en: 'anonymous browser ID, pages visited, clicks, scrolling, screen recording (no passwords); linked to your contact after you send an enquiry' }, zaklad: 'souhlas', doba: { cs: '12 měsíců', en: '12 months' } },
    ],
    cookies: [ZS.COOKIE_SOUHLAS,
      { nazev: 'lu_admin, lu_user', kat: 'nez', ucel: { cs: 'Přihlášení do administrace / partnerského portálu.', en: 'Login to the admin / partner portal.' }, doba: { cs: '8 hodin / 30 dní', en: '8 hours / 30 days' } },
      { nazev: 'lu_vid', kat: 'stat', ucel: { cs: 'Anonymní ID návštěvníka pro statistiku a záznam návštěvy.', en: 'Anonymous visitor ID for statistics and visit recording.' }, doba: { cs: '12 měsíců', en: '12 months' } },
      { nazev: 'lu_sid (sessionStorage)', kat: 'stat', ucel: { cs: 'Rozlišení jedné návštěvy.', en: 'Identifies a single visit.' }, doba: { cs: 'do zavření prohlížeče', en: 'until the browser is closed' } }],
    prijemci: [ZS.PRIJEMCI.railway, ZS.PRIJEMCI.ses, ZS.PRIJEMCI.ms] })}</div></div>` })));
app.get('/thanks', (req, res) => res.send(simplePage(req.lang, T[req.lang].thanks_h, T[req.lang].thanks_p, '/thanks')));
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nAllow: /\nDisallow: /admin\nSitemap: ' + PUBLIC_URL + '/sitemap.xml\n'));
app.get('/sitemap.xml', (req, res) => {
  const urls = []; LANGS.forEach((l) => { const b = l === 'en' ? '' : '/' + l; urls.push(PUBLIC_URL + (b || '/'), PUBLIC_URL + b + '/apply'); });
  res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + urls.map((u) => '<url><loc>' + u + '</loc></url>').join('') + '</urlset>');
});

const form = express.urlencoded({ extended: false, limit: '40kb' });
// Sběr událostí z TRACK_JS (sendBeacon posílá text/plain)
app.post('/t', express.text({ type: '*/*', limit: '30kb' }), async (req, res) => {
  res.status(204).end();
  try {
    if (!pool || /bot|crawl|spider|slurp|preview|headless/i.test(String(req.headers['user-agent'] || ''))) return;
    if (adminOf(req)) return; // tým se nesleduje
    if (limited('t:' + req.ip, 400, 3600e3)) return;
    const b = JSON.parse(String(req.body || '{}'));
    const vid = String(b.vid || ''); if (!/^[a-z0-9]{8,30}$/.test(vid)) return;
    const sid = String(b.sid || '').slice(0, 20);
    const evs = (Array.isArray(b.ev) ? b.ev : []).slice(0, 50).filter((e) => e && TRACK_TYPES.includes(e.t));
    if (!evs.length) return;
    const inq = (await q('SELECT id FROM inquiries WHERE vid=$1 ORDER BY id DESC LIMIT 1', [vid])).rows[0];
    const now = Date.now();
    for (const e of evs) {
      const at = Number(e.at); const when = Number.isFinite(at) && Math.abs(now - at) < 86400e3 ? new Date(at) : new Date();
      let d = null; try { d = e.d && typeof e.d === 'object' ? JSON.stringify(e.d).slice(0, 1000) : null; } catch (x) { d = null; }
      await q('INSERT INTO lu_events (vid, sid, inquiry_id, at, type, path, label, data, ip) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)', [vid, sid, inq ? inq.id : null, when, e.t, String(e.p || '').slice(0, 300), String(e.l || '').slice(0, 200), d, req.ip]);
    }
  } catch (e) { /* sběr nesmí nic shodit */ }
});
// Sběr záznamu obrazovky (rrweb) — ukládá se zkomprimovaně (gzip)
const rrBytes = new Map(); // vid → přijaté bajty za den (ochrana proti zahlcení)
app.post('/rr', express.raw({ type: '*/*', limit: '6mb' }), async (req, res) => {
  res.status(204).end();
  try {
    if (!pool || /bot|crawl|spider|slurp|preview|headless/i.test(String(req.headers['user-agent'] || '')) || adminOf(req)) return;
    if (limited('rr:' + req.ip, 2000, 3600e3)) return;
    let raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''));
    if (req.query.z) raw = zlib.gunzipSync(raw, { maxOutputLength: 30 * 1024 * 1024 });
    const b = JSON.parse(raw.toString('utf8'));
    const vid = String(b.vid || ''); if (!/^[a-z0-9]{8,30}$/.test(vid)) return;
    const pv = String(b.pv || ''); if (!/^[a-z0-9]{6,30}$/.test(pv)) return;
    if (!Array.isArray(b.ev) || !b.ev.length) return;
    const day = new Date().toISOString().slice(0, 10), k = vid + ':' + day, used = (rrBytes.get(k) || 0) + raw.length;
    if (rrBytes.size > 20000) rrBytes.clear(); rrBytes.set(k, used); if (used > 60 * 1024 * 1024) return; // max 60 MB/den na návštěvníka
    const json = JSON.stringify(b.ev); const gz = zlib.gzipSync(json);
    const inq = (await q('SELECT id FROM inquiries WHERE vid=$1 ORDER BY id DESC LIMIT 1', [vid])).rows[0];
    await q('INSERT INTO lu_replays (vid, sid, pv, seq, inquiry_id, path, n, bytes, data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [vid, String(b.sid || '').slice(0, 20), pv, Number(b.seq) || 0, inq ? inq.id : null, String(b.path || '').slice(0, 300), b.ev.length, json.length, gz]);
  } catch (e) { /* záznam nesmí nic shodit */ }
});
// Krok 1 poptávky: po „Pokračovat k dotazníku" se kontakt hned uloží jako lead (i když dotazník nedokončí).
// Vrací token leadu; finální odeslání pak tentýž lead jen doplní (žádný duplikát).
app.post('/apply/contact', form, async (req, res) => {
  const b = req.body || {}; const lang = req.lang;
  const v = { name: String(b.name || '').trim().slice(0, 120), email: String(b.email || '').trim().slice(0, 160), phone: String(b.phone || '').trim().slice(0, 40), company: String(b.company || '').trim().slice(0, 160), country: String(b.country || '').trim().slice(0, 80) };
  if (b.website) return res.json({ ok: true }); // honeypot
  if (!v.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) return res.status(400).json({ error: 'bad' });
  if (limited('applyc:' + req.ip, 10, 3600e3)) return res.status(429).json({ error: 'limit' });
  try {
    const tok = /^[\w-]{10,40}$/.test(String(b.lead || '')) ? String(b.lead) : null;
    if (tok) {
      const u = await q('UPDATE inquiries SET name=$2, email=$3, phone=$4, company=$5, country=$6 WHERE token=$1 AND answered_at IS NULL RETURNING token', [tok, v.name, v.email, v.phone || null, v.company || null, v.country || null]);
      if (u.rows[0]) { await linkVisitor(req, tok); return res.json({ ok: true, lead: tok }); }
    }
    const token = crypto.randomBytes(18).toString('base64url');
    let utm = null; try { const x = JSON.parse(String(b.utm || '{}')); if (x && typeof x === 'object') utm = JSON.stringify(x).slice(0, 1000); } catch (e) { /* bez UTM */ }
    await q('INSERT INTO inquiries (token, lang, name, email, phone, company, country, ip, user_agent, utm) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)', [token, lang, v.name, v.email, v.phone || null, v.company || null, v.country || null, req.ip, String(req.headers['user-agent'] || '').slice(0, 300), utm]);
    await linkVisitor(req, token);
    notifyHolyos('🧺 Nová poptávka (územní exkluzivita)', v.name + (v.country ? ' · ' + v.country : '') + ' · ' + v.email + ' — vyplňuje dotazník', '/');
    res.json({ ok: true, lead: token });
  } catch (e) { console.error('[lu] apply/contact:', e.message); res.status(500).json({ error: 'server' }); }
});
app.post('/apply', form, async (req, res) => {
  const lang = req.lang; const t = T[lang]; const b = req.body || {};
  const v = { name: String(b.name || '').trim().slice(0, 120), email: String(b.email || '').trim().slice(0, 160), phone: String(b.phone || '').trim().slice(0, 40), company: String(b.company || '').trim().slice(0, 160), country: String(b.country || '').trim().slice(0, 80) };
  if (b.website) return res.redirect(303, (lang === 'en' ? '' : '/' + lang) + '/thanks'); // honeypot (roboti)
  if (limited('apply:' + req.ip, 6, 3600e3)) return res.status(429).send(applyPage(lang, t.f_err_server, v));
  if (!v.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email) || !b.consent) return res.status(400).send(applyPage(lang, t.f_err, v));
  v.lead = /^[\w-]{10,40}$/.test(String(b.lead || '')) ? String(b.lead) : '';
  try {
    const ans = qAnswers(b); const hasAns = Object.keys(ans).length > 0;
    // Lead už vznikl v kroku 1 → jen doplnit kontakt + odpovědi (bez duplikátu a bez druhé notifikace)
    if (v.lead) {
      const u = await q('UPDATE inquiries SET name=$2, email=$3, phone=$4, company=$5, country=$6, answers=COALESCE($7::jsonb, answers), answered_at=CASE WHEN $7::jsonb IS NULL THEN answered_at ELSE now() END WHERE token=$1 RETURNING token', [v.lead, v.name, v.email, v.phone || null, v.company || null, v.country || null, hasAns ? JSON.stringify(ans) : null]);
      if (u.rows[0]) { await linkVisitor(req, v.lead); if (hasAns) notifyHolyos('📝 Poptávka: dotazník vyplněn', v.name + ' · ' + v.email, '/'); return res.redirect(303, (lang === 'en' ? '' : '/' + lang) + (hasAns ? '/thanks' : '/questionnaire/' + v.lead)); }
    }
    const token = crypto.randomBytes(18).toString('base64url');
    let utm = null; try { const u = JSON.parse(String(b.utm || '{}')); if (u && typeof u === 'object') utm = JSON.stringify(u).slice(0, 1000); } catch (e) { /* bez UTM */ }
    await q('INSERT INTO inquiries (token, lang, name, email, phone, company, country, ip, user_agent, utm, answers, answered_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12)', [token, lang, v.name, v.email, v.phone || null, v.company || null, v.country || null, req.ip, String(req.headers['user-agent'] || '').slice(0, 300), utm, hasAns ? JSON.stringify(ans) : null, hasAns ? new Date() : null]);
    await linkVisitor(req, token);
    notifyHolyos('🧺 Nová poptávka (územní exkluzivita)', v.name + (v.country ? ' · ' + v.country : '') + ' · ' + v.email, '/');
    res.redirect(303, (lang === 'en' ? '' : '/' + lang) + (hasAns ? '/thanks' : '/questionnaire/' + token));
  } catch (e) { console.error('[lu] apply:', e.message); res.status(500).send(applyPage(lang, t.f_err_server, v)); }
});
async function byToken(token) { if (!/^[\w-]{10,40}$/.test(String(token))) return null; return (await q('SELECT id, lang, answers FROM inquiries WHERE token=$1', [token])).rows[0] || null; }
app.get('/questionnaire/:token', async (req, res) => {
  const row = await byToken(req.params.token).catch(() => null);
  if (!row) return res.status(404).send(simplePage(req.lang, T[req.lang].err_h, T[req.lang].err_p, '/questionnaire'));
  res.send(questionnairePage(req.lang, req.params.token));
});
app.post('/questionnaire/:token', form, async (req, res) => {
  const lang = req.lang; const b = req.body || {};
  try {
    const row = await byToken(req.params.token);
    if (!row) return res.status(404).send(simplePage(lang, T[lang].err_h, T[lang].err_p, '/questionnaire'));
    const s = (x, n) => String(x == null ? '' : x).slice(0, n);
    const answers = {};
    for (const sec of QSEC.en) for (const f of sec.f) if (Array.isArray(f)) { const v = s(b['f_' + f[0]], f[1] === 'area' ? 2000 : 300).trim(); if (v) answers[f[0]] = v; }
    await q("UPDATE inquiries SET answers=$2::jsonb, answered_at=now(), updated_at=now() WHERE id=$1", [row.id, JSON.stringify(answers)]);
    notifyHolyos('🧺 Dotazník vyplněn', (answers.territory || '—') + (answers.capital ? ' · kapitál ' + answers.capital : ''), '/');
    res.redirect(303, (lang === 'en' ? '' : '/' + lang) + '/thanks');
  } catch (e) { console.error('[lu] questionnaire:', e.message); res.status(500).send(questionnairePage(lang, req.params.token, T[lang].f_err_server)); }
});

// ── Společná horní lišta (administrace i partnerský portál) ─────────────────
// Materiály (report, ekonomika, technika, proč LU) jsou jedna stránka tabulka01.html; server z ní
// ukáže jen skupinu záložek a nahradí hlavičku touhle lištou.
const SEKCE = [
  { k: 'report', ico: '📊', cs: 'Finanční report', en: 'Financial report', listy: ['PŘEHLED', 'DATA', 'podklad'] },
  { k: 'ekonomika', ico: '🧮', cs: 'Ekonomika prádlomatu', en: 'Laundromat economics', listy: ['EKO', 'EKOD'] },
  { k: 'technika', ico: '🛠', cs: 'Technické parametry', en: 'Technical parameters', listy: ['TECH'] },
  { k: 'proc', ico: '💡', cs: 'Proč Laundry Unlimited', en: 'Why Laundry Unlimited', listy: ['FR', 'MFR'] },
];
const BAR_CSS = `.alng{display:flex;gap:4px;padding:0 10px 8px}.alng a{flex:1;text-align:center;padding:4px 0!important;border:1px solid rgba(255,255,255,.18);border-radius:6px;font-size:11px;font-weight:700;letter-spacing:.04em;opacity:.7;justify-content:center!important}.alng a.on{opacity:1;background:rgba(34,230,255,.18);border-color:#22e6ff}.uside{position:fixed;left:0;top:0;bottom:0;width:244px;z-index:60;display:flex;flex-direction:column;gap:14px;padding:18px 14px;background:rgba(5,10,24,.94);border-right:1px solid rgba(255,255,255,.08);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
body:has(> .uside){padding-left:244px}.uside .brand{display:flex;flex-direction:column;gap:8px;text-decoration:none;padding:4px 6px 14px;border-bottom:1px solid rgba(255,255,255,.08)}
.uside .ttl{font-weight:800;font-size:15px;color:#fff}.uside .ttl small{display:block;font-weight:600;font-size:10.5px;color:#9fb0cc;letter-spacing:.08em;text-transform:uppercase;margin-top:2px}
.uside nav{display:flex;flex-direction:column;gap:3px;flex:1;overflow-y:auto}.uside nav a{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:11px;color:#a9b8d3;text-decoration:none;font-weight:700;font-size:14px}
.uside .uic{display:inline-grid;place-items:center;width:32px;height:32px;flex:none;border-radius:10px;background:linear-gradient(135deg,rgba(34,230,255,.10),rgba(47,123,255,.08));box-shadow:inset 0 0 0 1px rgba(34,230,255,.18);transition:box-shadow .2s,background .2s}.uside .uic svg{width:17px;height:17px}
.uside nav a:hover .uic{box-shadow:inset 0 0 0 1px rgba(34,230,255,.45)}.uside nav a.on .uic{background:linear-gradient(135deg,rgba(34,230,255,.28),rgba(47,123,255,.22));box-shadow:inset 0 0 0 1px rgba(34,230,255,.6),0 6px 18px -6px rgba(34,230,255,.6)}
.uside .rt a.rtl{display:flex;align-items:center;gap:10px;justify-content:flex-start;padding:7px 10px}.uside .rt a.rtl .uic{width:26px;height:26px;border-radius:8px}.uside .rt a.rtl .uic svg{width:14px;height:14px}
body:has(> .uside) .wrap,body:has(> .uside) .adm{max-width:none!important;margin:0!important;padding-left:32px!important;padding-right:32px!important}.uside nav.ubot{flex:none;padding:0 0 22px}.uside nav a:hover{color:#fff;background:rgba(255,255,255,.05)}.uside nav a.on{color:#fff;background:linear-gradient(90deg,rgba(34,230,255,.16),rgba(47,123,255,.08));box-shadow:inset 3px 0 0 #22e6ff}
.uside .rt{display:flex;flex-direction:column;gap:8px;padding-top:12px;border-top:1px solid rgba(255,255,255,.08)}.uside .rt a{color:#dbe7ff;text-decoration:none;font-size:13px;font-weight:700;padding:9px 12px;border:1px solid rgba(255,255,255,.14);border-radius:10px;text-align:center}.uside .rt a:hover{border-color:#22e6ff}.uside .who{color:#9fb0cc;font-size:12.5px;padding:0 4px}
body:has(> .uside) .adm{padding-top:58px!important}body:has(> .uside) .wrap{padding-top:58px!important}.utop{position:fixed;top:12px;right:20px;z-index:61;display:flex;gap:8px;align-items:center}.utop a{display:inline-flex;align-items:center;gap:8px;color:#dbe7ff;text-decoration:none;font-size:13px;font-weight:700;padding:6px 12px;border:1px solid rgba(255,255,255,.14);border-radius:10px;background:rgba(5,10,24,.85);backdrop-filter:blur(10px)}.utop a:hover{border-color:#22e6ff}.utop a .uic{display:inline-grid;place-items:center;width:24px;height:24px;border-radius:8px;background:linear-gradient(135deg,rgba(34,230,255,.10),rgba(47,123,255,.08));box-shadow:inset 0 0 0 1px rgba(34,230,255,.18)}.utop a .uic svg{width:14px;height:14px}.utop .who{color:#9fb0cc;font-size:12.5px;padding:0 4px}
@media(max-width:900px){body:has(> .uside) .adm,body:has(> .uside) .wrap{padding-top:14px!important}.uside nav.ubot{order:4;flex-basis:100%;border:0;padding:0}.utop{position:static;justify-content:flex-end;flex-wrap:wrap;padding:8px 14px}.utop .who{display:none}body:has(> .uside){padding-left:0}.uside{position:sticky;width:auto;bottom:auto;flex-direction:row;flex-wrap:wrap;align-items:center;gap:10px;padding:10px 14px;border-right:0;border-bottom:1px solid rgba(255,255,255,.08)}.uside .brand{flex-direction:row;align-items:center;border:0;padding:0}.uside nav{flex-direction:row;flex-basis:100%;order:3;overflow-x:auto;scrollbar-width:none}.uside nav::-webkit-scrollbar{display:none}.uside nav a{white-space:nowrap;padding:8px 11px}.uside .rt{flex-direction:row;margin-left:auto;border:0;padding:0}.uside .who{display:none}}.uside .setw{position:relative;flex:none;padding:10px 0 22px;border-top:1px solid rgba(255,255,255,.08)}.uside .setbtn{display:flex;align-items:center;gap:10px;width:100%;padding:10px 12px;border-radius:11px;border:0;background:transparent;color:#a9b8d3;font:inherit;font-weight:700;font-size:14px;cursor:pointer;text-align:left}.uside .setbtn:hover{color:#fff;background:rgba(255,255,255,.05)}.uside .setbtn.on{color:#fff;background:linear-gradient(90deg,rgba(34,230,255,.16),rgba(47,123,255,.08));box-shadow:inset 3px 0 0 #22e6ff}.uside .setbtn i{margin-left:auto;font-style:normal;font-size:11px;opacity:.6}.uside .setbtn:hover .uic{box-shadow:inset 0 0 0 1px rgba(34,230,255,.45)}.uside .setbtn.on .uic{background:linear-gradient(135deg,rgba(34,230,255,.28),rgba(47,123,255,.22));box-shadow:inset 0 0 0 1px rgba(34,230,255,.6),0 6px 18px -6px rgba(34,230,255,.6)}
.uside .setmenu{position:absolute;left:0;right:0;bottom:calc(100% - 14px);display:flex;flex-direction:column;gap:3px;padding:8px;border-radius:14px;background:#0b1630;border:1px solid rgba(34,230,255,.25);box-shadow:0 18px 50px -10px rgba(0,0,0,.7);z-index:5}.uside .setmenu[hidden]{display:none}.uside .setmenu a{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:10px;color:#a9b8d3;text-decoration:none;font-weight:700;font-size:13.5px}.uside .setmenu a:hover{color:#fff;background:rgba(255,255,255,.06)}.uside .setmenu a.on{color:#fff;background:linear-gradient(90deg,rgba(34,230,255,.16),rgba(47,123,255,.08))}
@media(max-width:900px){.uside .setw{order:4;padding:0;border:0;flex-basis:auto}.uside .setmenu{bottom:auto;top:100%;left:auto;right:0;width:260px}.uside .setbtn span:not(.uic),.uside .setbtn i{display:none}}
`;
// Ikony bočního menu: tenké linky s přechodem v barvách značky
const UICO = {
  leady: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  report: '<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 6-7"/><path d="M17 7h3v3"/>',
  ekonomika: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M8 6h8"/><path d="M8 11h.01M12 11h.01M16 11h.01M8 15h.01M12 15h.01M16 15h.01M8 19h.01M12 19h4"/>',
  technika: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  proc: '<path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.74c.6.48 1 1.17 1 1.94V17h6v-.32c0-.77.4-1.46 1-1.94A7 7 0 0 0 12 2z"/>',
  model: '<circle cx="12" cy="12" r="3"/><circle cx="4.5" cy="5.5" r="2"/><circle cx="19.5" cy="5.5" r="2"/><circle cx="4.5" cy="18.5" r="2"/><circle cx="19.5" cy="18.5" r="2"/><path d="M10 10 6 7M14 10l4-3M10 14l-4 3M14 14l4 3"/>',
  split: '<path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/>',
  audit: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  ucet: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  uzivatele: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6"/><path d="M16 11h6"/>',
  holyos: '<path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/>',
  mp: '<path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.6"/>',
  ukoly: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
};
const uico = (k) => `<span class="uic"><svg viewBox="0 0 24 24" fill="none" stroke="url(#lugr)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${UICO[k] || ''}</svg></span>`;
function topBar(o) {
  const en = o.lang && o.lang !== 'cs';
  const tabs = o.mode === 'admin'
    ? [{ k: 'ukoly', href: '/admin/tasks', t: 'Tasky' }, { k: 'leady', href: '/admin', t: 'Leady' }].concat(SEKCE.map((x) => ({ k: x.k, href: '/admin/m/' + x.k, t: x.cs })), [{ k: 'model', href: '/admin/model', t: 'Modelace business modelu' }, { k: 'split', href: '/admin/finance', t: 'Rozdělení financí' }, { k: 'mp', href: '/admin/marketplace', t: 'Marketplace lokalit' }])
    : SEKCE.filter((x) => (o.sekce || []).includes(x.k)).map((x) => ({ k: x.k, href: '/portal/m/' + x.k, t: en ? x.en : x.cs }));
  const rt = o.mode === 'admin'
    ? `<span class="alng">${ADMIN_LANGS.map((l) => `<a data-al="${l}" href="/admin/lang?l=${l}">${l.toUpperCase()}</a>`).join('')}</span><a href="/portal" class="rtl">${uico('report')}<span>Uživatelské prostředí</span></a><a href="/portal/logout" class="rtl"><span>Odhlásit</span></a>`
    : `<span class="alng">${ADMIN_LANGS.map((l) => `<a data-pl="${l}" href="/admin/lang?l=${l}"${l === (ADMIN_LANGS.includes(o.lang) ? o.lang : 'en') ? ' class="on"' : ''}>${l.toUpperCase()}</a>`).join('')}</span><span class="who">${esc(o.user || '')}</span>${o.admin ? `<a href="/admin" class="rtl">${uico('leady')}<span>Administrace</span></a>` : ''}<a href="/portal/logout">${en ? 'Log out' : 'Odhlásit'}</a>`;
  return `<aside class="uside"><svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><linearGradient id="lugr" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#22e6ff"/><stop offset="1" stop-color="#2f7bff"/></linearGradient></defs></svg><a class="brand" href="${o.mode === 'admin' ? '/admin' : '/portal'}">${logoHtml(30)}<span class="ttl">${o.mode === 'admin' ? 'Administrace' : (en ? 'Partner portal' : 'Partnerský portál')}<small>${o.mode === 'admin' ? 'jen pro tým' : 'Laundry Unlimited'}</small></span></a>
<nav>${tabs.map((x) => `<a href="${x.href}"${x.k === o.active ? ' class="on"' : ''}${x.k === 'ukoly' ? ' id="nav-ukoly"' : ''}>${uico(x.k)}<span>${esc(x.t)}</span></a>`).join('')}</nav>${o.mode === 'admin' ? '<script>fetch("/admin/api/tasks/count").then(function(r){return r.json()}).then(function(j){var a=document.getElementById("nav-ukoly");if(a&&j&&j.mine>0){var b=document.createElement("b");b.textContent=j.mine;b.title="Moje otevřené tasky";b.style.cssText="margin-left:auto;min-width:22px;height:22px;padding:0 7px;border-radius:999px;background:linear-gradient(135deg,#22e6ff,#2f7bff);color:#03101f;font-size:12px;display:inline-grid;place-items:center";a.appendChild(b)}}).catch(function(){})</script>' : ''}${o.mode === 'admin' ? `<div class="setw"><div class="setmenu" id="set-menu" hidden><a href="/admin/account"${o.active === 'ucet' ? ' class="on"' : ''}>${uico('ucet')}<span>Nastavení mého účtu</span></a><a href="/admin/audit"${o.active === 'audit' ? ' class="on"' : ''}>${uico('audit')}<span>Historie změn</span></a><a href="/admin/users"${o.active === 'uzivatele' ? ' class="on"' : ''}>${uico('uzivatele')}<span>Uživatelé administrace</span></a></div><button type="button" class="setbtn${['ucet', 'audit', 'uzivatele'].includes(o.active) ? ' on' : ''}" id="set-btn" aria-haspopup="true" aria-expanded="false">${uico('gear')}<span>Nastavení</span><i>▴</i></button></div><script>(function(){var b=document.getElementById("set-btn"),m=document.getElementById("set-menu");if(!b||!m)return;function c(){m.hidden=true;b.setAttribute("aria-expanded","false")}b.onclick=function(e){e.stopPropagation();var o=m.hidden;m.hidden=!o;b.setAttribute("aria-expanded",o?"true":"false")};document.addEventListener("click",function(e){if(!m.hidden&&!m.contains(e.target))c()});document.addEventListener("keydown",function(e){if(e.key==="Escape")c()})})()</script>` : ''}</aside><div class="utop">${rt}</div>`;
}
// Stránka materiálů v liště administrace / portálu
let T01 = null;
function materialsPage(sekce, bar, title, lang) {
  if (!T01) T01 = fs.readFileSync(path.join(__dirname, 'tabulka01.html'), 'utf8');
  const s = SEKCE.find((x) => x.k === sekce);
  return T01.replace(/<!--HDR-->[\s\S]*?<!--\/HDR-->/, '')
    .replace('<body>', '<body>' + bar)
    .replace('</head>', '<style>' + BAR_CSS + '</style><script>window.__ALLOW=' + JSON.stringify(s.listy) + ';</script></head>')
    .replace(/<title>[^<]*<\/title>/, '<title>' + esc(title + ' — ' + (s ? s.cs : '')) + '</title>')
    // Kalkulačka z laundromats.eu je česky — v jiném jazyce ji bereme přes /lmjs (přeloží preklad.js).
    .replace(/https:\/\/laundromats\.eu\/cesta\/(ekonomika|pradlomat-economy)\.js/g, (u, f) => (lang && lang !== 'cs' ? '/lmjs/' + f + '.js?l=' + encodeURIComponent(lang) : u));
}
const LMJS = {};
app.get('/lmjs/:f(ekonomika|pradlomat-economy).js', async (req, res) => {
  const f = req.params.f; let c = LMJS[f];
  try {
    if (!c || Date.now() - c.t > 10 * 60e3) {
      const r = await fetch(LM_URL + '/cesta/' + f + '.js', { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const src = await r.text(); const nove = !c;
      c = LMJS[f] = { t: Date.now(), src }; PREKLAD.pridejZdroj(src);
      if (nove) { const k = PREKLAD.extrahujJs(src); ['cs>en', 'cs>de', 'cs>pt'].forEach((p) => PREKLAD.predehrej(p, k)); }
    }
  } catch (e) { if (!c) return res.redirect(302, LM_URL + '/cesta/' + f + '.js'); }
  const l = String(req.query.l || ''); if (['en', 'de', 'pt'].includes(l)) res.locals.prekladCs = l;
  res.set('Cache-Control', 'no-cache').type('application/javascript').send(c.src);
});

// ── Společné přihlášení (/login): partner i admin přes odkaz v e-mailu ─────
const ADMIN_EMAILS = String(process.env.LU_ADMIN_EMAILS || 'tomas.holy@bestseries.cz').toLowerCase().split(/[,;\s]+/).filter(Boolean);
const hashPw = (pw) => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
function verifyPw(pw, stored) {
  try { const [salt, h] = String(stored).split(':'); const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, salt, 64); return a.length === b.length && crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}
const pwHits = new Map();
function pwLimited(key) { const now = Date.now(), a = (pwHits.get(key) || []).filter((x) => now - x < 900e3); a.push(now); pwHits.set(key, a); if (pwHits.size > 5000) pwHits.clear(); return a.length > 8; }
const LGP = {
  en: { pw: 'Password', bad: 'Incorrect e-mail or password.', hint: 'Forgot your password or do not have one yet? Leave it empty — we will send you a sign-in link.', go: 'Sign in' },
  cs: { pw: 'Heslo', bad: 'Nesprávný e-mail nebo heslo.', hint: 'Zapomněli jste heslo nebo ho ještě nemáte? Nechte ho prázdné — pošleme vám přihlašovací odkaz.', go: 'Přihlásit' },
  pl: { pw: 'Hasło', bad: 'Nieprawidłowy e-mail lub hasło.', hint: 'Nie pamiętasz hasła lub go nie masz? Zostaw puste — wyślemy link do logowania.', go: 'Zaloguj' },
  de: { pw: 'Passwort', bad: 'E-Mail oder Passwort falsch.', hint: 'Passwort vergessen oder noch keins? Leer lassen — wir senden Ihnen einen Anmeldelink.', go: 'Anmelden' },
};
function loginPage(lang, msg, err) {
  const t = LG[lang] || LG.en, base = lang === 'en' ? '' : '/' + lang;
  const body = `<div class="page"><div class="wrap"><span class="tag w">${esc(t.h)}</span><h2>${esc(t.h)}</h2><p class="sub">${esc(t.lead)}</p>
<div class="box" style="max-width:520px">${msg ? `<div class="lgmsg">${esc(msg)}</div>` : ''}${err ? `<div class="err">${esc(err)}</div>` : ''}
${msg ? '' : `<form method="post" action="${base}/login"><label style="margin-top:0">${esc(t.email)}</label><input name="email" type="email" required maxlength="160" autocomplete="email" autofocus><label>${esc((LGP[lang] || LGP.en).pw)}</label><input name="password" type="password" maxlength="200" autocomplete="current-password"><p class="sub" style="font-size:13px;margin:8px 0 0">${esc((LGP[lang] || LGP.en).hint)}</p><div style="margin-top:22px"><button class="btn o" type="submit"><span>${esc((LGP[lang] || LGP.en).go)}${CHEV}</span></button></div></form>`}
<div class="lgalt">${esc(t.team)} <a href="${toHolyos()}">${esc(t.holyos)}</a></div></div></div></div>`;
  return page({ lang, title: t.h + ' — Laundry Unlimited', body, canonicalPath: '/login', noindex: true });
}
const loginLang = (req) => (req.lang && req.lang !== 'en') ? req.lang : (/^\s*(cs|sk)/i.test(String(req.headers['accept-language'] || '')) ? 'cs' : 'en');
app.get('/login', async (req, res) => {
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
  if (adminOf(req) || await userOf(req)) return res.redirect(302, adminOf(req) ? '/admin' : '/portal');
  res.send(loginPage(loginLang(req)));
});
// Odeslání odkazu: e-mail týmu → odkaz do administrace, e-mail partnera → odkaz do portálu. Odpověď je pokaždé stejná.
let luMailErr = '';
async function sendAdminLink(email, lang, kind) {
  const ok = await sendAdminLinkRaw(email, lang, kind);
  if (kind === 'setup') {
    const sql = ok ? 'UPDATE admin_users SET invite_sent_at=now(), invite_count=invite_count+1, invite_error=NULL WHERE lower(email)=$1' : 'UPDATE admin_users SET invite_error=$2 WHERE lower(email)=$1';
    q(sql, ok ? [String(email).toLowerCase()] : [String(email).toLowerCase(), String(luMailErr || 'neznámá chyba').slice(0, 300)]).catch(() => {});
  }
  return ok;
}
async function sendAdminLinkRaw(email, lang, kind) {
  luMailErr = '';
  try {
    if (!LU_SECRET || !USER_KEY) { luMailErr = 'Na serveru Laundry Unlimited chybí LU_SSO_SECRET'; return false; }
    const cs = lang === 'cs', setup = kind === 'setup';
    const row = setup ? (await q('SELECT name, password_hash FROM admin_users WHERE lower(email)=$1', [email]).catch(() => ({ rows: [] }))).rows[0] : null;
    const tok = setup
      ? jwt.sign({ email, pv: String((row && row.password_hash) || '').slice(0, 12), aud: 'lu-admin-setup', iss: 'laundry-unlimited' }, USER_KEY, { expiresIn: '7d' })
      : jwt.sign({ email, aud: 'lu-admin-link', iss: 'laundry-unlimited' }, USER_KEY, { expiresIn: '1h' });
    const link = PUBLIC_URL + (setup ? '/admin/setup?t=' : '/admin/auth?t=') + encodeURIComponent(tok);
    const nm = row && row.name ? ', ' + row.name : '';
    const svc = jwt.sign({ aud: 'holyos-api', iss: 'laundry-unlimited' }, LU_SECRET, { expiresIn: '1m' });
    const subject = setup ? (cs ? 'Váš účet v administraci Laundry Unlimited — nastavte si heslo' : 'Your Laundry Unlimited administration account — set your password') : (cs ? 'Přihlášení do administrace Laundry Unlimited' : 'Sign in to Laundry Unlimited administration');
    const body = setup
      ? (cs ? 'Dobrý den' + nm + ',\n\nbyl vám vytvořen účet v administraci Laundry Unlimited. Kliknutím na tlačítko si nastavíte vlastní heslo a rovnou se přihlásíte. Odkaz platí 7 dní.\n\nLaundry Unlimited' : 'Hello' + nm + ',\n\nan account has been created for you in the Laundry Unlimited administration. Use the button to choose your password and sign in. The link is valid for 7 days.\n\nLaundry Unlimited')
      : (cs ? 'Dobrý den,\n\nzde je váš odkaz do administrace Laundry Unlimited. Platí 1 hodinu.\n\nLaundry Unlimited' : 'Hello,\n\nhere is your link to the Laundry Unlimited administration. It is valid for 1 hour.\n\nLaundry Unlimited');
    const label = setup ? (cs ? 'Nastavit heslo' : 'Set password') : (cs ? 'Otevřít administraci' : 'Open administration');
    const resp = await fetch(HOLYOS_URL + '/api/auth/lu/mail', { method: 'POST', headers: { Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: email, subject, body, link, linkLabel: label, lang: cs ? 'cs' : 'en' }), signal: AbortSignal.timeout(20000) });
    if (!resp.ok) { let d = ''; try { d = (await resp.json()).error || ''; } catch (e) { /* bez těla */ } luMailErr = 'HolyOS odpovědělo ' + resp.status + (d ? ': ' + d : ''); console.warn('[lu] admin mail ' + luMailErr); return false; }
    return true;
  } catch (e) { luMailErr = e.message; console.warn('[lu] admin mail:', e.message); return false; }
}
// Nastavení hesla z pozvánky (odkaz platí 7 dní, po nastavení hesla přestane fungovat)
function setupPage(t, err) {
  const body = `<div class="page"><div class="wrap"><span class="tag w">Laundry Unlimited</span><h2>Nastavte si heslo</h2><p class="sub">Vymyslete si heslo (min. 8 znaků). Po uložení se rovnou přihlásíte do administrace.</p>
<form class="box" method="post" action="/admin/setup" style="max-width:520px">${err ? `<div class="err">${esc(err)}</div>` : ''}<input type="hidden" name="t" value="${esc(t)}">
<label style="margin-top:0">Heslo *</label><input name="password" type="password" minlength="8" maxlength="200" required autocomplete="new-password" autofocus>
<label>Heslo znovu *</label><input name="password2" type="password" minlength="8" maxlength="200" required autocomplete="new-password">
<div style="margin-top:22px"><button class="btn o" type="submit"><span>Uložit heslo a přihlásit${CHEV}</span></button></div></form></div></div>`;
  return page({ lang: 'cs', title: 'Nastavení hesla — Laundry Unlimited', body, canonicalPath: '/admin/setup', noindex: true });
}
async function setupToken(t) {
  const d = jwt.verify(String(t || ''), USER_KEY, { audience: 'lu-admin-setup', issuer: 'laundry-unlimited' });
  const r = (await q('SELECT * FROM admin_users WHERE lower(email)=$1 AND active', [String(d.email).toLowerCase()])).rows[0];
  if (!r || String(r.password_hash || '').slice(0, 12) !== String(d.pv || '')) throw new Error('použitý nebo neplatný odkaz');
  return r;
}
app.get('/admin/setup', async (req, res) => {
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
  try { await setupToken(req.query.t); res.send(setupPage(String(req.query.t))); }
  catch (e) { res.status(401).send(loginPage('cs', '', 'Odkaz vypršel, už byl použit, nebo je neplatný. Požádejte o novou pozvánku.')); }
});
app.post('/admin/setup', form, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const t = String(req.body.t || '');
  try {
    const r = await setupToken(t);
    const pw = String(req.body.password || '');
    if (pw.length < 8) return res.status(400).send(setupPage(t, 'Heslo musí mít aspoň 8 znaků.'));
    if (pw !== String(req.body.password2 || '')) return res.status(400).send(setupPage(t, 'Hesla se neshodují.'));
    await q('UPDATE admin_users SET password_hash=$2, last_login_at=now() WHERE id=$1', [r.id, hashPw(pw)]);
    AUD.write(req, { actor: { name: r.name || r.email, email: String(r.email).toLowerCase() }, area: 'Přihlášení', action: 'Uživatel si nastavil heslo', method: 'POST', path: '/admin/setup' });
    const session = jwt.sign({ name: r.name || r.email, email: String(r.email).toLowerCase(), aud: 'lu-admin', iss: 'laundry-unlimited' }, SESSION_KEY, { expiresIn: '8h' });
    res.set('Set-Cookie', COOKIE + '=' + encodeURIComponent(session) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + 8 * 3600);
    res.redirect(302, '/admin');
  } catch (e) { res.status(401).send(loginPage('cs', '', 'Odkaz vypršel, už byl použit, nebo je neplatný. Požádejte o novou pozvánku.')); }
});
async function adminUserOf(email) {
  email = String(email || '').toLowerCase();
  if (ADMIN_EMAILS.includes(email)) { const r = (await q('SELECT * FROM admin_users WHERE lower(email)=$1', [email]).catch(() => ({ rows: [] }))).rows[0]; return r || { email, name: '', active: true, env: true }; }
  const r = (await q('SELECT * FROM admin_users WHERE lower(email)=$1 AND active', [email]).catch(() => ({ rows: [] }))).rows[0];
  return r || null;
}
async function doLogin(req, res, lang, back) {
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
  if (!portalLimited(String(req.ip || '')) && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    const au = await adminUserOf(email);
    if (au && au.active !== false) await sendAdminLink(email, lang === 'cs' ? 'cs' : 'en');
    else {
      const r = (await q('SELECT * FROM inquiries WHERE lower(email)=$1 AND portal_access ORDER BY id DESC LIMIT 1', [email]).catch(() => ({ rows: [] }))).rows[0];
      if (r) await sendPortalLink(r);
    }
  }
  res.set('Cache-Control', 'no-store').send(back((LG[lang] || LG.en).sent));
}
app.post('/login', form, async (req, res) => {
  const lang = loginLang(req), pw = String(req.body.password || '').slice(0, 200);
  if (pw) {
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
    const bad = () => res.status(401).set('Cache-Control', 'no-store').send(loginPage(lang, '', (LGP[lang] || LGP.en).bad));
    if (pwLimited(String(req.ip || '') + '|' + email)) return bad();
    const au = await adminUserOf(email);
    // Partner (lead s přístupem do portálu a nastaveným heslem) → portál
    if (!(au && au.active !== false && au.password_hash && verifyPw(pw, au.password_hash))) {
      const pr = (await q('SELECT * FROM inquiries WHERE lower(email)=$1 AND portal_access AND portal_password_hash IS NOT NULL ORDER BY id DESC', [email]).catch(() => ({ rows: [] }))).rows.find((x) => verifyPw(pw, x.portal_password_hash));
      if (pr) { portalSession(res, pr.id); await q('UPDATE inquiries SET portal_login_at=now() WHERE id=$1', [pr.id]).catch(() => {}); return res.set('Cache-Control', 'no-store').redirect(302, '/portal'); }
    }
    if (!au || au.active === false || !au.password_hash || !verifyPw(pw, au.password_hash)) { AUD.write(req, { actor: { name: au && au.name || email, email }, area: 'Přihlášení', action: 'Neúspěšné přihlášení heslem', ok: false, error: 'Špatný e-mail nebo heslo', method: 'POST', path: '/login' }); return bad(); }
    AUD.write(req, { actor: { name: au.name || email, email }, area: 'Přihlášení', action: 'Přihlášení e-mailem a heslem', method: 'POST', path: '/login' });
    if (au.id) q('UPDATE admin_users SET last_login_at=now() WHERE id=$1', [au.id]).catch(() => {});
    const session = jwt.sign({ name: au.name || email, email, aud: 'lu-admin', iss: 'laundry-unlimited' }, SESSION_KEY, { expiresIn: '8h' });
    res.set('Set-Cookie', COOKIE + '=' + encodeURIComponent(session) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + 8 * 3600);
    return res.set('Cache-Control', 'no-store').redirect(302, '/admin');
  }
  return doLogin(req, res, lang, (m) => loginPage(lang, m));
});
app.get('/admin/auth', async (req, res) => {
  try {
    const t = jwt.verify(String(req.query.t || ''), USER_KEY, { audience: 'lu-admin-link', issuer: 'laundry-unlimited' });
    const au = await adminUserOf(t.email);
    if (!au || au.active === false) throw new Error('není admin');
    AUD.write(req, { actor: { name: au.name || t.email, email: String(t.email).toLowerCase() }, area: 'Přihlášení', action: 'Přihlášení odkazem z e-mailu', method: 'GET', path: '/admin/auth' });
    if (au.id) q('UPDATE admin_users SET last_login_at=now() WHERE id=$1', [au.id]).catch(() => {});
    const session = jwt.sign({ name: au.name || t.email, email: String(t.email).toLowerCase(), aud: 'lu-admin', iss: 'laundry-unlimited' }, SESSION_KEY, { expiresIn: '8h' });
    res.set('Set-Cookie', COOKIE + '=' + encodeURIComponent(session) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + 8 * 3600);
    res.set('Cache-Control', 'no-store').redirect(302, '/admin');
  } catch (e) { res.status(401).set('Cache-Control', 'no-store').send(loginPage(loginLang(req), '', LG[loginLang(req)].h + ': odkaz vypršel nebo je neplatný / link expired.')); }
});

// ── Partnerský portál (/portal) ───────────────────────────────────────────
// Partner = lead s portal_access. Přihlášení bez hesla: e-mail → odkaz (24 h) → cookie na 30 dní.
// Co vidí, určují zaškrtávátka portal_sections v detailu leadu.
const UCOOKIE = 'lu_user';
const USER_KEY = LU_SECRET ? crypto.createHmac('sha256', LU_SECRET).update('lu-portal-session').digest('hex') : '';
const PT = {
  cs: { title: 'Partnerský portál', lead: 'Zadejte e-mail, na který vám přijde přihlašovací odkaz.', email: 'E-mail', send: 'Poslat odkaz', sent: 'Pokud k e-mailu existuje přístup, poslali jsme vám přihlašovací odkaz. Platí 24 hodin.', bad: 'Odkaz vypršel nebo je neplatný. Vyžádejte si nový.', none: 'Zatím pro vás nemáme zpřístupněné žádné materiály. Ozveme se.', hi: 'Vítejte', subj: 'Přihlášení do partnerského portálu Laundry Unlimited', body: (n) => 'Dobrý den' + (greetName(n, 'cs') ? ', ' + greetName(n, 'cs') : '') + ',\n\nzde je váš odkaz do partnerského portálu Laundry Unlimited. Platí 24 hodin.\n\nLaundry Unlimited', btn: 'Otevřít portál' },
  en: { title: 'Partner portal', lead: 'Enter your e-mail and we will send you a sign-in link.', email: 'E-mail', send: 'Send link', sent: 'If this e-mail has access, we have sent you a sign-in link. It is valid for 24 hours.', bad: 'The link has expired or is invalid. Please request a new one.', none: 'No materials have been shared with you yet. We will be in touch.', hi: 'Welcome', subj: 'Sign in to the Laundry Unlimited partner portal', body: (n) => 'Hello' + (greetName(n, 'en') ? ' ' + greetName(n, 'en') : '') + ',\n\nhere is your link to the Laundry Unlimited partner portal. It is valid for 24 hours.\n\nLaundry Unlimited', btn: 'Open the portal' },
};
const ptx = (lang) => PT[lang === 'cs' ? 'cs' : 'en'];
async function sendPortalLink(r) {
  try {
    luMailErr = '';
    if (!LU_SECRET || !USER_KEY) { luMailErr = 'Na serveru Laundry Unlimited chybí LU_SSO_SECRET'; return false; }
    const t = jwt.sign({ id: r.id, aud: 'lu-portal-link', iss: 'laundry-unlimited' }, USER_KEY, { expiresIn: '24h' });
    const T2 = ptx(r.lang), link = PUBLIC_URL + '/portal/auth?t=' + encodeURIComponent(t);
    const svc = jwt.sign({ aud: 'holyos-api', iss: 'laundry-unlimited' }, LU_SECRET, { expiresIn: '1m' });
    const resp = await fetch(HOLYOS_URL + '/api/auth/lu/mail', { method: 'POST', headers: { Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: r.email, subject: T2.subj, body: T2.body(r.name), link, linkLabel: T2.btn, lang: r.lang }), signal: AbortSignal.timeout(20000) });
    if (!resp.ok) { let d = ''; try { d = (await resp.json()).error || ''; } catch (e) { /* bez těla */ } luMailErr = 'HolyOS ' + resp.status + (d ? ': ' + d : ''); console.warn('[lu] portál mail ' + luMailErr); return false; }
    await q('UPDATE inquiries SET portal_link_at=now() WHERE id=$1', [r.id]);
    return true;
  } catch (e) { luMailErr = e.message; console.warn('[lu] portál mail:', e.message); return false; }
}
function portalSession(res, id) {
  const ses = jwt.sign({ id, aud: 'lu-portal', iss: 'laundry-unlimited' }, USER_KEY, { expiresIn: '30d' });
  res.set('Set-Cookie', UCOOKIE + '=' + encodeURIComponent(ses) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + 30 * 86400);
}
// Pozvánka do portálu: e-mail s odkazem na nastavení hesla (7 dní) + adresa přihlašovací stránky
// Oslovení v e-mailu: česky 5. pád křestního jména (Petře), anglicky křestní jméno s velkým písmenem
const capW = (w) => w ? w.charAt(0).toUpperCase() + w.slice(1) : w;
function greetName(name, lang) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  if (!first || /@/.test(first)) return '';
  if (lang === 'cs') { try { return capW(require('./vocative').vocFirst(first.toLowerCase())); } catch (e) { return capW(first); } }
  return capW(first);
}
const PINV = {
  cs: { subj: 'Přístup do partnerského portálu Laundry Unlimited — nastavte si heslo', body: (n, login) => 'Dobrý den' + (greetName(n, 'cs') ? ', ' + greetName(n, 'cs') : '') + ',\n\nzpřístupnili jsme vám partnerský portál Laundry Unlimited. Kliknutím na tlačítko si nastavíte heslo a rovnou se přihlásíte (odkaz platí 7 dní).\n\nPříště se přihlásíte na stránce ' + login + ' svým e-mailem a heslem.\n\nLaundry Unlimited', btn: 'Nastavit heslo', h: 'Nastavte si heslo', p: 'Vymyslete si heslo do partnerského portálu (min. 8 znaků). Po uložení se rovnou přihlásíte.', pw: 'Heslo', pw2: 'Heslo znovu', save: 'Uložit heslo a přihlásit', short: 'Heslo musí mít aspoň 8 znaků.', diff: 'Hesla se neshodují.', bad: 'Odkaz vypršel, už byl použit, nebo je neplatný. Na přihlašovací stránce si nechte poslat nový odkaz (heslo nechte prázdné).' },
  en: { subj: 'Access to the Laundry Unlimited partner portal — set your password', body: (n, login) => 'Hello' + (greetName(n, 'en') ? ' ' + greetName(n, 'en') : '') + ',\n\nwe have given you access to the Laundry Unlimited partner portal. Use the button to set your password and sign in (the link is valid for 7 days).\n\nNext time, sign in at ' + login + ' with your e-mail and password.\n\nLaundry Unlimited', btn: 'Set password', h: 'Set your password', p: 'Choose a password for the partner portal (min. 8 characters). After saving you will be signed in.', pw: 'Password', pw2: 'Repeat password', save: 'Save password and sign in', short: 'The password must have at least 8 characters.', diff: 'The passwords do not match.', bad: 'The link has expired, was already used, or is invalid. Request a new sign-in link on the login page (leave the password empty).' },
};
const pinv = (lang) => PINV[lang === 'cs' ? 'cs' : 'en'];
async function sendPortalInvite(r) {
  try {
    luMailErr = '';
    if (!LU_SECRET || !USER_KEY) { luMailErr = 'Na serveru Laundry Unlimited chybí LU_SSO_SECRET'; return false; }
    const t = jwt.sign({ id: r.id, pv: String(r.portal_password_hash || '').slice(0, 12), aud: 'lu-portal-setup', iss: 'laundry-unlimited' }, USER_KEY, { expiresIn: '7d' });
    const T2 = pinv(r.lang), link = PUBLIC_URL + '/portal/setup?t=' + encodeURIComponent(t);
    const login = PUBLIC_URL + (r.lang === 'cs' ? '/cs/login' : '/login');
    const svc = jwt.sign({ aud: 'holyos-api', iss: 'laundry-unlimited' }, LU_SECRET, { expiresIn: '1m' });
    const resp = await fetch(HOLYOS_URL + '/api/auth/lu/mail', { method: 'POST', headers: { Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: r.email, subject: T2.subj, body: T2.body(r.name, login), link, linkLabel: T2.btn, lang: r.lang }), signal: AbortSignal.timeout(20000) });
    if (!resp.ok) { let d = ''; try { d = (await resp.json()).error || ''; } catch (e) { /* bez těla */ } luMailErr = 'HolyOS ' + resp.status + (d ? ': ' + d : ''); console.warn('[lu] pozvánka do portálu ' + luMailErr); return false; }
    await q('UPDATE inquiries SET portal_invite_at=now(), portal_link_at=now() WHERE id=$1', [r.id]);
    return true;
  } catch (e) { luMailErr = e.message; console.warn('[lu] pozvánka do portálu:', e.message); return false; }
}
async function portalSetupRow(t) {
  const d = jwt.verify(String(t || ''), USER_KEY, { audience: 'lu-portal-setup', issuer: 'laundry-unlimited' });
  const r = (await q('SELECT * FROM inquiries WHERE id=$1 AND portal_access', [d.id])).rows[0];
  if (!r || String(r.portal_password_hash || '').slice(0, 12) !== String(d.pv || '')) throw new Error('neplatný odkaz');
  return r;
}
function portalSetupPage(lang, t, err) {
  const T2 = pinv(lang);
  const body = `<div class="page"><div class="wrap"><span class="tag w">Laundry Unlimited</span><h2>${esc(T2.h)}</h2><p class="sub">${esc(T2.p)}</p>
<form class="box" method="post" action="/portal/setup" style="max-width:520px">${err ? `<div class="err">${esc(err)}</div>` : ''}<input type="hidden" name="t" value="${esc(t)}">
<label style="margin-top:0">${esc(T2.pw)} *</label><input name="password" type="password" minlength="8" maxlength="200" required autocomplete="new-password" autofocus>
<label>${esc(T2.pw2)} *</label><input name="password2" type="password" minlength="8" maxlength="200" required autocomplete="new-password">
<div style="margin-top:22px"><button class="btn o" type="submit"><span>${esc(T2.save)}${CHEV}</span></button></div></form></div></div>`;
  return page({ lang: lang === 'cs' ? 'cs' : 'en', title: T2.h + ' — Laundry Unlimited', body, canonicalPath: '/portal/setup', noindex: true });
}
app.get('/portal/setup', async (req, res) => {
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
  try { const r = await portalSetupRow(req.query.t); res.send(portalSetupPage(r.lang, String(req.query.t))); }
  catch (e) { const l = loginLang(req); res.status(401).send(loginPage(l, '', pinv(l).bad)); }
});
app.post('/portal/setup', form, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const t = String(req.body.t || '');
  try {
    const r = await portalSetupRow(t); const T2 = pinv(r.lang);
    const pw = String(req.body.password || '');
    if (pw.length < 8) return res.status(400).send(portalSetupPage(r.lang, t, T2.short));
    if (pw !== String(req.body.password2 || '')) return res.status(400).send(portalSetupPage(r.lang, t, T2.diff));
    await q('UPDATE inquiries SET portal_password_hash=$2, portal_login_at=now() WHERE id=$1', [r.id, hashPw(pw)]);
    portalSession(res, r.id);
    res.redirect(302, '/portal');
  } catch (e) { const l = loginLang(req); res.status(401).send(loginPage(l, '', pinv(l).bad)); }
});
// V partnerském portálu se Finanční report a Proč Laundry Unlimited nezobrazují (zůstávají jen v administraci)
const PORTAL_HIDDEN = ['report', 'proc'];
const portalSek = (u) => (u && u.portal_sections || []).filter((k) => SEKCE.some((x) => x.k === k) && !PORTAL_HIDDEN.includes(k));
// Admin v uživatelském prostředí vidí všechny sekce (náhled očima partnera) a může přepnout zpět do administrace
async function portalUser(req) {
  // Jazyk portálu: volba z přepínače (cookie lu_alang) má přednost před jazykem uloženým u partnera.
  const zvol = String(readCookie(req, 'lu_alang') || ''), ok = ADMIN_LANGS.includes(zvol);
  const a = adminOf(req);
  if (a) return { name: a.name || 'Admin', lang: ok ? zvol : 'cs', portal_sections: SEKCE.map((x) => x.k), _admin: true };
  const u = await userOf(req);
  if (u && ok) u.lang = zvol;
  return u;
}
async function userOf(req) {
  if (!USER_KEY) return null;
  try {
    const t = jwt.verify(readCookie(req, UCOOKIE), USER_KEY, { audience: 'lu-portal', issuer: 'laundry-unlimited' });
    const r = (await q('SELECT * FROM inquiries WHERE id=$1 AND portal_access', [t.id])).rows[0];
    return r || null;
  } catch (e) { return null; }
}
const portalHits = new Map();
function portalLimited(ip) { const now = Date.now(), a = (portalHits.get(ip) || []).filter((x) => now - x < 3600e3); a.push(now); portalHits.set(ip, a); if (portalHits.size > 5000) portalHits.clear(); return a.length > 8; }
function portalShell(lang, body, bar) {
  const T2 = ptx(lang);
  return `<!doctype html><html lang="${['cs', 'de', 'pt'].includes(lang) ? lang : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(T2.title)} — Laundry Unlimited</title>
<style>${ADMIN_CSS}${BAR_CSS}.pbox{max-width:460px;margin:70px auto;padding:30px;border:1px solid var(--line);border-radius:20px;background:var(--card)}.pbox h1{margin:0 0 8px;font-size:26px}.pbox p{color:var(--mut)}.pbox input{width:100%;margin:6px 0 14px}</style></head><body>${bar || ''}${body}</body></html>`;
}
const loginBox = (lang, msg) => { const T2 = ptx(lang); return `<div class="pbox"><div style="margin-bottom:18px">${logoHtml(34)}</div><h1>${esc(T2.title)}</h1><p>${esc(msg || T2.lead)}</p>${msg ? '' : `<form method="post" action="/portal/login"><input type="hidden" name="lang" value="${esc(lang)}"><label>${esc(T2.email)}</label><input name="email" type="email" required maxlength="160" autocomplete="email"><button class="btn">${esc(T2.send)}</button></form>`}</div>`; };
const plang = (req) => (/^cs\b/i.test(String(req.query.lang || req.headers['accept-language'] || '')) ? 'cs' : 'en');
app.get('/portal', async (req, res) => {
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
  const u = await portalUser(req);
  if (!u) return res.redirect(302, plang(req) === 'cs' ? '/cs/login' : '/login');
  const sek = portalSek(u);
  if (sek.length) return res.redirect(302, '/portal/m/' + SEKCE.find((x) => sek.includes(x.k)).k);
  const T2 = ptx(u.lang);
  res.send(portalShell(u.lang, `<div class="pbox"><h1>${esc(T2.hi)}${u.name ? ', ' + esc(u.name) : ''}</h1><p>${esc(T2.none)}</p></div>`, topBar({ mode: 'portal', lang: u.lang, sekce: [], user: u.name, admin: u._admin })));
});
app.post('/portal/login', form, async (req, res) => {
  const lang = req.body.lang === 'cs' ? 'cs' : 'en';
  // Stejná odpověď vždy — nikdo nezjistí, které e-maily mají přístup
  return doLogin(req, res, lang, (m) => portalShell(lang, loginBox(lang, m)));
});
app.get('/portal/auth', async (req, res) => {
  try {
    const t = jwt.verify(String(req.query.t || ''), USER_KEY, { audience: 'lu-portal-link', issuer: 'laundry-unlimited' });
    const r = (await q('SELECT * FROM inquiries WHERE id=$1 AND portal_access', [t.id])).rows[0];
    if (!r) throw new Error('bez přístupu');
    const ses = jwt.sign({ id: r.id, aud: 'lu-portal', iss: 'laundry-unlimited' }, USER_KEY, { expiresIn: '30d' });
    await q('UPDATE inquiries SET portal_login_at=now() WHERE id=$1', [r.id]);
    res.set('Set-Cookie', UCOOKIE + '=' + encodeURIComponent(ses) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + 30 * 86400);
    res.set('Cache-Control', 'no-store').redirect(302, '/portal');
  } catch (e) { res.status(401).set('Cache-Control', 'no-store').send(portalShell(plang(req), loginBox(plang(req), ptx(plang(req)).bad) + '<p style="text-align:center"><a href="/portal">→ ' + esc(ptx(plang(req)).send) + '</a></p>')); }
});
app.get('/portal/m/:sekce(report|ekonomika|technika|proc)', async (req, res) => {
  const u = await portalUser(req);
  if (!u) return res.redirect(302, '/portal');
  const sek = portalSek(u);
  if (!sek.includes(req.params.sekce)) return res.redirect(302, '/portal');
  if (u.lang && u.lang !== 'cs') res.locals.prekladCs = ['en', 'de', 'pt'].includes(u.lang) ? u.lang : 'en';
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').send(materialsPage(req.params.sekce, topBar({ mode: 'portal', lang: u.lang, sekce: sek, active: req.params.sekce, user: u.name, admin: u._admin }), ptx(u.lang).title, u.lang));
});
app.get('/portal/logout', (req, res) => { res.set('Set-Cookie', [UCOOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0', COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0']); res.redirect(302, '/login'); });

// ── Administrace (SSO z HolyOS) ────────────────────────────────────────────
function adminOf(req) { if (!SESSION_KEY) return null; try { const t = jwt.verify(readCookie(req, COOKIE), SESSION_KEY, { audience: 'lu-admin', issuer: 'laundry-unlimited' }); return { name: t.name || '', email: t.email || '', pid: t.pid || null }; } catch (e) { return null; } }
const toHolyos = () => HOLYOS_URL + '/api/auth/sso/laundry-unlimited';
app.get('/sso', (req, res) => {
  try {
    if (!LU_SECRET) return res.status(500).type('text/plain').send('Chybí LU_SSO_SECRET');
    const t = jwt.verify(String(req.query.t || ''), LU_SECRET, { audience: 'laundry-unlimited', issuer: 'holyos' });
    const session = jwt.sign({ name: t.name || '', email: t.email ? String(t.email).toLowerCase() : undefined, pid: t.pid || undefined, aud: 'lu-admin', iss: 'laundry-unlimited' }, SESSION_KEY, { expiresIn: '8h' });
    if (t.pid) q('INSERT INTO sso_people (pid, name, email, last_at) VALUES ($1,$2,$3,now()) ON CONFLICT (pid) DO UPDATE SET name=EXCLUDED.name, email=COALESCE(EXCLUDED.email, sso_people.email), last_at=now()', [Number(t.pid), t.name || '', t.email ? String(t.email).toLowerCase() : null]).catch(() => {});
    AUD.write(req, { actor: { name: t.name || '', email: t.email ? String(t.email).toLowerCase() : '', pid: t.pid || null }, area: 'Přihlášení', action: 'Přihlášení z HolyOS', method: 'GET', path: '/sso' });
    res.set('Set-Cookie', COOKIE + '=' + encodeURIComponent(session) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + 8 * 3600);
    res.set('Cache-Control', 'no-store').redirect(302, '/admin');
  } catch (e) { res.status(401).type('text/plain').send('Přihlášení vypršelo. Otevři sekci Laundry Unlimited znovu z HolyOS.'); }
});
app.get('/admin/logout', (req, res) => { { const who = adminOf(req); if (who) AUD.write(req, { actor: who, area: 'Přihlášení', action: 'Odhlášení', method: 'GET', path: '/admin/logout' }); } res.set('Set-Cookie', [COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0', UCOOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0']); res.redirect(302, '/'); });
const requireAdmin = (req, res, next) => {
  const a = adminOf(req); if (a) { req.admin = a; return next(); }
  if (req.path.startsWith('/admin/api/')) return res.status(401).json({ ok: false, error: 'Přihlášení vypršelo. Otevři sekci znovu z HolyOS.' });
  res.redirect(302, '/login');
};
app.use('/admin/api', AUD.middleware); // auditní log: každá změna v administraci (kdo, kdy, odkud, co)
const LEAD_SRC = { web: '🌐 Online kampaň / web', akvizice: '🤝 Vlastní akvizice' };
const STATUSES = [['new', 'Nová'], ['contacted', 'Kontaktován'], ['talks', 'Jednání'], ['won', 'Partner'], ['lost', 'Ztraceno'], ['spam', 'Spam']];
const stLabel = (s) => (STATUSES.find((x) => x[0] === s) || [s, s])[1];
const stColor = { new: '#22d3ee', contacted: '#60a5fa', talks: '#f59e0b', won: '#22c55e', lost: '#94a3b8', spam: '#ef4444' };
const fmtDt = (d) => d ? new Date(d).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

app.get('/admin', requireAdmin, async (req, res) => {
  const rows = (await q("SELECT *, to_char(followup_at,'YYYY-MM-DD') AS fu_s FROM inquiries ORDER BY created_at DESC LIMIT 3000")).rows;
  const ans = (a) => a ? QSEC.en.map((sec) => { const rows = sec.f.filter((f) => Array.isArray(f) && a[f[0]]).map((f) => `<div><span class="k">${esc(f[2])}</span> ${esc(a[f[0]])}</div>`).join(''); return rows ? `<div class="k" style="margin-top:8px"><b>${esc(sec.h)}</b></div>${rows}` : ''; }).join('') || '<div class="mut">Dotazník je prázdný.</div>' : '<div class="mut">Dotazník zatím nevyplněn.</div>';
  const det = (r) => `<div class="det"><div class="g"><div><div class="k">E-mail</div>${r.email ? `<a href="mailto:${esc(r.email)}">${esc(r.email)}</a>` : '—'}</div><div><div class="k">Telefon</div>${r.phone ? `<a href="tel:${esc(r.phone)}">${esc(r.phone)}</a>` : '—'}</div></div>
<div class="ans">${ans(r.answers)}</div><div class="luact" style="margin:10px 0"><button type="button" class="btn sec sm actbtn" data-id="${r.id}">🕵️ Chování na webu</button><div class="actbox"></div></div>${r.utm && Object.keys(r.utm).length ? `<div class="mut small">Zdroj: ${esc(JSON.stringify(r.utm))}</div>` : ''}
<div class="act"><div class="rgrow"><label><span class="k">Země</span><input class="rg-country" list="dl-cty" maxlength="80" value="${esc(r.country || '')}" placeholder="Země"></label><label><span class="k">Město</span><input class="rg-city" list="dl-city" maxlength="80" value="${esc(r.city || '')}" placeholder="Město"></label><label><span class="k">Firma</span><input class="rg-company" maxlength="160" value="${esc(r.company || '')}" placeholder="Firma"></label></div>
<div class="rgrow"><label style="flex:0 0 220px;min-width:180px"><span class="k">Datum dalšího kontaktu / follow-up</span><input type="date" class="rg-fu" value="${esc(r.fu_s || '')}"></label><label style="flex:1 1 320px"><span class="k">Detail follow-upu — s čím se vrátíme do diskuse</span><textarea class="rg-fun" rows="2" maxlength="2000" placeholder="Co slíbit, na co navázat, jaký argument / nabídku přinést…">${esc(r.followup_note || '')}</textarea></label></div>
<select data-id="${r.id}" class="st">${STATUSES.map((x) => `<option value="${x[0]}"${x[0] === r.status ? ' selected' : ''}>${x[1]}</option>`).join('')}</select>
<input class="note" data-id="${r.id}" placeholder="Poznámka…" value="${esc(r.note || '')}"><button class="btn sm save" data-id="${r.id}">Uložit</button><button class="btn sm ghost del" data-id="${r.id}" title="Smazat poptávku">Smazat</button><span class="msg"></span>
<div class="portal" style="flex-basis:100%"><div class="k" style="margin-bottom:6px">Partnerský portál</div><label><input type="checkbox" class="pacc"${r.portal_access ? ' checked' : ''}> <b>Má přístup do portálu</b></label>
<div style="margin-top:4px"><span class="mut small">Co v portálu uvidí:</span><br>${SEKCE.filter((x) => !PORTAL_HIDDEN.includes(x.k)).map((x) => `<label><input type="checkbox" class="psec" value="${x.k}"${(r.portal_sections || []).includes(x.k) ? ' checked' : ''}> ${x.ico} ${esc(x.cs)}</label>`).join('')}</div>
<div style="margin-top:8px;display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button class="btn sm ghost plink" data-id="${r.id}" type="button">✉ Poslat přihlašovací odkaz</button><span class="mut small">${r.portal_login_at ? 'Naposledy přihlášen ' + fmtDt(r.portal_login_at) : 'Zatím se nepřihlásil'}${r.portal_link_at ? ' · odkaz poslán ' + fmtDt(r.portal_link_at) : ''}</span></div></div></div></div>`;
  const L = rows.map((r) => ({ id: r.id, name: r.name, company: r.company || '', note: r.note || '', country: r.country || '', city: r.city || '', status: r.status, st: stLabel(r.status), col: stColor[r.status] || '#64748b', src: r.source === 'akvizice' ? 'akvizice' : 'web', by: r.created_by || '', lang: String(r.lang || '').toUpperCase(), at: r.created_at, q: !!r.answers, fu: r.fu_s || '', fun: r.followup_note || '', det: det(r) }));
  const uniq = (a) => Array.from(new Set(a.filter(Boolean))).sort((x, y) => x.localeCompare(y, 'cs'));
  const dl = (id, a) => `<datalist id="${id}">${uniq(a).map((x) => `<option value="${esc(x)}">`).join('')}</datalist>`;
  res.set('Cache-Control', 'no-store').send(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Laundry Unlimited — administrace</title>
<style>${ADMIN_CSS}${TASK_CSS}.chip{border:1px solid var(--line);border-radius:999px;padding:3px 11px;font-size:12px;color:var(--text);background:#07111f;white-space:nowrap}.chip.ok{border-color:#22c55e;color:#86efac}.sp{flex:1}
.nlov{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:100;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:40px 14px}.nlov[hidden]{display:none}.nlbox{position:relative;width:min(680px,100%);background:#0b1630;border:1px solid var(--line);border-radius:18px;padding:24px 26px}.nlx{position:absolute;top:12px;right:14px;background:none;border:0;color:var(--mut);font-size:22px;cursor:pointer}.nlg{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px}.nlg .k,.nlbox label.k{display:block;margin-bottom:4px}@media(max-width:600px){.nlg{grid-template-columns:1fr}}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:7px}.small{font-size:12px}.k{color:var(--mut);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;margin-right:6px}
#ld tr.lr.open td{background:rgba(34,230,255,.06)}#ld tr.ldet>td{padding:0;cursor:default;background:#081224}#ld tr.ldet:hover td{background:#081224}.det{padding:4px 18px 18px}.g{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:12px 0}
.ans div{margin:4px 0}.act{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:14px}.act select{width:auto}.act .note{flex:1;min-width:180px}.msg{font-size:13px;color:#86efac}.rgrow{display:flex;gap:10px;flex-wrap:wrap;flex-basis:100%}.rgrow label{display:flex;flex-direction:column;gap:3px;flex:1;min-width:150px}
${BAR_CSS}.portal{margin-top:14px;padding:12px 14px;border:1px dashed rgba(34,230,255,.35);border-radius:12px;background:rgba(34,230,255,.04)}.portal label{display:inline-flex;align-items:center;gap:6px;margin:4px 14px 4px 0;font-size:13.5px;cursor:pointer}.portal input{width:auto;margin:0}
</style></head><body>${topBar({ mode: 'admin', active: 'leady' })}<div class="adm">
<div class="tkh"><h3 style="margin:0">Leady <span class="mut" style="font-weight:400">— poptávky z webu a vlastní akvizice</span></h3><button class="btn sm" id="nl-btn" type="button">＋ Nový lead</button><span class="sp"></span><a class="btn sm ghost" href="/admin/export.csv"><span>⬇ CSV</span></a></div>
<p class="mut" style="margin:2px 0 12px">Filtry a řazení jsou v hlavičce tabulky (země → město = regionální filtr). Klik na řádek otevře detail.</p>
<div class="tkw"><table id="ld" class="tkt"><thead><tr><th>Lead</th><th>Země</th><th>Město</th><th>Stav</th><th>Zdroj</th><th>Jazyk</th><th>Follow-up</th><th>Vytvořeno</th><th></th></tr></thead><tbody></tbody></table></div></div>
${dl('dl-cty', rows.map((r) => r.country))}${dl('dl-city', rows.map((r) => r.city))}
<script>window.__LEADS=${JSON.stringify(L).replace(/</g, '\\u003c')};</script>
<script src="/admin/column-filters.js"></script>
<script>
(function(){var L=window.__LEADS||[],OPEN={};var e=function(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})};
var fdt=function(v){return v?new Date(v).toLocaleString('cs-CZ',{day:'numeric',month:'numeric',year:'numeric',hour:'2-digit',minute:'2-digit'}):''};
var td0=(function(){var d=new Date();return d.getFullYear()+'-'+('0'+(d.getMonth()+1)).slice(-2)+'-'+('0'+d.getDate()).slice(-2)})();
function fuCell(l){if(!l.fu)return '<span class="mut">—</span>';var p=l.fu.split('-'),t=Number(p[2])+'. '+Number(p[1])+'. '+p[0],col=l.fu<td0?'#fca5a5':(l.fu===td0?'#fcd34d':'inherit'),lab=l.fu<td0?' · po termínu':(l.fu===td0?' · dnes':'');return '<b style="color:'+col+'">'+t+'</b><span style="color:'+col+';font-size:12px">'+lab+'</span>'+(l.fun?'<div class="ds" title="'+e(l.fun)+'">'+e(l.fun.length>60?l.fun.slice(0,60)+'…':l.fun)+'</div>':'')}
function row(l){return '<tr class="lr'+(OPEN[l.id]?' open':'')+'" data-lid="'+l.id+'"><td><span class="dot" style="background:'+l.col+'"></span><b>'+e(l.name)+'</b>'+(l.company||l.note?'<div class="ds">'+e([l.company,l.note].filter(Boolean).join(' · '))+'</div>':'')+'</td><td>'+(e(l.country)||'<span class="mut">—</span>')+'</td><td>'+(e(l.city)||'<span class="mut">—</span>')+'</td><td><span class="chip" style="border-color:'+l.col+'">'+e(l.st)+'</span></td><td><span class="chip" title="'+(l.by?'zadal(a) '+e(l.by):'')+'">'+(l.src==='akvizice'?'🤝 akvizice':'🌐 web')+'</span></td><td class="mut">'+e(l.lang)+'</td><td>'+fuCell(l)+'</td><td class="mut">'+fdt(l.at)+'</td><td>'+(l.q?'<span class="chip ok">dotazník</span>':'')+'</td></tr>'+'<tr class="ldet" data-for="'+l.id+'"'+(OPEN[l.id]?'':' hidden')+'><td colspan="9">'+l.det+'</td></tr>'}
var cols=[{key:'name',label:'Lead',type:'text',ph:'Jméno, firma…',get:function(l){return l.name+' '+l.company+' '+l.note},sortGet:function(l){return l.name},enum:false},
{key:'country',label:'Země',type:'text',get:function(l){return l.country||'(prázdné)'},enum:true},
{key:'city',label:'Město',type:'text',get:function(l){return l.city||'(prázdné)'},enum:true},
{key:'st',label:'Stav',type:'text',get:function(l){return l.st},enum:true},
{key:'src',label:'Zdroj',type:'text',get:function(l){return l.src==='akvizice'?'Vlastní akvizice':'Online kampaň / web'},enum:true},
{key:'lang',label:'Jazyk',type:'text',get:function(l){return l.lang},enum:true},
{key:'fu',label:'Follow-up',type:'date',ph:'dd.mm.rrrr',get:function(l){return l.fu}},
{key:'at',label:'Vytvořeno',type:'date',ph:'dd.mm.rrrr',get:function(l){return l.at}},null];
var T=window.ColFilters&&window.ColFilters.table?window.ColFilters.table({table:'#ld',columns:cols,renderRow:row,noun:'leadů',emptyText:'Zatím žádné leady.'}):null;
if(T)T.setRows(L);else document.querySelector('#ld tbody').innerHTML=L.map(row).join('');
document.querySelector('#ld').addEventListener('click',function(ev){var tr=ev.target.closest('tr.lr');if(!tr)return;var id=tr.getAttribute('data-lid');OPEN[id]=!OPEN[id];tr.classList.toggle('open',!!OPEN[id]);var d=document.querySelector('#ld tr.ldet[data-for="'+id+'"]');if(d)d.hidden=!OPEN[id]});
})();
</script>
<div class="nlov" id="nl-ov" hidden><div class="nlbox"><button type="button" class="nlx" id="nl-x" title="Zavřít" aria-label="Zavřít">✕</button><h3 style="margin:0 0 12px">Nový lead</h3><form id="nl-f">
<label class="k">Zdroj leadu *</label><div style="display:flex;gap:16px;flex-wrap:wrap;margin:4px 0 12px"><label><input type="radio" name="source" value="akvizice" checked> 🤝 Moje akviziční práce</label><label><input type="radio" name="source" value="web"> 🌐 Online kampaň / web</label></div>
<div class="nlg"><div><label class="k">Jméno a příjmení *</label><input name="name" maxlength="120" required autocomplete="off"></div><div><label class="k">Firma</label><input name="company" maxlength="160" autocomplete="off"></div>
<div><label class="k">E-mail</label><input name="email" type="email" maxlength="160" autocomplete="off"></div><div><label class="k">Telefon</label><input name="phone" maxlength="40" autocomplete="off"></div>
<div><label class="k">Země</label><input name="country" maxlength="80" placeholder="např. Česko" autocomplete="off" list="dl-cty"></div><div><label class="k">Město</label><input name="city" maxlength="80" placeholder="např. Brno" autocomplete="off" list="dl-city"></div><div><label class="k">Jazyk komunikace</label><select name="lang"><option value="cs">Čeština</option><option value="en">English</option><option value="de">Deutsch</option><option value="pl">Polski</option><option value="sk">Slovenčina</option></select></div>
<div><label class="k">Stav</label><select name="status">${STATUSES.map((x) => `<option value="${x[0]}"${x[0] === 'contacted' ? ' selected' : ''}>${x[1]}</option>`).join('')}</select></div>
<div><label class="k">Datum dalšího kontaktu / follow-up</label><input name="followup_at" type="date"></div></div>
<label class="k" style="margin-top:10px;display:block">Detail follow-upu — s čím se vrátíme do diskuse</label><textarea name="followup_note" maxlength="2000" rows="2" placeholder="Co slíbit, na co navázat, jaký argument / nabídku přinést…"></textarea>
<label class="k" style="margin-top:10px;display:block">Poznámka</label><textarea name="note" maxlength="2000" rows="3" placeholder="Kde jsme se potkali, co ho zajímá, další krok…"></textarea>
<div class="mut small" style="margin-top:6px">Stačí jméno a e-mail nebo telefon.</div><div id="nl-err" style="color:#fca5a5;font-size:13px;margin-top:6px"></div>
<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px"><button class="btn sm" type="submit">Uložit lead</button></div></form></div></div>
<script>
(function(){var ov=document.getElementById('nl-ov'),f=document.getElementById('nl-f');document.getElementById('nl-btn').onclick=function(){ov.hidden=false;f.querySelector('[name=name]').focus()};document.getElementById('nl-x').onclick=function(){ov.hidden=true};
f.onsubmit=async function(e){e.preventDefault();var d={};[].forEach.call(f.elements,function(i){if(!i.name)return;if(i.type==='radio'){if(i.checked)d[i.name]=i.value}else d[i.name]=i.value});var er=document.getElementById('nl-err');er.textContent='';
var r=await fetch('/admin/api/inquiry/new',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(d)});var j=await r.json().catch(function(){return{}});if(j.ok)location.reload();else er.textContent=j.error||'Uložení se nepovedlo'}})();
</script>
<script>
async function call(url,body){const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return r.json()}
var ACT_SEC={about:'O nás',machines:'Prádlomaty',model:'Franšízový model',offer:'Co získáte',who:'Co děláme a očekáváme'};
var ACT_TY={view:'👁 Stránka',click:'🖱 Klik',scroll:'↕ Scroll',section:'⏱ Sekce',field:'✍️ Pole formuláře',time:'⌛ Aktivní čas'};
function aesc(t){return String(t==null?'':t).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function adur(s){s=Math.round(s||0);return s>=3600?Math.floor(s/3600)+' h '+Math.floor(s%3600/60)+' min':s>=60?Math.floor(s/60)+' min '+(s%60)+' s':s+' s'}
function adt(d){return d?new Date(d).toLocaleString('cs-CZ',{day:'numeric',month:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—'}
document.addEventListener('click',async function(e){var b=e.target.closest('.actbtn');if(!b)return;e.stopPropagation();var box=b.parentNode.querySelector('.actbox');if(box.innerHTML){box.innerHTML='';return}box.innerHTML='<div class="mut small">Načítám…</div>';
try{var r=await fetch('/admin/api/inquiry/'+b.dataset.id+'/activity',{credentials:'same-origin'});var j=await r.json();if(!j.ok)throw new Error(j.error||r.status);
if(!j.events.length){box.innerHTML='<div class="mut small" style="margin-top:6px">Zatím žádná zaznamenaná aktivita. Sleduje se od nasazení měření; u leadů zadaných ručně (vlastní akvizice) se aktivita objeví, jen když přijdou na web a vyplní kontakt.</div>';return}
var S=j.summary,h='<div style="margin-top:8px;border:1px solid var(--line);border-radius:14px;padding:12px 14px;background:rgba(255,255,255,.02)">';
h+='<div style="display:flex;gap:18px;flex-wrap:wrap;margin-bottom:8px"><div><div class="k">Návštěv</div><b>'+S.visits+'</b></div><div><div class="k">Aktivní čas</div><b>'+adur(S.time_s)+'</b></div><div><div class="k">Zobrazení stránek</div><b>'+S.views+'</b></div><div><div class="k">Max. scroll</div><b>'+S.max_scroll+' %</b></div><div><div class="k">Poprvé</div><b>'+adt(S.first)+'</b></div><div><div class="k">Naposledy</div><b>'+adt(S.last)+'</b></div></div>';
var bar=function(list,fmt){if(!list.length)return '<div class="mut small">—</div>';var mx=list[0][1]||1;return list.map(function(x){return '<div style="display:flex;align-items:center;gap:8px;font-size:13px;margin:2px 0"><span style="flex:0 0 46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+aesc(x[0])+'">'+aesc(ACT_SEC[x[0]]||x[0])+'</span><span style="flex:1;height:7px;border-radius:4px;background:rgba(34,230,255,.12)"><i style="display:block;height:7px;border-radius:4px;background:linear-gradient(90deg,#22e6ff,#2f7bff);width:'+Math.max(4,Math.round(x[1]/mx*100))+'%"></i></span><b style="flex:0 0 70px;text-align:right">'+fmt(x[1])+'</b></div>'}).join('')};
h+='<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px"><div><div class="k" style="margin-bottom:4px">Co ho zajímalo (čas v sekcích)</div>'+bar(S.sections,adur)+'</div><div><div class="k" style="margin-bottom:4px">Na co klikal</div>'+bar(S.clicks,function(n){return n+'×'})+'</div><div><div class="k" style="margin-bottom:4px">Stránky</div>'+bar(S.pages,function(n){return n+'×'})+'</div></div>';
var last='',rows=j.events.slice().reverse().map(function(ev){var sep='';if(ev.sid!==last){last=ev.sid;sep='<div class="k" style="margin:10px 0 2px;color:#22e6ff">Návštěva · '+adt(ev.at)+'</div>'}var d=ev.data||{},extra=ev.type==='section'?' — '+adur(d.s):ev.type==='click'&&d.sec?' <span class="mut">(sekce '+aesc(ACT_SEC[d.sec]||d.sec)+')</span>':ev.type==='view'&&d.ref?' <span class="mut">z '+aesc(d.ref)+'</span>':'';
return sep+'<div style="display:flex;gap:10px;font-size:12.5px;padding:2px 0;border-bottom:1px dashed rgba(255,255,255,.05)"><span class="mut" style="flex:0 0 120px">'+adt(ev.at)+'</span><span style="flex:0 0 140px">'+(ACT_TY[ev.type]||ev.type)+'</span><span style="flex:1;min-width:0">'+aesc(ev.type==='section'?(ACT_SEC[ev.label]||ev.label):ev.label)+extra+' <span class="mut">'+aesc(ev.type==='view'?ev.path:'')+'</span></span></div>'}).join('');
h+='<details style="margin-top:10px"><summary style="cursor:pointer;font-weight:700">Časová osa ('+j.events.length+' událostí, nejnovější nahoře)</summary><div style="max-height:420px;overflow:auto;margin-top:6px">'+rows+'</div></details></div>';
h+='<div class="rrlist" style="margin-top:12px"><div class="k" style="margin-bottom:4px">🎥 Záznamy obrazovky</div><div class="mut small">Načítám…</div></div>';box.innerHTML=h;rrList(b.dataset.id,box.querySelector('.rrlist'))}catch(x){box.innerHTML='<div class="mut small">Chyba: '+aesc(x.message)+'</div>'}},true);
async function rrList(id,el){try{var j=await (await fetch('/admin/api/inquiry/'+id+'/replays',{credentials:'same-origin'})).json();if(!j.ok)throw new Error(j.error);
if(!j.replays.length){el.innerHTML='<div class="k" style="margin-bottom:4px">🎥 Záznamy obrazovky</div><div class="mut small">Zatím žádný záznam (nahrává se od nasazení).</div>';return}
el.innerHTML='<div class="k" style="margin-bottom:4px">🎥 Záznamy obrazovky ('+j.replays.length+')</div>'+j.replays.map(function(r){var d=(new Date(r.last)-new Date(r.start))/1000;return '<div style="display:flex;gap:10px;align-items:center;font-size:12.5px;padding:3px 0;border-bottom:1px dashed rgba(255,255,255,.05)"><button type="button" class="btn sm rrplay" data-pv="'+aesc(r.pv)+'">▶ Přehrát</button><span style="flex:0 0 130px">'+adt(r.start)+'</span><span style="flex:1">'+aesc(r.path||'/')+'</span><span class="mut">~'+adur(Math.max(5,d+5))+' · '+Math.round((r.bytes||0)/1024)+' kB</span></div>'}).join('')}catch(x){el.innerHTML='<div class="mut small">Záznamy: '+aesc(x.message)+'</div>'}}
function rrLoad(){return new Promise(function(ok,ko){if(window.rrwebPlayer)return ok();var l=document.createElement('link');l.rel='stylesheet';l.href='/rr/rrweb-player.css';document.head.appendChild(l);var s=document.createElement('script');s.src='/rr/rrweb-player.js';s.onload=ok;s.onerror=ko;document.head.appendChild(s)})}
document.addEventListener('click',async function(e){var b=e.target.closest('.rrplay');if(!b)return;e.stopPropagation();b.disabled=true;var ov=document.createElement('div');ov.style.cssText='position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.82);display:flex;align-items:center;justify-content:center;padding:20px';ov.innerHTML='<div style="position:relative;background:#0b1630;border:1px solid rgba(34,230,255,.3);border-radius:16px;padding:16px;max-width:96vw;max-height:96vh;overflow:auto"><button type="button" class="btn sec sm rrx" style="position:absolute;top:8px;right:8px;z-index:2">✕ Zavřít</button><div class="rrbox" style="margin-top:30px;color:#cfe">Načítám záznam…</div></div>';document.body.appendChild(ov);
ov.addEventListener('click',function(x){if(x.target===ov||x.target.closest('.rrx'))ov.remove()});
try{await rrLoad();var j=await (await fetch('/admin/api/replay/'+b.dataset.pv,{credentials:'same-origin'})).json();if(!j.ok)throw new Error(j.error);if(j.events.length<2)throw new Error('Záznam je příliš krátký.');var tgt=ov.querySelector('.rrbox');tgt.innerHTML='';var w=Math.min(1280,innerWidth-80),hh=Math.min(760,innerHeight-160);new rrwebPlayer({target:tgt,props:{events:j.events,width:w,height:hh,autoPlay:true,showController:true,skipInactive:true,speedOption:[1,2,4,8]}})}catch(x){ov.querySelector('.rrbox').textContent='Nepodařilo se přehrát: '+x.message}finally{b.disabled=false}},true);
document.addEventListener('click',async e=>{const pl=e.target.closest('.plink');if(pl){const box=pl.closest('.act'),m=box.querySelector('.msg');if(!confirm('Poslat partnerovi e-mail s přihlašovacím odkazem do portálu? (Nejdřív ulož změny.)'))return;pl.disabled=true;const j=await call('/admin/api/inquiry/'+pl.dataset.id+'/portal-link',{});pl.disabled=false;m.textContent=j.ok?'Odkaz odeslán ✓':(j.error||'Chyba');return}
const b=e.target.closest('.save,.del');if(!b)return;const id=b.dataset.id,box=b.closest('.act'),m=box.querySelector('.msg');
if(b.classList.contains('del')){if(!confirm('Opravdu smazat tuto poptávku? Nelze vrátit.'))return;const j=await call('/admin/api/inquiry/'+id+'/delete',{});if(j.ok)location.reload();else m.textContent=j.error||'Chyba';return}
const pb=box.querySelector('.portal');const rg=function(c){var x=box.querySelector('.'+c);return x?x.value:undefined};const j=await call('/admin/api/inquiry/'+id,{status:box.querySelector('.st').value,note:box.querySelector('.note').value,country:rg('rg-country'),city:rg('rg-city'),company:rg('rg-company'),followup_at:rg('rg-fu'),followup_note:rg('rg-fun'),portal_access:!!(pb&&pb.querySelector('.pacc').checked),portal_sections:pb?[].map.call(pb.querySelectorAll('.psec:checked'),function(x){return x.value}):undefined});m.textContent=j.ok?(j.invite==='sent'?'Uloženo ✓ · pozvánka s nastavením hesla odeslána na '+(j.email||''):j.invite==='failed'?'Uloženo ✓ · ale pozvánku se NEPODAŘILO odeslat'+(j.error?' — '+j.error:''):'Uloženo ✓'):(j.error||'Chyba');if(j.ok&&j.invite!=='failed')setTimeout(()=>location.reload(),j.invite?2500:500)});
</script></body></html>`);
});
// Ruční založení leadu (vlastní akvizice / doplnění z kampaně)
app.post('/admin/api/inquiry/new', requireAdmin, express.json({ limit: '20kb' }), async (req, res) => {
  try {
    const b = req.body || {}, c = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const v = { name: c(b.name, 120), email: c(b.email, 160).toLowerCase(), phone: c(b.phone, 40), company: c(b.company, 160), country: c(b.country, 80), city: c(b.city, 80), note: c(b.note, 2000), fun: c(b.followup_note, 2000) };
    const fu = /^\d{4}-\d{2}-\d{2}$/.test(String(b.followup_at || '')) ? String(b.followup_at) : null;
    const source = LEAD_SRC[b.source] ? b.source : 'akvizice';
    const status = STATUSES.some((x) => x[0] === b.status) ? b.status : 'new';
    const lang = ['cs', 'en', 'de', 'pl', 'sk'].includes(b.lang) ? b.lang : 'cs';
    if (!v.name) return res.json({ ok: false, error: 'Vyplňte jméno' });
    if (v.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) return res.json({ ok: false, error: 'Neplatný e-mail' });
    if (!v.email && v.phone.replace(/\D/g, '').length < 6) return res.json({ ok: false, error: 'Vyplňte e-mail nebo telefon' });
    if (v.email) { const dup = (await q('SELECT name FROM inquiries WHERE lower(email)=$1 LIMIT 1', [v.email])).rows[0]; if (dup && !b.force) return res.json({ ok: false, error: 'Lead s tímto e-mailem už existuje (' + dup.name + ').' }); }
    const who = (req.admin && (req.admin.name || req.admin.email)) || '';
    const r = await q('INSERT INTO inquiries (token, lang, name, email, phone, company, country, city, status, note, source, created_by, followup_at, followup_note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id',
      [crypto.randomBytes(18).toString('base64url'), lang, v.name, v.email, v.phone || null, v.company || null, v.country || null, v.city || null, status, v.note || null, source, who, fu, v.fun || null]);
    res.locals.audit = { label: v.name, summary: 'Nový lead (' + (source === 'akvizice' ? 'vlastní akvizice' : 'online kampaň / web') + '): ' + v.name + (v.company ? ', ' + v.company : '') };
    res.json({ ok: true, id: r.rows[0].id });
  } catch (e) { console.warn('[lu] nový lead:', e.message); res.json({ ok: false, error: 'Uložení se nepovedlo' }); }
});
app.post('/admin/api/inquiry/:id(\\d+)', requireAdmin, express.json({ limit: '20kb' }), async (req, res) => {
  const b = req.body || {}; const id = Number(req.params.id);
  if (!STATUSES.some((x) => x[0] === b.status)) return res.status(400).json({ ok: false, error: 'Neplatný stav' });
  const before = (await q("SELECT name, status, note, portal_access, country, city, company, to_char(followup_at,'YYYY-MM-DD') AS fu, followup_note FROM inquiries WHERE id=$1", [id]).catch(() => ({ rows: [] }))).rows[0];
  await q('UPDATE inquiries SET status=$2, note=$3, updated_at=now() WHERE id=$1', [id, b.status, String(b.note || '').slice(0, 2000) || null]);
  const reg = {}; ['country', 'city', 'company'].forEach((k) => { if (b[k] !== undefined) reg[k] = String(b[k] || '').trim().slice(0, k === 'company' ? 160 : 80) || null; });
  if (Object.keys(reg).length) { const ks = Object.keys(reg); await q('UPDATE inquiries SET ' + ks.map((k, i) => k + '=$' + (i + 2)).join(', ') + ' WHERE id=$1', [id].concat(ks.map((k) => reg[k]))); }
  const fup = {};
  if (b.followup_at !== undefined) fup.followup_at = /^\d{4}-\d{2}-\d{2}$/.test(String(b.followup_at || '')) ? String(b.followup_at) : null;
  if (b.followup_note !== undefined) fup.followup_note = String(b.followup_note || '').trim().slice(0, 2000) || null;
  if (Object.keys(fup).length) { const ks = Object.keys(fup); await q('UPDATE inquiries SET ' + ks.map((k, i) => k + '=$' + (i + 2)).join(', ') + ' WHERE id=$1', [id].concat(ks.map((k) => fup[k]))); }
  if (before) {
    const ch = []; const nn = String(b.note || '').slice(0, 2000);
    if (fup.followup_at !== undefined && (before.fu || null) !== fup.followup_at) ch.push('follow-up: ' + (before.fu || '—') + ' → ' + (fup.followup_at || '—'));
    if (fup.followup_note !== undefined && (before.followup_note || null) !== fup.followup_note) ch.push('detail follow-upu: ' + (before.followup_note ? '„' + String(before.followup_note).slice(0, 80) + '“' : '—') + ' → ' + (fup.followup_note ? '„' + fup.followup_note.slice(0, 80) + '“' : '—'));
    [['country', 'země'], ['city', 'město'], ['company', 'firma']].forEach(([k, l]) => { if (reg[k] !== undefined && (before[k] || null) !== reg[k]) ch.push(l + ': ' + (before[k] || '—') + ' → ' + (reg[k] || '—')); });
    if (before.status !== b.status) ch.push('stav: ' + stLabel(before.status) + ' → ' + stLabel(b.status));
    if ((before.note || '') !== nn) ch.push('poznámka: ' + (before.note ? '„' + String(before.note).slice(0, 80) + '“' : '—') + ' → ' + (nn ? '„' + nn.slice(0, 80) + '“' : '—'));
    if (b.portal_access !== undefined && !!before.portal_access !== !!b.portal_access) ch.push('přístup do portálu: ' + (b.portal_access ? 'zapnut' : 'vypnut'));
    res.locals.audit = ch.length ? { label: before.name, changes: ch } : { label: before.name, summary: 'Uloženo beze změny (jen sekce portálu)' };
  }
  if (b.portal_access !== undefined) {
    const sek = Array.isArray(b.portal_sections) ? b.portal_sections.filter((k) => SEKCE.some((x) => x.k === k)) : [];
    await q('UPDATE inquiries SET portal_access=$2, portal_sections=$3::jsonb WHERE id=$1', [id, !!b.portal_access, JSON.stringify(sek)]);
    // Přístup právě zapnut → automaticky pozvánka e-mailem (nastavení hesla + odkaz na přihlašovací stránku)
    if (b.portal_access && before && !before.portal_access) {
      const r = (await q('SELECT * FROM inquiries WHERE id=$1', [id])).rows[0];
      const sent = r && r.email ? await sendPortalInvite(r) : false;
      return res.json({ ok: true, invite: sent ? 'sent' : 'failed', email: r && r.email, error: sent ? undefined : (r && r.email ? luMailErr : 'Lead nemá e-mail') });
    }
  }
  res.json({ ok: true });
});
app.get('/admin/users', requireAdmin, async (req, res) => {
  const rows = (await q('SELECT * FROM admin_users ORDER BY created_at').catch(() => ({ rows: [] }))).rows;
  const inDb = new Set(rows.map((r) => String(r.email).toLowerCase()));
  const envOnly = ADMIN_EMAILS.filter((e) => !inDb.has(e));
  const me = String((req.admin && req.admin.email) || '').toLowerCase();
  const tr = envOnly.map((e) => `<tr><td>—</td><td>${esc(e)}</td><td>—</td><td><span class="chip ok">z konfigurace</span></td><td class="mut">—</td><td class="mut small">nelze smazat</td></tr>`).concat(rows.map((r) => `<tr><td>${esc(r.name || '—')}</td><td>${esc(r.email)}</td><td>${r.phone ? `<a href="tel:${esc(r.phone)}">${esc(r.phone)}</a>` : '—'}</td><td>${!r.active ? '<span class="chip">zakázán</span>' : r.password_hash ? '<span class="chip ok">aktivní</span>' : '<span class="chip" style="border-color:#f59e0b;color:#fcd34d">čeká na nastavení hesla</span>' + (r.invite_error ? `<div class="small" style="color:#fca5a5;margin-top:4px">Pozvánka se neodeslala: ${esc(r.invite_error)}</div>` : r.invite_sent_at ? `<div class="mut small" style="margin-top:4px">✉ Pozvánka odeslána ${esc(fmtDt(r.invite_sent_at))}${r.invite_count > 1 ? ' (' + r.invite_count + '×)' : ''}</div>` : '<div class="small" style="color:#fca5a5;margin-top:4px">Pozvánka zatím neodeslána</div>')}</td><td class="mut small">${esc(fmtDt(r.last_login_at))}</td>
<td style="text-align:right;white-space:nowrap"><button class="btn sm ghost upw" data-id="${r.id}">Heslo</button> <button class="btn sm ghost ulink" data-id="${r.id}">Pozvánka / nové heslo</button> <button class="btn sm ghost utog" data-id="${r.id}" data-a="${r.active ? 0 : 1}">${r.active ? 'Zakázat' : 'Povolit'}</button>${String(r.email).toLowerCase() === me ? '' : ` <button class="btn sm ghost udel" data-id="${r.id}">Smazat</button>`}</td></tr>`)).join('');
  res.set('Cache-Control', 'no-store').send(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Uživatelé administrace — Laundry Unlimited</title>
<style>${ADMIN_CSS}.adm{max-width:1000px;margin:0 auto;padding:22px}.mut{color:var(--mut);font-size:13px}.small{font-size:12px}.chip{border:1px solid var(--line);border-radius:999px;padding:3px 11px;font-size:12px;background:#07111f}.chip.ok{border-color:#22c55e;color:#86efac}
table{width:100%;border-collapse:collapse;margin-top:14px}th,td{text-align:left;padding:11px 10px;border-bottom:1px solid var(--line);font-size:14px}th{color:var(--mut);font-size:12px;text-transform:uppercase;letter-spacing:.05em}.new{display:grid;grid-template-columns:1fr 1fr 1.3fr 1fr auto;gap:10px;align-items:end;margin-top:14px;padding:16px;border:1px solid var(--line);border-radius:14px;background:var(--card)}.new label{font-size:12px;color:var(--mut);font-weight:700}.msg{font-size:13px;color:#86efac;margin-top:8px}.mov{position:fixed;inset:0;z-index:200;background:rgba(2,6,14,.78);display:flex;align-items:center;justify-content:center;padding:16px}.mbox{width:min(520px,100%);max-height:92vh;overflow:auto;background:var(--card);border:1px solid var(--line);border-radius:18px;padding:22px 24px;position:relative}.mbox h3{margin:0 40px 14px 0}.mx{position:absolute;top:14px;right:14px;width:34px;height:34px;border-radius:50%;border:1px solid var(--line);background:#07111f;color:var(--text);font-size:18px;line-height:1;cursor:pointer}.mx:hover{border-color:var(--cy)}.mbox label{display:block;font-size:12px;color:var(--mut);font-weight:700;margin:12px 0 4px}.mrow{display:grid;grid-template-columns:1fr 1fr;gap:10px}.mer{color:#fca5a5;font-size:13px;margin-top:10px;min-height:18px}${BAR_CSS}@media(max-width:700px){.mrow{grid-template-columns:1fr}}
</style></head><body>${topBar({ mode: 'admin', active: 'uzivatele' })}<div class="adm"><div style="display:flex;align-items:center;gap:12px;margin-top:10px"><h3 style="margin:0">Uživatelé administrace <span class="mut" style="font-weight:400">— týmové účty, oddělené od leadů</span></h3><span style="flex:1"></span><button class="btn" id="unew">+ Vytvořit uživatele</button></div>
<p class="mut" style="margin:6px 0 0">Přihlašují se na <b>/login</b> e-mailem a heslem (nebo odkazem z e-mailu). Do uživatelského prostředí se z administrace přepnou tlačítkem vpravo nahoře.</p>
<div class="msg" id="um"></div>
<table><thead><tr><th>Jméno</th><th>E-mail</th><th>Telefon</th><th>Stav</th><th>Poslední přihlášení</th><th></th></tr></thead><tbody>${tr || '<tr><td colspan="6" class="mut">Zatím žádní uživatelé.</td></tr>'}</tbody></table></div>
<script>
async function call(u,b){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})});return r.json()}
const um=document.getElementById('um');
// Okno se zavírá jen křížkem (ne kliknutím mimo ani klávesou Esc)
function modal(title,html,onSubmit,btn){const o=document.createElement('div');o.className='mov';o.innerHTML='<div class="mbox"><button type="button" class="mx" aria-label="Zavřít">✕</button><h3>'+title+'</h3><form>'+html+'<div class="mer"></div><div style="margin-top:14px"><button class="btn" type="submit">'+(btn||'Uložit')+'</button></div></form></div>';document.body.appendChild(o);
o.querySelector('.mx').onclick=()=>o.remove();const f=o.querySelector('form'),er=o.querySelector('.mer');const fi=f.querySelector('input');if(fi)fi.focus();
f.onsubmit=async ev=>{ev.preventDefault();er.textContent='';const d={};f.querySelectorAll('input').forEach(i=>{d[i.name]=i.value});const j=await onSubmit(d);if(j.ok){if(j.sent===false)alert('Uživatel byl vytvořen, ale e-mail se nepodařilo odeslat ('+(j.error||'neznámá chyba')+'). Použijte tlačítko „Pozvánka / nové heslo“ v seznamu.');location.reload()}else er.textContent=j.error||'Chyba'};}
const pwf='<label>Heslo * (min. 8 znaků)</label><input name="password" type="password" minlength="8" maxlength="200" autocomplete="new-password" required>';
document.getElementById('unew').onclick=()=>{modal('Vytvořit uživatele administrace','<div class="mrow"><div><label>Jméno *</label><input name="first_name" maxlength="60" required autocomplete="off"></div><div><label>Příjmení *</label><input name="last_name" maxlength="60" required autocomplete="off"></div></div><label>E-mail *</label><input name="email" type="email" maxlength="160" required autocomplete="off"><label>Telefon *</label><input name="phone" type="tel" maxlength="40" required autocomplete="off">'+'<p class="mut" style="margin:14px 0 0">Uživateli přijde e-mail s odkazem — při prvním přihlášení si sám vymyslí heslo.</p>',d=>call('/admin/api/users',d),'Vytvořit a poslat pozvánku')};
document.addEventListener('click',async e=>{const b=e.target.closest('.ulink,.utog,.udel,.upw');if(!b)return;const id=b.dataset.id;
if(b.classList.contains('upw')){modal('Nastavit heslo',pwf,d=>call('/admin/api/users/'+id+'/password',d));return}
if(b.classList.contains('ulink')){if(!confirm('Poslat uživateli e-mail s odkazem pro nastavení hesla?'))return;const j=await call('/admin/api/users/'+id+'/link');um.textContent=j.ok?'E-mail odeslán ✓':(j.error||'E-mail se nepodařilo odeslat');return}
if(b.classList.contains('utog')){const j=await call('/admin/api/users/'+id,{active:b.dataset.a==='1'});if(j.ok)location.reload();else um.textContent=j.error||'Chyba';return}
if(!confirm('Opravdu smazat tohoto uživatele administrace?'))return;const j=await call('/admin/api/users/'+id+'/delete');if(j.ok)location.reload();else um.textContent=j.error||'Chyba'});
</script></body></html>`);
});
app.post('/admin/api/users', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const b = req.body || {}, c = (v, n) => String(v || '').trim().slice(0, n);
  const first = c(b.first_name, 60), last = c(b.last_name, 60), email = c(b.email, 160).toLowerCase(), phone = c(b.phone, 40);
  if (!first || !last) return res.json({ ok: false, error: 'Vyplňte jméno i příjmení' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.json({ ok: false, error: 'Neplatný e-mail' });
  if (phone.replace(/\D/g, '').length < 7) return res.json({ ok: false, error: 'Vyplňte telefonní číslo' });
  res.locals.audit = { label: first + ' ' + last, summary: 'Vytvořen uživatel ' + first + ' ' + last + ' (' + email + ')' };
  try { await q('INSERT INTO admin_users (email, name, first_name, last_name, phone) VALUES ($1,$2,$3,$4,$5)', [email, first + ' ' + last, first, last, phone]); { const sent = await sendAdminLink(email, 'cs', 'setup'); res.json({ ok: true, sent, error: sent ? undefined : luMailErr }); } }
  catch (e) { res.json({ ok: false, error: /unique|duplicate/i.test(e.message) ? 'Tento e-mail už je v seznamu' : 'Uložení se nepovedlo' }); }
});
app.post('/admin/api/users/:id(\\d+)', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const r = (await q('SELECT email FROM admin_users WHERE id=$1', [req.params.id])).rows[0];
  if (!r) return res.json({ ok: false, error: 'Nenalezeno' });
  if (req.body.active === false && String(r.email).toLowerCase() === String((req.admin && req.admin.email) || '').toLowerCase()) return res.json({ ok: false, error: 'Sám sebe zakázat nelze' });
  res.locals.audit = { label: r.email, summary: (req.body.active ? 'Povolen' : 'Zakázán') + ' uživatel ' + r.email };
  await q('UPDATE admin_users SET active=$2 WHERE id=$1', [req.params.id, !!req.body.active]); res.json({ ok: true });
});
app.post('/admin/api/users/:id(\\d+)/password', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const pw = String((req.body || {}).password || '');
  if (pw.length < 8) return res.json({ ok: false, error: 'Heslo musí mít aspoň 8 znaků' });
  { const u = (await q('SELECT email FROM admin_users WHERE id=$1', [req.params.id]).catch(() => ({ rows: [] }))).rows[0]; res.locals.audit = { label: u && u.email, summary: 'Nastaveno nové heslo uživateli ' + (u ? u.email : '#' + req.params.id) + ' (heslo se neukládá do logu)' }; }
  const r = await q('UPDATE admin_users SET password_hash=$2 WHERE id=$1', [req.params.id, hashPw(pw)]);
  res.json({ ok: r.rowCount > 0, error: r.rowCount ? undefined : 'Nenalezeno' });
});
app.post('/admin/api/users/:id(\\d+)/link', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const r = (await q('SELECT * FROM admin_users WHERE id=$1 AND active', [req.params.id])).rows[0];
  if (!r) return res.json({ ok: false, error: 'Uživatel nenalezen nebo je zakázán' });
  res.locals.audit = { label: r.email, summary: 'Odeslán e-mail s odkazem pro nastavení hesla: ' + r.email };
  { const ok = await sendAdminLink(String(r.email).toLowerCase(), 'cs', 'setup'); res.json({ ok, error: ok ? undefined : 'E-mail se nepodařilo odeslat — ' + luMailErr }); }
});
app.post('/admin/api/users/:id(\\d+)/delete', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const r = (await q('SELECT email FROM admin_users WHERE id=$1', [req.params.id])).rows[0];
  if (!r) return res.json({ ok: false, error: 'Nenalezeno' });
  if (String(r.email).toLowerCase() === String((req.admin && req.admin.email) || '').toLowerCase()) return res.json({ ok: false, error: 'Sám sebe smazat nelze' });
  res.locals.audit = { label: r.email, summary: 'Smazán uživatel administrace ' + r.email };
  await q('DELETE FROM admin_users WHERE id=$1', [req.params.id]); res.json({ ok: true });
});
// ── Úkoly týmu ──────────────────────────────────────────────────────────────
// Osoba = klíč: e-mail (malými písmeny) nebo „pid:<id osoby v HolyOS>“ u přihlášení z HolyOS bez e-mailu.
const TASK_ST = { todo: 'Nový', doing: 'Řeší se', waiting: 'Čeká', done: 'Hotovo', cancel: 'Zrušeno' };
const TASK_PRI = { low: 'Nízká', normal: 'Běžná', high: 'Vysoká', urgent: 'Urgentní' };
const taskMe = (req) => { const a = req.admin || {}; const key = a.email ? String(a.email).toLowerCase() : (a.pid ? 'pid:' + a.pid : 'name:' + (a.name || '?')); return { key, name: a.name || a.email || '?', email: a.email || null, pid: a.pid || null }; };
async function taskPeople() {
  const out = new Map();
  const add = (key, name, email, pid) => { if (!key) return; const k = String(key).toLowerCase(); const x = out.get(k) || {}; out.set(k, { key: k, name: name || x.name || email || k, email: email || x.email || null, pid: pid || x.pid || null }); };
  const sso = (await q('SELECT pid, name, email FROM sso_people ORDER BY name').catch(() => ({ rows: [] }))).rows;
  const ssoEmails = new Set(sso.filter((p) => p.email).map((p) => String(p.email).toLowerCase()));
  (await q('SELECT email, name FROM admin_users WHERE active ORDER BY name').catch(() => ({ rows: [] }))).rows.forEach((r) => add(String(r.email).toLowerCase(), r.name, String(r.email).toLowerCase()));
  ADMIN_EMAILS.forEach((e) => { if (!out.has(e)) add(e, null, e); });
  sso.forEach((p) => { if (p.email) add(String(p.email).toLowerCase(), p.name, String(p.email).toLowerCase(), p.pid); else add('pid:' + p.pid, p.name, null, p.pid); });
  // osoba z konfigurace bez jména, ale se SSO záznamem — doplň jméno
  ssoEmails.forEach(() => {});
  return Array.from(out.values()).sort((a, b) => String(a.name).localeCompare(String(b.name), 'cs'));
}
// Upozornění řešiteli / zadavateli: Velín + zvoneček v HolyOS; kdo v HolyOS není, dostane e-mail
function taskNotify(person, title, body, taskId) {
  (async () => {
    if (!person || !LU_SECRET) return;
    const link = PUBLIC_URL + '/admin/tasks?id=' + taskId;
    const svc = jwt.sign({ aud: 'holyos-api', iss: 'laundry-unlimited' }, LU_SECRET, { expiresIn: '2m' });
    let found = false;
    try {
      const r = await fetch(HOLYOS_URL + '/api/auth/lu/task-notify', { method: 'POST', headers: { Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: person.email || null, pid: person.pid || null, title, body, link }), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({})); found = !!(r.ok && j.recipients > 0);
    } catch (e) { console.warn('[lu] úkol notifikace:', e.message); }
    if (!found && person.email) {
      try { await fetch(HOLYOS_URL + '/api/auth/lu/mail', { method: 'POST', headers: { Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json' }, body: JSON.stringify({ to: person.email, subject: title, body: body + '\n\nÚkol otevřete tlačítkem níže.', link, linkLabel: 'Otevřít úkol', lang: 'cs' }), signal: AbortSignal.timeout(20000) }); } catch (e) { console.warn('[lu] úkol e-mail:', e.message); }
    }
  })().catch(() => {});
}
const taskLog = (id, kind, me, text) => q('INSERT INTO lu_task_log (task_id, kind, author_key, author_name, text) VALUES ($1,$2,$3,$4,$5)', [id, kind, me.key, me.name, text]).catch((e) => console.warn('[lu] task log:', e.message));
let TASKS_JS = null;
app.get('/admin/tasks.js', requireAdmin, (req, res) => {
  if (!TASKS_JS || process.env.NODE_ENV !== 'production') TASKS_JS = fs.readFileSync(path.join(__dirname, 'tasks-client.js'), 'utf8');
  res.set('Cache-Control', 'no-cache').type('application/javascript').send(TASKS_JS);
});
app.get('/admin/api/tasks/count', requireAdmin, async (req, res) => {
  try { const me = taskMe(req); const r = await q("SELECT count(*)::int AS n FROM lu_tasks WHERE assignee_key=$1 AND status NOT IN ('done','cancel')", [me.key]); res.set('Cache-Control', 'no-store').json({ ok: true, mine: r.rows[0].n }); }
  catch (e) { res.json({ ok: false, mine: 0 }); }
});
app.get('/admin/api/tasks', requireAdmin, async (req, res) => {
  try {
    const rows = (await q("SELECT t.*, (SELECT count(*)::int FROM lu_task_log l WHERE l.task_id=t.id AND l.kind='comment') AS comments, (SELECT count(*)::int FROM lu_task_files f WHERE f.task_id=t.id) AS files, lc.text AS last_comment, lc.author_name AS last_comment_by, lc.created_at AS last_comment_at FROM lu_tasks t LEFT JOIN LATERAL (SELECT l.text, l.author_name, l.created_at FROM lu_task_log l WHERE l.task_id=t.id AND l.kind='comment' ORDER BY l.id DESC LIMIT 1) lc ON true ORDER BY (t.status IN ('done','cancel')), t.due_date NULLS LAST, t.id DESC LIMIT 2000")).rows;
    const leads = (await q("SELECT id, name, company, country, city FROM inquiries WHERE status <> 'spam' ORDER BY lower(name) LIMIT 3000").catch(() => ({ rows: [] }))).rows;
    res.set('Cache-Control', 'no-store').json({ ok: true, me: taskMe(req), people: await taskPeople(), tasks: rows, leads, statuses: TASK_ST, priorities: TASK_PRI });
  } catch (e) { console.warn('[lu] tasks:', e.message); res.json({ ok: false, error: 'Úkoly se nepodařilo načíst' }); }
});
app.get('/admin/api/tasks/:id(\\d+)', requireAdmin, async (req, res) => {
  try {
    const t = (await q('SELECT * FROM lu_tasks WHERE id=$1', [req.params.id])).rows[0]; if (!t) return res.json({ ok: false, error: 'Úkol nenalezen' });
    const log = (await q('SELECT * FROM lu_task_log WHERE task_id=$1 ORDER BY created_at, id', [req.params.id])).rows;
    const files = (await q('SELECT id, name, mime, size, author_key, author_name, created_at FROM lu_task_files WHERE task_id=$1 ORDER BY id', [req.params.id])).rows;
    res.set('Cache-Control', 'no-store').json({ ok: true, task: t, log, files });
  } catch (e) { res.json({ ok: false, error: 'Úkol se nepodařilo načíst' }); }
});
const taskIn = (b, people) => {
  const c = (v, n) => String(v == null ? '' : v).trim().slice(0, n), out = {};
  if (b.title !== undefined) out.title = c(b.title, 200);
  if (b.description !== undefined) out.description = c(b.description, 8000) || null;
  if (b.status !== undefined && TASK_ST[b.status]) out.status = b.status;
  if (b.priority !== undefined && TASK_PRI[b.priority]) out.priority = b.priority;
  if (b.due_date !== undefined) out.due_date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.due_date)) ? String(b.due_date) : null;
  if (b.lead_id !== undefined) { const n = parseInt(b.lead_id, 10); out.lead_id = n > 0 ? n : null; }
  if (b.country !== undefined) out.country = c(b.country, 80) || null;
  if (b.city !== undefined) out.city = c(b.city, 80) || null;
  if (b.assignee_key !== undefined) { const p = people.find((x) => x.key === String(b.assignee_key || '').toLowerCase()); out.assignee_key = p ? p.key : null; out.assignee_name = p ? p.name : null; out._assignee = p || null; }
  return out;
};
app.post('/admin/api/tasks', requireAdmin, express.json({ limit: '40kb' }), async (req, res) => {
  try {
    const me = taskMe(req), people = await taskPeople(), d = taskIn(req.body || {}, people);
    if (!d.title) return res.json({ ok: false, error: 'Napište, co je potřeba udělat' });
    const r = await q('INSERT INTO lu_tasks (title, description, status, priority, assignee_key, assignee_name, creator_key, creator_name, due_date, lead_id, country, city) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *',
      [d.title, d.description || null, d.status || 'todo', d.priority || 'normal', d.assignee_key || null, d.assignee_name || null, me.key, me.name, d.due_date || null, d.lead_id || null, d.country || null, d.city || null]);
    const t = r.rows[0];
    res.locals.audit = { id: t.id, label: '#' + t.id + ' ' + t.title, summary: 'Založen task „' + t.title + '“' + (t.assignee_name ? ' pro ' + t.assignee_name : '') + (t.due_date ? ', termín ' + new Date(t.due_date).toLocaleDateString('cs-CZ') : '') };
    taskLog(t.id, 'create', me, 'Založil úkol' + (t.assignee_name ? ' a zadal ho: ' + t.assignee_name : ''));
    if (d._assignee && d._assignee.key !== me.key) taskNotify(d._assignee, '📋 Nový úkol od ' + me.name, t.title + (t.due_date ? ' · termín ' + new Date(t.due_date).toLocaleDateString('cs-CZ') : '') + (t.priority === 'urgent' || t.priority === 'high' ? ' · priorita ' + TASK_PRI[t.priority].toLowerCase() : ''), t.id);
    res.json({ ok: true, task: t });
  } catch (e) { console.warn('[lu] task create:', e.message); res.json({ ok: false, error: 'Uložení se nepovedlo' }); }
});
app.post('/admin/api/tasks/:id(\\d+)', requireAdmin, express.json({ limit: '40kb' }), async (req, res) => {
  try {
    const me = taskMe(req), people = await taskPeople();
    const old = (await q('SELECT * FROM lu_tasks WHERE id=$1', [req.params.id])).rows[0]; if (!old) return res.json({ ok: false, error: 'Úkol nenalezen' });
    const d = taskIn(req.body || {}, people); if (d.title === '') return res.json({ ok: false, error: 'Název nesmí být prázdný' });
    const asg = d._assignee; delete d._assignee;
    const keys = Object.keys(d).filter((k) => String(d[k] == null ? '' : d[k]) !== String(old[k] == null ? '' : (k === 'due_date' && old[k] ? new Date(old[k]).toISOString().slice(0, 10) : old[k])));
    if (!keys.length) { res.locals.audit = { skip: true }; return res.json({ ok: true, task: old }); }
    const sets = keys.map((k, i) => k + '=$' + (i + 2)); const vals = keys.map((k) => d[k]);
    if (keys.includes('status')) sets.push(d.status === 'done' ? 'done_at=now()' : 'done_at=NULL');
    const t = (await q('UPDATE lu_tasks SET ' + sets.join(', ') + ', updated_at=now() WHERE id=$1 RETURNING *', [req.params.id].concat(vals))).rows[0];
    const ch = [];
    if (keys.includes('status')) ch.push('stav: ' + (TASK_ST[old.status] || old.status) + ' → ' + TASK_ST[t.status]);
    if (keys.includes('assignee_key')) ch.push('řešitel: ' + (old.assignee_name || 'nikdo') + ' → ' + (t.assignee_name || 'nikdo'));
    if (keys.includes('priority')) ch.push('priorita: ' + TASK_PRI[t.priority]);
    if (keys.includes('due_date')) ch.push('termín: ' + (t.due_date ? new Date(t.due_date).toLocaleDateString('cs-CZ') : 'bez termínu'));
    if (keys.includes('title') || keys.includes('description')) ch.push('upravil zadání');
    if (keys.includes('country') || keys.includes('city')) ch.push('region: ' + ([old.country, old.city].filter(Boolean).join(' / ') || '—') + ' → ' + ([t.country, t.city].filter(Boolean).join(' / ') || '—'));
    if (keys.includes('lead_id')) ch.push('lead: ' + (t.lead_id ? '#' + t.lead_id : 'bez leadu'));
    res.locals.audit = { id: t.id, label: '#' + t.id + ' ' + t.title, changes: ch };
    taskLog(t.id, keys.includes('status') ? 'status' : 'change', me, ch.join(' · '));
    const creator = people.find((p) => p.key === t.creator_key) || (t.creator_key ? { key: t.creator_key, email: /@/.test(t.creator_key) ? t.creator_key : null, pid: /^pid:/.test(t.creator_key) ? Number(t.creator_key.slice(4)) : null } : null);
    const assignee = people.find((p) => p.key === t.assignee_key) || null;
    if (keys.includes('assignee_key') && asg && asg.key !== me.key) taskNotify(asg, '📋 Úkol pro vás od ' + me.name, t.title + (t.due_date ? ' · termín ' + new Date(t.due_date).toLocaleDateString('cs-CZ') : ''), t.id);
    else if (assignee && assignee.key !== me.key && (keys.includes('due_date') || keys.includes('priority') || keys.includes('description') || keys.includes('title') || (keys.includes('status') && t.status === 'cancel'))) taskNotify(assignee, '✏️ Změna úkolu: ' + t.title, me.name + ' — ' + ch.join(', '), t.id);
    if (keys.includes('status') && creator && creator.key !== me.key) taskNotify(creator, (t.status === 'done' ? '✅ Hotovo: ' : '🔄 ' + TASK_ST[t.status] + ': ') + t.title, me.name + ' změnil stav úkolu na „' + TASK_ST[t.status] + '“', t.id);
    res.json({ ok: true, task: t });
  } catch (e) { console.warn('[lu] task update:', e.message); res.json({ ok: false, error: 'Uložení se nepovedlo' }); }
});
app.post('/admin/api/tasks/:id(\\d+)/comment', requireAdmin, express.json({ limit: '20kb' }), async (req, res) => {
  try {
    const me = taskMe(req), b = req.body || {};
    const t = (await q('SELECT * FROM lu_tasks WHERE id=$1', [req.params.id])).rows[0]; if (!t) return res.json({ ok: false, error: 'Úkol nenalezen' });
    const want = (Array.isArray(b.files) ? b.files : []).map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 20);
    const fl = want.length ? (await q('SELECT id, name FROM lu_task_files WHERE task_id=$1 AND id = ANY($2::int[])', [t.id, want])).rows : [];
    let text = String(b.text || '').trim().slice(0, 5000);
    if (!text && !fl.length) return res.json({ ok: false, error: 'Napište komentář nebo přiložte soubor' });
    if (!text) text = '📎 ' + fl.map((f) => f.name).join(', ');
    res.locals.audit = { id: t.id, label: '#' + t.id + ' ' + t.title, summary: 'Komentář: ' + text.slice(0, 300) };
    await q('INSERT INTO lu_task_log (task_id, kind, author_key, author_name, text, file_ids) VALUES ($1,$2,$3,$4,$5,$6)', [t.id, 'comment', me.key, me.name, text, fl.length ? JSON.stringify(fl.map((f) => f.id)) : null]);
    await q('UPDATE lu_tasks SET updated_at=now() WHERE id=$1', [t.id]);
    const people = await taskPeople(); const notified = new Set([me.key]);
    [t.assignee_key, t.creator_key].forEach((k) => { if (!k || notified.has(k)) return; notified.add(k); const p = people.find((x) => x.key === k) || { key: k, email: /@/.test(k) ? k : null, pid: /^pid:/.test(k) ? Number(k.slice(4)) : null }; taskNotify(p, '💬 ' + me.name + ' k úkolu: ' + t.title, text.slice(0, 200), t.id); });
    res.json({ ok: true });
  } catch (e) { res.json({ ok: false, error: 'Komentář se nepodařilo uložit' }); }
});
app.post('/admin/api/tasks/:id(\\d+)/delete', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  try {
    const me = taskMe(req), t = (await q('SELECT creator_key, title FROM lu_tasks WHERE id=$1', [req.params.id])).rows[0]; if (!t) return res.json({ ok: false, error: 'Úkol nenalezen' });
    res.locals.audit = { id: req.params.id, label: '#' + req.params.id + ' ' + t.title, summary: 'Smazán task „' + t.title + '“' };
    if (t.creator_key && t.creator_key !== me.key) return res.json({ ok: false, error: 'Smazat může jen ten, kdo úkol založil. Můžete ho přepnout na „Zrušeno“.' });
    await q('DELETE FROM lu_tasks WHERE id=$1', [req.params.id]); res.json({ ok: true });
  } catch (e) { res.json({ ok: false, error: 'Smazání se nepovedlo' }); }
});

// ── Přílohy tasků ───────────────────────────────────────────────────────────
const TASK_FILE_MAX = 15 * 1024 * 1024, TASK_FILE_COUNT = 20;
const fileName = (n) => String(n || 'priloha').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^\.+/, '').trim().slice(0, 150) || 'priloha';
const fmtSize = (b) => b >= 1048576 ? (Math.round(b / 104857.6) / 10) + ' MB' : b >= 1024 ? Math.round(b / 1024) + ' kB' : b + ' B';
app.post('/admin/api/tasks/:id(\\d+)/files', requireAdmin, express.raw({ type: () => true, limit: '16mb' }), async (req, res) => {
  try {
    const me = taskMe(req), t = (await q('SELECT id, title FROM lu_tasks WHERE id=$1', [req.params.id])).rows[0];
    if (!t) return res.json({ ok: false, error: 'Úkol nenalezen' });
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) return res.json({ ok: false, error: 'Soubor je prázdný' });
    if (buf.length > TASK_FILE_MAX) return res.json({ ok: false, error: 'Soubor je větší než 15 MB' });
    const cnt = (await q('SELECT count(*)::int AS n FROM lu_task_files WHERE task_id=$1', [t.id])).rows[0].n;
    if (cnt >= TASK_FILE_COUNT) return res.json({ ok: false, error: 'K tasku lze přiložit nejvýše ' + TASK_FILE_COUNT + ' souborů' });
    let name = String(req.query.name || ''); try { name = decodeURIComponent(name); } catch (e) { /* ponechat */ }
    name = fileName(name); const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].slice(0, 100);
    const f = (await q('INSERT INTO lu_task_files (task_id, name, mime, size, data, author_key, author_name) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, name, mime, size, author_name, created_at', [t.id, name, mime, buf.length, buf, me.key, me.name])).rows[0];
    await q('UPDATE lu_tasks SET updated_at=now() WHERE id=$1', [t.id]);
    if (!req.query.silent) taskLog(t.id, 'change', me, 'Přiložil soubor ' + name + ' (' + fmtSize(buf.length) + ')'); // ?silent=1 = příloha komentáře (zapíše se s komentářem)
    res.locals.audit = { id: t.id, label: '#' + t.id + ' ' + t.title, summary: 'Přiložen soubor „' + name + '“ (' + fmtSize(buf.length) + ')' };
    res.json({ ok: true, file: f });
  } catch (e) { console.warn('[lu] task file:', e.message); res.json({ ok: false, error: 'Soubor se nepodařilo uložit' }); }
});
app.get('/admin/api/tasks/:id(\\d+)/files/:fid(\\d+)', requireAdmin, async (req, res) => {
  const f = (await q('SELECT name, mime, size, data FROM lu_task_files WHERE id=$1 AND task_id=$2', [req.params.fid, req.params.id]).catch(() => ({ rows: [] }))).rows[0];
  if (!f) return res.status(404).type('text/plain').send('Soubor nenalezen');
  // Zobrazit přímo jen bezpečné typy; vše ostatní (např. HTML, SVG) se jen stáhne
  const inline = !req.query.dl && /^(image\/(png|jpe?g|gif|webp)|application\/pdf|text\/plain)$/i.test(f.mime || '');
  res.set({ 'Content-Type': inline ? f.mime : 'application/octet-stream', 'Content-Length': f.data.length, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=300', 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'", 'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(f.name) });
  res.send(f.data);
});
app.post('/admin/api/tasks/:id(\\d+)/files/:fid(\\d+)/delete', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  try {
    const me = taskMe(req);
    const f = (await q('SELECT f.id, f.name, f.author_key, t.creator_key, t.title, t.id AS tid FROM lu_task_files f JOIN lu_tasks t ON t.id=f.task_id WHERE f.id=$1 AND f.task_id=$2', [req.params.fid, req.params.id])).rows[0];
    if (!f) return res.json({ ok: false, error: 'Soubor nenalezen' });
    if (f.author_key !== me.key && f.creator_key && f.creator_key !== me.key) return res.json({ ok: false, error: 'Přílohu může smazat jen ten, kdo ji přiložil, nebo zakladatel tasku.' });
    await q('DELETE FROM lu_task_files WHERE id=$1', [f.id]);
    taskLog(f.tid, 'change', me, 'Odebral přílohu ' + f.name);
    res.locals.audit = { id: f.tid, label: '#' + f.tid + ' ' + f.title, summary: 'Smazána příloha „' + f.name + '“' };
    res.json({ ok: true });
  } catch (e) { res.json({ ok: false, error: 'Smazání se nepovedlo' }); }
});
// ── Marketplace lokalit (připravená místa z HolyOS Lokality → Marketplace) — pohled týmu v designu LU ──
async function luHos(path) {
  const t = jwt.sign({ aud: 'holyos-api', iss: 'laundry-unlimited' }, LU_SECRET, { expiresIn: '1m' });
  return fetch(HOLYOS_URL + '/api/auth' + path, { headers: { Authorization: 'Bearer ' + t }, signal: AbortSignal.timeout(30000) });
}
app.get('/admin/marketplace/foto/:sid(\\d+)', requireAdmin, async (req, res) => {
  try {
    const r = await luHos('/lu/marketplace/photo/' + req.params.sid + (/^\d+$/.test(String(req.query.p || '')) ? '?p=' + req.query.p : ''));
    if (!r.ok) return res.status(404).end();
    res.set('Content-Type', r.headers.get('content-type') || 'image/jpeg').set('Cache-Control', 'private, max-age=3600').send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { res.status(502).end(); }
});
app.get('/admin/marketplace', requireAdmin, async (req, res) => {
  let items = [], err = '';
  try { if (!LU_SECRET) throw new Error('chybí LU_SSO_SECRET'); const r = await luHos('/lu/marketplace'); const j = await r.json(); if (r.ok && Array.isArray(j.items)) items = j.items; else err = j.error || ('HolyOS ' + r.status); } catch (e) { err = e.message; }
  const cz = (n) => Number(n).toLocaleString('cs-CZ', { maximumFractionDigits: 0 });
  const imgs = (s) => { const sid = String(s.code || '').replace(/^L/i, ''); return Array.isArray(s.photos) && s.photos.length ? s.photos.map((id) => '/admin/marketplace/foto/' + sid + '?p=' + id) : (s.image_url ? [s.image_url] : (s.photo ? ['/admin/marketplace/foto/' + sid] : [])); };
  const mapUrl = (s) => s.address ? 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(s.address) : (s.lat != null && s.lon != null ? 'https://www.google.com/maps?q=' + s.lat + ',' + s.lon : 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent([s.city, s.country].filter(Boolean).join(', ')));
  const kv = (l, v) => `<div class="mk"><span>${l}</span><b>${v == null || v === '' ? '<i>neuvedeno</i>' : v}</b></div>`;
  const st = (s) => s.sold ? 'sold' : s.reserved ? 'res' : 'free';
  const stL = { free: 'Volné', res: 'Rezervováno', sold: 'Prodáno' };
  const card = (s) => { const im = imgs(s); const k = st(s); let due = '';
    if (s.occupy_until) { const d = new Date(s.occupy_until + 'T23:59:59'), dny = Math.ceil((d - Date.now()) / 86400e3); due = `<div class="due${dny < 30 ? ' hot' : ''}">⏳ Nutno obsadit do ${d.toLocaleDateString('cs-CZ')}<small>${dny >= 0 ? 'zbývá ' + dny + ' dní' : 'termín uplynul'}</small></div>`; }
    return `<div class="mc ${k}" data-st="${k}" data-q="${esc([s.name, s.city, s.country, s.address].filter(Boolean).join(' ').toLowerCase())}">
    <div class="mi"${im.length ? ` data-imgs="${esc(JSON.stringify(im))}" data-i="0"` : ''}>${im.length ? `<img src="${esc(im[0])}" alt="" loading="lazy" style="object-fit:${s.photo_fit === 'contain' ? 'contain' : 'cover'};object-position:${Number(s.photo_fx) || 50}% ${Number(s.photo_fy) || 50}%">` : '<div class="noimg">bez fotky</div>'}
      <span class="ms ${k}">${stL[k]}</span>${im.length > 1 ? `<button type="button" class="nav p">‹</button><button type="button" class="nav n">›</button><span class="cnt">1 / ${im.length}</span>` : ''}</div>
    <div class="mb"><h3>${esc(s.name || 'Lokalita')}</h3>
      <a class="addr" href="${esc(mapUrl(s))}" target="_blank" rel="noopener">📍 ${esc(s.address || [s.city, s.country].filter(Boolean).join(', ') || '—')} ↗</a>
      ${s.highlight ? `<p class="hl">${esc(s.highlight)}</p>` : ''}
      ${s.description ? `<p class="ds">${esc(s.description)}</p>` : ''}${due}
      ${kv('Nájem / měsíc', s.rent_monthly != null ? cz(s.rent_monthly) + ' ' + (s.rent_currency === 'EUR' ? '€' : 'Kč') + ' <small>' + (s.rent_vat === 's' ? 's DPH' : s.rent_vat === 'neplatce' ? '(neplátce DPH)' : 'bez DPH') + '</small>' : null)}
      ${kv('Energie', s.energy ? esc(s.energy) : null)}${kv('Cena přípojek', s.connections_price ? esc(s.connections_price) : null)}${s.area_m2 != null ? kv('Plocha', esc(s.area_m2) + ' m²') : ''}${s.price_note ? kv('Poznámka k ceně', esc(s.price_note)) : ''}
      <div class="code">Kód ${esc(s.code || '')}</div></div></div>`; };
  const n = { free: 0, res: 0, sold: 0 }; items.forEach((s) => { n[st(s)]++; });
  res.set('Cache-Control', 'no-store').send(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Marketplace lokalit — Laundry Unlimited</title>
<style>${ADMIN_CSS}${BAR_CSS}
.mph h1{font-size:30px;font-weight:300;margin:0 0 6px}.mph h1 b{font-weight:700;background:linear-gradient(90deg,var(--cy),var(--bl));-webkit-background-clip:text;background-clip:text;color:transparent}.mph p{color:var(--mut);margin:0 0 18px;max-width:820px}
.mpt{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:18px}.mpt input{max-width:320px}.mpt button{display:inline-flex;align-items:center;gap:8px;padding:8px 14px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--text);font:inherit;font-size:13px;font-weight:700;cursor:pointer}.mpt button.on{border-color:var(--cy);background:rgba(0,229,255,.1)}.mpt i{width:8px;height:8px;border-radius:50%;display:inline-block}.mpt .cn{color:var(--mut);font-size:13px}
.mg{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:18px}
.mc{background:var(--card);border:1px solid var(--line);border-radius:20px;overflow:hidden;display:flex;flex-direction:column}.mc.sold{opacity:.6}
.mi{position:relative;height:210px;background:linear-gradient(135deg,rgba(0,229,255,.08),rgba(30,124,255,.1))}.mi img{width:100%;height:100%;display:block}.mc.sold .mi img{filter:grayscale(1) brightness(.6)}.noimg{display:grid;place-items:center;height:100%;color:var(--mut)}
.ms{position:absolute;top:12px;left:12px;font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;padding:4px 10px;border-radius:999px}.ms.free{background:#22c55e;color:#04130a}.ms.res{background:#f59e0b;color:#1a1200}.ms.sold{background:#dc2626;color:#fff}
.nav{position:absolute;top:50%;transform:translateY(-50%);width:34px;height:34px;border-radius:50%;border:0;background:rgba(5,10,20,.65);color:#fff;font-size:20px;cursor:pointer}.nav.p{left:10px}.nav.n{right:10px}.cnt{position:absolute;right:12px;bottom:10px;font-size:12px;font-weight:700;background:rgba(5,10,20,.7);padding:2px 9px;border-radius:999px}
.mb{padding:16px 18px 18px;display:flex;flex-direction:column;gap:6px;flex:1}.mb h3{margin:0;font-size:18px}.addr{font-size:13px;text-decoration:none}.hl{color:var(--cy);font-weight:700;margin:4px 0 0}.ds{color:var(--mut);font-size:14px;white-space:pre-line;margin:2px 0}
.due{margin:6px 0;padding:10px 12px;border-radius:12px;border:1px solid rgba(245,158,11,.5);background:rgba(245,158,11,.08);color:#fbbf24;font-weight:700}.due small{display:block;font-weight:500;color:#d9b36a}.due.hot{border-color:#ef4444;color:#f87171;background:rgba(239,68,68,.08)}
.mk{display:flex;justify-content:space-between;gap:12px;font-size:14px;padding:6px 0;border-top:1px solid var(--line)}.mk span{color:var(--mut)}.mk b{text-align:right;font-weight:700}.mk b i{color:#5f7392;font-weight:500;font-style:normal}.mk small{color:var(--mut);font-weight:500}
.code{margin-top:auto;padding-top:8px;font-size:12px;color:#5f7392}</style></head><body>${topBar({ mode: 'admin', active: 'mp' })}
<div class="adm"><div class="mph"><h1>Připravená <b>místa pro prádlomat</b></h1><p>Předjednané lokality z HolyOS (Lokality → Marketplace). Interní pohled týmu — vidíte přesné adresy, fotky i podmínky.</p></div>
${err ? `<div class="mph"><p style="color:#f87171">Marketplace se nepodařilo načíst: ${esc(err)}</p></div>` : ''}
<div class="mpt"><input id="mq" placeholder="Hledat město nebo oblast…"><button type="button" data-f="free" class="on"><i style="background:#22c55e"></i>Volné ${n.free}</button><button type="button" data-f="res"><i style="background:#f59e0b"></i>Rezervováno ${n.res}</button><button type="button" data-f="sold"><i style="background:#dc2626"></i>Prodáno ${n.sold}</button><span class="cn" id="mcn"></span></div>
<div class="mg" id="mg">${items.map(card).join('') || '<p class="mut">Zatím žádné zveřejněné lokality.</p>'}</div></div>
<script>(function(){var F='free',q=document.getElementById('mq');function ap(){var t=(q.value||'').toLowerCase(),c=0;document.querySelectorAll('.mc').forEach(function(m){var ok=(F==='all'||m.dataset.st===F)&&(!t||m.dataset.q.indexOf(t)>-1);m.style.display=ok?'':'none';if(ok)c++});document.getElementById('mcn').textContent=c+' zobrazeno'}
q.addEventListener('input',ap);document.querySelectorAll('.mpt button').forEach(function(b){b.addEventListener('click',function(){F=b.dataset.f;document.querySelectorAll('.mpt button').forEach(function(x){x.classList.toggle('on',x===b)});ap()})});
document.addEventListener('click',function(e){var b=e.target.closest('.nav');if(!b)return;var w=b.closest('.mi'),L=JSON.parse(w.dataset.imgs),i=(+w.dataset.i+(b.classList.contains('n')?1:-1)+L.length)%L.length;w.dataset.i=i;w.querySelector('img').src=L[i];w.querySelector('.cnt').textContent=(i+1)+' / '+L.length});ap()})();</script></body></html>`);
});
app.get('/admin/tasks', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store').send(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Tasky — Laundry Unlimited</title>
<style>${ADMIN_CSS}${BAR_CSS}${TASK_CSS}</style></head><body>${topBar({ mode: 'admin', active: 'ukoly' })}
<div class="adm"><div class="tkh"><h3>Tasky týmu</h3><button class="btn sm" id="tk-new" type="button">＋ Nový task</button><span class="mut" id="tk-st"></span></div>
<div class="tkq" id="tk-q"></div>
<div class="tkw"><table id="tk" class="tkt"></table></div></div>
<script src="/admin/column-filters.js"></script><script src="/admin/tasks.js"></script></body></html>`);
});
const TASK_CSS = `.adm{max-width:none;padding:22px}.mut{color:var(--mut);font-size:13px}
input[type=date]{color-scheme:dark;cursor:pointer}.dq{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}.dq button{background:#07111f;border:1px solid var(--line);color:var(--text);border-radius:999px;padding:3px 9px;font-size:12px;font-weight:600;cursor:pointer;width:auto}.dq button:hover{border-color:var(--cy);color:#fff}
:root{--border:var(--line);--text2:var(--mut);--surface2:#0b1630}
.tkh{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin:10px 0 6px}.tkh h3{margin:0}
.tkt td.lcm{min-width:240px;max-width:360px}.tkt .lct{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:#dbe7fb;font-size:13px;line-height:1.35}.tkt .lcs{font-size:11.5px;margin-top:2px}
.atl{display:flex;flex-direction:column;gap:6px;margin:6px 0 0}.at{display:flex;align-items:center;gap:10px;padding:7px 10px;border:1px solid var(--line);border-radius:10px;background:#07111f;font-size:13px}.at img{width:38px;height:38px;object-fit:cover;border-radius:6px;flex:none}.at .ic{width:38px;height:38px;flex:none;display:flex;align-items:center;justify-content:center;font-size:20px;background:#0b1630;border-radius:6px}.at a{color:#cfe8ff;font-weight:700;text-decoration:none;word-break:break-all}.at a:hover{text-decoration:underline}.at .sz{color:var(--mut);font-size:11.5px}.at .x{margin-left:auto;background:none;border:0;color:var(--mut);cursor:pointer;font-size:16px;width:auto;padding:2px 6px}.at .x:hover{color:#fca5a5}
.dz{display:flex;align-items:center;justify-content:center;gap:8px;padding:14px;margin-top:8px;border:1.5px dashed var(--line);border-radius:12px;color:var(--mut);font-size:13px;cursor:pointer;text-align:center}.dz:hover,.dz.over{border-color:var(--cy);color:#fff;background:rgba(34,230,255,.06)}.dz input{display:none}.attst{font-size:12px;color:#86efac;margin-top:4px;min-height:16px}
.tkq{display:flex;gap:7px;flex-wrap:wrap;margin:10px 0 14px}.tkq button{background:#07111f;border:1px solid var(--line);color:var(--text);border-radius:999px;padding:6px 14px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;width:auto}.tkq button.on{border-color:var(--cy);background:rgba(34,230,255,.12);color:#fff}.tkq button b{color:#7f93b5;font-weight:600;margin-left:4px}
.tkw{overflow:auto;border:1px solid var(--line);border-radius:14px;background:rgba(8,15,30,.6)}.tkw .cf-info{padding:10px 14px 4px;margin:0!important}
.tkt{width:100%;border-collapse:separate;border-spacing:0}.tkt th{position:sticky;top:0;background:#0b1630;z-index:2;text-align:left;padding:10px 8px;font-size:11.5px;letter-spacing:.03em;text-transform:uppercase;color:var(--mut);border-bottom:1px solid var(--line)}.tkt .cf-filter-row th{position:static;padding:4px 6px 8px}
.tkt td{padding:9px 8px;border-bottom:1px solid rgba(255,255,255,.06);font-size:14px;vertical-align:middle}.tkt tbody tr{cursor:pointer}.tkt tbody tr:hover td{background:rgba(34,230,255,.04)}.tkt tr.dn td{opacity:.55}
.tkt .tt{font-weight:700;color:#fff}.tkt .ds{font-size:12px;color:var(--mut);max-width:520px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sp{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;white-space:nowrap}.s-todo{background:rgba(34,211,238,.15);color:#67e8f9}.s-doing{background:rgba(96,165,250,.18);color:#93c5fd}.s-waiting{background:rgba(251,191,36,.16);color:#fcd34d}.s-done{background:rgba(34,197,94,.18);color:#86efac}.s-cancel{background:rgba(148,163,184,.16);color:#cbd5e1}
.p-high{color:#fdba74;font-weight:700}.p-urgent{color:#fca5a5;font-weight:800}.p-low{color:#7f93b5}.late{color:#fca5a5;font-weight:700}
.tkt select.st{background:#07111f;border:1px solid var(--line);border-radius:8px;color:var(--text);font:inherit;font-size:13px;padding:5px 6px;width:auto;cursor:pointer}
.mov{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:100;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:40px 14px}.mbox{position:relative;width:min(760px,100%);background:#0b1630;border:1px solid var(--line);border-radius:18px;padding:24px 26px}
.mbox h3{margin:0 0 14px;padding-right:34px}.mbox .mx{position:absolute;top:12px;right:14px;background:none;border:0;color:var(--mut);font-size:22px;cursor:pointer;width:auto}
.mbox label{display:block;font-size:12px;color:var(--mut);margin:10px 0 4px;text-transform:uppercase;letter-spacing:.04em}.mrow{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.mbox textarea{min-height:110px;resize:vertical}.mact{display:flex;gap:10px;justify-content:space-between;align-items:center;margin-top:18px;flex-wrap:wrap}.mer{color:#fca5a5;font-size:13px;margin-top:8px}
.lg{margin-top:22px;border-top:1px solid var(--line);padding-top:14px}.lg h4{margin:0 0 10px;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:#8eeaff}
.li{padding:9px 12px;border:1px solid var(--line);border-radius:10px;margin-bottom:8px;background:#07111f}.li .h{font-size:12px;color:var(--mut)}.li .h b{color:#dbe7ff}.li.sys{background:transparent;border-style:dashed;font-size:13px;color:var(--mut)}.li .t{white-space:pre-wrap;margin-top:3px}
.cm{display:flex;gap:8px;margin-top:10px;align-items:flex-end}.cm textarea{min-height:60px}.cm .cmb{display:flex;flex-direction:column;gap:6px}.cm .cmb label{margin:0;text-align:center;cursor:pointer;font-size:18px;border:1px solid var(--line);border-radius:9px;padding:5px 10px;text-transform:none;letter-spacing:0;color:var(--text)}.cm .cmb label:hover{border-color:var(--cy)}.cm .cmb input{display:none}.cm.over textarea{border-color:var(--cy)}.cmp{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}.cmp span{display:inline-flex;gap:6px;align-items:center;font-size:12.5px;border:1px solid var(--line);border-radius:999px;padding:3px 10px;background:#07111f}.cmp span button{background:none;border:0;color:var(--mut);cursor:pointer;width:auto;padding:0}.lif{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}.lif a{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;border:1px solid var(--line);border-radius:10px;padding:4px 9px;text-decoration:none;color:var(--text);background:#0b1630}.lif a:hover{border-color:var(--cy)}.lif img{max-height:70px;max-width:120px;border-radius:6px;display:block}`;
// ── Modelace business modelu: plátno s myšlenkovou mapou ────────────────────
let MODEL_JS = null;
// ── Rozdělení financí ──
// Standardní filtry tabulek (ColFilters) bereme z HolyOS, ať se tabulka ovládá stejně jako ostatní; 10 min v paměti
let _cfj = { at: 0, body: '' };
app.get('/admin/column-filters.js', requireAdmin, async (req, res) => {
  res.type('application/javascript');
  if (_cfj.body && Date.now() - _cfj.at < 10 * 60e3) return res.set('Cache-Control', 'private, max-age=600').send(_cfj.body);
  try {
    const r = await fetch(HOLYOS_URL + '/js/column-filters.js', { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const t = await r.text(); if (!/ColFilters/.test(t)) throw new Error('neočekávaný obsah');
    _cfj = { at: Date.now(), body: t };
    res.set('Cache-Control', 'private, max-age=600').send(t);
  } catch (e) { res.set('Cache-Control', 'no-store').send('/* filtry z HolyOS se nepodařilo načíst: ' + String(e.message).replace(/[*]\//g, '') + ' */'); }
});
let FIN_JS = null;
app.get('/admin/finance.js', requireAdmin, (req, res) => {
  if (!FIN_JS) FIN_JS = fs.readFileSync(path.join(__dirname, 'finance-client.js'), 'utf8');
  res.set('Cache-Control', 'no-cache').type('application/javascript').send(FIN_JS);
});
const FIN_DEFAULT = { cols: ['Výroba', 'Master partner', 'Operátor', 'Provozovatel prádlomatu'].map((name, i) => ({ id: 'c_' + (i + 1), name })), rows: [] };
const finClean = (d) => {
  const str = (v, n) => String(v == null ? '' : v).slice(0, n), idc = (v) => str(v, 40).replace(/[^\w-]/g, '');
  const cols = (Array.isArray(d && d.cols) ? d.cols : []).slice(0, 20).map((c) => ({ id: idc(c.id), name: str(c.name, 60) })).filter((c) => c.id);
  const ids = new Set(cols.map((c) => c.id));
  const rows = (Array.isArray(d && d.rows) ? d.rows : []).slice(0, 300).map((r) => {
    const v = {}; Object.keys((r && r.v) || {}).forEach((k) => { const x = Number(r.v[k]); if (ids.has(k) && isFinite(x)) v[k] = Math.max(0, Math.min(100, Math.round(x * 100) / 100)); });
    const amt = Number(r.amt);
    return { id: idc(r.id), name: str(r.name, 200), freq: ['once', 'tx', 'day', 'week', 'month', 'month_unit', 'quarter', 'half', 'year', 'y5', 'y10'].includes(r.freq) ? r.freq : undefined, amt: r.amt != null && r.amt !== '' && isFinite(amt) && amt >= 0 ? Math.min(1e12, Math.round(amt * 100) / 100) : undefined, pct: r.pct != null && r.pct !== '' && isFinite(Number(r.pct)) && Number(r.pct) >= 0 ? Math.min(1000, Math.round(Number(r.pct) * 100) / 100) : undefined, price: r.price != null && r.price !== '' && isFinite(Number(r.price)) && Number(r.price) >= 0 ? Math.min(1e12, Math.round(Number(r.price) * 100) / 100) : undefined, v };
  }).filter((r) => r.id);
  // modelace výdělku: vybrané pozice + objemy (pozice × řádek)
  const rowIds = new Set(rows.map((r) => r.id)), m = (d && d.model) || null;
  let model = null;
  if (m && typeof m === 'object') {
    const vol = {};
    Object.keys(m.vol || {}).forEach((cid) => { if (!ids.has(cid) || !m.vol[cid] || typeof m.vol[cid] !== 'object') return; vol[cid] = {}; Object.keys(m.vol[cid]).forEach((rid) => { const x = Number(m.vol[cid][rid]); if (rowIds.has(rid) && isFinite(x) && x >= 0) vol[cid][rid] = Math.min(1e9, Math.round(x * 10000) / 10000); }); });
    // 10letý výhled: nové prádlomaty a noví operátoři v jednotlivých letech + transakce / měsíc na prádlomat
    const pl = m.plan && typeof m.plan === 'object' ? m.plan : {};
    const yr = (a) => Array.from({ length: 10 }, (_, i) => { const x = Array.isArray(a) && a[i] != null && a[i] !== '' ? Number(a[i]) : null; return x != null && isFinite(x) && x >= 0 ? Math.min(1e6, Math.round(x * 100) / 100) : null; });
    const tm = pl.txm != null && pl.txm !== '' ? Number(pl.txm) : null;
    const plan = { pr: yr(pl.pr), op: yr(pl.op), sub: yr(pl.sub), txm: tm != null && isFinite(tm) && tm >= 0 ? Math.min(1e7, tm) : null };
    model = { sel: Array.isArray(m.sel) ? m.sel.map(String).filter((x) => ids.has(x)) : null, vol, plan };
  }
  return { cols, rows, model };
};
app.get('/admin/api/finance', requireAdmin, async (req, res) => {
  try {
    let r = (await q('SELECT data, rev FROM finance_split WHERE id=1')).rows[0];
    if (!r) { await q('INSERT INTO finance_split (id, data) VALUES (1,$1) ON CONFLICT (id) DO NOTHING', [JSON.stringify(FIN_DEFAULT)]); r = (await q('SELECT data, rev FROM finance_split WHERE id=1')).rows[0]; }
    res.set('Cache-Control', 'no-store').json({ ok: true, data: r.data, rev: r.rev });
  } catch (e) { res.json({ ok: false, error: 'Tabulku se nepodařilo načíst' }); }
});
app.post('/admin/api/finance', requireAdmin, express.json({ limit: '1mb' }), async (req, res) => {
  try {
    const b = req.body || {}, data = finClean(b.data);
    const prev = (await q('SELECT data FROM finance_split WHERE id=1').catch(() => ({ rows: [] }))).rows[0];
    const r = await q('UPDATE finance_split SET data=$1, rev=rev+1, updated_at=now(), updated_by=$3 WHERE id=1 AND rev=$2 RETURNING rev', [JSON.stringify(data), Number(b.rev) || 0, (req.admin && req.admin.name) || '']);
    if (!r.rowCount) return res.status(409).json({ ok: false, error: 'Tabulku mezitím změnil jiný uživatel' });
    { const dif = AUD.diffFinance(prev && prev.data, data); res.locals.audit = dif.length ? { id: 1, label: 'Tabulka Rozdělení financí', changes: dif, coalesce: true } : { skip: true }; }
    res.json({ ok: true, rev: r.rows[0].rev });
  } catch (e) { res.json({ ok: false, error: 'Uložení se nepovedlo' }); }
});
const FIN_CSS = `
.fxh{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:10px 0 4px}.fxh h3{margin:0}
.fxbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:16px 0 12px}
.fxbar button{background:#07111f;border:1px solid var(--line);color:var(--text);border-radius:9px;padding:8px 13px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;width:auto}.fxbar button:hover{border-color:var(--cy)}
#fx-st{font-size:12.5px;color:#86efac;margin-left:6px}
:root{--border:var(--line);--text2:var(--mut);--bg:#07111f;--surface2:#0b1630}.fxw .cf-info{padding:10px 14px 4px;margin:0!important}#fx .cf-filter-row th{position:static;background:#0b1630;padding:4px 4px 8px}#fx .cf-sort{width:auto;padding:0 2px!important}#fx .pc .ain{padding-right:26px}
.fxw{overflow:auto;border:1px solid var(--line);border-radius:14px;background:rgba(8,15,30,.6);max-width:100%}
#fx{border-collapse:separate;border-spacing:0;width:100%;table-layout:fixed}
#fx th{position:sticky;top:0;background:#0b1630;z-index:2;text-align:left;vertical-align:top;white-space:normal!important;padding:10px 6px;font-size:11.5px;line-height:1.35;letter-spacing:.03em;text-transform:uppercase;color:var(--mut);border-bottom:1px solid var(--line)}
#fx td{padding:6px 5px;border-bottom:1px solid rgba(255,255,255,.06);vertical-align:middle}
#fx tbody tr:hover td{background:rgba(34,230,255,.04)}
#fx .c0{width:30px;color:var(--mut);text-align:center}#fx .cn{width:15%}#fx .cr{width:135px}#fx .cm{width:225px}#fx .cf{width:175px}#fx .cp{min-width:118px}#fx .cs{width:132px;white-space:nowrap}#fx .ca{width:98px;white-space:nowrap;text-align:right}#fx .sp{display:flex;gap:4px}#fx .sp .pc{flex:1;min-width:0}#fx .sub{display:block;margin-top:3px;font-size:10.5px;letter-spacing:.02em;text-transform:none;color:#7f93b5;font-weight:500}
#fx .ain{text-align:right;font-variant-numeric:tabular-nums;padding-right:26px}#fx .dph{display:inline-block;margin:0 4px 0 0;padding:1px 7px;border-radius:999px;background:rgba(251,191,36,.16);color:#fcd34d;font-size:10.5px;letter-spacing:.04em;vertical-align:middle}
#fx select.fin{background:#07111f;border:1px solid transparent;border-radius:8px;color:var(--text);font:inherit;font-size:14px;padding:7px 6px;width:100%;box-sizing:border-box;cursor:pointer}#fx select.fin:hover{border-color:var(--line)}#fx select.fin:focus{outline:none;border-color:var(--cy)}#fx select.fin option{background:#0b1630}
#fx .rin,#fx .vin,#fx .ain,#fx .hin{background:#07111f;border:1px solid transparent;border-radius:8px;color:var(--text);font:inherit;font-size:14px;padding:7px 9px;width:100%;box-sizing:border-box}
#fx .rin:hover,#fx .vin:hover,#fx .ain:hover,#fx .hin:hover{border-color:var(--line)}#fx .rin:focus,#fx .vin:focus,#fx .ain:focus,#fx .hin:focus{outline:none;border-color:var(--cy);background:#0a1830}
#fx .hin{font-weight:700;text-transform:none;letter-spacing:0;color:#eaf6ff;font-size:13.5px;background:rgba(34,230,255,.07)}
#fx .hin{padding-right:22px!important}#fx th .x{position:absolute;top:13px;right:11px;z-index:1;background:none;border:0;color:#6f84a6;cursor:pointer;font-size:12px;padding:0 3px;width:auto;line-height:1}#fx .x:hover{color:#fca5a5}
#fx .eu{text-align:right;font-size:11.5px;color:#7f93b5;padding:2px 26px 0 0;min-height:15px;font-variant-numeric:tabular-nums}#fx input.cl{border-color:#f87171!important;background:rgba(248,113,113,.16)!important}#fx .vin:disabled{opacity:.45;cursor:not-allowed}#fx .pc{position:relative;display:block}#fx .pc .vin{text-align:right;padding-right:26px;font-variant-numeric:tabular-nums}#fx .pc i{position:absolute;right:9px;top:50%;transform:translateY(-50%);color:var(--mut);font-style:normal;font-size:13px;pointer-events:none}
.fxc{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700}.fxc.ok{background:rgba(34,197,94,.18);color:#86efac}.fxc.w{background:rgba(251,191,36,.16);color:#fcd34d}.fxc.bad{background:rgba(248,113,113,.2);color:#fca5a5}.fxc.n{color:var(--mut)}
#fx .ib{background:none;border:1px solid transparent;border-radius:7px;color:#9fb4d6;cursor:pointer;font-size:13px;padding:3px 4px;width:auto}#fx .ib:hover{border-color:var(--line);color:#fff}
#fx .empty{text-align:center;color:var(--mut);padding:34px 14px;line-height:1.7}
@media(max-width:900px){.fxw{overflow-x:auto}#fx{min-width:820px}}
#fx-model{margin:34px 0 40px}.mdh{margin:0;font-size:18px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.mdh .dph{display:inline-block;padding:2px 9px;border-radius:999px;background:rgba(251,191,36,.16);color:#fcd34d;font-size:11px;font-weight:700;letter-spacing:.03em}
.mchips{display:flex;gap:7px;align-items:center;flex-wrap:wrap;margin:0 0 16px}.mchip{background:#07111f;border:1px solid var(--line);color:var(--text);border-radius:999px;padding:6px 14px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;width:auto}.mchip:hover{border-color:var(--cy)}.mchip.on{background:var(--cy);color:#04101c;border-color:var(--cy)}
.mcards{display:grid;grid-template-columns:repeat(auto-fit,minmax(520px,1fr));gap:16px}
.mcard{border:1px solid var(--line);border-radius:16px;background:rgba(8,15,30,.6);padding:16px 18px}
.mch{display:flex;justify-content:space-between;gap:14px;align-items:flex-start;flex-wrap:wrap;margin-bottom:12px}.mtt{font-size:17px;font-weight:800}.mrole{font-size:12.5px;color:#7f93b5;margin-top:3px;max-width:430px;line-height:1.45}
.mk{font-size:14px;color:#9fb4d6;text-align:right}.mk b{font-size:20px;color:#86efac;font-variant-numeric:tabular-nums}.mu2{margin:0 4px;color:#586b8c}
.mt{width:100%;border-collapse:collapse}.mt th{text-align:left;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--mut);padding:6px 6px;border-bottom:1px solid var(--line)}.mt td{padding:7px 6px;border-bottom:1px solid rgba(255,255,255,.06);font-size:13.5px;vertical-align:middle}.mt .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.mt .m{color:#9fb4d6;white-space:nowrap}.mt .mo{font-weight:700;color:#eaf6ff}
.mt .min{width:92px;background:rgba(251,191,36,.16);border:1px solid #fbbf24;border-radius:8px;color:#fff3c4;font:inherit;font-size:14px;font-weight:700;padding:6px 9px;text-align:right;box-sizing:border-box}.mt .min::placeholder{color:rgba(253,230,138,.5);font-weight:400}.mt .min:hover{background:rgba(251,191,36,.24)}.mt .min:focus{outline:none;border-color:#fde047;box-shadow:0 0 0 3px rgba(251,191,36,.25);background:rgba(251,191,36,.28)}.mt .min:disabled{opacity:.35;border-style:dashed}.mt .un{display:block;margin-top:3px;font-size:11px;color:#a8b8d4;line-height:1.3;max-width:150px}
.plh{margin:38px 0 0;font-size:18px}.plw{overflow-x:auto;margin-top:12px;border:1px solid var(--line);border-radius:16px;background:rgba(8,15,30,.6);padding:8px 14px}
.pt{width:100%;border-collapse:collapse}.pt th{text-align:right;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--mut);padding:8px 8px;border-bottom:1px solid var(--line);white-space:normal;vertical-align:bottom}.pt th:first-child,.pt td:first-child{text-align:left}.pt td{padding:6px 8px;border-bottom:1px solid rgba(255,255,255,.06);font-size:13.5px;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.pt tfoot td{font-weight:800;color:#eaf6ff;border-bottom:0}.pt .cc{color:#9fb4d6}.pt .cv{font-weight:700;color:#eaf6ff}
.pt .pin{width:84px;background:rgba(251,191,36,.16);border:1px solid #fbbf24;border-radius:8px;color:#fff3c4;font:inherit;font-size:14px;font-weight:700;padding:5px 8px;text-align:right;box-sizing:border-box}.pt .pin:focus{outline:none;border-color:#fde047;box-shadow:0 0 0 3px rgba(251,191,36,.25);background:rgba(251,191,36,.28)}.pt .pin::placeholder{color:rgba(253,230,138,.5);font-weight:400}
.plp{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:12px 0 0;color:#a8b8d4;font-size:13px}.plp .pin{width:84px;background:rgba(251,191,36,.16);border:1px solid #fbbf24;border-radius:8px;color:#fff3c4;font:inherit;font-size:14px;font-weight:700;padding:5px 8px;text-align:right;box-sizing:border-box}
.pcharts{display:grid;grid-template-columns:repeat(auto-fit,minmax(520px,1fr));gap:16px;margin-top:16px}.pch{border:1px solid var(--line);border-radius:16px;background:rgba(8,15,30,.6);padding:14px 16px}.pch h4{margin:0 0 6px;font-size:15px}.pch svg{width:100%;height:auto;display:block}.pleg{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:6px;font-size:12px;color:#a8b8d4}.pleg i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px}
@media(max-width:700px){.mcards,.pcharts{grid-template-columns:1fr}}`;
app.get('/admin/finance', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store').send(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Rozdělení financí — Laundry Unlimited</title>
<style>${ADMIN_CSS}${BAR_CSS}.adm{max-width:none;padding:22px}.mut{color:var(--mut);font-size:13px}${FIN_CSS}</style></head><body>${topBar({ mode: 'admin', active: 'split' })}
<div class="adm"><div class="fxh"><h3>Rozdělení financí</h3></div>
<p class="mut" style="margin:4px 0 0;max-width:820px">Řádek = cokoli, co se dělí (např. cena prádlomatu, provize, servis). Sloupec = pozice, mezi které se dělí. Nejdřív zadej cenu a kolik z ní jsou volné prostředky na rozdělení (např. 10 %). Do pozic pak napiš podíl v % z ceny — dohromady maximálně tolik, kolik je k rozdělení; pod procentem se ukáže částka v €. Vše se ukládá samo.</p>
<div class="fxbar"><button id="fx-addrow" type="button">＋ Přidat řádek</button><button id="fx-addcol" type="button">＋ Přidat pozici</button><span id="fx-st"></span></div>
<div class="fxw"><table id="fx"></table></div>
<div id="fx-model"></div></div>
<script src="/admin/column-filters.js"></script><script src="/admin/finance.js"></script></body></html>`);
});

// ── Historie změn (auditní log) ─────────────────────────────────────────────
let AUD_JS = null;
app.get('/admin/audit.js', requireAdmin, (req, res) => {
  if (!AUD_JS) AUD_JS = fs.readFileSync(path.join(__dirname, 'audit-client.js'), 'utf8');
  res.set('Cache-Control', 'no-cache').type('application/javascript').send(AUD_JS);
});
app.get('/admin/api/audit', requireAdmin, async (req, res) => {
  try {
    const days = Math.min(730, Math.max(0, parseInt(req.query.days, 10) || 0));
    const rows = (await q('SELECT id, at, actor_name, actor_email, ip, device, method, path, area, action, entity_type, entity_id, label, summary, changes, n, ok, error FROM audit_log' + (days ? " WHERE at > now() - ($1 || ' days')::interval" : '') + ' ORDER BY at DESC LIMIT 1500', days ? [String(days)] : [])).rows;
    res.set('Cache-Control', 'no-store').json({ ok: true, rows });
  } catch (e) { res.json({ ok: false, error: 'Historii se nepodařilo načíst' }); }
});
const AUD_CSS = `
.auh{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:10px 0 4px}.auh h3{margin:0}
.aubar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:16px 0 12px}
.aubar button,.aubar label.lv{background:#07111f;border:1px solid var(--line);color:var(--text);border-radius:9px;padding:8px 13px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;width:auto;display:inline-flex;align-items:center;gap:6px}
.aubar button:hover{border-color:var(--cy)}.aubar button.on{border-color:var(--cy);background:#0b2a44;color:#fff}.aubar input[type=checkbox]{width:auto;margin:0}
#au-st{font-size:12.5px;color:#86efac;margin-left:6px}
#au-kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:0 0 14px}.aukp{border:1px solid var(--line);border-radius:12px;padding:12px 16px;background:rgba(8,15,30,.6)}.aukp b{display:block;font-size:22px}.aukp span{font-size:11px;color:var(--mut);text-transform:uppercase;letter-spacing:.06em}.aukp.bad b{color:#fca5a5}
.auw{overflow:auto;border:1px solid var(--line);border-radius:14px;background:rgba(8,15,30,.6);max-width:100%}.auw .cf-info{padding:10px 14px 4px;margin:0!important}
#au{width:100%;border-collapse:collapse}#au th{text-align:left;padding:10px 12px;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--mut);white-space:normal!important;border-bottom:1px solid var(--line);background:#0b1630}
#au td{padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.06);font-size:13.5px;vertical-align:top}#au .cf-filter-row th{position:static;background:#0b1630;padding:4px 4px 8px}#au .cf-sort{width:auto;padding:0 2px!important}
#au tr.au-bad td{background:rgba(239,68,68,.07)}.au-t{white-space:nowrap}.au-ago,.au-sub{font-size:11.5px;color:var(--mut)}.au-w{min-width:340px;max-width:620px;line-height:1.45}
.au-w details summary{cursor:pointer}.au-ch{margin:6px 0 2px 18px;padding:0;color:#cfe0ff;font-size:12.5px}.au-ch li{margin:2px 0}
.au-n{display:inline-block;margin-left:6px;padding:1px 8px;border-radius:999px;font-size:11px;background:rgba(124,92,255,.18);color:#c9bdff}.au-err{color:#fca5a5;font-size:12.5px;margin-top:3px}
.au-pill{display:inline-block;padding:2px 10px;border-radius:999px;font-size:11.5px;font-weight:700}.au-pill.ok{background:rgba(34,197,94,.16);color:#4ade80}.au-pill.bad{background:rgba(239,68,68,.18);color:#fca5a5}
:root{--border:var(--line);--text2:var(--mut);--bg:#07111f;--surface2:#0b1630}
`;
// ── Nastavení mého účtu ─────────────────────────────────────────────────────
app.get('/admin/account', requireAdmin, async (req, res) => {
  const email = String((req.admin && req.admin.email) || '').toLowerCase();
  const au = email ? (await q('SELECT * FROM admin_users WHERE lower(email)=$1', [email]).catch(() => ({ rows: [] }))).rows[0] : null;
  const mine = email ? (await q("SELECT at, area, action, label, summary, ok FROM audit_log WHERE lower(actor_email)=$1 ORDER BY at DESC LIMIT 8", [email]).catch(() => ({ rows: [] }))).rows : [];
  const name = (au && au.name) || (req.admin && req.admin.name) || '';
  const can = !!email;
  const hist = mine.map((r) => `<tr><td class="mut small">${esc(fmtDt(r.at))}</td><td>${esc(r.area)}</td><td>${esc(r.action)}${r.label ? ' — ' + esc(r.label) : ''}</td><td>${r.ok === false ? '<span class="chip" style="color:#fca5a5">Nepovedlo se</span>' : ''}</td></tr>`).join('');
  res.set('Cache-Control', 'no-store').send(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Nastavení mého účtu — Laundry Unlimited</title>
<style>${ADMIN_CSS}${BAR_CSS}.adm{max-width:760px;margin:0 auto;padding:22px}.mut{color:var(--mut);font-size:13px}.small{font-size:12px}.chip{border:1px solid var(--line);border-radius:999px;padding:3px 11px;font-size:12px;background:#07111f}
.ac{border:1px solid var(--line);border-radius:16px;background:var(--card);padding:18px 20px;margin-top:16px}.ac h4{margin:0 0 4px;font-size:16px}.ac label{display:block;font-size:12px;color:var(--mut);font-weight:700;margin:12px 0 4px}.ac .row{display:grid;grid-template-columns:1fr 1fr;gap:12px}.ac .m{font-size:13px;margin-top:10px;min-height:18px;color:#86efac}.ac .m.e{color:#fca5a5}
table{width:100%;border-collapse:collapse;margin-top:8px}th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);font-size:13px}@media(max-width:700px){.ac .row{grid-template-columns:1fr}}</style></head><body>${topBar({ mode: 'admin', active: 'ucet' })}
<div class="adm"><h3 style="margin:10px 0 0">Nastavení mého účtu</h3>
<p class="mut" style="margin:4px 0 0">Přihlášen jako <b>${esc(email || '—')}</b>${au && au.last_login_at ? ' · poslední přihlášení ' + esc(fmtDt(au.last_login_at)) : ''}</p>
${can ? `<div class="ac"><h4>Profil</h4><label>Jméno</label><input id="a-name" value="${esc(name)}" maxlength="120"><label>Telefon</label><input id="a-phone" value="${esc((au && au.phone) || '')}" maxlength="40" placeholder="+420 …"><div class="m" id="a-pm"></div><div style="margin-top:10px"><button class="btn" id="a-ps" type="button">Uložit profil</button></div></div>
<div class="ac"><h4>Heslo</h4><p class="mut" style="margin:0">${au && au.password_hash ? 'Pro změnu zadej současné heslo.' : 'Heslo zatím nemáš nastavené — přihlašuješ se odkazem z e-mailu. Můžeš si ho tu nastavit.'}</p>${au && au.password_hash ? '<label>Současné heslo</label><input id="a-cur" type="password" autocomplete="current-password">' : ''}<div class="row"><div><label>Nové heslo (min. 8 znaků)</label><input id="a-new" type="password" autocomplete="new-password"></div><div><label>Nové heslo znovu</label><input id="a-new2" type="password" autocomplete="new-password"></div></div><div class="m" id="a-wm"></div><div style="margin-top:10px"><button class="btn" id="a-ws" type="button">Změnit heslo</button></div></div>` : '<div class="ac"><p class="mut" style="margin:0">Tento účet je přihlášen přes HolyOS bez e-mailu, profil ani heslo tu nelze měnit.</p></div>'}
<div class="ac"><h4>Moje poslední akce</h4>${hist ? `<table><tbody>${hist}</tbody></table>` : '<p class="mut" style="margin:6px 0 0">Zatím žádné záznamy.</p>'}<p style="margin:10px 0 0"><a href="/admin/audit" style="color:var(--cy)">Celá historie změn →</a></p></div></div>
<script>(function(){var $=function(s){return document.getElementById(s)};function post(u,b,m,ok){var el=$(m);el.className='m';el.textContent='Ukládám…';fetch(u,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json()}).then(function(j){if(j.ok){el.textContent=ok;if(ok.indexOf('Heslo')===0){['a-cur','a-new','a-new2'].forEach(function(i){if($(i))$(i).value=''})}}else{el.className='m e';el.textContent=j.error||'Nepovedlo se'}}).catch(function(){el.className='m e';el.textContent='Nepovedlo se'})}
if($('a-ps'))$('a-ps').onclick=function(){post('/admin/api/account/profile',{name:$('a-name').value,phone:$('a-phone').value},'a-pm','Profil uložen.')};
if($('a-ws'))$('a-ws').onclick=function(){var n=$('a-new').value;if(n!==$('a-new2').value){var el=$('a-wm');el.className='m e';el.textContent='Nová hesla se neshodují.';return}post('/admin/api/account/password',{current:$('a-cur')?$('a-cur').value:'',password:n},'a-wm','Heslo změněno.')}})()</script></body></html>`);
});
app.post('/admin/api/account/profile', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const email = String((req.admin && req.admin.email) || '').toLowerCase();
  if (!email) return res.json({ ok: false, error: 'Tento účet nelze upravit' });
  const name = String(req.body.name || '').trim().slice(0, 120), phone = String(req.body.phone || '').trim().slice(0, 40);
  if (!name) return res.json({ ok: false, error: 'Vyplň jméno' });
  const parts = name.split(/\s+/), first = parts[0], last = parts.slice(1).join(' ');
  const r = await q('UPDATE admin_users SET name=$2, first_name=$3, last_name=$4, phone=$5 WHERE lower(email)=$1', [email, name, first, last, phone || null]);
  if (!r.rowCount) await q('INSERT INTO admin_users (email, name, first_name, last_name, phone) VALUES ($1,$2,$3,$4,$5)', [email, name, first, last, phone || null]);
  res.locals.audit = { label: email, summary: 'Upraven profil (jméno, telefon)' };
  res.json({ ok: true });
});
app.post('/admin/api/account/password', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const email = String((req.admin && req.admin.email) || '').toLowerCase();
  if (!email) return res.json({ ok: false, error: 'Tento účet nelze upravit' });
  if (pwLimited('acc|' + String(req.ip || '') + '|' + email)) return res.json({ ok: false, error: 'Příliš mnoho pokusů, zkus to později' });
  const pw = String(req.body.password || '');
  if (pw.length < 8 || pw.length > 200) return res.json({ ok: false, error: 'Heslo musí mít alespoň 8 znaků' });
  const au = (await q('SELECT id, password_hash FROM admin_users WHERE lower(email)=$1', [email])).rows[0];
  if (au && au.password_hash && !verifyPw(String(req.body.current || ''), au.password_hash)) return res.json({ ok: false, error: 'Současné heslo není správné' });
  if (au) await q('UPDATE admin_users SET password_hash=$2 WHERE id=$1', [au.id, hashPw(pw)]);
  else await q('INSERT INTO admin_users (email, name, password_hash) VALUES ($1,$2,$3)', [email, (req.admin && req.admin.name) || email, hashPw(pw)]);
  res.locals.audit = { label: email, summary: 'Změněno vlastní heslo (heslo se neukládá do logu)' };
  res.json({ ok: true });
});
app.get('/admin/audit', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store').send(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Historie změn — Laundry Unlimited</title>
<style>${ADMIN_CSS}${BAR_CSS}.adm{max-width:none;padding:22px}.mut{color:var(--mut);font-size:13px}${AUD_CSS}</style></head><body>${topBar({ mode: 'admin', active: 'audit' })}
<div class="adm"><div class="auh"><h3>Historie změn</h3></div>
<p class="mut" style="margin:4px 0 0;max-width:860px">Každá změna v administraci: kdo ji udělal, kdy, z jakého zařízení a z jaké adresy, v které sekci a co přesně se změnilo (u tabulek a plátna včetně hodnot před a po). Rychlé průběžné ukládání se sloučí do jedné položky. Hesla ani jiné citlivé údaje se do historie neukládají. Záznamy se uchovávají 2 roky.</p>
<div class="aubar"><button data-days="1" type="button">24 hodin</button><button data-days="7" type="button" class="on">7 dní</button><button data-days="30" type="button">30 dní</button><button data-days="365" type="button">Rok</button><button data-days="0" type="button">Vše</button><label class="lv"><input type="checkbox" id="au-live" checked> Živě (obnovit co 15 s)</label><button id="au-reload" type="button">↻ Obnovit</button><span id="au-st"></span></div>
<div id="au-kpi"></div>
<div class="auw"><table id="au"></table></div></div>
<script src="/admin/column-filters.js"></script><script src="/admin/audit.js"></script></body></html>`);
});
app.get('/admin/model.js', requireAdmin, (req, res) => {
  if (!MODEL_JS) MODEL_JS = fs.readFileSync(path.join(__dirname, 'model-client.js'), 'utf8');
  res.set('Cache-Control', 'no-cache').type('application/javascript').send(MODEL_JS);
});
const MODEL_CSS = `
#mb{position:fixed;left:244px;top:0;right:0;bottom:0;background:#050a14;overflow:hidden}
#mb-view{position:absolute;inset:0;overflow:hidden;cursor:grab;touch-action:none;background-image:radial-gradient(rgba(122,168,255,.22) 1.2px,transparent 1.4px);background-size:28px 28px;user-select:none;-webkit-user-select:none}
#mb-view.pan{cursor:grabbing}
#mb-world{position:absolute;left:0;top:0;transform-origin:0 0}
#mb-svg{position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible;pointer-events:none}#mb-svg .eh{pointer-events:stroke}
#mb-nodes{position:absolute;left:0;top:0}
.n{position:absolute;min-width:120px;max-width:280px;padding:12px 16px;border-radius:14px;background:#0d1b30;border:2px solid var(--c,#22e6ff);color:#eef4ff;font-size:15px;line-height:1.35;cursor:move;box-shadow:0 8px 26px -10px rgba(0,0,0,.7),0 0 18px -8px var(--c,#22e6ff)}
.n .t{white-space:pre-wrap;word-break:break-word;min-height:20px;outline:none;cursor:inherit}.n.edit{cursor:text;user-select:text;-webkit-user-select:text}.n.edit .t{cursor:text}
.n{box-sizing:border-box}.n.sized{max-width:none;min-width:60px;display:flex;align-items:center}.n.sized .t{width:100%}
.n .rz{position:absolute;z-index:1}.n .h{z-index:3}
.n .rz-n{top:-5px;left:16px;right:16px;height:9px;cursor:ns-resize}.n .rz-s{bottom:-5px;left:16px;right:16px;height:9px;cursor:ns-resize}
.n .rz-w{left:-5px;top:16px;bottom:16px;width:9px;cursor:ew-resize}.n .rz-e{right:-5px;top:16px;bottom:16px;width:9px;cursor:ew-resize}
.n .rz-nw{left:-6px;top:-6px;width:16px;height:16px;cursor:nwse-resize;z-index:2}.n .rz-se{right:-6px;bottom:-6px;width:16px;height:16px;cursor:nwse-resize;z-index:2}
.n .rz-ne{right:-6px;top:-6px;width:16px;height:16px;cursor:nesw-resize;z-index:2}.n .rz-sw{left:-6px;bottom:-6px;width:16px;height:16px;cursor:nesw-resize;z-index:2}
.n.edit .rz,.n.edit .ed{display:none}
.n .fmt{display:none;position:absolute;left:0;top:-44px;gap:4px;align-items:center;padding:4px 6px;border-radius:10px;background:#0b1630;border:1px solid var(--c,#22e6ff);z-index:6;cursor:default;white-space:nowrap;font-size:13px}
.n.edit .fmt{display:flex}.n .fmt button{min-width:30px;height:26px;padding:0 6px;border-radius:7px;border:1px solid rgba(255,255,255,.18);background:#0d1b30;color:#eef4ff;font-family:inherit;font-weight:600;font-size:13px;line-height:1;cursor:pointer}
.n .fmt button:hover{background:rgba(34,230,255,.18)}.n .fmt button.on{background:var(--c,#22e6ff);color:#050a14}.n .fmt .fz{min-width:24px;text-align:center;color:#9fb4d6}.n .fmt .fb{font-weight:900!important}
.n .ed{position:absolute;right:4px;top:-30px;width:26px;height:26px;padding:0;border-radius:50%;border:1px solid var(--c,#22e6ff);background:#0d1b30;color:var(--c,#22e6ff);display:flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;pointer-events:none;transition:opacity .15s;z-index:4}
.n .ed::after{content:"";position:absolute;left:-4px;right:-4px;top:100%;height:8px}
.n:hover .ed,.n.sel .ed{opacity:1;pointer-events:auto}.n .ed:hover{background:var(--c,#22e6ff);color:#050a14}
.n.sel{box-shadow:0 0 0 3px rgba(255,255,255,.85),0 0 26px -4px var(--c,#22e6ff)}.n.tgt{box-shadow:0 0 0 3px #22c55e,0 0 26px -4px #22c55e}
.n .h{position:absolute;width:18px;height:18px;border-radius:50%;background:var(--c,#22e6ff);border:2px solid #050a14;cursor:crosshair;opacity:0;transition:opacity .15s,transform .15s}
.n .h-r{right:-10px;top:50%;margin-top:-9px}.n .h-l{left:-10px;top:50%;margin-top:-9px}.n .h-t{top:-10px;left:50%;margin-left:-9px}.n .h-b{bottom:-10px;left:50%;margin-left:-9px}.n:hover .h,.n.sel .h{opacity:1}.n .h:hover{transform:scale(1.25)}
#mb-bar{position:absolute;left:14px;top:12px;max-width:calc(100% - 400px);z-index:5;display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:8px 10px;border-radius:14px;background:rgba(10,18,36,.92);border:1px solid var(--line);backdrop-filter:blur(10px)}
#mb-bar button,#mb-bar select{background:#07111f;border:1px solid var(--line);color:var(--text);border-radius:9px;padding:7px 11px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;width:auto}
#mb-bar button:hover:not(:disabled){border-color:var(--cy)}#mb-bar button:disabled{opacity:.35;cursor:default}
#mb-bar .sep{width:1px;align-self:stretch;background:var(--line);margin:0 2px}
#mb-colors{display:flex;gap:5px;align-items:center}#mb-colors button{width:20px;height:20px;padding:0;border-radius:50%;border:2px solid transparent}#mb-colors button.on{border-color:#fff}
#mb-st{font-size:12px;color:#86efac;min-width:80px}#mb-zoom{font-size:12px;color:var(--mut);min-width:42px;text-align:center}
#mb-bar #mb-ai{background:linear-gradient(90deg,rgba(34,230,255,.2),rgba(167,139,250,.2));border-color:rgba(34,230,255,.55)}
#mb-ai-p{position:absolute;right:14px;top:70px;bottom:14px;width:min(460px,calc(100% - 28px));z-index:9;display:flex;flex-direction:column;border-radius:16px;background:rgba(8,15,30,.97);border:1px solid var(--line);box-shadow:0 30px 80px -20px #000;backdrop-filter:blur(12px);overflow:hidden}
#mb-ai-p .aih{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;border-bottom:1px solid var(--line)}#mb-ai-p .aib{display:flex;gap:6px}
#mb-ai-p button{background:#07111f;border:1px solid var(--line);color:var(--text);border-radius:8px;padding:5px 9px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;width:auto}#mb-ai-p button:hover{border-color:var(--cy)}
.aitabs{display:flex;gap:4px;padding:8px 10px;border-bottom:1px solid var(--line);flex-wrap:wrap}.aitabs button{border-radius:999px!important}.aitabs button.on{background:var(--cy)!important;color:#04101c!important;border-color:var(--cy)!important}
#mb-ai-body{overflow:auto;padding:14px;font-size:13.5px;line-height:1.55;flex:1}
#mb-ai-body h4{margin:16px 0 6px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#8eeaff}#mb-ai-body h4:first-child{margin-top:0}
#mb-ai-body .it{padding:9px 11px;margin:0 0 7px;border:1px solid var(--line);border-radius:10px;background:#07111f}#mb-ai-body .it[data-u]{cursor:pointer}#mb-ai-body .it[data-u]:hover{border-color:var(--cy)}
#mb-ai-body .it b{color:#fff}#mb-ai-body .m{color:var(--mut);font-size:12.5px}#mb-ai-body ol,#mb-ai-body ul{margin:4px 0 0;padding-left:18px}
#mb-ai-body .pr{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:700;margin-left:6px}.pr.v{background:rgba(248,113,113,.2);color:#fca5a5}.pr.s{background:rgba(251,191,36,.18);color:#fcd34d}.pr.n{background:rgba(148,163,184,.2);color:#cbd5e1}
#mb-ai-body .ld{text-align:center;color:var(--mut);padding:50px 10px}#mb-ai-body .sp{width:34px;height:34px;margin:0 auto 14px;border-radius:50%;border:3px solid rgba(34,230,255,.2);border-top-color:#22e6ff;animation:aisp 0.9s linear infinite}@keyframes aisp{to{transform:rotate(360deg)}}
#mb-ai-body .go{width:100%;padding:10px!important;margin-top:8px;background:linear-gradient(90deg,#22e6ff,#2f7bff)!important;color:#04101c!important;border:0!important;font-size:13px!important}
#mb-ai-body label.it{display:flex;gap:9px;align-items:flex-start;cursor:pointer}#mb-ai-body label.it input{margin-top:3px;width:auto}
.aiin{display:flex;gap:8px;padding:10px;border-top:1px solid var(--line);align-items:flex-end}#mb-ai-in{flex:1;resize:none;min-height:42px;max-height:140px;border-radius:10px;border:1px solid var(--line);background:#07111f;color:var(--text);font:inherit;font-size:13.5px;padding:9px 11px;width:auto}
#mb-ai-p .aiin button{padding:10px 14px;background:linear-gradient(90deg,#22e6ff,#2f7bff);color:#04101c;border:0;font-size:13px}#mb-ai-p .aiin button:disabled{opacity:.5}
.cb{max-width:92%;margin:0 0 10px;padding:9px 12px;border-radius:12px;white-space:pre-wrap;word-break:break-word}.cb.md{white-space:normal}.cb.md p{margin:0 0 6px}.cb.md ul,.cb.md ol{margin:3px 0 8px;padding-left:19px}.cb.md li{margin:2px 0}.cb .mh{font-weight:700;color:#8eeaff;font-size:11.5px;letter-spacing:.07em;text-transform:uppercase;margin:9px 0 4px}.cb .mh:first-child{margin-top:0}.cb .chips{margin:10px 0 0}
.cb.u{margin-left:auto;background:rgba(34,230,255,.16);border:1px solid rgba(34,230,255,.35)}.cb.a{background:#0d1b30;border:1px solid var(--line)}
.cb .chg{margin-top:8px;padding:8px 10px;border-radius:9px;background:#07111f;border:1px solid var(--line);font-size:12.5px;white-space:normal}.cb .chg div{margin:2px 0}.cb .chg .ap{width:100%;margin-top:8px;padding:8px!important;background:linear-gradient(90deg,#22e6ff,#2f7bff)!important;color:#04101c!important;border:0!important}.cb .chg .ap:disabled{background:#14304a!important;color:#86efac!important}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}.chips button{border-radius:999px!important;font-size:12px!important}
#mb-ai-body .ask{margin-top:6px;font-size:11.5px!important;padding:3px 9px!important}
.n.hl{box-shadow:0 0 0 3px #fbbf24,0 0 30px 2px rgba(251,191,36,.6)!important}
#mb-title{position:absolute;left:16px;bottom:14px;z-index:4;font-size:13px;color:var(--mut);pointer-events:none}
#mb-empty{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:3;text-align:center;color:var(--mut);max-width:420px;line-height:1.7}
#mb-empty b{color:var(--text);font-size:18px;display:block;margin-bottom:6px}
#mb-help{position:absolute;right:14px;bottom:12px;z-index:4;font-size:11.5px;color:#6f84a6;text-align:right;line-height:1.55;pointer-events:none}
@media(max-width:900px){#mb{position:relative;left:auto;right:auto;top:auto;bottom:auto;height:calc(100vh - 190px);min-height:440px}#mb-bar{max-width:calc(100% - 28px)}#mb-help{display:none}}`;
app.get('/admin/model', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store').send(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Modelace business modelu — Laundry Unlimited</title>
<style>${ADMIN_CSS}${BAR_CSS}@media(min-width:901px){body:has(> .uside){overflow:hidden}}${MODEL_CSS}</style></head><body>${topBar({ mode: 'admin', active: 'model' })}
<div id="mb"><div id="mb-view"><div id="mb-world"><svg id="mb-svg"></svg><div id="mb-nodes"></div></div></div>
<div id="mb-bar"><select id="mb-sel" title="Plátno"></select><button id="mb-newb" type="button" title="Nové plátno">＋ Plátno</button><button id="mb-ren" type="button" title="Přejmenovat plátno">✎</button><button id="mb-delb" type="button" title="Smazat plátno">🗑</button><span class="sep"></span>
<button id="mb-add" type="button">＋ Uzel</button><span id="mb-selbox" style="display:none;gap:8px;align-items:center"><button id="mb-child" type="button" title="Přidat navazující uzel (Tab)">↳ Navazující</button><span id="mb-colors"></span><button id="mb-del" type="button" title="Smazat vybrané (Delete)">Smazat</button></span><span class="sep"></span>
<button id="mb-undo" type="button" title="Zpět (Ctrl+Z)">↶</button><button id="mb-redo" type="button" title="Znovu (Ctrl+Y)">↷</button><span class="sep"></span>
<button id="mb-zout" type="button">−</button><span id="mb-zoom">100 %</span><button id="mb-zin" type="button">＋</button><button id="mb-fit" type="button" title="Zobrazit vše">Vše</button><span class="sep"></span><button id="mb-ai" type="button" title="AI zpracuje mapu: ukáže, jak jí rozumí, najde mezery a dopracuje ji do finální podoby">✨ Zpracovat mapu</button><span id="mb-st"></span></div>
<div id="mb-ai-p" style="display:none"><div class="aih"><b>✨ Zpracování mapy</b><span class="aib"><button type="button" id="mb-ai-re" title="Zpracovat znovu">↻ Znovu</button><button type="button" id="mb-ai-md" title="Stáhnout rozbor jako dokument">⬇ Dokument</button><button type="button" id="mb-ai-x" title="Zavřít">✕</button></span></div><div class="aitabs" id="mb-ai-tabs"></div><div id="mb-ai-body"></div><div class="aiin"><textarea id="mb-ai-in" rows="2" placeholder="Zeptej se poradce, dolaď věci, řekni rozhodnutí… (Enter odešle, Shift+Enter nový řádek)"></textarea><button type="button" id="mb-ai-send">Odeslat</button></div></div>
<div id="mb-title"></div>
<div id="mb-empty" style="display:none"><b>Prázdné plátno</b>Dvojklikem do plátna přidáš první uzel. Z kroužku na kraji uzlu přetáhni čáru do prázdna — vznikne navazující uzel, nebo na jiný uzel — spojí je.</div>
<div id="mb-help">Dvojklik = nový / upravit uzel · Tab = navazující uzel · Delete = smazat<br>Kolečko = zoom · tažení prázdného místa = posun · Ctrl+Z = zpět</div></div>
<script src="/admin/model.js"></script></body></html>`);
});
const modelClean = (d) => {
  const str = (v, n) => String(v == null ? '' : v).slice(0, n), num = (v) => { const x = Math.round(Number(v)); return isFinite(x) ? Math.max(-100000, Math.min(100000, x)) : 0; };
  const nodes = (Array.isArray(d && d.nodes) ? d.nodes : []).slice(0, 500).map((n) => ({ id: str(n.id, 40).replace(/[^\w-]/g, ''), x: num(n.x), y: num(n.y), w: isFinite(Number(n.w)) && Number(n.w) > 0 ? Math.max(60, Math.min(2000, Math.round(Number(n.w)))) : undefined, h: isFinite(Number(n.h)) && Number(n.h) > 0 ? Math.max(34, Math.min(2000, Math.round(Number(n.h)))) : undefined, fz: isFinite(Number(n.fz)) && Number(n.fz) > 0 ? Math.max(8, Math.min(120, Math.round(Number(n.fz)))) : undefined, b: n.b ? true : undefined, al: n.al === 'c' || n.al === 'r' ? n.al : undefined, text: str(n.text, 2000), color: /^#[0-9a-f]{6}$/i.test(String(n.color || '')) ? n.color : '#22e6ff' })).filter((n) => n.id);
  const ids = new Set(nodes.map((n) => n.id));
  const edges = (Array.isArray(d && d.edges) ? d.edges : []).slice(0, 1500).map((e) => ({ id: str(e.id, 40).replace(/[^\w-]/g, ''), from: str(e.from, 40).replace(/[^\w-]/g, ''), to: str(e.to, 40).replace(/[^\w-]/g, ''), fs: /^[lrtb]$/.test(String(e.fs)) ? e.fs : undefined, ts: /^[lrtb]$/.test(String(e.ts)) ? e.ts : undefined })).filter((e) => e.id && ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  return { nodes, edges };
};
app.get('/admin/api/model/boards', requireAdmin, async (req, res) => {
  try {
    let rows = (await q('SELECT id, name, updated_at FROM model_boards ORDER BY id')).rows;
    if (!rows.length) { await q('INSERT INTO model_boards (name, data) VALUES ($1,$2)', ['Business model', JSON.stringify({ nodes: [{ id: 'n_root', x: 0, y: 0, text: 'Business model', color: '#22e6ff' }], edges: [] })]); rows = (await q('SELECT id, name, updated_at FROM model_boards ORDER BY id')).rows; }
    res.json({ ok: true, boards: rows });
  } catch (e) { res.json({ ok: false, error: 'Plátna se nepodařilo načíst' }); }
});
app.get('/admin/api/model/boards/:id(\\d+)', requireAdmin, async (req, res) => {
  const r = (await q('SELECT id, name, data, rev FROM model_boards WHERE id=$1', [req.params.id]).catch(() => ({ rows: [] }))).rows[0];
  if (!r) return res.json({ ok: false, error: 'Plátno nenalezeno' });
  res.set('Cache-Control', 'no-store').json({ ok: true, id: r.id, name: r.name, data: r.data, rev: r.rev });
});
app.post('/admin/api/model/boards', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const name = String((req.body || {}).name || '').trim().slice(0, 80);
  if (!name) return res.json({ ok: false, error: 'Zadejte název plátna' });
  const r = (await q('INSERT INTO model_boards (name, updated_by) VALUES ($1,$2) RETURNING id, name', [name, (req.admin && req.admin.name) || ''])).rows[0];
  res.locals.audit = { id: r.id, label: r.name, summary: 'Vytvořeno plátno „' + r.name + '“' };
  res.json({ ok: true, id: r.id, name: r.name });
});
app.post('/admin/api/model/boards/:id(\\d+)', requireAdmin, express.json({ limit: '3mb' }), async (req, res) => {
  const b = req.body || {}; const data = modelClean(b.data);
  const prevB = (await q('SELECT name, data FROM model_boards WHERE id=$1', [req.params.id]).catch(() => ({ rows: [] }))).rows[0];
  // Optimistická kontrola verze: když mezitím uložil někdo jiný, nepřepíšeme jeho práci
  const r = await q('UPDATE model_boards SET data=$2, rev=rev+1, updated_at=now(), updated_by=$4 WHERE id=$1 AND rev=$3 RETURNING rev', [req.params.id, JSON.stringify(data), Number(b.rev) || 0, (req.admin && req.admin.name) || '']);
  if (!r.rowCount) { const ex = (await q('SELECT 1 FROM model_boards WHERE id=$1', [req.params.id])).rowCount; return res.status(ex ? 409 : 404).json({ ok: false, error: ex ? 'Plátno mezitím změnil jiný uživatel' : 'Plátno nenalezeno' }); }
  { const dif = AUD.diffBoard(prevB && prevB.data, data); res.locals.audit = dif.length ? { id: req.params.id, label: 'Plátno „' + ((prevB && prevB.name) || '#' + req.params.id) + '“', changes: dif, coalesce: true } : { skip: true }; }
  res.json({ ok: true, rev: r.rows[0].rev });
});
const modelGraphText = (d) => {
  const txt = (s) => String(s).replace(/\s+/g, ' ').trim();
  return 'UZLY:\n' + d.nodes.map((n) => '[' + n.id + '] ' + txt(n.text || '(prázdný)')).join('\n') + '\n\nSPOJENÍ:\n' + d.edges.map((e) => e.from + ' → ' + e.to).join('\n');
};
// Tabulka „Rozdělení financí“ jako text pro AI (rozbor mapy i poradce) — ať AI vidí i dohodnuté podíly a čísla
const FIN_FREQ_T = { once: 'jednorázově', tx: 'z každé transakce', day: 'denně', week: 'týdně', month: 'měsíčně', month_unit: 'měsíčně z prádlomatu', quarter: 'čtvrtletně', half: 'půlročně', year: 'ročně', y5: 'každých 5 let', y10: 'každých 10 let' };
async function financeText() {
  try {
    const r = (await q('SELECT data FROM finance_split WHERE id=1')).rows[0]; if (!r || !r.data) return '';
    const d = r.data, cols = Array.isArray(d.cols) ? d.cols : [], rows = Array.isArray(d.rows) ? d.rows : [];
    if (!rows.length) return '';
    const n = (x) => (typeof x === 'number' ? String(Math.round(x * 100) / 100).replace('.', ',') : null);
    const out = ['Pozice (sloupce): ' + cols.map((c) => c.name || '?').join(' | '), 'Řádek = co se dělí; „cena“ = z čeho se počítá (EUR bez DPH); „k rozdělení“ = volné prostředky z ceny (EUR / %); podíly = kolik % z volných prostředků dostane která pozice.'];
    rows.forEach((x, i) => {
      const pct = typeof x.pct === 'number' ? x.pct : (x.price > 0 && typeof x.amt === 'number' ? Math.round(x.amt / x.price * 10000) / 100 : null);
      const pool = typeof x.amt === 'number' ? x.amt : (x.price > 0 && typeof pct === 'number' ? Math.round(x.price * pct) / 100 : null);
      let sum = 0, any = false;
      const sh = cols.map((c) => { const v = x.v && typeof x.v[c.id] === 'number' ? x.v[c.id] : null; if (v == null) return null; sum += v; any = true; return (c.name || '?') + ' ' + n(v) + ' %' + (pool != null ? ' (= ' + n(Math.round(pool * v) / 100) + ' €)' : ''); }).filter(Boolean);
      out.push((i + 1) + '. ' + (String(x.name || '').trim() || '(bez názvu)') + (x.price > 0 ? ' | cena ' + n(x.price) + ' €' : '') + (pool != null ? ' | k rozdělení ' + n(pool) + ' €' + (pct != null ? ' (' + n(pct) + ' %)' : '') : '') + (x.freq ? ' | ' + (FIN_FREQ_T[x.freq] || x.freq) : '') + ' | podíly: ' + (sh.length ? sh.join(', ') : '???') + (any ? ' | součet ' + n(Math.round(sum * 100) / 100) + ' %' + (Math.abs(sum - 100) > 0.01 ? ' (NESEDÍ na 100 %)' : '') : ''));
    });
    const pl = d.model && d.model.plan;
    if (pl) { const yr = (a) => (Array.isArray(a) ? a.map((v) => (v == null ? '–' : n(v))).join(', ') : ''); const ln = [];
      if (Array.isArray(pl.pr) && pl.pr.some((v) => v != null)) ln.push('nové prádlomaty v roce 1–10: ' + yr(pl.pr));
      if (Array.isArray(pl.op) && pl.op.some((v) => v != null)) ln.push('noví operátoři v roce 1–10: ' + yr(pl.op));
      if (Array.isArray(pl.sub) && pl.sub.some((v) => v != null)) ln.push('noví předplatitelé MARKET PLACE v roce 1–10: ' + yr(pl.sub));
      if (pl.txm != null) ln.push('transakcí / měsíc na předplatitele: ' + n(pl.txm));
      if (ln.length) out.push('', 'Výhled na 10 let (zadané objemy): ' + ln.join('; ')); }
    return out.join('\n').slice(0, 30000);
  } catch (e) { console.warn('[lu] finance text:', e.message); return ''; }
}
const withFinance = async (graph) => { const f = await financeText(); return f ? graph + '\n\n=== TABULKA „ROZDĚLENÍ FINANCÍ“ (záložka administrace; doplňuje mapu) ===\n' + f : graph; };
// AI rozbor mapy: server z plátna poskládá text (uzly + spojení), HolyOS (Claude) vrátí strukturovaný výsledek
app.post('/admin/api/model/boards/:id(\\d+)/analyze', requireAdmin, express.json({ limit: '3mb' }), async (req, res) => {
  try {
    if (!LU_SECRET) return res.json({ ok: false, error: 'Chybí LU_SSO_SECRET' });
    const d = modelClean((req.body || {}).data);
    if (d.nodes.length < 2) return res.json({ ok: false, error: 'Na plátně je málo uzlů k rozboru' });
    const nm = (await q('SELECT name FROM model_boards WHERE id=$1', [req.params.id]).catch(() => ({ rows: [] }))).rows[0];
    const graph = await withFinance(modelGraphText(d));
    const svc = jwt.sign({ aud: 'holyos-api', iss: 'laundry-unlimited' }, LU_SECRET, { expiresIn: '5m' });
    const resp = await fetch(HOLYOS_URL + '/api/auth/lu/model-analyze', { method: 'POST', headers: { Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: nm ? nm.name : 'Business model', graph }), signal: AbortSignal.timeout(280000) });
    let j = {}; try { j = await resp.json(); } catch (e) { /* bez těla */ }
    if (!resp.ok || !j.ok) return res.json({ ok: false, error: j.error || ('HolyOS odpovědělo ' + resp.status) });
    res.json({ ok: true, result: j.result, truncated: !!j.truncated, nodes: d.nodes.length, edges: d.edges.length });
  } catch (e) { console.warn('[lu] model analyze:', e.message); res.json({ ok: false, error: e.name === 'TimeoutError' ? 'Rozbor trval příliš dlouho — zkuste to znovu' : 'Rozbor se nepovedl: ' + e.message }); }
});
// AI poradce nad mapou: rozhovor (historie z prohlížeče), HolyOS vrací odpověď + navržené změny plátna
app.post('/admin/api/model/boards/:id(\\d+)/chat', requireAdmin, express.json({ limit: '3mb' }), async (req, res) => {
  try {
    if (!LU_SECRET) return res.json({ ok: false, error: 'Chybí LU_SSO_SECRET' });
    const b = req.body || {}, d = modelClean(b.data), message = String(b.message || '').trim().slice(0, 4000);
    if (!message) return res.json({ ok: false, error: 'Napište zprávu' });
    const nm = (await q('SELECT name FROM model_boards WHERE id=$1', [req.params.id]).catch(() => ({ rows: [] }))).rows[0];
    res.locals.audit = { label: 'Plátno „' + ((nm && nm.name) || '#' + req.params.id) + '“', summary: 'Dotaz poradci: ' + message.slice(0, 300) };
    const svc = jwt.sign({ aud: 'holyos-api', iss: 'laundry-unlimited' }, LU_SECRET, { expiresIn: '5m' });
    const resp = await fetch(HOLYOS_URL + '/api/auth/lu/model-chat', { method: 'POST', headers: { Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: nm ? nm.name : 'Business model', graph: await withFinance(modelGraphText(d)), message, history: Array.isArray(b.history) ? b.history.slice(-14) : [], brief: String(b.brief || '').slice(0, 6000) }), signal: AbortSignal.timeout(150000) });
    let j = {}; try { j = await resp.json(); } catch (e) { /* bez těla */ }
    if (!resp.ok || !j.ok) return res.json({ ok: false, error: j.error || ('HolyOS odpovědělo ' + resp.status) });
    res.json({ ok: true, odpoved: j.odpoved, zmeny: j.zmeny || [], rychle: j.rychle || [] });
  } catch (e) { console.warn('[lu] model chat:', e.message); res.json({ ok: false, error: e.name === 'TimeoutError' ? 'Odpověď trvala příliš dlouho — zkuste to znovu' : 'Poradce neodpověděl: ' + e.message }); }
});
app.post('/admin/api/model/boards/:id(\\d+)/rename', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const name = String((req.body || {}).name || '').trim().slice(0, 80);
  if (!name) return res.json({ ok: false, error: 'Zadejte název plátna' });
  const oldN = (await q('SELECT name FROM model_boards WHERE id=$1', [req.params.id]).catch(() => ({ rows: [] }))).rows[0];
  const r = await q('UPDATE model_boards SET name=$2 WHERE id=$1 RETURNING name', [req.params.id, name]);
  res.locals.audit = { label: name, summary: 'Plátno „' + (oldN ? oldN.name : '#' + req.params.id) + '“ přejmenováno na „' + name + '“' };
  res.json(r.rowCount ? { ok: true, name: r.rows[0].name } : { ok: false, error: 'Plátno nenalezeno' });
});
app.post('/admin/api/model/boards/:id(\\d+)/delete', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const n = (await q('SELECT count(*)::int AS n FROM model_boards')).rows[0].n;
  if (n < 2) return res.json({ ok: false, error: 'Poslední plátno nejde smazat' });
  { const bn = (await q('SELECT name FROM model_boards WHERE id=$1', [req.params.id]).catch(() => ({ rows: [] }))).rows[0]; res.locals.audit = { label: bn && bn.name, summary: 'Smazáno plátno „' + (bn ? bn.name : '#' + req.params.id) + '“' }; }
  await q('DELETE FROM model_boards WHERE id=$1', [req.params.id]); res.json({ ok: true });
});
app.get('/admin/m/:sekce(report|ekonomika|technika|proc)', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').send(materialsPage(req.params.sekce, topBar({ mode: 'admin', active: req.params.sekce }), 'Administrace', adminLang(req)));
});
app.post('/admin/api/inquiry/:id(\\d+)/portal-link', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const r = (await q('SELECT * FROM inquiries WHERE id=$1', [Number(req.params.id)])).rows[0];
  if (!r) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
  if (!r.portal_access) return res.status(400).json({ ok: false, error: 'Lead nemá zaškrtnutý přístup do portálu (ulož změny).' });
  res.locals.audit = { label: r.name, summary: 'Odkaz do portálu pro ' + r.name + ' (' + r.email + ')' };
  const ok = r.portal_password_hash ? await sendPortalLink(r) : await sendPortalInvite(r);
  // 200 i při chybě: Railway proxy odpovědi 502 přepisuje vlastním JSON a důvod by se ztratil
  res.json(ok ? { ok: true, kind: r.portal_password_hash ? 'link' : 'invite' } : { ok: false, error: 'E-mail se nepodařilo odeslat' + (luMailErr ? ' — ' + luMailErr : '') });
});
// Chování leadu na webu: souhrn + časová osa (z lu_events)
app.get('/admin/api/inquiry/:id(\\d+)/activity', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const inq = (await q('SELECT id, vid FROM inquiries WHERE id=$1', [id])).rows[0];
    if (!inq) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
    const ev = (await q('SELECT at, sid, type, path, label, data FROM lu_events WHERE inquiry_id=$1 OR ($2::text IS NOT NULL AND vid=$2) ORDER BY at ASC LIMIT 3000', [id, inq.vid])).rows;
    const secs = {}, clicks = {}, pages = {}, sessions = new Set(); let time = 0, maxScroll = 0;
    ev.forEach((e) => {
      sessions.add(e.sid || '?');
      if (e.type === 'time') time += Number(e.data && e.data.s) || 0;
      if (e.type === 'section') secs[e.label] = (secs[e.label] || 0) + (Number(e.data && e.data.s) || 0);
      if (e.type === 'click') clicks[e.label] = (clicks[e.label] || 0) + 1;
      if (e.type === 'view') pages[e.path] = (pages[e.path] || 0) + 1;
      if (e.type === 'scroll') maxScroll = Math.max(maxScroll, parseInt(e.label, 10) || 0);
    });
    const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
    res.json({ ok: true, tracked: !!inq.vid || ev.length > 0, summary: { visits: sessions.size, time_s: time, first: ev[0] ? ev[0].at : null, last: ev.length ? ev[ev.length - 1].at : null, views: ev.filter((e) => e.type === 'view').length, max_scroll: maxScroll, sections: top(secs, 12), clicks: top(clicks, 15), pages: top(pages, 12) }, events: ev.slice(-600) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// Záznamy obrazovky leadu: seznam (po zobrazeních stránky) a data jednoho záznamu pro přehrávač
app.get('/admin/api/inquiry/:id(\\d+)/replays', requireAdmin, async (req, res) => {
  try {
    const inq = (await q('SELECT id, vid FROM inquiries WHERE id=$1', [Number(req.params.id)])).rows[0];
    if (!inq) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
    const rows = (await q("SELECT pv, min(at) AS start, max(at) AS last, min(path) AS path, sum(n)::int AS n, sum(bytes)::bigint AS bytes, count(*)::int AS parts FROM lu_replays WHERE inquiry_id=$1 OR ($2::text IS NOT NULL AND vid=$2) GROUP BY pv ORDER BY min(at) DESC LIMIT 200", [inq.id, inq.vid])).rows;
    res.json({ ok: true, replays: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.get('/admin/api/replay/:pv([a-z0-9]{6,30})', requireAdmin, async (req, res) => {
  try {
    const rows = (await q('SELECT data FROM lu_replays WHERE pv=$1 ORDER BY seq, id', [req.params.pv])).rows;
    let ev = []; rows.forEach((r) => { try { ev = ev.concat(JSON.parse(zlib.gunzipSync(r.data).toString('utf8'))); } catch (e) { /* poškozený kus */ } });
    ev.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    res.set('Cache-Control', 'no-store').json({ ok: true, events: ev });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/admin/api/inquiry/:id(\\d+)/delete', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  { const l = (await q('SELECT name, email, company FROM inquiries WHERE id=$1', [Number(req.params.id)]).catch(() => ({ rows: [] }))).rows[0]; if (l) res.locals.audit = { label: l.name, summary: 'Smazán lead ' + l.name + ' (' + l.email + (l.company ? ', ' + l.company : '') + ')' }; }
  await q('DELETE FROM inquiries WHERE id=$1', [Number(req.params.id)]); res.json({ ok: true });
});
app.get('/admin/export.csv', requireAdmin, async (req, res) => {
  const rows = (await q("SELECT *, to_char(followup_at,'YYYY-MM-DD') AS fu_s FROM inquiries ORDER BY created_at DESC")).rows;
  const c = (x) => '"' + String(x == null ? '' : x).replace(/"/g, '""') + '"';
  const head = ['Datum', 'Zdroj', 'Jazyk', 'Jméno', 'E-mail', 'Telefon', 'Firma', 'Země', 'Město', 'Stav', 'Poznámka', 'Follow-up (datum)', 'Follow-up (detail)', ...QS_LABELS];
  const lines = rows.map((r) => { const a = r.answers || {}; return [fmtDt(r.created_at), r.source === 'akvizice' ? 'Vlastní akvizice' : 'Online kampaň / web', r.lang, r.name, r.email, r.phone, r.company, r.country, r.city, stLabel(r.status), r.note, r.fu_s, r.followup_note, ...QS_KEYS.map((k) => a[k])].map(c).join(';'); });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="poptavky-laundry-unlimited-' + new Date().toISOString().slice(0, 10) + '.csv"' }).send('﻿' + head.map(c).join(';') + '\n' + lines.join('\n'));
});

app.use((req, res) => res.status(404).send(simplePage(req.lang || 'en', '404', 'Page not found.', req.path)));
app.use((err, req, res, next) => { console.error('[lu] chyba:', err && err.stack || err); res.status(500).type('text/plain').send('Server error'); }); // eslint-disable-line no-unused-vars

initDb().catch((e) => console.error('[lu] DB init:', e.message)).finally(() => app.listen(PORT, () => console.log('[lu] Laundry Unlimited běží na portu ' + PORT)));
