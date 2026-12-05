// Fond, který vlastní kus jiného fondu.
//
// Akcii fondu směl dosud držet jen hráč — v databázi byl držitel natvrdo
// player_id. Právě na tomhle stál bug s fondovými podíly: držitel může být
// hráč NEBO fond a kde se s druhou možností nepočítá, tam se buď nevyplácí,
// nebo to spadne.
//
// Dvě věci, které se tu hlídají nejvíc:
//
//  1. OCENĚNÍ. Cizí fond se v majetku vede POŘIZOVACÍ CENOU. Kdyby se počítal
//     skutečnou hodnotou a A vlastnilo kus B a B kus A, počítání hodnoty by
//     se zacyklilo donekonečna.
//  2. KAM JDOU PENÍZE. Doručenky jsou vedené na hráče a fond si žádnou
//     nevyzvedne — fondu se musí připisovat rovnou do pokladny, jinak se
//     dividenda cestou ztratí.
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const rt = fs.readFileSync(path.join(KOREN, 'routes/game-trade.routes.js'), 'utf8');
const acct = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const divz = fs.readFileSync(path.join(KOREN, 'services/game/akcie-dividenda.js'), 'utf8');
const schema = fs.readFileSync(path.join(KOREN, 'prisma/schema.prisma'), 'utf8');
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const FOND = require('../services/game/fond');
const AKCIE = require('../services/game/akcie');
const migrace = fs.readdirSync(path.join(KOREN, 'prisma/migrations'))
  .filter((d) => /akcie_drzi_i_fond/.test(d))
  .map((d) => fs.readFileSync(path.join(KOREN, 'prisma/migrations', d, 'migration.sql'), 'utf8'))
  .join('\n');

