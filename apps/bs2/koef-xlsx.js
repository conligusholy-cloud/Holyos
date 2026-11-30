// BS2 — Excel export tabulky Koeficient K (s živými vzorci, aby se s ní dalo dál pracovat)
const XLSX = require('xlsx');
function buildKoefWorkbook(curve, p) {
  const cell = (v, o = {}) => Object.assign({ t: typeof v === 'number' ? 'n' : 's', v }, o);
  const fx = (f, z) => ({ t: 'n', f, z });
  const ws = {};
  const set = (a, c) => { ws[a] = c; };
  set('A1', cell('Koeficient K: tabulka podle maximální měsíční výplaty'));
  set('A2', cell('Žlutá pole (B3–B7) měňte, tabulka se přepočítá. Plná výplata ze systému je součet provizí podporovatelů, kteří prošli kontrolou (účty v Kč), pro každé ø.'));
  const inp = [['A3', 'Mohu vyplácet maximálně měsíčně (Kč)', 'B3', p.cap, '#,##0'], ['A4', 'Referenční návštěvnost ø', 'B4', p.ref, '0.0'], ['A5', 'Plná výplata při referenčním ø (V = 1), Kč — ručně (prázdné = ze systému)', 'B5', p.s || '', '#,##0'], ['A6', 'Maximální roční % z podpory', 'B6', p.mx, '0.00'], ['A7', 'Minimální V (dnešní stav)', 'B7', p.min, '0.00']];
  inp.forEach(([la, l, ca, v, z]) => { set(la, cell(l)); set(ca, v === '' ? { t: 'z', z } : cell(Number(v), { z })); });
  set('A8', cell('Plná výplata při ref. ø ze systému (Kč)')); set('B8', fx('IFERROR(INDEX($C$13:$C$103,MATCH(ROUND($B$4,1),$A$13:$A$103,0)),0)', '#,##0'));
  set('A9', cell('Koeficient přepočtu ručního čísla')); set('B9', fx('IF(AND(N($B$5)>0,$B$8>0),$B$5/$B$8,1)', '0.0000'));
  set('A10', cell('V při referenčním ø (dopočtené)')); set('B10', fx('IF($B$8=0,0,MIN(1,ROUNDDOWN($B$3/($B$8*$B$9),4)))', '0.0000'));
  const H = ['ø', 'Základní %', 'Plná výplata ze systému (Kč)', 'Plná výplata při V = 1 (Kč)', 'V'];
  for (let k = 1; k <= 8; k++) H.push('Skutečné roční % k = ' + k);
  for (let k = 1; k <= 8; k++) H.push('Původně roční % k = ' + k);
  H.push('Maximální možná výplata (Kč)', 'Dnešních V min. z plné výplaty (Kč)');
  H.forEach((h, c) => set(XLSX.utils.encode_cell({ r: 11, c }), cell(h)));
  curve.forEach((c, i) => {
    const r = 12 + i, R = r + 1; // r = index řádku (0-based), R = Excel řádek
    const A = 'A' + R;
    set(A, cell(c.a, { z: '0.0' }));
    set('B' + R, fx(`IF(${A}<=2,0,MIN(18.6,ROUNDDOWN(${A},1)))`, '0.0'));
    set('C' + R, cell(c.S, { z: '#,##0' }));
    set('D' + R, fx(`C${R}*$B$9`, '#,##0'));
    set('E' + R, fx(`IF(D${R}=0,0,MIN($B$10,ROUNDDOWN($B$3/D${R},4)))`, '0.0000'));
    for (let k = 1; k <= 8; k++) {
      const sk = XLSX.utils.encode_col(4 + k), ok = XLSX.utils.encode_col(12 + k);
      set(sk + R, fx(`$E${R}*${ok}${R}`, '0.00'));
      set(ok + R, fx(`MIN(${k}*$B${R},$B$6)`, '0.00'));
    }
    set('V' + R, fx(`ROUNDDOWN(D${R}*E${R},0)`, '#,##0'));
    set('W' + R, fx(`ROUNDDOWN(D${R}*$B$7,0)`, '#,##0'));
  });
  ws['!ref'] = 'A1:W' + (12 + curve.length);
  ws['!cols'] = [{ wch: 14 }, { wch: 12 }, { wch: 22 }, { wch: 22 }, { wch: 10 }].concat(Array(16).fill({ wch: 14 })).concat([{ wch: 24 }, { wch: 28 }]);
  ws['!freeze'] = { xSplit: 2, ySplit: 12 };
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Koeficient K');
  return wb;
}

// Jen základní tabulka: ø, základní %, původní roční % pro k = 1–8 (bez V a bez výplaty), vzorce se stropem
function buildKoefBaseWorkbook(mx) {
  const XLSX2 = XLSX, ws = {};
  const str = (v) => ({ t: 's', v }), num = (v, z) => ({ t: 'n', v, z }), fx = (f, z) => ({ t: 'n', f, z });
  ws['A1'] = str('Tabulka koeficientu k: roční % z podpory (původní, V = 1)');
  ws['A2'] = str('Roční % = k × základní %, nejvýše strop v poli B3. Základní % = ø zaokrouhlené dolů na 0,1 (do ø 2,0 včetně 0).');
  ws['A3'] = str('Maximální roční % (strop)'); ws['B3'] = num(mx, '0.00');
  ws['A5'] = str('ø'); ws['B5'] = str('Základní %');
  for (let k = 1; k <= 8; k++) ws[XLSX2.utils.encode_cell({ r: 4, c: 1 + k })] = num(k, '"k = "0');
  for (let i = 0; i < 91; i++) {
    const R = 6 + i;
    ws['A' + R] = num(Math.round((1 + i / 10) * 10) / 10, '0.0');
    ws['B' + R] = fx(`IF(A${R}<=2,0,MIN(18.6,ROUNDDOWN(A${R},1)))`, '0.0');
    for (let k = 1; k <= 8; k++) { const c = XLSX2.utils.encode_col(1 + k); ws[c + R] = fx(`MIN(${c}$5*$B${R},$B$3)`, '0.00'); }
  }
  ws['!ref'] = 'A1:J96';
  ws['!cols'] = [{ wch: 10 }, { wch: 12 }].concat(Array(8).fill({ wch: 10 }));
  const wb = XLSX2.utils.book_new(); XLSX2.utils.book_append_sheet(wb, ws, 'Koeficient k');
  return wb;
}
module.exports = { buildKoefWorkbook, buildKoefBaseWorkbook };
