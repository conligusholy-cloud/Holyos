// HolyOS — Právník AI: hlavní právní agent + tým expertních agentů
// =============================================================================
// Postup případu (průvodce):
//   1. POST /pripady                 zadání případu
//   2. POST /pripady/:id/rozbor      hlavní agent určí problematiku a navrhne profily expertů
//   3. POST /pripady/:id/tym         vybrané/upravené experty uloží do knihovny a sestaví tým
//   4. POST /pripady/:id/kolo        každý expert se ptá, upozorní na rizika, doporučí
//      POST /pripady/:id/odpoved     odpovědi uživatele (další kolo navazuje)
//   5. POST /pripady/:id/souhrn      hlavní agent shrne rizika, doporučení a další kroky
// Přístup: jen přihlášení s oprávněním do sekce Soukromé (bs2Allowed).
// AI není advokát — každý agent to má v promptu a UI to ukazuje.

const express = require('express');
const multer = require('multer');
const router = express.Router();
const Anthropic = require('@anthropic-ai/sdk');
const { prisma } = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const { messagesCreate, humanizeAiError } = require('../services/anthropic-retry');

router.use(express.json({ limit: '1mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 10 } });
router.use(requireAuth);
router.use(async (req, res, next) => {
  try { if (await require('./auth.routes').bs2Allowed(req.user)) return next(); } catch (e) { /* bez přístupu */ }
  res.status(403).json({ error: 'Nemáte přístup k Právníkovi AI.' });
});

const MODEL = process.env.PRAVNIK_MODEL || 'claude-sonnet-4-6';
const MAX_TYM = 8;
const MAX_VLAKNO_ZNAKU = 24000;

const UPOZORNENI = 'Jsi AI asistent, ne advokát: nikdy netvrď, že tvé závěry jsou závazné právní služby. '
  + 'U kroků s vysokým dopadem (zápis do rejstříku, smlouvy, daně, spory) výslovně uveď, kdy je nutný advokát, notář nebo daňový poradce. '
  + 'Vycházíš z českého práva (a práva EU, pokud je relevantní). Pokud si nejsi jistý zněním předpisu nebo judikaturou, řekni to a neuváděj vymyšlená čísla paragrafů ani rozhodnutí.';

const HLAVNI_PROMPT = 'Jsi hlavní právní agent (koordinátor) v systému Právník AI pro českou firmu Best Series s.r.o. '
  + 'Tvým úkolem není případ vyřešit sám, ale: (1) přesně identifikovat právní problematiku, (2) rozložit ji na samostatné oblasti, '
  + '(3) pro každou oblast navrhnout profil specializovaného agenta-experta včetně kvalitního systémového promptu, '
  + '(4) později z výstupů expertů sestavit celkové shrnutí. Piš česky, věcně, bez vaty. ' + UPOZORNENI;

function client() {
  if (!process.env.ANTHROPIC_API_KEY) throw Object.assign(new Error('Chybí ANTHROPIC_API_KEY.'), { status: 500 });
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
}

// Oprava useknutého JSONu: ořízne za poslední uzavřenou položku a doplní chybějící závorky
function opravUseknuty(t) {
  const zas = []; let vRetezci = false, esc = false, snap = null;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (vRetezci) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') vRetezci = false; continue; }
    if (ch === '"') vRetezci = true;
    else if (ch === '{' || ch === '[') zas.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') { zas.pop(); snap = { i: i + 1, zas: zas.slice() }; }
  }
  if (!snap) return null;
  return t.slice(0, snap.i).replace(/,\s*$/, '') + snap.zas.reverse().join('');
}
function extractJson(text) {
  const s = String(text || '');
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const zacatek = s.indexOf('{');
  const kandidati = [fence && fence[1], s.slice(zacatek, s.lastIndexOf('}') + 1)];
  for (const k of kandidati) {
    if (!k) continue;
    try { return JSON.parse(k); } catch (e) { /* zkus další */ }
  }
  // useknutá odpověď (došel limit tokenů) — zachránit, co je celé
  if (zacatek >= 0) {
    const opr = opravUseknuty(s.slice(zacatek));
    if (opr) { try { return JSON.parse(opr); } catch (e) { /* nic */ } }
  }
  return null;
}

async function zavolej(system, user, maxTokens) {
  const resp = await messagesCreate(client(), {
    model: MODEL, max_tokens: maxTokens || 4000, system,
    messages: [{ role: 'user', content: user }],
  }, { label: 'pravnik-ai' });
  return (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const pole = (v, max, n) => (Array.isArray(v) ? v : []).map((x) => str(typeof x === 'string' ? x : (x && x.text) || '', max)).filter(Boolean).slice(0, n);
const kdo = (req) => str((req.user && (req.user.username || (req.user.person && (req.user.person.first_name + ' ' + req.user.person.last_name)))) || '', 120);

// Vlákno jako čitelný text pro další volání AI (od nejnovějšího se krátí starší část)
function vlaknoText(vlakno) {
  const radky = (vlakno || []).map((m) => {
    if (m.role === 'user') return 'UŽIVATEL: ' + m.text;
    const hlava = (m.role === 'hlavni' ? 'HLAVNÍ AGENT' : 'EXPERT ' + (m.agent || '')) + ':';
    const d = m.data || {};
    const casti = [];
    if (d.otazky && d.otazky.length) casti.push('Otázky: ' + d.otazky.join(' | '));
    if (d.rizika && d.rizika.length) casti.push('Rizika: ' + d.rizika.map((r) => '[' + r.zavaznost + '] ' + r.text + (r.reseni ? ' → řešení: ' + r.reseni : '')).join(' | '));
    if (d.doporuceni && d.doporuceni.length) casti.push('Doporučení: ' + d.doporuceni.join(' | '));
    if (d.odpoved_na_dotaz) casti.push('Odpověď na dotaz uživatele: ' + d.odpoved_na_dotaz);
    if (d.zduvodneni) casti.push('Posouzení týmu: ' + d.zduvodneni);
    if (d.navrhy && d.navrhy.length) casti.push('Navrhuje doplnit experty: ' + d.navrhy.map((n) => n.nazev).join(' | '));
    if (d.poznamka) casti.push(d.poznamka);
    return hlava + ' ' + (casti.join(' ') || m.text || '');
  });
  let t = radky.join('\n\n');
  if (t.length > MAX_VLAKNO_ZNAKU) t = '…(starší část vlákna zkrácena)…\n' + t.slice(-MAX_VLAKNO_ZNAKU);
  return t;
}


// Zaměření, které zadal uživatel: experti i souhrn řeší jen tuto část případu
function zamereniText(c) {
  const z = (c.plan && c.plan.zamereni) || {};
  return z.text ? '\n\n!!! ZAMĚŘENÍ OD UŽIVATELE (má přednost před vším ostatním): ' + z.text
    + '\nŘeš POUZE tuto část. Rizika, otázky a doporučení mimo ni vynech (nanejvýš je zmiň jednou větou v poznámce).' : '';
}

// Vstup pro experta: zadání, podklady, rozbor, dosavadní průběh a instrukce k odpovědi
function agentVstup(c, vlakno) {
  const plan = c.plan || {};
  const kontext = 'ZADÁNÍ PŘÍPADU:\n' + c.zadani + dokumentyText(c)
    + (plan.shrnuti ? '\n\nROZBOR HLAVNÍHO AGENTA:\n' + plan.shrnuti : '')
    + zamereniText(c)
    + '\n\nDOSAVADNÍ PRŮBĚH (otázky expertů, odpovědi uživatele):\n' + (vlaknoText(vlakno) || '(zatím nic)');
  const instrukce = '\n\nTvůj úkol: posuď případ výhradně z pohledu své oblasti. Neopakuj, co už zaznělo, navazuj na odpovědi uživatele. '
    + 'Ptej se jen na to, co opravdu potřebuješ (max 5 otázek, konkrétních, každá max 2 věty). Rizika hodnoť nizka/stredni/vysoka (max 7 rizik, každé max 3 věty) a ke každému napiš konkrétní doporučené řešení (co udělat, kdo, max 2 věty). Buď stručný a věcný. '
    + 'Doporučení musí být proveditelná. Pokud je něco mimo tvou oblast, jen to krátce označ v poznámce a řekni, který expert to má řešit. '
    + 'Pokud v průběhu najdeš "OTÁZKA UŽIVATELE", kterou neřešil nikdo jiný a spadá do tvé oblasti, odpověz na ni v poli odpoved_na_dotaz (jinak nech prázdný řetězec).\n'
    + 'Vrať POUZE JSON: {"otazky":["…"],"rizika":[{"text":"…","zavaznost":"nizka|stredni|vysoka","reseni":"doporučené řešení"}],"doporuceni":["…"],"odpoved_na_dotaz":"odpověď na vlastní dotaz uživatele nebo prázdný řetězec","poznamka":"krátká poznámka nebo prázdný řetězec"}';
  return kontext + instrukce;
}
async function spustAgenta(a, vstup) {
  try {
    const text = await zavolej(a.system_prompt + '\n\n' + UPOZORNENI, vstup, 7000);
    const d = extractJson(text);
    if (!d) return { agent: a, data: null, text: str(text, 4000) };
    return { agent: a, data: {
      otazky: pole(d.otazky, 600, 6),
      rizika: (Array.isArray(d.rizika) ? d.rizika : []).slice(0, 10).map((r) => ({
        text: str(r && (r.text || r), 800), zavaznost: ['nizka', 'stredni', 'vysoka'].includes(r && r.zavaznost) ? r.zavaznost : 'stredni', reseni: str(r && r.reseni, 600) })).filter((r) => r.text),
      doporuceni: pole(d.doporuceni, 800, 10), odpoved_na_dotaz: str(d.odpoved_na_dotaz, 3000), poznamka: str(d.poznamka, 1200),
    } };
  } catch (e) { return { agent: a, chyba: humanizeAiError(e) }; }
}
const zpravaExperta = (v, at) => ({ role: 'agent', agent_id: v.agent.id, agent: v.agent.nazev, at,
  data: v.data || null, text: v.chyba ? 'Chyba: ' + v.chyba : (v.data ? '' : v.text) });

function pripad(c) {
  return { id: c.id, nazev: c.nazev, zadani: c.zadani, stav: c.stav, plan: c.plan || null, tym: c.tym || [],
    vlakno: c.vlakno || [], souhrn: c.souhrn || null,
    dokumenty: (c.dokumenty || []).map((d) => ({ id: d.id, nazev: d.nazev, typ: d.typ, znaku: d.znaku, at: d.at, prazdny: !d.text })), created_at: c.created_at, updated_at: c.updated_at };
}
async function nacti(id) {
  const c = await prisma.legalCase.findUnique({ where: { id } });
  return c;
}
const idParam = (req) => parseInt(req.params.id, 10);
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); }
  catch (e) {
    console.error('[pravnik-ai]', req.method, req.originalUrl, e && (e.stack || e.message || e));
    if (e && (e.status || e.statusCode)) return res.status(200).json({ ok: false, error: humanizeAiError(e) });
    next(e);
  }
};

// ─── Knihovna agentů ─────────────────────────────────────────────────────────
router.get('/agenti', wrap(async (req, res) => {
  const rows = await prisma.legalAgent.findMany({ where: { active: true }, orderBy: { updated_at: 'desc' } });
  res.json({ ok: true, agenti: rows });
}));
router.put('/agenti/:id', wrap(async (req, res) => {
  const id = idParam(req), b = req.body || {};
  const data = {};
  if (b.nazev !== undefined) data.nazev = str(b.nazev, 160);
  if (b.obor !== undefined) data.obor = str(b.obor, 200);
  if (b.popis !== undefined) data.popis = str(b.popis, 2000);
  if (b.system_prompt !== undefined) data.system_prompt = str(b.system_prompt, 12000);
  if (data.nazev === '' || data.system_prompt === '') return res.status(400).json({ error: 'Název a prompt nesmí být prázdné.' });
  const a = await prisma.legalAgent.update({ where: { id }, data });
  res.json({ ok: true, agent: a });
}));
router.delete('/agenti/:id', wrap(async (req, res) => {
  await prisma.legalAgent.update({ where: { id: idParam(req) }, data: { active: false } });
  res.json({ ok: true });
}));

// ─── Případy ─────────────────────────────────────────────────────────────────
router.get('/pripady', wrap(async (req, res) => {
  const rows = await prisma.legalCase.findMany({ orderBy: { updated_at: 'desc' }, select: { id: true, nazev: true, stav: true, updated_at: true, created_at: true } });
  res.json({ ok: true, pripady: rows });
}));
router.post('/pripady', wrap(async (req, res) => {
  const b = req.body || {};
  const zadani = str(b.zadani, 12000);
  if (zadani.length < 10) return res.status(400).json({ error: 'Popište případ alespoň několika větami.' });
  const nazev = str(b.nazev, 200) || zadani.slice(0, 80);
  const c = await prisma.legalCase.create({ data: { nazev, zadani, stav: 'zadano', vlakno: [], tym: [], created_by: kdo(req) } });
  res.status(201).json({ ok: true, pripad: pripad(c) });
}));
router.get('/pripady/:id', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  res.json({ ok: true, pripad: pripad(c) });
}));
router.delete('/pripady/:id', wrap(async (req, res) => {
  await prisma.legalCase.delete({ where: { id: idParam(req) } });
  res.json({ ok: true });
}));


