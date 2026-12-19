// Prozkoumaná města ve vlastním sloupci.
//
// `areas` je mapa měst, která hráč prozkoumal. Nejsou to data hráče — hra si
// je stáhla od nás a jen je posílá zpátky — ale u velké sítě jsou to DVĚ
// PĚTINY celého uloženého stavu: Honza (USD WASH) má 1 016 kB měst z 2 594 kB.
// Dokud ležela uvnitř stavu, počítala se do stropu a cestovala s každým
// uložením. Petulakovi se hra kvůli velikosti osm dní neuložila vůbec.
//
// Dávková migrace se nekoná: stará uložená hra má města pořád uvnitř stavu,
// čte se odtamtud a při prvním uložení se přestěhují sama.
//
// Čemu se tu brání:
//   • hra musí dostat stav i s městy, ať leží kdekoli,
//   • při zápisu musí jít města do sloupce a ze stavu pryč,
//   • značka „města se nemění" nesmí ta uložená přepsat ani smazat,
//   • dohled nesmí po přestěhování tvrdit, že hráč prozkoumal mapu znovu,
//   • a záloha musí být úplná, jinak se z ní nedá obnovit mapa.
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const M = require(path.join(KOREN, 'services/game/mesta'));
const LIMITY = require(path.join(KOREN, 'services/game/limity'));
const ucet = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const admin = fs.readFileSync(path.join(KOREN, 'routes/game-admin.routes.js'), 'utf8');
const strop = fs.readFileSync(path.join(KOREN, 'services/game/strop.js'), 'utf8');
const schema = fs.readFileSync(path.join(KOREN, 'prisma/schema.prisma'), 'utf8');
const migrace = fs.readFileSync(path.join(KOREN,
  'prisma/migrations/20261220010000_mesta_vlastni_sloupec/migration.sql'), 'utf8');

const MESTA = { praha: { spots: [1, 2] }, brno: { spots: [3] } };

// ── 1. Města se najdou, ať leží kdekoli ─────────────────────────────────────
{
  ok('z nového sloupce', M.mestaHrace({ state: { cash: 1 }, areas: MESTA }) === MESTA);
  ok('ze staré uložené hry', M.mestaHrace({ state: { cash: 1, areas: MESTA } }) === MESTA);
  ok('nový sloupec má přednost',
    M.mestaHrace({ state: { areas: { stare: 1 } }, areas: MESTA }) === MESTA,
    '— jinak by se po přestěhování četla stará kopie');
  ok('kdo nemá nic, dostane null', M.mestaHrace({ state: { cash: 1 } }) === null);
  ok('prázdný hráč nic neshodí', M.mestaHrace(null) === null && M.mestaHrace({}) === null);
}

// ── 2. Ven jde stav i s městy ───────────────────────────────────────────────
// Hra o sloupcích nic neví a vědět nemusí: dostane to, co vždycky.
{
  const ven = M.stavVen({ state: { cash: 5, units: [] }, areas: MESTA });
  ok('hra dostane města', ven.areas === MESTA);
  ok('i zbytek stavu', ven.cash === 5 && Array.isArray(ven.units));
  const stary = { state: { cash: 5, areas: MESTA } };
  ok('u staré uložené hry taky', M.stavVen(stary).areas === MESTA);
  ok('a stav se tím nepřepíše', stary.state.cash === 5);
  // Uložený stav se tím nesmí znečistit: kdo ho pak zapíše zpátky (oprava
  // skladu, srovnání se zábory, sundání náhrobku), vrátil by města dovnitř.
  const novy = { state: { cash: 5 }, areas: MESTA };
  const kopie = M.stavVen(novy);
  ok('a do uloženého stavu se města nevloží', novy.state.areas === undefined,
    '— jinak by je tam vrátil každý, kdo stav zapíše zpátky');
  ok('ven přitom jsou', kopie.areas === MESTA);
  ok('a je to jiný objekt', kopie !== novy.state);
  ok('bez měst se vrací stav, jak je',
    M.stavVen({ state: { cash: 5 } }).cash === 5);
  ok('bez stavu se vrací null', M.stavVen({ areas: MESTA }) === null);
}

// ── 3. Při zápisu jdou města ze stavu pryč ──────────────────────────────────
{
  const puv = { cash: 5, units: [1], areas: MESTA };
  const r = M.rozdel(puv);
  ok('ve stavu po rozdělení města nejsou', r.stav.areas === undefined);
  ok('a jsou v tom druhém', r.mesta === MESTA);
  ok('zbytek stavu zůstal', r.stav.cash === 5 && r.stav.units === puv.units);
  ok('původní objekt se nepřepsal', puv.areas === MESTA,
    '— jinak by o města přišel ten, kdo stav dál používá');
  // Značka „města se nemění" se doplní dřív, ale kdyby sem přesto dorazila,
  // nesmí se uložit jako města ani smazat ta, co tam jsou.
  const z = M.rozdel({ cash: 1, areas: '=' });
  ok('značka se do sloupce nezapíše', z.mesta === null);
  ok('a ze stavu zmizí', z.stav.areas === undefined);
  const b = M.rozdel({ cash: 1 });
  ok('bez měst se do sloupce nesahá', b.mesta === null);
}

