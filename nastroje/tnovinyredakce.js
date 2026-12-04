// Zpráva od redakce v herních novinách.
//
// Noviny leží v databázi dny a čte je každý hráč, ne jen ten, komu se píše.
// Proto se do nich neukládá hotová česká věta, ale klíč do katalogu a údaje —
// jinak by Ital navždycky četl češtinu a zpětně se s tím nedá nic dělat.
// Tohle hlídá, že nová cesta „redakce" se chová stejně jako zprávy o zločinu.
const ZT = require('../services/game/zlocin-texty');
const TEXTY = require('../services/game/texty');

let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}

const zprava = (klic, udaje, ikona) => ({ text_kod: 'redakce',
  text_data: { klic, udaje: udaje || null, ikona: ikona || '' } });

(async () => {
  const cs = ZT.vykresli(zprava('fond_nahrada',
    { p1: 340329457, p2: 'EX ALTO HOLDING', p3: 221148951,
      p4: 'MEGA GROUP', p5: 69262999, p6: 'Pereme', p7: 49917507 }, '🏦'), 'cs');

  ok('zpráva má nadpis i text', !!cs.nadpis && cs.text.length > 200,
    '— nadpis ' + cs.nadpis.length + ' zn., text ' + cs.text.length + ' zn.');
  ok('ikona je před nadpisem', cs.nadpis.indexOf('🏦') === 0, '— ' + cs.nadpis.slice(0, 20));
  // Sloupce v databázi: nadpis 160, text 1200. Delší zpráva by se uřízla
  // uprostřed věty a nikdo by si toho nevšiml, dokud ji někdo nedočte.
  ok('vejde se do sloupců', cs.nadpis.length <= 160 && cs.text.length <= 1200,
    '— ' + cs.nadpis.length + ' / ' + cs.text.length);
  ok('žádná značka nezůstala nerozbalená', !/\{[a-z:0-9]+\}/.test(cs.nadpis + cs.text),
    '— ' + (cs.nadpis + cs.text).replace(/\s+/g, ' ').slice(0, 120));
  ok('čísla jsou v textu rozepsaná', cs.text.indexOf('340') >= 0 && cs.text.indexOf('221') >= 0);
  ok('jména fondů prošla beze změny',
    cs.text.indexOf('EX ALTO HOLDING') >= 0 && cs.text.indexOf('Pereme') >= 0);

  // Jádro věci: hotová věta se neukládá, skládá se u čtenáře. Zkouší se na
  // podstrčeném klíči, aby test platil i den před překladem — jinak by
  // zhasínal pokaždé, když se do novin přidá nová zpráva.
  const kat = TEXTY._katalogy;
  kat.cs['noviny.zkouska.nadpis'] = 'Česky {p1}';
  kat.cs['noviny.zkouska.text'] = 'Česky text {p1}';
  kat.en['noviny.zkouska.nadpis'] = 'English {p1}';
  kat.en['noviny.zkouska.text'] = 'English text {p1}';
  const vCs = ZT.vykresli(zprava('zkouska', { p1: 7 }), 'cs');
  const vEn = ZT.vykresli(zprava('zkouska', { p1: 7 }), 'en');
  ok('zpráva se skládá u čtenáře, ne při zápisu',
    vCs.nadpis === 'Česky 7' && vEn.nadpis === 'English 7',
    '— ' + vCs.nadpis + ' / ' + vEn.nadpis);

  // Chybějící klíč nesmí vypadat jako zpráva. Jméno klíče v novinách by bylo
  // horší než záloha ve sloupcích.
  const nic = ZT.vykresli(Object.assign(zprava('tohle_neexistuje', null),
    { nadpis: 'Záloha', text: 'Záložní text' }), 'cs');
  ok('neznámý klíč se nevydává za zprávu',
    nic.nadpis === 'Záloha' && nic.text === 'Záložní text', '— ' + nic.nadpis);

  // Zprávy o zločinu se tím nesmí rozbít.
  const soud = ZT.vykresli({ text_kod: 'soud',
    text_data: { firma: 'Firma', skoda: 1000, hodin: 24 } }, 'cs');
  ok('zprávy o zločinu chodí dál', !!soud.nadpis && !!soud.text, '— ' + soud.nadpis);

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
