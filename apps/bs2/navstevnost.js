// Best Series 2.0 — Admin → Návštěvnost kiosků
// Průměrný počet zákazníků (praní) na kiosek a den po měsících. Data počítá HolyOS ze SIS
// (services/compounder/kiosk-visits.js): bere se jen praní, sušení se ignoruje.
// Hodnotu za měsíc lze jedním klikem uložit jako „Průměrnou návštěvnost“ do Výběrů.
'use strict';

module.exports = function mountNavstevnost(app, ctx) {
  const { q, requireAdmin, requireUser, wrap, V, log, holyosFetch, HOLYOS_URL } = ctx;
  const esc = V.esc;
  const MN = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];
  const MNG = ['ledna', 'února', 'března', 'dubna', 'května', 'června', 'července', 'srpna', 'září', 'října', 'listopadu', 'prosince'];
  const mOd = (ym) => MNG[Number(ym.slice(5, 7)) - 1] + ' ' + ym.slice(0, 4); // „od prosince 2026“
  const mName = (ym) => MN[Number(ym.slice(5, 7)) - 1] + ' ' + ym.slice(0, 4);
  const f2 = (v) => (v == null || !isFinite(v) ? '—' : Number(v).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const f0 = (v) => (v == null || !isFinite(v) ? '—' : Math.round(v).toLocaleString('cs-CZ'));
  // Pracuje se jen s daty od tohoto měsíce — starší měsíce se nikde nezobrazují (ani ve statistikách kiosků)
  const OD = '2026-12';
  const COUNTRY = { CZ: '🇨🇿 Česko', PL: '🇵🇱 Polsko', SK: '🇸🇰 Slovensko', IE: '🇮🇪 Irsko', ALL: 'Všechny země' };

  // Kiosky vyřazené z výpočtu (app_settings 'navstevnost_exclude' = JSON pole kódů). Ukládá se, co je
  // VYŘAZENÉ — nový kiosek tak do výpočtu přibude sám, dokud ho ručně neodškrtnete.
  const EX_KEY = 'navstevnost_exclude';
  async function getExclude() { try { const r = (await q('SELECT value FROM app_settings WHERE key=$1', [EX_KEY])).rows[0]; const a = r ? JSON.parse(r.value) : []; return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  async function setExclude(a) { await q('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [EX_KEY, JSON.stringify(a)]); }
  // Zobrazené země (záložky) — app_settings 'navstevnost_countries'
  const CO_KEY = 'navstevnost_countries', ALL_C = ['CZ', 'PL', 'SK', 'IE', 'ALL'];
  async function getCountries() { try { const r = (await q('SELECT value FROM app_settings WHERE key=$1', [CO_KEY])).rows[0]; const a = r ? JSON.parse(r.value) : null; return Array.isArray(a) && a.length ? a.filter((c) => ALL_C.includes(c)) : ALL_C.slice(); } catch (e) { return ALL_C.slice(); } }
  // ⚙ Nastavení: zobrazené země + kiosky ve výpočtu (všechny země najednou)
  app.post('/admin/navstevnost/nastaveni', requireAdmin, wrap(async (req, res) => {
    let cs = req.body.c || []; if (!Array.isArray(cs)) cs = [cs]; cs = cs.map(String).filter((c) => ALL_C.includes(c));
    if (!cs.length) cs = ['CZ'];
    await q('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [CO_KEY, JSON.stringify(cs)]);
    // shown = „kód:země,…“ (země kvůli souhrnu po zemích ve zprávě)
    const pairs = String(req.body.shown || '').split(',').map((x) => x.split(':')).filter((x) => /^[A-Za-z0-9_-]{1,32}$/.test(x[0]));
    const shown = pairs.map((x) => x[0]);
    let on = req.body.k || []; if (!Array.isArray(on)) on = [on]; on = new Set(on.map(String));
    const ex = new Set(await getExclude());
    shown.forEach((c) => { if (on.has(c)) ex.delete(c); else ex.add(c); });
    await setExclude([...ex]);
    await log(req.admin, 'navstevnost_nastaveni', { countries: cs, excluded: ex.size });
    const country = cs.includes(String(req.body.country)) ? String(req.body.country) : cs[0];
    res.redirect('/admin/navstevnost?ramp=' + encodeURIComponent(req.body.ramp || 0) + '&msg=' + encodeURIComponent('Nastavení uloženo — ve výpočtu ' + shown.filter((c) => on.has(c)).length + ' z ' + shown.length + ' kiosků.'));
  }));
  app.post('/admin/navstevnost/kiosky', requireAdmin, wrap(async (req, res) => {
    const country = /^(CZ|PL|SK|IE|ALL)$/.test(String(req.body.country || '')) ? String(req.body.country) : 'CZ';
    const shown = String(req.body.shown || '').split(',').filter((x) => /^[A-Za-z0-9_-]{1,32}$/.test(x)); // kiosky zobrazené ve formuláři
    let on = req.body.k || []; if (!Array.isArray(on)) on = [on]; on = new Set(on.map(String));
    const ex = new Set(await getExclude());
    shown.forEach((c) => { if (on.has(c)) ex.delete(c); else ex.add(c); }); // ostatní země se nemění
    await setExclude([...ex]);
    await log(req.admin, 'navstevnost_kiosky', { country, excluded: [...ex].length });
    res.redirect('/admin/navstevnost?country=' + country + '&ramp=' + encodeURIComponent(req.body.ramp || 0) + '&msg=' + encodeURIComponent('Výběr kiosků uložen — ve výpočtu ' + shown.filter((c) => on.has(c)).length + ' z ' + shown.length + '.') + '#kiosky');
  }));

  app.get('/admin/navstevnost', requireAdmin, wrap(async (req, res) => {
    // Jeden seznam kiosků bez rozlišení zemí — počítá se z toho, co je zaškrtnuté v ⚙
    const visible = ['ALL'], country = 'ALL';
    let allList = [];
    const ramp = Math.max(0, Math.min(6, parseInt(req.query.ramp, 10) || 0));
    let data = null, err = null;
    try {
      const ex = await getExclude();
      const r = await holyosFetch('GET', '/api/auth/bs2/kiosk-visits?from=' + OD + '&country=' + country + '&ramp=' + ramp + (ex.length ? '&exclude=' + encodeURIComponent(ex.join(',')) : ''), null, 20000);
      if (!r.ok) throw new Error('HolyOS ' + r.status);
      data = await r.json();
      // pro ⚙ nastavení: seznam kiosků všech zemí
      const ra = country === 'ALL' ? null : await holyosFetch('GET', '/api/auth/bs2/kiosk-visits?from=' + OD + '&country=ALL' + (ex.length ? '&exclude=' + encodeURIComponent(ex.join(',')) : ''), null, 20000);
      allList = ra && ra.ok ? ((await ra.json()).kioskList || []) : (data.kioskList || []);
    } catch (e) { err = e.message; }
    const periods = (await q('SELECT period, avg_visits FROM vybery_periods')).rows.reduce((o, x) => { o[x.period] = x.avg_visits; return o; }, {});
    const sel = /^\d{4}-\d{2}$/.test(String(req.query.m || '')) ? String(req.query.m) : null;
    res.send(page(req.admin, data, err, { country, ramp, sel, periods, visible, allList, msg: String(req.query.msg || '').slice(0, 200) }));
  }));

  // ── Uživatelská stránka /navstevnost (jen typ Stávající): aktuální měsíc + přehled měsíců, bez seznamu prádlomatů ──
  app.get('/navstevnost', wrap(requireUser), wrap(async (req, res) => {
    const s = req.user;
    if (!s || s.user_type !== 'standard') return res.status(404).send(V.errorPage('Stránka nenalezena', 'Tato stránka neexistuje.', '/'));
    let d = null;
    try {
      const ex = await getExclude();
      const r = await holyosFetch('GET', '/api/auth/bs2/kiosk-visits?from=' + OD + '&country=ALL&ramp=0' + (ex.length ? '&exclude=' + encodeURIComponent(ex.join(',')) : ''), null, 20000);
      if (r.ok) d = await r.json();
    } catch (e) { d = null; }
    const rows = d && d.months ? d.months.slice().reverse() : [];
    const cur = rows.find((r) => r.partial) || rows[0] || null;
    // sloupcový graf: průměrná návštěvnost po dnech aktuálního měsíce
    const denniGraf = (r) => {
      const dd = r && Array.isArray(r.daily) ? r.daily : [];
      const known = dd.filter((x) => x.avg != null);
      if (!known.length) return '<div class="card" style="margin-top:14px"><div class="small muted">Vývoj po dnech se připravuje — zobrazí se po nejbližší obnově dat.</div></div>';
      const mx = Math.max(1, ...known.map((x) => x.avg)) * 1.15, H = 170;
      const prum = r.avg;
      const bars = dd.map((x) => {
        const h = x.avg != null ? Math.max(2, x.avg / mx * H) : 0, dn = Number(x.day.slice(8, 10));
        const tip = dn + '. ' + Number(x.day.slice(5, 7)) + '.: ' + (x.avg != null ? f2(x.avg) + ' praní na prádlomat' + (x.today ? ' (dnešek, zatím neúplný)' : '') : 'bez dat');
        return `<div title="${esc(tip)}" style="flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%">
          <div class="small" style="font-size:10px;color:#9fb3c8;margin-bottom:3px;white-space:nowrap">${x.avg != null ? f2(x.avg).replace(/,(\d)\d$/, ',$1') : ''}</div>
          <div style="width:72%;max-width:26px;height:${h.toFixed(1)}px;border-radius:5px 5px 2px 2px;background:${x.today ? 'repeating-linear-gradient(135deg,rgba(79,209,255,.55) 0 4px,rgba(79,209,255,.25) 4px 8px)' : 'linear-gradient(180deg,#4fd1ff,#1e86e0)'}"></div></div>`;
      }).join('');
      const days = dd.map((x) => `<div style="flex:1;min-width:0;text-align:center;font-size:10px;color:${x.today ? '#4fd1ff' : '#7f93a8'}">${Number(x.day.slice(8, 10))}</div>`).join('');
      const line = prum != null ? `<div style="position:absolute;left:0;right:0;bottom:${(prum / mx * H).toFixed(1)}px;border-top:1px dashed rgba(255,255,255,.45)"><span class="small" style="position:absolute;right:0;top:-18px;font-size:11px;color:#cfe3f5;background:rgba(8,14,24,.8);padding:0 6px;border-radius:6px">Ø měsíce ${f2(prum)}</span></div>` : '';
      return `<div class="card" style="margin-top:14px">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:10px"><b>Vývoj po dnech · ${esc(mName(r.ym))}</b><span class="small muted">praní na prádlomat za den</span></div>
        <div style="overflow-x:auto"><div style="min-width:${Math.max(320, dd.length * 22)}px">
          <div style="position:relative;height:${H + 18}px;display:flex;align-items:flex-end;gap:3px;border-bottom:1px solid rgba(255,255,255,.12)">${line}${bars}</div>
          <div style="display:flex;gap:3px;margin-top:5px">${days}</div>
        </div></div></div>`;
    };
    // Splňuji podmínky? — podle stejných tabulek jako Výběry (ST, Expanze, VIP / VIP 2), bez částek
    let narokCard = '';
    try {
      const u = (await q(`SELECT s.id, s.mig_position, partner_support->>'std_currency' AS std_currency, partner_support->>'std_total' AS std_total,
        partner_support->>'std_expanze_all' AS std_expanze_all, partner_support->>'exp_invested' AS exp_invested, partner_support->>'position' AS legacy_position, partner_support->>'ov_exrate' AS ov_exrate, partner_support->>'ov_minvis' AS ov_minvis
        FROM supporters s WHERE s.id=$1`, [s.id])).rows[0];
      if (u && cur && cur.avg != null) {
        const p = V.provizeVyplaty(u, { avgVisits: cur.avg });
        const exV = Number(u.std_expanze_all != null ? u.std_expanze_all : u.exp_invested);
        const rows2 = [];
        if (Number(u.std_total) > 0) rows2.push(['ST podpora', 2.1, (p.st_rate || 0) > 0]);
        if (exV > 0) rows2.push(['Expanze', p.exp_min_visits, !!p.exp_ok]);
        if (exV > 0 && p.vip_pos) rows2.push(['VIP', p.vip_min_visits, !!p.vip_ok]);
        if (exV > 0 && p.vip2_pos) rows2.push(['VIP 2', p.vip2_min_visits, !!p.vip2_ok]);
        if (rows2.length) {
          const td = 'padding:9px 0;border-bottom:1px solid rgba(255,255,255,.08)';
          narokCard = `<div class="card" style="margin:0"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:6px"><b>Splňuji podmínky? · ${esc(mName(cur.ym))}</b></div>
            <table style="width:100%;border-collapse:collapse"><thead><tr><th style="text-align:left">Program</th><th style="text-align:right">Potřeba ø</th><th style="text-align:right">Nárok</th></tr></thead><tbody>
            ${rows2.map(([n, need, ok], i) => { const b = i < rows2.length - 1 ? td : 'padding:9px 0'; return `<tr><td style="${b}">${n}</td><td style="${b};text-align:right">${need != null ? f2(need) : '—'}</td><td style="${b};text-align:right;font-weight:700;color:${ok ? '#22c55e' : '#f87171'}">${ok ? '✓ ano' : '✗ ne'}</td></tr>`; }).join('')}
            </tbody></table>
            <div class="small muted" style="margin-top:8px">${cur.partial ? 'Průběžně podle návštěvnosti do dneška. Konečný stav platí po uzavření měsíce.' : 'Podle návštěvnosti za celý měsíc.'}</div></div>`;
        }
      }
    } catch (e) { narokCard = ''; }
    const body = `<div style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;margin:22px 0 16px"><div>
      <h2 style="display:flex;align-items:center;gap:8px;margin:0 0 6px">Návštěvnost prádlomatů</h2>
      <p class="muted" style="margin:0">Průměrný počet zákazníků (praní) na jeden prádlomat za den.</p></div>
      <div title="Stránka je v testovacím provozu — údaje i vzhled se ještě mohou měnit." style="transform:rotate(-6deg);border:2px dashed #fbbf24;color:#fbbf24;border-radius:10px;padding:6px 14px;text-align:center;line-height:1.15;background:rgba(251,191,36,.06);box-shadow:0 0 18px rgba(251,191,36,.12);margin-right:8px">
        <div style="font-weight:800;letter-spacing:.18em;font-size:15px">BETA VERZE</div><div style="font-size:11px;letter-spacing:.06em;opacity:.9">na stránce se ještě pracuje</div></div></div>
      ${!d ? '<div class="card">Data se právě připravují — zkuste to prosím za chvíli.</div>' : `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;align-items:stretch">
      <div class="card" style="margin:0;border-color:rgba(79,209,255,.45);display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;min-height:200px"><div class="small muted" style="text-transform:uppercase;letter-spacing:.08em">Aktuální měsíc${cur ? ' · ' + esc(mName(cur.ym)) : ''}</div>
        <div style="font-size:72px;font-weight:800;color:#4fd1ff;line-height:1;margin:14px 0 10px;text-shadow:0 0 28px rgba(79,209,255,.35)">${cur ? f2(cur.avg) : '—'}</div>
        <div class="small muted">praní na prádlomat a den${cur && cur.partial ? ' · do dneška (' + new Date().getDate() + '. den)' : ''}</div>
        ${d.updatedAt ? `<div class="small muted" style="margin-top:10px;opacity:.8">aktualizováno ${esc(new Date(d.updatedAt).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</div>` : ''}</div>
      ${narokCard}</div>
      ${denniGraf(cur)}
      <div class="card tbl-wrap" style="margin-top:14px"><table><thead><tr><th>Měsíc</th><th style="text-align:right">Ø praní / den</th></tr></thead><tbody>
        ${rows.map((r) => `<tr><td>${esc(mName(r.ym))}${r.partial ? ' <span class="badge invited">běží</span>' : ''}</td><td style="text-align:right"><b>${f2(r.avg)}</b></td></tr>`).join('')}
      </tbody></table></div>`}`;
    res.send(V.layout({ title: 'Návštěvnost', user: s.nick, nav: V.userNav(s), active: 'navst', help: null, body }));
  }));

  app.post('/admin/navstevnost/refresh', requireAdmin, wrap(async (req, res) => {
    try { await holyosFetch('POST', '/api/auth/bs2/kiosk-visits/refresh', {}, 15000); } catch (e) { /* zobrazí se stav */ }
    res.redirect('/admin/navstevnost?country=' + encodeURIComponent(req.body.country || 'CZ') + '&msg=' + encodeURIComponent('Obnova dat ze SIS běží na pozadí — za chvíli stránku obnovte.'));
  }));

  // Uložit průměr za měsíc do Výběrů (vybery_periods) — stejná tabulka jako ruční zadání ve Výběrech
  app.post('/admin/navstevnost/apply', requireAdmin, wrap(async (req, res) => {
    const period = String(req.body.period || ''), avg = Number(String(req.body.avg || '').replace(',', '.'));
    const back = '/admin/navstevnost?country=' + encodeURIComponent(req.body.country || 'CZ') + '&ramp=' + encodeURIComponent(req.body.ramp || 0);
    if (!/^\d{4}-\d{2}$/.test(period) || !isFinite(avg) || avg < 0 || avg > 1000) return res.redirect(back + '&msg=' + encodeURIComponent('Neplatná hodnota.'));
    const who = String((req.admin && (req.admin.email || req.admin.name || req.admin.username)) || 'admin').slice(0, 80);
    const v = Math.round(avg * 100) / 100;
    await q(`INSERT INTO vybery_periods (period, avg_visits, updated_by) VALUES ($1,$2,$3) ON CONFLICT (period) DO UPDATE SET avg_visits=EXCLUDED.avg_visits, updated_at=now(), updated_by=EXCLUDED.updated_by`, [period, v, who + ' (ze SIS)']);
    await log(req.admin, 'vybery_period', { period, avg: v, source: 'navstevnost-sis', country: req.body.country });
    res.redirect(back + '&msg=' + encodeURIComponent('Průměrná návštěvnost za ' + mName(period) + ' = ' + f2(v) + ' uložena do Výběrů.'));
  }));

  function page(admin, d, err, o) {
    const tabs = ''; const _unused = o.visible.map((c) => `<a class="btn ${c === o.country ? '' : 'sec'} sm" href="/admin/navstevnost?country=${c}&ramp=${o.ramp}">${COUNTRY[c]}${d && d.countries && d.countries[c] ? ' <span class="muted">(' + d.countries[c] + ')</span>' : ''}</a>`).join('');
    let body = `<h1 style="margin:0 0 6px">Návštěvnost kiosků</h1>
      <p class="muted" style="margin:0 0 14px">Průměrný počet zákazníků za den na jeden kiosek, po měsících. Zákazník = jedno praní (úspěšná transakce pračky); sušení se nepočítá. Data ze SIS (stejná jako Compounding v HolyOS).</p>
      ${o.msg ? `<div class="card" style="border-color:var(--ok);margin-bottom:12px">${esc(o.msg)}</div>` : ''}
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px">${tabs}
        <button type="button" class="btn sec sm" onclick="document.getElementById('nset').showModal()" title="Nastavení: zobrazené země a kiosky ve výpočtu" style="font-size:17px;padding:5px 11px">⚙</button>
        <form method="get" action="/admin/navstevnost" class="row" style="gap:6px;align-items:center;margin:0 0 0 auto"><input type="hidden" name="country" value="${esc(o.country)}">
          <label class="small muted" style="margin:0">Vynechat náběh nových kiosků</label>
          <select name="ramp" onchange="this.form.submit()" style="width:auto">${[0, 1, 2, 3, 6].map((n) => `<option value="${n}"${n === o.ramp ? ' selected' : ''}>${n ? 'první ' + n + ' měs.' : 'nevynechávat'}</option>`).join('')}</select></form>
        <form method="post" action="/admin/navstevnost/refresh" style="margin:0"><input type="hidden" name="country" value="${esc(o.country)}"><button class="btn sec sm" type="submit">↻ Obnovit ze SIS</button></form>
      </div>`;
    if (err) body += `<div class="card" style="border-color:var(--err)">Data z HolyOS se nepodařilo načíst: ${esc(err)}</div>`;
    else if (d.empty) body += `<div class="card">⏳ Data ze SIS se právě poprvé stahují (24 měsíců zpět, ${d.progress ? esc(d.progress.done + ' / ' + d.progress.total) + ' kiosků' : 'chvíli to potrvá'}). Obnovte stránku za pár minut.</div>`;
    else {
      const rows = d.months.slice().reverse();
      const full = rows.filter((r) => !r.partial && r.avg != null);
      const last = full[0], max = Math.max(1, ...rows.map((r) => r.avg || 0));
      const cur = rows.find((r) => r.partial); // běžící měsíc (do dneška)
      body += `<div class="row" style="gap:12px;flex-wrap:wrap;margin-bottom:12px">
        <div class="card" style="flex:1;min-width:200px;border-color:rgba(79,209,255,.45)"><div class="small muted">Aktuální měsíc${cur ? ' · ' + mName(cur.ym) : ''}</div><div style="font-size:30px;font-weight:800;color:#4fd1ff">${cur ? f2(cur.avg) : '—'}</div><div class="small muted">praní na kiosek a den · ${cur ? f0(cur.active) + ' kiosků · do dneška (' + new Date().getDate() + '. den)' : 'zatím bez dat'}</div></div>
        <div class="card" style="flex:1;min-width:200px"><div class="small muted">Poslední celý měsíc${last ? ' · ' + mName(last.ym) : ''}</div><div style="font-size:30px;font-weight:800;color:#5eead4">${last ? f2(last.avg) : '—'}</div><div class="small muted">praní na kiosek a den · ${last ? f0(last.active) + ' kiosků' : ''}</div></div>
        <div class="card" style="flex:1;min-width:200px"><div class="small muted">Průměr od ${esc(mOd(OD))}</div><div style="font-size:30px;font-weight:800">${(() => { const w = rows.reduce((s, r) => s + r.washes, 0), dd = rows.reduce((s, r) => s + r.opDays, 0); return dd ? f2(w / dd) : '—'; })()}</div><div class="small muted">vážený počtem provozních dní · včetně běžícího měsíce</div></div>
        <div class="card" style="flex:1;min-width:200px"><div class="small muted">Kiosků ve výpočtu</div><div style="font-size:30px;font-weight:800">${f0(d.kioskCount)}${d.excluded ? ' <span class="small muted" style="font-size:13px;font-weight:600">· vyřazeno ' + f0(d.excluded) + '</span>' : ''}</div><div class="small"><a href="#" onclick="document.getElementById('nset').showModal();return false">⚙ Vybrat kiosky</a></div><div class="small muted">aktualizováno ${d.updatedAt ? esc(new Date(d.updatedAt).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague' })) : '—'}${d.refreshing ? ' · obnovuje se…' : ''}</div></div></div>`;
      // graf
      body += `<div class="card" style="margin-bottom:12px"><div style="font-weight:700;margin-bottom:8px">Praní na kiosek a den</div><div style="display:flex;align-items:flex-end;gap:4px;height:170px">${d.months.map((r) => `<div title="${esc(mName(r.ym))}: ${f2(r.avg)}${r.partial ? ' (rozpracovaný měsíc)' : ''}" style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%"><div class="small" style="font-size:10px;margin-bottom:2px">${r.avg != null ? f2(r.avg).replace(/,(\d)\d$/, ',$1') : ''}</div><div style="width:100%;border-radius:4px 4px 0 0;background:${r.partial ? 'rgba(79,209,255,.35)' : 'linear-gradient(180deg,#4fd1ff,#1e86e0)'};height:${((r.avg || 0) / max * 100).toFixed(1)}%"></div></div>`).join('')}</div>
        <div style="display:flex;gap:4px;margin-top:4px">${d.months.map((r) => `<div class="small muted" style="flex:1;text-align:center;font-size:10px">${r.ym.slice(5)}/${r.ym.slice(2, 4)}</div>`).join('')}</div></div>`;
      // tabulka měsíců
      body += `<div class="card tbl-wrap"><table><thead><tr><th>Měsíc</th><th style="text-align:right">Kiosků v provozu</th><th style="text-align:right">Praní celkem</th><th style="text-align:right">Provozní dny</th><th style="text-align:right">Ø praní / kiosek / den</th><th></th></tr></thead><tbody>
        ${rows.map((r, ri) => { const saved = o.periods[r.ym]; const prev = rows[ri + 1]; const pm = {}; if (prev) prev.kiosks.forEach((k) => { pm[k.code] = k.perDay; });
          const mx = Math.max(0.01, ...r.kiosks.map((k) => k.perDay || 0));
          // rozbalovací seznam prádlomatů daného měsíce (klik na měsíc)
          const det = `<tr class="mdet" data-m="${r.ym}" style="display:${o.sel === r.ym ? 'table-row' : 'none'}"><td colspan="6" style="padding:4px 0 14px;background:rgba(79,209,255,.04)">
            <div style="display:flex;align-items:center;gap:10px;padding:8px 10px"><b>Prádlomaty — ${esc(mName(r.ym))}</b><span class="small muted">${f0(r.kiosks.length)} kiosků · seřazeno podle průměru za den</span>
              <input type="search" placeholder="Hledat…" oninput="var v=this.value.toLowerCase();this.closest('td').querySelectorAll('tr[data-q]').forEach(function(x){x.style.display=x.getAttribute('data-q').indexOf(v)>=0?'':'none'})" style="margin-left:auto;width:200px"></div>
            <table style="width:100%"><thead><tr><th>#</th><th>Lokalita</th><th style="text-align:right">Dní v provozu</th><th style="text-align:right">Praní</th><th style="text-align:right">Ø za den</th><th style="width:160px"></th><th style="text-align:right">${prev ? 'Ø ' + esc(mName(prev.ym)) : 'Předchozí měsíc'}</th></tr></thead><tbody>
            ${r.kiosks.map((k, i) => { const p0 = pm[k.code]; const dlt = p0 != null ? k.perDay - p0 : null;
              return `<tr data-q="${esc((k.code + ' ' + (k.label || '') + ' ' + (k.company || '')).toLowerCase())}"><td class="small muted">${i + 1}</td><td>${esc(k.label || k.code)}</td>
                <td style="text-align:right">${f0(k.days)}</td><td style="text-align:right">${f0(k.washes)}</td><td style="text-align:right"><b>${f2(k.perDay)}</b></td>
                <td><div style="height:8px;border-radius:4px;background:rgba(79,209,255,.12)"><div style="height:8px;border-radius:4px;width:${((k.perDay || 0) / mx * 100).toFixed(1)}%;background:linear-gradient(90deg,#1e86e0,#4fd1ff)"></div></div></td>
                <td style="text-align:right;white-space:nowrap">${p0 != null ? f2(p0) + ' <span style="color:' + (dlt >= 0 ? '#22c55e' : '#f87171') + '">' + (dlt >= 0 ? '▲' : '▼') + '</span>' : '<span class="muted">—</span>'}</td></tr>`; }).join('')}
            </tbody></table></td></tr>`;
          return `<tr${o.sel === r.ym ? ' style="background:rgba(79,209,255,.08)"' : ''}><td><a href="/admin/navstevnost?country=${o.country}&ramp=${o.ramp}&m=${r.ym}" onclick="var d=document.querySelector('tr.mdet[data-m=&quot;${r.ym}&quot;]');if(d){d.style.display=d.style.display==='none'?'table-row':'none';return false}">▸ ${esc(mName(r.ym))}</a>${r.partial ? ' <span class="badge invited">běží</span>' : ''}</td>
          <td style="text-align:right">${f0(r.active)}</td><td style="text-align:right">${f0(r.washes)}</td><td style="text-align:right">${f0(r.opDays)}</td><td style="text-align:right"><b>${f2(r.avg)}</b></td>          <td>${r.avg != null && !r.partial ? `<form method="post" action="/admin/navstevnost/apply" style="margin:0" onsubmit="return confirm('Uložit průměrnou návštěvnost ${esc(f2(r.avg))} za ${esc(mName(r.ym))} do Výběrů? Podle ní se počítají výplaty.')"><input type="hidden" name="period" value="${r.ym}"><input type="hidden" name="avg" value="${Math.round(r.avg * 100) / 100}"><input type="hidden" name="country" value="${esc(o.country)}"><input type="hidden" name="ramp" value="${o.ramp}"><button class="btn sec sm" type="submit">→ do Výběrů</button></form>` : ''}</td></tr>` + det; }).join('')}
        </tbody></table></div>`;
      body += `<p class="small muted" style="margin-top:10px">Ø praní / kiosek / den = praní všech kiosků ÷ součet dnů, kdy byly v provozu (kiosek se počítá od první transakce; u starších kiosků od začátku sledování). Zobrazují se jen data od ${esc(mOd(OD))}. Rozpracovaný měsíc se počítá do dneška. Data se obnovují automaticky každých 6 hodin.</p>`;
    }
    // ⚙ dialog nastavení
    const AL = o.allList || [], byC = {};
    AL.forEach((k) => { (byC[k.country] = byC[k.country] || []).push(k); });
    body += `<dialog id="nset" style="max-width:920px;width:96vw;background:var(--card,#0d1424);color:inherit;border:1px solid var(--border);border-radius:16px;padding:0">
      <form method="post" action="/admin/navstevnost/nastaveni" style="margin:0"><input type="hidden" name="country" value="${esc(o.country)}"><input type="hidden" name="ramp" value="${o.ramp}"><input type="hidden" name="shown" value="${esc(AL.map((k) => k.code + ':' + (k.country || '??')).join(','))}">
      <div style="display:flex;align-items:center;gap:10px;padding:16px 18px;border-bottom:1px solid var(--border)"><b style="font-size:17px">⚙ Kiosky ve výpočtu</b><span id="nsel" style="margin-left:auto;padding:6px 14px;border-radius:999px;background:rgba(79,209,255,.14);border:1px solid rgba(79,209,255,.45);font-weight:700;font-size:14px">Vybráno <b style="color:#4fd1ff">${AL.filter((k) => k.included).length}</b> z ${AL.length}</span><button type="button" class="btn sec sm" onclick="this.closest('dialog').close()">✕</button></div>
      <div style="padding:14px 18px;max-height:70vh;overflow:auto">
        <div class="row" style="gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><span class="small muted">Zaškrtnuté kiosky se počítají do průměru; nové kiosky se přidávají automaticky.</span>
          <input type="search" placeholder="Hledat kód / lokalitu…" oninput="var v=this.value.toLowerCase();document.querySelectorAll('#nset tr[data-q]').forEach(function(r){r.style.display=r.getAttribute('data-q').indexOf(v)>=0?'':'none'})" style="margin-left:auto;width:220px"></div>
        <div style="margin:4px 0 6px;display:flex;align-items:center;gap:8px"><span class="muted small">${AL.length} kiosků · zaškrtnuto ${AL.filter((k) => k.included).length}</span>
            <button type="button" class="btn sec sm" onclick="document.querySelectorAll('#nset input[name=k]').forEach(function(x){x.checked=true})">vše</button>
            <button type="button" class="btn sec sm" onclick="document.querySelectorAll('#nset input[name=k]').forEach(function(x){x.checked=false})">nic</button>
</div>
          <div class="tbl-wrap"><table><thead><tr><th style="width:30px"></th><th>Kiosek</th><th>Lokalita</th><th>Provozovatel</th><th style="text-align:right">Praní od ${esc(OD.slice(5) + '/' + OD.slice(0, 4))}</th><th style="text-align:right">Ø/den od ${esc(OD.slice(5) + '/' + OD.slice(0, 4))}</th></tr></thead><tbody>
          ${AL.map((k) => `<tr data-q="${esc((k.code + ' ' + (k.label || '') + ' ' + (k.company || '')).toLowerCase())}"><td><input type="checkbox" name="k" value="${esc(k.code)}" data-inc="${k.incubator ? 1 : 0}"${k.included ? ' checked' : ''} style="width:17px;height:17px;margin:0"></td>
            <td><b>${esc(k.code)}</b>${k.noTx ? ' <span class="badge blocked">bez transakcí</span>' : ''}</td><td class="small">${esc(k.label || '')}</td><td class="small muted">${esc(k.company || '')}</td><td style="text-align:right">${f0(k.w12)}</td><td style="text-align:right"><b>${f2(k.avg3)}</b></td></tr>`).join('')}
          </tbody></table></div>
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end;padding:12px 18px;border-top:1px solid var(--border)"><button type="button" class="btn sec" onclick="this.closest('dialog').close()">Zrušit</button><button class="btn" type="submit">Uložit a přepočítat</button></div>
      </form></dialog>
      <style>#nset::backdrop{background:rgba(2,6,14,.7)}</style>
      <script>(function(){var d=document.getElementById('nset');if(!d)return;var upd=function(){var a=d.querySelectorAll('input[name=k]'),n=0;a.forEach(function(x){if(x.checked)n++});d.querySelector('#nsel').innerHTML='Vybráno <b style="color:#4fd1ff">'+n+'</b> z '+a.length;};
        d.addEventListener('change',upd);d.addEventListener('click',function(e){if(e.target.closest('button'))setTimeout(upd,0)});})();<\/script>`;
    return V.adminLayout('Návštěvnost kiosků', 'visit', admin, body, HOLYOS_URL);
  }
};
