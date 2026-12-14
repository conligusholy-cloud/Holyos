// HolyOS — Návštěvnost kiosků: průměrný počet praní za den po měsících (data SIS)
// =============================================================================
// Zákazník = jedno praní. Sušení se nepočítá (často navazuje na praní téhož zákazníka).
// Bere se jen transakce typu „Washer“ se stavem „Successful“.
//
// SIS dává transakce jen stránkovaně od nejnovějších, proto se počty drží v cache
// (AppSetting kiosk_visits_v1) po kioscích a měsících a obnovují se inkrementálně:
// stáhne se jen to, co přibylo od posledního běhu. První běh jde 24 měsíců zpět.
//
// Datum transakce SIS posílá jako místní čas bez zóny (…T11:28:00.000Z znamená 11:28
// u nás), proto se den bere přímo z textu (prvních 10 znaků), bez převodu časových zón.
'use strict';

const { getSetting, setSetting } = require('../settings');

const KEY = 'kiosk_visits_v1';
const HISTORY_MONTHS = 24;
const CONCURRENCY = 3;
const PAGE = 200;

let running = null; // probíhající obnova (Promise) — souběžně jen jedna
let progress = { done: 0, total: 0, started: null, current: null };

const ymOf = (d) => d.slice(0, 7);
function pragueToday() {
  const s = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Prague' }); // „2026-12-10 15:24:00“
  return s.slice(0, 10);
}
function cutoffDay() {
  const t = pragueToday(); let y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7)) - HISTORY_MONTHS + 1;
  while (m < 1) { m += 12; y--; }
  return y + '-' + String(m).padStart(2, '0') + '-01';
}
// Země kiosku: podle přípony kódu (00003CZ), jinak podle měny (nové kódy jako 2TAP, 92HN přípona nemají)
function country(code, currency, label) {
  const m = /(CZ|PL|SK|IE)$/.exec(String(code || '').toUpperCase()); if (m) return m[1];
  const c = String(currency || '').toUpperCase();
  if (c === 'CZK') return 'CZ';
  if (c === 'PLN') return 'PL';
  if (c === 'EUR') return /irsk|ireland|limerick|dublin|cork/i.test(String(label || '')) ? 'IE' : 'SK';
  return '??';
}

async function sisFetch(url) {
  const apiKey = process.env.SIS_KIOSK_API_KEY;
  if (!apiKey) throw new Error('SIS API není nakonfigurováno (SIS_KIOSK_API_KEY).');
  const c = new AbortController(); const to = setTimeout(() => c.abort(), 15000);
  try {
    const r = await fetch(url, { headers: { 'X-API-Key': apiKey, Accept: 'application/json' }, signal: c.signal });
    if (!r.ok) throw new Error('SIS ' + r.status);
    return await r.json();
  } finally { clearTimeout(to); }
}
const listUrl = () => process.env.SIS_KIOSK_API_URL || 'https://sis-test.infinitygrid.cloud/api/public/kiosk-values';
const txUrl = () => (process.env.SIS_KIOSK_TX_API_URL || listUrl().replace(/kiosk-values\/?$/, 'kiosk-transactions')).replace(/\/$/, '');

async function loadState() {
  const s = await getSetting(KEY, { type: 'json', defaultValue: null }).catch(() => null);
  return s && typeof s === 'object' && s.kiosks ? s : { v: 1, cutoff: cutoffDay(), kiosks: {}, updatedAt: null };
}
async function saveState(st) { await setSetting(KEY, st, { type: 'json', description: 'Návštěvnost kiosků — počty praní po měsících (SIS)' }); }

