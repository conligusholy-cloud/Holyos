// Zisk v žebříčku a zisk v hlavičce musí být TOTÉŽ číslo.
//
// Hráč hlásil, že mu žebříček ukazuje jiná čísla než vlastní hra. A má proč:
// počítají se dvakrát. V prohlížeči cistyZisk() pro hlavičku, na serveru
// zbydeMesicne() pro žebříček, Velín a dividendy fondu. Dva opisy téhož
// vzorce se dřív nebo později rozejdou — u komentáře „musí sedět s…" to je
// otázka času.
//
// Tenhle test pouští OBA vzorce nad stejným stavem a porovnává je. Když se
// rozejdou, je to vidět tady a ne až ve stížnosti hráče.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ma(podminka, popis, co) {
  if (podminka) { console.log('  ok   ' + popis + (co != null ? '  — ' + co : '')); return; }
  chyb++; console.log('  CHYBA ' + popis + (co != null ? '  — ' + co : ''));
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
const srv = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const nav = fs.readFileSync(path.join(KOREN, 'services/game/navstevnost.js'), 'utf8');

// ─── Vzorec z prohlížeče ─────────────────────────────────────────────────────
function vHre(st) {
  const ctx = {
    S: st,
    EUR: 24.35, PRICE_MULT: 1.25,
    POBOCKA_MESICNE: 15000, CETA_MZDY: 80000, SHANEC_MZDA: 50000, POJISTNE_PODIL: 0.004,
    MODELS: { mini: { machine: 35000 }, flex: { machine: 52000 }, max: { machine: 67000 } },
    Math, Object,
  };
  vm.createContext(ctx);
  ['machinePrice', 'maCetu', 'maShanece', 'monthlyProfit', 'splatkyMesicne',
    'pobockyMesicne', 'cetaMesicne', 'pojisteniMesicne', 'cistyZisk']
    .forEach((j) => vm.runInContext(telo(hra, j), ctx));
  return ctx.cistyZisk();
}

// ─── Vzorec ze serveru ───────────────────────────────────────────────────────
function naServeru(st, ulozeno) {
  const ctx = {
    POBOCKA_MESICNE: 15000, CETA_MZDY: 80000, SHANEC_MZDA: 50000, POJISTNE_PODIL: 0.004,
    CENY_STROJU: { mini: Math.round(35000 * 24.35 * 1.25), flex: Math.round(52000 * 24.35 * 1.25),
      max: Math.round(67000 * 24.35 * 1.25) },
    // Návštěvnost potřebuje korekceBoostu; stropy jsou z téže služby.
    require: (co) => {
      if (String(co).indexOf('navstevnost') >= 0) {
        const c = { module: { exports: {} }, prisma: {}, require: () => ({ koef: () => 1 }), Math, Date, Number, Array, Object, Map, Set };
        c.exports = c.module.exports;
        vm.createContext(c);
        vm.runInContext(nav.replace(/^'use strict';/m, ''), c);
        return c.module.exports;
      }
      return {};
    },
    Math, Date, Number, Array, Object,
  };
  vm.createContext(ctx);
  // Datum, od kterého hra boost stropuje sama. Bere se z kódu, ne z opisu —
  // kdyby se v routách změnilo, test musí jít s ním.
  vm.runInContext((srv.match(/const BOOST_STROP_OD = [^;]+;/) || [''])[0], ctx);
  ['urokMesicne', 'splatkyMesicne', 'korekceBoostu', 'zbydeMesicne']
    .forEach((j) => vm.runInContext(telo(srv, j), ctx));
  return ctx.zbydeMesicne(st, ulozeno);
}

// ─── Stavy, na kterých se to porovnává ───────────────────────────────────────
const stroj = (model, profit, revenue, rent) => ({ spotId: 's' + Math.random(),
  eco: { model: model, profit: profit, revenue: revenue, rent: rent } });
