// =============================================================================
// Ruční oprava skladu hráče
// =============================================================================
// Sklad (volné, nepostavené stroje) žije v uložené hře hráče, ne na serveru.
// Když se rozejde se skutečností, nejde ho spravit ničím jiným než sáhnutím
// do toho uloženého stavu — a to se nesmí dělat naslepo.
//
// Odtud se dá sklad jen POSUNOUT o zadaná čísla, nikdy přepsat: kdo opravuje,
// musí vědět, o kolik se spletlo, ne kolik tam má být. Záporné zůstatky se
// nedělají, pod nulu se sklad nedostane.
//
// Nejdřív nanečisto (ostro: false) a teprve pak doopravdy.
'use strict';

const MODELY = ['mini', 'flex', 'max'];

function stavHrace(h) {
  const st = (h && h.state && typeof h.state === 'object' && !Array.isArray(h.state))
    ? h.state : null;
  return st;
}

async function oprava(prisma, { hrac, zmeny, ostro }) {
  const id = parseInt(hrac, 10);
  if (!Number.isFinite(id) || id <= 0) return { chyba: 'Chybí hráč (?hrac=…).' };
  const z = {};
  MODELY.forEach((m) => {
    const v = Math.round(Number((zmeny || {})[m]) || 0);
    if (v) z[m] = v;
  });
  const h = await prisma.gamePlayer.findUnique({
    where: { id }, select: { id: true, nick: true, company: true, state: true, state_rev: true } });
  if (!h) return { chyba: 'Hráč #' + id + ' neexistuje.' };
  const st = stavHrace(h);
  if (!st) return { chyba: 'Hráč #' + id + ' nemá uloženou hru — není co opravovat.' };
  const sklad = (st.stock && typeof st.stock === 'object') ? st.stock : {};
  const pred = {}; const po = {};
  MODELY.forEach((m) => {
    pred[m] = Math.max(0, Math.round(Number(sklad[m]) || 0));
    po[m] = Math.max(0, pred[m] + (z[m] || 0));
  });
  // Pod nulu to nejde: když hráč tolik strojů skladem nemá, srazí se na nulu
  // a je to vidět v odpovědi. Lepší než záporný sklad, se kterým si hra neporadí.
  const nedosahlo = {};
  MODELY.forEach((m) => {
    const chtel = pred[m] + (z[m] || 0);
    if (chtel < 0) nedosahlo[m] = -chtel;
  });
  // Bez jediné změny je to jen nahlédnutí do skladu — po opravě se jím ověří,
  // že čísla sedí. Nic se nemění ani při ostrém volání: není co posunout.
  const nahled = !Object.keys(z).length;
  const vysledek = { id: h.id, nick: h.nick, firma: h.company || null,
    zmeny: z, pred, po, nedosahlo, nahled, ostro: !!ostro && !nahled };
  if (nahled || !ostro) return vysledek;
  const novy = Object.assign({}, st, { stock: Object.assign({}, sklad) });
  MODELY.forEach((m) => { novy.stock[m] = po[m]; });
  // Verze stavu se MUSÍ zvednout. Jinak hráčova otevřená hra uloží svůj starý
  // stav se stejnou verzí, server v tom nevidí konflikt a opravu tiše přepíše
  // (přesně tak se oprava „neodečetla“). Se zvednutou verzí dostane hra 409,
  // převezme opravený stav ze serveru a jede dál s ním.
  // Zápis je podmíněný verzí, kterou jsme četli — kdyby hra uložila mezi
  // čtením a zápisem, oprava se neprovede a je potřeba ji pustit znovu.
  const rev = Number(h.state_rev || 0);
  const r = await prisma.gamePlayer.updateMany({
    where: { id, state_rev: rev },
    data: { state: novy, state_rev: rev + 1, state_at: new Date() } });
  if (!r.count) return { chyba: 'Hráč #' + id + ' si hru právě uložil — nic se nezměnilo, pusť opravu znovu.' };
  vysledek.rev = rev + 1;
  return vysledek;
}

function tisk(v) {
  if (!v) return 'Nic.\n';
  if (v.chyba) {
    return v.chyba + '\n\nUkázat sklad:  GET  /api/game-admin/sklad-hraci?hrac=2\n'
      + 'Nanečisto:     GET  /api/game-admin/sklad-hraci?hrac=2&max=-10\n'
      + 'Doopravdy:     POST /api/game-admin/sklad-hraci?hrac=2&max=-10\n';
  }
  const r = [];
  r.push((v.nahled ? 'SKLAD HRÁČE — jen náhled'
    : v.ostro ? 'PROVEDENO' : 'NANEČISTO — nic se nezměnilo') + '\n');
  r.push('Hráč #' + v.id + ' ' + (v.firma || v.nick) + '\n\n');
  r.push('model    bylo    změna     bude\n');
  MODELY.forEach((m) => {
    const zm = v.zmeny[m] || 0;
    r.push(m.padEnd(8) + String(v.pred[m]).padStart(4)
      + String(zm > 0 ? '+' + zm : (zm || '—')).padStart(9)
      + String(v.po[m]).padStart(9) + '\n');
  });
  const chybi = Object.keys(v.nedosahlo || {});
  if (chybi.length) {
    r.push('\nPozor: tolik strojů skladem nemá, sraženo na nulu — ');
    r.push(chybi.map((m) => m + ' o ' + v.nedosahlo[m]).join(', ') + '.\n');
  }
  if (!v.ostro && !v.nahled) r.push('\nAž to bude sedět, pošli totéž jako POST.\n');
  return r.join('');
}

module.exports = { oprava, tisk, MODELY };