// ─── Podklady (dokumenty) ────────────────────────────────────────────────────
const DOK_ZNAKU_MAX = 120000;      // kolik textu z jednoho souboru uložíme
const DOK_ROZPOCET = 70000;        // kolik textu podkladů se vejde do jednoho volání AI
async function textZeSouboru(f) {
  const nazev = f.originalname || 'soubor';
  const mime = String(f.mimetype || '').toLowerCase();
  if (mime === 'application/pdf' || /\.pdf$/i.test(nazev)) {
    const r = await require('pdf-parse')(f.buffer);
    return { typ: 'pdf', text: String(r.text || '').replace(/\u0000/g, '').trim() };
  }
  if (/wordprocessingml/.test(mime) || /\.docx$/i.test(nazev)) {
    const r = await require('mammoth').extractRawText({ buffer: f.buffer });
    return { typ: 'docx', text: String(r.value || '').trim() };
  }
  if (/^text\//.test(mime) || /\.(txt|md|csv|json|xml|html?)$/i.test(nazev)) return { typ: 'txt', text: f.buffer.toString('utf8').trim() };
  throw new Error('Nepodporovaný typ souboru. Nahrajte PDF, DOCX nebo textový soubor.');
}
// Podklady jako text do promptu; když se nevejdou, každý se poměrně zkrátí
function dokumentyText(c) {
  const dok = (c.dokumenty || []).filter((d) => d.text);
  if (!dok.length) return '';
  const celkem = dok.reduce((a, d) => a + d.text.length, 0);
  const pomer = celkem > DOK_ROZPOCET ? DOK_ROZPOCET / celkem : 1;
  return '\n\nNAHRANÉ PODKLADY (dokumenty od uživatele; vycházej z nich, cituj z nich, a pokud si něco protiřečí, upozorni na to):\n'
    + dok.map((d) => '=== ' + d.nazev + ' ===\n' + (pomer < 1 ? d.text.slice(0, Math.floor(d.text.length * pomer)) + '\n…(zkráceno)' : d.text)).join('\n\n');
}
router.post('/pripady/:id/dokumenty', upload.array('soubory', 10), wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  const soubory = req.files || [];
  if (!soubory.length) return res.status(400).json({ error: 'Vyberte alespoň jeden soubor.' });
  const nove = [], chyby = [];
  for (const f of soubory) {
    // multer posílá názvy v latin1 — vrátit na UTF-8 (háčky v názvech souborů)
    f.originalname = Buffer.from(f.originalname || 'soubor', 'latin1').toString('utf8');
    try {
      const t = await textZeSouboru(f);
      nove.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), nazev: str(f.originalname, 200), typ: t.typ,
        znaku: t.text.length, text: t.text.slice(0, DOK_ZNAKU_MAX), at: new Date().toISOString() });
      if (!t.text) chyby.push(f.originalname + ': soubor neobsahuje čitelný text (sken?). Nahrajte verzi s textem nebo text vložte do zadání.');
    } catch (e) { chyby.push(f.originalname + ': ' + e.message); }
  }
  const cerstvy = await nacti(c.id);
  const u = await prisma.legalCase.update({ where: { id: c.id }, data: { dokumenty: [...(cerstvy.dokumenty || []), ...nove] } });
  res.json({ ok: true, pripad: pripad(u), upozorneni: chyby });
}));
router.delete('/pripady/:id/dokumenty/:did', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  const u = await prisma.legalCase.update({ where: { id: c.id }, data: { dokumenty: (c.dokumenty || []).filter((d) => d.id !== req.params.did) } });
  res.json({ ok: true, pripad: pripad(u) });
}));


