// Proč hráči zmizely půjčky, když v jeho firmě seděl fond.
//
// Podíl ve firmě může držet FOND. Ten nemá investor_id — má fond_id. Cesta
// /trade/finance si z podílů skládala seznam protistran výrazem
//
//     e.investor_id === ja ? e.firma_id : e.investor_id
//
// a u řádku, kde protistranou byl fond, z toho vyšlo null. To spadlo do
// dotazu na hráče, Prisma na tom shodila CELOU cestu — a hra si z neúspěchu
// udělala prázdné finance. Hráči tím zmizely i BĚŽÍCÍ PŮJČKY: karta,
// tlačítko na splacení, všechno, a bez jediné hlášky. Vypadalo to, že žádné
// půjčky nemá, ne že se je nepovedlo načíst.
//
// Je to táž past jako u knihy akcionářů: držitel může být hráč NEBO fond a
// kde se s tím nepočítá, tam to spadne.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
function telo(zdroj, jmeno) {
  const i = zdroj.indexOf('function ' + jmeno + '(');
  if (i < 0) throw new Error('funkce ' + jmeno + ' v souboru není');
  let h = 0;
  for (let j = zdroj.indexOf('{', i); j < zdroj.length; j++) {
    if (zdroj[j] === '{') h++;
    else if (zdroj[j] === '}') { h--; if (!h) return zdroj.slice(i, j + 1); }
  }
  throw new Error('konec se nenašel');
}
const rt = fs.readFileSync(path.join(KOREN, 'routes/game-trade.routes.js'), 'utf8');
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const TEXTY = require('../services/game/texty');
const fin = rt.slice(rt.indexOf("router.get('/trade/finance'"),
  rt.indexOf("// POST /trade/pujcka/:id/splatit"));

// Seznam protistran přesně tak, jak ho skládá cesta — vytažený ze zdroje,
// ne opsaný.
function protistrany(podily, ja) {
  const radek = /const protistrany = podily\n?[\s\S]*?;\n/.exec(fin)[0];
  // const se ve vm nestane vlastností kontextu — výsledek si proto necháme
  // přiřadit do připravené proměnné.
  const c = { podily, ja, Array, Set, ven: null };
  vm.createContext(c);
  vm.runInContext(radek + '\nven = protistrany;', c);
  return c.ven;
}

(async () => {
  const JA = 42;
  // Dva podíly v MÉ firmě: jeden drží hráč, druhý fond.
  const podily = [
    { id: 1, investor_id: 9, fond_id: null, firma_id: JA, podil: 0.1 },
    { id: 2, investor_id: null, fond_id: 3, firma_id: JA, podil: 0.5 },
  ];
  const p = protistrany(podily, JA);
  ok('do dotazu na hráče se nedostane prázdné id', p.indexOf(null) < 0 && p.indexOf(undefined) < 0,
    '— ' + JSON.stringify(p) + '; Prisma by na null shodila celou cestu');
  ok('a hráč mezi protistranami zůstane', p.indexOf(9) >= 0, '— ' + JSON.stringify(p));

  // Fond musí být v odpovědi poznat a musí mít jméno.
  ok('jména fondů se dotahují', /const fondyId = podily\.map\(\(e\) => e\.fond_id\)\.filter\(\(x\) => x != null\)/.test(fin));
  ok('a u řádku se místo prázdna ukáže název fondu',
    /e\.fond_id != null \? \(fondNazvy\.get\(e\.fond_id\)/.test(fin));
  ok('že jde o fond, pozná i hra', /fond_id: e\.fond_id == null \? null : e\.fond_id/.test(fin));

  // ── A druhá půlka: neúspěch se nesmí tvářit jako prázdno ──────────────────
  const load = telo(hra, 'loadFinance');
  ok('neúspěšné načtení se označí jako chyba',
    (load.match(/chyba: true/g) || []).length === 2,
    '— i když server odpoví nesmyslem, i když spojení spadne');
  const karta = telo(hra, 'financeHtml');
  ok('a karta to řekne nahlas', /f\.chyba/.test(karta) && /hra\.pujcky_nenacteno/.test(karta),
    '— mlčení hráč přečte jako „nic tu nemám"');
  const hlaska = TEXTY.t('hra.pujcky_nenacteno', {}, 'cs');
  ok('hláška nelže, že půjčky zmizely', /nezmizely/.test(hlaska), '— ' + hlaska);

  // Prázdná karta v Bance nesmí tvrdit „nic nemáš", dokud se to teprve načítá.
  const bank = telo(hra, 'paintBank');
  ok('dokud se to načítá, Banka netvrdí, že nic nemáš',
    /tx\(FINANCE \? 'hra\.pujcky_zadne' : 'hra\.nacitam_4'\)/.test(bank));

  ['hra.pujcky_nenacteno', 'hra.pujcky_zadne'].forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
