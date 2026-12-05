// Dodat všechno hned — jeden kus za jednu cenu, ať je na cestě kolik strojů chce.
//
// Expresní dovoz zrychlí JEDNU zásilku a stojí 49 Kč. Tenhle balíček stojí
// desetkrát tolik a dává smysl jen tomu, kdo má na cestě víc strojů. Z toho
// plynou meze, které test hlídá:
//   • pod dvě zásilky se nenabízí vůbec (na jednu má hráč levnější kartu),
//   • dodá VŠECHNO, ne jen nejbližší zásilku,
//   • zaplacený kus se uplatní sám, hráč nemá na co klikat podruhé,
//   • serverová evidence skladu se srovná se hrou.
//
// Testuje se SKUTEČNÝ kód vytažený z game.js a ze serveru, ne jeho opis.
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
const uct = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));

// ─── Co se stane ve hře ──────────────────────────────────────────────────────
function ctx(orders, stock) {
  const c = {
    Object, Math, String, Number, Date,
    S: { orders: orders.slice(), stock: stock || {} },
    ME: { cards: {} }, PAYMENTS_ON: true,
    DOVOZ_CAT: { kind: 'dovoz', price_czk: 499 },
    BOOST_MAX: 0.9,
  };
  vm.createContext(c);
  // Hranici bere test ze zdroje, ne ze svého čísla — jinak by si schválil
  // i hodnotu, kterou by někdo ve hře změnil.
  vm.runInContext(/var DOVOZ_OD = \d+;/.exec(hra)[0], c);
  ['deliverOrders', 'applyCard', 'dovozNaCeste', 'dovozNabidnoutLze', 'inStock']
    .forEach((f) => vm.runInContext(telo(hra, f), c));
  return c;
}
const za = (model, hodin) => ({ model, orderedAt: 1, arrivesAt: Date.now() + hodin * 3600e3 });

(async () => {
  // ── Dodá se VŠECHNO, ne jen nejbližší zásilka ─────────────────────────────
  let c = ctx([za('flex', 1), za('flex', 100), za('max', 118)], {});
  c.applyCard({ effect: 'dovoz' });
  ok('dodají se všechny zásilky', c.S.orders.length === 0,
    '— zbylo ' + c.S.orders.length);
  ok('a všechny stroje přistanou na skladě',
    c.inStock('flex') === 2 && c.inStock('max') === 1,
    '— flex ' + c.inStock('flex') + ', max ' + c.inStock('max'));

  // Expresní dovoz zůstává na jednu — jinak by se z něj stala tahle věc zadarmo.
  c = ctx([za('flex', 1), za('flex', 100), za('max', 118)], {});
  c.applyCard({ effect: 'rush' });
  ok('expresní dovoz dál zrychlí jen nejbližší', c.S.orders.length === 2,
    '— zbylo ' + c.S.orders.length);

  // ── Kdy se nabídka ukáže ──────────────────────────────────────────────────
  ok('se dvěma zásilkami se nabízí', ctx([za('flex', 1), za('flex', 2)], {}).dovozNabidnoutLze());
  ok('s jednou ne — na tu má hráč kartu za 49 Kč',
    !ctx([za('flex', 1)], {}).dovozNabidnoutLze());
  ok('a bez zásilek vůbec', !ctx([], {}).dovozNabidnoutLze());
  let bezPlateb = ctx([za('flex', 1), za('flex', 2)], {});
  bezPlateb.PAYMENTS_ON = false;
  ok('s vypnutým prodejem se nenabízí', !bezPlateb.dovozNabidnoutLze(),
    '— tlačítko by vedlo do prázdna');
  ok('hranice je dvě zásilky', /var DOVOZ_OD = 2;/.test(hra));

  // ── Kde to visí ───────────────────────────────────────────────────────────
  ok('nabídka visí NAD seznamem zásilek, ne pod ním',
    /\$\('shop-stock'\)\.innerHTML = dovozNabidkaHtml\(\)\s*\n\s*\+ \(st \? '<div class="stock">' \+ st \+ '<\/div>' : ''\);/.test(hra),
    '— u tří set zásilek je seznam na několik obrazovek a pod ním ji nikdo nenajde');
  ok('a ukazuje jeho vlastní číslo',
    /tx\('veta\.dovoz_nabidka', \{ p1: dovozNaCeste\(\) \}\)/.test(hra));

  // ── Zaplacené se uplatní samo ─────────────────────────────────────────────
  const claim = telo(hra, 'claimCash');
  ok('koupený kus se vyzvedne sám', /\.concat\(DOVOZ_CAT \? \[DOVOZ_CAT\] : \[\]\)/.test(claim),
    '— koupě a akce je tu jedno, hráč nemá na co klikat podruhé');
  ok('a obchod se hned překreslí',
    /effect === 'dovoz'[\s\S]{0,300}paintShop\(\)/.test(claim));
  ok('počet dodaných hlásí hra, ne server',
    /var vezli = dovozNaCeste\(\);\s*\n\s*applyCard\(v\);/.test(claim),
    '— sklad i zásilky si drží prohlížeč');
  ok('bleskové převzetí se takhle nevyzvedává',
    !/\.concat\(PREPAD_CAT/.test(claim),
    '— to se spotřebuje až tou hromadnou akcí');

  // ── Server ────────────────────────────────────────────────────────────────
  ok('balíček je v nabídce', /ALL = Object\.assign\([\s\S]{0,140}DOVOZ\)/.test(uct));
  ok('a stojí 499 Kč', /dovoz: \{ kind: 'dovoz', price: 49900/.test(uct));
  ok('ceník ho posílá hře', /dovoz: await dovozPublic\(prev\)/.test(uct));
  const efekt = uct.slice(uct.indexOf('} else if (DOVOZ[kind]) {'),
    uct.indexOf('} else if (KAMPAN[kind]) {'));
  ok('efekt na serveru existuje', efekt.length > 200);
  ok('evidence skladu se srovná se hrou',
    /dorazi_at: \{ gt: ted \} \},\s*\n?\s*data: \{ dorazi_at: ted \}/.test(efekt),
    '— jinak by v dosié hráče visely na cestě stroje, co už někde stojí');
  ok('a jen ty, co ještě nestojí a nejsou zrušené',
    /postaveno_at: null, zruseno_at: null/.test(efekt));
  ok('cizí zásilky se nedotkne', /player_id: req\.player\.id/.test(efekt));

  ['obchod.dovoz.name', 'obchod.dovoz.short', 'karta.dovoz_hotovo',
    'hra.dovoz_nic_na_ceste', 'veta.dovoz_nabidka', 'veta.dovoz_hotovo']
    .forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