// Prompt experta napíše hlavní agent (prostý text); při selhání záložní prompt
async function napisPrompt(c, shrnuti, a, tymSeznam) {
  const kontext = 'PŘÍPAD:\n' + c.zadani + '\n\nROZBOR: ' + str(shrnuti, 3000)
    + '\n\nCELÝ TÝM (aby se oblasti nepřekrývaly):\n' + tymSeznam.map((x) => '- ' + x.nazev + ' — ' + x.obor).join('\n');
  let t = '';
  try {
    t = str(await zavolej(HLAVNI_PROMPT,
      kontext + '\n\nNapiš kompletní profesionální SYSTÉMOVÝ PROMPT pro experta „' + a.nazev + '" (oblast: ' + a.obor + '; úkol: ' + a.popis + '). '
      + 'Prompt piš ve druhé osobě ("Jsi…"), česky, konkrétně pro tento případ. Obsahuje: roli a rozsah odbornosti, jasné hranice (co patří jiným expertům), '
      + 'postup práce, jak se má ptát uživatele (konkrétní, ne obecné otázky), jak hodnotit rizika (nízké/střední/vysoké), '
      + 'kdy je nutný advokát/notář, zákaz vymýšlení paragrafů a judikatury. Vrať JEN text promptu, bez úvodu a bez komentáře.', 2500), 12000);
  } catch (e) { console.error('[pravnik-ai] prompt experta selhal:', a.nazev, e.message); }
  return t || ('Jsi expert na českém právu pro oblast: ' + a.obor + '. Úkol: ' + a.popis
    + '. Posuzuj případ výhradně z pohledu své oblasti, ptej se konkrétně na chybějící informace, hodnoť rizika (nízké/střední/vysoké) a uváděj, kdy je nutný advokát nebo notář. Nevymýšlej paragrafy.');
}

