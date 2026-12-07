// Prádlomaty z ničeho a ruční oprava skladu.
//
// obnovChybejiciUnity() je záchrana ztracené evidence: když hra o prádlomatu
// neví, ale server ho u hráče vede, vrátí ho. Jenže běží DŘÍV než fronta
// převzetí — a čerstvě přebrané místo vypadá úplně stejně. Po bleskovém
// převzetí tak hráči přibylo 396 prádlomatů, ze skladu neubyl ani jeden a
// přípojky nikdo nezaplatil. Stroje se vyrobily z ničeho.
//
// Druhá část: sklad žije v uložené hře, takže když se jednou rozejde, nejde
// to spravit jinak než ručně. Od toho je sklad-oprava — posouvá o zadaná
// čísla, nikdy nepřepisuje, a pod nulu nejde.
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const adm = fs.readFileSync(path.join(KOREN, 'routes/game-admin.routes.js'), 'utf8');
const O = require(path.join(KOREN, 'services/game/sklad-oprava.js'));

// ── Stroje z ničeho ───────────────────────────────────────────────────────
const obnov = hra.slice(hra.indexOf('function obnovChybejiciUnity() {'),
  hra.indexOf('function reconcileUnits() {'));
ok('záchrana evidence nesahá na místa čekající na převzetí',
  /if \(cekam\(\)\[sid\]\) return;/.test(obnov),
  '— jinak stroj vznikne z ničeho a ze skladu neubyde');
