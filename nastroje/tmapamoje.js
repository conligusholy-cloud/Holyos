// Vlastní místa v neprozkoumaných městech.
//
// Mapa chodí po `S.areas` — tedy jen po městech, která hráč prozkoumal.
// Druhý průchod dokresluje zábory mimo ně, jenže ten vlastní místa ZÁMĚRNĚ
// přeskakoval (`if (c.mine ...) return`). Dokud se místa jen zabírala, bylo
// to jedno: zabrat se dá jen to, co hráč vidí. Bleskové převzetí ale bere
// místa kdekoli — a ta pak nebyla na mapě vidět vůbec. Hráč měl sto třicet
// prádlomatů na Ukrajině a na mapě prázdno.
//
// Čemu se tu brání:
//   • vlastní místo mimo prozkoumaná města se musí nakreslit,
//   • se strojem jako prádlomat, bez stroje jako zábor,
//   • a filtr „jen moje" ho schovat nesmí — je moje,
//   • cizí zábory se tím nesmí začít ukazovat jinak než dřív.
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const pruchod = hra.slice(hra.indexOf('  Object.keys(CLAIMS).forEach(function (sid) {'),
  hra.indexOf('  // Další stání na témže pozemku'));

ok('druhý průchod se našel', pruchod.length > 300);
ok('vlastní místo se už nepřeskakuje',
  !/if \(c\.mine \|\| zname\[sid\]/.test(pruchod)
    && /if \(zname\[sid\] \|\| c\.lat == null\) return;/.test(pruchod),
  '— tohle byla ta jedna podmínka, kvůli které byla převzatá místa neviditelná');
ok('a kreslí se', /if \(c\.mine\) \{/.test(pruchod));
ok('se strojem jako prádlomat, bez stroje jako zábor',
  /icon: muj \? unitIcon\(muj\) : pinIcon\('known moje'/.test(pruchod));
ok('stroj se hledá podle místa', /var muj = strojNaMiste\[sid\];/.test(pruchod));
ok('kliknutí na vlastní prádlomat otevře jeho kartu',
  /if \(muj\) return unitSheet\(muj\);/.test(pruchod));
ok('a na zábor bez stroje aspoň řekne, co to je',
  /mapa\.moje_neprozkoumane/.test(pruchod));
ok('je to vedené jako MOJE', /kusy\.push\(\{ lat: c\.lat, lon: c\.lon, moje: true/.test(pruchod),
  '— jinak by to schoval filtr „jen moje", a to je přesně ten pohled, kde to hráč hledá');

// Filtr „jen moje" schovává konkurenci — ale až ZA větví pro vlastní místa.
const ciziCast = pruchod.slice(pruchod.indexOf('    any = true;', pruchod.indexOf('if (c.mine) {')));
ok('schovávání konkurence zůstalo', /if \(moje && !naProdej\[sid\]\) \{ skrytoCizi\+\+; return; \}/.test(ciziCast));
ok('a týká se jen cizích',
  pruchod.indexOf('if (c.mine) {') < pruchod.indexOf('skrytoCizi++'),
  '— kdyby bylo dřív, schovala by se i vlastní místa');
ok('cizí zábor se pořád kreslí po svém',
  /icon: nab \? trhIcon\(nab\) : zem \? ciziPozemekIcon\(c\) : rivalIcon\(c\)/.test(pruchod));
ok('text je v katalogu', !!cs['mapa.moje_neprozkoumane']);

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
