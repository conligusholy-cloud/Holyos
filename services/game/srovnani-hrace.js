// =============================================================================
// Srovnání uložené hry hráče se zábory
// =============================================================================
// Když hráči někdo přebere místa, jeho hra o tom neví, dokud si ji neotevře.
// Teprve pak porovná svoji síť se zábory, prádlomaty na cizích místech smaže
// a za každý si vrátí stroj na sklad (reconcileUnits v game.js).
//
// Tohle dělá TOTÉŽ na serveru, aby se na to nemuselo čekat. Záměrně to kopíruje
// pravidla hry, ne nějaká vlastní:
//   • prádlomat se maže jen tam, kde zábor DRŽÍ NĚKDO JINÝ. O místě, o kterém
//     evidence nic neví, se nerozhoduje — nechat stroj je vždycky menší zlo
//     než sebrat ho kvůli chybějícímu řádku.
//   • za smazaný prádlomat se vrací jeden stroj TÉHOŽ modelu na sklad.
//   • místo s náhrobkem (S.prodano) je výjimka: tam hráč o stroj opravdu přišel
//     (prodej, zabavení u soudu), takže se nevrací nic.
//
// Pouští se nanečisto a teprve pak ostro. Je to idempotentní: po srovnání
// nemá co dělat.
'use strict';

const TEXTY = require('./texty');

const MODELY = ['mini', 'flex', 'max'];
const zaklad = (id) => String(id || '').split('#')[0];

async function srovnej(prisma, { hrac, ostro }) {
  const id = parseInt(hrac, 10);
  if (!Number.isFinite(id) || id <= 0) return { chyba: 'Chybí hráč (?hrac=…).' };
  const h = await prisma.gamePlayer.findUnique({
    where: { id }, select: { id: true, nick: true, company: true, jazyk: true, state: true } });
  if (!h) return { chyba: 'Hráč #' + id + ' neexistuje.' };
  const st = (h.state && typeof h.state === 'object' && !Array.isArray(h.state)) ? h.state : null;
  if (!st) return { chyba: 'Hráč #' + id + ' nemá uloženou hru — není co srovnávat.' };
  const units = Array.isArray(st.units) ? st.units : [];
  const sklad = (st.stock && typeof st.stock === 'object') ? st.stock : {};
  const prodano = (st.prodano && typeof st.prodano === 'object') ? st.prodano : {};

  const spoty = Array.from(new Set(units.map((u) => zaklad(u && u.spotId)).filter(Boolean)));
  const claimy = spoty.length
    ? await prisma.gameSpotClaim.findMany({ where: { spot_id: { in: spoty } },
        select: { spot_id: true, player_id: true, nick: true } })
    : [];
  const drzi = new Map(claimy.map((c) => [c.spot_id, c]));

  const zustane = [];
  const ztracenaMista = new Set();
  const vraceno = {}; MODELY.forEach((m) => { vraceno[m] = 0; });
  let ztraceno = 0, nahrobku = 0, neznamych = 0, cizichModelu = 0;
  const komu = new Map();
  units.forEach((u) => {
    const sid = u && u.spotId;
    const c = drzi.get(zaklad(sid));
    if (!c) { neznamych++; zustane.push(u); return; }   // o místě nevíme — nesaháme
    if (c.player_id === id) { zustane.push(u); return; }
    ztraceno++;
    ztracenaMista.add(sid);
    komu.set(c.nick || ('#' + c.player_id), (komu.get(c.nick || ('#' + c.player_id)) || 0) + 1);
    if (prodano[sid]) { nahrobku++; return; }           // o stroj hráč opravdu přišel
    const model = u && u.eco && u.eco.model;
    if (MODELY.indexOf(model) < 0) { cizichModelu++; return; }
    vraceno[model]++;
  });

  const pred = {}; const po = {};
  MODELY.forEach((m) => {
    pred[m] = Math.max(0, Math.round(Number(sklad[m]) || 0));
    po[m] = pred[m] + vraceno[m];
  });
  const vysledek = { id: h.id, nick: h.nick, firma: h.company || null,
    pradlomatu_pred: units.length, pradlomatu_po: zustane.length,
    ztraceno, nahrobku, neznamych, cizichModelu, vraceno, pred, po,
    uveru_odpojit: Array.isArray(st.loans)
      ? st.loans.filter((l) => l && ztracenaMista.has(l.spotId)).length : 0,
    komu: Array.from(komu.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8),
    ostro: !!ostro };
  if (!ostro || !ztraceno) return Object.assign(vysledek, { ostro: !!ostro && !!ztraceno });

  // Úvěr vzatý na přípojky zůstává hráči i po ztrátě místa — splácí ho dál —
  // ale odpojí se od místa, které už není jeho. Dělá to i hra (osirelyUver);
  // kdyby to tady chybělo, zůstal by viset na cizím záboru a hra už by se
  // k němu nedostala, protože prádlomat tam nenajde.
  const jazyk = TEXTY.jazykHrace(h);
  const znacka = TEXTY.t('hra.misto_zruseno', null, jazyk);
  const dovetek = TEXTY.t('hra.misto_zruseno_2', null, jazyk);
  const pujcky = Array.isArray(st.loans) ? st.loans.map((l) => {
    if (!l || !ztracenaMista.has(l.spotId)) return l;
    const popis = String(l.popis || TEXTY.t('hra.uver_3', null, jazyk));
    return Object.assign({}, l, { spotId: null,
      popis: popis.indexOf(znacka) < 0 ? (popis + ' ' + dovetek) : popis });
  }) : st.loans;

  const novy = Object.assign({}, st, { units: zustane, stock: Object.assign({}, sklad) });
  if (Array.isArray(pujcky)) novy.loans = pujcky;
  MODELY.forEach((m) => { novy.stock[m] = po[m]; });
  await prisma.gamePlayer.update({ where: { id }, data: { state: novy } });
  return vysledek;
}

