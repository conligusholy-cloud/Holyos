// HolyOS — automatický překlad Laundry Unlimited (web EN → DE/PT, administrace CS → EN/DE/PT).
// Volá jen server Laundry Unlimited (servisní JWT LU_SSO_SECRET). Posílá věty bez překladu,
// Claude je přeloží a uloží do AppSetting lu_i18n.<pár> (např. lu_i18n.cs>en).
const express = require('express');
const jwt = require('jsonwebtoken');
const settings = require('../services/settings');

const router = express.Router();
router.use(express.json({ limit: '300kb' }));
router.use((req, res, next) => {
  const secret = process.env.LU_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'holyos-api', issuer: 'laundry-unlimited' }); return next(); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
});
const PARY = ['en>de', 'en>pt', 'cs>en', 'cs>de', 'cs>pt'];
const NAZEV = { cs: 'češtiny', en: 'angličtiny', de: 'němčiny', pt: 'portugalštiny (evropské)' };
const KEY = (p) => 'lu_i18n.' + p.replace('>', '_');
const load = async (p) => { const v = await settings.getSetting(KEY(p), { type: 'json', defaultValue: {} }).catch(() => ({})); return v && typeof v === 'object' ? v : {}; };
const POKYN = (par) => { const [z, c] = par.split('>'); return [
  'Překládáš texty Laundry Unlimited — firmy, která hledá franšízové a master franšízové partnery',
  'pro prodej, instalaci a provoz samoobslužných prádelen („laundromat", česky „prádlomat").',
  z === 'cs' ? 'Texty jsou z interní administrace (úkoly, leady, finance, business model, audit).' : 'Texty jsou z veřejného prodejního webu a partnerského portálu.',
  'Přelož z ' + NAZEV[z] + ' do ' + NAZEV[c] + '.',
  '',
  'PRAVIDLA:',
  '1. Zachovej tón a délku originálu; u tlačítek a popisků stručně. Oslovení: ' + (c === 'de' ? 'Sie.' : c === 'pt' ? 'formální (você/o senhor), evropská portugalština.' : 'neutrální.'),
  '2. „Laundry Unlimited", „Marketplace", názvy strojů (MINI, FLEX, MAX) a zkratky nepřekládej. Prádlomat = laundromat (DE „Waschsalon-Automat"/„Laundromat", PT „lavandaria self-service").',
  '3. HTML značky, entity (&nbsp;, &amp;), zástupné znaky ({x}, %s) a emoji nech PŘESNĚ tak, jak jsou.',
  '4. Čísla, jednotky a měny neměň.',
  '5. Když je text už v cílovém jazyce nebo jde o vlastní jméno, vrať ho beze změny.',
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
        const r = await messagesCreate(client, { model: process.env.LU_I18N_MODEL || process.env.LM_I18N_MODEL || 'claude-sonnet-4-6', max_tokens: 8000, system: POKYN(l), messages: [{ role: 'user', content: JSON.stringify(todo, null, 1) }] });
        const text = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
        const a = text.indexOf('['), b = text.lastIndexOf(']');
        const out = a >= 0 && b > a ? JSON.parse(text.slice(a, b + 1)) : null;
        if (!Array.isArray(out) || out.length !== todo.length) throw new Error('Překlad vrátil neplatnou odpověď');
        todo.forEach((k, i) => { if (out[i] && String(out[i]).trim()) d[k] = String(out[i]); });
        await settings.setSetting(KEY(l), d, { type: 'json', description: 'Laundry Unlimited – automatické překlady (' + l + ')', scope: 'laundry-unlimited' });
        console.log('[lu-i18n] ' + l + ': přeloženo ' + todo.length + ' textů (celkem ' + Object.keys(d).length + ')');
      }
      const t = {}; keys.forEach((k) => { if (d[k]) t[k] = d[k]; });
      res.json({ translations: t });
    } finally { busy[l] = null; done(); }
  } catch (e) { console.warn('[lu-i18n]', e.message); res.status(502).json({ error: e.message }); }
});

module.exports = router;
