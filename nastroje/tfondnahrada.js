// Kolik fondům uniklo, než se výplata podílů opravila.
//
// Náhrada se platí z banky, takže na čísle záleží dvakrát: nikdo ho nemůže
// srovnat proti tomu, co firmy doopravdy zaplatily — nezaplatily nic.
// Počítá se jako plocha pod křivkou vzorkovaného výnosu, a tenhle test hlídá
// právě ty čtyři věci, kterými se dá plocha spočítat špatně:
//   • brát poslední sazbu na celé okno (přestřelí u fondu, který rostl),
//   • dopočítat začátek i podílu, který fond tehdy ještě nedržel,
//   • počítat i to, co už vyplatila sama oprava,
//   • poslat peníze za ztrátový podíl.
const NAHR = require('../services/game/fond-nahrada');

let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}

const H = 3600000;                 // hodina
const MESIC = NAHR.MESIC_MS;       // herní měsíc = 12 hodin
const T0 = Date.parse('2026-11-20T00:00:00Z');
const v = (al, fi, mesicne, kdy) => ({ aliance_id: al, firma_id: fi, mesicne, kdy: new Date(kdy) });

// Vzorky po hodině se stálou sazbou.
function rada(al, fi, mesicne, od, hodin) {
  const out = [];
  for (let i = 0; i < hodin; i++) out.push(v(al, fi, mesicne, od + i * H));
  return out;
}

(async () => {
  // 1. Stálý výnos přes celý herní měsíc = právě jedna měsíční výplata.
  let l = NAHR.spocti(rada(1, 9, 1200000, T0, 12), { zacatek: T0, konec: T0 + MESIC });
  ok('za herní měsíc se nasčítá jedna výplata',
    l.length === 1 && l[0].celkem === 1200000, '— ' + JSON.stringify(l[0] && l[0].celkem));

  // 2. Rostoucí výnos: každý vzorek platí jen do dalšího. Šest hodin po
  //    milionu a šest po dvou je půl a půl, ne dva miliony.
  l = NAHR.spocti(rada(1, 9, 1000000, T0, 6).concat(rada(1, 9, 2000000, T0 + 6 * H, 6)),
    { zacatek: T0, konec: T0 + MESIC });
  ok('každý vzorek platí jen do dalšího', l[0].celkem === 1500000, '— ' + l[0].celkem);

  // 3. Začátek se dopočítá jen podílu, který tu byl při prvním vzorku.
  //    Podíl, který se objevil až o tři hodiny později, fond tehdy nedržel.
  l = NAHR.spocti(rada(1, 9, 1200000, T0, 12).concat(rada(1, 8, 1200000, T0 + 3 * H, 9)),
    { zacatek: T0 - 4 * H, konec: T0 + MESIC });
  let d9 = l[0].podily.find((x) => x.firma_id === 9);
  let d8 = l[0].podily.find((x) => x.firma_id === 8);
  ok('podílu od začátku se dopočítá, co chybí před prvním vzorkem',
    d9.odhad === 400000, '— ' + d9.odhad);
  ok('pozdějšímu podílu se nedopočítává nic', d8.odhad === 0, '— ' + d8.odhad);

  // 4. Okno končí herní měsíc před opravou — ten už vyplatila oprava sama.
  const opraveno = T0 + 5 * MESIC;
  ok('konec okna je herní měsíc před opravou',
    NAHR.konecOkna(opraveno) === opraveno - MESIC, '— ' + (opraveno - NAHR.konecOkna(opraveno)));

  // 5. Vzorky za koncem okna se nepočítají.
  l = NAHR.spocti(rada(1, 9, 1200000, T0, 24), { zacatek: T0, konec: T0 + MESIC });
  ok('co je za koncem okna, se nepočítá', l[0].celkem === 1200000, '— ' + l[0].celkem);

  // 5b. Mezera ve vzorcích: poslední vzorek před koncem platí jen do konce
  //     okna, ne až k tomu dalšímu, který leží dávno za ním.
  l = NAHR.spocti(rada(1, 9, 1200000, T0, 6).concat([v(1, 9, 1200000, T0 + 20 * H)]),
    { zacatek: T0, konec: T0 + MESIC });
  ok('vzorek přes konec okna se ořízne', l[0].celkem === 1200000, '— ' + l[0].celkem);

  // 6. Ztrátový podíl fond doplácel — ale banka se omlouvá, nevymáhá.
  l = NAHR.spocti(rada(1, 9, -1200000, T0, 12), { zacatek: T0, konec: T0 + MESIC });
  ok('za ztrátový podíl se nic nebere', l[0].celkem === 0 && l[0].zmereno === -1200000,
    '— ' + JSON.stringify([l[0].celkem, l[0].zmereno]));

  // 7. Fondy se nesmí slít dohromady.
  l = NAHR.spocti(rada(1, 9, 1200000, T0, 12).concat(rada(2, 7, 600000, T0, 12)),
    { zacatek: T0, konec: T0 + MESIC });
  ok('každý fond dostane svoje', l.length === 2
    && l[0].aliance_id === 1 && l[0].celkem === 1200000
    && l[1].aliance_id === 2 && l[1].celkem === 600000,
    '— ' + JSON.stringify(l.map((f) => [f.aliance_id, f.celkem])));

  // 8. Bez vzorků se nevyplácí. Prázdná tabulka nesmí nikoho obdarovat.
  ok('bez vzorků se neposílá nic', NAHR.spocti([]).length === 0);

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