// Obnoví jeden kiosek: stáhne transakce novější než poslední zpracovaná a přičte praní do měsíců.
async function refreshKiosk(st, k) {
  const code = k.code;
  const e = st.kiosks[code] || { months: {}, lastTs: null, lastIds: [], firstDay: null, before: false };
  Object.assign(e, { label: k.label || e.label || code, company: k.companyName || e.company || null, currency: k.currency || e.currency || null, inIncubator: !!k.inIncubator });
  e.country = country(code, e.currency, e.label);
  const stopTs = e.lastTs; const seen = new Set(e.lastIds || []);
  let offset = 0, newestTs = null, newestIds = [], oldestDay = null, reachedEnd = false, total = 0;
  for (let pages = 0; pages < 500; pages++) {
    const p = await sisFetch(txUrl() + '/' + encodeURIComponent(code) + '?limit=' + PAGE + '&offset=' + offset);
    const txs = Array.isArray(p.transactions) ? p.transactions : [];
    if (typeof p.total === 'number') total = p.total;
    if (!txs.length) { reachedEnd = true; break; }
    let stop = false;
    for (const t of txs) {
      const ts = String(t.datetime || ''); if (ts.length < 10) continue;
      if (stopTs && (ts < stopTs || (ts === stopTs && seen.has(t.id)))) { stop = true; break; }
      if (!newestTs || ts > newestTs) { newestTs = ts; newestIds = [t.id]; } else if (ts === newestTs) newestIds.push(t.id);
      const day = ts.slice(0, 10);
      if (!stopTs && day < st.cutoff) { stop = true; e.before = true; break; } // první běh: dál než 24 měsíců nejdeme
      oldestDay = day;
      if (String(t.status) === 'Successful' && String(t.type) === 'Washer') { const ym = ymOf(day); e.months[ym] = (e.months[ym] || 0) + 1; e.days = e.days || {}; e.days[day] = (e.days[day] || 0) + 1; }
    }
    if (stop) break;
    offset += txs.length;
    if (total && offset >= total) { reachedEnd = true; break; }
  }
  if (!stopTs) { // první běh: začátek provozu = nejstarší transakce (pokud historie skončila před 24 měsíci)
    e.firstDay = reachedEnd && !e.before ? oldestDay : null;
  }
  if (newestTs) { e.lastTs = newestTs; e.lastIds = newestIds.slice(0, 50); }
  // Praní po dnech (pro denní graf): drží se od začátku minulého měsíce. Kiosek, který je ještě nemá, je jednou dotáhne.
  const dFrom = prevMonthStart();
  if (!e.daysSince || e.daysSince > dFrom) {
    const days = {};
    for (let off = 0, pg = 0; pg < 200; pg++) {
      const p = await sisFetch(txUrl() + '/' + encodeURIComponent(code) + '?limit=' + PAGE + '&offset=' + off);
      const txs = Array.isArray(p.transactions) ? p.transactions : []; if (!txs.length) break;
      let stop = false;
      for (const t of txs) { const day = String(t.datetime || '').slice(0, 10); if (day.length < 10) continue; if (day < dFrom) { stop = true; break; }
        if (String(t.status) === 'Successful' && String(t.type) === 'Washer') days[day] = (days[day] || 0) + 1; }
      if (stop) break; off += txs.length; if (typeof p.total === 'number' && off >= p.total) break;
    }
    e.days = days; e.daysSince = dFrom;
  }
  if (e.days) Object.keys(e.days).forEach((d) => { if (d < dFrom) delete e.days[d]; });
  e.checkedAt = new Date().toISOString();
  st.kiosks[code] = e;
}

function prevMonthStart() { const t = pragueToday(); let y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7)) - 1; if (m < 1) { m = 12; y--; } return y + '-' + String(m).padStart(2, '0') + '-01'; }

