// Vyslání techniků na všechny stojící stroje najednou.
//
// Co hlásil hráč se 2 359 prádlomaty, z nichž 2 021 stálo: „Nejde mi to
// opravit, a když postavím další prádelny a pak to refresnu, zmizí mi."
//
// Tlačítko „Vyslat techniky na všechny" volalo vyslatTechnika() v cyklu a ta
// po KAŽDÉM stroji uložila celý stav, překreslila mapu a sáhla na server pro
// trasu. Dva tisíce uložení mnohamegabajtového stavu, dva tisíce překreslení
// mapy nad tisíci místy a dva tisíce dotazů na /trasa. Prohlížeč se zasekl,
// technici nevyjeli — a protože fronta požadavků byla ucpaná, neprošlo ani
// uložení hry. Proto mizely i prádlomaty postavené potom.
//
// Čemu se tu brání:
//   • v dávce se neukládá, nepřekresluje ani nestahuje trasa,
//   • volající to musí udělat jednou na konci (jinak se nic neuloží vůbec),
//   • vyslání po JEDNOM se tím nesmí změnit,
//   • a hláška „nemáš základnu" se nesmí v dávce vysypat dvatisíckrát.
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
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));

// Skutečná funkce ze hry nad počítadly vedlejších účinků.
function kontext() {
  const c = { Date: Date, Math: Math, pocty: { save: 0, paint: 0, mapa: 0, auta: 0, sync: 0, trasa: 0, toast: 0 } };
  c.save = () => c.pocty.save++;
  c.paint = () => c.pocty.paint++;
  c.drawMap = () => c.pocty.mapa++;
  c.drawAuta = () => c.pocty.auta++;
  c.syncState = () => c.pocty.sync++;
  c.nactiTrasu = () => c.pocty.trasa++;
  c.toast = () => c.pocty.toast++;
  c.esc = (x) => String(x == null ? '' : x);
  c.tx = (k) => k;
  c.etaText = () => '';
  c.jeVPoruse = (u) => !!(u && u.porucha);
  c.vyjezdOdhad = (u) => (u && u.bezZakladny ? null
    : { zakladna: { lat: 50, lon: 14, name: 'sídlo' }, km: 10,
        zpusob: { kod: 'auto', nazev: 'autem' }, jizda: 1000, oprava: 500 });
  vm.createContext(c);
  vm.runInContext(telo(hra, 'vyslatTechnika') + '\nthis.vyslat = vyslatTechnika;', c);
  return c;
}
const stroj = () => ({ spotId: 'a', name: 'X', porucha: { od: 1 }, lat: 50, lon: 14 });

// ── Po jednom: beze změny ─────────────────────────────────────────────────
{
  const c = kontext();
  ok('po jednom se vyšle', c.vyslat(stroj()) === true);
  ok('a uloží se', c.pocty.save === 1, '— ' + c.pocty.save);
  ok('překreslí mapa', c.pocty.mapa === 1 && c.pocty.auta === 1);
  ok('srovná se se serverem', c.pocty.sync === 1);
  ok('a stáhne se trasa', c.pocty.trasa === 1, '— auto má jet po silnici, ne vzduchem');
  ok('hráč se to dozví', c.pocty.toast === 1);
}

// ── V dávce: nic z toho ───────────────────────────────────────────────────
{
  const c = kontext();
  let vyslano = 0;
  for (let i = 0; i < 2021; i++) if (c.vyslat(stroj(), true, true)) vyslano++;
  ok('v dávce se vyšlou všichni', vyslano === 2021, '— ' + vyslano);
  ok('a neuloží se ani jednou', c.pocty.save === 0,
    '— ' + c.pocty.save + '; dva tisíce uložení celého stavu prohlížeč nedá');
  ok('nepřekresluje se mapa', c.pocty.mapa === 0, '— ' + c.pocty.mapa);
  ok('nestahují se trasy', c.pocty.trasa === 0,
    '— ' + c.pocty.trasa + '; dva tisíce dotazů ucpou frontu i uložení hry');
  ok('a nevysype se dva tisíce hlášek', c.pocty.toast === 0, '— ' + c.pocty.toast);
}
{
  const c = kontext();
  const u = stroj(); u.bezZakladny = 1;
  for (let i = 0; i < 500; i++) c.vyslat(u, true, true);
  ok('ani hláška „nemáš základnu" se neopakuje', c.pocty.toast === 0, '— ' + c.pocty.toast);
  const c2 = kontext();
  const u2 = stroj(); u2.bezZakladny = 1;
  ok('po jednom ji ale hráč dostane', c2.vyslat(u2) === false && c2.pocty.toast === 1);
}
{
  const c = kontext();
  const u = stroj();
  c.vyslat(u, true, true);
  ok('výjezd se do stroje zapíše i v dávce', !!u.technik);
  ok('a podruhé se tentýž stroj nevyšle', c.vyslat(u, true, true) === false);
  const zdravy = { spotId: 'b', name: 'Y', lat: 50, lon: 14 };
  ok('na stroj bez poruchy se nejezdí', c.vyslat(zdravy, true, true) === false);
}

// ── Tlačítko musí uložit za celou dávku ───────────────────────────────────
const sheet = hra.slice(hra.indexOf("var vs = $('do-vsechny');"),
  hra.indexOf("[].forEach.call(document.querySelectorAll('#sheet-body [data-vada]')"));
ok('tlačítko posílá v dávce',
  /vyslatTechnika\(u, true, true\)/.test(sheet),
  '— bez třetího parametru je to zase uložení na každý stroj');
ok('a na konci uloží, překreslí a srovná se serverem',
  /if \(kolik\) \{\s*\n\s*save\(\); paint\(\); drawMap\(\); drawAuta\(\); syncState\(true\);/.test(sheet),
  '— jinak se nevyslání neuloží vůbec');
ok('řekne, kolik jich vyjelo', /veta\.servis_vyslano_davka/.test(sheet));
ok('a když nevyjel nikdo, řekne proč',
  /hra\.nemas_zakladnu_odkud_technika_poslat_2/.test(sheet));

const jednotlive = hra.slice(hra.indexOf("[data-vada]"), hra.indexOf("[data-kat]"));
ok('vyslání po jednom zůstalo po jednom',
  /vyslatTechnika\(najdiJednotku\(b\.getAttribute\('data-vada'\)\)\)/.test(jednotlive),
  '— tam uložení i trasa patří');

ok('text o dávce je v katalogu', !!cs['veta.servis_vyslano_davka']);

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
