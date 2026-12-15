// Co z prádlomatu se ukládá a co se dopočítá.
//
// Hráč Petulak s.r.o. osm dní vůbec neuložil hru: jeho stav přerostl strop.
// Jeden prádlomat ho stál 474 B a z toho 205 B byla čísla, která si hra
// přepočítá z ničeho každou vteřinu — tržba, náklady, návratnost, poptávka.
//
// Ukládat se proto přestala. Tři z nich ale musely zůstat: zisk, chod a vliv
// události nečte hra, ale SERVER — dohled a strop si podle nich ověřují, jestli
// to, co hra tvrdí, sedí s tím, co si spočítali sami. Kdyby zmizela, porovnával
// by dohled svoje číslo s nulou a každý hráč by mu vyšel jako podezřelý.
//
// Čemu se tu brání:
//   • ukládá se jen to, co se spočítat nedá, plus to, co čte server,
//   • žádné pole prádlomatu kromě eco se cestou neztratí,
//   • stav v PAMĚTI se ořezáním nesmí změnit (hra z něj kreslí hlavičku),
//   • na server jde totéž co do prohlížeče, i se značkou za města,
//   • a po načtení nesmí zet prázdno, než doběhne první přepočet.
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
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
// Všechno, co na serveru může sahat na eco. Seznam se nebere ručně, ale ze
// složky — jinak by nový soubor pojistku tiše obešel.
const SERVER = []
  .concat(fs.readdirSync(path.join(KOREN, 'services/game'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join(KOREN, 'services/game', f)))
  .concat(fs.readdirSync(path.join(KOREN, 'routes'))
    .filter((f) => /^game-.*\.js$/.test(f))
    .map((f) => path.join(KOREN, 'routes', f)))
  .map((f) => ({ jmeno: path.basename(f), zdroj: fs.readFileSync(f, 'utf8') }));

// Skutečná funkce ze hry i se seznamem polí, který k ní patří.
const c = { JSON: JSON, Math: Math, Object: Object, Array: Array };
vm.createContext(c);
vm.runInContext(hra.match(/var ECO_DRZET = \[[\s\S]*?\];/)[0], c);
vm.runInContext(telo(hra, 'stavKUlozeni'), c);

function stroj(i) {
  return { spotId: 's' + i, name: 'Benzínka', kind: 'fuel', lat: 50.16, lon: 16.27,
    score: 100, areaId: 'rychnov', builtAt: 1794868615614, vady: 10,
    vadyMs: 41832970.14746094,
    eco: { chod: 1, conn: 4000, cost: 89427, rent: 5600, model: 'max', podil: 1,
      energy: 34293, invest: 2043313, perday: 38.4, profit: 233480, servis: 49534,
      install: 4000, machine: 2039313, payback: 0.7133147753280467, revenue: 322907,
      udalost: 1.2, kapacita: 20, poptavka: 20, ziskPlny: 238711, udalostNaklady: 1.18 } };
}
const S = { cash: 97483121, units: [stroj(1), stroj(2)], areas: { praha: { spots: [1] } },
  stock: { max: 101 }, loans: [{ zbyva: 5 }] };

// ── 1. Co zůstane a co zmizí ────────────────────────────────────────────────
{
  c.S = S;
  const ven = vm.runInContext('stavKUlozeni(S)', c);
  const e = ven.units[0].eco;
  ['model', 'podil', 'rent', 'invest', 'machine', 'install', 'conn'].forEach((k) =>
    ok('zůstane ' + k + ' (spočítat se nedá)', e[k] !== undefined));
  ['profit', 'chod', 'udalost'].forEach((k) =>
    ok('zůstane ' + k + ' (čte ho server)', e[k] !== undefined));
  ['revenue', 'cost', 'energy', 'servis', 'perday', 'poptavka', 'kapacita',
    'payback', 'ziskPlny', 'udalostNaklady'].forEach((k) =>
    ok('zmizí ' + k + ' (dopočítá se)', e[k] === undefined));
}

// ── 2. Nic jiného se cestou neztratí ────────────────────────────────────────
{
  const ven = vm.runInContext('stavKUlozeni(S)', c);
  const u = ven.units[0], p = S.units[0];
  Object.keys(p).filter((k) => k !== 'eco' && k !== 'vadyMs')
    .forEach((k) => ok('prádlomat si nechá ' + k, JSON.stringify(u[k]) === JSON.stringify(p[k])));
  ok('prostoj se zaokrouhlí na celé ms', u.vadyMs === 41832970, String(u.vadyMs));
  Object.keys(S).filter((k) => k !== 'units')
    .forEach((k) => ok('stav si nechá ' + k, ven[k] === S[k]));
  ok('a prádlomatů je pořád stejně', ven.units.length === S.units.length);
}

// ── 3. Stav v paměti se ořezáním nesmí změnit ───────────────────────────────
// Hra z něj kreslí hlavičku i panely. Kdyby se ořezal on sám, zmizela by
// hráči tržba z obrazovky.
{
  const pred = JSON.stringify(S);
  vm.runInContext('stavKUlozeni(S)', c);
  ok('původní stav zůstal nedotčený', JSON.stringify(S) === pred);
  ok('a pořád má všech 20 čísel', Object.keys(S.units[0].eco).length === 20,
    String(Object.keys(S.units[0].eco).length));
}

// ── 4. Kolik se tím ušetří ──────────────────────────────────────────────────
{
  const ven = vm.runInContext('stavKUlozeni(S)', c);
  const pred = JSON.stringify(S.units[0]).length;
  const po = JSON.stringify(ven.units[0]).length;
  console.log('\n      prádlomat: ' + pred + ' B → ' + po + ' B ('
    + Math.round((1 - po / pred) * 100) + ' % míň)\n');
  ok('prádlomat je aspoň o třetinu menší', po < pred * 0.7, pred + ' → ' + po);
}

// ── 5. Ukládá i posílá se ořezaný stav ──────────────────────────────────────
{
  const tSave = telo(hra, 'save');
  ok('do prohlížeče se ukládá ořezaný stav',
    /JSON\.stringify\(stavKUlozeni\(S\)\)/.test(tSave), tSave.slice(0, 120));
  const tSync = telo(hra, 'syncState');
  ok('na server se posílá ořezaný stav', /var posilam = stavKUlozeni\(S\)/.test(tSync));
  ok('a značka za města se pořád posílá', /posilam\.areas = AREAS_ZNACKA/.test(tSync));
  ok('nikde se neposílá celé S', !/state: S[,}]/.test(tSync));
}

