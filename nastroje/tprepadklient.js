// Přebrání konkurence: hromadná výzva a panel ve hře.
//
// Dvě cesty, jak vzít místa jednomu hráči naráz. Liší se v tom, co drží:
//   • hromadná výzva (zdarma) — nájemce dostane výpovědní dobu a může
//     dorovnat, doba určitá i vlastní pozemek drží, za odmítnuté místo se
//     platí poplatek za vyjednávání,
//   • bleskové převzetí (za balíček) — nedrží nic než vlastní pozemek.
//
// A pak je tu past, kvůli které se to celé může rozpadnout: přebrané místo
// může ležet ve městě, které hráč prozkoumané NEMÁ. Fronta čekání si ho
// proto nese s sebou — bez toho by se zaplacený zábor zahodil a stroj by na
// něm nikdy nestál.
//
// Testuje se SKUTEČNÝ kód vytažený z game.js a ze serveru, ne jeho opis.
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
const uct = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const vyzva = uct.slice(uct.indexOf("router.post('/spots/vyzva'"),
  uct.indexOf("router.post('/spots/skore'"));
const skore = uct.slice(uct.indexOf("router.post('/spots/skore'"),
  uct.indexOf("// POST /spots/prepad"));

// ─── Výběr míst v panelu ─────────────────────────────────────────────────────
function ctx(spoty, skoreMap, stock) {
  const c = {
    Object, Math, String, Number,
    MODELS: { mini: { key: 'mini', kapacita: 7.1 }, flex: { key: 'flex', kapacita: 14.3 } },
    S: { stock: stock || {} },
    PREPAD_SPOTY: spoty,
    PREPAD_SKORE: skoreMap || {},
    PREPAD_PCT: 20,
    // Strop na jednu akci se bere ze hry, ne natvrdo — ať test sleduje,
    // co je v kódu, a ne co si pamatoval autor.
    PREPAD_STROP: Number((hra.match(/var PREPAD_STROP = (\d+);/) || [])[1]),
    // Pořadí modelů bere panel odsud, ať se seznam u každého cíle nepřeskládá.
    MODEL_ORDER: ['mini', 'flex', 'max'],
    $: () => null,                       // bez DOM: bere se výchozí hodnota
    inStock: (k) => (c.S.stock && c.S.stock[k]) || 0,
    economics: (sp, k) => ({ profit: (sp.score || 0) * (k === 'flex' ? 10 : 6), conn: 1000 }),
  };
  vm.createContext(c);
  ['cizihoSkore', 'prepadKandidati', 'prepadStrop', 'prepadVyber', 'prepadKolik',
    'prepadProcent', 'prepadMisto', 'skladKusu',
    'nejlepsiZeSkladu'].forEach((f) => vm.runInContext(telo(hra, f), c));
  return c;
}
const sp = (id, model, pozemek) => ({ spot_id: id, name: id, model: model || 'flex',
  pozemek: !!pozemek, area_key: 'mesto', lat: 50, lon: 14 });