// ─── 1) Rozbor hlavním agentem ───────────────────────────────────────────────
router.post('/pripady/:id/rozbor', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  const knihovna = await prisma.legalAgent.findMany({ where: { active: true }, select: { id: true, nazev: true, obor: true } });
  const user = 'ZADÁNÍ PŘÍPADU:\n' + c.zadani + dokumentyText(c)
    + '\n\nUŽ EXISTUJÍCÍ EXPERTI V KNIHOVNĚ (pokud některý vyhovuje, uveď jeho id v "knihovna_id" a nevytvářej duplicitu):\n'
    + (knihovna.length ? knihovna.map((a) => '#' + a.id + ' ' + a.nazev + ' — ' + a.obor).join('\n') : '(zatím žádní)')
    + '\n\nVrať POUZE JSON v tomto tvaru:\n'
    + '{"problematika":"1–2 věty, co přesně se řeší",'
    + '"shrnuti":"stručný rozbor situace a hlavních právních otázek",'
    + '"oblasti":["právní oblasti, kterých se případ týká"],'
    + '"upresneni":["otázky na uživatele, bez kterých nejde rozbor dokončit (max 6)"],'
    + '"agenti":[{"nazev":"např. Expert na akciové společnosti – zakládání","obor":"přesná oblast","popis":"co bude řešit a proč je potřeba (1–2 věty)","knihovna_id":null}]}\n'
    + 'Navrhni 2 až ' + MAX_TYM + ' expertů, každý s jasně ohraničenou oblastí (žádné překryvy). Zatím NEPIŠ jejich prompty, jen název, obor a popis. Odpověz stručně.';
  // Krok 1: rozbor (malý JSON). Při nepoužitelné odpovědi jedno opakování.
  let plan = null;
  for (let pokus = 0; pokus < 2 && !(plan && Array.isArray(plan.agenti)); pokus++) {
    const text = await zavolej(HLAVNI_PROMPT, user, 6000);
    plan = extractJson(text);
    if (!(plan && Array.isArray(plan.agenti))) console.error('[pravnik-ai] rozbor: nepoužitelná odpověď (pokus ' + (pokus + 1) + '):', String(text).slice(0, 1500));
  }
  if (!plan || !Array.isArray(plan.agenti)) return res.json({ ok: false, error: 'Hlavní agent nevrátil použitelný rozbor. Zkuste to prosím znovu.' });
  plan.agenti = plan.agenti.slice(0, MAX_TYM).map((a) => ({
    nazev: str(a.nazev, 160), obor: str(a.obor, 200), popis: str(a.popis, 2000), system_prompt: '',
    knihovna_id: Number.isInteger(a.knihovna_id) && knihovna.some((k) => k.id === a.knihovna_id) ? a.knihovna_id : null,
  })).filter((a) => a.nazev);
  if (!plan.agenti.length) return res.json({ ok: false, error: 'Hlavní agent nenavrhl žádné experty. Zkuste to prosím znovu.' });
  // Krok 2: prompty expertů paralelně, jako prostý text (žádný JSON, nic se neořízne ani nerozbije)
  await Promise.all(plan.agenti.map(async (a) => { if (!a.knihovna_id) a.system_prompt = await napisPrompt(c, plan.shrnuti, a, plan.agenti); }));
  plan.problematika = str(plan.problematika, 1000); plan.shrnuti = str(plan.shrnuti, 4000);
  plan.oblasti = pole(plan.oblasti, 200, 12); plan.upresneni = pole(plan.upresneni, 500, 8);
  const u = await prisma.legalCase.update({ where: { id: c.id }, data: { plan, stav: 'rozbor' } });
  res.json({ ok: true, pripad: pripad(u) });
}));

