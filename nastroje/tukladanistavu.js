// Ukládání herního stavu: co rozhoduje v jakém pořadí a co se počítá do stropu.
//
// Z reklamace hráče Petulak s.r.o.: pod jedním účtem mu na notebooku a na
// telefonu běžely dvě nezávislé hry, které se osm dní nesrovnaly. Příčina
// byla v téhle routě a měla dvě části:
//
//   1. Do stropu se počítala i prozkoumaná města. Ta nejsou data hráče — hra
//      si je stáhla od nás a jen je posílá zpátky. U jeho sítě dělala 1 918 kB
//      z 2 928 kB při stropu 2 930 kB. Narazil na strop kvůli našim datům.
//   2. Velikost se kontrolovala DŘÍV než shoda verzí. Hra nad stropem tedy
//      nikdy nedostala 409 se stavem z druhého zařízení — dostala 413, nic
//      nepřevzala a počítala si svoje dál. Tak vznikly dvě hry.
//
// Obojí se tu hlídá, protože obojí se dá nevědomky vrátit jedním řádkem.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const LIMITY = require(path.join(KOREN, 'services/game/limity'));
const ucet = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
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

// Tělo routy /account/state ze souboru, ať se nezkouší opis, ale to, co běží.
function routa() {
  const i = ucet.indexOf("router.put('/account/state'");
  if (i < 0) throw new Error('routa /account/state v souboru není');
  // Konec se hledá podle ukončovacího řádku, ne počítáním závorek: v těle
  // jsou komentáře i řetězce se závorkami a naivní počítání na nich uřízne
  // půlku routy.
  const k = ucet.indexOf('\n});', i);
  if (k < 0) throw new Error('konec routy se nenašel');
  return ucet.slice(i, k + 4);
}
const TELO = routa();

// ── 1. Co se počítá do stropu ───────────────────────────────────────────────
{
  const mesta = { praha: 'x'.repeat(100000), brno: 'y'.repeat(100000) };
  const st = { cash: 5, units: [1, 2, 3], areas: mesta };
  ok('města se do velikosti nepočítají',
    LIMITY.velikostStavu(st) < 200, String(LIMITY.velikostStavu(st)));
  ok('ale zbytek stavu ano',
    LIMITY.velikostStavu({ units: 'z'.repeat(5000), areas: mesta }) > 5000);
  ok('celá velikost je proti tomu o města větší',
    JSON.stringify(st).length > 200000);
  ok('stav bez měst se měří celý',
    LIMITY.velikostStavu({ cash: 5 }) === JSON.stringify({ cash: 5 }).length);
  ok('prázdné vstupy nic neshodí',
    LIMITY.velikostStavu(null) === 0 && LIMITY.velikostStavu('ne') === 0);
  // Zděděné klíče do stavu hráče nepatří a nesmí do velikosti.
  function Divny() { this.cash = 1; }
  Divny.prototype.areas = 'x'.repeat(1000);
  Divny.prototype.cizi = 'y'.repeat(1000);
  ok('zděděné klíče se nepočítají', LIMITY.velikostStavu(new Divny()) < 50,
    String(LIMITY.velikostStavu(new Divny())));
}

// ── 2. Skutečná data hráče Petulak s.r.o. ───────────────────────────────────
// Jeho poměr: 1 918 kB města, 1 010 kB zbytek, strop 2 930 kB. Se starým
// měřením se neuložil, s novým se uloží s velkou rezervou.
{
  // Uložený stav měl 2 928 kB, tedy těsně pod stropem — jinak by se neuložil.
  // Tohle je to, co se pokusil uložit potom: o pár kilo víc.
  const st = { areas: { m: 'x'.repeat(1918 * 1024) }, units: 'u'.repeat(1015 * 1024) };
  ok('jeho další uložení na strop narazilo',
    JSON.stringify(st).length > LIMITY.STAV_MAX,
    Math.round(JSON.stringify(st).length / 1024) + ' kB');
  ok('a s novým se vejde s rezervou',
    LIMITY.velikostStavu(st) < LIMITY.STAV_MAX,
    Math.round(LIMITY.velikostStavu(st) / 1024) + ' kB z '
      + Math.round(LIMITY.STAV_MAX / 1024) + ' kB');
  ok('nesmysl se pořád odmítne',
    LIMITY.velikostStavu({ units: 'x'.repeat(LIMITY.STAV_MAX + 1) }) > LIMITY.STAV_MAX);
}