const pripady = {
  'prázdná hra': { units: [], pobocky: [], loans: [] },
  'tři stroje bez všeho': { units: [stroj('mini', 12000, 40000, 3000),
    stroj('flex', 21000, 70000, 5000), stroj('max', 33000, 110000, 8000)],
    pobocky: [], loans: [] },
  's pobočkami': { units: [stroj('max', 33000, 110000, 8000)],
    pobocky: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], loans: [] },
  's úvěry': { units: [stroj('flex', 21000, 70000, 5000)], pobocky: [],
    loans: [{ zbyva: 1200000, sazba: 0.08, splatka: 40000 },
      { zbyva: 15000, sazba: 0.12, splatka: 40000 }] },
  's četou a sháněčem': { units: [stroj('mini', 12000, 40000, 3000)], pobocky: [],
    loans: [], ceta: { od: 1, shanec: true, phm: 23000 } },
  's pojištěním': { units: [stroj('mini', 12000, 40000, 3000), stroj('max', 33000, 110000, 8000)],
    pobocky: [], loans: [], pojisteni: true },
  'velká síť se vším': { units: Array.from({ length: 120 }, (_, i) =>
      stroj(['mini', 'flex', 'max'][i % 3], 12000 + i * 37, 40000 + i * 90, 3000 + i)),
    pobocky: [{ name: 'a' }, { name: 'b' }], loans: [{ zbyva: 4000000, sazba: 0.07, splatka: 120000 }],
    ceta: { od: 1, shanec: false, phm: 12000 }, pojisteni: true },
};

console.log('\nŽebříček a hlavička musí ukazovat totéž');
Object.keys(pripady).forEach((jmeno) => {
  const st = pripady[jmeno];
  const a = Math.round(vHre(st));
  const b = Math.round(naServeru(st, new Date().toISOString()));
  ma(a === b, jmeno, a === b ? String(a) : 'hra ' + a + ' · server ' + b
    + ' (rozdíl ' + (a - b) + ')');
});

// Pojistné se dlouho odečítalo jen v prohlížeči a žebříček kvůli tomu ukazoval
// vyšší zisk, než hráč sám viděl. Ať se to nevrátí: cena stroje musí vycházet
// ze stejných čísel na obou stranách.
console.log('\nZe stejných čísel');
const cenyHry = (hra.match(/machine: (\d+)/g) || []).map((x) => Number(x.split(' ')[1]));
const cenySrv = (srv.match(/CENY_STROJU = \{[\s\S]{0,200}?\};/) || [''])[0];
ma(/35000 \* 24\.35 \* 1\.25/.test(cenySrv) && cenyHry.indexOf(35000) >= 0,
  'cena MINI je na obou stranách stejná');
ma(/52000 \* 24\.35 \* 1\.25/.test(cenySrv) && cenyHry.indexOf(52000) >= 0,
  'a FLEX taky');
ma(/67000 \* 24\.35 \* 1\.25/.test(cenySrv) && cenyHry.indexOf(67000) >= 0,
  'a MAX taky');
ma(/var EUR = 24\.35;/.test(hra) && /var PRICE_MULT = 1\.25;/.test(hra),
  'kurz i přirážka sedí s ceníkem serveru');
const konst = [['POBOCKA_MESICNE', 15000], ['CETA_MZDY', 80000],
  ['SHANEC_MZDA', 50000], ['POJISTNE_PODIL', 0.004]];
konst.forEach(([j, v]) => {
  const vHre2 = new RegExp('var ' + j + ' = ' + String(v).replace('.', '\\.')).test(hra);
  const vSrv = new RegExp(j + ' = ' + String(v).replace('.', '\\.')).test(srv);
  ma(vHre2 && vSrv, j + ' je na obou stranách stejná', String(v));
});

// ─── Strop se nesmí započítat dvakrát ───────────────────────────────────────
// Hra si boost prožene stropem sama (boostHry()), takže v uloženém eco už je
// zastropovaný. Server ho přesto krátil podruhé podle toho, co stojí ve
// stavu — a hráč se třiceti kartami viděl v žebříčku třetinu toho, co měl
// v hlavičce. Přesně tak to taky hlásil.
console.log('\nStrop jen jednou');
// Zisk musí sedět s tržbou: energie 9 %, servis 13 %, nájem. Korekce totiž
// zisk nepřepočítává ze zisku, ale z tržby — na nesmyslné dvojici by test
// měřil nesmysl.
const stroj900 = stroj('max', Math.round(900000 * 0.78) - 8000, 900000, 8000);
const sKartami = { boost: 4.5, refs: 2, units: [stroj900], pobocky: [], loans: [] };
const ted = new Date().toISOString();
const davno = '2026-11-20T10:00:00.000Z';
ma(Math.round(vHre(sKartami)) === Math.round(naServeru(sKartami, ted)),
  'čerstvý stav se nekrátí — hra ho zastropovala sama',
  vHre(sKartami) + ' vs ' + naServeru(sKartami, ted));
ma(naServeru(sKartami, davno) < naServeru(sKartami, ted),
  'stav z doby před stropem se zkrátí jako dřív',
  naServeru(sKartami, davno) + ' < ' + naServeru(sKartami, ted));