(async () => {
  // ── Databáze ──────────────────────────────────────────────────────────────
  ok('migrace existuje', migrace.length > 200);
  ok('držitelem smí být fond', /ADD COLUMN "fond_id" INTEGER/.test(migrace));
  ok('a hráč už být nemusí',
    /ALTER COLUMN "player_id" DROP NOT NULL/.test(migrace));
  ok('právě jeden držitel, nikdy obojí ani žádný',
    /CHECK \(\("player_id" IS NULL\) <> \("fond_id" IS NULL\)\)/.test(migrace),
    '— řádek, o kterém by kód nevěděl, co je zač, nesmí vzniknout');
  ok('fond nedrží sám sebe',
    /CHECK \("fond_id" IS NULL OR "fond_id" <> "aliance_id"\)/.test(migrace),
    '— co nevydal, eviduje akcie_vydano');
  ok('jeden řádek na fond a držitele',
    /CREATE UNIQUE INDEX "game_akcie_fond_fond"/.test(migrace));
  ok('schéma to zná taky',
    /player_id   Int\?/.test(schema) && /fond_id     Int\?/.test(schema)
      && /@@unique\(\[aliance_id, fond_id\]/.test(schema));
  // Úpis fondem nemá kupujícího z řad hráčů.
  ok('kupujícím obchodu smí být fond',
    /ALTER COLUMN "kupujici_id" DROP NOT NULL/.test(migrace)
      && /ADD COLUMN "kupujici_fond_id" INTEGER/.test(migrace));
  ok('a schéma to zná', /kupujici_id    Int\?/.test(schema)
    && /kupujici_fond_id Int\?/.test(schema));
  // Prázdný kupující znamenal v kapitálu zpětný výkup. Úpis se pozná dřív —
  // podle prázdného PRODÁVAJÍCÍHO — takže se nákup fondem nespočítá obráceně.
  const kap = AKCIE.kapital([{ cena: 100, pocet: 10, prodavajici_id: null, kupujici_id: null }]);
  ok('úpis fondem se počítá jako peníze DO pokladny',
    kap.vybrano === 1000 && kap.vyplaceno === 0,
    '— ' + JSON.stringify(kap));

  // ── Ocenění pořizovací cenou ──────────────────────────────────────────────
  const aliance = [{ id: 1, nazev: 'A', pokladna: 1000 }, { id: 2, nazev: 'B', pokladna: 500 }];
  const bez = FOND.zebricek(aliance, new Map(), [], new Map(), true);
  const s = FOND.zebricek(aliance, new Map(), [], new Map(), true,
    [{ fond_id: 1, aliance_id: 2, pocet: 5, porizovaci: 7000 }]);
  const najdi = (l, id) => l.filter((x) => x.id === id)[0];
  ok('akcie cizího fondu zvedají hodnotu o pořizovací cenu',
    najdi(s, 1).hodnota - najdi(bez, 1).hodnota === 7000,
    '— ' + najdi(bez, 1).hodnota + ' → ' + najdi(s, 1).hodnota);
  ok('a tomu druhému fondu se tím nic nemění',
    najdi(s, 2).hodnota === najdi(bez, 2).hodnota);
  // Tohle je ta past: kdyby se cizí fond cenil skutečnou hodnotou, dva fondy
  // vlastnící se navzájem by počítání zacyklily.
  const kruh = FOND.zebricek(aliance, new Map(), [], new Map(), true, [
    { fond_id: 1, aliance_id: 2, pocet: 5, porizovaci: 7000 },
    { fond_id: 2, aliance_id: 1, pocet: 3, porizovaci: 400 },
  ]);
  ok('křížové vlastnictví se nezacyklí',
    najdi(kruh, 1).hodnota === 8000 && najdi(kruh, 2).hodnota === 900,
    '— ' + JSON.stringify(kruh.map((x) => [x.id, x.hodnota])));
  ok('prázdná držba hodnotu nehýbe',
    najdi(FOND.zebricek(aliance, new Map(), [], new Map(), true,
      [{ fond_id: 1, aliance_id: 2, pocet: 0, porizovaci: 9999 }]), 1).hodnota
      === najdi(bez, 1).hodnota);
  ok('žebříček i graf ten seznam opravdu dostanou',
    /FOND\.zebricek\(aliance, clenuVFondu, drzeneFondy, jmeniFirmy, false, akcieFondu\)/.test(acct)
      && /FOND\.zebricek\(aliance, clenu, drzene, jmeniFirmy, true, akcieFondu\)/
        .test(fs.readFileSync(path.join(KOREN, 'services/game/fond-historie.js'), 'utf8')),
    '— jinak by se držba do hodnoty nikdy nedostala');

  // ── Kam jdou peníze ───────────────────────────────────────────────────────
  ok('průběžná dividenda umí i fond', /async function dorovnejFond/.test(divz)
    && /dorovnejFond/.test(divz.slice(divz.indexOf('module.exports'))));
  ok('fondu se připisuje do pokladny, ne doručenkou',
    /if \(proFond\) \{[\s\S]{0,200}gameAliance\.update\(\{ where: \{ id \},\s*\n?\s*data: \{ pokladna: \{ increment: plat \} \} \}\)/.test(divz),
    '— doručenku si fond nevyzvedne a peníze by se ztratily');
  ok('hráči dál chodí doručenka', /gameDelivery\.create\(\{ data: \{ player_id: id, kind: 'cash'/.test(divz));
  ok('hledá se podle toho, kdo drží',
    /proFond \? \{ fond_id: id \} : \{ player_id: id \}/.test(divz));
  // Jednorázová dividenda: stejná past.
  const jedn = rt.slice(rt.indexOf("if (n.druh === 'akcie_dividenda')"),
    rt.indexOf("if (n.druh === 'akcie_dividenda')") + 2200);
  ok('jednorázová dividenda si všimne fondu mezi držiteli',
    /select: \{ player_id: true, fond_id: true, pocet: true \}/.test(jedn));
  ok('a připíše mu ji do pokladny',
    /if \(x\.fond_id != null\) \{[\s\S]{0,180}pokladna: \{ increment: castka \}/.test(jedn));

  // ── Nákup ─────────────────────────────────────────────────────────────────
  const nakup = rt.slice(rt.indexOf("if (n.druh === 'akcie_nakup')"),
    rt.indexOf("if (n.druh === 'akcie_dividenda')"));
  ok('nákup je zásadní rozhodnutí', FOND.prahDruhu('akcie_nakup') === FOND.ZASADNI,
    '— platí se z pokladny a fond si pořídí kus někoho, koho neřídí');
  ok('provedení existuje', nakup.length > 500);
  ok('sám sebe fond nekoupí', /cilId === moje\.aliance_id/.test(nakup));
  ok('platí se z pokladny, a jen když na to je',
    /where: \{ id: moje\.aliance_id, pokladna: \{ gte: r\.castka \} \}/.test(nakup));
  ok('a cíli to do pokladny přibude',
    /pokladna: \{ increment: r\.castka \}/.test(nakup));
  ok('cena a počet se před zápisem ověří znovu',
    /akcie_cena: cil\.akcie_cena, akcie_vydano: cil\.akcie_vydano/.test(nakup),
    '— mezi hlasováním a provedením je až den');
  ok('držba se zapíše na fond, ne na hráče',
    /fond_id: moje\.aliance_id, pocet: r\.pocet, porizovaci: BigInt\(r\.castka\)/.test(nakup));
  ok('a pořizovací cena se přičítá, ne přepisuje',
    /porizovaci: \{ increment: BigInt\(r\.castka\) \}/.test(nakup),
    '— tím se to oceňuje, takže přepsání by hodnotu snížilo');
  ok('dividenda cíle se doúčtuje PŘED úpisem',
    /DIV\.dorovnejFond\(moje\.aliance_id\)[\s\S]{0,200}hodnotaFondu\(cilId\)/.test(nakup),
    '— po úpisu má fond jiný počet kusů a nabíhalo by se z něj');
  ok('souběh se překládá na slušnou hlášku',
    /SOUBEH\.odpoved\(e, res, stx\(req\)\)/.test(nakup));
  ok('a ta hláška v katalogu je', !!KAT['server.cena_akcie_se_zmenila']);

  // ── Kniha akcionářů ───────────────────────────────────────────────────────
  const kniha = rt.slice(rt.indexOf("router.get('/trade/akcie/:id/kniha'"),
    rt.indexOf("router.post('/trade/akcie/:id/obchod'"));
  ok('do dotazu na hráče se nedostane prázdné id',
    /const hraciId = radky\.map\(\(r\) => r\.player_id\)\.filter\(\(x\) => x != null\);/.test(kniha),
    '— Prisma by na null spadla');
  ok('a do dotazu na fondy taky ne',
    /const fondyId = radky\.map\(\(r\) => r\.fond_id\)\.filter\(\(x\) => x != null\);/.test(kniha));
  ok('fond v knize má jméno fondu', /fondJmeno\.get\(x\.fond_id\)/.test(kniha));
  ok('a je poznat, že je to fond', /fond: x\.fond_id != null/.test(kniha));
  ok('„já" se netrefí do prázdna', /x\.player_id != null && x\.player_id === req\.player\.id/.test(kniha));
  ok('kniha drží i fond_id', /fond_id: r\.fond_id == null \? null : r\.fond_id/
    .test(fs.readFileSync(path.join(KOREN, 'services/game/akcie.js'), 'utf8')));

  // ── Co je vidět ve hře ────────────────────────────────────────────────────
  ok('karta návrhu nespadne na výplatu',
    /n\.druh === 'akcie_nakup'[\s\S]{0,160}veta\.fond_akcie_nakup_popis/.test(hra));
  ok('tlačítko má vlastní popisek', /akcie_nakup: 'fond\.akcie_nakup_provest'/.test(hra));
  ok('svůj vlastní fond si v nabídce koupit nejde',
    /f\.id !== muj/.test(hra));
  ok('a nabízí se jen fondy, co mají co prodat',
    /\(f\.volne \|\| 0\) > 0 && \(f\.cena \|\| 0\) > 0/.test(hra));
  ok('vizitka ukáže, co fond drží v cizích fondech',
    /f\.akcie_cizi \|\| \[\]/.test(hra) && /akcie_cizi: vCizich\.map/.test(rt));

  ['dor.fond_navrh_akcie_nakup', 'dor.fond_akcie_koupeny', 'server.fond_sam_sebe_nekoupi',
    'fond.akcie_nakup', 'fond.akcie_nakup_provest', 'fond.akcie_v_cizich',
    'veta.fond_akcie_nakup_popis', 'veta.fond_akcie_v_cizim']
    .forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
