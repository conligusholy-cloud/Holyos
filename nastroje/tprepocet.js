// Přepočet sítě: co se smí počítat jednou a co u každého stroje.
//
// Co hlásil Tomáš za hráče s 2 359 prádlomaty: „jde aplikace strašně pomalu
// a seká se."
//
// refreshUnits() běží v tick() DVAKRÁT a tick() běží každou vteřinu. Uvnitř
// se u KAŽDÉHO stroje volalo traffic() — a to přes krizeKoef() spočítá celou
// ekonomiku (čtyři bloky krizí, hash, sinus) — a udalostKoef(), která si
// pokaždé poskládala nový seznam všech běžících i doběhlých událostí.
// U 2 359 strojů to je skoro deset tisíc přepočtů krize za vteřinu, přestože
// krize je pro celou síť jedna jediná a události se liší jen podle města.
//
// Čemu se tu brání:
//   • traffic() se smí volat jednou na celý přepočet, ne u každého stroje,
//   • události se počítají jednou na město, ne jednou na stroj,
//   • a přitom musí vyjít přesně stejná čísla jako dřív: paměť nesmí
//     přelít výsledek jednoho města do druhého ani přežít do dalšího
//     přepočtu, protože události začínají a končí za běhu.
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

// Skutečné funkce ze hry nad počítadly volání.
function kontext(udalosti) {
  const c = {
    Date: Date, Math: Math, console: console,
    pocty: { traffic: 0, udalost: 0 },
    MODELS: {
      mini: { key: 'mini', name: 'MINI', spend: 16.52, kapacita: 7.1 },
      flex: { key: 'flex', name: 'FLEX', spend: 11.33, kapacita: 14.3 },
      max: { key: 'max', name: 'MAX', spend: 11.33, kapacita: 20 }
    },
    EUR: 24.35, ENERGY_SHARE: 0.09, SERVIS_SHARE: 0.13,
    POPTAVKA_SPICKA: 20, POPTAVKA_SKLON: 1.5,
    PORUCHA_CHOD: { mini: 0, flex: 0.5, max: 0.5 },
    UDAL_OCHRANA: 5, UDAL_DNO: 0.45, UDAL_STROP: 1.8,
    UDAL_OKNO: null, KRIZE_PRUM: null,
    UDALOSTI: udalosti || { bezi: [], konec: [] },
    S: null
  };
  vm.createContext(c);
  // Návštěvnost je pro celou síť jedna — tady jen počítáme, kolikrát se o ni
  // někdo řekne. Kdyby se počítala u každého stroje, tohle číslo vyletí.
  c.traffic = function () { c.pocty.traffic++; return 1.2; };
  ['poptavkaMista', 'jeVPoruse', 'jeVKatastrofe', 'chodStroje',
    'udalostProMe', 'udalostPlatiNa', 'refreshUnits'].forEach(function (f) {
    vm.runInContext(telo(hra, f), c);
  });
  // Skutečná udalostKoef ze hry, jen obalená počítadlem.
  vm.runInContext(telo(hra, 'udalostKoef').replace('function udalostKoef(', 'function udalostKoefReal('), c);
  c.udalostKoef = function (a) { c.pocty.udalost++; return c.udalostKoefReal(a); };
  return c;
}
function sit(c, kolik, mest) {
  const u = [];
  for (let i = 0; i < kolik; i++) {
    u.push({ spotId: 's' + i, name: 'P' + i, areaId: 'm' + (i % mest), score: 40 + (i % 50),
      eco: { model: ['mini', 'flex', 'max'][i % 3], rent: 1000, invest: 500000 } });
  }
  c.S = { units: u };
  return u;
}

// ── 1. Návštěvnost se počítá jednou na přepočet, ne u každého stroje ────────
{
  const c = kontext();
  sit(c, 2359, 300);
  vm.runInContext('refreshUnits()', c);
  ok('traffic() se v přepočtu 2 359 strojů volá jednou', c.pocty.traffic === 1,
    'volání: ' + c.pocty.traffic);
  ok('traffic() se nevolá jednou na stroj', c.pocty.traffic < 2359);
}

