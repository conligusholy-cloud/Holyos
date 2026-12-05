// Mimořádná splátka půjčky od jiného hráče.
//
// Doplatit šlo jen celé. Hráč se sítí za miliardy a hotovostí na pár minut
// (utratí ji za stroje dřív, než naroste) na celý doplatek nedosáhne nikdy —
// a dluh mu běží dál, i když za rok vrátí víc, než si půjčil.
//
// Teď jde poslat i část: o co se zmenší dluh, o tolik klesne splátka za
// herní měsíc. Doba splácení zůstává — kdo platí mimořádně, chce ulevit
// splátce, ne si ji nechat stejnou a jen dřív skončit.
//
// Hlídá se tu hlavně to, že se tím nedá nic vyrobit ani ztratit: po
// mimořádné splátce musí zbývající dluh sedět na korunu.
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
const trade = fs.readFileSync(path.join(KOREN, 'routes/game-trade.routes.js'), 'utf8');
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const DLUH = require('../services/game/dluh-mista');
const routa = trade.slice(trade.indexOf("router.post('/trade/pujcka/:id/splatit'"),
  trade.indexOf("router.post('/trade/pujcka/:id/splatit'") + 4000);

// Opravdová anuita ze serveru a opravdový vzorec hry — ne jejich opis.
const c = { Math, Number };
vm.createContext(c);
vm.runInContext(telo(trade, 'anuita'), c);
vm.runInContext(telo(hra, 'anuitaHry'), c);

// Půjčka 70 M na 12 herních měsíců s 10 % ročně — ta z hlášení.
const pujcka = (castka, urok, mesicu, splaceno) => ({
  castka, urok, mesicu, splaceno: splaceno || 0,
  splatka: c.anuita(castka, urok, mesicu) });

