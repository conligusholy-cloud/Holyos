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
//   • jedna akce vezme nejvýš PREPAD_STROP míst (pojistka proti nesmyslně
//     velké žádosti — skutečná mez je sklad),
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
// Přepínač sklad_povinny rozhoduje, jestli se podle skladu ODMÍTÁ, nebo se
// chybějící stroje jen počítají. Pouštíme skutečný kód v obou polohách.
vm.runInContext('this.vyber = async function (lze, sklad, PREPAD_STROP, povinny) {\n'
  + '  const req = { player: { id: 7 } };\n'
  + '  const prisma = { gameOrder: { groupBy: async () => sklad } };\n'
  + '  const nastaveni = async () => ({ sklad_povinny: povinny ? "1" : "0" });\n'
  + usek
  + '  return { berem: berem.map((c) => c.spot_id), bezStroje, skladPovinny };\n};', ctx);
const vyberSurovy = ctx.vyber;
// Výchozí poloha testů je „sklad se hlídá" — to je ta přísnější.
const vyber = (lze, sklad, strop) => vyberSurovy(lze, sklad, strop, true);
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

  // ── Přepínač sklad_povinny ──────────────────────────────────────────────
  // Evidence skladu na serveru je záměrně neúplná (stroje koupené dřív, než
  // se nákupy zapisovaly, v ní nejsou — proto existuje /sklad-doplnit). Odmítat
  // podle ní je správné teprve tehdy, až to správce zapne. Do té doby se
  // chybějící stroje jen spočítají; strop na jednu akci platí tak jako tak.
  {
    const mista = [{ spot_id: 'a', model: 'max' }, { spot_id: 'b', model: 'max' }];
    const prisne = await vyberSurovy(mista, sk({}), 50, true);
    ok('se zapnutým hlídáním se bez stroje nevezme nic', prisne.berem.length === 0,
      '— vzato ' + prisne.berem.length);
    const volne = await vyberSurovy(mista, sk({}), 50, false);
    ok('s vypnutým hlídáním se hráč neblokuje', volne.berem.length === 2,
      '— neúplná evidence nesmí hráči sebrat zaplacený kus');
    ok('ale chybějící stroje se spočítají i tak', volne.bezStroje === 2,
      '— ' + volne.bezStroje + '; jinak by nebylo podle čeho ten přepínač zapnout');
    const stropVolne = await vyberSurovy(
      Array.from({ length: 120 }, (_, i) => ({ spot_id: 's' + i, model: 'max' })),
      sk({}), 50, false);
    ok('a strop platí i s vypnutým hlídáním', stropVolne.berem.length === 50,
      '— ' + stropVolne.berem.length + '; strop je ta jistota, sklad jen přísnost navíc');
  }

  // ── Jak je to zapojené v routě ──────────────────────────────────────────
  const strop = Number((uct.match(/const PREPAD_STROP = (\d+);/) || [])[1]);
  ok('strop je nastavený', Number.isFinite(strop) && strop > 0, '— ' + strop);
  // Strop není brzda na sílu útoku — tou je sklad. Je to pojistka proti
  // nesmyslně velké žádosti, aby jedna cesta nezačala přepisovat statisíce
  // záborů v jedné transakci. Hlídá se tedy jen to, že je konečný a že se
  // z něj nestane „kolik si kdo napíše".
  ok('a je konečný', strop <= 1000000,
    '— ' + strop + '; bez stropu by jedna žádost mohla přepsat celou databázi');
  ok('ale neškrtí hráče s velkým skladem', strop >= 1000,
    '— ' + strop + '; kdo má tři sta praček, má je umět rozmístit naráz');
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
  ok('a jestli se sklad vůbec hlídal', /sklad_hlidan: skladPovinny/.test(prepad),
    '— bez toho se nepozná, proč se vzalo víc, než má hráč strojů');
  ok('přísnost se bere z nastavení, ne natvrdo',
    /String\(nast\.sklad_povinny \|\| '0'\) === '1'/.test(prepad),
    '— stejný přepínač, jakým se řídí najdiStroj');

  // ── Hra ─────────────────────────────────────────────────────────────────
  // Server odepisuje stroj STEJNÉHO modelu, jaký na tom místě stojí. Dokud
  // panel scital cely sklad dohromady, sliboval hraci mista, ktera server
  // stejne nevzal — USD WASH dostal nabidku na 1 266 a vzalo se mu 500.
  ok('panel nenabídne víc, než server vezme',
    /var lze = prepadStrop\(\);\s*\n\s*var strop = lze\.celkem;/.test(hra));
  ok('a počítá to po modelech, stejně jako server',
    /podle\[c\.model\]\.mist\+\+;/.test(hra)
    && /r\.vezmu = Math\.min\(r\.mist, r\.skladem\);/.test(hra));
  ok('posílají se jen místa, na která stroj zbývá',
    /if \(!\(zbyva\[c\.model\] > 0\)\) continue;/.test(hra));
  ok('a hráč se dozví, proč se vzalo míň',
    /veta\.prepad_vzato_zbytek/.test(hra));
  ['server.prepad_nemas_stroje', 'veta.prepad_vzato_zbytek', 'prepad.strop_veta']
    .forEach((k) => ok('text ' + k + ' je v katalogu', !!cs[k]));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
