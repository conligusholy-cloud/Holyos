// Srovnání uložené hry hráče se zábory.
//
// Když hráči někdo přebere místa, jeho hra o tom neví, dokud si ji neotevře.
// Teprve pak prádlomaty na cizích záborech smaže a za každý si vrátí stroj na
// sklad. Tohle dělá totéž na serveru — a musí to kopírovat pravidla hry, ne
// si vymýšlet vlastní, jinak se ty dvě cesty rozejdou a stroj se započítá
// dvakrát (nebo zmizí).
//
// Čemu se tu brání:
//   • prádlomat se smaže JEN tam, kde zábor drží někdo jiný; o místě, o kterém
//     evidence nic neví, se nerozhoduje,
//   • za smazaný se vrací stroj TÉHOŽ modelu,
//   • u náhrobku (prodané, zabavené) se nevrací nic — tam hráč o stroj přišel,
//   • a po srovnání nemá co dělat (pustit dvakrát nesmí nic zdvojit).
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const S = require(path.join(KOREN, 'services/game/srovnani-hrace.js'));
const adm = fs.readFileSync(path.join(KOREN, 'routes/game-admin.routes.js'), 'utf8');
const str = fs.readFileSync(path.join(KOREN, 'public/velin/sklad-hraci.html'), 'utf8');

const u = (spot, model) => ({ spotId: spot, eco: { model: model } });
function fake(stav, claimy) {
  const f = { gamePlayer: {
    findUnique: async () => (stav === null ? null
      : { id: 21, nick: 'bluesky2030', company: 'laundryUNLIMITeD', jazyk: 'cs', state: stav }),
    update: async (a) => { f.ulozeno = a.data.state; return a.data; },
  }, gameSpotClaim: { findMany: async () => (claimy || []) } };
  return f;
}
const ja = (spot) => ({ spot_id: spot, player_id: 21, nick: 'bluesky2030' });
const cizi = (spot) => ({ spot_id: spot, player_id: 2, nick: 'ConteDeJure' });