(async () => {
  const p = pujcka(70000000, 0.10, 12);
  const dluh = DLUH.doplatek(p);
  ok('doplatek je míň než součet zbývajících splátek',
    dluh < p.splatka * p.mesicu && dluh > 0,
    '— doplatek ' + dluh + ', splátky ' + (p.splatka * p.mesicu));
  ok('a na začátku odpovídá půjčené částce',
    Math.abs(dluh - p.castka) <= p.mesicu,
    '— ' + dluh + ' vs. ' + p.castka);

  // ── Mimořádná splátka: co zbyde, musí sedět ───────────────────────────────
  // Tohle je ta past. Kdyby se nová splátka počítala z jiného základu nebo
  // na jiný počet měsíců, dluh by po zaplacení neseděl — a hráč by si tím
  // buď vyrobil peníze, nebo o ně přišel.
  [1000, 2500000, 35000000, dluh - 1].forEach((poslal) => {
    const zbyvaMesicu = Math.max(1, p.mesicu - p.splaceno);
    const nova = Math.max(1, c.anuita(dluh - poslal, p.urok, zbyvaMesicu));
    const po = DLUH.doplatek({ ...p, splatka: nova });
    ok('po splátce ' + poslal + ' sedí zbývající dluh',
      Math.abs(po - (dluh - poslal)) <= zbyvaMesicu,
      '— zbylo ' + po + ', čekáno ' + (dluh - poslal));
    ok('  a splátka klesla', nova < p.splatka, '— ' + p.splatka + ' → ' + nova);
  });

  // Rozehraná půjčka: počítá se jen to, co zbývá, ne celá doba.
  const r = pujcka(10000000, 0.10, 50, 20);
  const dluhR = DLUH.doplatek(r);
  const novaR = c.anuita(dluhR - 1000000, r.urok, r.mesicu - r.splaceno);
  ok('u rozehrané půjčky se počítá se zbývajícími měsíci',
    Math.abs(DLUH.doplatek({ ...r, splatka: novaR }) - (dluhR - 1000000)) <= 30,
    '— ' + DLUH.doplatek({ ...r, splatka: novaR }) + ' vs. ' + (dluhR - 1000000));

  // Hra musí hráči ukázat totéž číslo, jaké pak server nastaví.
  ok('hra počítá splátku stejně jako server',
    c.anuitaHry(33000000, 0.1, 12) === c.anuita(33000000, 0.1, 12)
      && c.anuitaHry(1234567, 0, 7) === c.anuita(1234567, 0, 7),
    '— jinak hráč uvidí jiné číslo, než co se stane');

  // ── Co routa smí a nesmí ──────────────────────────────────────────────────
  ok('routa existuje', routa.length > 500);
  ok('bez částky se doplatí celé jako dřív',
    /castka == null\s*\n?\s*\? dluh :/.test(routa),
    '— starší hra posílá prázdné tělo a nesmí se jí nic rozbít');
  ok('víc než dluh poslat nejde', /Math\.min\(dluh, chce\)/.test(routa),
    '— jinak by dlužník věřiteli přeplatil');
  ok('drobné se neposílají', /castka < Math\.min\(SPLATKA_MIN, dluh\)/.test(routa));
  ok('platí se jen z hotovosti', /if \(castka > hotovost\)/.test(routa));
  ok('splácet smí jen dlužník', /p\.borrower_id !== req\.player\.id/.test(routa));
  ok('a jen běžící půjčku', /p\.stav !== 'bezi'/.test(routa));
  ok('celé doplacení půjčku uzavře',
    /stav: 'splaceno', splaceno: p\.mesicu, zmeskano: 0/.test(routa));
  ok('částečné ji nechává běžet a jen sníží splátku',
    /: \{ splatka: novaSplatka \}/.test(routa),
    '— doba splácení zůstává');
  // Sem míří celý výpočet výš: nová splátka se musí počítat ze ZBYLÉHO
  // doplatku a na ZBÝVAJÍCÍ měsíce. Spočítat ji z původní jistiny nebo na
  // celou dobu znamená, že hráč dluh buď umaže zadarmo, nebo si ho zvětší —
  // a na číslech to nepozná nikdo, dokud si to nespočítá.
  ok('nová splátka vychází ze zbylého doplatku',
    /anuita\(dluh - castka, p\.urok, zbyvaMesicu\)/.test(routa),
    '— ne z původní jistiny');
  ok('a rozpočítá se na zbývající měsíce',
    /const zbyvaMesicu = Math\.max\(1, \(p\.mesicu \|\| 0\) - \(p\.splaceno \|\| 0\)\);/.test(routa),
    '— ne na celou původní dobu');
  ok('doba splácení se nemění',
    !/mesicu: /.test(routa.slice(routa.indexOf('gameLoan.update'))),
    '— kdo platí mimořádně, chce nižší splátku, ne dřívější konec');
  ok('peníze odejdou dlužníkovi a přijdou věřiteli',
    /player_id: p\.borrower_id, kind: 'cash', amount: -castka/.test(routa)
      && /player_id: p\.lender_id, kind: 'cash', amount: castka/.test(routa));
  ok('obě strany se to dozvědí i u částečné',
    /dor\.mimoradna_splatka_jsi/.test(routa) && /dor\.mimoradna_splatka_prisla/.test(routa));

  // ── Okno ve hře ───────────────────────────────────────────────────────────
  const okno = telo(hra, 'splatitSheet');
  ok('nabídne nejvýš to, co hráč má', /Math\.min\(dluh, mam\)/.test(okno));
  ok('a pošle přesně to, co je v políčku',
    /apiJson\('\/trade\/pujcka\/' \+ id \+ '\/splatit', \{ castka: kolik \}\)/.test(okno));
  ok('ukáže dopředu, jaká bude splátka pak',
    /tx\('pujcka\.splatka_pak'\)/.test(okno) && /anuitaHry\(dluh - kolik/.test(okno));
  ok('a u celého doplatku řekne, že půjčka skončí',
    /tx\('pujcka\.konec'\)/.test(okno));
  ok('bez hotovosti okno nic nenabízí', /pujcka\.nemas_nic/.test(okno));

  ['server.splatka_je_mala', 'dor.mimoradna_splatka_jsi', 'dor.mimoradna_splatka_prisla',
    'pujcka.doplatit_nadpis', 'pujcka.kolik_poslu', 'pujcka.splatka_pak', 'pujcka.konec',
    'pujcka.nemas_nic', 'veta.pujcka_castecne_hotovo', 'veta.pujcka_splatit_tlacitko']
    .forEach((k) => ok('katalog má ' + k, !!KAT[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
