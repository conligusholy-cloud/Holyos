// =============================================================================
// HolyOS — Laundromat Tycoon: test výkonu mapy
// =============================================================================
// Hráč s třemi sty stroji hlásil, že se hra seká při hledání a stavění.
// Mapa se překresluje po každé stavbě i po každém průzkumu a dělala přitom
// dvě zbytečné práce: pro KAŽDÉ místo hledala stroj průchodem celého pole
// strojů (dva tisíce míst × tři sta strojů = statisíce kroků) a stavěla HTML
// ikonu i pro špendlíky, které se pak schovaly do shluku a nenakreslily.
//
// Test pouští opravdový drawMap nad velkou sítí a počítá, kolikrát sáhne
// na pole strojů a kolik ikon postaví.
// =============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ma(podminka, popis, co) {
  if (podminka) { console.log('  ok   ' + popis + (co != null ? '  — ' + co : '')); return; }
  chyb++; console.log('  CHYBA ' + popis + (co != null ? '  — ' + co : ''));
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

const zdroj = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');

// ─── Velká síť: 2 000 míst, 300 strojů ──────────────────────────────────────
const MEST = 100, MIST = 20, STROJU = 300;
const areas = {}, units = [];
for (let a = 0; a < MEST; a++) {
  const spots = [];
  for (let i = 0; i < MIST; i++) {
    spots.push({ id: 'm' + a + '-' + i, lat: 50 + a * 0.01, lon: 15 + i * 0.01, score: 60 });
  }
  areas['mesto' + a] = { name: 'Město ' + a, spots: spots };
}
for (let u = 0; u < STROJU; u++) {
  units.push({ spotId: 'm' + u + '-0', lat: 50, lon: 15, areaId: 'mesto' + u,
    eco: { model: 'flex', profit: 1000 }, score: 60 });
}

// Pole strojů si počítá sáhnutí: filter přes celé pole je to drahé.
let scanu = 0, pruchodu = 0;
const sledovanePole = units.slice();
sledovanePole.filter = function (f) { scanu++; return Array.prototype.filter.call(this, f); };
sledovanePole.forEach = function (f) { pruchodu++; return Array.prototype.forEach.call(this, f); };
sledovanePole.some = function (f) { scanu++; return Array.prototype.some.call(this, f); };

let ikon = 0, markeru = 0, kruhu = 0, polygonu = 0;
const kruh = () => { kruhu++; return { addTo: () => ({ bindTooltip: () => ({ on: () => {} }) }) }; };
const polygon = () => { polygonu++; return { addTo: () => ({ bindTooltip: () => ({ on: () => {} }) }) }; };
const ctx = {
  layer: { clearLayers: () => {} },
  map: { getZoom: () => 9, latLngToContainerPoint: (ll) => ({ x: ll[1] * 100, y: ll[0] * 100 }) },
  L: { marker: () => { markeru++; return { addTo: () => ({ on: () => {}, bindTooltip: () => ({ on: () => {} }) }) }; },
    circle: kruh, polygon: polygon, divIcon: () => ({}) },
  // Území Unie a okresy vedle nich. Kreslí se z obrysů, ne z míst — a právě
  // to je tu k hlídání: ať to nezačne přibývat s velikostí sítě.
  UZEMI_SOUSEDI: null,
  S: { areas: areas, units: sledovanePole, revealed: {}, pozemky: [], pobocky: [], sidlo: null,
    startedAt: Date.now() },
  CLAIMS: {},
  MAPA_MOJE: false, MISTA_OD_ZOOMU: 13, SHLUK_OD_ZOOMU: 14, SHLUK_PX: 44, MONTH_MS: 2592000000,
  trhPodleMist: () => ({}),
  pozemky: () => [],
  jePozemek: () => false,
  unitIcon: () => { ikon++; return {}; },
  trhIcon: () => { ikon++; return {}; },
  ciziPozemekIcon: () => { ikon++; return {}; },
  rivalIcon: () => { ikon++; return {}; },
  pozemekIcon: () => { ikon++; return {}; },
  pozemekSkoreIcon: () => { ikon++; return {}; },
  skoreIcon: () => { ikon++; return {}; },
  pinIcon: () => { ikon++; return {}; },
  shlukIcon: () => { ikon++; return {}; },
  domIcon: () => { ikon++; return {}; },
  spotSheet: () => {}, rivalSheet: () => {}, trhKoupitSheet: () => {}, cizi: () => {},
  unitSheet: () => {}, zakladnaSheet: () => {},
  paintServis: () => {}, paintTrhBadge: () => {},
  esc: (x) => String(x), tx: () => '', $: () => ({ textContent: '', classList: { add: () => {}, remove: () => {} } }),
  // Vrstva území (Unie). Výchozí stav je vypnutá — tak ji má drtivá většina
  // hráčů a právě ten průchod se měří.
  UZEMI_VRSTVA: false, UZEMI_MAPA: null, UZEMI_R: 7000,
  uzemiNaMapeSheet: () => {}, sheet: () => {},
  Object, Math, String, Date, console,
};
ctx.window = ctx;
vm.createContext(ctx);
const KOD = telo(zdroj, 'shlukuj') + '\n' + telo(zdroj, 'vykresliShluky') + '\n'
  + telo(zdroj, 'uzemiStred') + '\n' + telo(zdroj, 'kresliUzemi') + '\n'
  + telo(zdroj, 'vidiRam') + '\n' + telo(zdroj, 'vRamu') + '\n' + telo(zdroj, 'drawMap');
