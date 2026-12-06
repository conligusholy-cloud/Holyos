// Bleskové převzetí: hromadné přeplacení cizích míst bez lhůt.
//
// Je to nejtvrdší věc, co se v té hře dá koupit — přepadený přijde o místa
// okamžitě a nemá jak zareagovat. Tím spíš musí platit hranice, které jsme
// si na ni dali, a tenhle test je hlídá ve zdroji serveru:
//   • vlastní pozemek se nepřebírá nikdy (není to lhůta, je to cizí majetek),
//   • nabídka musí být aspoň o pětinu vyšší, stejně jako u přeplacení po jednom,
//   • bez zaplaceného kusu se nestane nic a kus se spotřebuje právě jednou,
//   • přepadený dostane zprávu.
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const uct = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const routa = uct.slice(uct.indexOf("router.post('/spots/prepad'"),
  uct.indexOf("router.post('/spots/claim'"));

(async () => {
  ok('routa existuje', routa.length > 500);

  // Tohle je ta jediná hranice, kterou balíček neruší. Kdo si zem koupil,
  // nemá komu platit nájem — není co přeplácet.
  ok('vlastní pozemek se nepřebírá',
    /rows\.filter\(\(c\) => !c\.pozemek\)/.test(routa));
  ok('a když nezbyde nic jiného, akce se neprovede',
    /if \(!lze\.length\)[\s\S]{0,120}prepad_neni_co_vzit/.test(routa));

  // Zaplaceno se kontroluje PŘED tím, než se cokoli ukáže nebo stane.
  ok('bez koupeného kusu se nestane nic',
    /if \(!kus\) return res\.status\(409\)[\s\S]{0,80}prepad_nemas/.test(routa));
  const iKus = routa.indexOf('if (!kus)');
  const iRows = routa.indexOf('gameSpotClaim.findMany');
  ok('a kontroluje se dřív, než se sáhne na cizí místa', iKus > 0 && iRows > iKus,
    '— jinak by hráč dostal seznam toho, co by se stalo, kdyby zaplatil');
  // Dvě žádosti naráz nesmí spotřebovat jeden kus dvakrát.
  ok('kus se spotřebuje právě jednou',
    /updateMany\(\{\s*\n?\s*where: \{ id: kus\.id, used_at: null \}/.test(routa)
      && /if \(!vzal\.count\)/.test(routa));

  // Nabídka musí být aspoň o pětinu vyšší — stejně jako u přeplacení po jednom.
  ok('málo procent se odmítne',
    /1 \+ pct \/ 100 < TAKEOVER_MIN/.test(routa) && /prepad_malo_procent/.test(routa));
  ok('a nájem se opravdu zvedne o zadaná procenta',
    /Math\.ceil\(c\.rent \* \(1 \+ pct \/ 100\) \* koef\)/.test(routa),
    '— koef je příplatek za sjednanou vázanost a výpovědní dobu');

  // Místo musí přejít celé, ne napůl: bez běžící výpovědi a bez vázanosti,
  // jinak by na něm zůstala lhůta po předchozím majiteli.
  ['vypoved_do: null', 'vyzyvatel_id: null'].forEach((k) =>
    ok('po převzetí se čistí ' + k, routa.indexOf(k) > 0));
  // Vázanost se po předchozím majiteli NEDĚDÍ — nový majitel si ji sjednává
  // sám a platí za ni příplatek. Natvrdo zapsaná null by jeho volbu zahodila,
  // natvrdo zapsané datum by zdědilo lhůtu po tom, komu se místo vzalo.
  ok('vázanost si sjednává nový majitel',
    /vazano_do: doba \? new Date\(Date\.now\(\) \+ doba \* MESIC_MS\) : null,/.test(routa)
      && !/vazano_do: null,/.test(routa));
  ok('a připíše se, že místo změnilo majitele', /takeovers: \{ increment: 1 \}/.test(routa));
  // Stroj původního nájemce se musí vrátit na sklad, jinak ho server eviduje
  // na místě, kde už nestojí.
  ok('stroj přepadeného se vrací na sklad',
    /postaveno_at: null, spot_id: null/.test(routa));
  // Jen místa toho hráče, na kterého útočím — a jen ta, co pořád drží.
  ok('bere se jen od vybraného hráče',
    /where: \{ spot_id: \{ in: spoty \}, player_id: cil \}/.test(routa));
  ok('a zápis to ověří ještě jednou',
    /where: \{ spot_id: c\.spot_id, player_id: cil \}/.test(routa),
    '— mezi čtením a zápisem mohl místo získat někdo jiný');
  ok('na sebe sama útočit nejde', /cil === req\.player\.id/.test(routa));

  // Přepadený se to musí dozvědět. Bere se mu majetek.
  ok('přepadený dostane zprávu', /dor\.prepad_obet/.test(routa));
  ok('a je v ní, kdo a kolik mu vzal',
    /text_data: \{ p1: req\.player\.company \|\| req\.player\.nick, p2: vzata\.length \}/.test(routa));

  // Kus se nesmí dát „použít" v Kartách — tím by o něj hráč přišel klikem.
  ok('v Kartách se spálit nedá',
    /if \(PREPAD\[kind\]\) return res\.status\(409\)[\s\S]{0,100}prepad_se_pouzije_pri_prepadu/.test(uct));

  // Seznam cizích míst neprozradí podmínky smlouvy.
  const seznam = uct.slice(uct.indexOf("router.get('/spots/hrac/:id'"),
    uct.indexOf("router.post('/spots/prepad'"));
  ok('seznam cizích míst existuje', seznam.length > 200);
  ok('a posílá je přes claimPub, ne syrové',
    /claimPub\(c, req\.player\.id, firmy\)/.test(seznam),
    '— claimPub schová vázanost i výpovědní dobu před cizím');

  ok('balíček je v nabídce', /ALL = Object\.assign\([^)]*\bPREPAD\b[^)]*\)/.test(uct));
  // Cenu si Tomáš mění, takže se nepřipíná číslo. Připíná se TVAR: ceník je
  // v haléřích, a kdo tam napíše „49" místo „4900", prodává za 49 haléřů.
  const cenaPrepadu = Number((uct.match(/prepad: \{ kind: 'prepad', price: (\d+)/) || [])[1]);
  ok('balíček má cenu', Number.isFinite(cenaPrepadu));
  ok('a je v haléřích, celé koruny', cenaPrepadu % 100 === 0,
    '— ' + cenaPrepadu + ' h');
  ok('a dává smysl jako cena', cenaPrepadu >= 1000 && cenaPrepadu <= 200000,
    '— ' + (cenaPrepadu / 100) + ' Kč; „49" místo „4900" by znamenalo 49 haléřů');
  ['obchod.prepad.name', 'dor.prepad_obet', 'server.prepad_nemas',
    'server.prepad_malo_procent', 'server.prepad_neni_co_vzit']
    .forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
