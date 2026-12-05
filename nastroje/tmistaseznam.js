// Seznam míst: co je v něm doopravdy volné a co je to za místo.
//
// Hráč si ze seznamu vybíral „volná" místa a hra mu je jedno po druhém
// odmítala: tady už stojíš, tohle máš zabrané. Zábor bez stroje se totiž
// počítal mezi volná — koupená zem, natažené přípojky i místo visící na
// Market place vypadaly stejně jako kus louky, který nedrží nikdo.
//
// A druhá věc: „volné · nájem žádný — pozemek" je hádanka. Hráč potřebuje
// vědět tři různé věci — jestli se tam platí nájem, jestli se ta zem dá
// koupit, nebo jestli ji už koupenou má.
//
// Testuje se SKUTEČNÝ kód vytažený z game.js, ne jeho opis.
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
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));

// ─── Co je volné ─────────────────────────────────────────────────────────────
function seznam(claims, units) {
  const ctx = {
    S: { revealed: { a: 1, b: 1, c: 1, d: 1 }, units: units || [],
      areas: { mesto: { name: 'Brno', spots: [
        { id: 'a', name: 'Tesco', score: 90 }, { id: 'b', name: 'Albert', score: 80 },
        { id: 'c', name: 'PENNY', score: 70 }, { id: 'd', name: 'Lidl', score: 60 }] } } },
    CLAIMS: claims || {}, Object, Math, String,
  };
  vm.createContext(ctx);
  vm.runInContext(telo(hra, 'vsechnaMista'), ctx);
  return ctx.vsechnaMista();
}
const stav = (l, id) => (l.find((x) => x.sp.id === id) || {}).stav;

// Nic nedrží nikdo → volné. To je jediný případ, kdy to slovo platí.
const prazdno = seznam({}, []);
ok('místo, které nedrží nikdo, je volné', stav(prazdno, 'a') === 'volna');
ok('a jsou volná všechna', prazdno.filter((x) => x.stav === 'volna').length === 4);

// Zábor bez stroje — koupená zem, přípojky, místo na Market place.
const sZaborem = seznam({ a: { mine: true, model: '', pozemek: true } }, []);
ok('vlastní zábor bez stroje není volný', stav(sZaborem, 'a') !== 'volna');
ok('a počítá se mezi moje', stav(sZaborem, 'a') === 'moje');
ok('ostatní místa zůstanou volná',
  sZaborem.filter((x) => x.stav === 'volna').length === 3);
ok('a řádek si ten zábor nese s sebou',
  !!(sZaborem.find((x) => x.sp.id === 'a') || {}).zabor);

// Stroj na místě pořád znamená moje; cizí zábor znamená konkurenci.
const sStrojem = seznam({}, [{ spotId: 'b', eco: { model: 'flex' } }]);
ok('stroj na místě je moje', stav(sStrojem, 'b') === 'moje');
const sCizim = seznam({ c: { mine: false, model: 'max', nick: 'Josef' } }, []);
ok('cizí zábor je konkurence', stav(sCizim, 'c') === 'cizi');
// Druhé stání na vlastním pozemku (id „místo#1") patří k témuž místu.
const sDalsim = seznam({}, [{ spotId: 'd#1', eco: { model: 'mini' } }]);
ok('další stání na pozemku drží místo taky', stav(sDalsim, 'd') === 'moje');

// ─── Co je to za místo ───────────────────────────────────────────────────────
// Tohle hráč potřebuje vidět v řádku, ne až po rozkliknutí.
const radek = hra.slice(hra.indexOf('function mistoRadek(r)'),
  hra.indexOf('function paintMista()'));
ok('řádek rozlišuje nájem od koupě',
  /mista\.k_pronajmu/.test(radek) && /mista\.ke_koupi/.test(radek));
ok('a koupenou zem od obojího', /mista\.koupena_zem/.test(radek));
ok('u pozemku ke koupi stojí cena', /pozemekCena\(sp\)/.test(radek));
ok('u pronájmu stojí nájem', /rentOf\(sp\)/.test(radek));
ok('zábor řekne, co na něm chybí',
  /mista\.chybi_pripojky/.test(radek) && /mista\.pripraveno/.test(radek));
