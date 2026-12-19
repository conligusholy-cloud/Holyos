// Bleskové převzetí: kolik míst slíbit a která poslat.
//
// Co hlásil hráč USD WASH: „Dal jsem přebrat 1300 míst a vzalo to jen 500."
// Panel mu nabídl 1 266 míst, protože sečetl celý sklad (2 415 praček) proti
// počtu cizích míst. Server ale za každé převzaté místo odepíše jeden volný
// stroj STEJNÉHO modelu — a na většinu těch míst hráč stroj toho modelu
// neměl. Poslala se navíc nejlepší místa podle skóre bez ohledu na model,
// takže se naprázdno promrhala právě ta nejlepší.
//
// Čemu se tu brání:
//   • strop se počítá po modelech, ne jedním součtem skladu,
//   • posílají se jen místa, na která stroj správného modelu opravdu zbývá,
//   • holý zábor bez stroje se bere vždycky (není co stěhovat),
//   • a hráč musí z panelu poznat, proč je to číslo nižší.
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
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));

function kontext(sklad, mista) {
  const c = { Math: Math, Object: Object, Number: Number, Array: Array,
    MODEL_ORDER: ['mini', 'flex', 'max'], PREPAD_STROP: 100000,
    S: { stock: sklad }, PREPAD_SPOTY: mista };
  vm.createContext(c);
  // Stejně jako ve hře: vrací, co ve skladu stojí, i když je to nesmysl.
  // Ořezání na nulu musí dělat počítání stropu, ne tahle funkce.
  c.inStock = (m) => Number((c.S.stock || {})[m]) || 0;
  c.cizihoSkore = (id) => Number(String(id).replace(/\D/g, '')) || 0;
  ['prepadKandidati', 'prepadStrop', 'prepadVyber'].forEach((f) =>
    vm.runInContext(telo(hra, f), c));
  return c;
}
// Místa cíle: id, model (null = holý zábor), pozemek.
function mista(spec) {
  const ven = [];
  let i = 1000;
  spec.forEach((s) => {
    for (let n = 0; n < s.kolik; n++) {
      ven.push({ spot_id: 's' + (i--), model: s.model, pozemek: !!s.pozemek,
        area_key: 'mesto' });
    }
  });
  return ven;
}

// ── 1. Skutečný případ USD WASH proti Pinonu ────────────────────────────────
// 1 331 míst, z toho 65 na vlastním pozemku → 1 266 k převzetí.
// Sklad 2 415 praček, ale rozložený jinak, než jsou cizí místa.
{
  const c = kontext({ mini: 2000, flex: 400, max: 15 },
    mista([{ model: 'max', kolik: 900 }, { model: 'flex', kolik: 366 },
      { model: 'mini', kolik: 0 }, { model: 'max', kolik: 65, pozemek: true }]));
  const v = vm.runInContext('prepadStrop()', c);
  ok('vlastní pozemky se mezi kandidáty nepočítají', v.kandidatu === 1266,
    String(v.kandidatu));
  ok('starý výpočet by sliboval celý sklad', Math.min(2415, 1266) === 1266);
  ok('nový slíbí jen to, na co jsou stroje', v.celkem === 381,
    v.celkem + ' (max 15 + flex 366)');
  ok('a řekne, kolik míst zůstane bez stroje', v.chybi === 885, String(v.chybi));
}

// ── 2. Rozpad po modelech ───────────────────────────────────────────────────
{
  const c = kontext({ mini: 5, flex: 0, max: 100 },
    mista([{ model: 'mini', kolik: 10 }, { model: 'flex', kolik: 7 },
      { model: 'max', kolik: 3 }]));
  const v = vm.runInContext('prepadStrop()', c);
  const r = {}; v.radky.forEach((x) => { r[x.model] = x; });
  ok('u MINI je vidět míst i skladem', r.mini.mist === 10 && r.mini.skladem === 5);
  ok('a vezme se jen tolik, kolik je strojů', r.mini.vezmu === 5);
  ok('model bez jediného stroje se ukáže s nulou',
    r.flex.mist === 7 && r.flex.skladem === 0 && r.flex.vezmu === 0);
  ok('model, kterého je dost, se vezme celý',
    r.max.mist === 3 && r.max.vezmu === 3);
  ok('součet sedí', v.celkem === 8, String(v.celkem));
  ok('řádky jdou v pořadí mini, flex, max',
    v.radky.map((x) => x.model).join(',') === 'mini,flex,max');
  // Pořadí musí držet i tehdy, když cíl má místa v jiném pořadí — jinak
  // se panel při každém cíli přeskládá a nedá se v něm číst.
  const c2 = kontext({ mini: 1, flex: 1, max: 1 },
    mista([{ model: 'max', kolik: 2 }, { model: 'mini', kolik: 2 },
      { model: 'flex', kolik: 2 }]));
  ok('a drží se i u cíle s opačným pořadím míst',
    vm.runInContext('prepadStrop()', c2).radky.map((x) => x.model).join(',') === 'mini,flex,max',
    vm.runInContext('prepadStrop()', c2).radky.map((x) => x.model).join(','));
}