// ── 4. Do stropu se města nepočítají ────────────────────────────────────────
{
  const velka = { praha: 'x'.repeat(200000) };
  ok('stav velký jen kvůli městům se do stropu nepočítá',
    LIMITY.velikostStavu({ cash: 1, areas: velka }) < 200,
    String(LIMITY.velikostStavu({ cash: 1, areas: velka })));
  ok('a po rozdělení už je tam nikdo nenajde',
    M.rozdel({ cash: 1, areas: velka }).stav.areas === undefined);
}

// ── 5. Routy to dělají ──────────────────────────────────────────────────────
{
  ok('uložení dělí stav na dvě části',
    /const \{ stav: stavBezMest, mesta: mestaNova \} = MESTA\.rozdel\(st\);/.test(ucet));
  ok('a když přišla jen značka, do sloupce se nepíše',
    /const mesta = mestaBezeZmeny \? null : mestaNova;/.test(ucet)
    && /const mestaBezeZmeny = st\.areas === '=';/.test(ucet),
    '— přepisovat megabajt měst při každém uložení je ta práce navíc, kvůli'
    + ' které se stěhování dělá');
  ok('do state jde ta bez měst', /data: Object\.assign\(\{ state: stavBezMest,/.test(ucet));
  ok('a města do svého sloupce', /mesta \? \{ areas: mesta \} : \{\},/.test(ucet));
  ok('když se města nemění, do sloupce se nesahá',
    /mesta \? \{ areas: mesta \} : \{\}/.test(ucet),
    '— prázdný objekt znamená, že Prisma ten sloupec vynechá');
  ok('značka za města se doplní z toho, kde doopravdy jsou',
    /const mame = MESTA\.mestaHrace\(req\.player\);/.test(ucet));
  const kolikVen = (ucet.match(/state: MESTA\.stavVen\(/g) || []).length;
  ok('všechna místa, co stav posílají hře, ho posílají i s městy', kolikVen === 3,
    '— ' + kolikVen + ' (přihlášení, /account/me, konflikt verzí)');
  ok('a nikde se neposílá holý state',
    !/state: p\.state \|\| null/.test(ucet) && !/state: hrac\.state \|\| null/.test(ucet)
    && !/state: req\.player\.state \|\| null/.test(ucet));
}

// ── 6. Dohled nesmí tvrdit, že hráč prozkoumal mapu znovu ───────────────────
// Nový stav chodí od hry i s městy. Kdyby se porovnával proti starému bez
// nich, vyšlo by při KAŽDÉM uložení, že hráč prozkoumal celou mapu — a dohled
// by to počítal jako výdaj, který nesedí.
{
  ok('dohled porovnává proti stavu i s městy',
    /const zakl = zaklad === undefined \? MESTA\.stavVen\(p\) : zaklad;/.test(strop));
  ok('a rozdíl měst se pořád počítá',
    /kolikKlicu\(no\.areas\) - kolikKlicu\(st\.areas\)/.test(strop),
    '— průzkum něco stojí, to se rušit nemá');
}

// ── 7. Záloha musí být úplná ────────────────────────────────────────────────
{
  ok('záloha nese stav i s městy', /state: MESTA\.stavVen\(p\)/.test(admin),
    '— záloha, ze které se nedá obnovit mapa, není záloha');
  ok('administrace počítá města odkudkoli',
    /Object\.keys\(MESTA\.mestaHrace\(p\) \|\| \{\}\)\.length/.test(admin));
  ok('a velikost ukazuje tu, co se o strop otírá',
    /velikostStavu\(p\.state\)/.test(admin));
}

// ── 8. Databáze ─────────────────────────────────────────────────────────────
{
  ok('sloupec je ve schématu', /\n  areas         Json\?/.test(schema));
  ok('migrace ho přidává', /ADD COLUMN IF NOT EXISTS "areas" JSONB/.test(migrace));
  ok('a nic nepřesouvá', !/UPDATE /i.test(migrace),
    '— jeden velký UPDATE přes mnohamegabajtové stavy by jen dlouho držel zámek');
  ok('migrace nemá BOM', migrace.charCodeAt(0) !== 0xFEFF,
    '— s BOMem spadne migrate deploy a nenaběhne celá aplikace');
}

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
