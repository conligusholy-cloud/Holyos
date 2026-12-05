// Půjčky mezi hráči v záložce Banka.
//
// Karta „Půjčky a podíly" stála jen na Burze a v panelu Já, a navíc se
// ukazovala jen tomu, kdo zrovna nějakou běžící půjčku měl. Kdo žádnou
// neměl, nevěděl ani, že něco takového ve hře je — a kdo ji měl, hledal ji
// v Bance, kde logicky hledá „co dlužím".
//
// Past, kterou to přineslo: tlačítko u půjčky od hráče používá stejné
// data-splatit jako tlačítko u bankovního úvěru. Obojí je teď v jednom
// kontejneru, takže se vazby musí rozlišit — jinak by splácení půjčky
// otevřelo okno bankovního úvěru.
//
// Testuje se SKUTEČNÝ kód vytažený z game.js, ne jeho opis.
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
const bank = telo(hra, 'paintBank');

// ─── Rozlišení vnořených tlačítek ────────────────────────────────────────────
const c = {};
vm.createContext(c);
vm.runInContext(telo(hra, 'vBloku'), c);
const el = (id, rodic) => ({ id: id || '', parentNode: rodic || null });

(async () => {
  const banka = el('bank-body');
  const pujcky = el('bank-pujcky', banka);
  const karta = el('', pujcky);
  const tlacitkoPujcky = el('', karta);
  const tlacitkoUveru = el('', el('', banka));
  ok('tlačítko u půjčky se pozná i přes několik obalů',
    c.vBloku(tlacitkoPujcky, 'bank-pujcky') === true);
  ok('tlačítko bankovního úvěru do bloku půjček nepatří',
    c.vBloku(tlacitkoUveru, 'bank-pujcky') === false);
  ok('a procházka nahoru skončí, i když tam blok není',
    c.vBloku(tlacitkoUveru, 'neexistuje') === false);
  ok('sám blok se počítá taky', c.vBloku(pujcky, 'bank-pujcky') === true);

  // ─── Co se vykreslí a napojí ───────────────────────────────────────────────
  ok('karta půjček je v Bance',
    /<div id="bank-pujcky">/.test(bank) && /financeHtml\(\)/.test(bank));
  ok('a ukáže se i prázdná',
    /financeHtml\(\)\s*\n?\s*\|\|[\s\S]{0,200}hra\.pujcky_zadne/.test(bank),
    '— jinak by hráč nevěděl, že něco takového ve hře je');
  ok('přehled se dotáhne ze serveru, když ještě není',
    /if \(FINANCE == null\) loadFinance\(paintBank\);/.test(bank));
  ok('tlačítka u půjček se napojí', /bindPujcky\('bank-pujcky'\);/.test(bank));
  ok('vazba bankovního úvěru je jim neprovede',
    /if \(vBloku\(b, 'bank-pujcky'\)\) return;\s*\n\s*b\.onclick = function \(\) \{ splatitUverSheet/.test(bank),
    '— obojí má data-splatit, ale splácí se jinudy');

  // Karta nesmí zmizet z míst, kde byla dřív.
  ok('na Burze i v panelu Já zůstává',
    (hra.match(/\+ financeHtml\(\)/g) || []).length >= 2,
    '— nalezeno ' + (hra.match(/\+ financeHtml\(\)/g) || []).length + 'x');

  ['hra.pujcky_a_podily', 'hra.pujcky_zadne'].forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
