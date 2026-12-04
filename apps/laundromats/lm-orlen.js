// Laundromats — Spolupráce Orlen. Data žijí v HolyOS (/api/auth/lm/orlen, AppSetting
// lm_orlen_partneri). Administrace: /admin/meetings → záložka 🛢 Orlen.
//
// K čemu to je: hledá se partner, který prádlomaty koupí a zainvestuje. Best Series
// je vyrobí a dodá, Orlen poskytne místa. Tahle záložka drží seznam těch partnerů
// a stav jednání s každým z nich. Zatím jen evidence — nic se odsud nerozesílá.
'use strict';
const express = require('express');
const jwt = require('jsonwebtoken');

module.exports = function (app, ctx) {
  const { HOLYOS_URL, LM_SECRET, requireAdmin } = ctx;
  const BASE = '/api/auth/lm/orlen';
  const tok = () => jwt.sign({ aud: 'holyos-api', iss: 'laundromats' }, LM_SECRET, { expiresIn: '1m' });
  async function hos(method, p, body) {
    if (!LM_SECRET) { const e = new Error('Chybí LM_SSO_SECRET'); e.status = 500; throw e; }
    const r = await fetch(HOLYOS_URL + BASE + p, { method,
      headers: Object.assign({ Authorization: 'Bearer ' + tok() }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || ('Orlen ' + r.status)); e.status = r.status >= 500 ? 502 : r.status; throw e; }
    return j;
  }
  const J = (fn) => (req, res) => Promise.resolve(fn(req, res))
    .then((j) => res.set('Cache-Control', 'no-store').json(j))
    .catch((e) => res.status(e.status || 502).json({ error: e.message || 'Seznam partnerů je dočasně nedostupný' }));
  const js = express.json({ limit: '256kb' });

  app.get('/admin/api/orlen', requireAdmin, J(() => hos('GET', '/')));
  // Nový partner dostane za správce přihlášeného admina (e-maily půjdou z jeho schránky)
  app.post('/admin/api/orlen', requireAdmin, js, J((req) => {
    const b = Object.assign({}, req.body || {});
    if (!b.id && !b.spravce_email && req.admin && req.admin.email) { b.spravce_email = req.admin.email; b.spravce_jmeno = req.admin.name || ''; }
    return hos('POST', '/', b);
  }));
  app.get('/admin/api/orlen/spravci', requireAdmin, J((req) => hos('GET', '/spravci').then((j) => Object.assign(j, { me: (req.admin && req.admin.email) || '' }))));
  app.post('/admin/api/orlen/:id(\\d+)/email', requireAdmin, js, J((req) => hos('POST', '/' + req.params.id + '/email', Object.assign({}, req.body || {}, {
    admin_email: (req.admin && req.admin.email) || '', admin_jmeno: (req.admin && req.admin.name) || '', kdo: (req.admin && (req.admin.name || req.admin.email)) || '' }))));
  app.post('/admin/api/orlen/:id(\\d+)/spravce', requireAdmin, js, J((req) => hos('POST', '/' + req.params.id + '/spravce', req.body || {})));
  app.get('/admin/api/orlen/:id(\\d+)/aktivita', requireAdmin, J((req) => hos('GET', '/' + req.params.id + '/aktivita')));
  app.post('/admin/api/orlen/:id(\\d+)/koncept', requireAdmin, js, J((req) => hos('POST', '/' + req.params.id + '/koncept', req.body || {})));
  app.post('/admin/api/orlen/:id(\\d+)/email-navrh', requireAdmin, js, J((req) => hos('POST', '/' + req.params.id + '/email-navrh', Object.assign({}, req.body || {}, { od_jmeno: req.body && req.body.od_jmeno || (req.admin && req.admin.name) || '' }))));
  // Jedinečný odkaz z e-mailu: zapíše návštěvu a pošle na web. ?x=0 = test z administrace (zapíše se jako „test“, ať to jde ověřit)
  const fwd = (req) => ({ Authorization: 'Bearer ' + tok(), 'X-Fwd-Ip': req.ip || '', 'X-Fwd-Ua': String(req.headers['user-agent'] || '').slice(0, 300) });
  app.get('/o/:token([a-f0-9]{32})', async (req, res) => {
    if (LM_SECRET) {
      try { await fetch(HOLYOS_URL + BASE + '/public/' + req.params.token + '/visit' + (req.query.x === '0' ? '?test=1' : ''), { method: 'POST', headers: fwd(req), signal: AbortSignal.timeout(8000) }); }
      catch (e) { /* návštěvu neevidujeme, ale člověka na web pustíme */ }
    }
    // Token jde dál: track.js ho připojí ke všem událostem → v detailu partnera je vidět celý pohyb po webu
    res.redirect(302, '/?o=' + req.params.token + (req.query.x === '0' ? '&tst=1' : ''));
  });
  // Neviditelný obrázek v e-mailu (= pravděpodobně přečteno)
  const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  app.get('/o/:token([a-f0-9]{32})/p.gif', async (req, res) => {
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0' }).send(GIF);
    if (!LM_SECRET) return;
    try { await fetch(HOLYOS_URL + BASE + '/public/' + req.params.token + '/pixel', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, fwd(req)), body: JSON.stringify({ m: String(req.query.m || '').slice(0, 20) }), signal: AbortSignal.timeout(8000) }); } catch (e) { /* best-effort */ }
  });
  // Záznam pohybu myši / prstu z track.js
  app.post('/o/:token([a-f0-9]{32})/mv', express.json({ limit: '64kb' }), (req, res) => {
    res.status(204).end();
    if (!LM_SECRET) return;
    fetch(HOLYOS_URL + BASE + '/public/' + req.params.token + '/mv', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, fwd(req)), body: JSON.stringify(req.body || {}), signal: AbortSignal.timeout(10000) }).catch(() => {});
  });
  app.get('/admin/api/orlen/:id(\\d+)/zaznam/:view', requireAdmin, J((req) => hos('GET', '/' + req.params.id + '/zaznam/' + encodeURIComponent(req.params.view))));
  app.post('/admin/api/orlen/:id(\\d+)/skryt-relaci', requireAdmin, js, J((req) => hos('POST', '/' + req.params.id + '/skryt-relaci', req.body || {})));
  app.post('/admin/api/orlen/:id(\\d+)/smazat-navstevu', requireAdmin, js, J((req) => hos('POST', '/' + req.params.id + '/smazat-navstevu', req.body || {})));
  app.post('/admin/api/orlen/:id(\\d+)/stav', requireAdmin, js, J((req) => hos('POST', '/' + req.params.id + '/stav', req.body || {})));
  app.post('/admin/api/orlen/:id(\\d+)/kontakt', requireAdmin, J((req) => hos('POST', '/' + req.params.id + '/kontakt')));
  app.post('/admin/api/orlen/:id(\\d+)/krok-hotovo', requireAdmin, J((req) => hos('POST', '/' + req.params.id + '/krok-hotovo')));
  // Kontaktní osoby a historie komunikace u partnera
  app.post('/admin/api/orlen/:id(\\d+)/osoba', requireAdmin, js, J((req) => hos('POST', '/' + req.params.id + '/osoba', req.body || {})));
  app.post('/admin/api/orlen/:id(\\d+)/osoba/:oid/delete', requireAdmin, J((req) => hos('DELETE', '/' + req.params.id + '/osoba/' + encodeURIComponent(req.params.oid))));
  app.post('/admin/api/orlen/:id(\\d+)/komunikace', requireAdmin, js, J((req) => hos('POST', '/' + req.params.id + '/komunikace', Object.assign({}, req.body || {}, { kdo: (req.admin && (req.admin.name || req.admin.email)) || '' }))));
  app.post('/admin/api/orlen/:id(\\d+)/komunikace/:kid/delete', requireAdmin, J((req) => hos('DELETE', '/' + req.params.id + '/komunikace/' + encodeURIComponent(req.params.kid))));
  app.post('/admin/api/orlen/:id(\\d+)/delete', requireAdmin, J((req) => hos('DELETE', '/' + req.params.id)));
};

