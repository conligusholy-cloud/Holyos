// Zámek: hra otevřená na dvou místech.
//
// Simulace běží v prohlížeči, takže dvě otevřené hry téhož účtu si počítají
// každá svoje a při ukládání se perou o verzi. Jedna vyhraje, druhá si stáhne
// cizí stav a o svoji práci přijde — slít se nedají, jsou to dva různé běhy
// téhož světa. Hráč ConteDeJure tak přišel o koupené pračky a pět a půl
// hodiny hraní: server mu uložení odmítl 51× za sebou.
//
// Jediný způsob, jak tomu zabránit, je nenechat běžet obě. Server drží, která
// z otevřených her se počítá; nováček držení vždycky přebere (hráč otevírá hru
// tam, kde chce hrát), a ta druhá se zmrazí.
//
// Čemu se tu brání:
//   • držení musí mít právě jedna hra, ne obě a ne žádná,
//   • zmrazená hra nesmí počítat, ukládat ani posílat — jinak je zámek k ničemu,
//   • rozmrazit se nesmí na místě, protože její stav je mezitím starý,
//   • a mlčení starého serveru se nesmí brát jako „nehraješ".
const fs = require('fs');
const path = require('path');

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
const Z = require(path.join(KOREN, 'services/game/zamek'));
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const ucet = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));

// ── 1. Drží právě jedna hra ─────────────────────────────────────────────────
{
  Z.zapomen(7);
  ok('první otevřená hra drží', Z.tep(7, 'A', true).drzis === true);
  ok('a drží i při dalších tepech', Z.tep(7, 'A').drzis === true);
  ok('druhá otevřená hra nedrží', Z.tep(7, 'B').drzis === false);
  ok('a ta první tím o držení nepřišla', Z.tep(7, 'A').drzis === true);
  ok('nováček si držení vezme', Z.tep(7, 'B', true).drzis === true);
  ok('a teď nedrží ta první', Z.tep(7, 'A').drzis === false);
  ok('server řekne, jak dlouho drží ten druhý', Z.tep(7, 'A').od >= 0);
}

// ── 2. Hráči se nepletou ────────────────────────────────────────────────────
{
  Z.zapomen(1); Z.zapomen(2);
  Z.tep(1, 'A', true);
  Z.tep(2, 'B', true);
  ok('každý hráč má svoje držení', Z.tep(1, 'A').drzis === true && Z.tep(2, 'B').drzis === true);
  ok('a cizí relace jednoho nesebere držení druhému', Z.tep(1, 'B').drzis === false);
}

// ── 3. Zavřená hra držení pustí ─────────────────────────────────────────────
// Jinak by se hráč po zavření prohlížeče nemohl vrátit jinde, dokud by
// nevypršelo ticho — a to je přesně ta buzerace, kterou tu nechceme.
{
  Z.zapomen(9);
  const t0 = Date.now();
  Z.tep(9, 'A', true, t0);
  ok('dokud se ozývá, držení si nikdo nevezme',
    Z.tep(9, 'B', false, t0 + 1000).drzis === false);
  ok('po tichu si držení vezme ten, kdo hraje',
    Z.tep(9, 'B', false, t0 + Z.TICHO_MS + 1000).drzis === true);
  ok('ticho je rozumně dlouhé (aspoň tři zmeškané tepy)', Z.TICHO_MS >= 90000,
    String(Z.TICHO_MS));
}

// ── 4. Nesmysly nic neshodí ─────────────────────────────────────────────────
{
  ok('bez relace se nikdo nezmrazí', Z.tep(5, '').drzis === true);
  ok('bez hráče taky ne', Z.tep(0, 'A').drzis === true);
  ok('neznámý hráč držitele nemá', Z.drzitel(123456) === null);
}

