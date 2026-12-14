// Souřadnice provozoven pro „3 nejbližší prádelny". Když je provozovna v HolyOS nemá,
// dohledá je web sám přes OpenStreetMap (Nominatim, max. 1 dotaz za sekundu) na pozadí
// a uloží na disk — po restartu se nehledají znovu.
'use strict';
const fs = require('fs');
const path = require('path');

const SOUBOR = path.join(process.env.KP_DATA_DIR || '/tmp', 'kdepereme-geo.json');
let mapa = {};
try { mapa = JSON.parse(fs.readFileSync(SOUBOR, 'utf8')) || {}; } catch (e) { mapa = {}; }
const ulozit = () => { try { fs.writeFileSync(SOUBOR, JSON.stringify(mapa)); } catch (e) { /* jen cache */ } };

const klic = (p) => [p.adresa, p.mesto].map((x) => String(x || '').trim().toLowerCase()).join('|');
const ZEME = { PL: 'pl', SK: 'sk', IE: 'ie' };
let fronta = [], bezi = false, posledni = 0;

async function dotaz(q, zeme) {
  const cekej = Math.max(0, posledni + 1100 - Date.now());
  if (cekej) await new Promise((r) => setTimeout(r, cekej));
  posledni = Date.now();
  const u = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=cs&countrycodes=' + zeme + '&q=' + encodeURIComponent(q);
  const r = await fetch(u, { headers: { 'User-Agent': 'kdepereme.cz (souradnice provozoven)' }, signal: AbortSignal.timeout(10000) });
  const j = await r.json();
  return Array.isArray(j) && j[0] ? { lat: Number(j[0].lat), lng: Number(j[0].lon) } : null;
}

async function zpracuj() {
  if (bezi) return; bezi = true;
  try {
    while (fronta.length) {
      const p = fronta.shift(); const k = klic(p);
      if (mapa[k]) continue;
      const zeme = ZEME[String(p.poznamka || '').trim()] || 'cz,sk,pl,ie';
      const ulice = String(p.adresa || '').replace(/\./g, ',');
      // celá adresa s městem, pak jen město — samotnou ulici ne (OSM by ji našel kdekoli)
      const pokusy = [[ulice, p.mesto].filter(Boolean).join(', '), p.mesto].filter((x, i, a) => x && a.indexOf(x) === i);
      let g = null;
      for (const q of pokusy) { g = await dotaz(q, zeme).catch(() => null); if (g) break; }
      mapa[k] = g || { nenalezeno: true, at: Date.now() };
      ulozit();
    }
  } finally { bezi = false; }
}

// Doplní lat/lng z cache; chybějící zařadí k dohledání na pozadí.
function doplnit(provozovny) {
  const tyden = 7 * 864e5;
  return (provozovny || []).map((p) => {
    if (p.lat != null && p.lng != null) return p;
    if (!p.mesto) return p; // stroj bez adresy (jen kód) — nehledat, na mapě by skončil kdekoli
    const g = mapa[klic(p)];
    if (g && g.lat != null) return Object.assign({}, p, { lat: g.lat, lng: g.lng });
    if (!g || (g.nenalezeno && Date.now() - g.at > tyden)) { if (g) delete mapa[klic(p)]; if (!fronta.some((x) => klic(x) === klic(p))) fronta.push(p); }
    return p;
  });
}
function spust() { if (fronta.length) zpracuj().catch(() => {}); }

function pocty(provozovny) {
  const s = (provozovny || []).filter((p) => p.mesto);
  return { celkem: s.length, hotovo: s.filter((p) => (p.lat != null && p.lng != null) || (mapa[klic(p)] && mapa[klic(p)].lat != null)).length };
}

module.exports = { pocty, doplnit, spust, stav: () => ({ vCache: Object.keys(mapa).length, fronta: fronta.length, bezi }) };
