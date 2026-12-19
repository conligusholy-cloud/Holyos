// Laundromat Tycoon — kdo z otevřených her právě hraje.
//
// Simulace běží v prohlížeči. Dvě otevřené hry téhož účtu si proto počítají
// každá svoje a při ukládání se perou o verzi: jedna vyhraje, druhá si stáhne
// cizí stav a o svoji práci přijde. Slít se nedají — jsou to dva různé běhy
// téhož světa, ne dvě poloviny jednoho.
//
// Hráč ConteDeJure takhle přišel o koupené pračky a pět a půl hodiny hraní:
// server mu uložení odmítl 51× za sebou a hra pokaždé převzala stav z toho
// druhého místa. Jediný způsob, jak tomu zabránit, je nenechat běžet obě.
//
// Drží se tu jen to, kdo je držitel. Nováček ho vždycky přebere — hráč
// otevírá hru tam, kde chce hrát, ne tam, kde ji zapomněl otevřenou. Ten,
// komu se držení sebere, se na svém dalším tepu dozví, že nehraje, zmrazí
// se a nabídne hráči, ať si vybere.
//
// Jen v paměti. Po restartu serveru se držení do půl minuty ustaví znovu;
// horší je o jedno zbytečné okno než migrace kvůli údaji, který má smysl
// jen po dobu, co je hra otevřená.
'use strict';

// Po jak dlouhém tichu se držení uvolní samo. Tep chodí po třiceti vteřinách,
// takže tři zmeškané znamenají zavřenou hru nebo uspaný telefon.
const TICHO_MS = 100000;

const drzitele = new Map();   // playerId -> { relace, t }

function uklid(ted) {
  if (drzitele.size < 500) return;
  for (const [k, x] of drzitele) if (ted - x.t > 3600e3) drzitele.delete(k);
}

// Vrací { drzis, od } — od je, jak dlouho (ms) drží hru ten druhý.
// `prvni` je první tep po načtení stránky: ten držení vždycky přebere.
// `kdy` je čas tepu; vynechaný znamená teď. Je tu kvůli zkouškám — uvolnění
// po tichu se jinak nedá ověřit jinak než stominutovým čekáním.
function tep(playerId, relace, prvni, kdy) {
  const id = Number(playerId);
  const r = String(relace || '').slice(0, 40);
  const ted = Number(kdy) || Date.now();
  if (!id || !r) return { drzis: true, od: 0 };
  uklid(ted);
  const d = drzitele.get(id);
  const cizi = d && d.relace !== r;
  const stary = d && (ted - d.t) > TICHO_MS;
  if (!d || !cizi || stary || prvni) {
    drzitele.set(id, { relace: r, t: ted });
    return { drzis: true, od: 0 };
  }
  // Držení má někdo jiný a pořád se ozývá. Jeho čas se tím neprodlužuje —
  // tenhle tep není jeho.
  return { drzis: false, od: ted - d.t };
}

// Komu se hra právě počítá. Jen pro administraci a testy.
function drzitel(playerId) {
  const d = drzitele.get(Number(playerId));
  return d ? { relace: d.relace, t: d.t } : null;
}
function zapomen(playerId) { drzitele.delete(Number(playerId)); }

module.exports = { tep, drzitel, zapomen, TICHO_MS };
