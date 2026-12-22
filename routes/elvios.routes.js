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
  spolecnost: { nazev: 'Elvios Corp a.s.', ico: '29791391', dic: '', sidlo: 'Primátorská 296/38, Libeň, 180 00 Praha 8', spisova_znacka: 'B 30808 vedená u Městského soudu v Praze', email: 'info@elvios-corp.com', telefon: '', web: 'www.elvios-corp.com',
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
  // Čekárna pro registrované zájemce (investorská zóna): odpočet do otevření emise, nezávazné rezervace
  cekarna: { otevreni: '', emise_id: 'em1', rezervace_zapnuta: true, min_akcii: 1, max_akcii: 0, // 0 = bez limitu (akcie se přidělí podle pořadí plateb)
    upozorneni: 'Informace v investorské zóně nejsou nabídkou ani výzvou k úpisu cenných papírů. Rezervace je nezávazný projev zájmu. Investice do akcií je spojena s rizikem — hodnota akcií může klesat i stoupat a minulé ani plánované výsledky nezaručují budoucí výnosy.' },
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
    spolecnost: { nazev: s(sp.nazev, 160) || VYCHOZI.spolecnost.nazev, ico: s(sp.ico, 20) || VYCHOZI.spolecnost.ico, dic: s(sp.dic, 20), sidlo: s(sp.sidlo, 300) || VYCHOZI.spolecnost.sidlo,
      spisova_znacka: s(sp.spisova_znacka, 200) || VYCHOZI.spolecnost.spisova_znacka, email: s(sp.email, 160) || VYCHOZI.spolecnost.email, telefon: s(sp.telefon, 60), web: s(sp.web, 160),
      ...Object.fromEntries(['facebook', 'instagram', 'linkedin'].map((k) => [k, k in sp ? (/^https:\/\//.test(s(sp[k], 300)) ? s(sp[k], 300) : '') : VYCHOZI.spolecnost[k]])) },
    texty: { hero_nadpis: s(tx.hero_nadpis, 160) || VYCHOZI.texty.hero_nadpis, hero_podnadpis: s(tx.hero_podnadpis, 400),
      o_nas: s(tx.o_nas, 6000), pro_akcionare: s(tx.pro_akcionare, 3000) },
    vedeni_zverejnit: b.vedeni_zverejnit === 'ano' ? 'ano' : '',
    organy: pole(b.organy).slice(0, 30).map((o) => ({ jmeno: s(o.jmeno, 120), funkce: s(o.funkce, 120), od: s(o.od, 40) })).filter((o) => o.jmeno),
    oznameni: pole(b.oznameni).slice(0, 300).map((o) => ({ id: s(o.id, 40) || nid('o'), datum: s(o.datum, 20), nadpis: s(o.nadpis, 200), text: s(o.text, 10000),
      rubrika: ['aktualita', 'realizace', 'milnik', 'tiskova'].includes(o.rubrika) ? o.rubrika : 'aktualita',
      pro: ['akcionari', 'koncept'].includes(o.pro) ? o.pro : 'verejne' })).filter((o) => o.nadpis),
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
    cekarna: (() => { const c = b.cekarna && typeof b.cekarna === 'object' ? b.cekarna : VYCHOZI.cekarna, V = VYCHOZI.cekarna;
      return { otevreni: /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(s(c.otevreni, 16)) ? s(c.otevreni, 16) : '', emise_id: s(c.emise_id, 40) || V.emise_id,
        rezervace_zapnuta: c.rezervace_zapnuta !== false && c.rezervace_zapnuta !== 'false', min_akcii: cislo(c.min_akcii) || 1, max_akcii: cislo(c.max_akcii) === 2000 ? 0 : cislo(c.max_akcii), // dřívější výchozí limit 2 000 → bez limitu
        upozorneni: s('upozorneni' in c ? c.upozorneni : V.upozorneni, 2000) || V.upozorneni }; })(),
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
const jsonMaly = express.json({ limit: '200kb' }), jsonFotky = express.json({ limit: '40mb' });
const jsonStat = express.json({ limit: '2mb' });
serviceRouter.use((req, res, next) => (req.path === '/poptavka/lokalita' ? jsonFotky : req.path === '/stat' ? jsonStat : jsonMaly)(req, res, next));
serviceRouter.use((req, res, next) => {
  const secret = process.env.ELVIOS_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'holyos-api', issuer: 'elvios' }); return next(); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
});
// ── Fotky webu: náhrada výchozích fotek (výřezy z předloh) vlastními v plném rozlišení ──
const KEY_FOTKY = 'elvios_fotky', FOTO = (n) => 'elvios_foto_' + n;
const FOTKY_SLOTY = [
  ['v2-hero-home', 'Home – hlavní fotka'], ['v2-h-pradelny', 'Home – karta Prádelenské služby'], ['v2-h-tech', 'Home – karta Technologie'], ['v2-h-infra', 'Home – karta Infrastruktura'], ['v2-h-nemov', 'Home – karta Komerční nemovitosti'], ['v2-h-rucniky', 'Home – Proč prádelenské odvětví'], ['v2-h-list', 'Home – Udržitelnost'], ['v2-h-laptop', 'Home – Investorský portál'],
  ['v2-hero-spol', 'O společnosti – hlavní fotka'], ['v2-technik', 'O společnosti – Kdo jsme'], ['v2-rucniky', 'O společnosti – Čisté prádlo'], ['v2-pracky-ambice', 'O společnosti – Naše ambice'],
  ['v2-hero-vize', 'Vize – hlavní fotka'], ['v2-rucniky2', 'Vize – Naše vize'], ['v2-hala', 'Vize – Strategie růstu'], ['v2-mapa', 'Vize – Naše ambice (mapa)'],
  ['v2-hero-proc', 'Proč odvětví – hlavní fotka'], ['v2-vy-pradelny', 'Proč odvětví – Samoobslužné prádelny'], ['v2-vy-domacnosti', 'Proč odvětví – Domácnosti'], ['v2-vy-hotely', 'Proč odvětví – Hotely'], ['v2-vy-zdrav', 'Proč odvětví – Zdravotnictví'], ['v2-vy-prumysl', 'Proč odvětví – Průmysl'], ['v2-rucnik-list', 'Proč odvětví – Naše přesvědčení'],
  ['v2-hero-oblasti', 'Oblasti – hlavní fotka'], ['v2-ob-samo', 'Oblasti – Samoobslužné prádelny'], ['v2-ob-prumysl', 'Oblasti – Komerční a průmyslové'], ['v2-ob-nemovitosti', 'Oblasti – Nemovitosti a pozemky'], ['v2-ob-tech', 'Oblasti – Technologie'], ['v2-rucniky-bavlna', 'Oblasti – Naše ambice'],
  ['v2-hero-inv', 'Pro investory – hlavní fotka'], ['v2-rucnik-inv', 'Pro investory – Dividendová politika'], ['v2-laptop', 'Pro investory – Váš další krok'],
  ['v2-hero-udrz', 'Udržitelnost – hlavní fotka'], ['v2-udrz-budova', 'Udržitelnost – Naše ambice'],
  ['v2-hero-media', 'Média – hlavní fotka'], ['v2-news-budova', 'Média – hlavní aktualita'], ['v2-news-pracky', 'Média – aktualita 2'], ['v2-news-list', 'Média – aktualita 3'], ['v2-news-graf', 'Média – aktualita 4'], ['v2-mikrofon', 'Média – Kontakt pro média'],
  ['v2-hero-kontakt', 'Kontakt – hlavní fotka'], ['v2-kont-rucniky', 'Kontakt – závěrečný pás'], ['registrace', 'Registrace – pozadí'],
  ['pradlomat-parkoviste-foto', 'Outdoor prádlomat na parkovišti'], ['indoor', 'Naše řešení – Indoor'], ['hero-reseni', 'Naše řešení – hlavní fotka'],
];
async function nactiFotky() { const v = await settings.getSetting(KEY_FOTKY, { type: 'json', defaultValue: {} }).catch(() => ({})); return v && typeof v === 'object' ? v : {}; }
const fotoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
adminRouter.get('/fotky', async (req, res, next) => { try { res.set('Cache-Control', 'no-store').json({ sloty: FOTKY_SLOTY, nahrane: await nactiFotky(), web: PUBLIC_URL() }); } catch (e) { next(e); } });
adminRouter.put('/fotky/:jmeno', fotoUpload.single('soubor'), async (req, res, next) => {
  try {
    const n = s(req.params.jmeno, 60); if (!FOTKY_SLOTY.some(([k]) => k === n)) return res.status(400).json({ error: 'Neznámé místo pro fotku.' });
    const f = req.file; if (!f || !/^image\/(jpeg|png|webp)$/.test(f.mimetype)) return res.status(400).json({ error: 'Nahrajte JPG, PNG nebo WEBP.' });
    await settings.setSetting(FOTO(n), { typ: f.mimetype, data: f.buffer.toString('base64') }, { type: 'json', scope: 'elvios', description: 'Elvios — fotka webu ' + n });
    const l = await nactiFotky(); l[n] = { v: Date.now().toString(36), velikost: f.size, typ: f.mimetype };
    await settings.setSetting(KEY_FOTKY, l, { type: 'json', scope: 'elvios', description: 'Elvios — nahrané fotky webu' });
    res.json({ ok: true, nahrane: l });
  } catch (e) { next(e); }
});
// Import fotky z odkazu (zvětšené obrázky z Canvy) — jen z domén Canvy, max 25 MB
adminRouter.post('/fotky/:jmeno/z-url', async (req, res, next) => {
  try {
    const n = s(req.params.jmeno, 60); if (!FOTKY_SLOTY.some(([k]) => k === n)) return res.status(400).json({ error: 'Neznámé místo pro fotku.' });
    const url = s(req.body && req.body.url, 3000);
    if (!/^https:\/\/((media|export-download)\.canva\.com\/|www\.elvios-corp\.com\/img\/foto\/orig\/)/.test(url)) return res.status(400).json({ error: 'Povolený je jen odkaz z Canvy nebo originál z webu Elvios.' });
    const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) return res.status(400).json({ error: 'Stažení se nepodařilo (' + r.status + ').' });
    const typ = String(r.headers.get('content-type') || '').split(';')[0];
    if (!/^image\/(jpeg|png|webp)$/.test(typ)) return res.status(400).json({ error: 'Odkaz nevede na obrázek.' });
    const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 25 * 1024 * 1024) return res.status(400).json({ error: 'Obrázek je větší než 25 MB.' });
    await settings.setSetting(FOTO(n), { typ, data: buf.toString('base64') }, { type: 'json', scope: 'elvios', description: 'Elvios — fotka webu ' + n });
    const l = await nactiFotky(); l[n] = { v: Date.now().toString(36), velikost: buf.length, typ, zdroj: 'canva' };
    await settings.setSetting(KEY_FOTKY, l, { type: 'json', scope: 'elvios', description: 'Elvios — nahrané fotky webu' });
    res.json({ ok: true, velikost: buf.length });
  } catch (e) { next(e); }
});
adminRouter.delete('/fotky/:jmeno', async (req, res, next) => {
  try { const l = await nactiFotky(); delete l[s(req.params.jmeno, 60)]; await settings.setSetting(KEY_FOTKY, l, { type: 'json', scope: 'elvios', description: 'Elvios — nahrané fotky webu' }); res.json({ ok: true, nahrane: l }); } catch (e) { next(e); }
});

const proVerejnost = (o) => ({ spolecnost: o.spolecnost, texty: o.texty, organy: o.vedeni_zverejnit === 'ano' ? o.organy : [], vedeni_zverejnit: o.vedeni_zverejnit,
  oznameni: o.oznameni.filter((x) => x.pro === 'verejne'), dokumenty: o.dokumenty.filter((x) => x.pro === 'verejne') });

serviceRouter.get('/obsah', async (req, res, next) => { try { res.json({ obsah: Object.assign(proVerejnost(await nacti()), { fotky: Object.fromEntries(Object.entries(await nactiFotky()).map(([k, x]) => [k, x.v])) }) }); } catch (e) { next(e); } });
serviceRouter.get('/foto/:jmeno', async (req, res, next) => {
  try { const f = await settings.getSetting(FOTO(s(req.params.jmeno, 60)), { type: 'json', defaultValue: null }).catch(() => null); if (!f || !f.data) return res.status(404).json({ error: 'Nenalezeno' }); res.json(f); } catch (e) { next(e); }
});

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
      oznameni: o.oznameni.filter((x) => x.pro !== 'koncept'), dokumenty: o.dokumenty, spolecnost: o.spolecnost, akcie: o.akcie, vyvoj_ceny: o.vyvoj_ceny,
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

// ══ Registrovaní zájemci (investorská zóna / čekárna) ═══════════════════════
// Heslo se ukládá jen jako scrypt otisk. Odpovědi na registraci a zapomenuté heslo jsou vždy stejné,
// aby nikdo nezjistil, kdo je registrovaný.
const KEY_ZAJ = 'elvios_zajemci';
const STAVY_ZAJ = ['registrovan', 'rezervace', 'overen', 'potvrzeno', 'akcionar'];
async function nactiZaj() { const v = await settings.getSetting(KEY_ZAJ, { type: 'json', defaultValue: [] }).catch(() => []); return Array.isArray(v) ? v : []; }
const ulozZaj = (l) => settings.setSetting(KEY_ZAJ, l.slice(-20000), { type: 'json', scope: 'elvios', description: 'Elvios Corp a.s. — registrovaní zájemci o investici (investorská zóna)' });
const hashHeslo = (h) => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(String(h), salt, 64).toString('hex'); };
const overHeslo = (h, ulozene) => { try { const [salt, x] = String(ulozene).split(':'); const a = Buffer.from(x, 'hex'), b = crypto.scryptSync(String(h), salt, 64); return a.length === b.length && crypto.timingSafeEqual(a, b); } catch (e) { return false; } };
const emailOk = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const zajVerejne = (z) => ({ id: z.id, jmeno: z.jmeno, prijmeni: z.prijmeni, email: z.email, stav: z.stav, info: z.info, castka: z.castka, rezervace: z.rezervace || null, overeni_zadost: z.overeni_zadost || null,
  vytvoreno: z.vytvoreno, posledni_prihlaseni: z.posledni_prihlaseni });
const pokusy = new Map();
function omez(klic, max, okno) { const now = Date.now(), a = (pokusy.get(klic) || []).filter((t) => now - t < okno); a.push(now); pokusy.set(klic, a); if (pokusy.size > 5000) pokusy.clear(); return a.length > max; }
async function posliMail(to, subject, body, link, linkLabel, preheader) {
  try { const r = await require('../services/email').sendMail({ to, subject, body, link, linkLabel, fromName: 'Elvios Corp a.s.', noLink: !link, manual: true, from: odesilatel(), brand: 'elvios', unsubscribe: false, preheader });
    if (r && r.sent === false) console.warn('[elvios] e-mail neodeslán:', to, r.error || r.skipped); return r && r.sent !== false; }
  catch (e) { console.warn('[elvios] e-mail:', e.message); return false; }
}
async function upozorniSpolecnost(subject, body, replyTo) {
  try { const o = await nacti(); const to = (o.podpora && o.podpora.email) || o.spolecnost.email || 'info@elvios-corp.com';
    await require('../services/email').sendMail({ to, subject, body, fromName: 'Web elvios-corp.com', noLink: true, manual: true, from: odesilatel(), brand: 'elvios', unsubscribe: false, replyTo }); }
  catch (e) { console.warn('[elvios] upozornění:', e.message); }
}
const tokenZaj = (id, typ, exp) => jwt.sign({ zid: id, typ }, process.env.ELVIOS_SSO_SECRET, { expiresIn: exp, issuer: 'holyos', audience: 'elvios-zajemce' });
const overToken = (t, typ) => { const p = jwt.verify(s(t, 2000), process.env.ELVIOS_SSO_SECRET, { issuer: 'holyos', audience: 'elvios-zajemce' }); if (p.typ !== typ) throw new Error('typ'); return p; };

// POST /registrace { jmeno, prijmeni, email, heslo, info, castka }
serviceRouter.post('/registrace', async (req, res, next) => {
  try {
    const b = req.body || {}, email = s(b.email, 160).toLowerCase(), jmeno = s(b.jmeno, 60), prijmeni = s(b.prijmeni, 80), heslo = String(b.heslo || '');
    if (!jmeno || !prijmeni) return res.status(400).json({ error: 'Vyplňte jméno a příjmení.' });
    if (!emailOk(email)) return res.status(400).json({ error: 'Zadejte platný e-mail.' });
    if (heslo.length < 8 || heslo.length > 200) return res.status(400).json({ error: 'Heslo musí mít alespoň 8 znaků.' });
    if (omez('reg:' + email, 3, 3600e3)) return res.json({ ok: true });
    const l = await nactiZaj(); let z = l.find((x) => x.email === email);
    if (z && z.overeno) {
      await posliMail(email, 'Účet v investorské zóně už máte — Elvios Corp a.s.', 'Dobrý den,\n\nna tento e-mail už účet v investorské zóně ELVIOS CORP existuje. Přihlaste se tlačítkem níže. Pokud si heslo nepamatujete, použijte na přihlašovací stránce „Zapomněli jste heslo?".\n\nPokud jste se neregistrovali, e-mail ignorujte.', PUBLIC_URL() + '/investor', 'Přihlásit se');
      return res.json({ ok: true });
    }
    if (!z) { z = { id: nid('z'), email, vytvoreno: new Date().toISOString(), stav: 'registrovan' }; l.push(z); }
    Object.assign(z, { jmeno, prijmeni, heslo: hashHeslo(heslo), info: b.info === true || b.info === '1', castka: s(b.castka, 60), overeno: false });
    await ulozZaj(l);
    const odkaz = PUBLIC_URL() + '/registrace/overit?t=' + encodeURIComponent(tokenZaj(z.id, 'overeni', '24h'));
    await posliMail(email, 'Potvrďte svůj e-mail — investorská zóna Elvios Corp a.s.', `Dobrý den, ${jmeno},\n\nděkujeme za registraci do investorské zóny ELVIOS CORP. Pro dokončení registrace potvrďte svůj e-mail tlačítkem níže. Odkaz platí 24 hodin.\n\nRegistrace je zdarma a k ničemu vás nezavazuje.\n\nPokud jste se neregistrovali, e-mail ignorujte — účet bez potvrzení nebude aktivní.`, odkaz, 'Potvrdit e-mail', 'Dokončete registraci do investorské zóny.');
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// POST /registrace/overit { t } → { zid }
serviceRouter.post('/registrace/overit', async (req, res, next) => {
  try {
    let p; try { p = overToken(req.body && req.body.t, 'overeni'); } catch (e) { return res.status(400).json({ error: 'Odkaz vypršel nebo je neplatný. Zaregistrujte se prosím znovu.' }); }
    const l = await nactiZaj(), z = l.find((x) => x.id === p.zid);
    if (!z) return res.status(404).json({ error: 'Účet nenalezen.' });
    const novy = !z.overeno; z.overeno = true; z.posledni_prihlaseni = new Date().toISOString(); await ulozZaj(l);
    if (novy) upozorniSpolecnost('Nový registrovaný zájemce: ' + z.jmeno + ' ' + z.prijmeni, `Na webu elvios-corp.com se zaregistroval nový zájemce o investici.\n\nJméno: ${z.jmeno} ${z.prijmeni}\nE-mail: ${z.email}\nOrientační výše investice: ${z.castka || '—'}\nChce informace o emisi: ${z.info ? 'ano' : 'ne'}\n\nPřehled zájemců: HolyOS → Soukromé → Elvios Corp → Zájemci.`, z.email);
    res.json({ ok: true, zid: z.id });
  } catch (e) { next(e); }
});
// POST /zajemce/prihlaseni { email, heslo } → { zid }
serviceRouter.post('/zajemce/prihlaseni', async (req, res, next) => {
  try {
    const email = s(req.body && req.body.email, 160).toLowerCase(), heslo = String((req.body && req.body.heslo) || '');
    if (omez('login:' + email, 8, 900e3)) return res.status(429).json({ error: 'Příliš mnoho pokusů. Zkuste to prosím za 15 minut.' });
    const l = await nactiZaj(), z = l.find((x) => x.email === email);
    if (!z || !z.heslo || !overHeslo(heslo, z.heslo)) return res.status(401).json({ error: 'Nesprávný e-mail nebo heslo.' });
    if (!z.overeno) return res.status(403).json({ error: 'Nejdřív prosím potvrďte svůj e-mail odkazem, který jsme vám poslali při registraci.' });
    z.posledni_prihlaseni = new Date().toISOString(); await ulozZaj(l).catch(() => {});
    res.json({ ok: true, zid: z.id });
  } catch (e) { next(e); }
});
// POST /zajemce/zapomenute { email } — odkaz na nové heslo (odpověď vždy stejná)
serviceRouter.post('/zajemce/zapomenute', async (req, res, next) => {
  try {
    const email = s(req.body && req.body.email, 160).toLowerCase();
    if (emailOk(email) && !omez('reset:' + email, 3, 3600e3)) {
      const z = (await nactiZaj()).find((x) => x.email === email);
      if (z) await posliMail(email, 'Nové heslo do investorské zóny — Elvios Corp a.s.', 'Dobrý den,\n\nnové heslo do investorské zóny ELVIOS CORP si nastavíte tlačítkem níže. Odkaz platí 1 hodinu.\n\nPokud jste o změnu nežádali, e-mail ignorujte — vaše heslo zůstává beze změny.',
        PUBLIC_URL() + '/investor/nove-heslo?t=' + encodeURIComponent(jwt.sign({ zid: z.id, typ: 'heslo', pv: String(z.heslo || '').slice(0, 12) }, process.env.ELVIOS_SSO_SECRET, { expiresIn: '1h', issuer: 'holyos', audience: 'elvios-zajemce' })), 'Nastavit nové heslo');
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// POST /zajemce/nove-heslo { t, heslo } → { zid }
serviceRouter.post('/zajemce/nove-heslo', async (req, res, next) => {
  try {
    let p; try { p = overToken(req.body && req.body.t, 'heslo'); } catch (e) { return res.status(400).json({ error: 'Odkaz vypršel nebo je neplatný. Požádejte o nový.' }); }
    const heslo = String((req.body && req.body.heslo) || ''); if (heslo.length < 8 || heslo.length > 200) return res.status(400).json({ error: 'Heslo musí mít alespoň 8 znaků.' });
    const l = await nactiZaj(), z = l.find((x) => x.id === p.zid);
    if (!z || String(z.heslo || '').slice(0, 12) !== p.pv) return res.status(400).json({ error: 'Odkaz už byl použitý. Požádejte o nový.' });
    z.heslo = hashHeslo(heslo); z.overeno = true; await ulozZaj(l);
    res.json({ ok: true, zid: z.id });
  } catch (e) { next(e); }
});
// GET /zajemce/:zid → data pro čekárnu
serviceRouter.get('/zajemce/:zid', async (req, res, next) => {
  try {
    const z = (await nactiZaj()).find((x) => x.id === req.params.zid && x.overeno);
    if (!z) return res.status(404).json({ error: 'Účet nenalezen' });
    const o = await nacti();
    // Souhrn rezervací do aktuální emise + posledních 10 (jen křestní jméno a iniciála příjmení)
    const vsichni = await nactiZaj(), em = o.emise.find((x) => x.id === o.cekarna.emise_id) || o.emise[0] || {};
    const rez = vsichni.filter((x) => x.overeno && x.rezervace && x.rezervace.pocet > 0);
    const castka = (r) => Math.round((r.pocet || 0) * (r.cena || em.cena || 0));
    const souhrn = { emise: em.nazev || '', cena: em.cena || 0, pocet_emise: em.pocet || 0,
      pocet_akcii: rez.reduce((a, x) => a + x.rezervace.pocet, 0), castka: rez.reduce((a, x) => a + castka(x.rezervace), 0), zajemcu: rez.length,
      posledni: rez.slice().sort((a, b) => String(b.rezervace.kdy).localeCompare(String(a.rezervace.kdy))).slice(0, 10)
        .map((x) => ({ jmeno: (x.jmeno || '').trim().split(/\s+/)[0] + ' ' + ((x.prijmeni || '').trim().charAt(0) ? (x.prijmeni || '').trim().charAt(0) + '.' : ''), pocet: x.rezervace.pocet, castka: castka(x.rezervace), kdy: x.rezervace.kdy, ja: x.id === z.id })) };
    res.json({ zajemce: zajVerejne(z), cekarna: o.cekarna, rezervace_souhrn: souhrn, emise: o.emise, akcie: o.akcie, investice: o.investice, spolecnost: o.spolecnost, podpora: o.podpora,
      oznameni: o.oznameni.filter((x) => x.pro === 'verejne'), dokumenty: o.dokumenty.filter((x) => x.pro === 'verejne') });
  } catch (e) { next(e); }
});
// POST /zajemce/:zid/rezervace { pocet, poznamka } — nezávazná rezervace akcií
serviceRouter.post('/zajemce/:zid/rezervace', async (req, res, next) => {
  try {
    const o = await nacti(), c = o.cekarna;
    if (!c.rezervace_zapnuta) return res.status(400).json({ error: 'Rezervace teď nejsou otevřené.' });
    const l = await nactiZaj(), z = l.find((x) => x.id === req.params.zid && x.overeno);
    if (!z) return res.status(404).json({ error: 'Účet nenalezen' });
    const pocet = cislo(req.body && req.body.pocet);
    const max = c.max_akcii || 1000000;
    if (pocet < c.min_akcii || pocet > max) return res.status(400).json({ error: c.max_akcii ? `Zadejte počet akcií od ${c.min_akcii} do ${c.max_akcii}.` : `Zadejte počet akcií (alespoň ${c.min_akcii}).` });
    if (!(req.body && (req.body.souhlas === true || req.body.souhlas === '1'))) return res.status(400).json({ error: 'Potvrďte prosím, že rezervace je nezávazná a že jste se seznámili s riziky.' });
    const em = o.emise.find((x) => x.id === c.emise_id) || o.emise[0] || {};
    z.rezervace = { pocet, cena: em.cena || 0, emise: em.nazev || '', poznamka: s(req.body.poznamka, 500), kdy: new Date().toISOString() };
    if (z.stav === 'registrovan') z.stav = 'rezervace';
    await ulozZaj(l);
    const castka = Math.round(pocet * (em.cena || 0)).toLocaleString('cs-CZ');
    upozorniSpolecnost('Nezávazná rezervace akcií: ' + z.jmeno + ' ' + z.prijmeni + ' (' + pocet + ' ks)', `Zájemce si v investorské zóně nezávazně rezervoval akcie.\n\nJméno: ${z.jmeno} ${z.prijmeni}\nE-mail: ${z.email}\nEmise: ${em.nazev || '—'}\nPočet akcií: ${pocet}\nOrientačně: ${castka} Kč\nPoznámka: ${z.rezervace.poznamka || '—'}\n\nDalší krok: ověření totožnosti (HolyOS → Elvios Corp → Zájemci).`, z.email);
    posliMail(z.email, 'Vaše nezávazná rezervace akcií — Elvios Corp a.s.', `Dobrý den, ${z.jmeno},\n\nevidujeme vaši nezávaznou rezervaci: ${pocet} akcií (${em.nazev || 'připravovaná emise'}), orientačně ${castka} Kč.\n\nRezervace je nezávazný projev zájmu, nejde o úpis akcií, a nezaručuje přidělení akcií. Po spuštění plateb získá akcie ten, kdo dříve zaplatí — do vyčerpání emise; poté je možný nákup v následující emisi za její (vyšší) cenu. Před spuštěním plateb vás budeme kontaktovat kvůli ověření totožnosti a potvrzení podmínek.`, PUBLIC_URL() + '/zona', 'Otevřít investorskou zónu');
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// POST /zajemce/:zid/overeni { zpusob, telefon, kdy_volat } — žádost o ověření totožnosti (doklady se přes web neposílají)
serviceRouter.post('/zajemce/:zid/overeni', async (req, res, next) => {
  try {
    const l = await nactiZaj(), z = l.find((x) => x.id === req.params.zid && x.overeno);
    if (!z) return res.status(404).json({ error: 'Účet nenalezen' });
    const b = req.body || {}, zpusob = ['bankid', 'video', 'osobne'].includes(b.zpusob) ? b.zpusob : 'bankid', telefon = s(b.telefon, 40);
    if (!/\d{6,}/.test(telefon.replace(/\D/g, ''))) return res.status(400).json({ error: 'Zadejte prosím telefon pro domluvu.' });
    const novy = !z.overeni_zadost;
    z.overeni_zadost = { zpusob, telefon, kdy_volat: s(b.kdy_volat, 120), kdy: new Date().toISOString() };
    await ulozZaj(l);
    upozorniSpolecnost((novy ? 'Žádost o ověření totožnosti: ' : 'Změna žádosti o ověření: ') + z.jmeno + ' ' + z.prijmeni, `Zájemce žádá o ověření totožnosti.\n\nJméno: ${z.jmeno} ${z.prijmeni}\nE-mail: ${z.email}\nTelefon: ${telefon}\nZpůsob: ${({ bankid: 'Bankovní identita (BankID)', video: 'Videohovor', osobne: 'Osobní schůzka' })[zpusob]}\nKdy volat: ${z.overeni_zadost.kdy_volat || '—'}\nRezervace: ${z.rezervace ? z.rezervace.pocet + ' akcií' : '—'}\n\nPo ověření přepněte stav v HolyOS → Elvios Corp → Zájemci na „Ověřená totožnost".`, z.email);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// POST /zajemce/:zid/zmena-hesla { stare, nove }
serviceRouter.post('/zajemce/:zid/zmena-hesla', async (req, res, next) => {
  try {
    const l = await nactiZaj(), z = l.find((x) => x.id === req.params.zid && x.overeno);
    if (!z) return res.status(404).json({ error: 'Účet nenalezen' });
    if (!overHeslo(String((req.body && req.body.stare) || ''), z.heslo)) return res.status(400).json({ error: 'Současné heslo nesouhlasí.' });
    const n = String((req.body && req.body.nove) || ''); if (n.length < 8 || n.length > 200) return res.status(400).json({ error: 'Nové heslo musí mít alespoň 8 znaků.' });
    z.heslo = hashHeslo(n); await ulozZaj(l); res.json({ ok: true });
  } catch (e) { next(e); }
});
// POST /zajemce/:zid/profil { info } — souhlas se zasíláním informací
serviceRouter.post('/zajemce/:zid/profil', async (req, res, next) => {
  try {
    const l = await nactiZaj(), z = l.find((x) => x.id === req.params.zid && x.overeno);
    if (!z) return res.status(404).json({ error: 'Účet nenalezen' });
    z.info = req.body && (req.body.info === true || req.body.info === '1'); await ulozZaj(l); res.json({ ok: true });
  } catch (e) { next(e); }
});
// POST /zajemce/:zid/zrusit — zrušení účtu (výmaz údajů)
serviceRouter.post('/zajemce/:zid/zrusit', async (req, res, next) => {
  try {
    const l = await nactiZaj(), i = l.findIndex((x) => x.id === req.params.zid);
    if (i < 0) return res.status(404).json({ error: 'Účet nenalezen' });
    const z = l[i]; l.splice(i, 1); await ulozZaj(l);
    upozorniSpolecnost('Zájemce zrušil účet: ' + z.jmeno + ' ' + z.prijmeni, `Zájemce ${z.jmeno} ${z.prijmeni} (${z.email}) zrušil svůj účet v investorské zóně. Jeho údaje byly z evidence zájemců odstraněny.`);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ══ Nabídky lokalit z formuláře na webu ═════════════════════════════════════
const KEY_LOK = 'elvios_lokality';
async function nactiLok() { const v = await settings.getSetting(KEY_LOK, { type: 'json', defaultValue: [] }).catch(() => []); return Array.isArray(v) ? v : []; }
const ulozLok = (l) => settings.setSetting(KEY_LOK, l.slice(-3000), { type: 'json', scope: 'elvios', description: 'Elvios Corp a.s. — nabídky lokalit z webu' });
const NAZ = { venkovni: 'Venkovní', vnitrni: 'Vnitřní', oboji: 'Obojí', prodej: 'Prodej', pronajem: 'Pronájem', pozemek: 'Pozemek', objekt: 'Komerční objekt', prostor: 'Prostor v objektu' };
serviceRouter.post('/poptavka/lokalita', async (req, res, next) => {
  try {
    const b = req.body || {}, email = s(b.email, 160).toLowerCase();
    const typy = pole(b.typy).filter((t) => ['pozemek', 'objekt', 'prostor'].includes(t));
    const x = { id: nid('l'), kdy: new Date().toISOString(), stav: 'nova', typy, typ_prostoru: ['venkovni', 'vnitrni', 'oboji'].includes(b.typ_prostoru) ? b.typ_prostoru : '',
      typ_nabidky: b.typ_nabidky === 'pronajem' ? 'pronajem' : 'prodej', pocet_mist: s(b.pocet_mist, 30), adresa: s(b.adresa, 300), cena: s(b.cena, 120),
      jmeno: s(b.jmeno, 120), email, telefon: s(b.telefon, 40), fotky: [], poznamka: '' };
    if (!x.adresa || !x.jmeno || (!typy.length && !x.typ_prostoru)) return res.status(400).json({ error: 'Vyplňte prosím všechna povinná pole.' });
    if (!emailOk(email)) return res.status(400).json({ error: 'Zadejte platný e-mail.' });
    if (omez('lok:' + email, 5, 3600e3) || omez('lok:ip:' + s(b.ip, 60), 10, 3600e3)) return res.status(429).json({ error: 'Příliš mnoho nabídek za krátkou dobu. Zkuste to prosím později.' });
    for (const f of pole(b.fotky).slice(0, 6)) {
      const m = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/.exec(String(f && f.data || ''));
      if (!m || m[2].length > 11.5e6) continue;
      const id = nid('f'); await settings.setSetting(SOUBOR(id), { jmeno: s(f.jmeno, 200) || 'foto.jpg', typ: m[1], data: m[2] }, { type: 'json', scope: 'elvios', description: 'Elvios — fotka nabízené lokality' });
      x.fotky.push({ id, jmeno: s(f.jmeno, 200) || 'foto.jpg', velikost: Math.round(m[2].length * 0.75) });
    }
    const l = await nactiLok(); l.push(x); await ulozLok(l);
    upozorniSpolecnost('Nabídka lokality: ' + x.adresa, `Přes web elvios-corp.com přišla nabídka nemovitosti / lokality.\n\nTyp: ${x.typy.length ? x.typy.map((t) => NAZ[t]).join(', ') : NAZ[x.typ_prostoru]}\nForma: ${NAZ[x.typ_nabidky]}\n${x.pocet_mist ? 'Počet míst: ' + x.pocet_mist + '\n' : ''}Adresa: ${x.adresa}\nCena: ${x.cena || 'neuvedena'}\n\nKontakt: ${x.jmeno}, ${x.email}${x.telefon ? ', ' + x.telefon : ''}\nPřílohy: ${x.fotky.length}\n\nDetail a fotky: HolyOS → Soukromé → Elvios Corp → Lokality.`, x.email);
    posliMail(x.email, 'Děkujeme za nabídku lokality — Elvios Corp a.s.', `Dobrý den,\n\nděkujeme za nabídku lokality (${x.adresa}). Prověříme ji a ozveme se vám.`, '', '');
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── Administrace: zájemci a lokality ──
adminRouter.get('/zajemci', async (req, res, next) => { try { res.set('Cache-Control', 'no-store').json({ zajemci: (await nactiZaj()).map((z) => Object.assign(zajVerejne(z), { overeno: !!z.overeno, poznamka: z.poznamka || '' })), stavy: STAVY_ZAJ }); } catch (e) { next(e); } });
adminRouter.put('/zajemci/:id', async (req, res, next) => {
  try { const l = await nactiZaj(), z = l.find((x) => x.id === req.params.id); if (!z) return res.status(404).json({ error: 'Nenalezeno' });
    if (STAVY_ZAJ.includes(req.body && req.body.stav)) z.stav = req.body.stav;
    if (req.body && 'poznamka' in req.body) z.poznamka = s(req.body.poznamka, 2000);
    await ulozZaj(l); res.json({ ok: true }); } catch (e) { next(e); }
});
adminRouter.delete('/zajemci/:id', async (req, res, next) => { try { const l = await nactiZaj(); const i = l.findIndex((x) => x.id === req.params.id); if (i < 0) return res.status(404).json({ error: 'Nenalezeno' }); l.splice(i, 1); await ulozZaj(l); res.json({ ok: true }); } catch (e) { next(e); } });
adminRouter.get('/lokality', async (req, res, next) => { try { res.set('Cache-Control', 'no-store').json({ lokality: (await nactiLok()).slice().reverse() }); } catch (e) { next(e); } });
adminRouter.put('/lokality/:id', async (req, res, next) => {
  try { const l = await nactiLok(), x = l.find((y) => y.id === req.params.id); if (!x) return res.status(404).json({ error: 'Nenalezeno' });
    if (['nova', 'resi_se', 'zajimava', 'odmitnuta', 'uzavrena'].includes(req.body && req.body.stav)) x.stav = req.body.stav;
    if (req.body && 'poznamka' in req.body) x.poznamka = s(req.body.poznamka, 2000);
    await ulozLok(l); res.json({ ok: true }); } catch (e) { next(e); }
});
adminRouter.get('/lokality/foto/:fid', async (req, res, next) => {
  try { const f = await settings.getSetting(SOUBOR(s(req.params.fid, 40)), { type: 'json', defaultValue: null }).catch(() => null);
    if (!f || !f.data) return res.status(404).end(); res.set('Content-Type', f.typ || 'image/jpeg').set('Cache-Control', 'private, max-age=3600').send(Buffer.from(f.data, 'base64')); } catch (e) { next(e); }
});

// ── Statistiky webu ──────────────────────────────────────────────────────
// Server webu posílá dávky zobrazení stránek (apps/elvios/statistika.js), administrace z nich skládá přehled.
serviceRouter.post('/stat', async (req, res, next) => {
  try {
    const { prisma } = require('../config/database');
    const data = pole((req.body || {}).zobrazeni).slice(0, 500).map((z) => ({
      at: new Date(z.at), path: s(z.path, 200) || '/', lang: z.lang === 'en' ? 'en' : 'cs', ref_host: s(z.ref_host, 120) || null,
      utm_source: s(z.utm_source, 80) || null, utm_medium: s(z.utm_medium, 80) || null, utm_campaign: s(z.utm_campaign, 80) || null,
      device: ['mobil', 'tablet', 'desktop'].includes(z.device) ? z.device : 'desktop', browser: s(z.browser, 20) || 'jiný', os: s(z.os, 20) || 'jiný',
      visitor: s(z.visitor, 20) || 'x', role: ['anonym', 'zajemce', 'akcionar'].includes(z.role) ? z.role : 'anonym',
      status: Number.isInteger(z.status) ? z.status : 200, is_bot: !!z.is_bot,
    })).filter((z) => !isNaN(z.at.getTime()) && z.at.getTime() < Date.now() + 3600e3);
    if (data.length) await prisma.elviosPageview.createMany({ data });
    // údržba: starší než 400 dní se maže (občas, ne při každé dávce)
    if (Math.random() < 0.01) await prisma.elviosPageview.deleteMany({ where: { at: { lt: new Date(Date.now() - 400 * 86400e3) } } }).catch(() => {});
    res.json({ ok: true });
  } catch (e) { next(e); }
});

const KANALY_HLEDANI = /(^|\.)(google|bing|seznam|duckduckgo|yahoo|ecosia|centrum|brave|yandex|baidu|startpage|qwant)\./i;
const KANALY_SOCIAL = /(facebook|instagram|linkedin|lnkd\.in|twitter|^t\.co$|^x\.com$|youtube|youtu\.be|tiktok|reddit|pinterest|whatsapp|messenger)/i;
function kanal(z) {
  const med = String(z.utm_medium || '').toLowerCase(), src = String(z.utm_source || '').toLowerCase();
  if (/mail/.test(med) || /mail|newsletter/.test(src)) return 'E-mail';
  if (/cpc|ppc|paid|ads/.test(med)) return 'Placená reklama';
  if (z.utm_source && /social|facebook|instagram|linkedin|twitter/.test(med + src)) return 'Sociální sítě';
  if (!z.ref_host) return z.utm_source ? 'Kampaň (UTM)' : 'Přímý vstup';
  if (KANALY_HLEDANI.test(z.ref_host + '.')) return 'Vyhledávače';
  if (KANALY_SOCIAL.test(z.ref_host)) return 'Sociální sítě';
  return 'Odkazy z jiných webů';
}
const praha = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' });
function cas(d) {
  const p = {}; praha.formatToParts(d).forEach((x) => { p[x.type] = x.value; });
  return { den: p.year + '-' + p.month + '-' + p.day, hod: parseInt(p.hour, 10), dow: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) };
}
const top = (m, n, klic) => Array.from(m.entries()).map(([k, v]) => Object.assign({ [klic || 'nazev']: k }, v)).sort((a, b) => (b.pocet || b.zobrazeni || 0) - (a.pocet || a.zobrazeni || 0)).slice(0, n);
const pridej = (m, k, f) => { const x = m.get(k) || {}; f(x); m.set(k, x); };

// Návštěvy (sessions): stejný návštěvník, mezera mezi zobrazeními do 30 minut
function slozNavstevy(rows) {
  const poVis = new Map();
  rows.forEach((r) => { (poVis.get(r.visitor) || poVis.set(r.visitor, []).get(r.visitor)).push(r); });
  const out = [];
  poVis.forEach((arr) => {
    arr.sort((a, b) => a.at - b.at);
    let cur = null;
    arr.forEach((r) => {
      if (!cur || r.at - cur.konec > 30 * 60e3) { cur = { visitor: r.visitor, start: r.at, konec: r.at, hits: [], prvni: r }; out.push(cur); }
      cur.konec = r.at; cur.hits.push(r);
    });
  });
  return out;
}
function souhrn(rows) {
  const nav = slozNavstevy(rows);
  const delsi = nav.filter((n) => n.hits.length > 1);
  return { zobrazeni: rows.length, navstevniku: new Set(rows.map((r) => r.visitor + '|' + cas(r.at).den)).size, navstev: nav.length,
    stranek_na_navstevu: nav.length ? Math.round(rows.length / nav.length * 100) / 100 : 0,
    mira_odchodu: nav.length ? Math.round(nav.filter((n) => n.hits.length === 1).length / nav.length * 1000) / 10 : 0,
    prumerna_doba_s: delsi.length ? Math.round(delsi.reduce((a, n) => a + (n.konec - n.start) / 1000, 0) / delsi.length) : 0 };
}

adminRouter.get('/statistiky', async (req, res, next) => {
  try {
    const { prisma } = require('../config/database');
    const dnu = [7, 30, 90, 365].includes(parseInt(req.query.dnu, 10)) ? parseInt(req.query.dnu, 10) : 30;
    const ted = new Date(), od = new Date(ted.getTime() - dnu * 86400e3), odPred = new Date(od.getTime() - dnu * 86400e3);
    const vse = await prisma.elviosPageview.findMany({ where: { at: { gte: odPred } }, orderBy: { at: 'asc' }, take: 400000 });
    const lide = vse.filter((r) => !r.is_bot), boti = vse.filter((r) => r.is_bot && r.at >= od);
    const ted_ = lide.filter((r) => r.at >= od), pred = lide.filter((r) => r.at < od);
    const nav = slozNavstevy(ted_);
    // časová řada po dnech (Praha)
    const dny = new Map();
    for (let i = dnu - 1; i >= 0; i--) dny.set(cas(new Date(ted.getTime() - i * 86400e3)).den, { zobrazeni: 0, navstevniku: new Set(), navstev: 0 });
    ted_.forEach((r) => { const c = cas(r.at); const d = dny.get(c.den); if (d) { d.zobrazeni++; d.navstevniku.add(r.visitor); } });
    nav.forEach((n) => { const d = dny.get(cas(n.start).den); if (d) d.navstev++; });
    const rada = Array.from(dny.entries()).map(([den, d]) => ({ den, zobrazeni: d.zobrazeni, navstevniku: d.navstevniku.size, navstev: d.navstev }));
    // stránky
    const stranky = new Map(), vstupni = new Map(), vystupni = new Map();
    ted_.forEach((r) => pridej(stranky, r.path, (x) => { x.zobrazeni = (x.zobrazeni || 0) + 1; (x.v = x.v || new Set()).add(r.visitor); }));
    nav.forEach((n) => {
      pridej(vstupni, n.hits[0].path, (x) => { x.pocet = (x.pocet || 0) + 1; if (n.hits.length === 1) x.odchody = (x.odchody || 0) + 1; });
      pridej(vystupni, n.hits[n.hits.length - 1].path, (x) => { x.pocet = (x.pocet || 0) + 1; });
    });
    const topStranky = top(stranky, 25, 'cesta').map((x) => ({ cesta: x.cesta, zobrazeni: x.zobrazeni, navstevniku: x.v.size }));
    // zdroje
    const kan = new Map(), ref = new Map(), camp = new Map();
    nav.forEach((n) => {
      const f = n.prvni; pridej(kan, kanal(f), (x) => { x.pocet = (x.pocet || 0) + 1; });
      if (f.ref_host) pridej(ref, f.ref_host, (x) => { x.pocet = (x.pocet || 0) + 1; });
      if (f.utm_source || f.utm_campaign) pridej(camp, [f.utm_source || '—', f.utm_medium || '—', f.utm_campaign || '—'].join(' / '), (x) => { x.pocet = (x.pocet || 0) + 1; });
    });
    // rozdělení (podle návštěv)
    const roz = (fn) => { const m = new Map(); nav.forEach((n) => pridej(m, fn(n.prvni), (x) => { x.pocet = (x.pocet || 0) + 1; })); return top(m, 12); };
    // kdy chodí (den v týdnu × hodina)
    const mapa = Array.from({ length: 7 }, () => Array(24).fill(0));
    ted_.forEach((r) => { const c = cas(r.at); if (c.dow >= 0) mapa[c.dow][c.hod]++; });
    // konverze: kolik návštěv došlo na klíčové stránky + skutečné počty z evidence
    const cil = [['/registrace', 'Otevřeli registraci'], ['/investor', 'Otevřeli přihlášení investora'], ['/zona', 'Dostali se do čekárny (/zona)'], ['/akcionar', 'Akcionářský účet'], ['/kontakt', 'Kontakt / nabídka lokality'], ['/investori', 'Stránka Pro investory']];
    const konverze = cil.map(([c, n]) => ({ nazev: n, cesta: c, navstev: nav.filter((v) => v.hits.some((h) => h.path === c || h.path === '/en' + c || h.path.startsWith(c + '/'))).length }));
    const zaj = (await nactiZaj()).filter((z) => z.vytvoreno && new Date(z.vytvoreno) >= od).length;
    const lok = (await nactiLok()).filter((x) => x.kdy && new Date(x.kdy) >= od).length;
    res.set('Cache-Control', 'no-store').json({
      dnu, od: od.toISOString(), souhrn: souhrn(ted_), predchozi: souhrn(pred), boti: boti.length,
      rada, stranky: topStranky, vstupni: top(vstupni, 12, 'cesta'), vystupni: top(vystupni, 12, 'cesta'),
      kanaly: top(kan, 10), reference: top(ref, 15, 'web'), kampane: top(camp, 15), zarizeni: roz((f) => f.device), prohlizece: roz((f) => f.browser), systemy: roz((f) => f.os),
      jazyky: roz((f) => (f.lang === 'en' ? 'Angličtina (/en)' : 'Čeština')), role: roz((f) => ({ anonym: 'Anonymní návštěvník', zajemce: 'Registrovaný zájemce', akcionar: 'Akcionář' }[f.role] || f.role)),
      mapa, konverze, nove_registrace: zaj, nove_lokality: lok,
      od_zaznamu: vse.length ? vse[0].at : null,
    });
  } catch (e) { next(e); }
});

module.exports = { adminRouter, serviceRouter, nacti, VYCHOZI };