// ─── 2) Sestavení týmu (uložení expertů do knihovny) ─────────────────────────
// body.agenti: [{ knihovna_id } | { nazev, obor, popis, system_prompt }]  (už případně upravené uživatelem)
router.post('/pripady/:id/tym', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  const vstup = Array.isArray((req.body || {}).agenti) ? req.body.agenti.slice(0, MAX_TYM) : [];
  if (!vstup.length) return res.status(400).json({ error: 'Vyberte alespoň jednoho experta.' });
  const ids = [];
  for (const a of vstup) {
    if (Number.isInteger(a.knihovna_id)) {
      const ex = await prisma.legalAgent.findUnique({ where: { id: a.knihovna_id } });
      if (ex && ex.active) { ids.push(ex.id); continue; }
    }
    const nazev = str(a.nazev, 160), prompt = str(a.system_prompt, 12000);
    if (!nazev || !prompt) continue;
    const vytvoreny = await prisma.legalAgent.create({ data: {
      nazev, obor: str(a.obor, 200) || nazev, popis: str(a.popis, 2000) || null, system_prompt: prompt,
      z_hlavniho: true, created_by: kdo(req) } });
    ids.push(vytvoreny.id);
  }
  if (!ids.length) return res.status(400).json({ error: 'Žádný z expertů nemá vyplněný název a prompt.' });
  const u = await prisma.legalCase.update({ where: { id: c.id }, data: { tym: ids, stav: 'tym' } });
  res.json({ ok: true, pripad: pripad(u) });
}));

