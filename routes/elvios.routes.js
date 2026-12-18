// HolyOS — Elvios Corp a.s. (elvios-corp.com): obsah webu, prostředí pro akcionáře a jejich evidence.
//
// Web běží jako samostatná aplikace (apps/elvios, vlastní Railway služba a doména) bez vlastní
// databáze. Dva routery:
//   adminRouter   /api/elvios        — modul v HolyOS → Soukromé (jen Tomáš a Jan Holý)
//   serviceRouter /api/auth/elvios   — server webu, servisní JWT podepsaný ELVIOS_SSO_SECRET
//
// Data v AppSetting (bez migrace): elvios_obsah (texty, orgány, oznámení, dokumenty),
// elvios_akcionari (evidence akcionářů pro přihlášení), elvios_soubor_<id> (soubory dokumentů).
'use strict';
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const multer = require('multer');
const settings = require('../services/settings');
const { requireAuth } = require('../middleware/auth');

const KEY = 'elvios_obsah', KEY_AKC = 'elvios_akcionari', SOUBOR = (id) => 'elvios_soubor_' + id;
const PUBLIC_URL = () => String(process.env.ELVIOS_PUBLIC_URL || 'https://www.elvios-corp.com').replace(/\/$/, '');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024, files: 1 } });

const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const pole = (v) => (Array.isArray(v) ? v : []);
const cislo = (v) => { const n = parseInt(String(v == null ? '' : v).replace(/\s/g, ''), 10); return Number.isFinite(n) && n >= 0 ? n : 0; };
const des = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0; };
const datumOk = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(s(v, 10)) ? s(v, 10) : '');
const nid = (p) => p + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

const VYCHOZI = {
  spolecnost: { nazev: 'Elvios Corp a.s.', ico: '29791391', dic: '', sidlo: '', spisova_znacka: '', email: 'info@elvios-corp.com', telefon: '', web: 'www.elvios-corp.com',
    facebook: 'https://www.facebook.com/share/1CVLG2Ps4f/', instagram: 'https://www.instagram.com/elvioscorp', linkedin: 'https://www.linkedin.com/company/elvios-corp/' },
  texty: {
    hero_nadpis: 'Elvios Corp a.s.',
    hero_podnadpis: 'Akciová společnost budující síť samoobslužných prádelen Prádlomat.',
    o_nas: 'Elvios Corp a.s. investuje do sítě samoobslužných prádelen Prádlomat v České republice a v zahraničí. Prádelny stojí u obchodních center a retail parků a fungují nonstop.',
    pro_akcionare: 'Akcionáři společnosti zde najdou dokumenty pro akcionáře, oznámení o valných hromadách a přehled svého podílu.',
  },
  organy: [],
  oznameni: [],
  dokumenty: [],
  // Akcionářský účet: parametry akcií, vývoj ceny, dividendy, valné hromady, emise, podpora
  akcie: { jmenovita_a: 20000, cena_a: 20000, celkem_a: 100, jmenovita_b: 1, cena_b: 10000, celkem_b: 12500, podil_a: 10, podil_b: 90 },
  vyvoj_ceny: [],
  dividendy: [],
  valne_hromady: [],
  emise: [
    { id: 'em1', nazev: '1. emise', od: '', do: '', cena: 10000, pocet: 2000, upsano: 6800000, stav: 'probiha', popis: '' },
    { id: 'em2', nazev: '2. emise', od: '', do: '', cena: 11000, pocet: 2000, upsano: 0, stav: 'pripravovana', popis: '' },
    { id: 'em3', nazev: '3. emise', od: '', do: '', cena: 12000, pocet: 2000, upsano: 0, stav: 'pripravovana', popis: '' },
    { id: 'em4', nazev: '4. emise', od: '', do: '', cena: 13000, pocet: 2000, upsano: 0, stav: 'pripravovana', popis: '' },
    { id: 'em5', nazev: '5. emise', od: '', do: '', cena: 14000, pocet: 2000, upsano: 0, stav: 'pripravovana', popis: '' },
  ],
  podpora: { email: 'info@elvios-corp.com', telefon: '' },
  // Stránka „Investiční příležitost" v účtu akcionáře (vidí jen přihlášení akcionáři)
  investice: {
    nadpis: 'Investujte do moderní sítě samoobslužných prádelen v Evropě',
    body: ['Stabilní provoz a opakované tržby', 'Růstová expanze v Evropě', 'Atraktivní dividendová politika'],
    projekt: { nazev: 'Financování 1. prádelny', misto: 'Rychnov nad Kněžnou', cil: 1450000, ziskano: 1044000, otevreni: '2027-01-31' },
    divize: [
      { nazev: 'ELVIOS OUTDOOR', popis: 'Venkovní prádelny', odkaz: '' },
      { nazev: 'ELVIOS INDOOR', popis: 'Vnitřní prádelny', odkaz: '' },
      { nazev: 'ELVIOS RETAIL', popis: 'Lokality a pozemky', odkaz: '' },
    ],
    vyplatni_politika: '', vyplatni_popis: '', vynos: '8–12 % p.a.', vynos_popis: 'Orientační dividendový výnos',
    ipo: [
      { rok: '2027', nazev: 'Budování sítě a růst tržeb', hotovo: false },
      { rok: '2028', nazev: 'Rozšíření do zahraničí', hotovo: false },
      { rok: '2029', nazev: 'Příprava na IPO', hotovo: false },
      { rok: '2030', nazev: 'Schválení prospektu', hotovo: false },
      { rok: '2031', nazev: 'Vstup na burzu (IPO)', hotovo: false },
    ],
    statistiky: [
      { hodnota: '70', popis: 'prádelen v ČR' }, { hodnota: '10+', popis: 'zemí Evropy' }, { hodnota: '> 5 mld. Kč', popis: 'cílová hodnota sítě' },
      { hodnota: '500+', popis: 'prádelen do roku 2030' }, { hodnota: 'Cíl na burze', popis: '(IPO) v roce 2031' },
    ],
  },
};

