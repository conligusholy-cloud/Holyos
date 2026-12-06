// Za jakých podmínek si převzatá místa beru.
//
// Bleskové převzetí dávalo nová místa natvrdo na dobu neurčitou s měsíční
// výpovědní dobou. Hráč o ně tedy přišel stejně snadno, jak je získal — a
// kdo si nájem poctivě vyjedná s majitelem, platil za vázanost příplatek,
// zatímco přes převzetí se k ní nedalo dostat vůbec.
//
// Čemu se tu brání:
//   • podmínky se musí propsat do záboru, ne jen přijmout a zahodit,
//   • příplatek za ně počítá SERVER (nájem si tam počítá sám), a stejnými
//     čísly jako hra — jinak by byla vázanost z převzetí zadarmo,
//   • a nesmí jít přes zákonné maximum vázanosti ani výpovědní doby.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const uct = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const prepad = uct.slice(uct.indexOf("router.post('/spots/prepad'"),
  uct.indexOf("router.get('/spots/souboje'"));

// ── Příplatek: server a hra musí počítat stejně ───────────────────────────
function vemFn(zdroj, jmeno) {
  const i = zdroj.indexOf('function ' + jmeno + '(');
  let h = 0;
  for (let j = zdroj.indexOf('{', i); j < zdroj.length; j++) {
    if (zdroj[j] === '{') h++;
    else if (zdroj[j] === '}') { h--; if (!h) return zdroj.slice(i, j + 1); }
  }
  return '';
}
function koefZ(zdroj) {
  const c = { Math: Math };
  vm.createContext(c);
  const rok = (zdroj.match(/NAJEM_ZA_ROK = ([\d.]+)/) || [])[1];
  const mes = (zdroj.match(/NAJEM_ZA_MESIC = ([\d.]+)/) || [])[1];
  vm.runInContext('var NAJEM_ZA_ROK = ' + rok + '; var NAJEM_ZA_MESIC = ' + mes + ';'
    + vemFn(zdroj, 'najemKoef') + '\nthis.k = najemKoef;', c);
  return c.k;
}
const kServer = koefZ(uct);
const kHra = koefZ(hra);
ok('příplatek umí spočítat server i hra', typeof kServer === 'function' && typeof kHra === 'function');
[[0, 1], [12, 1], [60, 1], [0, 12], [36, 6], [60, 12]].forEach(function (p) {
  ok('server a hra počítají stejně pro ' + p[0] + ' měsíců vázanosti a ' + p[1] + ' výpovědi',
    kServer(p[0], p[1]) === kHra(p[0], p[1]),
    '— server ' + kServer(p[0], p[1]) + ', hra ' + kHra(p[0], p[1]));
});
ok('bez podmínek se nepřiplácí', kServer(0, 1) === 1);
ok('a s nimi ano', kServer(60, 12) > 1.5, '— ' + kServer(60, 12));

// ── Jak je to v routě ─────────────────────────────────────────────────────
ok('podmínky se berou z těla žádosti',
  /const doba = mesicu\(b\.doba_mesicu, VAZANOST_MAX\);/.test(prepad)
    && /const vypoved = Math\.max\(1, mesicu\(b\.vypoved_mesicu, VYPOVED_MAX\)\);/.test(prepad),
  '— a ořežou se na zákonné maximum');
ok('příplatek se promítne do nájmu',
  /c\.rent \* \(1 \+ pct \/ 100\) \* koef/.test(prepad),
  '— jinak je vázanost z převzetí zadarmo a lepší než domluva s majitelem');
ok('vázanost se opravdu zapíše do záboru',
  /vazano_do: doba \? new Date\(Date\.now\(\) \+ doba \* MESIC_MS\) : null,/.test(prepad));
ok('a výpovědní doba taky',
  /vypoved_mesicu: vypoved,/.test(prepad) && !/vypoved_mesicu: 1,/.test(prepad),
  '— natvrdo zapsaná jednička by volbu zahodila');
ok('odpověď říká, za jakých podmínek místa přešla',
  /doba_mesicu: doba, vypoved_mesicu: vypoved/.test(prepad));

// ── Hra ───────────────────────────────────────────────────────────────────
ok('panel nabízí stejné doby jako běžný nájem',
  /data-prepad-doba=/.test(hra) && /NAJEM_DOBY\.map/.test(hra));
ok('a stejné výpovědní doby', /data-prepad-vyp=/.test(hra) && /NAJEM_VYPOVEDI\.map/.test(hra));
ok('příplatek je vidět dřív, než se klikne',
  /tx\('prepad\.priplatek'\)/.test(hra) && /najemKoef\(PREPAD_DOBA, PREPAD_VYP\)/.test(hra),
  '— jinak hráč zjistí vyšší nájem až z účtu');
ok('podmínky se opravdu pošlou',
  /doba_mesicu: PREPAD_DOBA, vypoved_mesicu: PREPAD_VYP,/.test(hra));
ok('přepnutí podmínky panel překreslí',
  /PREPAD_DOBA = parseInt\(el\.getAttribute\('data-prepad-doba'\), 10\) \|\| 0;\s*\n\s*prepadPanel\(\);/.test(hra),
  '— bez překreslení by se příplatek neukázal');
ok('strop platí i na předvyplněný počet',
  /Math\.min\(pracky, kand\.length, PREPAD_STROP\)/.test(hra),
  '— pole by se předvyplnilo číslem, které server nevezme');
['prepad.podminky', 'prepad.priplatek', 'prepad.podminky_fine']
  .forEach((k) => ok('text ' + k + ' je v katalogu', !!cs[k]));

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