// ── 2. Události se počítají jednou na město ─────────────────────────────────
{
  const c = kontext();
  sit(c, 2359, 300);
  vm.runInContext('refreshUnits()', c);
  ok('události se počítají jednou na město', c.pocty.udalost === 300,
    'volání: ' + c.pocty.udalost + ', měst: 300');
  ok('událostí se nepočítá jednou na stroj', c.pocty.udalost < 2359);
}

// ── 3. Čísla musí vyjít stejně jako před zrychlením ─────────────────────────
// Pojistka proti tomu, že se optimalizací změní ekonomika. Spočítáno ručně
// podle vzorce, který ve hře stál dřív.
{
  const c = kontext();
  sit(c, 3, 3);
  c.S.units[0] = { spotId: 'a', areaId: 'm0', score: 80,
    eco: { model: 'max', rent: 1000, invest: 500000 } };
  vm.runInContext('refreshUnits()', c);
  const u = c.S.units[0];
  const poptavka = 20 * Math.pow(0.8, 1.5);
  const perday = Math.min(20, poptavka) * 1.2 * 1;
  const plne = Math.round(perday * 30.5 * 11.33 * 24.35);
  ok('tržba sedí na starý vzorec', u.eco.revenue === plne,
    u.eco.revenue + ' vs ' + plne);
  ok('energie sedí na starý vzorec', u.eco.energy === Math.round(plne * 0.09 * 1));
  ok('zisk sedí na starý vzorec', u.eco.profit === plne - (u.eco.energy + u.eco.servis + 1000));
  // Malý stroj na špičkovém místě pobere jen tolik, kolik zvládne vyprat —
  // zbytek lidí odejde. Kdyby se kapacita vytratila, MINI by vydělávalo
  // skoro trojnásobek.
  c.S.units[1] = { spotId: 'b', areaId: 'm1', score: 100,
    eco: { model: 'mini', rent: 1000, invest: 500000 } };
  vm.runInContext('refreshUnits()', c);
  const mini = c.S.units[1];
  const plneMini = Math.round(7.1 * 1.2 * 30.5 * 16.52 * 24.35);
  ok('MINI na špičkovém místě pere jen do své kapacity',
    mini.eco.revenue === plneMini, mini.eco.revenue + ' vs ' + plneMini);
  ok('a poptávka zůstane vyšší než kapacita', mini.eco.poptavka > mini.eco.kapacita,
    mini.eco.poptavka + ' > ' + mini.eco.kapacita);
}

// ── 4. Paměť nesmí přelít výsledek jednoho města do druhého ─────────────────
{
  const ted = Date.now();
  const c = kontext({ bezi: [{ id: 'e1', mesta: ['m1'], dobra: false,
    do: new Date(ted + 86400000).toISOString(), dopad: { navstevnost: -0.5, naklady: 0.2 } }], konec: [] });
  sit(c, 6, 3);
  vm.runInContext('refreshUnits()', c);
  const vM1 = c.S.units.filter((u) => u.areaId === 'm1');
  const vM0 = c.S.units.filter((u) => u.areaId === 'm0');
  ok('město s povodní má návštěvnost dole', vM1.every((u) => u.eco.udalost === 0.5),
    'm1: ' + vM1.map((u) => u.eco.udalost).join(', '));
  ok('sousední město povodeň necítí', vM0.every((u) => u.eco.udalost === 1),
    'm0: ' + vM0.map((u) => u.eco.udalost).join(', '));
  ok('a náklady taky jen tam, kde se to děje',
    vM1.every((u) => u.eco.udalostNaklady === 1.2) && vM0.every((u) => u.eco.udalostNaklady === 1));
}

