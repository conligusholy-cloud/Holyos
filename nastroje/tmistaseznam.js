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
ok('a ví, jak staré je má', /CLAIMS_AT = Date\.now\(\);/.test(hra));
ok('zbytečně se neptá dokola', /if \(Date\.now\(\) - CLAIMS_AT < 15000\) return false;/.test(hra));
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
  /occupied\) \{ CLAIMS\[spotId\] = r\.j\.occupied; mistaPrekresli\(\); \}/.test(hra)
    && /occupied\) \{ CLAIMS\[sp\.id\] = r\.j\.occupied; mistaPrekresli\(\); \}/.test(hra),
  '— míst s occupied: ' + (occ.length - 1));
ok('překreslí se jen otevřený seznam, ne cokoli jiného',
  /function mistaPrekresli\(\) \{[\s\S]{0,200}net-mista[\s\S]{0,120}paintMista\(\);/.test(hra));
// Zábor pozemku bez stroje jde tou samou cestou a lhal stejně.
ok('totéž platí pro zábor pozemku bez stroje',
  /!r\.j\.occupied\.mine[\s\S]{0,200}mistaPrekresli\(\);/.test(hra));

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nSedí.');
process.exit(chyb ? 1 : 0);
