// Obsah webu si bereme z HolyOS (modul „Kde pereme"). Vlastní databázi nemáme.
//
// Tři vrstvy, aby web nikdy nespadl na tom, že HolyOS zrovna nasazuje:
//   1) paměťová cache (CACHE_MS)
//   2) poslední úspěšná odpověď uložená na disk — přežije restart kontejneru
//   3) zabudovaný nouzový obsah — web se vykreslí i úplně bez HolyOS
'use strict';
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const HOLYOS_URL = String(process.env.HOLYOS_URL || 'https://app.holyos.cz').replace(/\/$/, '');
const SECRET = process.env.KP_SSO_SECRET || '';
const CACHE_MS = Math.max(10, parseInt(process.env.KP_CACHE_S || '60', 10)) * 1000;
const SNAPSHOT = path.join(process.env.KP_DATA_DIR || '/tmp', 'kdepereme-obsah.json');

const NOUZOVY = {
  texty: { hero_nadpis: 'Čistota na dosah', hero_podnadpis: 'V našich prádlomatech je praní hračka. Čisté a voňavé prádlo už za 30 minut.', hero_poznamka: '' },
  prednosti: [], kroky: [], cisla: [], cenik: [], faq: [], recenze: [], provozovny: [],
  kontakt: { linka: '+420 792 319 961', provozovatel: 'Best Series s.r.o.', adresa: 'Zámostní 1155/27, Slezská Ostrava, 710 00 Ostrava', ico: '05643724', email: '', facebook: '', linkedin: '', youtube: '', spoluprace_url: '' },
};

let cache = { at: 0, data: null };
let posledniChyba = null;

function zeSnapshotu() {
  try { return JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8')); } catch (e) { return null; }
}
function doSnapshotu(o) {
  try { fs.writeFileSync(SNAPSHOT, JSON.stringify(o)); } catch (e) { /* jen pojistka, chyba nevadí */ }
}

async function zHolyos() {
  if (!SECRET) throw new Error('KP_SSO_SECRET není nastaven');
  const token = jwt.sign({ aud: 'holyos-api', iss: 'kdepereme' }, SECRET, { expiresIn: '1m' });
  const r = await fetch(HOLYOS_URL + '/api/auth/kp/obsah', {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error('HolyOS vrátil ' + r.status);
  const j = await r.json();
  if (!j || !j.obsah) throw new Error('HolyOS vrátil prázdnou odpověď');
  return j.obsah;
}

// Vrací vždy nějaký obsah. Čerstvý, když to jde; jinak poslední známý.
async function obsah() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  try {
    const o = await zHolyos();
    cache = { at: Date.now(), data: o };
    posledniChyba = null;
    doSnapshotu(o);
    return o;
  } catch (e) {
    posledniChyba = String(e && e.message || e);
    if (cache.data) { cache.at = Date.now() - Math.floor(CACHE_MS / 2); return cache.data; } // zkusíme to zas za chvíli
    const snap = zeSnapshotu();
    if (snap) { cache = { at: Date.now() - Math.floor(CACHE_MS / 2), data: snap }; return snap; }
    return NOUZOVY;
  }
}

const stav = () => ({ cachedAt: cache.at || null, maData: !!cache.data, chyba: posledniChyba });
const zahodCache = () => { cache = { at: 0, data: null }; };

module.exports = { obsah, stav, zahodCache, NOUZOVY, HOLYOS_URL };