ok('a jestli visí na Market place',
  /trhMoje\(sp\.id\)/.test(radek) && /mista\.visi_na_marketu/.test(radek));
ok('u vlastního stroje je vidět koupená zem',
  /mamPozemek\(sp\.id\) \? ' · ' \+ esc\(tx\('mista\.koupena_zem'\)\)/.test(radek));
// Mrtvá hláška „nájem žádný — pozemek" byla to, co hráče pletlo.
ok('stará hádanka „nájem žádný — pozemek" je pryč',
  radek.indexOf('hra.zadny_pozemek') < 0);
['mista.k_pronajmu', 'mista.ke_koupi', 'mista.koupena_zem', 'mista.zabrano',
  'mista.pripraveno', 'mista.chybi_pripojky', 'mista.visi_na_marketu',
  'veta.pozemek_za'].forEach((k) => ok('katalog má ' + k, !!KAT[k]));

// ─── Čerstvost ───────────────────────────────────────────────────────────────
// „Tohle místo už někdo obsadil přede mnou" chodilo i proto, že se hra ptala,
// kdo kde stojí, jen jednou za pětačtyřicet vteřin.
ok('otevření seznamu si vyžádá čerstvé zábory',
  /else if \(kam === 'mista'\) \{ mistaObnov\(\); paintMista\(\); \}/.test(hra));
ok('a ví, jak staré je má', /MISTA_AT = Date\.now\(\);/.test(hra));
ok('zbytečně se neptá dokola', /if \(Date\.now\(\) - MISTA_AT < 15000\) return false;/.test(hra));
// Tahle past stála dva pokusy o opravu: velký dotaz na mapu je zkrácený na
// dva tisíce záborů, ale značil si data jako čerstvá — a tím umlčel adresný
// dotaz, který jediný říká pravdu. Po každém načtení hry ukazoval seznam
// zase ten zkrácený obrázek.
ok('adresný dotaz má vlastní hodiny',
  /var MISTA_AT = 0;/.test(hra) && !/Date\.now\(\) - CLAIMS_AT/.test(hra));
ok('a velký dotaz je nestaví, naopak si o něj řekne',
  /CLAIMS_AT = Date\.now\(\);[\s\S]{0,400}MISTA_AT = 0;/.test(hra));
// Otevřít záložku nestačí: hráč se na seznam dívá minuty a za tu dobu mu
// místo sebere někdo jiný. Dokud se seznam sám neobnovoval, dozvěděl se to
// až po kliknutí — „hned první zase obsazené".
ok('otevřený seznam se obnovuje sám',
  /net-mista'\)\.classList\.contains\('hidden'\)\) \{ mistaObnov\(\); paintMista\(\); \}/.test(hra));

// A hlavně: když server stavbu odmítne slovy „tohle místo mezitím obsadil
// někdo jiný", posílá s tím i to, kdo tam stojí. Zapsat si to a překreslit
// mapu nestačilo — v seznamu míst to dál viselo mezi volnými, hráč to zkusil
// znovu a dostal tutéž hlášku.
const occ = hra.split('occupied');
ok('o zabraném místě se hra dozví ze samotného odmítnutí',
  hra.indexOf('r.j.occupied') > 0);
ok('a seznam míst se po tom hned překreslí',
  /occupied\) \{ zapisZabor\(spotId, r\.j\.occupied\); mistaPrekresli\(\); \}/.test(hra)
    && /occupied\) \{ zapisZabor\(sp\.id, r\.j\.occupied\); mistaPrekresli\(\); \}/.test(hra),
  '— míst s occupied: ' + (occ.length - 1));
