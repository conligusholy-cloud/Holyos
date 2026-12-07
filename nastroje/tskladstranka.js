// Stránka na opravu skladu hráče.
//
// Endpoint /api/game-admin/sklad-hraci se nedá otevřít napsáním adresy do
// prohlížeče: přihlašovací cookie se přikládá až ze stránky na stejném
// původu. Proto tahle stránka — a proto musí splňovat tři věci:
//   • přikládat cookie (credentials: same-origin),
//   • ostré provedení nabídnout AŽ po úspěšném nanečisto,
//   • a zeptat se, než sáhne do cizí uložené hry.
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const h = fs.readFileSync(path.join(KOREN, 'public/velin/sklad-hraci.html'), 'utf8');

ok('skript stránky je syntakticky v pořádku', (function () {
  try { new Function((h.match(/<script>([\s\S]*)<\/script>/) || [])[1]); return true; }
  catch (e) { return false; }
})());
ok('dotazy přikládají přihlašovací cookie', /credentials: 'same-origin'/.test(h),
  '— bez toho je to stejně k ničemu jako adresní řádek');
ok('nanečisto se posílá jako GET', /posli\('GET', \$\('necisto'\)\)/.test(h));
ok('a ostré provedení jako POST', /posli\('POST', \$\('ostro'\)\)/.test(h));
ok('ostré tlačítko je zprvu schované', /id="karta-ostro" style="display:none"/.test(h),
  '— nesmí jít kliknout dřív, než je vidět, co to udělá');
ok('a ukáže se až po úspěšném nanečisto',
  /metoda === 'GET' && r\.ok && r\.t\.indexOf\('NANEČISTO'\) >= 0/.test(h));
ok('před zápisem se stránka zeptá', /window\.confirm\(/.test(h),
  '— sáhnutí do cizí uložené hry nesmí odejít jedním kliknutím');
ok('nulová změna se do dotazu neposílá', /if \(v\) q\.push\(m \+ '=' \+ v\);/.test(h),
  '— bez změny je to náhled, ne oprava');
ok('náhled posílá adresu bez jediné změny', /posli\('GET', \$\('nahled'\), true\)/.test(h)
  && /function adresa\(bezZmen\)/.test(h) && /if \(!bezZmen\) \{/.test(h),
  '— tím se po opravě ověří, že čísla sedí');
ok('a náhled má vlastní tlačítko', /id="nahled"/.test(h));
ok('míří na správný endpoint', /\/api\/game-admin\/sklad-hraci\?/.test(h));
ok('stránka drží všechny tři modely',
  ['mini', 'flex', 'max'].every((m) => h.indexOf('id="' + m + '"') > 0));
ok('a říká, že sklad jen posouvá', /POSUNE/.test(h) && /nepřepisuje/.test(h));

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
