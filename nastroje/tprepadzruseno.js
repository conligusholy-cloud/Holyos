// Bleskové převzetí je ze hry pryč.
//
// Byla to jediná věc, která brala něco cizímu hráči bez toho, aby se mohl
// bránit: žádná výpovědní doba, žádné přisazení, místo bylo pryč v jedné
// akci. Hráči, kterým takhle zmizely stovky míst, přestávali hrát — Petr
// Michalčák si kvůli tomu koupil zrychlené dodání, aby mohl odpovědět, a pak
// žádal zpátky peníze.
//
// Vypnuto 20. 12. 2026. Rozhodnutí u toho padla dvě: zaplacené a nepoužité
// kusy propadají a místa, která už majitele změnila, zůstávají, kde jsou.
//
// Čemu se tu brání:
//   • nedá se to koupit, ani když si někdo pamatuje klíč položky,
//   • nedá se to použít, ani ze hry načtené ze staré verze,
//   • ve hře po tom nezbylo tlačítko, které nic neudělá,
//   • a položka v katalogu zůstává, protože pod ní visí zaplacené karty
//     a vystavené faktury — ty se musí dál umět pojmenovat.
const fs = require('fs');
const path = require('path');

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
const ucet = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));

// ── 1. Nedá se to použít ────────────────────────────────────────────────────
{
  const i = ucet.indexOf("router.post('/spots/prepad'");
  ok('routa na převzetí pořád existuje', i >= 0,
    '— hra ze starého načtení na ni sáhne a musí dostat větu, ne chybu');
  const hlava = ucet.slice(i, i + 800);
  ok('a hned se odmítne', /return res\.status\(410\)\.json\(\{ error: stx\(req\)\('server\.prepad_zruseno'\) \}\);/.test(hlava));
  const iOdmit = hlava.indexOf("res.status(410)");
  const iTelo = hlava.indexOf('const b = req.body');
  ok('odmítnutí jde dřív, než se cokoli udělá', iOdmit >= 0 && iTelo >= 0 && iOdmit < iTelo,
    'odmítnutí: ' + iOdmit + ', tělo: ' + iTelo);
}

// ── 2. Nedá se to koupit ────────────────────────────────────────────────────
{
  ok('položka je označená jako zrušená', /prepad: \{ kind: 'prepad', price: 4900, bezBalicku: true, zruseno: true \}/.test(ucet));
  ok('nákup zrušené položky se odmítne',
    /if \(ALL\[kind\] && ALL\[kind\]\.zruseno\) \{[\s\S]{0,160}?status\(410\)/.test(ucet),
    '— jinak by stačilo znát klíč');
  const pp = ucet.slice(ucet.indexOf('async function prepadPublic('), ucet.indexOf('async function dovozPublic('));
  ok('do ceníku se zrušená položka neposílá', /if \(!c \|\| c\.zruseno\) continue;/.test(pp));
}

// ── 3. Položka v katalogu zůstává ───────────────────────────────────────────
// Visí pod ní zaplacené karty a vystavené faktury. Smazat ji znamená, že se
// v administraci i v historii objeví holý klíč místo názvu.
{
  ok('klíč je pořád v katalogu', /const PREPAD = \{[\s\S]{0,200}?prepad: \{ kind: 'prepad'/.test(ucet));
  ok('a je v seznamu všech položek', /PREPAD, DOVOZ\)/.test(ucet));
}

// ── 4. Ve hře po tom nezbylo tlačítko ───────────────────────────────────────
{
  const pm = telo(hra, 'paintMista');
  ok('v záložce Místa tlačítko není', /var tlacitkoPrepad = '';/.test(pm),
    '— tlačítko, které vrátí chybu, je horší než žádné');
  const pp = telo(hra, 'prepadPackHtml');
  ok('v obchodě blok není', /^function prepadPackHtml\(\) \{[\s\S]{0,300}?return '';/.test(pp));
  const iRet = pp.indexOf("return '';");
  ok('a vrací se to hned na začátku', iRet >= 0 && iRet < pp.indexOf('PREPAD_CAT'),
    '— jinak by se obsah pořád poskládal');
}

// ── 4b. Nedá se to ani darovat ──────────────────────────────────────────────
// V administraci jde přidat položku zdarma. Darovat zrušený kus by znamenalo
// dát hráči něco, co se nedá použít — a to vypadá jako další porucha.
{
  const admin = fs.readFileSync(path.join(KOREN, 'routes/game-admin.routes.js'), 'utf8');
  ok('dárek zrušené položky se odmítne',
    /if \(acct\._defaults\[kind\]\.zruseno\) \{[\s\S]{0,140}?status\(410\)/.test(admin));
  const i = admin.indexOf("router.post('/players/:id/grant'");
  const hlava = admin.slice(i, i + 1200);
  const iZrus = hlava.indexOf('.zruseno');
  const iKarta = hlava.indexOf('gameCard.createMany');
  ok('a jde to dřív, než se karta založí', iZrus >= 0 && iKarta >= 0 && iZrus < iKarta,
    'kontrola: ' + iZrus + ', zápis: ' + iKarta);
}

// ── 5. Hráč musí vědět, co místo toho ───────────────────────────────────────
{
  const t = String(cs['server.prepad_zruseno'] || '');
  ok('text existuje', !!t);
  ok('řekne, že se to už nedělá', /u[žz] nedě|nedělá/.test(t), t.slice(0, 50));
  ok('a poradí, co místo toho', /p[řr]epla|n[aá]jm/.test(t));
  ok('zmíní, že majitel má výpovědní dobu', /v[ýy]pov[ěe]dn[ií]/.test(t),
    '— v tom je celý rozdíl proti tomu, co se ruší');
}

// ── 6. Přeplacení nájmu zůstává ─────────────────────────────────────────────
// Rušíme jednu cestu, ne celou soutěž o místa.
{
  ok('routa na přeplacení nájmu zůstává', ucet.indexOf("router.post('/spots/vyzva'") >= 0);
  ok('a není odmítnutá',
    !/router\.post\('\/spots\/vyzva'[\s\S]{0,400}?prepad_zruseno/.test(ucet));
}

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
