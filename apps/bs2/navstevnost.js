// Best Series 2.0 — Admin → Návštěvnost kiosků
// Průměrný počet zákazníků (praní) na kiosek a den po měsících. Data počítá HolyOS ze SIS
// (services/compounder/kiosk-visits.js): bere se jen praní, sušení se ignoruje.
// Hodnotu za měsíc lze jedním klikem uložit jako „Průměrnou návštěvnost“ do Výběrů.
'use strict';

module.exports = function mountNavstevnost(app, ctx) {
  const { q, requireAdmin, wrap, V, log, holyosFetch, HOLYOS_URL } = ctx;
  const esc = V.esc;
  const MN = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];
  const mName = (ym) => MN[Number(ym.slice(5, 7)) - 1] + ' ' + ym.slice(0, 4);
  const f2 = (v) => (v == null || !isFinite(v) ? '—' : Number(v).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const f0 = (v) => (v == null || !isFinite(v) ? '—' : Math.round(v).toLocaleString('cs-CZ'));
  const COUNTRY = { CZ: '🇨🇿 Česko', PL: '🇵🇱 Polsko', SK: '🇸🇰 Slovensko', IE: '🇮🇪 Irsko', ALL: 'Všechny země' };

  // Kiosky vyřazené z výpočtu (app_settings 'navstevnost_exclude' = JSON pole kódů). Ukládá se, co je
  // VYŘAZENÉ — nový kiosek tak do výpočtu přibude sám, dokud ho ručně neodškrtnete.
  const EX_KEY = 'navstevnost_exclude';
  async function getExclude() { try { const r = (await q('SELECT value FROM app_settings WHERE key=$1', [EX_KEY])).rows[0]; const a = r ? JSON.parse(r.value) : []; return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  async function setExclude(a) { await q('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [EX_KEY, JSON.stringify(a)]); }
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
    const country = /^(CZ|PL|SK|IE|ALL)$/.test(String(req.query.country || '')) ? String(req.query.country) : 'CZ';
    const ramp = Math.max(0, Math.min(6, parseInt(req.query.ramp, 10) || 0));
    let data = null, err = null;
    try {
      const ex = await getExclude();
      const r = await holyosFetch('GET', '/api/auth/bs2/kiosk-visits?country=' + country + '&ramp=' + ramp + (ex.length ? '&exclude=' + encodeURIComponent(ex.join(',')) : ''), null, 20000);
      if (!r.ok) throw new Error('HolyOS ' + r.status);
      data = await r.json();
    } catch (e) { err = e.message; }
    const periods = (await q('SELECT period, avg_visits FROM vybery_periods')).rows.reduce((o, x) => { o[x.period] = x.avg_visits; return o; }, {});
    const sel = /^\d{4}-\d{2}$/.test(String(req.query.m || '')) ? String(req.query.m) : null;
    res.send(page(req.admin, data, err, { country, ramp, sel, periods, msg: String(req.query.msg || '').slice(0, 200) }));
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
    const tabs = ['CZ', 'PL', 'SK', 'IE', 'ALL'].map((c) => `<a class="btn ${c === o.country ? '' : 'sec'} sm" href="/admin/navstevnost?country=${c}&ramp=${o.ramp}">${COUNTRY[c]}${d && d.countries && d.countries[c] ? ' <span class="muted">(' + d.countries[c] + ')</span>' : ''}</a>`).join('');
    let body = `<h1 style="margin:0 0 6px">Návštěvnost kiosků</h1>
      <p class="muted" style="margin:0 0 14px">Průměrný počet zákazníků za den na jeden kiosek, po měsících. Zákazník = jedno praní (úspěšná transakce pračky); sušení se nepočítá. Data ze SIS (stejná jako Compounding v HolyOS).</p>
      ${o.msg ? `<div class="card" style="border-color:var(--ok);margin-bottom:12px">${esc(o.msg)}</div>` : ''}
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px">${tabs}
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
      body += `<div class="row" style="gap:12px;flex-wrap:wrap;margin-bottom:12px">
        <div class="card" style="flex:1;min-width:200px"><div class="small muted">Poslední celý měsíc${last ? ' · ' + mName(last.ym) : ''}</div><div style="font-size:30px;font-weight:800;color:#5eead4">${last ? f2(last.avg) : '—'}</div><div class="small muted">praní na kiosek a den · ${last ? f0(last.active) + ' kiosků' : ''}</div></div>
        <div class="card" style="flex:1;min-width:200px"><div class="small muted">Průměr 12 celých měsíců</div><div style="font-size:30px;font-weight:800">${(() => { const a = full.slice(0, 12); const w = a.reduce((s, r) => s + r.washes, 0), dd = a.reduce((s, r) => s + r.opDays, 0); return dd ? f2(w / dd) : '—'; })()}</div><div class="small muted">vážený počtem provozních dní</div></div>
        <div class="card" style="flex:1;min-width:200px"><div class="small muted">Kiosků ve výpočtu</div><div style="font-size:30px;font-weight:800">${f0(d.kioskCount)}${d.excluded ? ' <span class="small muted" style="font-size:13px;font-weight:600">· vyřazeno ' + f0(d.excluded) + '</span>' : ''}</div><div class="small"><a href="#kiosky">Vybrat kiosky ↓</a></div><div class="small muted">aktualizováno ${d.updatedAt ? esc(new Date(d.updatedAt).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague' })) : '—'}${d.refreshing ? ' · obnovuje se…' : ''}</div></div></div>`;
      // graf
      body += `<div class="card" style="margin-bottom:12px"><div style="font-weight:700;margin-bottom:8px">Praní na kiosek a den</div><div style="display:flex;align-items:flex-end;gap:4px;height:170px">${d.months.map((r) => `<div title="${esc(mName(r.ym))}: ${f2(r.avg)}${r.partial ? ' (rozpracovaný měsíc)' : ''}" style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%"><div class="small" style="font-size:10px;margin-bottom:2px">${r.avg != null ? f2(r.avg).replace(/,(\d)\d$/, ',$1') : ''}</div><div style="width:100%;border-radius:4px 4px 0 0;background:${r.partial ? 'rgba(79,209,255,.35)' : 'linear-gradient(180deg,#4fd1ff,#1e86e0)'};height:${((r.avg || 0) / max * 100).toFixed(1)}%"></div></div>`).join('')}</div>
        <div style="display:flex;gap:4px;margin-top:4px">${d.months.map((r) => `<div class="small muted" style="flex:1;text-align:center;font-size:10px">${r.ym.slice(5)}/${r.ym.slice(2, 4)}</div>`).join('')}</div></div>`;
      // tabulka měsíců
      body += `<div class="card tbl-wrap"><table><thead><tr><th>Měsíc</th><th style="text-align:right">Kiosků v provozu</th><th style="text-align:right">Praní celkem</th><th style="text-align:right">Provozní dny</th><th style="text-align:right">Ø praní / kiosek / den</th><th style="text-align:right">Síť celkem / den</th><th>Výběry (uložená ø)</th><th></th></tr></thead><tbody>
        ${rows.map((r) => { const saved = o.periods[r.ym]; return `<tr${o.sel === r.ym ? ' style="background:rgba(79,209,255,.08)"' : ''}><td><a href="/admin/navstevnost?country=${o.country}&ramp=${o.ramp}&m=${r.ym}">${esc(mName(r.ym))}</a>${r.partial ? ' <span class="badge invited">běží</span>' : ''}</td>
          <td style="text-align:right">${f0(r.active)}</td><td style="text-align:right">${f0(r.washes)}</td><td style="text-align:right">${f0(r.opDays)}</td><td style="text-align:right"><b>${f2(r.avg)}</b></td><td style="text-align:right">${f2(r.networkPerDay)}</td>
          <td>${saved != null ? f2(Number(saved)) : '<span class="muted">—</span>'}</td>
          <td>${r.avg != null && !r.partial ? `<form method="post" action="/admin/navstevnost/apply" style="margin:0" onsubmit="return confirm('Uložit průměrnou návštěvnost ${esc(f2(r.avg))} za ${esc(mName(r.ym))} do Výběrů? Podle ní se počítají výplaty.')"><input type="hidden" name="period" value="${r.ym}"><input type="hidden" name="avg" value="${Math.round(r.avg * 100) / 100}"><input type="hidden" name="country" value="${esc(o.country)}"><input type="hidden" name="ramp" value="${o.ramp}"><button class="btn sec sm" type="submit">→ do Výběrů</button></form>` : ''}</td></tr>`; }).join('')}
        </tbody></table></div>`;
      // detail měsíce po kioscích
      const sm = o.sel ? d.months.find((r) => r.ym === o.sel) : null;
      if (sm) body += `<div class="card tbl-wrap" style="margin-top:12px"><div style="font-weight:700;margin-bottom:8px">Kiosky — ${esc(mName(sm.ym))}</div><table><thead><tr><th>Kiosek</th><th>Lokalita</th><th>Provozovatel</th><th style="text-align:right">Dní v provozu</th><th style="text-align:right">Praní</th><th style="text-align:right">Ø za den</th></tr></thead><tbody>
        ${sm.kiosks.map((k) => `<tr><td><b>${esc(k.code)}</b>${k.incubator ? ' <span class="badge invited">inkubátor</span>' : ''}</td><td class="small">${esc(k.label || '')}</td><td class="small muted">${esc(k.company || '')}</td><td style="text-align:right">${f0(k.days)}</td><td style="text-align:right">${f0(k.washes)}</td><td style="text-align:right"><b>${f2(k.perDay)}</b></td></tr>`).join('')}</tbody></table></div>`;
      // výběr kiosků
      const KL = d.kioskList || [];
      body += `<div class="card" id="kiosky" style="margin-top:12px"><div class="row" style="gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><div style="font-weight:700">Kiosky ve výpočtu — ${esc(COUNTRY[o.country])}</div>
          <span class="small muted">Zaškrtnuté kiosky se počítají do průměru. Nové kiosky se přidají automaticky.</span>
          <span style="margin-left:auto"></span><button type="button" class="btn sec sm" onclick="document.querySelectorAll('#kf input[name=k]').forEach(function(x){x.checked=true})">Vybrat vše</button>
          <button type="button" class="btn sec sm" onclick="document.querySelectorAll('#kf input[name=k]').forEach(function(x){x.checked=false})">Zrušit vše</button>
          <button type="button" class="btn sec sm" onclick="document.querySelectorAll('#kf tr[data-inc]').forEach(function(r){var c=r.querySelector('input[name=k]');if(c)c.checked=r.getAttribute('data-inc')!=='1'})" title="Odškrtne kiosky v inkubátoru (nové, v náběhu)">Bez inkubátoru</button></div>
        <form method="post" action="/admin/navstevnost/kiosky" id="kf" style="margin:0"><input type="hidden" name="country" value="${esc(o.country)}"><input type="hidden" name="ramp" value="${o.ramp}"><input type="hidden" name="shown" value="${esc(KL.map((k) => k.code).join(','))}">
        <div class="tbl-wrap"><table><thead><tr><th style="width:34px"></th><th>Kiosek</th><th>Lokalita</th><th>Provozovatel</th><th>V provozu od</th><th style="text-align:right">Praní za 12 měs.</th><th style="text-align:right">Ø/den (3 měs.)</th></tr></thead><tbody>
        ${KL.map((k) => `<tr data-inc="${k.incubator ? 1 : 0}"${k.included ? '' : ' style="opacity:.5"'}><td><input type="checkbox" name="k" value="${esc(k.code)}"${k.included ? ' checked' : ''} style="width:18px;height:18px;margin:0"></td>
          <td><b>${esc(k.code)}</b>${k.incubator ? ' <span class="badge invited">inkubátor</span>' : ''}${k.noTx ? ' <span class="badge blocked">bez transakcí</span>' : ''}</td><td class="small">${esc(k.label || '')}</td><td class="small muted">${esc(k.company || '')}</td>
          <td class="small">${k.firstDay ? esc(new Date(k.firstDay).toLocaleDateString('cs-CZ')) : (k.before ? 'před ' + esc(new Date(d.cutoff).toLocaleDateString('cs-CZ')) : '—')}</td>
          <td style="text-align:right">${f0(k.w12)}</td><td style="text-align:right"><b>${f2(k.avg3)}</b></td></tr>`).join('')}
        </tbody></table></div>
        <div style="margin-top:10px"><button class="btn" type="submit">Uložit výběr a přepočítat</button></div></form></div>`;
      body += `<p class="small muted" style="margin-top:10px">Ø praní / kiosek / den = praní všech kiosků ÷ součet dnů, kdy byly v provozu (kiosek se počítá od první transakce; u starších kiosků od začátku sledování ${esc(d.cutoff)}). Rozpracovaný měsíc se počítá do dneška. Data se obnovují automaticky každých 6 hodin.</p>`;
    }
    return V.adminLayout('Návštěvnost kiosků', 'visit', admin, body, HOLYOS_URL);
  }
};
