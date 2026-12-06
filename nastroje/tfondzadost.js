// Žádost o členství ve fondu.
//
// Do fondu se dalo dostat jen na pozvání. Kdo si fond vyhlédl sám, neměl jak
// dát o sobě vědět — a členové se o něm nedozvěděli vůbec.
//
// Žádost je návrh jako každý jiný, jen přichází ZVENČÍ (druhý takový po
// nabídce podílu): hlasují o ní členové podle vkladů, žadatel do toho
// nemluví. Nic to nestojí a nikomu to nebere peníze — proto běžný práh.
//
// Co se tu hlídá především: aby se žádostí nedalo obejít to, co platí
// u pozvání — jeden fond na hráče a strop členů. A aby se obojí ověřilo
// ZNOVU při provedení: mezi hlasováním a provedením je až den.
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
const rt = fs.readFileSync(path.join(KOREN, 'routes/game-trade.routes.js'), 'utf8');
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const FOND = require('../services/game/fond');
const TEXTY = require('../services/game/texty');
const podani = rt.slice(rt.indexOf("router.post('/trade/fond/zadost'"),
  rt.indexOf("router.post('/trade/fond/nabidka'"));
const provest = rt.slice(rt.indexOf("if (n.druh === 'zadost') {"),
  rt.indexOf('// ── Nabídka podílu zvenčí'));

// Popis návrhu s opravdovým katalogem.
function popis(n) {
  const ctx = { Math, String, Number, Object,
    tx: (klic, udaje) => TEXTY.t(klic, udaje, 'cs'),
    esc: (x) => String(x == null ? '' : x),
    pctHra: (x) => Math.round((Number(x) || 0) * 100) + ' %' };
  vm.createContext(ctx);
  vm.runInContext(telo(hra, 'fondNavrhPopis'), ctx);
  return ctx.fondNavrhPopis(n);
}
// Co vizitka cizího fondu nabídne.
function vizitka(f) {
  const ctx = { Math, String,
    tx: (klic, udaje) => TEXTY.t(klic, udaje, 'cs'),
    esc: (x) => String(x == null ? '' : x) };
  vm.createContext(ctx);
  vm.runInContext(telo(hra, 'fondZadostHtml'), ctx);
  return ctx.fondZadostHtml(f);
}