function tisk(v) {
  if (!v) return 'Nic.\n';
  if (v.chyba) {
    return v.chyba + '\n\nNanečisto:  GET  /api/game-admin/srovnat-hrace?hrac=21\n'
      + 'Doopravdy:  POST /api/game-admin/srovnat-hrace?hrac=21\n';
  }
  const r = [];
  r.push((v.ostro ? 'PROVEDENO' : 'NANEČISTO — nic se nezměnilo') + '\n');
  r.push('Hráč #' + v.id + ' ' + (v.firma || v.nick) + '\n\n');
  r.push('Prádlomatů v uložené hře:  ' + v.pradlomatu_pred + ' → ' + v.pradlomatu_po + '\n');
  r.push('Stojí na cizím záboru:     ' + v.ztraceno + '\n');
  if (v.nahrobku) r.push('  z toho prodaných/zabavených (stroj se nevrací): ' + v.nahrobku + '\n');
  if (v.cizichModelu) r.push('  z toho s neznámým modelem (stroj se nevrací): ' + v.cizichModelu + '\n');
  if (v.neznamych) r.push('Míst, o kterých evidence nic neví (necháno):  ' + v.neznamych + '\n');
  if (v.uveru_odpojit) r.push('Úvěrů na ta místa (odpojí se, splácí se dál): ' + v.uveru_odpojit + '\n');
  if (v.komu.length) {
    r.push('\nKomu to teď patří: ' + v.komu.map((x) => x[0] + ' ' + x[1] + '×').join(', ') + '\n');
  }
  r.push('\nmodel    sklad    vrátí se     bude\n');
  MODELY.forEach((m) => {
    r.push(m.padEnd(8) + String(v.pred[m]).padStart(5)
      + String(v.vraceno[m] ? '+' + v.vraceno[m] : '—').padStart(12)
      + String(v.po[m]).padStart(9) + '\n');
  });
  if (!v.ztraceno) r.push('\nNení co srovnávat — hra sedí se zábory.\n');
  else if (!v.ostro) r.push('\nAž to bude sedět, pošli totéž jako POST.\n');
  return r.join('');
}

module.exports = { srovnej, tisk, MODELY };
