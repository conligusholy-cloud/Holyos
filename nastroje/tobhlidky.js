// Balíčky obhlídek: koupený kredit na odkrývání míst.
//
// Obhlídka ve hře stojí herní peníze a klikne se po jedné. Kdo chce projít
// celé město, prokliká se k tomu dlouho — a hráč na začátku, který má
// hotovosti málo, se k němu neprokliká vůbec.
//
// Koupená obhlídka proto platí místo CELÉ: herní peníze se nestrhávají.
// Tohle je ta věc, která se dá nejsnáz pokazit v obou směrech — strhnout
// obojí, nebo neodečíst kredit — a obojí si hráč zaplatil.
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

function ctx(obhlidky, revealed) {
  const c = { Math, Number, String, Object,
    S: { obhlidky: obhlidky, revealed: revealed || {},
      areas: { brno: { name: 'Brno', spots: [
        { id: 'a', score: 90, name: 'A' }, { id: 'b', score: 70, name: 'B' },
        { id: 'c', score: 80, name: 'C' }] } } },
    toast: function () {}, esc: (x) => x, tx: (k) => k,
    save: function () {}, paint: function () {}, drawMap: function () {},
    closeSheet: function () {}, syncState: function () {}, mistaPrekresli: function () {},
    // Výsledek obhlídky je okno. Zachytíme, co by se do něj vykreslilo —
    // pořadí řádků je přesně to, za co hráč zaplatil.
    OKNO: '', CLAIMS: {}, KIND_LABEL: {},
    sheet: function (html) { c.OKNO = html; },
    document: { querySelectorAll: () => [] },
    jePozemek: () => false, pozemekCena: () => 0, rentOf: () => 1000,
    nejlepsiZeSkladu: () => null, economics: () => ({ profit: 1 }),
    kcFull: (x) => String(x), spotSheet: function () {} };
  vm.createContext(c);
  ['obhlidekMam', 'neprovereneVeMeste', 'obhlidniZBalicku', 'obhlidniMesto',
    'obhlidkyVysledekSheet', 'skoreTrida']
    .forEach((f) => vm.runInContext(telo(hra, f), c));
  return c;
}
// V jakém pořadí jsou místa ve vykresleném okně.
function poradi(c) {
  return (c.OKNO.match(/data-obh-misto="([^"]+)"/g) || [])
    .map((x) => /"([^"]+)"/.exec(x)[1]).join('');
}