// ── 3. Holý zábor bez stroje ────────────────────────────────────────────────
{
  const c = kontext({ mini: 0, flex: 0, max: 0 },
    mista([{ model: null, kolik: 4 }, { model: 'max', kolik: 9 }]));
  const v = vm.runInContext('prepadStrop()', c);
  ok('holé zábory se berou i bez jediné pračky', v.celkem === 4 && v.bezStroje === 4,
    v.celkem + ' / ' + v.bezStroje);
  const vyb = vm.runInContext('prepadVyber(100)', c);
  ok('a posílají se', vyb.length === 4 && vyb.every((x) => !x.model));
}

// ── 4. Posílají se místa, na která stroj je ─────────────────────────────────
// Dřív se brala nejlepší podle skóre bez ohledu na model: s jedním MAXem
// skladem se poslalo padesát nejlepších MINI míst a nevzalo se nic.
{
  const c = kontext({ mini: 0, flex: 0, max: 2 },
    mista([{ model: 'mini', kolik: 50 }, { model: 'max', kolik: 5 }]));
  const vyb = vm.runInContext('prepadVyber(10)', c);
  ok('pošlou se jen místa, na která je stroj', vyb.length === 2,
    String(vyb.length));
  ok('a jsou to ta se správným modelem', vyb.every((x) => x.model === 'max'));
  ok('MINI místa se nepošlou naprázdno', vyb.every((x) => x.model !== 'mini'));
}

// ── 5. Výběr nejde přes sklad ───────────────────────────────────────────────
{
  const c = kontext({ mini: 3, flex: 0, max: 0 }, mista([{ model: 'mini', kolik: 20 }]));
  const vyb = vm.runInContext('prepadVyber(20)', c);
  ok('víc míst než strojů se neposílá', vyb.length === 3, String(vyb.length));
  const poc = {};
  vyb.forEach((x) => { poc[x.model] = (poc[x.model] || 0) + 1; });
  ok('a žádný model se nepřečerpá', poc.mini === 3);
}

// ── 6. Kolik hráč chce ──────────────────────────────────────────────────────
{
  const c = kontext({ max: 10 }, mista([{ model: 'max', kolik: 40 }]));
  ok('chce míň, než může → pošle se, co chce',
    vm.runInContext('prepadVyber(4)', c).length === 4);
  ok('chce víc, než může → srazí se na strop',
    vm.runInContext('prepadVyber(999)', c).length === 10);
}

// ── 7. Prázdné a divné vstupy ───────────────────────────────────────────────
{
  const c = kontext({}, []);
  const v = vm.runInContext('prepadStrop()', c);
  ok('bez míst je strop nula', v.celkem === 0 && v.radky.length === 0);
  ok('a výběr je prázdný', vm.runInContext('prepadVyber(50)', c).length === 0);
  const c2 = kontext({ mini: -5, max: null }, mista([{ model: 'mini', kolik: 3 }]));
  ok('záporný sklad se bere jako nula',
    vm.runInContext('prepadStrop()', c2).celkem === 0);
}

// ── 8. Panel to musí říct hráči ─────────────────────────────────────────────
{
  const t = telo(hra, 'prepadPanel');
  ok('panel počítá strop přes prepadStrop()', /var lze = prepadStrop\(\);/.test(t));
  ok('a nepočítá ho ze součtu skladu', !/Math\.min\(pracky, kand\.length/.test(t));
  ok('ukazuje rozpad po modelech', t.indexOf("prepad.radek_modelu") >= 0);
  ok('a řekne, kolik míst zůstane bez stroje', t.indexOf('prepad.chybi_modely') >= 0);
  const h = telo(hra, 'prepadHned');
  ok('posílá se výběr podle modelů', /var vybrane = prepadVyber\(kolik\)/.test(h));
  ok('a ne prvních N podle skóre', !/prepadKandidati\(\)\.slice\(0, kolik\)/.test(h));
  ok('prázdný výběr se na server neposílá', /if \(!vybrane\.length\) return toast/.test(h));
  ['prepad.podle_modelu', 'prepad.radek_modelu', 'prepad.bez_stroje_radek',
    'prepad.chybi_modely'].forEach((k) => ok('text ' + k + ' je v katalogu', !!cs[k]));
}

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
