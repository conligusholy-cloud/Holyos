// Laundry Unlimited — automatický překlad stránek (web: EN → DE/PT, administrace: CS → EN/DE/PT)
// Klíčem překladu je sama zdrojová věta. Stránka se vykreslí normálně (web anglicky, admin česky)
// a před odesláním se textové uzly, vybrané atributy a texty v JS přeloží podle slovníku.
// Chybějící překlad = zůstane původní text a věta se zařadí do fronty; HolyOS ji přeloží
// (Claude, /api/auth/lu/i18n) a uloží (AppSetting lu_i18n.<pár>). Další zobrazení už je přeložené.
// Překládají se JEN věty, které stojí ve zdrojovém kódu — data z databáze (jména, úkoly,
// komentáře) se nikdy nepřekládají ani neposílají do překladu.
'use strict';
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const PARY = ['en>de', 'en>pt', 'cs>en', 'cs>de', 'cs>pt'];
const ATTRS = ['title', 'alt', 'placeholder', 'aria-label'];
const META_RE = /<meta\s+[^>]*?(?:name|property)\s*=\s*"(description|og:title|og:description|twitter:title|twitter:description)"[^>]*>/gi;
const DIAKRITIKA = /[ěščřžýáíéúůóďťňĚŠČŘŽÝÁÍÉÚŮÓĎŤŇ]/;
const JS_LITERAL = /(['"`])((?:\\.|(?!\1)[^\\\r\n])*?)\1/g;

const key = (t) => String(t).replace(/\s+/g, ' ').trim();
const unesc = (s) => String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
function translatable(t) {
  const k = key(t);
  if (!k || k.length > 2000 || k.indexOf('${') > -1) return false;
  return /\p{L}{2,}/u.test(k.replace(/&[a-z]+;|&#\d+;/gi, ' '));
}

// ── Zdrojové věty (whitelist) ───────────────────────────────────────────────
let ZDROJ = '';
function nactiZdroj(soubory) {
  ZDROJ = soubory.map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return ''; } }).join('\n')
    .replace(/\\n/g, ' ').replace(/\\(['"`\\])/g, '$1').replace(/\s+/g, ' ');
}
// Doplnění zdroje za běhu (skripty kalkulačky stahované z laundromats.eu).
const norm = (t) => String(t).replace(/\\n/g, ' ').replace(/\\(['"`\\])/g, '$1').replace(/\s+/g, ' ');
function pridejZdroj(text) { ZDROJ += '\n' + norm(text); }
const veZdroji = (k) => ZDROJ.indexOf(k) > -1 || ZDROJ.indexOf(unesc(k)) > -1;

// ── Průchod HTML ────────────────────────────────────────────────────────────
function walk(html, onText, onTag, onScript) {
  const s = String(html); let out = '', i = 0, m;
  const re = /<!--[\s\S]*?-->|<(script)\b[^>]*>([\s\S]*?)<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<textarea\b[^>]*>[\s\S]*?<\/textarea\s*>|<![^>]*>|<\/?[a-zA-Z][^>]*>/g;
  while ((m = re.exec(s))) {
    if (m.index > i) out += onText(s.slice(i, m.index));
    if (m[1]) { const telo = m[2] || '', konec = '</script>'.length; out += m[0].slice(0, m[0].length - telo.length - konec) + (onScript ? onScript(telo) : telo) + m[0].slice(m[0].length - konec); }
    else if (/^<textarea/i.test(m[0])) out += onTag(m[0].slice(0, m[0].indexOf('>') + 1)) + m[0].slice(m[0].indexOf('>') + 1);
    else out += (m[0][0] === '<' && m[0][1] !== '!') ? onTag(m[0]) : m[0];
    i = m.index + m[0].length;
  }
  if (i < s.length) out += onText(s.slice(i));
  return out;
}
function mapText(raw, fn) {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
  if (!translatable(m[2])) return raw;
  const p = fn(key(m[2]));
  return m[1] + (p == null ? m[2] : p) + m[3];
}
function mapTag(tag, fn) {
  return tag.replace(/([a-zA-Z-]+)\s*=\s*"([^"]*)"/g, (cela, jm, h) => {
    if (ATTRS.indexOf(jm.toLowerCase()) === -1 || !translatable(h)) return cela;
    const p = fn(key(h)); return p == null ? cela : jm + '="' + String(p).replace(/"/g, '&quot;') + '"';
  });
}
function mapMeta(html, fn) {
  return String(html).replace(META_RE, (tag) => tag.replace(/content\s*=\s*"([^"]*)"/i, (cela, h) => {
    if (!translatable(h)) return cela; const p = fn(key(h)); return p == null ? cela : 'content="' + String(p).replace(/"/g, '&quot;') + '"';
  }));
}
// Texty v JS: jen řetězce s českou diakritikou (nemůžou to být selektory ani klíče).
function mapJs(js, fn) {
  return String(js).replace(JS_LITERAL, (cely, q, obsah) => {
    if (!DIAKRITIKA.test(obsah)) return cely;
    // Přeložený kus vložíme do literálu bezpečně (zpětná lomítka, uvozovky, ${ u šablon).
    const bezp = (t) => { let v = String(t).replace(/\\/g, '\\\\').replace(new RegExp(q, 'g'), '\\' + q).replace(/\r?\n/g, ' '); if (q === '`') v = v.replace(/\$\{/g, '\\${'); return v; };
    const f2 = (k) => { const p = fn(k); return p == null ? null : bezp(p); };
    let novy;
    if (/<[a-zA-Z/!]/.test(obsah) && />/.test(obsah)) novy = walk(obsah, (t) => mapText(t, f2), (tag) => mapTag(tag, f2));
    else { if (!translatable(obsah)) return cely; novy = f2(key(obsah)); if (novy == null) return cely; }
    return novy === obsah ? cely : q + novy + q;
  });
}

// ── Slovníky + fronta ───────────────────────────────────────────────────────
const SLOVNIK = {}; PARY.forEach((p) => { SLOVNIK[p] = Object.create(null); });
const fronta = {}, prednost = {}; PARY.forEach((p) => { fronta[p] = new Set(); prednost[p] = new Set(); });
const neuspech = new Map();
let HOLYOS_URL = '', SECRET = '', timer = null, bezi = false;

function preloz(html, par, js) {
  const d = SLOVNIK[par]; if (!d) return String(html);
  const chybi = [];
  const fn = (k) => { const v = d[k] || d[unesc(k)]; if (v) return v; if (veZdroji(k)) chybi.push(k); return null; };
  let out;
  if (js) out = mapJs(html, fn);
  else { out = walk(html, (t) => mapText(t, fn), (tag) => mapTag(tag, fn), (s) => mapJs(s, fn)); out = mapMeta(out, fn); }
  if (chybi.length) zarad(par, chybi, true); // co někdo právě vidí, jde do překladu přednostně
  return out;
}
const preskoc = (k) => /@|https?:\/\/|\+?\d[\d ]{7,}\d/.test(k) || k.length < 2;
function zarad(par, klice, hned) {
  if (!SECRET || !fronta[par]) return;
  for (const k of klice) {
    if (preskoc(k) || SLOVNIK[par][k]) continue;
    const f = neuspech.get(par + k); if (f && Date.now() - f < 5 * 60e3) continue;
    if (hned) { prednost[par].add(k); fronta[par].delete(k); } else if (!prednost[par].has(k)) fronta[par].add(k);
  }
  naplanuj(3000);
}
const zbyva = () => PARY.some((p) => fronta[p].size || prednost[p].size);
function naplanuj(ms) { if (!timer && zbyva()) timer = setTimeout(odesli, ms); }
const tok = () => jwt.sign({ aud: 'holyos-api', iss: 'laundry-unlimited' }, SECRET, { expiresIn: '2m' });
async function volej(method, p, body) {
  const r = await fetch(HOLYOS_URL + '/api/auth/lu/i18n' + p, { method, headers: Object.assign({ Authorization: 'Bearer ' + tok() }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}
function pridej(par, mapa) { let n = 0; for (const [k, v] of Object.entries(mapa || {})) if (v && !SLOVNIK[par][k]) { SLOVNIK[par][k] = String(v); n++; } return n; }
// Jazykové páry běží souběžně; v každém nejdřív texty, které někdo právě zobrazil.
async function jedenPar(par) {
  while (prednost[par].size || fronta[par].size) {
    const zdroj = prednost[par].size ? prednost[par] : fronta[par];
    const davka = [...zdroj].slice(0, 30); davka.forEach((k) => zdroj.delete(k));
    try {
      const j = await volej('POST', '/translate', { pair: par, keys: davka });
      const n = pridej(par, j.translations); if (n) console.log('[lu-i18n] ' + par + ': +' + n);
      davka.forEach((k) => { if (!(j.translations || {})[k]) neuspech.set(par + k, Date.now()); });
    } catch (e) { console.warn('[lu-i18n] ' + par + ':', e.message); davka.forEach((k) => neuspech.set(par + k, Date.now())); return; }
  }
}
async function odesli() {
  timer = null; if (bezi) { naplanuj(3000); return; }
  bezi = true;
  try { await Promise.all(PARY.map(jedenPar)); }
  finally { bezi = false; naplanuj(60000); }
}
async function synchronizuj() {
  if (!SECRET) return;
  for (const par of PARY) {
    try { const j = await volej('GET', '/overlay?pair=' + encodeURIComponent(par)); const n = pridej(par, j.dict); if (n) console.log('[lu-i18n] ' + par + ': načteno ' + n); }
    catch (e) { console.warn('[lu-i18n] načtení ' + par + ':', e.message); }
  }
}
// Předehřátí: věty, které známe předem (texty webu, české texty administrace), se přeloží hned po startu.
function predehrej(par, klice) { setTimeout(() => zarad(par, [...new Set(klice.map(key).filter(translatable))].filter((k) => !SLOVNIK[par][k])), 20000).unref(); }
function extrahujJs(js) { const s = new Set(); mapJs(js, (k) => { s.add(k); return null; }); return [...s]; }

function start(o) {
  HOLYOS_URL = o.HOLYOS_URL; SECRET = o.SECRET || '';
  nactiZdroj(o.zdroje || []);
  if (!SECRET) return;
  setTimeout(synchronizuj, 3000); setInterval(synchronizuj, 10 * 60e3).unref();
}

module.exports = { start, preloz, predehrej, extrahujJs, pridejZdroj, PARY, SLOVNIK, _test: { walk, mapJs, veZdroji, nactiZdroj } };