// ── 5. Dva stroje v jednom městě dostanou totéž ─────────────────────────────
{
  const ted = Date.now();
  const c = kontext({ bezi: [{ id: 'e1', mesta: ['m0'], dobra: true,
    do: new Date(ted + 86400000).toISOString(), dopad: { navstevnost: 0.3 } }], konec: [] });
  sit(c, 10, 2);
  vm.runInContext('refreshUnits()', c);
  const m0 = c.S.units.filter((u) => u.areaId === 'm0');
  ok('stroje v jednom městě mají stejnou událost',
    m0.every((u) => u.eco.udalost === m0[0].eco.udalost) && m0[0].eco.udalost === 1.3,
    'hodnoty: ' + m0.map((u) => u.eco.udalost).join(', '));
}

// ── 6. Paměť nesmí přežít do dalšího přepočtu ───────────────────────────────
// Události začínají a končí za běhu — festival skončí a návštěvnost musí
// spadnout zpátky hned při příštím přepočtu, ne až po načtení hry.
{
  const ted = Date.now();
  const e = { id: 'e1', mesta: ['m0'], dobra: true,
    do: new Date(ted + 86400000).toISOString(), dopad: { navstevnost: 0.3 } };
  const c = kontext({ bezi: [e], konec: [] });
  sit(c, 4, 2);
  vm.runInContext('refreshUnits()', c);
  ok('festival je vidět', c.S.units[0].eco.udalost === 1.3, String(c.S.units[0].eco.udalost));
  c.UDALOSTI = { bezi: [], konec: [] };
  vm.runInContext('refreshUnits()', c);
  ok('po konci festivalu návštěvnost spadne hned v dalším přepočtu',
    c.S.units[0].eco.udalost === 1, String(c.S.units[0].eco.udalost));
}

// ── 7. Porouchaný stroj nevydělává — zrychlení na tom nesmí nic změnit ──────
{
  const c = kontext();
  sit(c, 2, 1);
  c.S.units[0].porucha = { od: Date.now() };
  c.S.units[0].eco.model = 'mini';
  c.S.units[1].katastrofa = { od: Date.now() };
  vm.runInContext('refreshUnits()', c);
  ok('porouchané MINI nevydělává', c.S.units[0].eco.revenue === 0 && c.S.units[0].eco.chod === 0);
  ok('vytopený stroj nevydělává', c.S.units[1].eco.revenue === 0 && c.S.units[1].eco.chod === 0);
  ok('ale servis a nájem platí dál', c.S.units[0].eco.cost > 0 && c.S.units[0].eco.servis > 0);
}

// ── 8. Pojistky v samotném zdroji ───────────────────────────────────────────
{
  const t = telo(hra, 'refreshUnits');
  const iTr = t.indexOf('var tr = traffic();');
  const iLoop = t.indexOf('.forEach(');
  ok('traffic() se čte před cyklem, ne v něm', iTr >= 0 && iLoop >= 0 && iTr < iLoop,
    'tr: ' + iTr + ', cyklus: ' + iLoop);
  ok('v cyklu už traffic() není', t.slice(iLoop).indexOf('traffic()') < 0);
  ok('paměť událostí je uvnitř funkce, ne globální', t.indexOf('var udalCache = {};') >= 0);
  ok('a zakládá se před cyklem', t.indexOf('var udalCache = {};') < iLoop);
}

// ── 9. Kolik se tím ušetří ──────────────────────────────────────────────────
{
  const c = kontext();
  sit(c, 2359, 300);
  vm.runInContext('refreshUnits()', c);
  // tick() volá refreshUnits dvakrát a běží každou vteřinu.
  const bylo = (2359 + 2359) * 2;
  const je = (c.pocty.traffic + c.pocty.udalost) * 2;
  console.log('\n      přepočtů krize a událostí za vteřinu: bylo ' + bylo + ', je ' + je
    + ' (' + Math.round(bylo / je) + '× míň)');
  ok('úspora je aspoň sedminásobná', bylo / je >= 7);
}

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