// ── 3. Pořadí: nejdřív shoda verzí, teprve pak strop ────────────────────────
{
  const iVerze = TELO.indexOf('VERZE.konflikt(');
  const iStrop = TELO.indexOf('velikostStavu(st)');
  ok('routa shodu verzí kontroluje', iVerze >= 0);
  ok('routa měří velikost přes velikostStavu', iStrop >= 0);
  ok('a dělá to AŽ ZA shodou verzí', iVerze >= 0 && iStrop >= 0 && iVerze < iStrop,
    'verze: ' + iVerze + ', strop: ' + iStrop);
  ok('velikost se nepočítá přes JSON.stringify(st) celý',
    TELO.indexOf('JSON.stringify(st).length') < 0);
  ok('strop si routa nedefinuje sama',
    ucet.indexOf("require('../services/game/limity')") >= 0
    && !/const STAV_MAX = \d/.test(ucet));
}

// ── 4. Doplnění měst musí zůstat úplně první ────────────────────────────────
// Bez nich by se velikost měřila ze značky '=' a strop by neplatil vůbec;
// a konflikt verzí by vrátil stav, ze kterého by si hra nemohla doplnit mapu.
{
  const iAreas = TELO.indexOf("st.areas === '='");
  ok('značka za města se doplní jako první',
    iAreas >= 0 && iAreas < TELO.indexOf('VERZE.konflikt('), String(iAreas));
}

// ── 5. Routa pustí skutečný stav, a ve správném pořadí ──────────────────────
// Tělo routy se spustí nanečisto nad falešným serverem. Tím se neověřuje opis
// zdrojáku, ale co se doopravdy stane.
function spust(opt) {
  const stav = { res: null, zapsano: 0 };
  const c = {
    console: { warn() {}, log() {} }, JSON: JSON, Number: Number, Math: Math,
    Date: Date, Array: Array, Object: Object, Promise: Promise,
    STAV_MAX: opt.strop == null ? LIMITY.STAV_MAX : opt.strop,
    velikostStavu: LIMITY.velikostStavu,
    stx: () => (k) => k,
    VERZE: { konflikt: () => !!opt.konflikt },
    // Města bydlí ve vlastním sloupci. Skutečná služba, ne atrapa — kdyby
    // rozdělování stavu přestalo fungovat, musí to spadnout tady.
    MESTA: require(path.join(KOREN, 'services/game/mesta')),
    zastavaPodlaha: async () => 0,
    odehranyCas: () => ({}),
    resHodnost: async () => {},
    require: (m) => (/strop$/.test(m) ? { zkontroluj: async () => {} } : {}),
    prisma: {
      $transaction: async () => { stav.zapsano++; return [{ state_rev: 9 }]; },
      gamePlayer: { update: (q) => { stav.data = q && q.data; return {}; } },
      gameDelivery: { updateMany: () => ({}) }
    },
    router: { put: (cesta, auth, fn) => { c.__fn = fn; } },
    requirePlayer: null
  };
  vm.createContext(c);
  vm.runInContext(TELO, c);
  const res = {
    status(n) { stav.res = { status: n }; return res; },
    json(j) { if (!stav.res) stav.res = { status: 200 }; stav.res.j = j; return res; }
  };
  return c.__fn({ body: { state: opt.state, rev: opt.rev },
    player: { id: 98, state: opt.ulozeno || null, state_rev: 40155 } },
  res, (e) => { stav.res = { status: 500, chyba: e && e.message }; })
    .then(() => Object.assign(stav, { odpoved: stav.res }));
}