(async () => {
  // ── Co se vybere a v jakém pořadí ──────────────────────────────────────────
  let c = ctx([sp('a'), sp('zem', 'flex', true), sp('b'), sp('c')],
    { a: 40, b: 90 }, { flex: 2 });
  let kand = c.prepadKandidati().map((x) => x.spot_id);
  ok('vlastní pozemek majitele se nenabízí', kand.indexOf('zem') < 0, '— ' + kand.join(', '));
  ok('prověřená místa jdou od nejlepšího', kand[0] === 'b' && kand[1] === 'a',
    '— ' + kand.join(', '));
  ok('a neprověřená až za nimi', kand[kand.length - 1] === 'c', '— ' + kand.join(', '));

  // ── Meze ───────────────────────────────────────────────────────────────────
  ok('přebrat jde nejvýš tolik, kolik je praček skladem', c.prepadKolik() === 2,
    '— vyšlo ' + c.prepadKolik());
  c = ctx([sp('a'), sp('b')], {}, { flex: 9 });
  ok('a nikdy víc, než kolik ten hráč drží', c.prepadKolik() === 2,
    '— vyšlo ' + c.prepadKolik());
  c = ctx([sp('a'), sp('b')], {}, {});
  ok('s prázdným skladem se nepřebírá nic', c.prepadKolik() === 0);
  // Sklad plný jiného modelu je k ničemu: server odepisuje stroj STEJNÉHO
  // modelu, jaký na tom místě stojí. Hráč USD WASH kvůli tomu dostal nabídku
  // na 1 266 míst a vzalo se mu jich pět set.
  c = ctx([sp('a', 'max'), sp('b', 'max')], {}, { mini: 500 });
  ok('pět set MINI nepřebere ani jedno MAX místo', c.prepadKolik() === 0,
    '— vyšlo ' + c.prepadKolik());
  c = ctx([sp('a', 'max'), sp('b', 'mini')], {}, { mini: 1 });
  ok('vezme se jen to, na co je stroj správného modelu', c.prepadKolik() === 1,
    '— vyšlo ' + c.prepadKolik());
  c = ctx([sp('a')], {}, { flex: 1 });
  // Políčko vyplňuje hráč, takže do něj napíše i pětku. Pod dvacet procent by
  // server akci stejně odmítl — tlačítko ji nesmí ani poslat.
  c.$ = (id) => (id === 'prepad-pct' ? { value: '5' } : null);
  ok('procento nejde srazit pod dvacet', c.prepadProcent() === 20,
    '— vyšlo ' + c.prepadProcent());
  c.$ = (id) => (id === 'prepad-pct' ? { value: '45' } : null);
  ok('a zadané vyšší procento platí', c.prepadProcent() === 45,
    '— vyšlo ' + c.prepadProcent());
  c.$ = () => null;

  // ── Místo, které si fronta nese s sebou ────────────────────────────────────
  const m = c.prepadMisto(sp('x'));
  ok('místo do fronty má id, polohu i skóre',
    m.id === 'x' && m.lat === 50 && typeof m.score === 'number', '— ' + JSON.stringify(m));
  const m2 = ctx([], { x: 88 }, {}).prepadMisto(sp('x'));
  ok('a prověřené skóre se do něj propíše', m2.score === 88, '— ' + m2.score);

  // ── Fronta čekání: město nemusí být prozkoumané ────────────────────────────
  const prev = telo(hra, 'prevezmiMista');
  ok('fronta umí vzít místo, které si nese s sebou',
    /if \(!sp && ceka\.sp && ceka\.sp\.id === id\) sp = ceka\.sp;/.test(prev),
    '— jinak se zaplacený zábor v neprozkoumaném městě zahodí');
  ok('a bleskové převzetí si ho do fronty opravdu ukládá',
    (hra.match(/areaId: c\.area_key, sp: prepadMisto\(c\)/g) || []).length === 1,
    '— hromadné přeplacení s výpovědní dobou hra už nenabízí, zůstalo jen tohle');

  // Strop drží server; hra ho má jen proto, aby nenabízela víc, než se vezme.
  // Když se ta dvě čísla rozejdou, hráč si vybere místa, která nedostane.
  const stropHra = Number((hra.match(/var PREPAD_STROP = (\d+);/) || [])[1]);
  const stropServer = Number((uct.match(/const PREPAD_STROP = (\d+);/) || [])[1]);
  ok('strop ve hře sedí se stropem na serveru', stropHra === stropServer && stropHra > 0,
    '— hra ' + stropHra + ', server ' + stropServer);

  // ── Hromadná výzva na serveru ──────────────────────────────────────────────
  ok('routa hromadné výzvy existuje', vyzva.length > 500);
  ok('nájem se dopočítá na serveru, ne z klienta',
    /Math\.ceil\(c\.rent \* \(1 \+ pct \/ 100\)\)/.test(vyzva),
    '— cizí nájem je tajný, klient ho zadat nemůže');
  ok('málo procent se odmítne',
    /1 \+ pct \/ 100 < TAKEOVER_MIN/.test(vyzva) && /prepad_malo_procent/.test(vyzva));
  ok('doba určitá drží', /const kryty = c\.vazano_do/.test(vyzva)
    && /c\.pozemek \|\| kryty \|\| !nadNabidkou/.test(vyzva),
    '— to je ten rozdíl proti placenému přepadu');
  ok('běžící výpověď jde přebít jen o pětinu výš',
    /nabidka >= Math\.ceil\(\(c\.vyzyvatel_rent \|\| 0\) \* TAKEOVER_MIN\)/.test(vyzva));
  ok('vlastní pozemek se nepřeplácí', /c\.pozemek \|\| kryty/.test(vyzva));
  ok('za odmítnuté místo se platí vyjednávání',
    /VYD\.zapis\(req\.player\.id, 'vyjednavani', VYD\.BID_FEE, c\.spot_id\)/.test(vyzva));
  ok('místo se jen vypoví, nepřechází hned',
    /vypoved_do: doKdy, vyzyvatel_id: req\.player\.id/.test(vyzva)
      && !/player_id: req\.player\.id, nick: req\.player\.nick/.test(vyzva),
    '— okamžitý přechod je placená věc');
  ok('bere se jen od vybraného hráče',
    /where: \{ spot_id: \{ in: spoty \}, player_id: cil \}/.test(vyzva));
  ok('a zápis to ověří ještě jednou',
    /where: \{ spot_id: c\.spot_id, player_id: cil \}/.test(vyzva));
  ok('na sebe sama útočit nejde', /cil === req\.player\.id/.test(vyzva));
  ok('nájemce dostane zprávu', /dor\.vyzva_obet/.test(vyzva));
  ok('a hra se dozví, kolik míst bylo odmítnuto',
    /vyzvano: vyzvano\.length[\s\S]{0,60}odmitnuto/.test(vyzva),
    '— bez toho by neměla co strhnout za vyjednávání');
  // Hromadné přeplacení s výpovědní dobou hra NENABÍZÍ: dva způsoby téhož
  // vedle sebe a ten pomalejší si bral poplatek za každé odmítnuté místo.
  // Routa na serveru zůstává — hráč s načtenou starší hrou ji ještě volá a
  // nesmí mu spadnout. Přeplatit jedno konkrétní místo jde dál z mapy.
  ok('panel hromadné přeplacení nenabízí',
    !/id="prepad-vyzva"/.test(hra) && !/function prepadVyzva/.test(hra));
  ok('ale routa na serveru drží dál', vyzva.length > 500,
    '— starší hra v prohlížeči ji pořád volá');
  ok('přeplatit jedno místo jde dál', /apiJson\('\/spots\/bid'/.test(hra),
    '— tohle se neruší, ruší se jen hromadná varianta v panelu');

  // ── Skóre cizích míst ─────────────────────────────────────────────────────
  // Obhlídka hledá místo, o kterém nikdo neví. Na těchhle ale stojí cizí
  // prádlomat — hledat je nemusí nikdo, takže se za ně neplatí.
  ok('routa na skóre existuje', skore.length > 200);
  ok('a posílá jen to, co hra potřebuje',
    /select: \{ spot_id: true, score: true, name: true, area_key: true \}/.test(skore),
    '— nájem ani podmínky smlouvy odtud jít nesmí');
  ok('nájem odtud nejde', !/rent/.test(skore),
    '— skóre říká, jak dobré místo je; nájem, kolik za něj soused platí');
  const nacti = telo(hra, 'prepadSkoreNacti');
  ok('skóre se načte samo při otevření hráče',
    /prepadSkoreNacti\(\);/.test(telo(hra, 'prepadHracSheet')));
  ok('a nestojí ani jednu obhlídku',
    !/obhlidekMam|S\.obhlidky/.test(nacti) && !/obhlidekMam|S\.obhlidky/.test(telo(hra, 'prepadPanel')),
    '— platit za prověření místa, kde už stojí prádlomat, by bylo za nic');
  ok('co už hra zná, se nenačítá podruhé',
    /PREPAD_SKORE\[id\] == null/.test(nacti));
  ok('a po doběhnutí se panel překreslí', /prepadPanel\(\);/.test(nacti));
  ok('skóre se drží v paměti, ne ve stavu hry',
    /var PREPAD_SKORE = \{\};/.test(hra) && !/S\.cizi_skore/.test(hra),
    '— není to nic placeného, co by se mělo pamatovat napříč sezeními');

  // ── Panel a obchod ─────────────────────────────────────────────────────────
  // Bleskové převzetí je ze hry pryč (20. 12. 2026). Výpočty níž se pořád
  // hlídají — kód zůstal a dal by se oživit — ale cesty, kudy se k němu hráč
  // dostal, zmizet musely. Že jsou doopravdy pryč, hlídá tprepadzruseno.js.
  ok('tlačítko v záložce Konkurence už není',
    /var tlacitkoPrepad = '';/.test(hra),
    '— tlačítko, které vrátí „už se to nedělá", je horší než žádné');
  ok('a balíček v obchodě taky ne',
    /function prepadPackHtml\(\) \{[\s\S]{0,300}?return '';/.test(hra));
  ok('vyzvednutí karet ho nespálí',
    !/OBHLIDKY_CAT \|\| \[\]\)\s*\n?\s*\.concat\(PREPAD_CAT[\s\S]{0,200}dluzne/.test(hra),
    '— prepad se spotřebuje až tou hromadnou akcí');
  ['dor.vyzva_obet', 'prepad.nadpis', 'prepad.vyzva_tlacitko', 'prepad.hned_tlacitko',
    'prepad.nemas_pracky', 'veta.prepad_tlacitko', 'veta.prepad_vyzvano',
    'veta.prepad_vzato'].forEach((k) => ok('katalog má ' + k, !!KAT[k]));
  ['prepad.obhlidek_mam', 'prepad.proverit_vse', 'veta.prepad_provereno']
    .forEach((k) => ok('katalog už nenese ' + k, !KAT[k],
      '— obhlídky se u přebírání neplatí'));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