(async () => {
  // ── Práh ──────────────────────────────────────────────────────────────────
  ok('žádost má svůj práh', FOND.prahDruhu('zadost') != null);
  ok('a je to běžné rozhodnutí, ne zásadní',
    FOND.prahDruhu('zadost') === FOND.BEZNE,
    '— nový člen s nulovým vkladem nikoho nepřehlasuje, váha je z vkladů');

  // ── Popis na kartě ────────────────────────────────────────────────────────
  // Bez vlastní větve spadne popis na výplatu členům a na kartě svítí
  // „Vyplatit 0 L$" — člen hlasuje o něčem jiném, než co čte.
  const p = popis({ druh: 'zadost', stav: 'bezi',
    detail: { hrac_id: 7, hrac_nick: 'Pinon s.r.o.' } });
  ok('karta říká, kdo o členství žádá', p.indexOf('Pinon s.r.o.') >= 0, '— ' + p);
  ok('a nespadne na výplatu členům', p.indexOf('Vyplatit') < 0, '— ' + p);
  const mapa = hra.slice(hra.indexOf('var popisky = {'), hra.indexOf('var popisky = {') + 600);
  ok('tlačítko má vlastní popisek', /zadost: 'fond\.zadost_provest'/.test(mapa));
  ok('a ten popisek je v katalogu',
    !!KAT['fond.zadost_provest'] && KAT['fond.zadost_provest'].indexOf('Vyplatit') < 0,
    '— ' + KAT['fond.zadost_provest']);

  // ── Podání ────────────────────────────────────────────────────────────────
  ok('routa na podání existuje', podani.length > 500);
  ok('žádat nejde o fond, kde už jsem',
    /where: \{ player_id: req\.player\.id, aliance_id: alianceId, stav: 'clen' \} \}\);\s*\n?\s*if \(uzClen\)/.test(podani),
    '— členství v jiných fondech už žádosti nebrání');
  ok('kdo má pozvánku, žádat nemusí', /if \(pozvan\)/.test(podani));
  ok('do plného fondu se nežádá', /ALIANCE\.jeMisto\(kolik\)/.test(podani));
  ok('dvakrát o totéž ne',
    /druh: 'zadost', autor_id: req\.player\.id,\s*\n?\s*stav: 'bezi'/.test(podani)
      && /if \(bezi\) return res\.status\(409\)/.test(podani),
    '— jinak by žadatel členům zaplnil panel');
  ok('žádost má lhůtu jako každý návrh', /do: new Date\(Date\.now\(\) \+ NAVRH_HODIN/.test(podani));
  ok('členové se o ní dozvědí', /text_kod: 'dor\.fond_zadost'/.test(podani));
  ok('a ví z ní, kdo a kam se hlásí',
    /text_data: \{ p1: kdo, p2: al\.nazev \}/.test(podani),
    '— holá zpráva bez jmen členům neřekne, o čem mají hlasovat');
  ok('žádá se o konkrétní fond, ne o svůj',
    /aliance_id: alianceId, autor_id: req\.player\.id,\s*\n?\s*druh: 'zadost'/.test(podani));

  // ── Provedení ─────────────────────────────────────────────────────────────
  ok('větev provedení existuje', provest.length > 400);
  // Členství jinde už nevadí — hráč může být v kolika fondech chce. Co se
  // ověřit MUSÍ, je že mezitím nevstoupil sem: podruhé přijmout nejde.
  ok('znovu se ověří, že žadatel není už členem tohohle fondu',
    /jinde = await prisma\.gameAlianceClen\.findFirst\(\{\s*\n?\s*where: \{ player_id: koho, aliance_id: moje\.aliance_id, stav: 'clen' \}/.test(provest),
    '— mezi hlasováním a provedením je až den');
  ok('a že se pořád vejde do stropu', /ALIANCE\.jeMisto\(kolik\)/.test(provest));
  ok('zapíše se jako člen, ne jako pozvaný',
    /stav: 'clen',\s*\n?\s*pozval_id/.test(provest) && /update: \{ stav: 'clen'/.test(provest));
  ok('zápis snese starý řádek po odmítnuté pozvánce',
    /gameAlianceClen\.upsert\(/.test(provest),
    '— unikátní index by create shodil');
  ok('návrh se uzavře', /stav: 'proveden'/.test(provest));
  ok('žadatel se to dozví', /text_kod: 'dor\.fond_zadost_prijata'/.test(provest));
  ok('a členové taky', /dor\.fond_zadost_hotovo/.test(provest));
  ok('bere se hráč z návrhu, ne ten, kdo mačká tlačítko',
    /const koho = parseInt\(d\.hrac_id, 10\)/.test(provest),
    '— jinak by se členem stal ten, kdo návrh provádí');

  // ── Vizitka ───────────────────────────────────────────────────────────────
  ok('u cizího fondu se nabídne tlačítko',
    /id="fond-zadost"/.test(vizitka({ id: 3, nazev: 'MEGA GROUP' })));
  const sheet = telo(hra, 'fondInfoSheet');
  ok('a vizitka ho opravdu vykreslí a napojí',
    /\+ fondZadostHtml\(f\)/.test(sheet) && /zb\.onclick = function \(\) \{ fondZadat\(f, zb\); \}/.test(sheet),
    '— samotná funkce je k ničemu, když ji nikdo nezavolá');
  ok('u vlastního fondu ne', vizitka({ muj: true }) === '');
  [['zadost_bezi', 'fond.zadost_bezi_fine'], ['pozvanku_mam', 'fond.zadost_pozvanka'],
    ['jinde', 'fond.zadost_jinde'], ['plno', 'fond.zadost_plno']].forEach(function (x) {
      const f = { id: 3 }; f[x[0]] = true;
      const h = vizitka(f);
      ok('místo tlačítka se řekne proč ne: ' + x[0],
        h.indexOf('fond-zadost') < 0 && h.indexOf(TEXTY.t(x[1], {}, 'cs')) >= 0, '— ' + h);
    });
  // Důvod musí vypadat jako odpověď, ne jako vysvětlivka pod ní. Dokud měl
  // stejnou šedou jako poznámka o tom, co je na vizitce veřejné, četl ho
  // hráč jako její součást a ptal se dál, kde to tlačítko je.
  const duvodHtml = vizitka({ id: 3, plno: true });
  ok('důvod je vidět jako odpověď, ne jako drobný text',
    /class="card agent"/.test(duvodHtml) && /class="fine warn"/.test(duvodHtml),
    '— ' + duvodHtml);
  // „Jsi v jiném fondu" je k ničemu, když hráč neví ve kterém.
  const vJinem = vizitka({ id: 3, jinde: true, jinde_nazev: 'EX ALTO HOLDING' });
  ok('a u cizího fondu se řekne, ve kterém hráč je',
    vJinem.indexOf('EX ALTO HOLDING') >= 0, '— ' + vJinem);
  ok('bez názvu se spadne na obecnou větu',
    vizitka({ id: 3, jinde: true }).indexOf(TEXTY.t('fond.zadost_jinde', {}, 'cs')) >= 0);
  // Členství jinde už žádosti nebrání: pole zůstalo jen kvůli starší hře,
  // která ho čte, a je v něm natvrdo nepravda, aby jí tlačítko nezmizelo.
  ok('server už „jsi jinde" nehlásí', /jinde: false,/.test(rt));
  ok('vizitka ze serveru ty důvody posílá',
    /zadost_bezi: !!bezi/.test(rt) && /pozvanku_mam: !!pozvan/.test(rt)
      && /plno: !ALIANCE\.jeMisto\(obsazeno\)/.test(rt));

  ['dor.fond_zadost', 'dor.fond_zadost_prijata', 'dor.fond_zadost_hotovo',
    'server.nejdriv_odejdi_ze_sveho', 'server.zadost_uz_bezi', 'fond.zadat_o_clenstvi',
    'veta.fond_zadost_popis', 'veta.fond_zadost_odeslana']
    .forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
