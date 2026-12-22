// Spojení s HolyOS (servisní JWT). Veřejný obsah se drží v paměti a na disku,
// aby web nespadl, když HolyOS zrovna nasazuje.
'use strict';
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const HOLYOS_URL = String(process.env.HOLYOS_URL || 'https://holyos.cz').replace(/\/$/, '');
const SECRET = process.env.ELVIOS_SSO_SECRET || '';
const CACHE_MS = Math.max(10, parseInt(process.env.ELVIOS_CACHE_S || '60', 10)) * 1000;
const SNAPSHOT = path.join(process.env.ELVIOS_DATA_DIR || '/tmp', 'elvios-obsah.json');

const NOUZOVY = {
  spolecnost: { nazev: 'Elvios Corp a.s.', ico: '29791391', sidlo: '', email: 'info@elvios-corp.com', telefon: '', facebook: 'https://www.facebook.com/share/1CVLG2Ps4f/', instagram: 'https://www.instagram.com/elvioscorp', linkedin: 'https://www.linkedin.com/company/elvios-corp/' },
  texty: { hero_nadpis: 'Elvios Corp a.s.', hero_podnadpis: 'Akciová společnost budující síť samoobslužných prádelen Prádlomat.', o_nas: '', pro_akcionare: '' },
  organy: [], oznameni: [], dokumenty: [],
};

async function api(method, p, body) {
  if (!SECRET) throw new Error('ELVIOS_SSO_SECRET není nastaven');
  const token = jwt.sign({ aud: 'holyos-api', iss: 'elvios' }, SECRET, { expiresIn: '1m' });
  const telo = body ? JSON.stringify(body) : undefined;
  const r = await fetch(HOLYOS_URL + '/api/auth/elvios' + p, {
    method, headers: Object.assign({ Authorization: 'Bearer ' + token, Accept: 'application/json' }, body ? { 'Content-Type': 'application/json' } : {}),
    body: telo, signal: AbortSignal.timeout(telo && telo.length > 1e6 ? 90000 : 15000),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) { const e = new Error((j && j.error) || ('HolyOS vrátil ' + r.status)); e.status = r.status; throw e; }
  return j;
}

let cache = { at: 0, data: null }, chyba = null;
async function obsah() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  try {
    const j = await api('GET', '/obsah');
    cache = { at: Date.now(), data: j.obsah }; chyba = null;
    try { fs.writeFileSync(SNAPSHOT, JSON.stringify(j.obsah)); } catch (e) { /* jen pojistka */ }
    return j.obsah;
  } catch (e) {
    chyba = e.message;
    if (cache.data) return cache.data;
    try { const snap = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8')); cache = { at: Date.now() - CACHE_MS / 2, data: snap }; return snap; } catch (e2) { /* nic */ }
    return NOUZOVY;
  }
}
const stav = () => ({ maData: !!cache.data, chyba });

module.exports = { api, obsah, stav, SECRET };