ma(naServeru(sKartami, null) < naServeru(sKartami, ted),
  'a bez data se radši krátí taky',
  naServeru(sKartami, null) + ' < ' + naServeru(sKartami, ted));
// Komu karty nepřetekly přes strop, tomu se nikdy nic krátit nemá.
const bezKaret = { boost: 0.9, refs: 2, units: [stroj900], pobocky: [], loans: [] };
ma(naServeru(bezKaret, davno) === naServeru(bezKaret, ted),
  'kdo je pod stropem, toho se korekce netýká vůbec');
// Žebříček i Velín to musí umět předat — bez data se korekce pustí nadarmo.
ma(/const mesicne = zbydeMesicne\(st, h\.state_at\);/.test(srv),
  'žebříček datum uložení předává');
const adm = fs.readFileSync(path.join(KOREN, 'routes/game-admin.routes.js'), 'utf8');
ma(/zbydeMesicne\(st, p\.state_at\)/.test(adm) && !/_zbydeMesicne\(st\)/.test(adm),
  'Velín taky, a nikde bez data');
// Burza počítá hodnotu firmy z téhož čísla — bez data by kupující viděl
// u hráče s kartami třetinový výdělek a podle toho smlouval.
const tra = fs.readFileSync(path.join(KOREN, 'routes/game-trade.routes.js'), 'utf8');
ma(!/_zbydeMesicne\(stavu\(\w+\)\)/.test(tra) && !/_zbydeMesicne\(st\)/.test(tra),
  'a burza nikde taky ne');

// ─── Staré číslo musí být poznat ────────────────────────────────────────────
// Vzorce sedí, ale zisk se počítá z ULOŽENÉHO stavu. Kdo hru zavřel před půl
// dnem, má v žebříčku číslo z té doby — mezitím se otočila sezóna i krize.
// Bez téhle značky to vypadá, že žebříček lže.
console.log('\nStarý údaj je poznat');
const srvZeb = srv.slice(srv.indexOf('const zisk = [], pozvanky = []'));
ma(/zisk\.push\(\{[^}]*naposledy: h\.state_at/.test(srvZeb),
  'řádek zisku nese, kdy se stav uložil');
ma(/jmeni\.push\(\{[\s\S]{0,300}naposledy: h\.state_at/.test(srvZeb),
  'stejně jako to odjakživa dělá jmění');
const kat = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
ma((kat['veta.co_hraci_mesicne_zbyde_po_splatkach'] || '').indexOf('posledního uložení') > 0,
  'a nad žebříčkem je napsáno, odkud to číslo je');
// Řádek se na cestě ven staví ZNOVU — co se v ořezu nevyjmenuje, do hry
// nedojde. Přesně tudy se to ztrácelo: server posílal do prázdna.
const orez = (srv.match(/const orez = \(l\) =>[\s\S]*?\}\)\);/) || [''])[0];
ma(orez.length > 100, 'ořez žebříčku se našel');
ma(/naposledy: x\.naposledy/.test(orez), 'a pouští „naposledy" ven');

// Vlastní řádek musí být čerstvý: hráč porovnává právě ten s hlavičkou.
ma(/return syncState\(true\)\.catch\(function \(\) \{\}\)\n    \.then\(function \(\) \{ return api\('\/leaderboard'\); \}\)/.test(hra),
  'žebříček si napřed uloží stav');

// Značka „před…" se ukazuje až od deseti minut — jinak by svítila pořád.
const ctxD = { tx: (k, u) => k.replace('veta.pred_', '') + ' ' + (u && u.p1), Date, Math, Number, isNaN };
vm.createContext(ctxD);
vm.runInContext(telo(hra, 'jakDavno'), ctxD);
const pred = (min) => ctxD.jakDavno(new Date(Date.now() - min * 60000).toISOString());
ma(pred(0) === '' && pred(9) === '', 'čerstvé číslo se neznačí vůbec', '„' + pred(9) + '"');
ma(pred(30) === 'minutami 30', 'desítky minut v minutách', pred(30));
ma(pred(200) === 'hodinami 3', 'hodiny v hodinách', pred(200));
ma(pred(60 * 72) === 'dny 3', 'a dny ve dnech', pred(60 * 72));
ma(ctxD.jakDavno(null) === '' && ctxD.jakDavno('nesmysl') === '',
  'bez data se nic nekreslí');
ma(/jakDavno\(x\.naposledy\)/.test(hra), 'řádek žebříčku to ukáže');

console.log(chyb ? '\nNEPROŠLO: ' + chyb + ' chyb' : '\nVšechno sedí.');
process.exit(chyb ? 1 : 0);