module.exports.PANEL = `<div class="mt-orl" style="display:none">
  <div class="mt-bar"><h2>🛢 Spolupráce Orlen</h2><span style="flex:1"></span><button class="btn sm orl-new">+ Nový partner</button></div>
  <p class="muted small" style="margin:-6px 0 14px">Partneři, kteří by prádlomaty koupili a zainvestovali. Best Series je vyrobí a dodá, Orlen poskytne místa. Seznam je jen pro vás — nic se odsud zákazníkovi neposílá.</p>
  <div class="orl-sum"></div>
  <div class="orl-fb card"></div>
  <div class="orl-edit card" style="display:none"></div>
  <div class="orl-list card"></div>
</div>`;

module.exports.CSS = `.orl-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.orl-grid .w2{grid-column:span 2}.orl-grid .w4{grid-column:span 4}@media(max-width:900px){.orl-grid{grid-template-columns:1fr 1fr}.orl-grid .w4{grid-column:span 2}}
.orl-edit label{display:block;font-size:12.5px;color:var(--text2);margin-bottom:3px}.orl-edit input,.orl-edit select,.orl-edit textarea{width:100%;box-sizing:border-box;background:var(--bg2,#0b1220);color:var(--text);border:1px solid var(--border2);border-radius:8px;padding:7px 9px;font:inherit}
.orl-tbl{width:100%;border-collapse:collapse}.orl-tbl th,.orl-tbl td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--border);font-size:13.5px;vertical-align:top}.orl-tbl td.a{white-space:nowrap}.orl-tbl td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.orl-st{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;font-weight:700;border:1px solid var(--border2);white-space:nowrap}
.orl-st.oslovit{color:#94a3b8}.orl-st.nedovolano{color:#fb923c;border-color:#fb923c66}.orl-st.osloven{color:#60a5fa;border-color:#60a5fa66}.orl-st.schuzka{color:#a78bfa;border-color:#a78bfa66}.orl-st.jedna{color:#fbbf24;border-color:#fbbf2466}.orl-st.dohodnuto{color:#22c55e;border-color:#22c55e66}.orl-st.odmitl{color:#f87171;border-color:#f8717166}
.orl-tbl tr.pryc td{opacity:.55}
.orl-kpi{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px}.orl-kpi div{flex:1;min-width:150px;border:1px solid var(--border);border-radius:10px;padding:9px 12px}
.orl-kpi b{display:block;font-size:19px;font-variant-numeric:tabular-nums}.orl-kpi span{font-size:12px;color:var(--text2)}
.orl-stale{color:#fbbf24}
.orl-fb{margin-bottom:12px}.orl-fb:empty{display:none}.orl-fbh{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.orl-fbh h3{margin:0;font-size:16px}
.orl-fbk{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}.orl-fbk div{flex:1;min-width:170px;border:1px solid var(--border);border-radius:10px;padding:9px 12px}
.orl-fbk b{display:block;font-size:22px;font-variant-numeric:tabular-nums}.orl-fbk span{font-size:12px;color:var(--text2)}.orl-fbk .pct{font-size:13px;color:var(--text2);font-weight:600}
.orl-fbk .bar{height:5px;border-radius:3px;background:var(--border);margin-top:7px;overflow:hidden}.orl-fbk .bar i{display:block;height:100%;background:#2f6df6}
.orl-fbf{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 8px}.orl-fbf button.on{border-color:#6fa0ff;color:#fff}
.orl-fbt{width:100%;border-collapse:collapse;font-size:13px}.orl-fbt th{text-align:left;font-size:11.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--text2);padding:6px 8px;border-bottom:1px solid var(--border)}
.orl-fbt td{padding:7px 8px;border-bottom:1px solid var(--border);vertical-align:top}.orl-fbt tr[data-orl-fbgo]{cursor:pointer}.orl-fbt tr[data-orl-fbgo]:hover{background:rgba(129,140,248,.08)}
.orl-fbt .y{color:#22c55e;font-weight:700}.orl-fbt .n{color:var(--text2)}.orl-fbt .w{color:#fbbf24;font-weight:700}
select.orl-stsel{background:transparent;cursor:pointer;font-family:inherit;padding:2px 4px;max-width:120px}
select.orl-stsel option{background:#1f2937;color:#e5e7eb}
.orl-krok b{font-weight:600}.orl-krok .t{font-size:12px;color:var(--text2);white-space:nowrap}.orl-krok.dnes .t{color:#fbbf24;font-weight:700}.orl-krok.po .t{color:#f87171;font-weight:700}.orl-krok button{margin-top:4px}
.orl-sp{background:var(--bg2,#0b1220);color:var(--text);border:1px solid var(--border2);border-radius:8px;padding:4px 6px;font:inherit;font-size:13px;max-width:130px}.orl-ws{border:1px solid var(--border);border-radius:8px;padding:8px 10px;margin-bottom:8px}.orl-ws summary{cursor:pointer;font-size:13.5px}.orl-wl{margin-top:8px;max-height:360px;overflow:auto;border-top:1px solid var(--border);padding-top:6px}.orl-wr{font-size:13px;padding:2px 0}.orl-ws.tst{opacity:.65;border-style:dashed}.orl-lr{cursor:pointer}.orl-lr:hover td{background:rgba(148,163,184,.07)}.orl-lr.open td{background:rgba(148,163,184,.1)}.orl-ar{color:var(--text2);display:inline-block;width:12px}
.orl-chip{display:inline-block;font-size:11.5px;border:1px solid var(--border2);border-radius:99px;padding:0 7px;color:var(--text2)}
.orl-det>td{background:rgba(148,163,184,.05);padding:12px 14px!important}.orl-det[hidden]{display:none}
.orl-d2{display:grid;grid-template-columns:1fr 1fr;gap:18px}@media(max-width:900px){.orl-d2{grid-template-columns:1fr}}
.orl-dh{display:flex;align-items:center;gap:10px;margin-bottom:8px}.orl-dh .btn{margin-left:auto}
.orl-os{border:1px solid var(--border);border-radius:8px;padding:8px 10px;margin-bottom:8px}.orl-os-a{margin-top:6px}
.orl-osf,.orl-kf{margin-bottom:8px}.orl-osf label,.orl-kf label{display:block;font-size:12.5px;color:var(--text2);margin-bottom:3px}
.orl-mail label{display:block;font-size:12.5px;color:var(--text2);margin-bottom:3px}.orl-mail .orl-grid{margin-bottom:0}
.orl-mail input,.orl-mail select,.orl-mail textarea,.orl-osf input,.orl-kf input,.orl-kf select,.orl-kf textarea{width:100%;box-sizing:border-box;background:var(--bg2,#0b1220);color:var(--text);border:1px solid var(--border2);border-radius:8px;padding:7px 9px;font:inherit}
.orl-tlbox{max-height:420px;overflow:auto}.orl-tl{border-left:3px solid #60a5fa;padding:4px 10px;margin-bottom:8px}.orl-tl.sys{border-left-color:var(--border2)}
.orl-tl-h{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:13px}.orl-tl-t{white-space:pre-wrap;font-size:13.5px;margin-top:2px}
`;

module.exports.JS = require('fs').readFileSync(require('path').join(__dirname, 'lm-orlen.client.js'), 'utf8');
