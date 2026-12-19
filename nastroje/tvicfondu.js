// Jeden hráč, víc fondů.
//
// Pravidlo „jedno členství" nedrželo jen kód — hlídal ho ČÁSTEČNÝ UNIKÁTNÍ
// INDEX v databázi (player_id, kde stav = 'clen'). Schválně: na souběh dvou
// přijetí ve stejnou vteřinu by se v kódu snadno zapomnělo. Bez migrace by
// se tedy druhé členství nikdy nepovolilo, ať se v kódu udělá cokoli.
//
// Co se tím ale NESMÍ rozvolnit:
//   • do téhož fondu dvakrát,
//   • strop členů jednoho fondu,
//   • a hlavně: každá akce ve fondu musí vědět, O KTERÝ fond jde. Dokud
//     brala „můj fond" bez parametru, trefil by se vklad, hlas nebo návrh
//     do toho, který databáze vrátila první.
//
// A ještě jedno: hráči mají načtenou starší hru, která fond neposílá. Ta
// musí dál fungovat — spadne se jí na nejstarší členství.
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
const schema = fs.readFileSync(path.join(KOREN, 'prisma/schema.prisma'), 'utf8');
const migrace = fs.readdirSync(path.join(KOREN, 'prisma/migrations'))
  .filter((d) => /vic_clenstvi_ve_fondech/.test(d))
  .map((d) => fs.readFileSync(path.join(KOREN, 'prisma/migrations', d, 'migration.sql'), 'utf8'))
  .join('\n');
const puvodni = fs.readFileSync(path.join(KOREN,
  'prisma/migrations/20261118220000_game_aliance/migration.sql'), 'utf8');

