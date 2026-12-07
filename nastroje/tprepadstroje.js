// Rozdělení strojů ze skladu na hromadně převzatá místa.
//
// Co se stalo 7. 12. 2026: hráč převzal 50 míst, postavily se tři prádlomaty
// a na zbytku hra hlásila „Místo je tvoje, ale nemáš volný stroj MAX". Přitom
// měl skladem 680 praček.
//
// Příčina: při zařazení do fronty se pro KAŽDÉ místo zvlášť vybral nejlepší
// model ze skladu — a sklad se při tom nekrátil. Všech padesát si tedy vybralo
// tentýž model, kterého měl tři kusy.
//
// Čemu se tu brání:
//   • rozdělování po dávkách musí sklad krátit průběžně,
//   • a fronta si musí umět vzít jiný model, když ten zapsaný došel — jinak
//     zůstanou místa viset napořád, i když hráč má stovky jiných strojů,
//   • rozhodování o JEDNOM stroji se tím ale nesmí změnit.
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

// Skutečná funkce ze hry nad falešným skladem. MAX vydělá nejvíc, pak FLEX.
const ctx = { Object: Object,
  MODELS: { mini: {}, flex: {}, max: {} },
  S: { stock: { mini: 680, flex: 2, max: 3 } },
  economics: (sp, k) => ({ profit: { mini: 10, flex: 20, max: 30 }[k] }),
};
ctx.inStock = (k) => ctx.S.stock[k] || 0;
vm.createContext(ctx);
vm.runInContext(telo(hra, 'nejlepsiZeSkladu') + '\nthis.nej = nejlepsiZeSkladu;', ctx);
const nej = ctx.nej;
const sp = { id: 'a' };

ok('bez zbývajícího skladu se bere nejlepší, co je', nej(sp).model === 'max',
  '— ' + (nej(sp) || {}).model + '; rozhodování o jednom stroji se měnit nesmí');

// Rozdělení padesáti míst — tohle dělá prepadHned.
const zbyva = { mini: 680, flex: 2, max: 3 };
const vybrano = [];
for (let i = 0; i < 50; i++) {
  const n = nej(sp, zbyva);
  const m = (n && n.model) || 'flex';
  if (zbyva[m] > 0) zbyva[m]--;
  vybrano.push(m);
}
const pocty = vybrano.reduce((a, m) => { a[m] = (a[m] || 0) + 1; return a; }, {});
ok('padesát míst si nevybere tentýž model',
  pocty.max === 3 && pocty.flex === 2 && pocty.mini === 45,
  '— ' + JSON.stringify(pocty));
ok('a nerozdělí se víc strojů, než jich je',
  Object.keys(pocty).every((m) => pocty[m] <= ({ mini: 680, flex: 2, max: 3 })[m]));
ok('prázdný sklad nic nevybere',
  nej(sp, { mini: 0, flex: 0, max: 0 }) === null);

// ── Jak je to zapojené ────────────────────────────────────────────────────
const hned = hra.slice(hra.indexOf('function prepadHned(btn) {'),
  hra.indexOf('function paintStroje() {'));
ok('přepad si vede, co ze skladu zbývá',
  /var zbyva = \{\};/.test(hned)
    && /Object\.keys\(S\.stock \|\| \{\}\)\.forEach\(function \(k\) \{ zbyva\[k\] = inStock\(k\); \}\);/.test(hned));
ok('a předává to výběru modelu',
  /nejlepsiZeSkladu\(prepadMisto\(c\), zbyva\)/.test(hned),
  '— bez druhého parametru kouká na skutečný sklad a vybere tentýž model pořád');
ok('a po každém přidělení ho zkrátí',
  /if \(zbyva\[model\] > 0\) zbyva\[model\]--;/.test(hned));

const fronta = hra.slice(hra.indexOf('function prevezmiMista() {'),
  hra.indexOf('// ─── Denní odměna'));
ok('fronta si vezme jiný model, když zapsaný došel',
  /var nahrada = nejlepsiZeSkladu\(sp\);/.test(fronta)
    && /ceka\.model = nahrada\.model;/.test(fronta),
  '— jinak místo visí napořád i se stovkami jiných strojů skladem');
ok('a teprve když není NIC, nechá místo čekat',
  /if \(!nahrada\) \{[\s\S]{0,260}return;/.test(fronta));
ok('stroj se pořád odepisuje ze skladu',
  /S\.stock\[ceka\.model\] = inStock\(ceka\.model\) - 1;/.test(fronta));

// Hromadné rozmístění skladu staví po jednom a sklad mu mezitím ubývá —
// tam se zbývající stav předávat NESMÍ, jinak by se počítal dvakrát.
const rozmisti = hra.slice(hra.indexOf('var krok = function () {'),
  hra.indexOf('var krok = function () {') + 900);
ok('hromadné rozmístění zůstává po jednom',
  /var n = nejlepsiZeSkladu\(r\.sp\);/.test(rozmisti),
  '— staví krok za krokem a sklad mu ubývá doopravdy');

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