// Původní plán emisí (1 000 ks v 1. emisi, celkem 9 750 ks) → nový plán (2 000 ks v každé emisi, celkem 10 000 ks / 120 mil. Kč).
// Přepíše se jen počet kusů a jen tam, kde plán zůstal beze změny od výchozího — vlastní úpravy v HolyOS se nemění.
// Původní cesta na burzu 2026–2030 → plán od roku 2027 (jen když zůstala beze změny od výchozí)
function stareIpo(l) {
  const stary = ['2026', '2027', '2028', '2029', '2030'];
  if (!Array.isArray(l) || l.length !== 5 || !l.every((x, i) => x && String(x.rok) === stary[i])) return l;
  return VYCHOZI.investice.ipo;
}
function stareEmise(l) {
  const stary = { em1: [1000, 10000], em2: [2000, 11000], em3: [2000, 12000], em4: [2500, 13000], em5: [2250, 14000] };
  if (!Array.isArray(l) || l.length !== 5 || !l.every((x) => x && stary[x.id] && +x.pocet === stary[x.id][0] && +x.cena === stary[x.id][1])) return l;
  return l.map((x) => Object.assign({}, x, { pocet: 2000 }));
}
function ocisti(v) {
  const b = v && typeof v === 'object' ? v : {};
  const sp = b.spolecnost || {}, tx = b.texty || {};
  return {
    spolecnost: { nazev: s(sp.nazev, 160) || VYCHOZI.spolecnost.nazev, ico: s(sp.ico, 20), dic: s(sp.dic, 20), sidlo: s(sp.sidlo, 300),
      spisova_znacka: s(sp.spisova_znacka, 200), email: s(sp.email, 160) || VYCHOZI.spolecnost.email, telefon: s(sp.telefon, 60), web: s(sp.web, 160),
      ...Object.fromEntries(['facebook', 'instagram', 'linkedin'].map((k) => [k, k in sp ? (/^https:\/\//.test(s(sp[k], 300)) ? s(sp[k], 300) : '') : VYCHOZI.spolecnost[k]])) },
    texty: { hero_nadpis: s(tx.hero_nadpis, 160) || VYCHOZI.texty.hero_nadpis, hero_podnadpis: s(tx.hero_podnadpis, 400),
      o_nas: s(tx.o_nas, 6000), pro_akcionare: s(tx.pro_akcionare, 3000) },
    organy: pole(b.organy).slice(0, 30).map((o) => ({ jmeno: s(o.jmeno, 120), funkce: s(o.funkce, 120), od: s(o.od, 40) })).filter((o) => o.jmeno),
    oznameni: pole(b.oznameni).slice(0, 300).map((o) => ({ id: s(o.id, 40) || nid('o'), datum: s(o.datum, 20), nadpis: s(o.nadpis, 200), text: s(o.text, 10000),
      pro: o.pro === 'akcionari' ? 'akcionari' : 'verejne' })).filter((o) => o.nadpis),
    dokumenty: pole(b.dokumenty).slice(0, 300).map((d) => ({ id: s(d.id, 40), nazev: s(d.nazev, 200), kategorie: s(d.kategorie, 80), datum: s(d.datum, 20),
      pro: d.pro === 'akcionari' ? 'akcionari' : 'verejne', soubor: d.soubor && typeof d.soubor === 'object' ? { jmeno: s(d.soubor.jmeno, 200), typ: s(d.soubor.typ, 100), velikost: cislo(d.soubor.velikost) } : null }))
      .filter((d) => d.id && d.nazev),
    akcie: (() => { const a = b.akcie && typeof b.akcie === 'object' ? b.akcie : VYCHOZI.akcie;
      return Object.fromEntries(Object.keys(VYCHOZI.akcie).map((k) => [k, k in a ? des(a[k]) : VYCHOZI.akcie[k]])); })(),
    vyvoj_ceny: pole(b.vyvoj_ceny).slice(0, 500).map((x) => ({ datum: datumOk(x.datum), cena_b: des(x.cena_b), cena_a: des(x.cena_a) })).filter((x) => x.datum && x.cena_b)
      .sort((x, y) => x.datum.localeCompare(y.datum)),
    dividendy: pole(b.dividendy).slice(0, 300).map((x) => ({ id: s(x.id, 40) || nid('d'), datum: datumOk(x.datum), obdobi: s(x.obdobi, 40), na_akcii: des(x.na_akcii), na_akcii_a: des(x.na_akcii_a),
      stav: x.stav === 'planovano' ? 'planovano' : 'vyplaceno', popis: s(x.popis, 500) })).filter((x) => x.datum || x.obdobi),
    valne_hromady: pole(b.valne_hromady).slice(0, 200).map((x) => ({ id: s(x.id, 40) || nid('v'), datum: datumOk(x.datum), nazev: s(x.nazev, 200), misto: s(x.misto, 200),
      stav: ['pripravovana', 'svolana', 'probehla'].includes(x.stav) ? x.stav : 'pripravovana', popis: s(x.popis, 5000) })).filter((x) => x.nazev),
    emise: pole('emise' in b ? stareEmise(b.emise) : VYCHOZI.emise).slice(0, 100).map((x) => ({ id: s(x.id, 40) || nid('e'), nazev: s(x.nazev, 200), od: datumOk(x.od), do: datumOk(x.do), cena: des(x.cena),
      pocet: cislo(x.pocet), upsano: des(x.upsano), stav: ['pripravovana', 'probiha', 'ukoncena'].includes(x.stav) ? x.stav : 'pripravovana', popis: s(x.popis, 5000) })).filter((x) => x.nazev),
    podpora: { email: s(b.podpora && b.podpora.email, 160) || VYCHOZI.podpora.email, telefon: s(b.podpora && b.podpora.telefon, 60) },
    investice: (() => {
      const i = b.investice && typeof b.investice === 'object' ? b.investice : VYCHOZI.investice, V = VYCHOZI.investice, pr = i.projekt || {};
      return { nadpis: s(i.nadpis, 200), body: pole(i.body).slice(0, 6).map((x) => s(x, 160)).filter(Boolean),
        projekt: { nazev: s(pr.nazev, 120), misto: s(pr.misto, 120), cil: des(pr.cil), ziskano: des(pr.ziskano), otevreni: datumOk(pr.otevreni) },
        divize: pole(i.divize).slice(0, 6).map((x) => ({ nazev: s(x.nazev, 80), popis: s(x.popis, 160), odkaz: /^https?:\/\//.test(s(x.odkaz, 300)) ? s(x.odkaz, 300) : '' })).filter((x) => x.nazev),
        // dřívější výchozí „70 % ročního zisku" se už nezobrazuje — rozdělení zisku je 90 % akcie B / 10 % akcie A (Akcie a ocenění)
        vyplatni_politika: s(i.vyplatni_politika === '70 %' && i.vyplatni_popis === 'ročního zisku' ? '' : ('vyplatni_politika' in i ? i.vyplatni_politika : V.vyplatni_politika), 40), vyplatni_popis: s(i.vyplatni_popis === 'ročního zisku' && i.vyplatni_politika === '70 %' ? '' : i.vyplatni_popis, 80),
        vynos: s(i.vynos, 40), vynos_popis: s(i.vynos_popis, 80),
        ipo: pole(stareIpo(i.ipo)).slice(0, 10).map((x) => ({ rok: s(x.rok, 12), nazev: s(x.nazev, 80), hotovo: x.hotovo === true || x.hotovo === 'true' })).filter((x) => x.rok || x.nazev),
        statistiky: pole(i.statistiky).map((x) => (x && x.hodnota === 'Cíl na burze' && x.popis === '(IPO) v roce 2030' ? Object.assign({}, x, { popis: '(IPO) v roce 2031' }) : x)).slice(0, 8).map((x) => ({ hodnota: s(x.hodnota, 30), popis: s(x.popis, 80) })).filter((x) => x.hodnota) };
    })(),
  };
}
function ocistiAkc(v) {
  return pole(v).slice(0, 5000).map((a) => ({ id: s(a.id, 40) || nid('a'), jmeno: s(a.jmeno, 160), email: s(a.email, 200).toLowerCase(), telefon: s(a.telefon, 60),
    akcie_a: cislo(a.akcie_a), akcie_b: cislo(a.akcie_b), aktivni: a.aktivni !== false, poznamka: s(a.poznamka, 1000),
    vstup_datum: datumOk(a.vstup_datum), vstup_hodnota: des(a.vstup_hodnota),
    posledni_prihlaseni: s(a.posledni_prihlaseni, 40) })).filter((a) => a.jmeno || a.email);
}
async function nacti() { const v = await settings.getSetting(KEY, { type: 'json', defaultValue: null }).catch(() => null); return ocisti(v || VYCHOZI); }
const uloz = (o, userId) => settings.setSetting(KEY, ocisti(o), { type: 'json', scope: 'elvios', userId, description: 'Elvios Corp a.s. — obsah webu elvios-corp.com' });
// Záznam žádostí o přihlášení (posledních 30) — pro kontrolu v administraci, proč e-mail nedorazil
const KEY_LOG = 'elvios_prihlaseni_log';
async function zapisLog(email, vysledek) {
  try {
    const v = await settings.getSetting(KEY_LOG, { type: 'json', defaultValue: [] }).catch(() => []);
    const log = [{ kdy: new Date().toISOString(), email, vysledek }].concat(Array.isArray(v) ? v : []).slice(0, 30);
    await settings.setSetting(KEY_LOG, log, { type: 'json', scope: 'elvios', description: 'Elvios Corp a.s. — poslední žádosti o přihlášení akcionáře' });
  } catch (e) { /* jen evidence */ }
}
async function nactiAkc() { const v = await settings.getSetting(KEY_AKC, { type: 'json', defaultValue: [] }).catch(() => []); return ocistiAkc(v); }
const ulozAkc = (a, userId) => settings.setSetting(KEY_AKC, ocistiAkc(a), { type: 'json', scope: 'elvios', userId, description: 'Elvios Corp a.s. — evidence akcionářů pro přihlášení na web' });

// Jen Tomáš a Jan Holý (stejně jako ostatní moduly v sekci Soukromé)
function jenHoly(req, res, next) {
  const p = req.user && req.user.person;
  const nz = (x) => String(x || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const ids = String(process.env.BS2_ALLOWED_PERSON_IDS || '').split(',').map((x) => parseInt(x.trim(), 10)).filter(Number.isFinite);
  const ok = p && (ids.length ? ids.includes(p.id) : (nz(p.last_name) === 'holy' && ['tomas', 'jan'].includes(nz(p.first_name))));
  if (!ok) return res.status(403).json({ error: 'Přístup jen pro Tomáše a Jana Holého' });
  next();
}

// ── Administrace (modul v HolyOS) ─────────────────────────────────────────
const adminRouter = express.Router();
adminRouter.use(express.json({ limit: '2mb' }));
adminRouter.use(requireAuth, jenHoly);

adminRouter.get('/obsah', async (req, res, next) => { try { res.set('Cache-Control', 'no-store').json({ obsah: await nacti() }); } catch (e) { next(e); } });
adminRouter.put('/obsah', async (req, res, next) => {
  try {
    const o = ocisti(req.body && req.body.obsah);
    // dokumenty smí jen ty, které už existují (soubor se nahrává zvlášť)
    const puvodni = await nacti(); const ma = new Map(puvodni.dokumenty.map((d) => [d.id, d]));
    o.dokumenty = o.dokumenty.filter((d) => ma.has(d.id)).map((d) => Object.assign({}, d, { soubor: ma.get(d.id).soubor }));
    await uloz(o, req.user && req.user.id);
    res.json({ ok: true, obsah: await nacti() });
  } catch (e) { next(e); }
});
adminRouter.get('/trh', async (req, res, next) => {
  try {
    const akc = await nactiAkc(), jm = new Map(akc.map((x) => [x.id, x.jmeno]));
    res.set('Cache-Control', 'no-store').json({ trh: (await nactiTrh()).slice().reverse().map((x) => Object.assign({}, x, { autor: jm.get(x.sid) || '?', aktivni: trhAktivni(x),
      zajemci: (x.zajem || []).map((z) => ({ jmeno: jm.get(z.sid) || '?', kdy: z.kdy })) })) });
  } catch (e) { next(e); }
});
adminRouter.put('/trh/:id', async (req, res, next) => {
  try {
    const l = await nactiTrh(); const x = l.find((n) => n.id === req.params.id); if (!x) return res.status(404).json({ error: 'Nabídka nenalezena' });
    const st = String((req.body || {}).stav || ''); if (!['aktivni', 'skryta', 'uzavrena', 'stazena'].includes(st)) return res.status(400).json({ error: 'Neplatný stav' });
    x.stav = st; await ulozTrh(l); res.json({ ok: true });
  } catch (e) { next(e); }
});
adminRouter.get('/akcionari', async (req, res, next) => { try { const log = await settings.getSetting(KEY_LOG, { type: 'json', defaultValue: [] }).catch(() => []); res.set('Cache-Control', 'no-store').json({ akcionari: await nactiAkc(), log: Array.isArray(log) ? log : [] }); } catch (e) { next(e); } });
adminRouter.put('/akcionari', async (req, res, next) => {
  try {
    const a = ocistiAkc(req.body && req.body.akcionari);
    const emaily = a.map((x) => x.email).filter(Boolean);
    const dup = emaily.find((e, i) => emaily.indexOf(e) !== i);
    if (dup) return res.status(400).json({ error: 'E-mail ' + dup + ' je u dvou akcionářů — přihlášení podle e-mailu musí být jednoznačné.' });
    await ulozAkc(a, req.user && req.user.id);
    res.json({ ok: true, akcionari: await nactiAkc() });
  } catch (e) { next(e); }
});
// Nahrání dokumentu (PDF…) — metadata do obsahu, soubor zvlášť
adminRouter.post('/dokumenty', upload.single('soubor'), async (req, res, next) => {
  try {
    const f = req.file; if (!f) return res.status(400).json({ error: 'Vyberte soubor.' });
    const jmeno = Buffer.from(f.originalname, 'latin1').toString('utf8');
    const id = nid('d');
    await settings.setSetting(SOUBOR(id), { jmeno, typ: f.mimetype, data: f.buffer.toString('base64') }, { type: 'json', scope: 'elvios', description: 'Elvios — soubor dokumentu ' + jmeno });
    const o = await nacti();
    o.dokumenty.unshift({ id, nazev: s(req.body.nazev, 200) || jmeno.replace(/\.[a-z0-9]+$/i, ''), kategorie: s(req.body.kategorie, 80), datum: s(req.body.datum, 20) || new Date().toISOString().slice(0, 10),
      pro: req.body.pro === 'akcionari' ? 'akcionari' : 'verejne', soubor: { jmeno, typ: f.mimetype, velikost: f.size } });
    await uloz(o, req.user && req.user.id);
    res.json({ ok: true, obsah: await nacti() });
  } catch (e) { next(e); }
});
adminRouter.delete('/dokumenty/:id', async (req, res, next) => {
  try {
    const o = await nacti(); o.dokumenty = o.dokumenty.filter((d) => d.id !== req.params.id);
    await uloz(o, req.user && req.user.id);
    await settings.setSetting(SOUBOR(req.params.id), null, { type: 'json', scope: 'elvios' }).catch(() => {});
    res.json({ ok: true, obsah: await nacti() });
  } catch (e) { next(e); }
});
adminRouter.get('/dokumenty/:id/soubor', async (req, res, next) => {
  try {
    const f = await settings.getSetting(SOUBOR(req.params.id), { type: 'json', defaultValue: null }).catch(() => null);
    if (!f || !f.data) return res.status(404).json({ error: 'Soubor nenalezen' });
    res.set('Content-Type', f.typ || 'application/octet-stream').set('Content-Disposition', 'inline; filename*=UTF-8\'\'' + encodeURIComponent(f.jmeno || 'dokument')).send(Buffer.from(f.data, 'base64'));
  } catch (e) { next(e); }
});

// ── Most pro server webu (servisní JWT) ───────────────────────────────────
const serviceRouter = express.Router();
serviceRouter.use(express.json({ limit: '200kb' }));
serviceRouter.use((req, res, next) => {
  const secret = process.env.ELVIOS_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'holyos-api', issuer: 'elvios' }); return next(); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
});
const proVerejnost = (o) => ({ spolecnost: o.spolecnost, texty: o.texty, organy: o.organy,
  oznameni: o.oznameni.filter((x) => x.pro === 'verejne'), dokumenty: o.dokumenty.filter((x) => x.pro === 'verejne') });

serviceRouter.get('/obsah', async (req, res, next) => { try { res.json({ obsah: proVerejnost(await nacti()) }); } catch (e) { next(e); } });

// Přihlášení akcionáře odkazem v e-mailu (bez hesla). Odpověď je vždy stejná — nikdo nezjistí, kdo je akcionář.
const posledniOdeslani = new Map();
// Odesílatel: vlastní ELVIOS_MAIL_FROM (musí být ověřený v Amazon SES), jinak výchozí odesílatel SES (SMTP_FROM).
// Bez `from` by e-mail šel záložní SMTP cestou, která končí chybou 535.
function odesilatel() {
  if (process.env.ELVIOS_MAIL_FROM) return process.env.ELVIOS_MAIL_FROM;
  try { return require('../services/ses/mailer').smtpConf().from || undefined; } catch (e) { return undefined; }
}
serviceRouter.post('/prihlaseni', async (req, res, next) => {
  try {
    const email = s(req.body && req.body.email, 200).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Zadejte platný e-mail.' });
    const vsichni = await nactiAkc(); const a = vsichni.find((x) => x.email === email && x.aktivni);
    const now = Date.now();
    if (!a) {
      const neakt = vsichni.find((x) => x.email === email);
      zapisLog(email, neakt ? 'neodesláno — akcionář je v evidenci neaktivní' : 'neodesláno — e-mail není v evidenci akcionářů');
    } else if (posledniOdeslani.get(email) > now - 60e3) {
      zapisLog(email, 'neodesláno — opakovaná žádost do 1 minuty');
    } else {
      posledniOdeslani.set(email, now);
      const t = jwt.sign({ sid: a.id, typ: 'vstup' }, process.env.ELVIOS_SSO_SECRET, { expiresIn: '30m', issuer: 'holyos', audience: 'elvios-vstup' });
      const odkaz = PUBLIC_URL() + '/akcionar/vstup?t=' + encodeURIComponent(t);
      let r;
      try {
        r = await require('../services/email').sendMail({ to: email, subject: 'Přihlášení do prostředí pro akcionáře — Elvios Corp a.s.',
          body: 'Dobrý den,\n\npro přihlášení do prostředí pro akcionáře společnosti Elvios Corp a.s. klikněte na tlačítko níže. Odkaz platí 30 minut.\n\nPokud jste o přihlášení nežádali, e-mail ignorujte.',
          link: odkaz, linkLabel: 'Přihlásit se', fromName: 'Elvios Corp a.s.', noLink: false, manual: true, from: odesilatel(), brand: 'elvios', unsubscribe: false,
          preheader: 'Odkaz pro přihlášení do prostředí pro akcionáře. Platí 30 minut.' });
      } catch (e) { r = { sent: false, error: e.message }; }
      const ok = r && r.sent !== false;
      if (!ok) console.warn('[elvios] e-mail s odkazem neodeslán:', email, r && (r.error || r.skipped));
      zapisLog(email, ok ? 'odesláno' + (r && r.via ? ' (' + r.via + ')' : '') : 'chyba odeslání — ' + ((r && (r.error || r.skipped)) || 'neznámá'));
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Ověření odkazu z e-mailu → web si založí vlastní relaci
serviceRouter.post('/vstup', async (req, res, next) => {
  try {
    let p; try { p = jwt.verify(s(req.body && req.body.t, 2000), process.env.ELVIOS_SSO_SECRET, { issuer: 'holyos', audience: 'elvios-vstup' }); } catch (e) { return res.status(400).json({ error: 'Odkaz vypršel nebo je neplatný. Požádejte o nový.' }); }
    const akc = await nactiAkc(); const a = akc.find((x) => x.id === p.sid && x.aktivni);
    if (!a) return res.status(403).json({ error: 'Účet akcionáře není aktivní.' });
    a.posledni_prihlaseni = new Date().toISOString();
    await ulozAkc(akc).catch(() => {});
    res.json({ ok: true, sid: a.id });
  } catch (e) { next(e); }
});
// Data pro prostředí akcionáře
serviceRouter.get('/akcionar/:sid', async (req, res, next) => {
  try {
    const a = (await nactiAkc()).find((x) => x.id === req.params.sid && x.aktivni);
    if (!a) return res.status(404).json({ error: 'Akcionář nenalezen' });
    const o = await nacti();
    res.json({ akcionar: { jmeno: a.jmeno, email: a.email, telefon: a.telefon, akcie_a: a.akcie_a, akcie_b: a.akcie_b,
        vstup_datum: a.vstup_datum, vstup_hodnota: a.vstup_hodnota, posledni_prihlaseni: a.posledni_prihlaseni },
      oznameni: o.oznameni, dokumenty: o.dokumenty, spolecnost: o.spolecnost, akcie: o.akcie, vyvoj_ceny: o.vyvoj_ceny,
      dividendy: o.dividendy, valne_hromady: o.valne_hromady, emise: o.emise, podpora: o.podpora, investice: o.investice,
      trh: trhProAkcionare(await nactiTrh(), a, await nactiAkc()) });
  } catch (e) { next(e); }
});

// ── Sekundární trh: nástěnka nabídek mezi akcionáři ──────────────────────────
// Společnost jen zprostředkuje kontakt (e-mail autorovi nabídky). Neprovádí obchody, nevypořádává platby,
// neručí za cenu. Převod akcií se řídí stanovami a zápisem do seznamu akcionářů.
const KEY_TRH = 'elvios_trh';
const TRH_PLATNOST_DNI = 60, TRH_MAX_AKTIVNICH = 5;
async function nactiTrh() { const v = await settings.getSetting(KEY_TRH, { type: 'json', defaultValue: [] }).catch(() => []); return Array.isArray(v) ? v : []; }
const ulozTrh = (l) => settings.setSetting(KEY_TRH, l.slice(-2000), { type: 'json', scope: 'elvios', description: 'Elvios Corp a.s. — sekundární trh (nabídky mezi akcionáři)' });
const trhAktivni = (x) => x.stav === 'aktivni' && (!x.plati_do || x.plati_do >= new Date().toISOString().slice(0, 10));
const zkratJmeno = (j) => { const c = String(j || '').trim().split(/\s+/); return c.length > 1 ? c[0] + ' ' + c[c.length - 1].charAt(0) + '.' : (c[0] || 'Akcionář'); };
function trhProAkcionare(l, a, akc) {
  const jm = new Map(akc.map((x) => [x.id, x.jmeno]));
  const ven = (x, moje) => ({ id: x.id, typ: x.typ, druh: x.druh, pocet: x.pocet, cena: x.cena, poznamka: x.poznamka, vytvoreno: x.vytvoreno, plati_do: x.plati_do,
    stav: trhAktivni(x) ? 'aktivni' : (x.stav === 'aktivni' ? 'vyprsela' : x.stav), autor: moje ? 'Vy' : zkratJmeno(jm.get(x.sid)), moje,
    zajem: moje ? (x.zajem || []).length : undefined, mam_zajem: !moje && (x.zajem || []).some((z) => z.sid === a.id) });
  return { nabidky: l.filter((x) => trhAktivni(x) && x.sid !== a.id).map((x) => ven(x, false)).sort((p, q) => String(q.vytvoreno).localeCompare(String(p.vytvoreno))),
    moje: l.filter((x) => x.sid === a.id && x.stav !== 'skryta').map((x) => ven(x, true)).sort((p, q) => String(q.vytvoreno).localeCompare(String(p.vytvoreno))),
    platnost_dni: TRH_PLATNOST_DNI };
}
const aktivniAkc = async (sid) => (await nactiAkc()).find((x) => x.id === sid && x.aktivni);
serviceRouter.post('/trh/:sid', async (req, res, next) => {
  try {
    const a = await aktivniAkc(req.params.sid); if (!a) return res.status(404).json({ error: 'Akcionář nenalezen' });
    const b = req.body || {};
    const typ = b.typ === 'nakup' ? 'nakup' : 'prodej', druh = b.druh === 'A' ? 'A' : 'B';
    const pocet = cislo(b.pocet), cena = des(b.cena), poznamka = s(b.poznamka, 500);
    if (!pocet) return res.status(400).json({ error: 'Zadejte počet akcií.' });
    if (!cena) return res.status(400).json({ error: 'Zadejte cenu za akcii.' });
    const l = await nactiTrh();
    if (typ === 'prodej') {
      const ma = druh === 'A' ? a.akcie_a : a.akcie_b;
      const uzNabizi = l.filter((x) => x.sid === a.id && x.typ === 'prodej' && x.druh === druh && trhAktivni(x)).reduce((t, x) => t + x.pocet, 0);
      if (pocet + uzNabizi > ma) return res.status(400).json({ error: 'Nabízíte víc akcií ' + druh + ', než máte v evidenci (' + ma + ' ks' + (uzNabizi ? ', z toho ' + uzNabizi + ' ks už v jiné nabídce' : '') + ').' });
    }
    if (l.filter((x) => x.sid === a.id && trhAktivni(x)).length >= TRH_MAX_AKTIVNICH) return res.status(400).json({ error: 'Můžete mít nejvýše ' + TRH_MAX_AKTIVNICH + ' aktivních nabídek.' });
    const plati = new Date(Date.now() + TRH_PLATNOST_DNI * 864e5).toISOString().slice(0, 10);
    l.push({ id: nid('t'), sid: a.id, typ, druh, pocet, cena, poznamka, vytvoreno: new Date().toISOString(), plati_do: plati, stav: 'aktivni', zajem: [] });
    await ulozTrh(l);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
serviceRouter.post('/trh/:sid/:id/stahnout', async (req, res, next) => {
  try {
    const l = await nactiTrh(); const x = l.find((n) => n.id === req.params.id && n.sid === req.params.sid);
    if (!x) return res.status(404).json({ error: 'Nabídka nenalezena' });
    x.stav = 'stazena'; x.stazeno = new Date().toISOString(); await ulozTrh(l); res.json({ ok: true });
  } catch (e) { next(e); }
});
const trhZajemLimit = new Map();
serviceRouter.post('/trh/:sid/:id/zajem', async (req, res, next) => {
  try {
    const a = await aktivniAkc(req.params.sid); if (!a) return res.status(404).json({ error: 'Akcionář nenalezen' });
    const l = await nactiTrh(); const x = l.find((n) => n.id === req.params.id);
    if (!x || !trhAktivni(x)) return res.status(404).json({ error: 'Nabídka už není aktivní.' });
    if (x.sid === a.id) return res.status(400).json({ error: 'Na vlastní nabídku nelze reagovat.' });
    if ((x.zajem || []).some((z) => z.sid === a.id)) return res.status(400).json({ error: 'Zájem o tuto nabídku jste už projevili — autor má váš kontakt.' });
    const k = a.id + ':' + x.id; if (trhZajemLimit.get(a.id) > Date.now() - 30e3) return res.status(429).json({ error: 'Zkuste to prosím za chvíli.' });
    trhZajemLimit.set(a.id, Date.now());
    const autor = (await nactiAkc()).find((n) => n.id === x.sid);
    if (!autor || !autor.email) return res.status(400).json({ error: 'Autora nabídky se nepodařilo kontaktovat.' });
    const zprava = s(req.body && req.body.zprava, 1000);
    const co = (x.typ === 'prodej' ? 'prodej' : 'nákup') + ' ' + x.pocet + ' ks akcií ' + x.druh + ' za ' + Number(x.cena).toLocaleString('cs-CZ') + ' Kč/ks';
    const body = 'Dobrý den,\n\no vaši nabídku na sekundárním trhu (' + co + ') projevil zájem jiný akcionář společnosti Elvios Corp a.s.:\n\n'
      + 'Jméno: ' + a.jmeno + '\nE-mail: ' + a.email + (a.telefon ? '\nTelefon: ' + a.telefon : '') + (zprava ? '\n\nZpráva:\n' + zprava : '')
      + '\n\nDomluvte se prosím přímo spolu. Jde o obchod pouze mezi vámi a druhým akcionářem — platforma ani společnost Elvios Corp a.s. do něj nijak nezasahuje, nepřijímá žádné platby a neodpovídá za splnění dohody. Převod akcií se řídí stanovami — po dohodě nám prosím pošlete smlouvu o převodu, abychom mohli upravit seznam akcionářů.';
    let r;
    try { r = await require('../services/email').sendMail({ to: autor.email, replyTo: a.email, subject: 'Zájem o vaši nabídku akcií — Elvios Corp a.s.', body, link: PUBLIC_URL() + '/akcionar/trh', linkLabel: 'Otevřít sekundární trh', fromName: 'Elvios Corp a.s.', manual: true, from: odesilatel(), brand: 'elvios', unsubscribe: false }); }
    catch (e) { r = { sent: false, error: e.message }; }
    if (!r || r.sent === false) return res.status(502).json({ error: 'E-mail autorovi se nepodařilo odeslat. Zkuste to prosím později.' });
    (x.zajem = x.zajem || []).push({ sid: a.id, kdy: new Date().toISOString() });
    await ulozTrh(l);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Soubor dokumentu: veřejný komukoli, „pro akcionáře" jen s platným sid
serviceRouter.get('/soubor/:id', async (req, res, next) => {
  try {
    const o = await nacti(); const d = o.dokumenty.find((x) => x.id === req.params.id);
    if (!d) return res.status(404).json({ error: 'Dokument nenalezen' });
    if (d.pro === 'akcionari') {
      const a = (await nactiAkc()).find((x) => x.id === s(req.query.sid, 40) && x.aktivni);
      if (!a) return res.status(403).json({ error: 'Dokument je jen pro akcionáře.' });
    }
    const f = await settings.getSetting(SOUBOR(d.id), { type: 'json', defaultValue: null }).catch(() => null);
    if (!f || !f.data) return res.status(404).json({ error: 'Soubor nenalezen' });
    res.json({ jmeno: f.jmeno, typ: f.typ, data: f.data });
  } catch (e) { next(e); }
});

module.exports = { adminRouter, serviceRouter, nacti, VYCHOZI };
