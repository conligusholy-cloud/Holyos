// Bleskové převzetí: kolik míst a čím je obsadit.
//
// Co se stalo 6. 12. 2026: jeden kus za 49 Kč sebral hráči 395 míst v jediné
// akci. Server totiž o počtu nerozhodoval vůbec — kolik míst se vezme, říkal
// PROHLÍŽEČ, a server vzal seznam, jaký dostal. A sklad nehlídal taky:
// najdiStroj() chybějící stroj jen zapsal do dohledu a zábor se přepsal stejně,
// takže útočník dostal místa i se stroji, které nikdy neměl.
//
// Čemu se tu brání:
//   • na každé převzaté místo musí být jeden volný stroj TÉHOŽ modelu,
//   • jedna akce vezme nejvýš PREPAD_STROP míst,
//   • kus se nesmí spotřebovat, když není čím obsadit ani jedno místo,
//   • a hráč se musí dozvědět, proč se vzalo míň, než čekal.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const uct = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const prepad = uct.slice(uct.indexOf("router.post('/spots/prepad'"),
  uct.indexOf("router.get('/spots/souboje'"));

// ── Skutečný výběr míst ze serveru, puštěný nad falešným skladem ──────────
const usek = uct.slice(uct.indexOf('    const volne = await prisma.gameOrder.groupBy'),
  uct.indexOf('    // Kus se nespotřebuje za nic'));
ok('výběr míst se v souboru našel', usek.length > 200);
const ctx = { Map: Map, Math: Math, Number: Number, console: console };
vm.createContext(ctx);
vm.runInContext('this.vyber = async function (lze, sklad, PREPAD_STROP) {\n'
  + '  const req = { player: { id: 7 } };\n'
  + '  const prisma = { gameOrder: { groupBy: async () => sklad } };\n'
  + usek
  + '  return { berem: berem.map((c) => c.spot_id), bezStroje };\n};', ctx);
const vyber = ctx.vyber;
const m = (id, model) => ({ spot_id: id, model: model });
const sk = (o) => Object.keys(o).map((k) => ({ model: k, _count: { _all: o[k] } }));

(async () => {
  {
    const r = await vyber([m('a', 'max'), m('b', 'max'), m('c', 'max'), m('d', 'max')],
      sk({ max: 2 }), 50);
    ok('víc míst než strojů se nevezme', r.berem.length === 2,
      '— vzato ' + r.berem.length + ' se dvěma stroji skladem');
    ok('a zbytek se spočítá jako „nebylo čím"', r.bezStroje === 2, '— ' + r.bezStroje);
  }
  {
    const r = await vyber([m('a', 'max'), m('b', 'max'), m('c', 'mini'), m('d', 'mini')],
      sk({ max: 1, mini: 2 }), 50);
    ok('model musí sedět, nestačí „nějaký stroj"',
      r.berem.join(',') === 'a,c,d', '— vzato ' + r.berem.join(','));
    ok('a chybějící model se započítá', r.bezStroje === 1, '— ' + r.bezStroje);
  }
  {
    const mista = [];
    for (let i = 0; i < 120; i++) mista.push(m('s' + i, 'max'));
    const r = await vyber(mista, sk({ max: 500 }), 50);
    ok('strop na jednu akci platí i se skladem plným strojů',
      r.berem.length === 50, '— vzato ' + r.berem.length + ' ze 120');
    ok('a co je nad strop, se nepočítá jako „bez stroje"', r.bezStroje === 0,
      '— ' + r.bezStroje + '; je to jiný důvod a hráč to musí rozeznat');
  }
  {
    const r = await vyber([m('a', ''), m('b', 'max')], sk({}), 50);
    ok('holý zábor bez stroje se vezme i s prázdným skladem',
      r.berem.join(',') === 'a', '— není co stěhovat');
    ok('ale místo se strojem ne', r.bezStroje === 1);
  }
  {
    const r = await vyber([m('a', 'max')], sk({}), 50);
    ok('s prázdným skladem se nevezme nic', r.berem.length === 0);
  }
  {
    const r = await vyber([m('a', 'max')], [], 50);
    ok('ani když evidence skladu vůbec neodpoví', r.berem.length === 0,
      '— výpadek nesmí znamenat „ber všechno"');
  }

  // ── Jak je to zapojené v routě ──────────────────────────────────────────
  const strop = Number((uct.match(/const PREPAD_STROP = (\d+);/) || [])[1]);
  ok('strop je nastavený', Number.isFinite(strop) && strop > 0, '— ' + strop);
  ok('a je to číslo, které útok dávkuje, ne pustí celou síť', strop <= 200,
    '— ' + strop + '; při 395 místech v jedné akci šlo hráče smazat jedním kusem');
  // Výběr sám chodí přes lze; přebírá se ale jen to, co z něj vyšlo.
  const prebira = prepad.slice(prepad.indexOf('const vzata = [];'));
  ok('přebírá se jen to, co prošlo kontrolou', /for \(const c of berem\) \{/.test(prebira)
    && !/for \(const c of lze\) \{/.test(prebira),
    '— jinak je celá kontrola k ničemu');
  const hlidka = prepad.indexOf('if (!berem.length)');
  ok('kus se spotřebuje až po kontrole skladu',
    hlidka >= 0 && hlidka < prepad.indexOf('gameCard.updateMany'),
    '— jinak hráč zaplatí za akci, která nevezme nic');
  ok('a prázdný sklad se hráči řekne',
    /server\.prepad_nemas_stroje/.test(prepad));
  // Dvě věci, které se falešným skladem vyzkoušet nedají — stub je obchází.
  ok('sklad se sčítá PO MODELECH', /by: \['model'\],/.test(prepad),
    '— jinak by na max stačila mini');
  ok('výpadek evidence skladu znamená prázdno, ne všechno',
    /\}\)\.catch\(\(\) => \[\]\);/.test(prepad),
    '— spadlý dotaz se nesmí vyložit jako „stroje má"');
  ok('sklad se počítá hráči, který útočí',
    /where: \{ player_id: req\.player\.id, postaveno_at: null, zruseno_at: null \}/.test(prepad),
    '— stejná definice volného stroje jako v najdiStroj');
  ok('odpověď říká, co se nevzalo a proč',
    /bez_stroje: bezStroje/.test(prepad) && /nad_strop:/.test(prepad) && /strop: PREPAD_STROP/.test(prepad));

  // ── Hra ─────────────────────────────────────────────────────────────────
  ok('panel nenabídne víc, než server vezme',
    /Math\.min\(skladKusu\(\), prepadKandidati\(\)\.length, PREPAD_STROP\)/.test(hra));
  ok('a hráč se dozví, proč se vzalo míň',
    /veta\.prepad_vzato_zbytek/.test(hra));
  ['server.prepad_nemas_stroje', 'veta.prepad_vzato_zbytek', 'prepad.strop_veta']
    .forEach((k) => ok('text ' + k + ' je v katalogu', !!cs[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
