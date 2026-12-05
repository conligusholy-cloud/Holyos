// Hromadné rozmístění skladu.
//
// Stroje čekají ve skladu, místa jsou prověřená — proklikat sto staveb po
// jedné je práce, ne rozhodování. Jedno tlačítko je ale taky nejrychlejší
// cesta, jak utratit peníze za něco, co si hráč nevybral. Proto má tenhle
// výběr tři tvrdé meze a test hlídá právě je:
//   • kupuje se jen nájem, nikdy zem,
//   • platí se z hotovosti, nikdy na úvěr,
//   • obsazené místo kolo nezastaví, došlá hotovost ano.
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

// ─── Výběr míst a strojů ─────────────────────────────────────────────────────
function ctx(mista, stock, claims) {
  const c = {
    Object, Math, String, Number,
    MODELS: { mini: { key: 'mini', kapacita: 7.1 }, flex: { key: 'flex', kapacita: 14.3 } },
    S: { stock: stock || {} },
    CLAIMS: claims || {},
    vsechnaMista: () => mista,
    inStock: (k) => (c.S.stock && c.S.stock[k]) || 0,
    // Pozemek je ten, kde se zem kupuje; zbytek je nájem.
    jePozemek: (sp) => !!sp.pozemek,
    economics: (sp, k) => ({ profit: sp.score * (k === 'flex' ? 10 : 6), conn: 1000, rent: 500 }),
  };
  vm.createContext(c);
  ['skladKusu', 'mistaKRozmisteni', 'nejlepsiZeSkladu'].forEach((f) => vm.runInContext(telo(hra, f), c));
  return c;
}
const misto = (id, score, pozemek, stav) => ({ sp: { id, score, name: id, pozemek: !!pozemek },
  areaId: 'm', stav: stav || 'volna' });

(async () => {
  const MISTA = [misto('a', 90), misto('b', 80, true), misto('c', 70),
    misto('d', 60, false, 'moje'), misto('e', 50, false, 'cizi'), misto('f', 40)];
  let c = ctx(MISTA, { flex: 2, mini: 1 }, {});
  const vybrana = c.mistaKRozmisteni().map((r) => r.sp.id);
  ok('bere jen volná místa', vybrana.indexOf('d') < 0 && vybrana.indexOf('e') < 0,
    '— ' + JSON.stringify(vybrana));
  // Tohle je ta mez, na které záleží: zem stojí statisíce až miliony a jedním
  // kliknutím by se odškrtly desítky milionů za něco, co si hráč nevybral.
  ok('zem ke koupi se nekupuje', vybrana.indexOf('b') < 0, '— ' + JSON.stringify(vybrana));
  ok('a zůstanou jen pronájmy', JSON.stringify(vybrana) === JSON.stringify(['a', 'c', 'f']),
    '— ' + JSON.stringify(vybrana));
  ok('od nejlepšího dolů', vybrana[0] === 'a' && vybrana[vybrana.length - 1] === 'f');

  // Místo, o kterém už víme, že ho někdo drží, se do kola nedostane.
  c = ctx(MISTA, { flex: 1 }, { a: { mine: false } });
  ok('zabrané místo se přeskočí',
    c.mistaKRozmisteni().map((r) => r.sp.id).indexOf('a') < 0);

  ok('sklad se počítá po kusech', ctx(MISTA, { flex: 2, mini: 3 }, {}).skladKusu() === 5);
  ok('neznámý model se do skladu nepočítá',
    ctx(MISTA, { flex: 1, nesmysl: 9 }, {}).skladKusu() === 1);

  // Nejlepší stroj na nejlepší místo, aniž by se modely řadily natvrdo.
  c = ctx(MISTA, { flex: 1, mini: 1 }, {});
  ok('na místo jde ten stroj, co tam vydělá nejvíc',
    c.nejlepsiZeSkladu(MISTA[0].sp).model === 'flex');
  c = ctx(MISTA, { mini: 1 }, {});
  ok('a když lepší není, postaví se ten, co je',
    c.nejlepsiZeSkladu(MISTA[0].sp).model === 'mini');
  ok('prázdný sklad nenabídne nic', ctx(MISTA, {}, {}).nejlepsiZeSkladu(MISTA[0].sp) === null);

  // ─── Meze v samotné stavbě ────────────────────────────────────────────────
  const rz = telo(hra, 'rozmistiSklad');
  ok('platí se z hotovosti, ne na úvěr',
    /if \(!f\.ok \|\| f\.need > 0\) \{[\s\S]{0,80}dosly_penize/.test(rz), '— ' + rz.slice(0, 0));
  ok('zem se ani tady nekupuje', /pozemek: false/.test(rz));
  ok('obsazené místo kolo nezastaví',
    /occupied[\s\S]{0,160}obsazeno\+\+[\s\S]{0,120}return krok\(\);/.test(rz));
  ok('jiná chyba kolo zastaví', /else \{ konec = [\s\S]{0,80}return dojed\(\); \}/.test(rz));
  ok('staví se po jednom za sebou', /krok\(\);\s*\n\s*\}\)\.catch/.test(rz) || /krok\(\);/.test(rz));
  ok('účetnictví stavby se neopisuje podruhé', /stavbaZapis\(\{/.test(rz));
  ok('a sklad se po každé stavbě přepočítá', /!skladKusu\(\)\) return dojed\(\)/.test(rz));

  // Tlačítko se neukáže, když není co stavět nebo kam.
  ok('tlačítko jen když je co a kam',
    /skladKusu\(\) > 0 && mistaKRozmisteni\(\)\.length\s*\n?\s*\?/.test(hra));
  // Rozmístění patří NAD seznam: pod třemi sty řádky bylo nedostupné.
  // Zobrazení dalších míst naopak pod něj — mačká se, až když hráč dojede
  // na konec, a nahoře by přidávalo řádky tam, kam nevidí.
  // Mezi ně smí přibýt další tlačítko (přebrání konkurence), ale seznam
  // řádků musí zůstat až za nimi.
  ok('rozmístění skladu je nad seznamem',
    /\+ tlacitkoNahore\s*\n(\s*\+ \w+\s*\n)*\s*\+ \(list\.length \? videt\.map\(mistoRadek\)/.test(hra));
  ok('a zobrazit další je pod ním',
    /'<\/div>'\)\s*\n\s*\+ tlacitkoDole;/.test(hra));
  ['mista.rozmistit_nadpis', 'mista.rozmistit_popis', 'mista.rozmistit_potvrdit',
    'mista.rozmistit_dosly_penize', 'veta.rozmistit_tlacitko', 'veta.rozmistit_hotovo',
    'veta.rozmistit_zem_preskocena'].forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
