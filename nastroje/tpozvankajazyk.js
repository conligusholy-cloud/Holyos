// Pozvánka v řeči toho, komu se posílá.
//
// Hráč hraje anglicky, pošle odkaz kamarádovi — a tomu se otevřel český
// náhled, české PNG i česká hra. Jazyk totiž nikde nebyl: ani v odkazu, ani
// v obrázku, ani v katalogu, který si stránka tahá zvlášť a o adrese, ze
// které se na ni kliklo, nic neví.
//
// Řetěz má čtyři články a stačí, aby jeden chyběl, a pozvaný čte češtinu:
//   odkaz nese jazyk → náhled a obrázek se v něm skládají → katalog stránky
//   ho dostane taky → registrace si ho uloží k účtu.
const fs = require('fs');
const path = require('path');
const TEXTY = require('../services/game/texty');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const cti = (f) => fs.readFileSync(path.join(KOREN, f), 'utf8');
const hra = cti('public/compounder/game/game.js');
const app = cti('app.js');
const poz = cti('services/game/pozvanka.js');
const uct = cti('routes/game-account.routes.js');
const KAT = JSON.parse(cti('services/game/texty/cs.json'));

(async () => {
  // ─── 1. Odkaz nese jazyk ──────────────────────────────────────────────────
  ok('odkaz umí nést jazyk', /function shareUrl\(jazyk\)/.test(hra));
  ok('čeština se do odkazu nepíše',
    /jazyk !== 'cs'\) \? u \+ '&j=' \+ encodeURIComponent\(jazyk\) : u/.test(hra));
  ok('před odesláním se hra zeptá, v jaké řeči',
    /data-poz-jazyk/.test(hra) && /pozvanka\.jazyk_nadpis/.test(hra));
  ok('jedna řeč = žádná otázka', /if \(reci\.length < 2\) return sdilejV/.test(hra));

  // ─── 2. Text pozvánky přijde ze serveru ───────────────────────────────────
  // Hra má v prohlížeči jen svůj vlastní katalog, takže cizí řeč sama
  // napsat neumí. Kdyby si text skládala sama, poslal by Čech českou větu
  // i tomu, komu zrovna vybral angličtinu.
  ok('text si hra vyžádá v té řeči', /\/texty\/pozvanka\/' \+ encodeURIComponent\(jazyk/.test(hra));
  ok('a server takovou cestu má', /router\.get\('\/texty\/pozvanka\/:jazyk'/.test(uct));
  ok('když se nedovolá, pošle aspoň odkaz',
    /catch\(function \(\) \{\s*\n?\s*posli\(esc\(tx\('hra\.laundromat_tycoon_2'\)\)/.test(hra));

  // ─── 3. Náhled a obrázek v té řeči ────────────────────────────────────────
  ok('náhled odkazu zná jazyk', /async function metaZnacky\(ref, origin, jazyk\)/.test(poz));
  ok('obrázek taky', /async function obrazek\(ref, jazyk\)/.test(poz));
  ok('a nepamatuje si jeden obrázek pro všechny řeči',
    /const key = \(z \? 'pozvanka' : 'obecna'\) \+ ':' \+ j;/.test(poz));
  ['pozvanka.og_titul_zvu', 'pozvanka.og_popis_zvu', 'pozvanka.nadpis_zvu1',
    'pozvanka.bod_mapa', 'pozvanka.bod_penize', 'pozvanka.cta', 'pozvanka.odznak',
    'pozvanka.jazyk_nadpis'].forEach((k) => ok('katalog má ' + k, !!KAT[k]));
  ok('v pozvánce nezbyla natvrdo česká věta',
    poz.indexOf('Zvu tě do hry Laundromat Tycoon') < 0
      && poz.indexOf('Skutečná mapa, skutečná ekonomika') < 0
      && poz.indexOf('Přijmout pozvánku') < 0,
    '— hledám zbytky českých vět v pozvanka.js');
  ok('app.js jazyk z odkazu předá náhledu i obrázku',
    /metaZnacky\(req\.query\.ref, 'https:\/\/' \+ reqHostname\(req\), req\.query\.j\)/.test(app)
      && /obrazek\(req\.query\.ref, req\.query\.j\)/.test(app));

  // ─── 4. Hra se otevře v té řeči a účet si ji nechá ────────────────────────
  // Katalog se tahá zvlášť a o adrese stránky nic neví — jazyk mu musí
  // stránka podstrčit do jeho vlastní adresy.
  ok('katalog stránky dostane jazyk z odkazu',
    /texty-hrac\.js\?j=' \+ encodeURIComponent\(jOdkaz\)/.test(app));
  ok('a nepřihlášenému podle něj pošle správnou řeč',
    /const zOdkazu = T\.JAZYKY\.indexOf\(String\(req\.query\.j \|\| ''\)\) >= 0/.test(app));
  ok('registrace si jazyk uloží k účtu',
    /jazyk: TEXTY\.JAZYKY\.indexOf\(String\(\(req\.body \|\| \{\}\)\.jazyk \|\| ''\)\) >= 0/.test(uct));
  ok('a hra ho při registraci pošle', /jazyk: JAZYK, zdroj: zjistiZdroj\(\)/.test(hra));

  // ─── Samotné skládání ─────────────────────────────────────────────────────
  const P = require('../services/game/pozvanka');
  const en = await P.metaZnacky('', 'https://pradlomaty.info', 'en');
  ok('jazyk se propíše do adresy i do locale',
    en.indexOf('og:url" content="https://pradlomaty.info/game?j=en') >= 0
      && en.indexOf('og:locale" content="en"') >= 0,
    '— ' + (en.match(/og:url[^>]*/) || [''])[0]);
  const cs = await P.metaZnacky('', 'https://pradlomaty.info', 'cs');
  ok('čeština adresu nešpiní', cs.indexOf('?j=') < 0 && cs.indexOf('&j=') < 0);
  const nesmysl = await P.metaZnacky('', 'https://pradlomaty.info', 'klingon');
  ok('neznámá řeč spadne na češtinu', nesmysl.indexOf('j=klingon') < 0);

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