// ─── 3) Kolo expertů: otázky, rizika, doporučení ─────────────────────────────
router.post('/pripady/:id/kolo', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  const tymIds = Array.isArray(c.tym) ? c.tym : [];
  if (!tymIds.length) return res.status(400).json({ error: 'Nejdřív sestavte tým.' });
  const vyber = ((c.plan && c.plan.zamereni && c.plan.zamereni.experti) || []).filter((x) => tymIds.includes(x));
  const agenti = await prisma.legalAgent.findMany({ where: { id: { in: vyber.length ? vyber : tymIds }, active: true } });
  const kontext = agentVstup(c, Array.isArray(c.vlakno) ? c.vlakno : []);
  const vysledky = await Promise.all(agenti.map((a) => spustAgenta(a, kontext)));
  const at = new Date().toISOString();
  const nove = vysledky.map((v) => zpravaExperta(v, at));
  // znovu načíst, ať se nepřepíše odpověď, kterou uživatel mezitím poslal
  const cerstvy = await nacti(c.id);
  const celeVlakno = [...(cerstvy.vlakno || []), ...nove];
  // Hlavní agent přehodnotí, jestli tým stačí (selhání nesmí shodit celé kolo)
  try {
    const t = await zavolej(HLAVNI_PROMPT,
      'ZADÁNÍ PŘÍPADU:\n' + c.zadani + dokumentyText(c) + '\n\nSOUČASNÝ TÝM:\n' + agenti.map((a) => '- ' + a.nazev + ' — ' + a.obor).join('\n')
      + '\n\nPRŮBĚH:\n' + vlaknoText(celeVlakno)
      + '\n\nPřehodnoť složení týmu po tomto kole: objevila se oblast, kterou žádný ze stávajících expertů nepokrývá (nebo ji zmiňují jen okrajově), ale je pro případ podstatná? '
      + 'Navrhuj jen skutečně potřebné nové experty (max 3), žádné duplicity se stávajícími. Vrať POUZE JSON: '
      + '{"tym_staci":true|false,"zduvodneni":"1–3 věty proč tým stačí / co chybí","navrhy":[{"nazev":"…","obor":"…","popis":"co bude řešit a proč","proc":"co v průběhu ukázalo, že je potřeba"}]}', 2000);
    const h = extractJson(t);
    if (h) celeVlakno.push({ role: 'hlavni', agent: 'Hlavní agent', at, data: {
      tym_staci: h.tym_staci !== false && !(Array.isArray(h.navrhy) && h.navrhy.length), zduvodneni: str(h.zduvodneni, 1500),
      navrhy: (Array.isArray(h.navrhy) ? h.navrhy : []).slice(0, 3).map((n) => ({ nazev: str(n.nazev, 160), obor: str(n.obor, 200), popis: str(n.popis, 1000), proc: str(n.proc, 600), pridan: false })).filter((n) => n.nazev) } });
  } catch (e) { console.error('[pravnik-ai] přehodnocení týmu selhalo:', e.message); }
  const u = await prisma.legalCase.update({ where: { id: c.id }, data: { vlakno: celeVlakno, stav: 'v_praci' } });
  res.json({ ok: true, pripad: pripad(u) });
}));

// Přidání navrženého experta do týmu: hlavní agent mu napíše prompt, uloží se do knihovny a vstoupí do týmu
router.post('/pripady/:id/pridat-experta', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  const b = req.body || {};
  const a = { nazev: str(b.nazev, 160), obor: str(b.obor, 200), popis: str(b.popis, 1000) };
  if (!a.nazev) return res.status(400).json({ error: 'Chybí název experta.' });
  const stavajici = await prisma.legalAgent.findMany({ where: { id: { in: Array.isArray(c.tym) ? c.tym : [] } }, select: { nazev: true, obor: true } });
  const prompt = await napisPrompt(c, (c.plan || {}).shrnuti, a, [...stavajici, a]);
  const ag = await prisma.legalAgent.create({ data: { nazev: a.nazev, obor: a.obor || a.nazev, popis: a.popis || null, system_prompt: prompt, z_hlavniho: true, created_by: kdo(req) } });
  const cerstvy = await nacti(c.id);
  const vlakno = (cerstvy.vlakno || []).map((m) => (m.role === 'hlavni' && m.at === b.at && m.data && m.data.navrhy)
    ? { ...m, data: { ...m.data, navrhy: m.data.navrhy.map((n) => (n.nazev === a.nazev ? { ...n, pridan: true } : n)) } } : m);
  // Nový expert se hned podívá na případ, ať jeho otázky a rizika naskočí bez dalšího kola celého týmu
  const vysl = await spustAgenta(ag, agentVstup(cerstvy, vlakno));
  const u = await prisma.legalCase.update({ where: { id: c.id }, data: { tym: [...new Set([...(cerstvy.tym || []), ag.id])], vlakno: [...vlakno, zpravaExperta(vysl, new Date().toISOString())], stav: 'v_praci' } });
  res.json({ ok: true, pripad: pripad(u) });
}));

