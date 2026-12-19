// Konflikt dvou zařízení: co hráč ztratí a jak se to dozví.
//
// Hráč ConteDeJure (USD WASH) hlásil: „Koupil jsem pračky, refreshnul a
// objednávka zrušena, prachy se mi vrátily." V jeho hlášeních z prohlížeče
// stojí přesně tohle:
//
//   ulozeni-ticho  19. 12. 22:06  status 409
//   „Hra se 338 min neuložila na server: hru máš rozehranou i jinde"
//
// Měl hru otevřenou na dvou místech. Server odmítl uložení, hra si stáhla
// stav z toho druhého a všechno, co mezitím udělal tady, bylo pryč. Peníze
// se vrátily, protože se nikdy neodepsaly — nákup se prostě nestal.
//
// Hra to dosud hlásila ZELENÝM oznámením jako úspěch a dalo se přes něj
// přejít. Proto si hráč myslel, že mu hra ruší objednávky.
//
// Čemu se tu brání:
//   • převzetí cizího stavu se hlásí jako chyba, ne jako úspěch,
//   • zůstane ve zvonku, protože se to stalo i když se hráč nekoukal,
//   • text musí říct, co se ztratilo a co s tím dělat,
//   • a stav se smí převzít jen tehdy, když se opravdu dá použít.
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
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const sync = telo(hra, 'syncState');
const KLIC = 'hra.tuhle_hru_mas_rozehranou_i';

// ── 1. Hlásí se to jako chyba, ne jako úspěch ───────────────────────────────
{
  const i = sync.indexOf("toast(esc(tx('" + KLIC + "'))");
  ok('převzetí cizího stavu se hráči oznámí', i >= 0);
  const radek = sync.slice(i, sync.indexOf('\n', i));
  ok('a je to chyba, ne zelené „ok"', /'err'/.test(radek) && !/'ok'/.test(radek), radek.trim());
  ok('oznámení se nedá přeblikat', /, 'err', true\)/.test(radek), radek.trim());
}

// ── 2. Zůstane ve zvonku ────────────────────────────────────────────────────
// Stalo se to i tomu, kdo se zrovna nekoukal — a právě ten to potřebuje vědět.
{
  ok('zapíše se mezi upozornění', sync.indexOf("zapisUpoz(esc(tx('" + KLIC + "'))") >= 0);
  const i = sync.indexOf("zapisUpoz(esc(tx('" + KLIC + "'))");
  ok('a taky jako chyba', /'err'/.test(sync.slice(i, sync.indexOf('\n', i))));
  ok('zápis jde před oznámením, ať se neztratí při pádu toastu',
    i < sync.indexOf("toast(esc(tx('" + KLIC + "'))"));
}

// ── 3. Text musí říct, co se stalo ──────────────────────────────────────────
{
  const t = String(cs[KLIC] || '');
  ok('text existuje', !!t);
  ok('řekne, že je hra otevřená i jinde', /jinde|z[aá]lo[žz]ce|za[řr][ií]zen/.test(t), t.slice(0, 60));
  ok('řekne, že se to neuložilo', /neulo[žz]il/.test(t));
  ok('řekne, že se vrátily peníze', /pen[ií]ze|vr[aá]tily/.test(t));
  ok('a poradí, co dělat', /jen na jednom/.test(t));
  ok('netváří se jako dobrá zpráva',
    !/^Tuhle hru/.test(t) && !/na[čc]etli jsme nov[ěe]j[šs][ií] stav\.$/.test(t), t.slice(0, 40));
}

// ── 4. Převzít jde jen použitelný stav ──────────────────────────────────────
{
  const p = telo(hra, 'prevezmiStav');
  ok('prázdný stav se nepřevezme', /if \(!srv\) return false;/.test(p));
  ok('a nečitelný taky ne', /var novy = dosypStav\(srv\);/.test(p) && /if \(!novy\) return false;/.test(p));
  ok('po převzetí se stav rovnou uloží', /\bsave\(\);/.test(p),
    '— jinak by se při refreshi vrátil ten zahozený');
  ok('a čísla se přepočítají', /refreshUnits/.test(p));
  ok('když se převzít nedá, oznámení se nevypisuje',
    /\} else if \(r\.j\.rev != null\) \{ STATE_REV = r\.j\.rev; \}/.test(sync));
}

// ── 5. Doručenky se nesmí ztratit ani připsat dvakrát ───────────────────────
{
  ok('nepotvrzené doručenky se po převzetí zahodí',
    /NEPOTVRZENE = \[\];/.test(sync),
    '— server je drží dál nepotvrzené a pošle je k tomu stavu, který vyhrál');
}

// ── 6. Hlídač ticha to pořád hlásí ──────────────────────────────────────────
// Jednorázový konflikt je běžný (druhé zařízení). Teprve když se točí dokola,
// hráč o postup přichází soustavně — a to se musí dostat až k nám.
{
  ok('opakovaný konflikt se hlásí na server',
    /SYNC_KONFLIKTU_PO_SOBE \+\+?= ?1? ?>?=? ?3|\+\+SYNC_KONFLIKTU_PO_SOBE >= 3/.test(sync));
  ok('a hlídač ticha řekne i důvod',
    /SYNC_CHYBA = esc\(tx\('hra\.hru_mas_rozehranou_i_jinde'\)\);/.test(sync));
}

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
