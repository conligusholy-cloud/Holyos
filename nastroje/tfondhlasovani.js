// Hlasování ve fondu, když je hráč členem víc fondů.
//
// Hráč ConteDeJure: „Hlasování taky nefunguje. Dám proti a nic se nestane,
// vyskočí chyba."
//
// Od chvíle, kdy jde být členem víc fondů, vracelo mojeAliance() bez
// výslovného id ten NEJSTARŠÍ z nich. Hlasovací routy si podle něj ověřovaly,
// že návrh patří „mému" fondu — takže návrh z kteréhokoli dalšího fondu
// spadl na „Takový návrh tu není". Hra přitom id fondu vůbec neposílá, takže
// to potkalo každého, kdo má fondy dva a víc.
//
// Správné pořadí je obrácené: najdi návrh, podívej se, čí je, a teprve pak se
// ptej, jestli je hráč členem TOHO fondu.
//
// Čemu se tu brání:
//   • fond se bere z návrhu, ne z toho, ve kterém je hráč „zrovna",
//   • cizí člověk se tím nikam nedostane,
//   • všechny čtyři routy nad návrhem to dělají stejně,
//   • a okno s hlasováním ukazuje návrhy ze všech mých fondů.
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
  const i = zdroj.indexOf('async function ' + jmeno + '(');
  if (i < 0) throw new Error('funkce ' + jmeno + ' v souboru není');
  let h = 0;
  for (let j = zdroj.indexOf('{', i); j < zdroj.length; j++) {
    if (zdroj[j] === '{') h++;
    else if (zdroj[j] === '}') { h--; if (!h) return zdroj.slice(i, j + 1); }
  }
  throw new Error('konec se nenašel');
}
const trade = fs.readFileSync(path.join(KOREN, 'routes/game-trade.routes.js'), 'utf8');

// Svět: hráč 2 je členem fondů 10 (nejstarší) a 20. Hráč 3 není nikde.
const NAVRHY = [
  { id: 101, aliance_id: 10, druh: 'nabidka', stav: 'bezi' },
  { id: 202, aliance_id: 20, druh: 'clenstvi', stav: 'bezi' },
  { id: 303, aliance_id: 30, druh: 'clenstvi', stav: 'bezi' }   // cizí fond
];
const CLENOVE = [
  { id: 1, player_id: 2, aliance_id: 10, stav: 'clen' },
  { id: 2, player_id: 2, aliance_id: 20, stav: 'clen' },
  { id: 3, player_id: 4, aliance_id: 30, stav: 'clen' },
  { id: 4, player_id: 5, aliance_id: 20, stav: 'cekam' }         // ještě není člen
];
function kontext() {
  const c = { Number: Number, parseInt: parseInt, prisma: {
    gameFondNavrh: { findUnique: async (q) => NAVRHY.find((x) => x.id === q.where.id) || null },
    gameAlianceClen: {
      findFirst: async (q) => CLENOVE.find((x) => x.player_id === q.where.player_id
        && x.aliance_id === q.where.aliance_id && x.stav === q.where.stav) || null,
      findMany: async (q) => CLENOVE.filter((x) => x.player_id === q.where.player_id
        && x.stav === q.where.stav)
    }
  } };
  vm.createContext(c);
  vm.runInContext(telo(trade, 'navrhMuj') + '\nthis.navrhMuj = navrhMuj;', c);
  return c;
}

(async () => {
  const c = kontext();

  // ── 1. Fond se bere z návrhu ──────────────────────────────────────────────
  {
    const a = await c.navrhMuj(2, 101);
    ok('návrh z prvního fondu projde', !!a.n && !!a.moje && a.moje.aliance_id === 10);
    // Tohle je ta chyba: dřív se vzal fond 10 (nejstarší) a návrh 202 z fondu
    // 20 mu „nepatřil".
    const b = await c.navrhMuj(2, 202);
    ok('návrh z druhého fondu projde taky', !!b.n && !!b.moje && b.moje.aliance_id === 20,
      b.moje ? 'fond ' + b.moje.aliance_id : 'nic');
    ok('a členství sedí s fondem návrhu', b.n.aliance_id === b.moje.aliance_id);
  }

  // ── 2. Cizí se nikam nedostane ────────────────────────────────────────────
  {
    const a = await c.navrhMuj(2, 303);
    ok('návrh z fondu, kde nejsem, neprojde', !!a.n && a.moje === null);
    const b = await c.navrhMuj(3, 101);
    ok('kdo není nikde, neprojde', b.moje === null);
    const d = await c.navrhMuj(5, 202);
    ok('kdo teprve čeká na přijetí, taky ne', d.moje === null,
      '— stav členství musí být „clen"');
  }

  // ── 3. Neexistující návrh ─────────────────────────────────────────────────
  {
    const a = await c.navrhMuj(2, 999);
    ok('neznámý návrh vrátí prázdno', a.n === null && a.moje === null);
    const b = await c.navrhMuj(2, 'nesmysl');
    ok('nesmyslné id nic neshodí', b.n === null);
  }

  // ── 4. Všechny čtyři routy nad návrhem to dělají stejně ───────────────────
  {
    ['hlas', 'zrusit', 'protinavrh', 'provest'].forEach((r) => {
      const i = trade.indexOf("router.post('/trade/aliance/fond/navrh/:id/" + r + "'");
      ok('routa ' + r + ' existuje', i >= 0);
      const hlava = trade.slice(i, i + 420);
      ok('routa ' + r + ' bere fond z návrhu',
        /const \{ n, moje \} = await navrhMuj\(req\.player\.id, req\.params\.id\);/.test(hlava));
      ok('routa ' + r + ' se neptá mojeAliance na fond z těla',
        !/mojeAliance\(req\.player\.id, \(req\.body \|\| \{\}\)\.aliance_id\)/.test(hlava));
      ok('routa ' + r + ' nezná návrh → 404',
        /if \(!n \|\| !moje/.test(hlava) && /server\.navrh_neni/.test(hlava));
    });
  }

  // ── 5. Okno s hlasováním ukazuje návrhy ze všech mých fondů ───────────────
  {
    const i = trade.indexOf("router.get('/trade/aliance/hlasovani'");
    const hlava = trade.slice(i, i + 700);
    ok('bere se víc fondů', /mojeAliance_vse\(req\.player\.id\)/.test(hlava));
    ok('a hledá se napříč nimi',
      /aliance_id: \{ in: moje\.map\(\(x\) => x\.aliance_id\) \}/.test(hlava));
    ok('kdo není nikde, dostane prázdno', /if \(!moje\.length\) return res\.json/.test(hlava));
  }

  // ── 6. Nic se tím nepovolilo navíc ────────────────────────────────────────
  // Kdo ve fondu nevložil, dál nehlasuje; lhůta dál platí.
  {
    const i = trade.indexOf("router.post('/trade/aliance/fond/navrh/:id/hlas'");
    const telo2 = trade.slice(i, i + 1200);
    ok('po lhůtě se dál nehlasuje', /n\.stav !== 'bezi' \|\| new Date\(n\.do\) <= new Date\(\)/.test(telo2));
    ok('bez vkladu se dál nehlasuje',
      /radky\.some\(\(r\) => r\.clen_id === req\.player\.id && r\.castka > 0\)/.test(telo2));
    ok('a vklady se berou z fondu toho návrhu', /vkladyFondu\(moje\.aliance_id\)/.test(telo2));
  }

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
