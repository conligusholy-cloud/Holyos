// Vstupní pole ve formulářích hry.
//
// .inp má v CSS flex:1, jenže .fld je blok — flex se tam nikdy neuplatnil a
// šířku si určoval prohlížeč sám. U <input type=number> si ji WebKit odvodí
// z atributu max, takže pole „Přeberu míst" se zásobou jedné pračky smrsklo
// na okénko pro JEDNU číslici. Nešlo do něj koukat, natož psát velké číslo.
//
// Čemu se tu brání:
//   • pole musí být přes celou šířku, ať je v atributech cokoli,
//   • zaškrtávátko ale ne — to zůstává malé,
//   • strop počtu míst nesmí být v atributu max (zase by řídil šířku); hlídá
//     ho prepadKolik() a hráč ho vidí napsaný pod polem,
//   • a pořád se nesmí převzít víc míst, než má hráč praček skladem.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const css = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.css'), 'utf8');
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));

// ── Šířka pole ────────────────────────────────────────────────────────────
const pravidlo = (css.match(/\.fld:not\(\.chk\)>\.inp\{[^}]*\}/) || [])[0] || '';
ok('pole ve formuláři má šířku přes celou plochu', /width:100%/.test(pravidlo),
  '— jinak ji určí prohlížeč podle atributu max');
ok('a počítá se do ní rámeček s odsazením', /box-sizing:border-box/.test(pravidlo),
  '— bez toho pole přeteče o 26 px a utrhne se vpravo');
ok('zaškrtávátko zůstává malé', /\.fld:not\(\.chk\)/.test(css)
  && /\.fld\.chk input\{[^}]*width:20px/.test(css),
  '— přes celou šířku by z něj byl pruh');

// ── Pole „Přeberu míst" ───────────────────────────────────────────────────
const sheet = hra.slice(hra.indexOf('function prepadSheet() {'),
  hra.indexOf('function prepadKoupitLze() {'));
const pole = sheet.slice(sheet.indexOf("id=\"prepad-kolik\""), sheet.indexOf("id=\"prepad-pct\""));
ok('strop není v atributu max', !/max="/.test(pole),
  '— WebKit si z max odvodí šířku; s jednou pračkou skladem z toho byla jedna číslice');
ok('pole je pořád číselné', /type="number"/.test(pole) && /inputmode="numeric"/.test(pole),
  '— na mobilu musí naskočit číselná klávesnice');
ok('nejnižší počet je jedna', /min="1"/.test(pole));
ok('strop je napsaný pod polem', /tx\('prepad\.strop_veta', \{ p1: strop \}\)/.test(sheet),
  '— sražení na menší číslo nesmí být překvapení');
ok('text o stropu je v katalogu', !!cs['prepad.strop_veta']);
ok('a říká i proč', /stroj/.test(String(cs['prepad.strop_veta'] || '')),
  '— samotné „nejvýš 1" nedává smysl');

// ── Strop drží kód, ne prohlížeč ──────────────────────────────────────────
const fn = hra.slice(hra.indexOf('function prepadKolik() {'),
  hra.indexOf('function prepadProcent() {'));
// Strop si drží prepadKolik() sám, ne prohlížeč — tohle je ta skutečná funkce
// ze hry, jen s falešným skladem (3 pračky) a pěti místy k převzetí.
// Strop se počítá po modelech: tři volné FLEX pračky proti pěti cizím FLEX
// místům. Skutečné funkce ze hry, jen s falešným skladem.
const ctx = { Math: Math, Number: Number, Object: Object, hodnota: '',
  PREPAD_STROP: 50, MODEL_ORDER: ['mini', 'flex', 'max'],
  S: { stock: { flex: 3 } },
  PREPAD_SPOTY: [1, 2, 3, 4, 5].map((i) => ({ spot_id: 's' + i, model: 'flex' })) };
ctx.inStock = (m) => Number((ctx.S.stock || {})[m]) || 0;
ctx.cizihoSkore = () => 0;
ctx.$ = () => ({ value: ctx.hodnota });
vm.createContext(ctx);
const zdroj = (jm) => {
  const i = hra.indexOf('function ' + jm + '(');
  let h = 0;
  for (let j = hra.indexOf('{', i); j < hra.length; j++) {
    if (hra[j] === '{') h++;
    else if (hra[j] === '}') { h--; if (!h) return hra.slice(i, j + 1); }
  }
  throw new Error('konec ' + jm + ' se nenašel');
};
vm.runInContext(zdroj('prepadKandidati'), ctx);
vm.runInContext(zdroj('prepadStrop'), ctx);
vm.runInContext(fn + '\nthis.prepadKolik = prepadKolik;', ctx);
const zadej = (v) => { ctx.hodnota = v; return ctx.prepadKolik(); };
ok('velké číslo se srazí na to, co je skladem', zadej('100000') === 3,
  '— vyšlo ' + zadej('100000') + '; napsat ho ale jde, pole ho nebrání');
ok('menší číslo se respektuje', zadej('2') === 2, '— vyšlo ' + zadej('2'));
ok('záporné číslo nic neprovede', zadej('-5') === 0, '— vyšlo ' + zadej('-5'));
ok('nesmysl se bere jako nula', zadej('nesmysl') === 0, '— vyšlo ' + zadej('nesmysl'));
ok('prázdné pole taky', zadej('') === 0, '— vyšlo ' + zadej(''));

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