vm.runInContext(KOD, ctx);

console.log('\nPřekreslení mapy u sítě o ' + (MEST * MIST) + ' místech a ' + STROJU + ' strojích');
const start = Date.now();
ctx.drawMap();
const trvalo = Date.now() - start;

ma(scanu === 0, 'stroj se pro každé místo nehledá průchodem celého pole', scanu + '× scan');
ma(pruchodu <= 3, 'polem strojů se projde jen několikrát', pruchodu + '× průchod');
ma(markeru > 0, 'něco se nakreslilo', markeru + ' markerů');
ma(ikon <= markeru, 'ikona se staví jen pro to, co se opravdu kreslí',
  ikon + ' ikon / ' + markeru + ' markerů');
// Shluk schová většinu špendlíků — tolik ikon, kolik je míst, by znamenalo,
// že se staví i pro schované.
ma(ikon < MEST * MIST / 2, 'schované špendlíky ikonu nedostanou', ikon + ' < ' + (MEST * MIST / 2));
console.log('  (překreslení trvalo ' + trvalo + ' ms)');

ma(kruhu === 0, 'vypnutá vrstva území nekreslí nic', kruhu + ' kruhů');

// Vrstva území musí stát jeden kruh na území, ne na místo — jinak by se u
// stovky měst kreslilo dva tisíce tvarů a mapa by se sekla stejně jako dřív.
console.log('\nTáž mapa se zapnutou vrstvou území');
ctx.UZEMI_VRSTVA = true;
ctx.UZEMI_MAPA = [
  { area_key: 'mesto0', nazev: 'Město 0', lat: 50, lon: 15, master_nick: 'ja', moje: true, poplatek_pct: 100 },
  { area_key: 'mesto1', nazev: 'Město 1', lat: 50.1, lon: 15.1, master_nick: 'kdosi', moje: false, poplatek_pct: 120 },
];
kruhu = 0; markeru = 0; ikon = 0;
const start2 = Date.now();
ctx.drawMap();
const trvalo2 = Date.now() - start2;
ma(kruhu === 2, 'jeden kruh na území, ne na místo', kruhu + ' kruhů na ' + (MEST * MIST) + ' míst');

// Sousedé: obrys a jedno plus na okres. Kdyby se kreslili z míst, přibývali
// by s velikostí sítě a mapa by se s každým dalším strojem vlekla víc.
ctx.UZEMI_SOUSEDI = [
  { okres_key: 'cz:a', nazev: 'Okres A', lat: 50.2, lon: 15.2, hranice: [[50, 15], [50.3, 15], [50.3, 15.3], [50, 15.3]] },
  { okres_key: 'cz:b', nazev: 'Okres B', lat: 49.8, lon: 14.8, hranice: null },
];
// Napřed bez sousedů, ať je proti čemu měřit: markery kreslí i místa sama.
const sousedi = ctx.UZEMI_SOUSEDI;
ctx.UZEMI_SOUSEDI = null;
markeru = 0; polygonu = 0;
ctx.drawMap();
const markeruBez = markeru;
ctx.UZEMI_SOUSEDI = sousedi;
kruhu = 0; markeru = 0; polygonu = 0;
ctx.drawMap();
ma(polygonu === 1, 'soused s obrysem se nakreslí jednou', polygonu + ' polygonů');
ma(markeru === markeruBez + 2, 'a plus dostane každý soused',
  (markeru - markeruBez) + ' plusů navíc');
ctx.UZEMI_SOUSEDI = null;
ma(trvalo2 < trvalo + 60, 'vrstva území překreslení znatelně neprodraží',
  trvalo2 + ' ms proti ' + trvalo + ' ms');
ctx.UZEMI_VRSTVA = false; ctx.UZEMI_MAPA = null;

console.log('\nV kódu po sobě nesmí zůstat ani jedno hledání v poli');
const vnitrek = telo(zdroj, 'drawMap');
ma(!/S\.units\.filter/.test(vnitrek), 'drawMap nehledá stroje filtrem');
ma(/var strojNaMiste = \{\}/.test(vnitrek), 'místo toho si je srovná podle místa');
ma(!/mamPozemek\(sp\.id\)/.test(vnitrek), 'a stejně tak koupené pozemky');
ma(/icon: dejIkonu\(\)/.test(vnitrek), 'ikona se staví až při kreslení');

