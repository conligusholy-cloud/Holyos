// Vidí ostatní hráči moje prádlomaty?
//
// Tohle se jednou už stalo a nikdo si toho dlouho nevšiml: GET /spots vracel
// jen 2000 naposledy upravených záborů. Ve hře jich je přes čtyři tisíce,
// takže polovina míst byla pro ostatní hráče NEVIDITELNÁ — a protože se
// řadilo podle poslední změny, mizely celé země naráz. Kdo síť postavil a
// dál s ní nehýbal, zmizel konkurenci z mapy úplně.
//
// Čemu se tu brání:
//   • strop nesmí tiše uříznout kus mapy — a když se o něj zavadí, musí to
//     být vidět z odpovědi i v logu,
//   • zábory a zasíťovaná místa musí mít strop stejný, jinak se rozejdou,
//   • vyhazování prázdných polí (kvůli velikosti odpovědi) nesmí vyhodit to,
//     čím se místo na mapě kreslí,
//   • a hlavně nesmí naopak NIC PŘIDAT: nájem, skóre a podmínky smlouvy
//     konkurenci nepatří.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const acct = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');

// Skutečné funkce ze serveru, ne jejich opis.
const zacatek = acct.indexOf('function bezPrazdnych(o) {');
const konec = acct.indexOf('since: c.created_at,\n});') + 'since: c.created_at,\n});'.length;
ok('claimPub a bezPrazdnych se v souboru našly', zacatek > 0 && konec > zacatek);
const ctx = { console };
vm.createContext(ctx);
vm.runInContext(acct.slice(zacatek, konec) + '\nthis.claimPub = claimPub; this.bezPrazdnych = bezPrazdnych;', ctx);
const claimPub = ctx.claimPub;

const cizi = {
  spot_id: 'bogota-7', area_key: 'bogota', player_id: 42, nick: 'Tomas',
  model: 'max', rent: 31000, score: 88, name: 'Éxito', lat: 4.71, lon: -74.07,
  takeovers: 2, pozemek: false, pripojky: null, created_at: new Date(),
  vazano_do: new Date(), vypoved_mesicu: 3, vypoved_do: null,
  vyzyvatel_id: null, najemce_id: null, pozemek_majitel_id: null,
  pronajem_cena: null, pronajem_sit: false,
};
const firmy = { 42: { firma: 'Best Series', znak: '1-2-3' } };
const venku = claimPub(cizi, 99, firmy);   // kouká konkurent
const moje = claimPub(cizi, 42, firmy);    // kouká majitel

// ── Co na mapě zůstat MUSÍ ────────────────────────────────────────────────
['spot_id', 'area_key', 'id', 'nick', 'firma', 'model', 'lat', 'lon', 'name']
  .forEach((k) => ok('konkurent vidí ' + k, venku[k] !== undefined,
    '— bez toho se prádlomat na mapě nenakreslí'));
ok('a pozná, že není jeho', !venku.mine);
ok('majitel svoje místo pozná', moje.mine === true);

// ── Co se naopak ven dostat NESMÍ ─────────────────────────────────────────
['rent', 'score', 'vazano_do', 'vypoved_mesicu', 'vyzyva']
  .forEach((k) => ok('konkurent nevidí ' + k, venku[k] === undefined || venku[k] === null,
    '— podle toho by přeplácel s jistotou místo naslepo'));
ok('majiteli nájem zůstává', moje.rent === 31000);
ok('a skóre taky', moje.score === 88);
ok('vázanost smlouvy taky', !!moje.vazano_do);

// ── Prázdná pole se neposílají ────────────────────────────────────────────
ok('prázdná pole v odpovědi nejsou',
  !('najemce' in venku) && !('pronajem' in venku) && !('vyzyva' in venku),
  '— mapa jich veze tisíce, nully byly půlka odpovědi');
ok('a nepravda se taky neposílá', !('pozemek' in venku) && !('pripraveno' in venku));
ok('nula ale zůstává číslem',
  claimPub(Object.assign({}, cizi, { takeovers: 0 }), 99, firmy).takeovers === 0,
  '— vyhazuje se null a false, ne nula');
ok('odpověď o cizím místě se vejde pod 300 bajtů',
  JSON.stringify(venku).length < 300, '— ' + JSON.stringify(venku).length + ' B');

// ── Strop ─────────────────────────────────────────────────────────────────
const spots = acct.slice(acct.indexOf('const SPOTS_STROP'),
  acct.indexOf("// GET /account/podily"));
const strop = (acct.match(/const SPOTS_STROP = (\d+);/) || [])[1];
ok('strop už není 2000', Number(strop) > 2000, '— je ' + strop);
ok('strop pokrývá celou hru s rezervou', Number(strop) >= 20000,
  '— ve hře jsou přes čtyři tisíce prádlomatů a pozemky navíc');
ok('zábory i zasíťovaná místa mají strop stejný',
  (spots.match(/take: SPOTS_STROP/g) || []).length === 2,
  '— jinak by se ta dvě čísla rozešla');
ok('žádné číslo nezůstalo natvrdo', !/take: \d+/.test(spots));
ok('zkrácená odpověď se pozná', /zkraceno: rows\.length >= SPOTS_STROP/.test(spots),
  '— aby se to příště nehledalo přes hlášku od hráče');
ok('a zapíše se do logu', /console\.warn\('\[game\] GET \/spots naráží na strop/.test(spots));

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