// ─── Odpověď uživatele ───────────────────────────────────────────────────────
router.post('/pripady/:id/odpoved', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  const text = str((req.body || {}).text, 8000);
  if (!text) return res.status(400).json({ error: 'Napište odpověď.' });
  const u = await prisma.legalCase.update({ where: { id: c.id }, data: {
    vlakno: [...(c.vlakno || []), { role: 'user', text, at: new Date().toISOString() }] } });
  res.json({ ok: true, pripad: pripad(u) });
}));

// PUT /pripady/:id/zamereni { zamereni, experti:[id], zadani? } — upřesnění/omezení dalšího kola a souhrnu
router.put('/pripady/:id/zamereni', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  const b = req.body || {};
  const tymIds = Array.isArray(c.tym) ? c.tym : [];
  const plan = Object.assign({}, c.plan || {}, { zamereni: { text: str(b.zamereni, 3000), experti: (Array.isArray(b.experti) ? b.experti : []).map(Number).filter((x) => tymIds.includes(x)) } });
  const data = { plan };
  const noveZad = str(b.zadani, 20000);
  if (noveZad && noveZad !== c.zadani) data.zadani = noveZad;
  const u = await prisma.legalCase.update({ where: { id: c.id }, data });
  res.json({ ok: true, pripad: pripad(u) });
}));

// POST /pripady/:id/revize-dokumentu — každý nahraný dokument posoudí AI zvlášť a CELÝ (bez zkracování):
// lze použít beze změny / upravit (konkrétní změny) / nepoužitelné + co chybí. Ukládá se do plan.revize.
const REVIZE_MAX = 150000; // znaků jednoho dokumentu v jednom volání
router.post('/pripady/:id/revize-dokumentu', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  const dok = (c.dokumenty || []).filter((d) => d.text);
  if (!dok.length) return res.status(400).json({ error: 'Nejsou nahrané žádné dokumenty s čitelným textem.' });
  const seznam = dok.map((d) => '- ' + d.nazev).join('\n');
  const zaklad = 'ZADÁNÍ PŘÍPADU:\n' + c.zadani + ((c.plan && c.plan.shrnuti) ? '\n\nROZBOR HLAVNÍHO AGENTA:\n' + c.plan.shrnuti : '') + zamereniText(c)
    + (c.souhrn && c.souhrn.shrnuti ? '\n\nDOSAVADNÍ SOUHRN:\n' + str(c.souhrn.shrnuti, 4000) : '')
    + '\n\nVŠECHNY DOKUMENTY PŘÍPADU (posuzuješ jen jeden z nich, ostatní ber jako kontext):\n' + seznam;
  const posud = async (d) => {
    const text = d.text.length > REVIZE_MAX ? d.text.slice(0, REVIZE_MAX) : d.text;
    const user = zaklad + '\n\n=== POSUZOVANÝ DOKUMENT: ' + d.nazev + ' ===\n' + text + (d.text.length > REVIZE_MAX ? '\n…(dokument je delší, zbytek se nevešel)' : '')
      + '\n\nÚKOL: Posuď tento dokument jako zkušený český advokát pro účel případu (a zaměření, pokud je uvedeno). '
      + 'Řekni, zda ho lze použít beze změny, nebo co konkrétně opravit (článek/bod → co změnit a proč), co v něm chybí a co si odporuje s ostatními dokumenty. Nevymýšlej paragrafy. '
      + 'Vrať POUZE JSON: {"verdikt":"pouzit|upravit|nepouzitelne","shrnuti":"1–3 věty","zmeny":[{"misto":"článek/bod","co":"co změnit / doplnit (konkrétní znění, je-li to možné)","proc":"proč","zavaznost":"nizka|stredni|vysoka"}],"chybi":["…"],"rozpory":["…"]}';
    try {
      const j = extractJson(await zavolej(HLAVNI_PROMPT, user, 6000));
      if (!j) return { id: d.id, nazev: d.nazev, chyba: 'Odpověď AI se nepodařilo zpracovat.' };
      return { id: d.id, nazev: d.nazev, zkraceno: d.text.length > REVIZE_MAX,
        verdikt: ['pouzit', 'upravit', 'nepouzitelne'].includes(j.verdikt) ? j.verdikt : 'upravit', shrnuti: str(j.shrnuti, 1500),
        zmeny: (Array.isArray(j.zmeny) ? j.zmeny : []).slice(0, 25).map((z) => ({ misto: str(z && z.misto, 200), co: str(z && (z.co || z), 1200), proc: str(z && z.proc, 800),
          zavaznost: ['nizka', 'stredni', 'vysoka'].includes(z && z.zavaznost) ? z.zavaznost : 'stredni' })).filter((z) => z.co),
        chybi: pole(j.chybi, 600, 12), rozpory: pole(j.rozpory, 600, 10) };
    } catch (e) { return { id: d.id, nazev: d.nazev, chyba: e.message }; }
  };
  const vysl = [];
  for (let i = 0; i < dok.length; i += 6) vysl.push(...await Promise.all(dok.slice(i, i + 6).map(posud))); // po šesti najednou (ať se vejdeme do časového limitu)
  const cerstvy = await nacti(c.id);
  const plan = Object.assign({}, cerstvy.plan || {}, { revize: { at: new Date().toISOString(), zamereni: ((c.plan && c.plan.zamereni && c.plan.zamereni.text) || ''), dokumenty: vysl } });
  const u = await prisma.legalCase.update({ where: { id: c.id }, data: { plan } });
  res.json({ ok: true, pripad: pripad(u) });
}));

