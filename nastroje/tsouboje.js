// Kdo komu vzal místo — záložka Souboje.
//
// Čemu se tu brání:
//   • Zápis evidence NESMÍ shodit samotný převod. Místo už přešlo, stroj se
//     přesunul; kdyby na zápisu spadla výpověď, zůstala by hra v půlce.
//   • Dopočet z doručenek se nesmí spustit dvakrát — historie by se zdvojila
//     a hráč by viděl dvojnásobné ztráty. Drží to počítadlo i unikátní dor_id.
//   • Dopočítané řádky si musí nechat PŮVODNÍ datum doručenky. Jinak by
//     všechny staré souboje spadly na dnešek a „naposledy" by lhalo.
//   • Oba směry: kdo bral mně i komu jsem bral já. Druhý směr závisí na tom,
//     že se u dopočtu podařilo najít útočníkovo id podle jména firmy.
//   • Sám sobě místo nikdo nebere (hráč může mít víc záborů ve hře).
//   • Záložka je vlastní pohled, ne filtr seznamu míst: paintMista se musí
//     větvit DŘÍV, než začne skládat řádky, jinak se kreslí oba.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const acct = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const schema = fs.readFileSync(path.join(KOREN, 'prisma/schema.prisma'), 'utf8');
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const html = fs.readFileSync(path.join(KOREN, 'public/compounder/game/index.html'), 'utf8');
const migrace = fs.readdirSync(path.join(KOREN, 'prisma/migrations'))
  .filter((d) => /kdo_komu_vzal_misto/.test(d))
  .map((d) => fs.readFileSync(path.join(KOREN, 'prisma/migrations', d, 'migration.sql'), 'utf8'))
  .join('\n');
const PREVODY = require(path.join(KOREN, 'services/game/prevody.js'));

// Falešná databáze: pamatuje si, co se do ní zapsalo, a umí na povel spadnout.
function fakePrisma(nastav) {
  const n = nastav || {};
  const stav = { radky: [], vytvoreno: 0, smazano: [] };
  stav.prisma = {
    gameSpotPrevod: {
      create: async (a) => { if (n.spadni) throw new Error('db je pryč');
        stav.radky.push(a.data); stav.vytvoreno++; return a.data; },
      createMany: async (a) => { if (n.spadni) throw new Error('db je pryč');
        a.data.forEach((d) => stav.radky.push(d)); stav.vytvoreno += a.data.length;
        return { count: a.data.length }; },
      count: async () => n.uzDopocitano ? 3 : 0,
      // Nejstarší živě zapsaný převod — hranice, za kterou se nedopočítává.
      findFirst: async () => (n.prvniZapis ? { kdy: n.prvniZapis } : null),
      deleteMany: async (a) => { stav.smazano.push(a.where); return { count: n.zdvojenych || 0 }; },
    },
    gameDelivery: { findMany: async (a) => {
      const mez = a && a.where && a.where.created_at && a.where.created_at.lt;
      return (n.dorucenky || []).filter((d) => !mez || d.created_at < mez);
    } },
    gamePlayer: { findMany: async () => n.hraci || [] },
  };
  return stav;
}

