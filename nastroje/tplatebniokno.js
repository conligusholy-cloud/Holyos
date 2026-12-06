// Okno „Zaplatit kartou".
//
// Je jedno pro všechno, co se kupuje za skutečné peníze: balíčky laundry,
// infolinku, kampaň, rámec — a taky KUSOVÉ věci (bleskové převzetí, dovoz,
// obhlídky). Jenže kusové věci spadly do větve pro laundry, takže se u nich
// počítalo „za korunu dostaneš X L$". Vycházela z toho nula a okno hlásilo:
//
//   Rámec a zástava v bance   +0 L$
//   Cena                      49 Kč
//   Za 1 Kč                   0 L$
//   Laundry jsou herní měna bez jakékoli hodnoty…
//
// Hráč z toho nepochopil, co si kupuje. Tenhle test pouští SKUTEČNOU funkci
// buyCash z game.js a kouká, co z ní vyleze.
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

// Falešná hra: jen tolik, kolik buyCash opravdu potřebuje. Texty jdou ze
// skutečného katalogu, ať se pozná, když klíč zmizí.
function spust(polozka, kam) {
  let html = '';
  const ctx = {
    Math: Math, Number: Number, String: String, Array: Array, Object: Object,
    CASH_CAT: [], LINKA_CAT: [], KAMPAN_CAT: [], OBHLIDKY_CAT: [],
    PREPAD_CAT: null, DOVOZ_CAT: null, RAMEC: { uroven: 0, balicky: [] },
    ME: { first_name: 'Jan', last_name: 'Holý', has_details: true },
    sheet: (h) => { html = h; },
    toast: () => null, detailsSheet: () => null,
    $: () => ({ onclick: null, disabled: false }),
    apiJson: () => ({ then: () => ({ catch: () => null }) }),
    tx: (k) => { const v = KAT[k]; return typeof v === 'string' ? v : k; },
    esc: (x) => String(x == null ? '' : x),
    polNazev: (x) => (KAT['obchod.' + x.kind + '.name'] || x.kind),
    polKratce: (x) => (KAT['obchod.' + x.kind + '.short'] || ''),
    cenaReal: (x) => x + ' Kč',
    kcFull: (x) => x + ' L$',
    tCislo: (x) => String(x),
    sMenou: (x) => x + ' Kč',
    pct: (x) => x + ' %', navstevnostBez: () => 0, kampanTrzby: () => 0,
    dobaSlovy: (x) => x + ' dnů', etaText: (x) => String(x),
    maLinku: () => false, linkaZbyva: () => 0, ramecStrop: () => 0,
    kampanBezi: () => false, cenaDen: (x) => x + ' Kč',
  };
  // PREPAD_CAT a DOVOZ_CAT jsou jedna položka, ostatní seznamy — tak je hra drží.
  ctx[kam] = (kam === 'PREPAD_CAT' || kam === 'DOVOZ_CAT') ? polozka : [polozka];
  vm.createContext(ctx);
  vm.runInContext(telo(hra, 'buyCash') + '\nthis.buyCash = buyCash;', ctx);
  ctx.buyCash(polozka.kind);
  return html;
}

// ── Kusová položka: bleskové převzetí ─────────────────────────────────────
const prepad = spust({ kind: 'prepad', price_czk: 49 }, 'PREPAD_CAT');
ok('okno se vůbec poskládalo', prepad.length > 50);
ok('říká, co si hráč kupuje',
  prepad.indexOf(KAT['obchod.prepad.short']) > 0,
  '— bez toho je to jen sloupec čísel');
ok('neplete tam rámec a zástavu v bance',
  prepad.indexOf(KAT['hra.ramec_a_zastava_v_bance']) < 0,
  '— bleskové převzetí s bankou nemá nic společného');
ok('nepočítá „za korunu dostaneš nula L$"',
  prepad.indexOf('0 L$') < 0, '— vycházela z toho nula a vypadalo to rozbitě');
ok('a netvrdí, že jsou to laundry',
  prepad.indexOf(KAT['hra.laundry_jsou_herni_mena_bez']) < 0);
ok('místo toho vysvětlí, že je to kus', prepad.indexOf(KAT['hra.kus_fine']) > 0);
ok('cena tam zůstala', prepad.indexOf('49 Kč') > 0);
ok('a kdo platí taky', prepad.indexOf('Jan Holý') > 0);

// ── Kusová položka s počtem: obhlídky ─────────────────────────────────────
const obh = spust({ kind: 'obhlidka50', price_czk: 49, mist: 50 }, 'OBHLIDKY_CAT');
ok('u obhlídek je vidět, kolik míst prověří',
  obh.indexOf(KAT['hra.prout_proveris_mist']) > 0 && obh.indexOf('>50<') > 0,
  '— to je jediné číslo, podle kterého se balíčky liší');
ok('a taky nepočítá laundry za korunu', obh.indexOf('0 L$') < 0);

// ── Balíček laundry se NESMÍ rozbít ───────────────────────────────────────
const cash = spust({ kind: 'cash100', price_czk: 100, laundry: 1000000, per_czk: 10000 },
  'CASH_CAT');
ok('u balíčku laundry se pořád píše, kolik jich bude',
  cash.indexOf(KAT['hra.ramec_a_zastava_v_bance']) > 0 && cash.indexOf('1000000 L$') > 0);
ok('i kolik jich je za korunu', cash.indexOf('10000 L$') > 0);
ok('a že je zpátky nesměníš', cash.indexOf(KAT['hra.laundry_jsou_herni_mena_bez']) > 0);

// ── Infolinka taky ne ─────────────────────────────────────────────────────
const linka = spust({ kind: 'linka400', price_czk: 499, dnu: 7, za_den: 71 }, 'LINKA_CAT');
ok('u infolinky se pořád píše, jak dlouho poběží',
  linka.indexOf(KAT['hra.infolinka_pobezi']) > 0);
ok('a kolik stojí den', linka.indexOf(KAT['hra.za_den']) > 0);

ok('text o kusu je v katalogu', !!KAT['hra.kus_fine']);
ok('text o prověřených místech je v katalogu', !!KAT['hra.prout_proveris_mist']);

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