async function refreshAll() {
  if (running) return running;
  running = (async () => {
    const st = await loadState();
    const list = await sisFetch(listUrl());
    const kiosks = (Array.isArray(list.kiosks) ? list.kiosks : []).filter((k) => k && k.code);
    // Stejný seznam strojů jako záložka Compounding: i ty mimo výstup SIS (ruční, nájemní smlouvy, nastavení lokalit)
    try { (await require('../../routes/compounder.routes')._extraKiosks(kiosks)).forEach((k) => kiosks.push(k)); } catch (e) { console.warn('[kiosk-visits] stroje mimo SIS:', e.message); }
    progress = { done: 0, total: kiosks.length, started: new Date().toISOString(), current: null, errors: 0 };
    let i = 0;
    const worker = async () => {
      while (i < kiosks.length) {
        const k = kiosks[i++]; progress.current = k.code;
        try { await refreshKiosk(st, k); } catch (e) { progress.errors++; console.warn('[kiosk-visits]', k.code, e.message); }
        progress.done++;
        if (progress.done % 10 === 0) await saveState(st).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    st.updatedAt = new Date().toISOString();
    await saveState(st);
    progress.current = null;
    return st;
  })().finally(() => { running = null; });
  return running;
}

// Report: po měsících průměr praní na kiosek a den.
// opts.country: 'CZ' | 'PL' | 'SK' | 'IE' | 'ALL'; opts.ramp: vynechat prvních N měsíců provozu kiosku
function report(st, opts) {
  opts = opts || {};
  const cc = String(opts.country || 'CZ').toUpperCase(), ramp = Math.max(0, Number(opts.ramp) || 0);
  const today = pragueToday(), cut = st.cutoff || cutoffDay();
  const months = []; let y = Number(cut.slice(0, 4)), m = Number(cut.slice(5, 7));
  const from = /^\d{4}-\d{2}$/.test(String(opts.from || '')) ? String(opts.from) : null; // zobrazovat jen měsíce od (starší se neukazují)
  while (true) { const ym = y + '-' + String(m).padStart(2, '0'); if (ym > today.slice(0, 7)) break; if (!from || ym >= from) months.push(ym); m++; if (m > 12) { m = 1; y++; } }
  const dim = (ym) => new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
  const ex = new Set((opts.exclude || []).map(String)); // kiosky ručně vyřazené z výpočtu
  const all = Object.entries(st.kiosks || {}).map(([code, e]) => Object.assign({ code }, e, { country: country(code, e.currency, e.label) })).filter((e) => cc === 'ALL' || e.country === cc);
  const kiosks = all.filter((e) => !ex.has(e.code));
  const monthIdx = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
  const rows = months.map((ym) => {
    const mStart = ym + '-01', mEnd = ym + '-' + String(dim(ym)).padStart(2, '0');
    const end = mEnd < today ? mEnd : today;
    let washes = 0, opDays = 0, active = 0; const per = [];
    kiosks.forEach((e) => {
      // začátek provozu = první transakce; u kiosků starších než sledování jeho začátek.
      // Kiosek bez jediné transakce (nový, ještě nespuštěný) se nepočítá — jinak by průměr ředil nulami.
      const first = e.firstDay || (e.before ? cut : null);
      if (!first || first > end) return;
      if (ramp && e.firstDay && monthIdx(ymOf(e.firstDay), ym) < ramp) return; // náběh nového kiosku
      const start = first > mStart ? first : mStart;
      const days = Math.round((new Date(end) - new Date(start)) / 864e5) + 1;
      if (days <= 0) return;
      const w = (e.months || {})[ym] || 0;
      washes += w; opDays += days; active++;
      per.push({ code: e.code, label: e.label, company: e.company, days, washes: w, perDay: w / days, incubator: !!e.inIncubator });
    });
    const daysInMonth = Math.round((new Date(end) - new Date(mStart)) / 864e5) + 1;
    let daily = null;
    if (end !== mEnd) { // běžící měsíc: průměr praní na kiosek po jednotlivých dnech
      daily = [];
      for (let d = new Date(mStart + 'T00:00:00Z'); ; d.setUTCDate(d.getUTCDate() + 1)) {
        const ds = d.toISOString().slice(0, 10); if (ds > end) break;
        let dw = 0, dk = 0, known = true;
        kiosks.forEach((e) => { const first = e.firstDay || (e.before ? cut : null); if (!first || first > ds) return; if (ramp && e.firstDay && monthIdx(ymOf(e.firstDay), ym) < ramp) return;
          if (!e.days || !e.daysSince || e.daysSince > ds) { known = false; return; } dk++; dw += e.days[ds] || 0; });
        daily.push({ day: ds, washes: dw, active: dk, avg: known && dk ? dw / dk : null, today: ds === today });
      }
    }
    return { ym, partial: end !== mEnd, daily, active, washes, opDays, avg: opDays > 0 ? washes / opDays : null, networkPerDay: daysInMonth > 0 ? washes / daysInMonth : null, kiosks: per.sort((a, b) => b.perDay - a.perDay) };
  });
  const countries = {}; Object.entries(st.kiosks || {}).forEach(([code, e]) => { const c = country(code, e.currency, e.label); countries[c] = (countries[c] || 0) + 1; });
  // Seznam všech kiosků země (i vyřazených) pro zaškrtávání: praní za posledních 12 a 3 měsíce
  const last = from ? months : months.slice(-13, -1), last3 = from ? months : months.slice(-4, -1);
  const kioskList = all.map((e) => {
    const w12 = last.reduce((a, ym) => a + ((e.months || {})[ym] || 0), 0), w3 = last3.reduce((a, ym) => a + ((e.months || {})[ym] || 0), 0);
    const first = e.firstDay || (e.before ? cut : null);
    let d3 = 0; if (first && last3.length) { const s3 = last3[0] + '-01', e3m = last3[last3.length - 1] + '-' + String(dim(last3[last3.length - 1])).padStart(2, '0'), e3 = e3m < today ? e3m : today; const a = first > s3 ? first : s3; d3 = a > e3 ? 0 : Math.round((new Date(e3) - new Date(a)) / 864e5) + 1; }
    return { code: e.code, label: e.label, company: e.company, country: e.country, firstDay: e.firstDay, before: !!e.before, incubator: !!e.inIncubator, noTx: !first, w12, avg3: d3 > 0 ? w3 / d3 : null, included: !ex.has(e.code) };
  }).sort((a, b) => a.code.localeCompare(b.code));
  return { country: cc, ramp, cutoff: cut, updatedAt: st.updatedAt, kioskCount: kiosks.length, excluded: all.length - kiosks.length, countries, months: rows, kioskList };
}

async function getReport(opts) {
  const st = await loadState();
  const stale = !st.updatedAt || (Date.now() - new Date(st.updatedAt).getTime()) > INTERVAL_MS;
  if (stale && !running) refreshAll().catch((e) => console.warn('[kiosk-visits] obnova:', e.message)); // na pozadí
  return Object.assign(report(st, opts), { refreshing: !!running, progress: running ? progress : null, empty: !Object.keys(st.kiosks || {}).length });
}

// Průběžná obnova každých 15 minut (stahuje se jen to, co přibylo). Vypnutí: KIOSK_VISITS_INTERVAL_MIN=0
const INTERVAL_MS = Math.max(5, Number(process.env.KIOSK_VISITS_INTERVAL_MIN || 15)) * 60e3;
let timer = null;
function start() {
  if (timer || process.env.KIOSK_VISITS_INTERVAL_MIN === '0') return;
  const tick = () => { if (!running) refreshAll().catch((e) => console.warn('[kiosk-visits] obnova:', e.message)); };
  setTimeout(tick, 60e3); // minutu po startu serveru
  timer = setInterval(tick, INTERVAL_MS);
}

// Seznam strojů (stejný jako Compounding, včetně strojů mimo SIS) — kód, lokalita, provozovatel, země
async function kioskList() {
  const st = await loadState();
  return Object.entries(st.kiosks || {}).map(([code, e]) => ({ code, label: e.label || '', company: e.company || '', country: country(code, e.currency, e.label) }));
}

module.exports = { start, kioskList, refreshAll, getReport, report, isRunning: () => !!running, progress: () => progress };
