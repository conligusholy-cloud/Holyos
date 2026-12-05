// Co ve fondu čeká na druhou stranu: lhůta a stažení hlasováním.
//
// Protinávrh fondu na nabídku zvenčí a zpětný odkup, na který majitel
// teprve shání peníze, viselo v panelu napořád: stáhnout je směl jen autor,
// a ten je u obou někdo, kdo ve fondu není. Členové se dívali na karty,
// se kterými nemohli nic udělat.
//
// Dvě cesty ven a obě se musí shodnout na tom, čeho se týkají — klient,
// server i úklid. Kdyby se rozešly, zhaslo by i rozhodnutí, které čeká jen
// na to, až někdo z členů zmáčkne tlačítko.
const fs = require('fs');
const path = require('path');
const LH = require('../services/game/fond-lhuta');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}

const H = 3600000;
const TED = Date.parse('2026-12-05T12:00:00Z');
const n = (id, druh, stav, doZa) => ({ id, druh, stav, do: new Date(TED + doZa * H) });

(async () => {
  // ─── Čeho se to týká ───────────────────────────────────────────────────────
  ok('protinávrh čeká na druhou stranu',
    LH.cekaNaDruhouStranu(n(1, 'nabidka', 'protinavrh', -1)));
  ok('schválená nabídka zvenčí taky',
    LH.cekaNaDruhouStranu(n(2, 'nabidka', 'prijat', -1)));
  ok('a schválený zpětný odkup taky',
    LH.cekaNaDruhouStranu(n(3, 'odkup_zpet', 'prijat', -1)));
  // Tohle je ta hranice, na které záleží: vnitřní rozhodnutí čeká jen na
  // člena s tlačítkem. Nechat ho zhasnout = hlasovat znovu o tomtéž.
  ok('schválený nákup fondu NEČEKÁ na nikoho zvenčí',
    !LH.cekaNaDruhouStranu(n(4, 'koupit', 'prijat', -1)));
  ok('ani schválená výplata členům',
    !LH.cekaNaDruhouStranu(n(5, 'vyplatit', 'prijat', -1)));
  ok('a rozhlasované se nepočítá vůbec',
    !LH.cekaNaDruhouStranu(n(6, 'nabidka', 'bezi', -1)));

  // ─── Lhůta ────────────────────────────────────────────────────────────────
  const vse = [n(1, 'nabidka', 'protinavrh', -1), n(2, 'odkup_zpet', 'prijat', -48),
    n(3, 'nabidka', 'protinavrh', 5), n(4, 'koupit', 'prijat', -100),
    n(5, 'vyplatit', 'prijat', -100)];
  const pad = LH.kProsli(vse, TED).map((x) => x.id);
  ok('propadne to, čemu lhůta doběhla', pad.indexOf(1) >= 0 && pad.indexOf(2) >= 0,
    '— ' + JSON.stringify(pad));
  ok('co má lhůtu ještě před sebou, zůstává', pad.indexOf(3) < 0, '— ' + JSON.stringify(pad));
  ok('vnitřní rozhodnutí nezhasne ani po sto hodinách',
    pad.indexOf(4) < 0 && pad.indexOf(5) < 0, '— ' + JSON.stringify(pad));
  // Chybějící datum je chyba dat, ne důvod zahodit někomu rozjednaný obchod.
  ok('bez platné lhůty se nic neruší',
    LH.kProsli([{ id: 9, druh: 'nabidka', stav: 'protinavrh', do: null }], TED).length === 0);

  // ─── Klient a server se musí shodnout ─────────────────────────────────────
  // Dvě různá „čeká na druhou stranu" by znamenala tlačítko, které server
  // odmítne, nebo kartu, která zhasne, i když na ní tlačítko nikdy nebylo.
  const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
  const rt = fs.readFileSync(path.join(KOREN, 'routes/game-trade.routes.js'), 'utf8');
  ok('klient zná stejné pravidlo',
    /function cekaNaDruhouStranu\(n\)[\s\S]{0,320}'odkup_zpet'/.test(hra));
  ok('server zná stejné pravidlo',
    /CEKA_NA_DRUHOU_STRANU[\s\S]{0,320}'odkup_zpet'/.test(rt));
  ok('tlačítko na stažení je jen u těch karet',
    /cekaNaDruhouStranu\(n\)\)\s*\{[\s\S]{0,200}data-fond-stahnout-navrh/.test(hra));
  ok('server stáhne jen to, co čeká na druhou stranu',
    /druh === 'stahnout'[\s\S]{0,700}CEKA_NA_DRUHOU_STRANU\(cil\)[\s\S]{0,400}navrh_stahnout_nejde/.test(rt));
  ok('a při provedení to ověří znovu',
    /n\.druh === 'stahnout'[\s\S]{0,500}!CEKA_NA_DRUHOU_STRANU\(cil\)/.test(rt));
  ok('stažení má vlastní práh',
    require('../services/game/fond').prahDruhu('stahnout') != null);

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