(async () => {
  // ── Databáze ──────────────────────────────────────────────────────────────
  ok('migrace zakládá tabulku převodů',
    /CREATE TABLE "game_spot_prevody"/.test(migrace));
  ok('a dor_id je v ní jedinečné',
    /CREATE UNIQUE INDEX[\s\S]{0,80}game_spot_prevody_dor_id_key[\s\S]{0,60}"dor_id"/.test(migrace),
    '— jinak by druhý dopočet historii zdvojil');
  ok('schéma zná model GameSpotPrevod',
    /model GameSpotPrevod \{[\s\S]*@@map\("game_spot_prevody"\)/.test(schema));
  const modelPrevod = schema.slice(schema.indexOf('model GameSpotPrevod {'),
    schema.indexOf('@@map("game_spot_prevody")'));
  ok('útočník z dopočtu smí zůstat nenalezený',
    /na_id\s+Int\?/.test(modelPrevod),
    '— firmu šlo mezitím přejmenovat');
  ok('a hledá se podle obou stran',
    /@@index\(\[z_id, kdy\]\)/.test(schema) && /@@index\(\[na_id, kdy\]\)/.test(schema));

  // ── Zápis nesmí shodit převod ─────────────────────────────────────────────
  {
    const f = fakePrisma({ spadni: true });
    let vyhodilo = false;
    try {
      await PREVODY.zapis(f.prisma, { spot_id: 'm1', z_id: 1, z_nick: 'a',
        na_id: 2, na_nick: 'b', duvod: 'prepad' });
    } catch (e) { vyhodilo = true; }
    ok('spadlý zápis nevyhodí výjimku', !vyhodilo,
      '— místo už přešlo, výpověď by zůstala v půlce');
  }
  {
    const f = fakePrisma({ spadni: true });
    let vyhodilo = false;
    try {
      await PREVODY.zapisVic(f.prisma, [{ spot_id: 'm1', z_id: 1, z_nick: 'a',
        na_id: 2, na_nick: 'b', duvod: 'prepad' }]);
    } catch (e) { vyhodilo = true; }
    ok('a hromadný zápis taky ne', !vyhodilo);
  }

  // ── Co se zapsat nesmí ────────────────────────────────────────────────────
  {
    const f = fakePrisma();
    await PREVODY.zapis(f.prisma, { z_id: 7, z_nick: 'a', na_id: 7, na_nick: 'a', duvod: 'prepad' });
    ok('sám sobě místo nikdo nebere', f.vytvoreno === 0, '— zapsáno ' + f.vytvoreno);
  }
  {
    const f = fakePrisma();
    await PREVODY.zapis(f.prisma, { z_id: 1, z_nick: 'a', na_id: 2, na_nick: 'b', duvod: 'prodej' });
    ok('a cizí důvod se nezapíše', f.vytvoreno === 0,
      '— duvod drží databáze jako text, pohled podle něj počítá rozpad');
  }
  {
    const f = fakePrisma();
    await PREVODY.zapisVic(f.prisma, [
      { spot_id: 'm1', z_id: 1, z_nick: 'a', na_id: 2, na_nick: 'b', duvod: 'prepad' },
      { spot_id: 'm2', z_id: 3, z_nick: 'c', na_id: 3, na_nick: 'c', duvod: 'prepad' },
    ]);
    ok('hromadný zápis stejně filtruje', f.vytvoreno === 1, '— zapsáno ' + f.vytvoreno);
  }

  // ── Dopočet z doručenek ───────────────────────────────────────────────────
  const DEN = new Date('2026-10-01T10:00:00Z');
  const dorucenky = [
    { id: 11, player_id: 5, text_kod: 'dor.prepad_obet', created_at: DEN,
      text_data: { p1: 'MEGA GROUP', p2: 4 } },
    { id: 12, player_id: 5, text_kod: 'dor.vyzva_obet', created_at: DEN,
      text_data: { p1: 'Neznámá firma', p2: 2 } },
  ];
  const hraci = [{ id: 9, nick: 'mega', company: 'MEGA GROUP' },
    { id: 5, nick: 'petulak', company: 'Petulak s.r.o.' }];
  {
    const f = fakePrisma({ dorucenky, hraci });
    const kolik = await PREVODY.dopocitej(f.prisma);
    ok('dopočet vezme obě doručenky', kolik === 2, '— ' + kolik);
    const a = f.radky.find((r) => r.dor_id === 11);
    const b = f.radky.find((r) => r.dor_id === 12);
    ok('útočník se najde podle jména firmy', a && a.na_id === 9);
    ok('a přepad se pozná jako přepad', a && a.duvod === 'prepad');
    ok('počet míst se vezme z doručenky', a && a.pocet === 4, '— ' + (a && a.pocet));
    ok('řádek si nechá PŮVODNÍ datum', a && a.kdy === DEN,
      '— jinak by všechny staré souboje spadly na dnešek');
    ok('a pozná se, že je dopočítaný', a && a.zdroj === 'dopocet',
      '— hráči se u něj píše, že počtu nemá věřit na místo přesně');
    ok('která místa to byla, se nepředstírá', a && a.spot_id === null,
      '— doručenka nesla jen počet');
    ok('nenalezená firma zůstane bez id', b && b.na_id === null && b.na_nick === 'Neznámá firma',
      '— na její straně se převod neukáže, ale ztráta se nezahodí');
    ok('výpověď se pozná jako výpověď', b && b.duvod === 'vypoved');
  }
  {
    const f = fakePrisma({ dorucenky, hraci, uzDopocitano: true });
    const kolik = await PREVODY.dopocitej(f.prisma);
    ok('podruhé už dopočet neběží', kolik === 0 && f.vytvoreno === 0,
      '— jinak by hráč viděl dvojnásobné ztráty');
  }
  // ── Hranice: od živého zápisu se nedopočítává ───────────────────────────
  {
    // Doručenka o akci, kterou už zapsal živý zápis. Dopočet ji musí nechat být.
    const f = fakePrisma({ dorucenky, hraci, prvniZapis: new Date('2026-09-01T00:00:00Z') });
    const kolik = await PREVODY.dopocitej(f.prisma);
    ok('doručenka z doby živého zápisu se nedopočítá', kolik === 0,
      '— ' + kolik + '; jinak se tentýž souboj počítá dvakrát (396 → 792)');
  }
  {
    const f = fakePrisma({ dorucenky, hraci, prvniZapis: new Date('2026-12-01T00:00:00Z') });
    const kolik = await PREVODY.dopocitej(f.prisma);
    ok('starší doručenka se dopočítá dál', kolik === 2, '— ' + kolik);
  }
  {
    const f = fakePrisma({ dorucenky, hraci, prvniZapis: new Date('2026-09-01T00:00:00Z'),
      zdvojenych: 7 });
    await PREVODY.dopocitej(f.prisma);
    const maz = f.smazano[0] || {};
    ok('zdvojené řádky z dřívější verze se uklidí',
      maz.zdroj === 'dopocet' && maz.kdy && maz.kdy.gte instanceof Date,
      '— ' + JSON.stringify(maz));
    ok('a maže se jen to, co leží za hranicí',
      maz.kdy && maz.kdy.gte.getTime() === new Date('2026-09-01T00:00:00Z').getTime(),
      '— poctivě dopočítaná historie musí zůstat');
  }
  {
    const f = fakePrisma({ dorucenky, hraci });
    await PREVODY.dopocitej(f.prisma);
    ok('bez jediného živého zápisu se nemaže nic', f.smazano.length === 0,
      '— není podle čeho poznat, co je zdvojené');
  }
  {
    const f = fakePrisma({ dorucenky: [{ id: 13, player_id: 9, text_kod: 'dor.prepad_obet',
      created_at: DEN, text_data: { p1: 'MEGA GROUP', p2: 1 } }], hraci });
    await PREVODY.dopocitej(f.prisma);
    ok('doručenka sám od sebe se zahodí', f.vytvoreno === 0);
  }

  // ── Kde se zapisuje ───────────────────────────────────────────────────────
  const dobehle = acct.slice(acct.indexOf('async function dobehleVypovedi()'),
    acct.indexOf('const claimPub ='));
  ok('po doběhlé výpovědi se převod zapíše',
    /PREVODY\.zapis\(prisma, \{ spot_id: c\.spot_id[\s\S]{0,200}duvod: 'vypoved' \}\)/.test(dobehle),
    '— tudy mizí většina míst, přeplacením nájmu');
  ok('a zapisuje se ten, kdo o místo přišel, ne ten, kdo ho bral',
    /z_id: c\.player_id, z_nick: c\.nick,\s*\n\s*na_id: c\.vyzyvatel_id/.test(dobehle),
    '— prohozené strany by ukázaly ztráty jako zisky');

  const prepad = acct.slice(acct.indexOf("router.post('/spots/prepad'"),
    acct.indexOf("router.get('/spots/souboje'"));
  ok('bleskové převzetí sbírá převody za všechna vzatá místa',
    /prevody\.push\(\{ spot_id: c\.spot_id[\s\S]{0,200}duvod: 'prepad' \}\)/.test(prepad));
  ok('a zapisuje je jednou dávkou',
    /await PREVODY\.zapisVic\(prisma, prevody\);/.test(prepad),
    '— padesát míst = padesát zápisů po jednom');
  const hlidka = prepad.indexOf('if (!zmena.count) continue;');
  ok('zapisuje se až po úspěšné změně záboru',
    hlidka >= 0 && hlidka < prepad.indexOf('prevody.push('),
    '— jinak by se evidovalo i místo, které nakonec nepřešlo');

  // ── Cesta pro záložku ─────────────────────────────────────────────────────
  const route = acct.slice(acct.indexOf("router.get('/spots/souboje'"),
    acct.indexOf("router.post('/spots/claim'"));
  ok('záložka posílá oba směry',
    /ztraty: slozit\(ztratyR, 'na_id', 'na_nick'\)/.test(route)
      && /zisky: slozit\(ziskyR, 'z_id', 'z_nick'\)/.test(route),
    '— u ztrát je protistrana ten, kdo bral; u zisků ten, komu se bralo');
  ok('ztráty se hledají podle mě jako poškozeného',
    /findMany\(\{ where: \{ z_id: ja \}/.test(route)
      && /findMany\(\{ where: \{ na_id: ja \}/.test(route));
  ok('dopočet se spustí při prvním otevření',
    /await PREVODY\.dopocitej\(prisma\)\.catch/.test(route),
    '— a nesmí shodit odpověď, když se nepovede');
  ok('rozpad na výpovědi a blesková převzetí sedí s důvodem',
    /if \(r\.duvod === 'prepad'\) z\.prepad \+= r\.pocet; else z\.vypoved \+= r\.pocet;/.test(route));
  ok('protistrana bez id se slučuje podle jména',
    /const klic = id != null \? 'h' \+ id : 'j' \+ nick\.toLowerCase\(\);/.test(route),
    '— jinak by se stejný útočník rozpadl na řádek za každou doručenku');
  ok('a nese příznak, že jsou v něm dopočítané řádky',
    /if \(r\.zdroj === 'dopocet'\) z\.dopocet = true;/.test(route));
  ok('řadí se od toho, kdo ubral nejvíc',
    /sort\(\(a, b\) => b\.pocet - a\.pocet\)/.test(route));

  // ── Hra ───────────────────────────────────────────────────────────────────
  ok('záložka je v rozhraní', /data-misto="souboje"/.test(html));
  ok('a má přeloženou popisku',
    /souboje: 'hra\.zal_souboje'/.test(hra), '— jinak zůstane česky ve všech řečech');
  const paint = hra.slice(hra.indexOf('function paintMista() {'),
    hra.indexOf('// ─── Hromadné rozmístění skladu'));
  ok('pohled se větví dřív, než se skládají řádky míst',
    paint.indexOf("MISTA_FILTR === 'souboje'") < paint.indexOf('var vse = vsechnaMista();'),
    '— jinak se kreslí souboje i seznam míst pod nimi');
  ok('a po vykreslení soubojů se končí',
    /box\.innerHTML = soubojeHtml\(\);[\s\S]{0,420}\n    return;\n  \}/.test(paint));
  ok('při přepnutí na záložku se čísla načtou znovu',
    /if \(MISTA_FILTR === 'souboje'\) SOUBOJE = null;/.test(hra),
    '— mezitím mohl někdo další místo vzít');
  ok('nenačtené souboje se poznají od prázdných',
    /var SOUBOJE = null;/.test(hra) && /if \(SOUBOJE === null\) return/.test(hra),
    '— prázdný objekt by se tvářil jako „nikdo ti nic nevzal"');
  // Za jeden den padne soubojů několik — bez času je nerozliší.
  ok('u souboje je vidět datum I čas',
    /function datumCas\(x\) \{/.test(hra)
      && /tx\('veta\.souboje_naposledy', \{ p1: datumCas\(x\.posledni\) \}\)/.test(hra),
    '— samotné „7. 12." nerozliší ranní převzetí od nočního');
  ok('a u jednotlivých míst taky', /datumCas\(m\.kdy\)/.test(hra));
  {
    const telo = hra.slice(hra.indexOf('function datumCas(x) {'),
      hra.indexOf('var SOUBOJE = null;'));
    const f = new Function('return ' + telo.slice(telo.indexOf('function datumCas')))();
    ok('minuta pod deset se píše s nulou', /:05$/.test(f('2026-12-07T09:05:00')),
      '— ' + f('2026-12-07T09:05:00') + '; jinak z toho je „9:5"');
    ok('a nesmysl nic neshodí', f('nesmysl') === '');
  }

  ok('a spadlé načtení se hráči řekne',
    /SOUBOJE\.chyba\) return[\s\S]{0,80}souboje\.chyba/.test(hra),
    '— mlčení by vypadalo jako klid');

  // ── Texty ─────────────────────────────────────────────────────────────────
  const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
  ['hra.zal_souboje', 'souboje.nadpis', 'souboje.ztraty', 'souboje.zisky',
    'souboje.dopocet', 'souboje.dopocet_popis', 'souboje.chyba', 'obecne.mist']
    .forEach((k) => ok('text ' + k + ' je v katalogu', !!cs[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