// ─── Kreslí se jen to, co je vidět ──────────────────────────────────────────
// Leaflet nakreslí každý špendlík, který dostane — i ten na druhém konci
// zeměkoule. Přiblížený hráč s tisícem míst tak platil za celý svět pokaždé,
// když popojel o ulici. Hlásil to jako „nejde hledat místa".
console.log('\nPřiblížená mapa kreslí jen to, co je v rámu');
// Rám se umí roztáhnout stejně jako v Leafletu: pad(k) přidá k × velikost
// na každou stranu.
function ramecek(jih, zapad, sever, vychod) {
  return {
    contains: (ll) => ll[0] >= jih && ll[0] <= sever && ll[1] >= zapad && ll[1] <= vychod,
    pad: function (k) {
      const dl = (sever - jih) * k, dn = (vychod - zapad) * k;
      return ramecek(jih - dl, zapad - dn, sever + dl, vychod + dn);
    },
  };
}
function prikresli(mapStub, claims) {
  let kresleno = 0;
  const c = Object.assign({}, ctx, {
    map: mapStub,
    CLAIMS: claims || {},
    L: { marker: () => { kresleno++; return { addTo: () => ({ on: () => {} }) }; },
      circle: () => ({ addTo: () => ({ bindTooltip: () => ({ on: () => {} }) }) }),
      polygon: () => ({ addTo: () => ({ bindTooltip: () => ({ on: () => {} }) }) }),
      divIcon: () => ({}) },
    S: Object.assign({}, ctx.S, { units: [] }),
  });
  c.window = c;
  vm.createContext(c);
  vm.runInContext(KOD, c);
  c.drawMap();
  return kresleno;
}
// Přiblížení nad práh shluků: každé místo je svůj špendlík — přesně stav,
// ve kterém si hráč místa prohlíží.
const BLIZKO = { getZoom: () => 15, latLngToContainerPoint: (ll) => ({ x: ll[1] * 100, y: ll[0] * 100 }) };
const vse = prikresli(BLIZKO);
ma(vse === MEST * MIST, 'bez rámu se nakreslí celý svět', vse + ' špendlíků');
// Obrazovka na deseti městech ze sta.
const vyrez = prikresli(Object.assign({}, BLIZKO,
  { getBounds: () => ramecek(50.00, 15.00, 50.10, 15.20) }));
ma(vyrez < vse / 4, 'v rámu se nakreslí jen zlomek', vyrez + ' z ' + vse);
ma(vyrez > 0, 'ale něco se nakreslí vždycky', vyrez + ' špendlíků');
// Rám je o třetinu větší než obrazovka, takže kousek za okrajem je špendlík
// hotový dřív, než ho hráč uvidí. Deset měst na obrazovce (50,00–50,10)
// znamená s okrajem zhruba sedmnáct.
// Deset měst na obrazovce (50,00–50,10) je dvě stě míst; s třetinovým
// okrajem na každé straně jich musí být aspoň o tři města víc.
ma(vyrez >= 13 * MIST, 'a kousek za okrajem je nakreslený dopředu',
  vyrez + ' ≥ ' + (13 * MIST));
// Cizí zábory v neprozkoumaných městech jdou do mapy zvlášť — a musí se
// ořezávat stejně, jinak hráč s tisícem konkurentů po světě nic nezískal.
const cizi = {};
for (let i = 0; i < 400; i++) cizi['c' + i] = { lat: 60 + i * 0.001, lon: 20, model: 'flex' };
const sCizimi = prikresli(Object.assign({}, BLIZKO,
  { getBounds: () => ramecek(50.00, 15.00, 50.10, 15.20) }), cizi);
ma(sCizimi === vyrez, 'cizí zábory mimo obrazovku se taky nekreslí',
  sCizimi + ' vs ' + vyrez);
// Mapa daleko od všeho nesmí kreslit nic — a nesmí spadnout.
const prazdno = prikresli(Object.assign({}, BLIZKO,
  { getBounds: () => ramecek(10.0, 10.0, 10.1, 10.1) }));
ma(prazdno === 0, 'mimo síť se nekreslí nic', prazdno + ' špendlíků');
// Posun mapy musí překreslit, jinak zůstane kus mapy prázdný.
ma(/map\.on\('moveend'/.test(zdroj), 'po posunu se překresluje');
ma(/clearTimeout\(cekaKresba\);/.test(zdroj), 'a doběh setrvačnosti se sloučí do jednoho');
ma(!/map\.on\('zoomend', function \(\) \{\n    drawMap\(\);/.test(zdroj),
  'zoom nekreslí dvakrát — stačí moveend');

console.log(chyb ? '\nNEPROŠLO: ' + chyb + ' chyb' : '\nVšechno sedí.');
process.exit(chyb ? 1 : 0);
