// Co za to hráč dostane, v jeho vlastních číslech.
//
// „Expresní dovoz" nebo „Rámec 40 M" hráči po měsíci nic neříká — pamatuje
// si název, ne k čemu to bylo. Obecný popis z ceníku s tím nepomůže: platí
// pro každého stejně, takže pro nikoho konkrétně.
//
// Pravidlo, na kterém to stojí: co se spočítat nedá, se NEPÍŠE. Věta
// „ušetříš 0 L$" je horší než ticho — vypadá jako rozbitá hra a prodává
// proti sobě.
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
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const TEXTY = require('../services/game/texty');

function ctx(stav, ramec) {
  const c = { Math, Number, String, Object, Date,
    S: stav, RAMEC: ramec || { strop: 20000000 }, RAMEC_ZDARMA: 5000000,
    REVEAL_COST: 5000,
    tx: (k, u) => TEXTY.t(k, u, 'cs'),
    esc: (x) => String(x == null ? '' : x),
    kcFull: (n) => Math.round(n) + ' L$',
    etaText: () => '7 h',
    urokMesicne: () => 120000,
    connPrice: () => 64000,
    mistaKRozmisteni: () => [{ sp: { id: 'a', name: 'Tesco' } }],
  };
  vm.createContext(c);
  ['prinosKarty', 'prinosBalicku', 'prinosHtml'].forEach((f) => vm.runInContext(telo(hra, f), c));
  return c;
}

(async () => {
  const plny = { orders: [{ at: Date.now() + 3600e3 }], loan: 5000000, units: [{}] };
  let c = ctx(plny);
  ok('expres řekne, jak dlouho se teď čeká', /7 h/.test(c.prinosKarty('rush')), '— ' + c.prinosKarty('rush'));
  ok('přípojky jmenují konkrétní místo a částku',
    /Tesco/.test(c.prinosKarty('connect')) && /64000/.test(c.prinosKarty('connect')),
    '— ' + c.prinosKarty('connect'));
  ok('úvěrová karta počítá z jeho úroků', /120000/.test(c.prinosKarty('credit')),
    '— ' + c.prinosKarty('credit'));

  // Tohle je to pravidlo: bez čísla se mlčí.
  c = ctx({ orders: [], loan: 0, units: [] });
  ok('bez stroje na cestě se o expresu nepíše nic', c.prinosKarty('rush') === '');
  ok('bez dluhu se o úrocích nepíše nic', c.prinosKarty('credit') === '');
  c = ctx({ orders: [{ at: Date.now() - 1000 }], loan: 0 });
  ok('doručený stroj se za čekající nevydává', c.prinosKarty('rush') === '');
  const bezMist = ctx({ orders: [], loan: 0 });
  bezMist.mistaKRozmisteni = () => [];
  ok('bez volného místa se o přípojkách nepíše nic', bezMist.prinosKarty('connect') === '');

  // Balíčky
  c = ctx(plny);
  ok('obhlídky řeknou počet i ušetřené herní peníze',
    /50 míst/.test(c.prinosBalicku({ mist: 50 })) && /250000/.test(c.prinosBalicku({ mist: 50 })),
    '— ' + c.prinosBalicku({ mist: 50 }));
  ok('balík laundrů řekne, o kolik se zvedne rámec',
    /900000/.test(c.prinosBalicku({ laundry: 900000 })));
  ok('rámec porovná dnešek s tím, co bude',
    /20000000/.test(c.prinosBalicku({ strop: 40000000, uroven: 3 }))
      && /40000000/.test(c.prinosBalicku({ strop: 40000000, uroven: 3 })),
    '— ' + c.prinosBalicku({ strop: 40000000, uroven: 3 }));
  ok('rámec bez stropu se pozná', /zmizí/.test(c.prinosBalicku({ strop: null, uroven: 5 })));
  // Nižší stupeň, než co hráč má, není přínos — je to krok zpátky.
  ok('nižší rámec, než hráč má, se nenabízí jako zlepšení',
    c.prinosBalicku({ strop: 10000000, uroven: 1 }) === '');

  ok('prázdný přínos se nevykreslí', ctx(plny).prinosHtml('') === '');
  ok('a vyplněný ano', /class="fine ok"/.test(ctx(plny).prinosHtml('něco')));

  // Musí se to opravdu dostat do obchodu, ne jen existovat.
  ok('karty v obchodě přínos ukazují',
    /prinosHtml\(prinosKarty\(c\.kind\)\)/.test(hra));
  ok('balíčky obhlídek taky', /prinosHtml\(prinosBalicku\(c\)\)/.test(hra));
  ok('a balíčky rámce taky', /mam \? '' : prinosHtml\(prinosBalicku\(b\)\)/.test(hra));

  ['veta.prinos_rush', 'veta.prinos_connect', 'veta.prinos_credit', 'veta.prinos_obhlidky',
    'veta.prinos_laundry', 'veta.prinos_ramec', 'veta.prinos_ramec_bez_stropu']
    .forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
