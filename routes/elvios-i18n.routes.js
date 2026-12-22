// HolyOS — automatický překlad webu Elvios Corp (elvios-corp.com) CS → EN.
// Volá jen server Elvios (servisní JWT ELVIOS_SSO_SECRET). Posílá věty bez překladu,
// Claude je přeloží a uloží do AppSetting elvios_i18n.cs_en.
const express = require('express');
const jwt = require('jsonwebtoken');
const settings = require('../services/settings');

const router = express.Router();
router.use(express.json({ limit: '300kb' }));
router.use((req, res, next) => {
  const secret = process.env.ELVIOS_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'holyos-api', issuer: 'elvios' }); return next(); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
});
const PARY = ['cs>en'];
const NAZEV = { cs: 'češtiny', en: 'angličtiny', de: 'němčiny', pt: 'portugalštiny (evropské)' };
const KEY = (p) => 'elvios_i18n.' + p.replace('>', '_');
const load = async (p) => { const v = await settings.getSetting(KEY(p), { type: 'json', defaultValue: {} }).catch(() => ({})); return v && typeof v === 'object' ? v : {}; };
const POKYN = (par) => { const [z, c] = par.split('>'); return [
  'Překládáš veřejný web ELVIOS CORP a.s. — české akciové společnosti, která investuje do prádelenských aktiv, vlastní je, rozvíjí a provozuje.',
  'Čtenáři jsou potenciální akcionáři a média. Tón: profesionální, důvěryhodný, střídmý (investor relations), žádné marketingové přehánění.',
  'Přelož z ' + NAZEV[z] + ' do ' + NAZEV[c] + ' (britská angličtina).',
  '',
  'PRAVIDLA:',
  '1. Zachovej tón a délku originálu; u tlačítek a menu stručně.',
  '2. „ELVIOS CORP", „Elvios Corp a.s.", „ELVIOS Indoor", „ELVIOS Outdoor" a slogany v angličtině nepřekládej. „a.s." nech, případně „a.s. (joint-stock company)" jen tam, kde je to vysvětlující text.',
  '3. Právní upozornění překládej přesně a věrně (žádné zjemnění ani zesílení): nabídka cenných papírů = offer of securities, úpis = subscription, valná hromada = general meeting, obchodní rejstřík = Commercial Register, zájemce = registered prospect, akcionář = shareholder.',
  '4. Adresy, IČO, spisové značky, názvy soudů ponech česky (např. „Městský soud v Praze").',
  '5. HTML značky, entity (&nbsp;, &amp;), zástupné znaky a emoji nech PŘESNĚ tak, jak jsou. Čísla, jednotky a měny neměň; desetinnou čárku převeď na tečku jen v čistých číslech.',
  '6. Nic nepřidávej a nic nevynechávej.',
  '',
  'Vrátíš POUZE JSON pole překladů ve stejném pořadí a stejné délce jako vstup. Nic dalšího.',
].join('\n'); };

// GET /overlay?pair=cs>en → { pair, dict }
router.get('/overlay', async (req, res) => {
  const l = String(req.query.pair || ''); if (!PARY.includes(l)) return res.status(400).json({ error: 'Neznámý jazykový pár' });
  res.set('Cache-Control', 'no-store').json({ pair: l, dict: await load(l) });
});

// POST /translate { pair, keys: [...] } → { translations: { key: překlad } }
const busy = {};
router.post('/translate', async (req, res) => {
  try {
    const l = String((req.body || {}).pair || ''); if (!PARY.includes(l)) return res.status(400).json({ error: 'Neznámý jazykový pár' });
    if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'Chybí ANTHROPIC_API_KEY' });
    const keys = [...new Set((Array.isArray(req.body.keys) ? req.body.keys : []).map((k) => String(k)).filter((k) => k.trim() && k.length <= 2000))].slice(0, 40);
    while (busy[l]) await busy[l].catch(() => {}); // jeden překlad na jazyk najednou (ať se nepřepisují)
    let done; busy[l] = new Promise((ok) => { done = ok; });
    try {
      const d = await load(l);
      const todo = keys.filter((k) => !d[k]);
      if (todo.length) {
        const Anthropic = require('@anthropic-ai/sdk');
        const { messagesCreate } = require('../services/anthropic-retry');
        const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
        const r = await messagesCreate(client, { model: process.env.ELVIOS_I18N_MODEL || 'claude-sonnet-4-6', max_tokens: 8000, system: POKYN(l), messages: [{ role: 'user', content: JSON.stringify(todo, null, 1) }] });
        const text = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
        const a = text.indexOf('['), b = text.lastIndexOf(']');
        const out = a >= 0 && b > a ? JSON.parse(text.slice(a, b + 1)) : null;
        if (!Array.isArray(out) || out.length !== todo.length) throw new Error('Překlad vrátil neplatnou odpověď');
        todo.forEach((k, i) => { if (out[i] && String(out[i]).trim()) d[k] = String(out[i]); });
        await settings.setSetting(KEY(l), d, { type: 'json', description: 'Elvios Corp – automatické překlady webu (' + l + ')', scope: 'elvios' });
        console.log('[elvios-i18n] ' + l + ': přeloženo ' + todo.length + ' textů (celkem ' + Object.keys(d).length + ')');
      }
      const t = {}; keys.forEach((k) => { if (d[k]) t[k] = d[k]; });
      res.json({ translations: t });
    } finally { busy[l] = null; done(); }
  } catch (e) { console.warn('[elvios-i18n]', e.message); res.status(502).json({ error: e.message }); }
});

module.exports = router;