(async () => {
  {
    const f = fake({ units: [u('a', 'mini'), u('b', 'max'), u('c', 'flex'), u('d', 'mini')],
      stock: { mini: 0, flex: 0, max: 0 } }, [ja('a'), cizi('b'), cizi('c'), cizi('d')]);
    const v = await S.srovnej(f, { hrac: 21, ostro: false });
    ok('prádlomaty na cizích záborech se najdou', v.ztraceno === 3, '— ' + v.ztraceno);
    ok('a vrací se stroj téhož modelu',
      v.vraceno.max === 1 && v.vraceno.flex === 1 && v.vraceno.mini === 1,
      '— ' + JSON.stringify(v.vraceno));
    ok('vlastní místo zůstává', v.pradlomatu_po === 1, '— ' + v.pradlomatu_po);
    ok('nanečisto nic neuloží', f.ulozeno === undefined);
    ok('a je vidět, komu to teď patří', v.komu[0] && v.komu[0][0] === 'ConteDeJure',
      '— ' + JSON.stringify(v.komu));
  }
  {
    const f = fake({ cash: 7, areas: { x: 1 }, units: [u('a', 'mini'), u('b', 'max')],
      stock: { mini: 5 } }, [cizi('a'), cizi('b')]);
    await S.srovnej(f, { hrac: 21, ostro: true });
    ok('zbytek uložené hry zůstane',
      f.ulozeno && f.ulozeno.cash === 7 && f.ulozeno.areas && f.ulozeno.areas.x === 1,
      '— jinak by se hráči přepsala celá hra');
    ok('doopravdy se uloží síť i sklad',
      f.ulozeno && f.ulozeno.units.length === 0 && f.ulozeno.stock.mini === 6
        && f.ulozeno.stock.max === 1,
      '— ' + JSON.stringify(f.ulozeno && f.ulozeno.stock));
    const v2 = await S.srovnej(fake(f.ulozeno, [cizi('a'), cizi('b')]), { hrac: 21, ostro: true });
    ok('podruhé už nemá co dělat', v2.ztraceno === 0 && v2.vraceno.mini === 0,
      '— jinak by se stroje zdvojily při každém spuštění');
  }
  {
    const f = fake({ units: [u('a', 'mini')], stock: {} }, []);
    const v = await S.srovnej(f, { hrac: 21, ostro: true });
    ok('o místě bez záboru se nerozhoduje',
      v.ztraceno === 0 && v.neznamych === 1 && v.pradlomatu_po === 1,
      '— chybějící řádek nesmí hráče připravit o prádlomat');
    ok('a nic se neuloží', f.ulozeno === undefined);
  }
  {
    const f = fake({ units: [u('a', 'mini'), u('b', 'max')], stock: {}, prodano: { a: 1 } },
      [cizi('a'), cizi('b')]);
    const v = await S.srovnej(f, { hrac: 21, ostro: false });
    ok('prodaný/zabavený stroj se nevrací', v.vraceno.mini === 0 && v.nahrobku === 1,
      '— tam o něj hráč opravdu přišel');
    ok('ale ze sítě zmizí taky', v.pradlomatu_po === 0);
    ok('a stroj z druhého místa se vrátí', v.vraceno.max === 1);
  }
  {
    const f = fake({ units: [{ spotId: 'a#1', eco: { model: 'max' } }], stock: {} },
      [cizi('a')]);
    const v = await S.srovnej(f, { hrac: 21, ostro: false });
    ok('druhý stroj na témže místě se páruje se záborem', v.ztraceno === 1,
      '— na vlastním pozemku stojí víc strojů pod id „místo#1"');
  }
  {
    const f = fake({ units: [u('a', 'nesmysl')], stock: {} }, [cizi('a')]);
    const v = await S.srovnej(f, { hrac: 21, ostro: false });
    ok('neznámý model stroj nevyrobí', v.cizichModelu === 1
      && S.MODELY.every((m) => v.vraceno[m] === 0), '— ' + JSON.stringify(v.vraceno));
  }
  {
    const v = await S.srovnej(fake(null, []), { hrac: 999, ostro: true });
    ok('neexistující hráč se pozná', !!v.chyba);
    const v2 = await S.srovnej(fake(undefined, []), { hrac: 21, ostro: true });
    ok('hráč bez uložené hry se pozná', !!v2.chyba, '— ' + v2.chyba);
  }
  {
    const f = fake({ units: [u('a', 'mini')], stock: { mini: 3 } }, [ja('a')]);
    const v = await S.srovnej(f, { hrac: 21, ostro: true });
    ok('když hra se zábory sedí, nic se neuloží',
      f.ulozeno === undefined && /Není co srovnávat/.test(S.tisk(v)));
  }

  // ── Úvěr na přípojky ztraceného místa ───────────────────────────────────
  // Hra ho po ztrátě místa odpojí (osirelyUver) a splácí dál. Kdyby to tady
  // chybělo, zůstal by viset na cizím záboru — a hra už se k němu nedostane,
  // protože prádlomat tam nenajde.
  fake.ulozeno = undefined;
  {
    const f = fake({ units: [u('a', 'mini'), u('b', 'max')], stock: {},
      loans: [{ spotId: 'a', popis: 'Úvěr na přípojky' }, { spotId: 'jine', popis: 'jiný' }] },
      [cizi('a'), ja('b')]);
    const v = await S.srovnej(f, { hrac: 21, ostro: false });
    ok('nanečisto spočítá i úvěry k odpojení', v.uveru_odpojit === 1, '— ' + v.uveru_odpojit);
    await S.srovnej(f, { hrac: 21, ostro: true });
    const l = f.ulozeno.loans;
    ok('úvěr na ztracené místo se odpojí', l[0].spotId === null, '— ' + JSON.stringify(l[0]));
    ok('a pozná se to na popisu', /místo zrušeno/.test(l[0].popis), '— ' + l[0].popis);
    ok('úvěr na jiné místo zůstává', l[1].spotId === 'jine' && l[1].popis === 'jiný');
    ok('a úvěr se nemaže — splácí se dál', l.length === 2, '— ' + l.length);
  }
  {
    // Dvakrát za sebou nesmí přilepit dovětek dvakrát.
    const stav = { units: [u('a', 'mini')], stock: {},
      loans: [{ spotId: 'a', popis: 'Úvěr' }] };
    const f1 = fake(stav, [cizi('a')]);
    await S.srovnej(f1, { hrac: 21, ostro: true });
    const prvni = f1.ulozeno;
    const f2 = fake(Object.assign({}, prvni, { units: [u('a', 'mini')] }), [cizi('a')]);
    await S.srovnej(f2, { hrac: 21, ostro: true });
    const popis = f2.ulozeno.loans[0].popis;
    ok('dovětek se nepřilepí dvakrát',
      (popis.match(/místo zrušeno/g) || []).length === 1, '— ' + popis);
  }
  {
    // A ani tehdy, když úvěr dovětek už nese a na místě pořád visí — tak ho
    // nechala hra, než se k srovnání dostal server.
    const f = fake({ units: [u('a', 'mini')], stock: {},
      loans: [{ spotId: 'a', popis: 'Úvěr (místo zrušeno)' }] }, [cizi('a')]);
    await S.srovnej(f, { hrac: 21, ostro: true });
    const popis = f.ulozeno.loans[0].popis;
    ok('ani u úvěru, který dovětek už má',
      (popis.match(/místo zrušeno/g) || []).length === 1, '— ' + popis);
    ok('ale od místa se odpojí stejně', f.ulozeno.loans[0].spotId === null);
  }

  // ── Zapojení ─────────────────────────────────────────────────────────────
  ok('GET jen ukáže', /router\.get\('\/srovnat-hrace'[\s\S]{0,260}ostro: false/.test(adm));
  ok('a POST provede', /router\.post\('\/srovnat-hrace'[\s\S]{0,260}ostro: true/.test(adm));
  ok('ostré srovnání se zapíše do logu',
    /\[game-sklad\] srovnání hráče #/.test(adm));
  ok('stránka má tlačítko na srovnání', /id="srovnat"/.test(str));
  ok('ostré srovnání je zprvu schované',
    /id="karta-srovnat-ostro" style="display:none"/.test(str));
  ok('a nenabídne se, když není co srovnávat',
    /r\.t\.indexOf\('Není co srovnávat'\) < 0/.test(str),
    '— tlačítko, které nic neudělá, jen svádí');
  ok('před zápisem se stránka zeptá',
    /Opravdu srovnat hru hráče se zábory\?/.test(str));
  ok('a dotaz přikládá cookie',
    /srovnat-hrace\?hrac='[\s\S]{0,140}credentials: 'same-origin'/.test(str));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
