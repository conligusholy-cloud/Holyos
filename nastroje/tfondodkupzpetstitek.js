// Jak se ve fondu jmenuje zpětný odkup.
//
// Majitel firmy nabídl, že si svůj podíl koupí od fondu zpátky. Na kartě
// fondu se o tom ale psalo „Vyplatit 0 L$ z fondu" a tlačítko pod tím
// říkalo „Vyplatit členům" — popis i tlačítko pro odkup chyběly, takže
// obojí spadlo na výplatu členům a nula se vzala z částky, kterou odkup
// vůbec nemá. Člen fondu tak hlasoval o něčem jiném, než co četl.
//
// Testuje se SKUTEČNÝ kód vytažený z game.js, ne jeho opis.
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
const KAT = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));
const TEXTY = require('../services/game/texty');

// Popis návrhu. tx() se nahrazuje opravdovým katalogem, ať se pozná, že
// klíč v katalogu doopravdy je a že se do něj trefí i údaje.
function popis(n) {
  const ctx = { Math, String, Number, Object,
    tx: (klic, udaje) => TEXTY.t(klic, udaje, 'cs'),
    esc: (x) => String(x == null ? '' : x),
    pctHra: (x) => Math.round((Number(x) || 0) * 100) + ' %' };
  vm.createContext(ctx);
  vm.runInContext(telo(hra, 'fondNavrhPopis'), ctx);
  return ctx.fondNavrhPopis(n);
}

const ODKUP = { druh: 'odkup_zpet', stav: 'prijat', detail: {
  firma_nick: 'Vypral a Zašpinil s.r.o.', firma_id: 22,
  podil: 0.13, cena: 13000000, drzi_ted: 0.13, podil_po: 0 } };

(async () => {
  // Čísla se formátují s pevnými mezerami — pro porovnání je srovnáme na
  // obyčejné, jinak by test padal na mezeře, kterou nikdo nevidí.
  const zarovnej = (x) => String(x).replace(/\s+/g, ' ');
  const p = zarovnej(popis(ODKUP));
  ok('odkup se jmenuje odkupem, ne výplatou',
    p.indexOf('Vypral a Zašpinil s.r.o.') >= 0 && /zp[ěe]t/i.test(p), '— ' + p);
  ok('je v něm procento i cena', p.indexOf('13 %') >= 0 && p.indexOf('13 000 000') >= 0, '— ' + p);
  ok('nespadne na výplatu členům', p.indexOf('Vyplatit') < 0, '— ' + p);
  ok('a neukazuje nulu', !/\b0 L\$/.test(p), '— ' + p);

  // Po protinávrhu platí, na čem se strany dohodly, ne původní podmínky —
  // stejně jako u nabídky zvenčí.
  const sProti = JSON.parse(JSON.stringify(ODKUP));
  sProti.detail.protinavrh = { podil: 0.1, cena: 9000000 };
  const p2 = zarovnej(popis(sProti));
  ok('po protinávrhu platí dohodnutá cena',
    p2.indexOf('9 000 000') >= 0 && p2.indexOf('10 %') >= 0, '— ' + p2);

  // Tlačítko pod kartou. Bez vlastního popisku říkalo „Vyplatit členům".
  const mapa = hra.slice(hra.indexOf('var popisky = {'), hra.indexOf('var popisky = {') + 400);
  ok('tlačítko má vlastní popisek', /odkup_zpet:\s*'fond\.odkup_zpet_provest'/.test(mapa),
    '— ' + mapa.split('};')[0].replace(/\s+/g, ' ').slice(0, 150));
  ok('a ten popisek je v katalogu',
    !!KAT['fond.odkup_zpet_provest'] && KAT['fond.odkup_zpet_provest'].indexOf('Vyplatit') < 0,
    '— ' + KAT['fond.odkup_zpet_provest']);

  // Smlouvat jde u obou druhů, které přicházejí zvenčí. Server to uměl od
  // začátku; tlačítko viselo jen u nabídky, takže na odkup se dalo odpovědět
  // jen ano, nebo ne.
  ok('protinávrh jde dát i na zpětný odkup',
    /n\.druh === 'nabidka' \|\| n\.druh === 'odkup_zpet'\)\s*\n?\s*&& !\(n\.detail \|\| \{\}\)\.protinavrh/.test(hra));
  const rt0 = fs.readFileSync(path.join(KOREN, 'routes/game-trade.routes.js'), 'utf8');
  ok('a server ho u odkupu přijímá',
    /protinavrh[\s\S]{0,400}n\.druh !== 'nabidka' && n\.druh !== 'odkup_zpet'/.test(rt0));

  // Hláška o penězích. Když odkup provádí člen fondu, peníze chybí MAJITELI.
  // „Na tolik nemáš" ho posílalo shánět je u sebe — nebo v pokladně fondu,
  // kde jich byly stovky milionů.
  const cizi = TEXTY.t('server.na_odkup_nema_firma', { p1: 'Vypral a Zašpinil s.r.o.', p2: 5265362 }, 'cs');
  ok('hláška o penězích jmenuje firmu',
    cizi.indexOf('Vypral a Zašpinil s.r.o.') >= 0 && cizi.indexOf('nemáš') < 0, '— ' + cizi);
  const rt = fs.readFileSync(path.join(KOREN, 'routes/game-trade.routes.js'), 'utf8');
  ok('a server ji při provedení opravdu použije',
    /udaje\.kdo[\s\S]{0,120}server\.na_odkup_nema_firma/.test(rt)
      && /kdo: majitel\.company \|\| majitel\.nick/.test(rt));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