(async () => {
  // ─── Ceník ────────────────────────────────────────────────────────────────
  const blok = uct.slice(uct.indexOf('const OBHLIDKY = {'), uct.indexOf('};', uct.indexOf('const OBHLIDKY = {')));
  const radky = [...blok.matchAll(/price:\s*(\d+),\s*mist:\s*(\d+)/g)]
    .map((m) => ({ hal: Number(m[1]), mist: Number(m[2]) }));
  ok('balíčky jsou čtyři', radky.length === 4, '— ' + JSON.stringify(radky));
  // Čím větší balík, tím nižší cena za místo. Jinak nemá smysl ho kupovat.
  let klesa = true;
  for (let i = 1; i < radky.length; i++) {
    if (radky[i].mist <= radky[i - 1].mist) klesa = false;
    if (radky[i].hal / radky[i].mist >= radky[i - 1].hal / radky[i - 1].mist) klesa = false;
  }
  ok('větší balík má nižší cenu za místo', klesa,
    '— ' + radky.map((r) => (r.hal / r.mist / 100).toFixed(2) + ' Kč').join(', '));
  ok('nejmenší balíček je za 49 Kč za 50 míst',
    radky[0].hal === 4900 && radky[0].mist === 50);
  ok('balíčky se neprodávají po kusech', /bezBalicku: true/.test(blok),
    '— jinak by k nim naskočily slevové balíčky karet a cena by se počítala dvakrát');
  ok('jsou v nabídce k prodeji', /ALL = Object\.assign\([^)]*\bOBHLIDKY\b[^)]*\)/.test(uct));
  ok('a server při použití vrací počet',
    /OBHLIDKY\[kind\][\s\S]{0,260}effect: 'obhlidka', pocet/.test(uct));

  // ─── Utrácení kreditu ─────────────────────────────────────────────────────
  let c = ctx(3, {});
  ok('kredit se čte z herního stavu', c.obhlidekMam() === 3);
  ok('neprověřená se řadí od nejlepšího',
    c.neprovereneVeMeste('brno').map((x) => x.id).join('') === 'acb');

  c = ctx(2, {});
  ok('obhlídka z balíčku odkryje místo a ubere kredit',
    c.obhlidniZBalicku({ id: 'a' }) === true && c.S.revealed.a === true
      && c.obhlidekMam() === 1);
  // Tohle je ta past: bez kreditu se nesmí odkrýt nic, jinak by balíček
  // nebylo třeba kupovat.
  c = ctx(0, {});
  ok('bez kreditu se neodkryje nic',
    c.obhlidniZBalicku({ id: 'a' }) === false && !c.S.revealed.a);
  // A druhá: už odkryté místo nesmí kredit spotřebovat podruhé.
  c = ctx(2, { a: true });
  ok('už prověřené místo kredit nebere',
    c.obhlidniZBalicku({ id: 'a' }) === false && c.obhlidekMam() === 2);

  // ─── Vyzvednutí koupeného balíčku ────────────────────────────────────────
  // Tohle hráče stálo 269 Kč a ve hře se nestalo nic: vyzvedávání znalo jen
  // staré rodiny z ceníku, takže koupený balíček obhlídek zůstal ležet.
  ok('koupený balíček se opravdu vyzvedne',
    /var fond = \(CASH_CAT \|\| \[\]\)[\s\S]{0,160}OBHLIDKY_CAT/.test(hra));

  // ─── Celé město ───────────────────────────────────────────────────────────
  c = ctx(2, {});
  c.obhlidniMesto('brno');
  ok('celé město spotřebuje kredit, dokud vystačí',
    c.obhlidekMam() === 0 && c.S.revealed.a && c.S.revealed.c && !c.S.revealed.b,
    '— ' + JSON.stringify(c.S.revealed));
  c = ctx(10, {});
  c.obhlidniMesto('brno');
  ok('a když vystačí na všechno, odkryje se všechno',
    c.obhlidekMam() === 7 && Object.keys(c.S.revealed).length === 3);
  c = ctx(0, {});
  c.obhlidniMesto('brno');
  ok('bez kreditu se celé město neodkryje', Object.keys(c.S.revealed).length === 0);

  // ─── Co obhlídka ukázala ──────────────────────────────────────────────────
  // Hláška „prověřilo se 22 míst" neříká nic. Hráč platil za to, aby věděl,
  // KTERÁ to jsou a jak jsou dobrá — a to nejlepší má být nahoře.
  c = ctx(10, {});
  c.obhlidniMesto('brno');
  ok('po prověření se ukáže seznam míst', poradi(c).length === 3, '— ' + poradi(c));
  // Okno si řadí samo. Město chodí seřazené už z neprovereneVeMeste, takže
  // kdyby se spolehlo na pořadí, které dostalo, nikdo by si toho nevšiml —
  // dokud by seznam nepřišel odjinud. Proto se mu tu podstrčí zpřeházený.
  c.obhlidkyVysledekSheet('brno', [{ id: 'b', score: 70, name: 'B' },
    { id: 'a', score: 90, name: 'A' }, { id: 'c', score: 80, name: 'C' }]);
  ok('a řadí se od nejlepšího skóre dolů', poradi(c) === 'acb', '— ' + poradi(c));
  ok('v okně je i to, kolik obhlídek zbývá',
    /obhlidky\.zbyva_v_balicku/.test(c.OKNO));
  ok('a z řádku se dá jít rovnou stavět',
    /data-obh-misto=/.test(c.OKNO) && /spotSheet\(sp, areaId\)/.test(telo(hra, 'obhlidkyVysledekSheet')));
  c = ctx(0, {});
  c.obhlidniMesto('brno');
  ok('bez kreditu se žádné okno neotevře', c.OKNO === '');

  // Kolik jich tu hráč chce utratit. Bez toho spotřebuje celý balíček
  // v jednom městě, nebo si netroufne kliknout vůbec.
  c = ctx(10, {});
  c.obhlidniMesto('brno', 2);
  ok('uplatní se jen tolik, kolik hráč zadal',
    c.obhlidekMam() === 8 && Object.keys(c.S.revealed).length === 2,
    '— ' + JSON.stringify(c.S.revealed));
  c = ctx(10, {});
  c.obhlidniMesto('brno', 99);
  ok('víc, než je ve městě míst, se neutratí',
    c.obhlidekMam() === 7 && Object.keys(c.S.revealed).length === 3);
  c = ctx(2, {});
  c.obhlidniMesto('brno', 99);
  ok('ani víc, než má hráč kreditu', c.obhlidekMam() === 0);
  c = ctx(10, {});
  c.obhlidniMesto('brno', 0);
  ok('bez zadaného čísla se vezme, co vystačí', Object.keys(c.S.revealed).length === 3);
  c = ctx(10, {});
  c.obhlidniMesto('brno', -5);
  ok('záporné číslo neudělá nic divného',
    Object.keys(c.S.revealed).length === 1, '— ' + JSON.stringify(c.S.revealed));

  // Panel musí ukázat trojí: kolik mám, kolik jich tu je, kolik utratit.
  const panel = telo(hra, 'obhlidkyPanelHtml');
  ok('panel ukáže, kolik obhlídek hráč má', /hra\.obhlidek_mam/.test(panel));
  ok('a kolik míst tu zbývá', /hra\.neproverenych_tady/.test(panel));
  ok('a má políčko na počet', /id="obh-kolik"/.test(panel) && /hra\.kolik_jich_tady_uplatnit/.test(panel));
  ok('políčko nepustí víc, než je možné',
    /max="'\s*\n?\s*\+ Math\.min\(mam, zbyva\)/.test(panel));
  ok('a hodnota z políčka se opravdu použije',
    /var pole = \$\('obh-kolik'\);[\s\S]{0,120}obhlidniMesto\(areaId, pole \? Number\(pole\.value\) : 0\)/.test(hra));

  // ─── Herní peníze se nestrhávají ──────────────────────────────────────────
  // Hráč zaplatil korunami. Kdyby mu hra vzala i L$, zaplatil by dvakrát —
  // a nováček, kterému balíček má pomoct, by na obhlídku stejně neměl.
  const z = telo(hra, 'obhlidniZBalicku');
  ok('koupená obhlídka nestrhává herní peníze',
    z.indexOf('S.cash') < 0 && z.indexOf('obhlidkaCena') < 0, '— ' + z.replace(/\s+/g, ' ').slice(0, 110));
  // A panel s uplatněním se nenabízí tomu, kdo žádné obhlídky nemá — ten
  // dostane nabídku ke koupi.
  // Tlačítko na jedno jediné místo bylo navíc: kdo má balíček, zadá v políčku
  // jedničku a vyjde to nastejno.
  ok('v panelu není druhé tlačítko na jedno místo',
    hra.indexOf('do-reveal-balicek') < 0, '— dvě tlačítka na totéž hráče jen brzdí');
  ok('panel jen pro toho, kdo kredit má',
    /obhlidekMam\(\) > 0 \? obhlidkyPanelHtml\(areaId\)/.test(hra));
  ok('a prověření města se nabízí, až když je co odkrývat',
    /zbyva\s*\n?\s*\? '<label class="fld"/.test(telo(hra, 'obhlidkyPanelHtml')));

  // ─── Nabídka tomu, kdo kredit NEMÁ ───────────────────────────────────────
  // Tohle byla první verze špatně: tlačítka se ukazovala jen tomu, kdo už
  // koupil. Kdo nikdy nekoupil, se o balíčcích nedozvěděl — a je to přesně
  // ta chvíle, kdy jsou k něčemu: hráč stojí nad neprověřeným místem a ví,
  // kolik jich ve městě zbývá.
  ok('kdo kredit nemá, dostane nabídku',
    /: obhlidkyNabidnoutLze\(\) \? obhlidkyVyskokHtml\(areaId\) : ''/.test(hra));
  // Nabídka má být vidět, ne být řádkem pod tlačítkem: vlastní karta,
  // velké tlačítko a konkrétní cena nejmenšího balíčku jako návnada.
  const vyskok = telo(hra, 'obhlidkyVyskokHtml');
  ok('nabídka je vlastní karta, ne řádek', /class="card agent"/.test(vyskok));
  ok('a tlačítko je velké', /class="btn big" id="do-obhlidky-koupit"/.test(vyskok));
  ok('návnadou je cena nejmenšího balíčku',
    /obhlidkyNejlevnejsi\(\)/.test(vyskok) && /obhlidky_vyskok_cena/.test(vyskok));
  ok('a nadpis slibuje počet míst', /obhlidky_vyskok_nadpis[\s\S]{0,40}c\.mist/.test(vyskok));
  ok('nabídka říká, co by ho stálo prokliknout to po jednom',
    /obhlidky_vyskok_mesto[\s\S]{0,120}REVEAL_COST/.test(vyskok));
  // Nejlevnější se bere podle ceny, ne podle pořadí v ceníku — jinak by
  // stačilo přehodit řádky a na tlačítku by svítila nejvyšší částka.
  const nej = telo(hra, 'obhlidkyNejlevnejsi');
  ok('nejlevnější se hledá podle ceny', /sort\(/.test(nej) && /price_czk/.test(nej));

  // ─── Cena za místo se nedá napsat v korunách ─────────────────────────────
  // Je pod korunou a měna s celými jednotkami ji zaokrouhlí nahoru: všechny
  // čtyři balíčky pak hlásily „1 Kč za místo" a vypadaly stejně draho.
  // Místo toho se píše, o kolik procent je místo levnější než v nejmenším.
  ok('cena za místo se v korunách neukazuje',
    hra.indexOf('cenaReal(c.za_misto)') < 0, '— zaokrouhlí se na 1 Kč u všech čtyř');
  const radek = telo(hra, 'obhlidkyRadek');
  ok('u větších balíčků se píše sleva na místo',
    /c\.sleva > 0/.test(radek) && /obhlidky_mist_sleva/.test(radek), '— ' + radek.replace(/\s+/g, ' ').slice(0, 120));
  ok('u nejmenšího se sleva nepíše', /obhlidky_mist'/.test(radek));
  ok('server slevu posílá', /sleva: zaklad > 0 \? Math\.max\(0, Math\.round\(\(1 - x\.za_misto \/ zaklad\)/.test(uct));
  // Procenta se počítají ze zobrazené ceny, takže platí i v eurech a zlotých.
  ok('a počítá ji ze zobrazené ceny, ne z haléřů',
    /const cena = prev\.zobraz\(c\.price\);[\s\S]{0,420}za_misto: cena \/ OBHLIDKY\[k\]\.mist/.test(uct));
  ['veta.obhlidky_mist', 'veta.obhlidky_mist_sleva'].forEach((k) => ok('katalog má ' + k, !!KAT[k]));
  // Tlačítko nesmí vést do prázdna: bez brány, ceníku nebo účtu se nenabízí.
  const lze = telo(hra, 'obhlidkyNabidnoutLze');
  ok('bez brány, ceníku nebo účtu se nenabízí nic',
    /ME/.test(lze) && /PAYMENTS_ON/.test(lze) && /OBHLIDKY_CAT/.test(lze), '— ' + lze.replace(/\s+/g, ' '));
  ok('nabídka vede na skutečný nákup', /data-obh-koupit[\s\S]{0,400}buyCash\(/.test(hra));
  ok('katalog má hra.obhlidky_koupit', !!KAT['hra.obhlidky_koupit']);

  ['obchod.obhlidky_nadpis', 'obchod.obhlidka50.name', 'obchod.obhlidka1200.name',
    'karta.obhlidky_pribyly', 'hra.obhlidka_z_balicku', 'hra.proverit_cele_mesto',
    'obhlidky.vysledek_nadpis', 'obhlidky.vysledek_popis', 'obhlidky.zbyva_v_balicku',
    'veta.obhlidky_vysledek_pocet'].forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