ok('a sama o sobě sklad nemění', !/S\.stock\[/.test(obnov),
  '— vrací prádlomaty, za které se kdysi zaplatilo');
const fronta = hra.slice(hra.indexOf('function prevezmiMista() {'),
  hra.indexOf('// ─── Denní odměna'));
ok('fronta převzetí stroj ze skladu odepisuje',
  /S\.stock\[ceka\.model\] = inStock\(ceka\.model\) - 1;/.test(fronta));
ok('a bez stroje skladem místo nedostaví',
  /if \(inStock\(ceka\.model\) < 1\) \{/.test(fronta));
ok('a nechá ho ve frontě, ne aby ho zahodila',
  /return;\s*\/\/ zkusíme to zas, až stroj bude/.test(fronta));
ok('přípojky se platí',
  /doFinance\(f, \{ druh: 'misto'/.test(fronta) && /canFinance\(conn/.test(fronta));

// ── Ruční oprava skladu ───────────────────────────────────────────────────
// Zápis je podmíněný verzí stavu: hráč může mít hru otevřenou a uložit si ji
// mezi čtením a zápisem. Falešná databáze to umí předstírat (n.uloziMezitim).
function fake(stav, n) {
  const o = n || {};
  return { gamePlayer: {
    findUnique: async () => (stav === null ? null
      : { id: 2, nick: 'Conte', company: 'USD WASH',
          state_rev: o.rev != null ? o.rev : 3, state: stav }),
    updateMany: async (a) => {
      fake.kdeZapsano = a.where;
      if (o.uloziMezitim) return { count: 0 };   // hráč si hru mezitím uložil
      fake.ulozeno = a.data.state;
      fake.zapsanaData = a.data;
      return { count: 1 };
    },
  } };
}
(async () => {
  {
    const v = await O.oprava(fake({ stock: { mini: 200, flex: 100, max: 200 } }),
      { hrac: 2, zmeny: { mini: -164, max: -163, flex: -69 }, ostro: false });
    ok('nanečisto spočítá, co by z toho bylo',
      v.po.mini === 36 && v.po.flex === 31 && v.po.max === 37,
      '— ' + JSON.stringify(v.po));
    ok('a nic neuloží', fake.ulozeno === undefined);
    ok('původní stav je v odpovědi vidět', v.pred.mini === 200);
  }
  fake.ulozeno = undefined;
  {
    const f = fake({ cash: 5, stock: { mini: 200, flex: 100, max: 200 } });
    await O.oprava(f, { hrac: 2, zmeny: { max: -10 }, ostro: true });
    void f;
    ok('doopravdy sklad uloží', fake.ulozeno && fake.ulozeno.stock.max === 190,
      '— ' + JSON.stringify(fake.ulozeno && fake.ulozeno.stock));
    ok('a zbytek uložené hry nechá být', fake.ulozeno && fake.ulozeno.cash === 5,
      '— jinak by se hráči přepsala celá hra');
  }
  // ── Hráč s otevřenou hrou ────────────────────────────────────────────────
  // Tohle je ta past: hra si uloží svůj starý stav a opravu tiše přepíše.
  // Proto se zapisuje jen proti verzi, kterou jsme četli, a verze se zvedá.
  fake.ulozeno = undefined; fake.zapsanaData = undefined; fake.kdeZapsano = undefined;
  {
    const f = fake({ stock: { max: 9 } }, { rev: 4 });
    await O.oprava(f, { hrac: 2, zmeny: { max: -1 }, ostro: true });
    ok('zapisuje se jen proti přečtené verzi',
      fake.kdeZapsano && fake.kdeZapsano.state_rev === 4,
      '— ' + JSON.stringify(fake.kdeZapsano));
    ok('a verze se zvedne', fake.zapsanaData && fake.zapsanaData.state_rev === 5,
      '— jinak hra uloží svůj starý stav se stejnou verzí a opravu přepíše');
  }
  fake.ulozeno = undefined;
  {
    const f = fake({ stock: { max: 9 } }, { rev: 4, uloziMezitim: true });
    const v = await O.oprava(f, { hrac: 2, zmeny: { max: -1 }, ostro: true });
    ok('když si hráč hru mezitím uloží, oprava se neprovede',
      !!v.chyba && fake.ulozeno === undefined, '— ' + v.chyba);
    ok('a je z toho poznat, že se má pustit znovu', /znovu/.test(String(v.chyba)));
  }
  fake.ulozeno = undefined;
  {
    const v = await O.oprava(fake({ stock: { max: 5 } }),
      { hrac: 2, zmeny: { max: -50 }, ostro: false });
    ok('pod nulu sklad nejde', v.po.max === 0, '— ' + v.po.max);
    ok('a je vidět, o kolik to nevyšlo', v.nedosahlo.max === 45, '— ' + v.nedosahlo.max);
  }
  // Bez jediné změny je to jen nahlédnutí: po opravě se jím ověří, že to sedlo.
  fake.ulozeno = undefined;
  {
    const v = await O.oprava(fake({ stock: { mini: 284, flex: 1, max: 2 } }),
      { hrac: 2, zmeny: {}, ostro: true });
    ok('bez zadané změny se jen nahlédne', v.nahled === true && !v.chyba);
    ok('a ani při ostrém volání se nic neuloží', fake.ulozeno === undefined,
      '— není co posunout, tak se nesahá na uloženou hru');
    ok('náhled ukáže, co je teď skladem',
      v.pred.mini === 284 && v.po.mini === 284, '— ' + JSON.stringify(v.po));
    ok('a tisk to řekne nahoře', /SKLAD HRÁČE — jen náhled/.test(O.tisk(v)));
    ok('a nenabízí POST', !/pošli totéž jako POST/.test(O.tisk(v)),
      '— není co posílat');
  }
  {
    const v = await O.oprava(fake(null), { hrac: 999, zmeny: { max: -1 }, ostro: true });
    ok('neexistující hráč se pozná', !!v.chyba);
  }
  {
    const v = await O.oprava(fake(undefined), { hrac: 2, zmeny: { max: -1 }, ostro: true });
    ok('hráč bez uložené hry se pozná', !!v.chyba, '— ' + v.chyba);
  }
  {
    const v = await O.oprava(fake({ stock: { max: 9 } }),
      { hrac: 2, zmeny: { max: 3 }, ostro: false });
    ok('přidat jde taky', v.po.max === 12, '— ' + v.po.max);
  }

  ok('tisk řekne, jestli šlo o nanečisto',
    /NANEČISTO/.test(O.tisk({ id: 2, nick: 'x', zmeny: { max: -1 }, pred: { mini: 0, flex: 0, max: 1 },
      po: { mini: 0, flex: 0, max: 0 }, nedosahlo: {}, ostro: false })));
  ok('a u ostré opravy to taky řekne',
    /PROVEDENO/.test(O.tisk({ id: 2, nick: 'x', zmeny: { max: -1 }, pred: { mini: 0, flex: 0, max: 1 },
      po: { mini: 0, flex: 0, max: 0 }, nedosahlo: {}, ostro: true })));

  // ── Jak je to zapojené v administraci ───────────────────────────────────
  ok('GET opravu jen ukáže', /router\.get\('\/sklad-hraci'[\s\S]{0,320}ostro: false/.test(adm),
    '— nanečisto se nesmí nic změnit');
  ok('a teprve POST ji provede', /router\.post\('\/sklad-hraci'[\s\S]{0,320}ostro: true/.test(adm));
  ok('ostrá oprava se zapíše do logu',
    /\[game-sklad\] ruční oprava skladu hráče/.test(adm),
    '— sáhnutí do cizí uložené hry nesmí být neviditelné');

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