// ── 5. Zmrazená hra nic nedělá ──────────────────────────────────────────────
// Tohle je jádro věci: kdyby zmrazená hra dál počítala nebo ukládala, zámek
// by byl jen okno, přes které se dá přejít.
{
  const t = telo(hra, 'tick');
  ok('zmrazená hra nepočítá', /^function tick\(\) \{[\s\S]{0,400}?if \(ZMRAZENO\) return;/.test(t));
  ok('a nejde to až za posunem lastTick',
    t.indexOf('if (ZMRAZENO) return;') < t.indexOf('var now = Date.now();'),
    '— jinak by si posunula čas a po rozmrazení nedopočítala nepřítomnost');
  const sv = telo(hra, 'save');
  ok('zmrazená hra se nezapíše ani do prohlížeče', /if \(ZMRAZENO\) return;/.test(sv));
  ok('a jde to před zápisem', sv.indexOf('if (ZMRAZENO) return;') < sv.indexOf('localStorage.setItem'));
  const sy = telo(hra, 'syncState');
  ok('zmrazená hra neukládá na server', /if \(ZMRAZENO\) return Promise\.resolve\(\);/.test(sy));
  ok('a jde to před odesláním', sy.indexOf('if (ZMRAZENO)') < sy.indexOf("apiJson('/account/state'"));
}

// ── 6. Rozmrazení se nedělá na místě ────────────────────────────────────────
{
  const r = telo(hra, 'rozmrazHru');
  ok('rozmrazení načte hru znovu', /location\.reload\(\)/.test(r),
    '— stav zmrazené hry je starý, pokračovat odsud by přepsalo cizí práci');
  const p = telo(hra, 'prevezmiHru');
  ok('„Hrát tady" si vezme držení', /TEP_PRVNI = true;/.test(p));
  ok('a taky načte hru znovu', /location\.reload\(\)/.test(p));
  ok('když server neodpoví, zůstane zmrazená', /ZMRAZENO = true;/.test(p));
}

// ── 7. Mlčení starého serveru se nesmí brát jako „nehraješ" ─────────────────
// Při nasazení chvíli běží starý server, který o zámku neví. Kdyby se to
// bralo jako odepření, zmrazila by se všem hráčům hra naráz.
{
  const t = telo(hra, 'tep');
  ok('bez odpovědi o držení se nic nezmrazí',
    /typeof r\.j\.drzis !== 'boolean'\) return;/.test(t));
  ok('relace se posílá', /relace: RELACE/.test(t));
  ok('první tep po načtení si držení bere', /prvni: prvni/.test(t) && /var prvni = TEP_PRVNI;/.test(t));
  ok('a druhý už ne', /TEP_PRVNI = false;/.test(t));
  ok('výpadek sítě zámek neřeší', /\.catch\(function \(\) \{ \/\* výpadek sítě/.test(t));
}

// ── 8. Server to posílá ─────────────────────────────────────────────────────
{
  ok('tep volá zámek', /require\('\.\.\/services\/game\/zamek'\)\.tep\(req\.player\.id, b\.relace, !!b\.prvni\)/.test(ucet));
  ok('a odpověď nese drzis', /res\.json\(\{ ok: true, drzis: z\.drzis, od: z\.od \}\)/.test(ucet));
  ok('přítomnost se tím nerozbila', /presence'\)\.ping\(req\.player\.id, b\.vidim !== false\)/.test(ucet));
}

// ── 9. Hráč musí vědět, co se děje ──────────────────────────────────────────
{
  ['zamek.nadpis', 'zamek.popis', 'zamek.zmrazeno', 'zamek.hrat_tady',
    'zamek.hrat_tady_fine', 'zamek.zavrit', 'zamek.prevzato']
    .forEach((k) => ok('text ' + k + ' je v katalogu', !!cs[k]));
  ok('popis řekne, že se dvě hry slít nedají', /sl[ií]t/.test(String(cs['zamek.popis'] || '')));
  ok('a zmrazená hra slíbí, že se o nic nepřijde',
    /nep[řr]ijde[šs]/.test(String(cs['zamek.zmrazeno'] || '')));
  const b = telo(hra, 'zamekBox');
  ok('okno nejde zavřít křížkem', b.indexOf('closeSheet') < 0);
  ok('a nabízí obě možnosti', /zamek-tady/.test(b) && /zamek-nech/.test(b));
}

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