(async () => {
  const mesta = { praha: { a: 1 } };
  const velky = { cash: 1, units: 'u'.repeat(LIMITY.STAV_MAX + 1000), areas: mesta };
  const maly = { cash: 1, units: [1], areas: mesta };
  const sMesty = { cash: 1, units: [1], areas: { m: 'x'.repeat(LIMITY.STAV_MAX + 1000) } };

  let v = await spust({ state: maly, rev: 40155 });
  ok('běžný stav se uloží', v.odpoved.status === 200 && v.zapsano === 1,
    JSON.stringify(v.odpoved));

  v = await spust({ state: sMesty, rev: 40155 });
  ok('stav, který je velký jen kvůli městům, se uloží taky',
    v.odpoved.status === 200 && v.zapsano === 1, JSON.stringify(v.odpoved && v.odpoved.status));

  v = await spust({ state: velky, rev: 40155 });
  ok('vlastní data nad stropem se odmítnou', v.odpoved.status === 413 && v.zapsano === 0);

  // Jádro reklamace: hra nad stropem se MUSÍ dozvědět o novějším stavu.
  v = await spust({ state: velky, rev: 1, konflikt: true, ulozeno: { cash: 777 } });
  ok('hra nad stropem dostane konflikt, ne strop', v.odpoved.status === 409,
    'dostala ' + v.odpoved.status);
  ok('a v odpovědi je stav z druhého zařízení, ze kterého se srovná',
    v.odpoved.j && v.odpoved.j.state && v.odpoved.j.state.cash === 777);
  ok('a nic se nepřepsalo', v.zapsano === 0);

  v = await spust({ state: maly, rev: 1, konflikt: true, ulozeno: { cash: 777 } });
  ok('konflikt platí i pro malý stav', v.odpoved.status === 409 && v.zapsano === 0);

  v = await spust({ state: { cash: 1, areas: '=' }, rev: 40155, ulozeno: null });
  ok('bez uložených měst si server řekne o celý stav',
    v.odpoved.status === 409 && v.odpoved.j && v.odpoved.j.cely === true);

  v = await spust({ state: { cash: 1, areas: '=' }, rev: 40155, ulozeno: { areas: mesta } });
  ok('se značkou za města se města doplní a uloží', v.odpoved.status === 200 && v.zapsano === 1);

  // ── Města jdou do svého sloupce, ne do stavu ──────────────────────────────
  v = await spust({ state: { cash: 7, units: [1], areas: mesta }, rev: 40155 });
  ok('do stavu se města neuloží', v.data && v.data.state && v.data.state.areas === undefined,
    JSON.stringify(v.data && v.data.state));
  ok('ale zbytek stavu ano', v.data.state.cash === 7);
  ok('a města jdou do svého sloupce', v.data.areas === mesta);

  v = await spust({ state: { cash: 7, areas: '=' }, rev: 40155, ulozeno: { areas: mesta } });
  ok('když se města nemění, do sloupce se nesahá', v.data && v.data.areas === undefined,
    '— jinak by se přepisovala při každém uložení zbytečně');
  ok('a ve stavu po nich taky není stopa', v.data.state.areas === undefined);

  v = await spust({ state: null, rev: 40155 });
  ok('prázdný stav se odmítne', v.odpoved.status === 400 && v.zapsano === 0);

    // ── 10. Když se stav nevejde, hráč to musí vědět hned ────────────────────
  // Není to výpadek, který přejde: dokud hráč něco nesmaže nebo my nezvedneme
  // strop, neuloží se mu hra ani jednou. Hráč ConteDeJure se to dozvěděl až
  // po třech minutách ticha z hlídače a mezitím hrál do prázdna.
  {
    const sync = telo(hra, 'syncState');
    ok('odmítnutí pro velikost se hlásí hráči hned',
      /if \(!STROP_RECENO\) \{/.test(sync)
      && /toast\(esc\(vzkaz\), 'err', true\)/.test(sync));
    ok('a zůstane ve zvonku', /zapisUpoz\(esc\(vzkaz\), 'err'\)/.test(sync));
    ok('ale jen jednou, ne při každém pokusu', /STROP_RECENO = true;/.test(sync));
    ok('velikost se měří tak, jak se doopravdy posílá',
      /JSON\.stringify\(stavKUlozeni\(S\)\)\.length/.test(sync),
      '— jinak by hláška tvrdila jiné číslo, než co server odmítl');
    ok('strop si hra nehádá, bere ho z odpovědi', /r\.j\.strop_kb/.test(sync));
    ok('server strop v odpovědi posílá', /strop_kb: Math\.round\(STAV_MAX \/ 1024\)/.test(ucet));
    const t = String(cs['hra.stav_moc_velky_hned'] || '');
    ok('text existuje a řekne obě čísla', /\{p1\}/.test(t) && /\{p2\}/.test(t));
    ok('a řekne, co to pro hráče znamená', /vr[aá]t[ií]/.test(t) && /ulo[žz]en/.test(t));
    ok('413 není mezi dočasnými odpověďmi',
      /var SYNC_DOCASNE = \[500, 502, 503, 504\];/.test(hra),
      '— jinak by se mlčelo tři pokusy');
  }

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