// A ten zápis musí přežít velký dotaz na mapu: ten je zkrácený na dva tisíce
// záborů, takže by místo po pětačtyřiceti vteřinách zase vypadalo volně.
ok('a přežije i velký dotaz na mapu',
  /function zapisZabor\(spotId, c\) \{[\s\S]{0,160}CLAIMS_NAVIC\[spotId\] = c;/.test(hra)
    && /Object\.keys\(CLAIMS_NAVIC\)\.forEach\(function \(k\) \{ CLAIMS\[k\] = CLAIMS_NAVIC\[k\]; \}\);/.test(hra));
ok('překreslí se jen otevřený seznam, ne cokoli jiného',
  /function mistaPrekresli\(\) \{[\s\S]{0,200}net-mista[\s\S]{0,120}paintMista\(\);/.test(hra));
// Zábor pozemku bez stroje jde tou samou cestou a lhal stejně.
ok('totéž platí pro zábor pozemku bez stroje',
  /!r\.j\.occupied\.mine[\s\S]{0,200}mistaPrekresli\(\);/.test(hra));

// ─── Odkud se bere, kdo kde stojí ────────────────────────────────────────────
// Tohle byla ta pravá příčina. Velký dotaz na mapu vrací nejvýš dva tisíce
// záborů seřazených od naposledy změněného; jakmile jich je ve hře víc, ty
// starší se do odpovědi nevejdou. Co klient nevidí, pokládá za volné — a čím
// déle místo někdo držel, tím spíš vypadalo prázdné.
ok('seznam se ptá adresně na místa, která hráč zná',
  /apiJson\('\/spots\/stav', \{ ids: ids \}\)/.test(hra)
    && /var ids = vsechnaMista\(\)\.map\(/.test(hra));
ok('a co se nevrátilo, přestane být cizí zábor',
  /if \(CLAIMS\[id\] && !CLAIMS\[id\]\.mine\) delete CLAIMS\[id\];/.test(hra));
// Vlastní místo se nemaže: server může odpovědět neúplně a smazat si vlastní
// zábor kvůli výpadku je horší než ho tam nechat.
ok('vlastní zábor se kvůli výpadku nemaže',
  !/delete CLAIMS\[id\];\s*\n\s*delete CLAIMS_NAVIC\[id\];/.test(hra)
    && /if \(CLAIMS_NAVIC\[id\] && !CLAIMS_NAVIC\[id\]\.mine\) delete CLAIMS_NAVIC\[id\];/.test(hra));
const ucty = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
ok('server takovou cestu má', /router\.post\('\/spots\/stav'/.test(ucty));
ok('a odpovídá přesně na to, na co se ptáme',
  /where: \{ spot_id: \{ in: ids \} \}/.test(ucty) && !/take: 2000[\s\S]{0,200}spot_id: \{ in: ids \}/.test(ucty));
ok('dotaz má rozumný strop', /\.slice\(0, 1200\)/.test(ucty));

// Hromadná obnova běží nejvýš jednou za patnáct vteřin a hráč klikne dřív.
// Pak si otevře stavbu na místě, které už někdo vzal, vyplní ji — a teprve
// pak se dozví, že to nejde. Jeden dotaz na jedno id je levnější.
const ot = hra.slice(hra.indexOf('function otevriMisto(id) {'),
  hra.indexOf('function paintStroje('));
ok('volné místo se před otevřením ověří',
  /apiJson\('\/spots\/stav', \{ ids: \[r\.sp\.id\] \}\)/.test(ot));
ok('a jen volné — na vlastní ani cizí se server neptá zbytečně',
  /if \(r\.stav !== 'volna'\) return spotSheet\(r\.sp, r\.areaId\);/.test(ot));
ok('obsazené se zapíše a seznam se překreslí',
  /zapisZabor\(r\.sp\.id, c\);[\s\S]{0,80}mistaPrekresli\(\);/.test(ot));
// Mezi hláškou „obsadil ho někdo jiný" a koncem obsluhy nesmí zbýt otevření
// stavby — jinak by se hráči panel otevřel i tak a hláška by byla k ničemu.
const poHlasce = ot.slice(ot.indexOf("toast(tx('veta.misto_obsadil'"), ot.indexOf('}).catch'));
ok('stavba se v tom případě vůbec neotevře',
  poHlasce.length > 0 && poHlasce.indexOf('spotSheet') < 0, '— ' + poHlasce.trim().slice(0, 70));
// Výpadek serveru nesmí hráči zavřít stavbu: když se nedovoláme, otevře se.
ok('když se server neozve, hra nebrání ve stavbě',
  /\}\)\.catch\(function \(\) \{ spotSheet\(r\.sp, r\.areaId\); \}\);/.test(ot));
ok('vlastní zábor se otevře normálně', /if \(c\.mine\) return spotSheet/.test(ot));
ok('katalog má hlášku o obsazení', !!KAT['veta.misto_obsadil']);

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nSedí.');
process.exit(chyb ? 1 : 0);
