// Zaplacení oprav po katastrofách najednou.
//
// Katastrofu (požár, vytopení, vichřice) technik nespraví — oprava se platí.
// Hráč s dvěma tisíci prádlomaty jich měl dvě stě najednou a musel je proklikat
// po jedné; každé kliknutí přitom uložilo celý stav a překreslilo mapu.
//
// Čemu se tu brání:
//   • platí se od NEJLEVNĚJŠÍ, takže když hotovost nestačí na všechny,
//     rozjede se jich co nejvíc,
//   • nikdy se neutratí víc, než na co hráč má,
//   • v dávce se neukládá po každém stroji (volající to udělá jednou),
//   • a zaplacení po jednom se tím nesmí změnit.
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

function kontext(hotovost, stroje) {
  const c = { Date: Date, Math: Math, MONTH_MS: 43200000,
    S: { cash: hotovost, units: stroje },
    pocty: { save: 0, paint: 0, mapa: 0, sync: 0, toast: 0, zapis: 0 } };
  c.save = () => c.pocty.save++;
  c.paint = () => c.pocty.paint++;
  c.drawMap = () => c.pocty.mapa++;
  c.syncState = () => c.pocty.sync++;
  c.toast = () => c.pocty.toast++;
  c.zapis = () => c.pocty.zapis++;
  c.esc = (x) => String(x == null ? '' : x);
  c.tx = (k) => k;
  c.etaText = () => '';
  c.kcFull = (x) => String(x);
  vm.createContext(c);
  ['zaplatOpravu', 'katastrofyKOprave', 'opravyDoHotovosti'].forEach((f) => {
    vm.runInContext(telo(hra, f), c);
  });
  vm.runInContext('this.zaplat = zaplatOpravu; this.fronta = katastrofyKOprave;'
    + ' this.doHotovosti = opravyDoHotovosti;', c);
  return c;
}
const kat = (jmeno, platim) => ({ spotId: jmeno, name: jmeno,
  katastrofa: { t: 'Požár', platim: platim, dnu: 3, hotovo: null } });

// ── Pořadí: od nejlevnější ────────────────────────────────────────────────
{
  const c = kontext(1000, [kat('a', 500), kat('b', 100), kat('c', 300)]);
  ok('fronta jde od nejlevnější',
    c.fronta().map((u) => u.spotId).join(',') === 'b,c,a',
    '— ' + c.fronta().map((u) => u.spotId).join(','));
  ok('zaplacené už ve frontě nejsou',
    (function () { c.zaplat(c.fronta()[0], true); return c.fronta().length === 2; })());
}
// ── Hotovost je strop ─────────────────────────────────────────────────────
{
  const c = kontext(450, [kat('a', 500), kat('b', 100), kat('c', 300)]);
  const odhad = c.doHotovosti(c.fronta());
  ok('odhad spočítá, kolik jich hotovost utáhne',
    odhad.kolik === 2 && odhad.cena === 400, '— ' + JSON.stringify(odhad));
  let kolik = 0, cena = 0;
  c.fronta().forEach((u) => { const p = u.katastrofa.platim; if (c.zaplat(u, true)) { kolik++; cena += p; } });
  ok('zaplatí se jen ty, na které hotovost stačí', kolik === 2 && cena === 400,
    '— ' + kolik + ' za ' + cena);
  ok('a hotovost nejde do mínusu', c.S.cash === 50, '— ' + c.S.cash);
  ok('na dražší zůstane stát', c.fronta().length === 1 && c.fronta()[0].spotId === 'a');
}
{
  const c = kontext(50, [kat('a', 500)]);
  ok('bez hotovosti se nezaplatí nic', c.zaplat(c.fronta()[0], true) === false);
  ok('a hotovost zůstane', c.S.cash === 50);
  ok('ani se to v dávce nehlásí', c.pocty.toast === 0,
    '— dvě stě hlášek „nemáš dost" za sebou je k ničemu');
}
// ── Dávka neukládá, jednotlivá oprava ano ─────────────────────────────────
{
  const c = kontext(1e9, Array.from({ length: 200 }, (_, i) => kat('s' + i, 1000)));
  c.fronta().forEach((u) => c.zaplat(u, true));
  ok('dvě stě oprav v dávce neuloží ani jednou', c.pocty.save === 0, '— ' + c.pocty.save);
  ok('a nepřekreslí mapu', c.pocty.mapa === 0, '— ' + c.pocty.mapa);
  ok('do výdajů se ale zapíše každá', c.pocty.zapis === 200, '— ' + c.pocty.zapis);
}
{
  const c = kontext(1e6, [kat('a', 1000)]);
  ok('po jedné se zaplatí', c.zaplat(c.fronta()[0]) === true);
  ok('uloží se', c.pocty.save === 1);
  ok('srovná se se serverem', c.pocty.sync === 1);
  ok('a hráč se to dozví', c.pocty.toast === 1);
}
{
  const c = kontext(1e6, [kat('a', 1000)]);
  const u = c.S.units[0];
  c.zaplat(u, true);
  ok('zaplacená oprava dostane termín dokončení', !!u.katastrofa.hotovo);
  ok('a podruhé se nezaplatí', c.zaplat(u, true) === false,
    '— jinak by se za tutéž škodu platilo dvakrát');
}

// ── Zapojení v panelu ─────────────────────────────────────────────────────
const sheet = hra.slice(hra.indexOf('function servisSheet() {'),
  hra.indexOf('function najdiJednotku(id) {'));
ok('tlačítko se nabídne, až když je co opravovat',
  /katastrofyKOprave\(\)\.length > 1/.test(sheet));
ok('a je na něm počet i částka',
  /veta\.servis_opravit_tlacitko/.test(sheet) && /u\.katastrofa\.platim/.test(sheet));
ok('vede na potvrzení, ne rovnou na placení',
  /ok2\.onclick = opravitVsechnySheet;/.test(sheet),
  '— utratit miliony jedním klepnutím se nesmí stát omylem');

const potvrzeni = hra.slice(hra.indexOf('function opravitVsechnySheet() {'),
  hra.indexOf('// Hotové opravy pustí stroj zpátky do provozu.'));
ok('potvrzení ukáže, kolik se zaplatí teď', /servis\.opravit_zaplatim/.test(potvrzeni));
ok('a kolik strojů zůstane stát', /servis\.opravit_zbyde/.test(potvrzeni));
ok('platí se v dávce', /zaplatOpravu\(u, true\)/.test(potvrzeni));
ok('a na konci se uloží jednou',
  /if \(kolik\) \{\s*\n\s*save\(\); paint\(\); drawMap\(\); syncState\(true\);/.test(potvrzeni));
ok('tlačítko se po klepnutí zamkne', /b\.disabled = true;/.test(potvrzeni),
  '— dvojklik by zaplatil dvakrát');
['servis.opravit_nadpis', 'servis.opravit_zaplatim', 'servis.opravit_zbyde',
  'veta.servis_opravit_tlacitko', 'veta.servis_opraveno']
  .forEach((k) => ok('text ' + k + ' je v katalogu', !!cs[k]));

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