(async () => {
  // ── Databáze ──────────────────────────────────────────────────────────────
  ok('původní pravidlo drželo v databázi',
    /CREATE UNIQUE INDEX[\s\S]{0,120}game_aliance_clen_jedno_clenstvi/.test(puvodni),
    '— bez migrace by se druhé členství nikdy nepovolilo');
  ok('migrace ten index ruší',
    /DROP INDEX IF EXISTS "game_aliance_clen_jedno_clenstvi"/.test(migrace));
  ok('ale dvojice fond + hráč zůstává jedinečná',
    /@@unique\(\[aliance_id, player_id\]\)/.test(schema)
      && !/DROP INDEX[\s\S]*aliance_player_key/.test(migrace),
    '— do téhož fondu dvakrát vstoupit nejde');

  // ── Každá akce ví, o který fond jde ───────────────────────────────────────
  const bezParametru = (rt.match(/mojeAliance\(req\.player\.id\)/g) || []).length;
  ok('žádná cesta se neptá na „můj fond" bez fondu', bezParametru === 0,
    '— nalezeno ' + bezParametru + '; trefila by se do toho, který vrátí databáze první');
  // Fond se dá určit dvěma způsoby a oba jsou v pořádku: hra ho pošle, nebo
  // se vezme z věci, o které se rozhoduje. Druhý způsob je dokonce lepší —
  // hra id fondu u návrhů neposílá vůbec a hlasování kvůli tomu padalo na
  // „Takový návrh tu není".
  const sParametrem = (rt.match(/mojeAliance\(req\.player\.id, /g) || []).length;
  const zNavrhu = (rt.match(/navrhMuj\(req\.player\.id, req\.params\.id\)/g) || []).length;
  ok('a všechny ho předávají', sParametrem + zNavrhu >= 12,
    '— ' + sParametrem + ' z parametru, ' + zNavrhu + ' z návrhu');
  ok('u návrhu se fond bere z něj samého',
    /where: \{ player_id: playerId, aliance_id: n\.aliance_id, stav: 'clen' \}/.test(rt),
    '— jinak by se hlasovalo jen ve fondu, do kterého hráč vstoupil první');
  ok('a týká se to všech čtyř cest nad návrhem', zNavrhu === 4, '— ' + zNavrhu);
  ok('GET si ho bere z dotazu, POST z těla',
    /mojeAliance\(req\.player\.id, \(req\.query \|\| \{\}\)\.aliance_id\)/.test(rt)
      && /mojeAliance\(req\.player\.id, \(req\.body \|\| \{\}\)\.aliance_id\)/.test(rt));
  ok('vizitka se ptá na TEN fond, ne na „nějaký můj"',
    /const moje = await mojeAliance\(req\.player\.id, alianceId\);/.test(rt),
    '— jinak by „tvůj fond" svítilo u cizího');

  // ── Starší hra nesmí přestat fungovat ─────────────────────────────────────
  const mojeFn = rt.slice(rt.indexOf('async function mojeAliance(playerId, alianceId)'),
    rt.indexOf('async function mojeAliance_vse'));
  ok('bez fondu se spadne na nejstarší členství',
    /where: \{ player_id: playerId, stav: 'clen' \}, orderBy: \{ id: 'asc' \}/.test(mojeFn),
    '— hráči mají načtenou starou verzi, která fond neposílá');
  ok('a s fondem se hledá členství právě v něm',
    /where: \{ player_id: playerId, aliance_id: id, stav: 'clen' \}/.test(mojeFn));
  ok('a stará odpověď s jedním fondem zůstává',
    /aliance: moje \? \{ id: moje\.aliance_id/.test(rt));
  ok('vedle ní jde seznam všech pro přepínač',
    /aliance_vse: vsechna\.map/.test(rt));
  ok('„jsem jinde" už žádosti nebrání, ale pole zůstává',
    /jinde: false,/.test(rt),
    '— starší hra ho čte a tlačítko by jí zmizelo');

  // ── Co se nesmělo rozvolnit ───────────────────────────────────────────────
  const pozvat = rt.slice(rt.indexOf("router.post('/trade/aliance/pozvat'"),
    rt.indexOf("router.post('/trade/aliance/pozvanku-zrusit'"));
  ok('zvát smí jen člen TOHO fondu',
    /mojeAliance\(req\.player\.id, \(req\.body \|\| \{\}\)\.aliance_id\)/.test(pozvat)
      && /if \(!moje\)/.test(pozvat),
    '— jinak by člen jednoho fondu zval do druhého');
  ok('zvaný nesmí být už v tomhle fondu',
    /where: \{ player_id: koho, aliance_id: moje\.aliance_id, stav: 'clen' \}/.test(pozvat),
    '— a že je členem jinde, zvaní nebrání');
  ok('žádat nejde o fond, kde už jsem',
    /where: \{ player_id: req\.player\.id, aliance_id: alianceId, stav: 'clen' \}/.test(rt));
  ok('při provedení žádosti se to ověří znovu',
    /where: \{ player_id: koho, aliance_id: moje\.aliance_id, stav: 'clen' \}[\s\S]{0,200}ten_hrac_uz_clenem_je/.test(rt));
  const stropu = (rt.match(/ALIANCE\.jeMisto\(/g) || []).length;
  ok('strop členů platí dál', stropu >= 3, '— hlídá se na ' + stropu + ' místech');
  const odejit = rt.slice(rt.indexOf("router.post('/trade/aliance/odejit'"),
    rt.indexOf("router.post('/trade/aliance/odejit'") + 700);
  ok('odejít jde jen z konkrétního fondu',
    /mojeAliance\(req\.player\.id, \(req\.body \|\| \{\}\)\.aliance_id\)/.test(odejit),
    '— jinak by hráč se třemi členstvími nevěděl, které skončilo');

  // ── Co přijetí pozvánky dělá s ostatními ──────────────────────────────────
  ok('ostatní pozvánky po přijetí zůstávají',
    !/deleteMany\(\{\s*\n?\s*where: \{ player_id: req\.player\.id, stav: 'pozvan' \}/.test(rt),
    '— dokud bylo členství jedno, bylo jejich smazání milosrdné; teď je to ztráta');

  // ── Žebříček ──────────────────────────────────────────────────────────────
  ok('žebříček počítá se všemi mými fondy',
    /\(mojeFondy \|\| \[\]\)\.some\(\(x\) => x\.aliance_id === f\.id\)/.test(acct),
    '— jinak by si hráč svůj druhý fond v žebříčku nenašel');
  ok('a „kde stojím" bere ten nejvýš postavený',
    /sort\(\(a, b\) => a\.poradi - b\.poradi\)\[0\]/.test(acct));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