// ── 6. Po načtení nesmí zet prázdno ─────────────────────────────────────────
{
  const d = {};
  vm.createContext(d);
  Object.assign(d, { Math: Math, Object: Object, Array: Array, JSON: JSON });
  vm.runInContext(hra.match(/var ECO_DOPOCET = \[[\s\S]*?\];/)[0], d);
  vm.runInContext(hra.match(/var ECO_NASOBICE = \[[\s\S]*?\];/)[0], d);
  // Skutečná funkce ze hry, ne její opis — opis by mutaci v game.js přežil.
  vm.runInContext(telo(hra, 'srovnejEco'), d);
  d.o = { units: [{ spotId: 'a', eco: { model: 'max', invest: 1, rent: 70 } }, { spotId: 'b' }] };
  vm.runInContext('srovnejEco(o)', d);
  const a = d.o.units[0].eco, b = d.o.units[1].eco;
  ok('dopočítávaná čísla jsou po načtení nulová, ne undefined',
    ['revenue', 'cost', 'profit', 'energy', 'servis', 'ziskPlny']
      .every((k) => a[k] === 0));
  ok('násobitele jsou neutrální jednička, ne nula',
    a.chod === 1 && a.udalost === 1 && a.udalostNaklady === 1);
  ok('co se spočítat nedá, se nepřepíše', a.model === 'max' && a.invest === 1 && a.rent === 70);
  ok('prádlomat úplně bez eco se taky srovná', b.revenue === 0 && b.chod === 1 && b.rent === 0);
  ok('návratnost je null, ne nula — nula je „hned se vrátí"', a.payback === null);
  ok('zisk není mezi násobiteli', d.ECO_NASOBICE.indexOf('profit') < 0);
  ok('srovnání se volá z načítání hry', /\n    srovnejEco\(o\);/.test(hra));
}

// ── 7. Server pořád dostane, co čte ─────────────────────────────────────────
// Kdyby někdo přidal na server čtení dalšího pole z eco, musí ho přidat i do
// ECO_DRZET — jinak ho dostane jako undefined a nikdo si toho nevšimne.
{
  const ctene = new Map();
  SERVER.forEach((f) => {
    // Komentáře ven, ať se do seznamu nedostane věta o „eco.něco".
    const zdroj = f.zdroj.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const re = /\beco\.([a-zA-Z]+)/g;
    let m;
    while ((m = re.exec(zdroj))) if (!ctene.has(m[1])) ctene.set(m[1], f.jmeno);
  });
  ok('prohledalo se víc než pár souborů', SERVER.length >= 10, String(SERVER.length));
  ok('a dohled se strop jsou mezi nimi',
    SERVER.some((f) => f.jmeno === 'dohled.js') && SERVER.some((f) => f.jmeno === 'strop.js'));
  const chybi = [...ctene.keys()].filter((k) => c.ECO_DRZET.indexOf(k) < 0);
  ok('server čte jen pole, která se ukládají', chybi.length === 0,
    chybi.length ? 'chybí: ' + chybi.map((k) => k + ' (' + ctene.get(k) + ')').join(', ')
      : [...ctene.keys()].sort().join(', '));
}

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
