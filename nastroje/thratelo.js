// Jak velké tělo požadavku server od hry přijme.
//
// Hráč se prokazuje jedinou cookie lm_game. Dokud nebyla v seznamu, spadl do
// veřejných 2 MB — a hráč se stovkami prádlomatů tam přestal nahrávat svůj
// stav. Není to drobnost: s uložením stavu se ve STEJNÉ transakci potvrzují
// doručenky, takže zamrzne i fronta doručenek. Hráči se pak neodečítají
// peníze (vklad do fondu, koupě akcií), protože ty se strhávají zápornou
// doručenkou, a v žebříčku mu svítí zisk z posledního povedeného uložení.
//
// Testuje se SKUTEČNÁ funkce vytažená z app.js, ne její opis.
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
const app = fs.readFileSync(path.join(KOREN, 'app.js'), 'utf8');

// Místo opravdových parserů dáme značky — testujeme výběr, ne express.
const c = { _jsonParsers: { big: 'big', mid: 'mid', hra: 'hra', small: 'small' } };
vm.createContext(c);
vm.runInContext(telo(app, 'jsonParserFor'), c);
const req = (cesta, cookie, hlavicky) =>
  Object.assign({ path: cesta, headers: Object.assign({ cookie: cookie || '' }, hlavicky || {}) });

// Limity čteme ze zdroje, ne z vlastního čísla — jinak by si test schválil
// i hodnotu, kterou by někdo omylem snížil zpátky.
const limit = (jmeno) => {
  const m = new RegExp(jmeno + ": express\\.json\\(\\{ limit: '(\\d+)mb' \\}\\)").exec(app);
  return m ? Number(m[1]) : null;
};

(async () => {
  // ── To hlavní: hra s vlastní cookie ───────────────────────────────────────
  ok('hra s cookie lm_game dostane svůj parser',
    c.jsonParserFor(req('/api/game/account/state', 'lm_game=abc')) === 'hra');
  ok('a ten je větší než veřejné 2 MB', limit('hra') > limit('small'),
    '— hra ' + limit('hra') + ' MB, veřejné ' + limit('small') + ' MB');
  ok('velká síť se do něj musí vejít', limit('hra') >= 16,
    '— stav hráče se stovkami prádlomatů a desítkami měst');

  // ── A co se tím nesmí rozvolnit ───────────────────────────────────────────
  ok('bez cookie zůstává hra na veřejných 2 MB',
    c.jsonParserFor(req('/api/game/account/state', '')) === 'small',
    '— cizí člověk bez účtu nesmí posílat velká těla');
  ok('cizí cookie hře nestačí',
    c.jsonParserFor(req('/api/game/account/state', 'neco_jineho=1')) === 'small');
  ok('mimo hru cookie lm_game nic neotevírá',
    c.jsonParserFor(req('/api/compounder/track', 'lm_game=abc')) === 'small',
    '— platí jen na /api/game/');
  ok('podobně pojmenovaná cesta se nepočítá',
    c.jsonParserFor(req('/api/gameXX/neco', 'lm_game=abc')) === 'small');
  ok('cookie se hledá celá, ne jako kus jiné',
    c.jsonParserFor(req('/api/game/account/state', 'xlm_game=abc')) === 'small',
    '— jinak by stačilo pojmenovat si cookie tak, aby to v ní bylo');
  ok('a najde se i jako druhá v pořadí',
    c.jsonParserFor(req('/api/game/account/state', 'jine=1; lm_game=abc')) === 'hra');

  // ── Ostatní přihrádky zůstávají, jak byly ─────────────────────────────────
  ok('přihlášený do HolyOSu dál dostane 50 MB',
    c.jsonParserFor(req('/api/game/account/state', 'token=abc')) === 'big');
  ok('a klíčem taky', c.jsonParserFor(req('/api/cokoli', '', { 'x-api-key': 'k' })) === 'big');
  ok('nabídky dodavatelů zůstávají na 25 MB',
    c.jsonParserFor(req('/api/public/po/neco', '')) === 'mid');
  ok('zbytek světa na 2 MB', c.jsonParserFor(req('/api/neco', '')) === 'small');

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