// ─── 4) Závěrečné shrnutí hlavním agentem ────────────────────────────────────
router.post('/pripady/:id/souhrn', wrap(async (req, res) => {
  const c = await nacti(idParam(req));
  if (!c) return res.status(404).json({ error: 'Případ nenalezen.' });
  if (!(c.vlakno || []).some((m) => m.role === 'agent')) return res.status(400).json({ error: 'Nejdřív nechte experty projít případ.' });
  const user = 'ZADÁNÍ PŘÍPADU:\n' + c.zadani + dokumentyText(c) + zamereniText(c) + '\n\nCELÝ PRŮBĚH:\n' + vlaknoText(c.vlakno)
    + '\n\nSestav celkové shrnutí pro majitele firmy. Sluč duplicitní rizika, odhal rozpory mezi experty a uveď je. '
    + 'Seřaď rizika od nejzávažnějších a ke každému uveď konkrétní doporučené řešení (co udělat, kdo a v jakém pořadí; max 2–3 věty). Vrať POUZE JSON:\n'
    + '{"shrnuti":"co je situace a kam směřujeme","rizika":[{"text":"…","zavaznost":"nizka|stredni|vysoka","zdroj":"který expert","reseni":"doporučené řešení"}],'
    + '"doporuceni":["…"],"dalsi_kroky":[{"krok":"…","kdo":"já / advokát / notář / daňový poradce / jiný","termin":"jak naléhavé"}],'
    + '"otevrene_otazky":["co ještě chybí vyjasnit"],"rozpory":["kde se experti liší"],"nutny_odbornik":"kdy a proč je nutný advokát/notář"}';
  const text = await zavolej(HLAVNI_PROMPT, user, 9000);
  const s = extractJson(text);
  if (!s) return res.json({ ok: false, error: 'Souhrn se nepodařilo zpracovat. Zkuste to prosím znovu.' });
  const souhrn = {
    shrnuti: str(s.shrnuti, 4000),
    rizika: (Array.isArray(s.rizika) ? s.rizika : []).slice(0, 20).map((r) => ({ text: str(r && (r.text || r), 800),
      zavaznost: ['nizka', 'stredni', 'vysoka'].includes(r && r.zavaznost) ? r.zavaznost : 'stredni', zdroj: str(r && r.zdroj, 160), reseni: str(r && r.reseni, 800) })).filter((r) => r.text),
    doporuceni: pole(s.doporuceni, 800, 15),
    dalsi_kroky: (Array.isArray(s.dalsi_kroky) ? s.dalsi_kroky : []).slice(0, 15).map((k) => ({ krok: str(k && (k.krok || k), 500), kdo: str(k && k.kdo, 120), termin: str(k && k.termin, 120) })).filter((k) => k.krok),
    otevrene_otazky: pole(s.otevrene_otazky, 500, 12), rozpory: pole(s.rozpory, 600, 8),
    nutny_odbornik: str(s.nutny_odbornik, 1200), at: new Date().toISOString(),
  };
  const u = await prisma.legalCase.update({ where: { id: c.id }, data: { souhrn, stav: 'hotovo' } });
  res.json({ ok: true, pripad: pripad(u) });
}));

module.exports = router;
