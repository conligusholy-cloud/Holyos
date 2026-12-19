// =============================================================================
// Laundromat Tycoon — burza: obchody mezi hráči
// =============================================================================
// Hráč může druhému nabídnout, že od něj něco koupí, nebo že mu něco prodá.
// Druhý přijme, odmítne, nebo pošle protinávrh — a smlouvá se dál.
//
// Co se dá obchodovat: stroj ze skladu, postavený prádlomat i s místem, karta.
// Platí se laundry a volitelně k tomu přihozenými kartami.
//
// Proč to má dvě části: karty a obsazená místa drží server, takže ty převede
// rovnou. Hotovost, sklad a postavené prádlomaty ale žijí v prohlížeči hráče,
// proto se jen zapíše „co se má stát" (GameDelivery) a klient si to vyzvedne.
const express = require('express');
const router = express.Router();
const { prisma } = require('../config/database');
const acct = require('./game-account.routes');
const OKRESY = require('../services/game/okresy');
const PRAVA = require('../services/game/prava');
// Dividendu potřebuje i obsluha fondu, ne jen vlastní politika firmy.
const DIVIDENDA = require('../services/game/dividenda');
const ALIANCE = require('../services/game/aliance');
const AUDIT = require('../services/game/audit');
const SOUBEH = require('../services/game/soubeh');
// Dividenda z akcií, která nabíhá. Používá se i v provedení návrhů, tedy
// dřív, než stála původní deklarace dole u burzovních cest.
const DIV = require('../services/game/akcie-dividenda');

router.use(express.json({ limit: '32kb' }));

const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const MODELY = ['mini', 'flex', 'max'];
const JMENI = require('../services/game/jmeni');
const PODILY = require('../services/game/podily');
const PREDMETY = ['stroj', 'pradlomat', 'pozemek', 'karta', 'pobocka', 'pujcka', 'podil', 'odkup', 'prevod', 'vstup', 'odklad', 'vyrovnani'];
// Odklad splátky. Dlužník, který ví, že na příští splátku nemá, si může
// říct o posunutí — a nabídnout za to poplatek. Věřitel na tom bývá líp
// než na propadlé zástavě: z rozprodané firmy dostane zlomek toho, co by
// mu přinesla splacená půjčka.
//
// Rozhoduje každý věřitel za svou půjčku sám. Hlasování většinou pohledávek
// by znamenalo nový aparát a jeden tvrdohlavý věřitel firmu položí stejně —
// tohle je jednodušší a dramatičtější.
const ODKLAD_MAX_MESICU = 6;
// Kapitálový vstup: investor dá firmě peníze a dostane za ně NOVĚ VYDANÝ
// podíl. Od prodeje podílu se to liší v tom, kdo se tím ředí — u prodeje
// jen majitel, tady všichni, protože se celý koláč krájí znovu. Podrobně
// i s příkladem v services/game/podily.js.
//
// Proč to v záchraně firmy potřebujeme: kdo už prodal většinu, nemá co dál
// prodávat, a půjčku mu nikdo nedá, protože nemá čím ručit. Vstup je jediná
// cesta, jak do takové firmy dostat peníze.
const VSTUP_MIN = 0.01, VSTUP_MAX = 0.5;
// Co si dva hráči můžou domluvit navíc k věcem: půjčku a podíl ve firmě.
const MESIC_MS = 43200000;             // herní měsíc = 12 skutečných hodin
const PUJCKA_MIN = 10000;
const UROK_MAX = 0.6;                  // 60 % ročně je strop, výš už je to lichva
const PUJCKA_MESICU_MAX = 60;
// Prodat jde i většina firmy — majitel si o tom rozhoduje sám. Strop je jen
// na sto procentech: víc než celou firmu prodat nelze.
const PODIL_MIN = 0.01, PODIL_MAX = 1;
// Nad tímhle podílem drží kupující většinu a hra na to musí prodávajícího
// upozornit dřív, než klikne.
const PODIL_VETSINA = 0.5;
const ODKUP_NASOBEK = 1.25;            // orientační cena zpětného odkupu, dohoda ji přebíjí
// Anuitní splátka za herní měsíc: stejná částka po celou dobu.
function anuita(castka, urokRocni, mesicu) {
  const r = (Number(urokRocni) || 0) / 12;
  if (!(mesicu > 0)) return castka;
  if (r <= 0) return Math.ceil(castka / mesicu);
  return Math.ceil(castka * r / (1 - Math.pow(1 + r, -mesicu)));
}
const MAX_CENA = 2000000000;

function hrac(req, res, next) {
  acct._currentPlayer(req).then((p) => {
    if (!p) return res.status(401).json({ error: TEXTY.t('server.neprihlasen', {}, TEXTY.ZDROJ) });
    req.player = p; require('../services/game/pristupy').zapis(req, p.id, 'aktivita'); next();
    // Hláška se skládá v jazyce toho, KOMU ji posíláme. Na burze a v dražbě
    // se potkají dva hráči s různým nastavením a každý má dostat svoje.
  }).catch(next);
}
// Zkratka do obsluhy: req.tx('server.neco') vrátí text v jazyce hráče.
function stx(req) {
  const j = TEXTY.jazykHrace(req && req.player);
  return (klic, udaje) => TEXTY.t(klic, udaje, j);
}
const api = (fn) => (req, res, next) => fn(req, res).catch(next);

// ─── Nouzová brzda ───────────────────────────────────────────────────────────
// Co se zastavuje a proč je v services/game/brzda.js.
const BRZDA = require('../services/game/brzda');
router.use((req, res, next) => {
  if (!BRZDA.zastavit(req.method, req.path)) return next();
  acct._nastaveni().then((n) => {
    if (!BRZDA.zataseno(n)) return next();
    res.status(503).json({ error: stx(req)('server.burza_je_docasne_pozastavena') });
  }).catch(next);
});

// Stav hry hráče — sklad a postavené prádlomaty jsou v něm.
const stavu = (p) => (p && p.state) || {};
// Kdy byl stav uložený. Zbyde-měsíčně to potřebuje, aby poznalo, jestli je
// v něm boost už zastropovaný hrou, nebo ještě ne — bez toho se starý stav
// krátí a nový se krátí podruhé.
const ulozeno = (p) => (p && p.state_at) || null;
const skladu = (st) => {
  const out = {};
  MODELY.forEach((m) => { out[m] = Math.max(0, Math.round((st.stock && st.stock[m]) || 0)); });
  return out;
};

// ─── Kolik firma stojí ───────────────────────────────────────────────────────
// Bez čísla by byl podíl loterie: kupující nevidí cizí zisky a hádal by cenu
// z ničeho. Firmu oceňujeme stejně jako jednotlivý prádlomat na burze —
// čtyřnásobkem ročního zisku provozovny, shora i zdola drženým tím, co stavba
// stála — a přičteme hotovost a odečteme dluh u banky. Je to orientace, ne
// povinnost: za kolik si podíl přeprodají, je věc hráčů.
const CENA_NASOBEK = 4;
function cenaPradlomatu(zisk, invest) {
  const podleZisku = Math.max(0, Math.round((zisk || 0) * 12 * CENA_NASOBEK));
  if (!(invest > 0)) return podleZisku;
  return Math.max(Math.round(invest * 0.5), Math.min(Math.round(invest * 1.2), podleZisku));
}
// Práh pro rozšířené finanční údaje. Zadání má 10–24,99 % jako „přístup
// k rozšířeným finančním informacím"; pod tím je hráč finanční investor.
const PRAH_FINANCE = 0.10;

// Co z ocenění uvidí konkrétní člověk. Vlastní firma a aliance se počítají
// taky — kdo za blok jedná, potřebuje čísla stejně jako samostatný držitel.
async function oceneniPro(oc, firmaId, divakId) {
  if (!divakId || divakId === firmaId) return oc;
  let muj = 0;
  try {
    const seznam = await pravaFirmy(firmaId);
    seznam.forEach((e) => { if (e.investor_id === divakId) muj = Math.max(muj, e.podil || 0); });
  } catch (e) { /* bez podílu se bere nula */ }
  if (muj >= PRAH_FINANCE - 1e-9) return oc;
  return { jmeni: oc.jmeni, hodnota: oc.hodnota, pradlomatu: oc.pradlomatu,
    // Ať hra pozná, že zbytek není nula, ale schované číslo.
    zkracene: true, prah_pct: Math.round(PRAH_FINANCE * 100) };
}

function oceneni(st, kdyUlozeno) {
  const units = Array.isArray(st.units) ? st.units : [];
  const hotovost = Math.max(0, Math.round(Number(st.cash) || 0));
  const dluh = Math.max(0, Math.round(Number(st.loan) || 0));
  // Čisté jmění počítá tatáž funkce jako v kartě „Můj majetek" a v žebříčku,
  // takže ocenění sedí s tím, co hráč vidí o sobě: provozovny, stroje skladem
  // i na cestě, pozemky, pobočky a četa, plus hotovost, minus dluh.
  const jmeni = Math.round(acct._cisteJmeni(st) || 0);
  const majetek = jmeni - hotovost + dluh;
  const zbyde = Math.round(acct._zbydeMesicne(st, kdyUlozeno) || 0);
  // Druhý pohled: co firma vydělává. Tržní cena provozovny je čtyřnásobek
  // jejího ročního zisku, u celé firmy to funguje stejně.
  const podleZisku = Math.max(0, Math.round(zbyde * 12 * CENA_NASOBEK));
  return { majetek, hotovost, dluh, jmeni, podle_zisku: podleZisku,
    hodnota: Math.max(0, jmeni), zbyde_mesicne: zbyde, pradlomatu: units.length };
}

// ─── Co má kdo na prodej ─────────────────────────────────────────────────────
// GET /trade/assets/:id → sklad, prádlomaty a karty daného hráče.
// Na burze je tohle veřejné schválně: bez toho by se nedalo nabízet.
router.get('/trade/assets/:id', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = await prisma.gamePlayer.findUnique({ where: { id },
    select: { id: true, nick: true, company: true, state: true, state_at: true, disabled: true } });
  if (!p || p.disabled) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });
  const st = stavu(p);
  const [mista, karty] = await Promise.all([
    prisma.gameSpotClaim.findMany({ where: { player_id: id },
      select: { spot_id: true, name: true, model: true, rent: true, area_key: true,
        pozemek: true, lat: true, lon: true, cena: true, najemce_id: true,
        pripojky: true, score: true } }),
    prisma.gameCard.groupBy({ by: ['kind'], where: { player_id: id, used_at: null }, _count: { _all: true } }),
  ]);
  const k = {};
  karty.forEach((x) => { k[x.kind] = x._count._all; });
  // Jak si cizí firma stojí, je její věc. Ven jde jen to, co je stejně vidět
  // na mapě: kde to stojí a jaký je tam stroj. Nájem, obrat, zisk ani úvěry
  // nikoli — kdo chce vědět víc, má se majitele zeptat ve zprávách.
  res.json({ ok: true,
    hrac: { id: p.id, nick: p.nick, firma: p.company || (p.nick + ' s.r.o.') },
    sklad: skladu(st),
    // Holá zem je vlastní kategorie. Dřív padala mezi prádlomaty a v nabídce
    // se ukazovala jako „undefined postavený prádlomat". (Požadavek #158)
    pradlomaty: mista.filter((m) => m.model).map((m) => ({ spot_id: m.spot_id, name: m.name,
      model: m.model, area_key: m.area_key })),
    pozemky: mista.filter((m) => m.pozemek && !m.model).map((m) => ({ spot_id: m.spot_id,
      name: m.name, area_key: m.area_key, lat: m.lat, lon: m.lon, cena: m.cena,
      pronajaty: !!m.najemce_id,
      // Připravené místo má natahaň přípojky — kupující nestaví od nuly a vidí
      // i skóre, takže si nekupuje zajíce v pytli. (Unie, krok 1)
      pripraveno: !!m.pripojky, pripojky: m.pripojky || null, score: m.score })),
    pobocky: (Array.isArray(st.pobocky) ? st.pobocky : [])
      .filter((x) => x && x.name).map((x) => ({ name: x.name, lat: x.lat, lon: x.lon })),
    // Souhrnné ocenění firmy jde ven schválně: kdo kupuje podíl, má vědět,
    // do čeho jde. Čísla jednotlivých provozoven zůstávají majiteli.
    //
    // Od desetiny firmy se ale ukáže víc. Rozdělení drží zadání: kdo drží
    // pod deset procent, je finanční investor a vidí jen cenu; od deseti
    // procent má nárok na rozšířené finanční údaje — z čeho se ta cena
    // skládá, kolik je v hotovosti a kolik visí na dluhu.
    //
    // Cena samotná zůstává všem schválně: bez ní by se podíl nedal koupit
    // ani prodat a práh by místo informační výhody udělal slepou burzu.
    oceneni: await oceneniPro(oceneni(st, ulozeno(p)), id, req.player.id),
    prodany_podil: await prodanyPodil(id),
    karty: k });
}));

// Kdo je u hry: bere se z tepů otevřené hry, ne z posledního uložení.
// Uložení stavu se na pozadí zastaví a jinak se děje jen po akcích, takže
// hráč, který zrovna sleduje dražbu, podle něj vypadal jako dávno pryč.
const PRESENCE = require('../services/game/presence');
const ONLINE_MS = 150000;   // tep chodí po třiceti vteřinách, pár se jich smí ztratit

// GET /trade/players → s kým jde obchodovat
router.get('/trade/players', hrac, api(async (req, res) => {
  const vyber = { id: true, nick: true, company: true, state_at: true, hodnost: true };
  const tepy = new Map();
  PRESENCE.recent(ONLINE_MS).forEach((x) => { if (x.id !== req.player.id) tepy.set(x.id, x); });
  const idOnline = [...tepy.keys()];
  const [cerstvi, zivi] = await Promise.all([
    prisma.gamePlayer.findMany({
      where: { disabled: false, id: { not: req.player.id } },
      orderBy: { state_at: 'desc' }, take: 100, select: vyber }),
    // Kdo je u hry, musí v seznamu být, i kdyby se mu stav neuložil týden.
    idOnline.length
      ? prisma.gamePlayer.findMany({ where: { disabled: false, id: { in: idOnline } }, select: vyber })
      : [],
  ]);
  const vsichni = [];
  const viden = new Set();
  zivi.concat(cerstvi).forEach((p) => { if (!viden.has(p.id)) { viden.add(p.id); vsichni.push(p); } });
  const ted = Date.now();
  const jaz = TEXTY.jazykHrace(req.player);
  // Hodnost posíláme s sebou: na burze je to jediná rychlá informace o tom,
  // s kým se člověk chystá domluvit na penězích.
  res.json({ ok: true, players: vsichni.map((p) => {
    const t = tepy.get(p.id);
    return { id: p.id, nick: p.nick,
      firma: p.company || (p.nick + ' s.r.o.'), naposledy: p.state_at,
      // tady = má hru na očích, pozadi = drží ji ve schované záložce
      online: !t ? null : (ted - t.v <= ONLINE_MS ? 'tady' : 'pozadi'),
      hodnost: p.hodnost || null, hodnost_nazev: hodnostNazev(p.hodnost, jaz) };
  }) });
}));

const { HODNOSTI, ODZNAK, nazevHodnosti, odznakPro } = require('../services/game/hodnosti');
// Co vázne na prádlomatu — při prodeji se to doplácí z ceny.
const DLUH = require('../services/game/dluh-mista');
const TEXTY = require('../services/game/texty');
const { textDorucenky } = require('../services/game/doruceni');
// Název hodnosti se skládá pro toho, KOMU se posílá — na burze se potkají
// dva hráči a každý může mít nastavený jiný jazyk.
const hodnostNazev = (id, jazyk) => (id ? nazevHodnosti(id, jazyk) : null);

// ─── Nabídky ─────────────────────────────────────────────────────────────────
// Názvy firem protistran — v hlášKách a na burze se má ukazovat firma, ne nick.
async function firmyPro(rows) {
  const ids = new Set();
  (Array.isArray(rows) ? rows : [rows]).forEach((t) => { if (t) { ids.add(t.from_id); ids.add(t.to_id); } });
  const F = {};
  if (!ids.size) return F;
  const lide = await prisma.gamePlayer.findMany({ where: { id: { in: [...ids] } }, select: { id: true, nick: true, company: true } });
  lide.forEach((h) => { F[h.id] = h.company || (h.nick + ' s.r.o.'); });
  return F;
}
const verejny = (t, me, F) => ({
  id: t.id, smer: t.smer, predmet: t.predmet, model: t.model, spot_id: t.spot_id,
  card_kind: t.card_kind, cena: t.cena, karty: t.karty || [], vzkaz: t.vzkaz, data: t.data || null,
  stav: t.stav, parent_id: t.parent_id, created_at: t.created_at,
  od: { id: t.from_id, nick: t.from_nick, firma: (F && F[t.from_id]) || null },
  komu: { id: t.to_id, nick: t.to_nick, firma: (F && F[t.to_id]) || null },
  moje: t.from_id === me,       // nabídku poslal přihlášený hráč
  na_tahu: t.to_id === me && t.stav === 'ceka',
});

// Místo a dluh u čekajících nabídek prádlomatu se dopisují až při čtení.
// Do nabídky se sice zapisují při jejím vzniku, ale to nestačí: nabídka
// vyvěšená dřív, než se to začalo zapisovat, by zůstala navždycky němá —
// a u té, co čeká týden, se mezitím mohl změnit nájem i dluh. Ptáme se
// na všechny najednou, ne jednou za každou nabídku.
async function dopisMista(trades) {
  const ceka = trades.filter((t) => t.predmet === 'pradlomat' && t.spot_id && t.stav === 'ceka');
  if (!ceka.length) return;
  const idy = [...new Set(ceka.map((t) => t.spot_id))];
  const claims = await prisma.gameSpotClaim.findMany({ where: { spot_id: { in: idy } } });
  if (!claims.length) return;
  const [majitele, pujcky] = await Promise.all([
    prisma.gamePlayer.findMany({ where: { id: { in: [...new Set(claims.map((c) => c.player_id))] } },
      select: { id: true, state: true, state_at: true } }),
    prisma.gameLoan.findMany({ where: { zastava_spot: { in: idy }, stav: 'bezi' } }),
  ]);
  const stavy = new Map(majitele.map((h) => [h.id, h.state || {}]));
  const podle = new Map();
  claims.forEach((c) => {
    const zastava = pujcky
      .filter((pj) => pj.zastava_spot === c.spot_id && pj.borrower_id === c.player_id)
      .reduce((a, pj) => a + DLUH.doplatek(pj), 0);
    podle.set(c.spot_id, { c, banka: DLUH.banka(stavy.get(c.player_id) || {}, c.spot_id), zastava });
  });
  ceka.forEach((t) => {
    const x = podle.get(t.spot_id);
    if (!x) return;
    t.data = Object.assign({}, t.data || {}, {
      dluh: x.banka + x.zastava, dluh_banka: x.banka, dluh_zastava: x.zastava,
      misto: { name: x.c.name || null, model: x.c.model || null, area_key: x.c.area_key || null,
        score: x.c.score == null ? null : x.c.score,
        rent: Math.max(0, Math.round(x.c.rent || 0)),
        lat: x.c.lat == null ? null : x.c.lat, lon: x.c.lon == null ? null : x.c.lon,
        pozemek: !!x.c.pozemek, cizi_zem: !!x.c.pozemek_majitel_id } });
  });
}

// GET /trade/list → všechno, co se mě týká
router.get('/trade/list', hrac, api(async (req, res) => {
  const me = req.player.id;
  const rows = await prisma.gameTrade.findMany({
    where: { OR: [{ from_id: me }, { to_id: me }] },
    orderBy: { created_at: 'desc' }, take: 120,
  });
  const F = await firmyPro(rows);
  const trades = rows.map((t) => verejny(t, me, F));
  await dopisMista(trades);
  res.json({ ok: true, trades,
    ceka_na_me: rows.filter((t) => t.to_id === me && t.stav === 'ceka').length });
}));

// Ověří, že nabídka dává smysl a že prodávající danou věc opravdu má.
async function zkontroluj(nab, prodavajici, t) {
  const st = stavu(prodavajici);
  if (nab.predmet === 'stroj') {
    if (!MODELY.includes(nab.model)) return t('server.takovy_model_neznam');
    if (skladu(st)[nab.model] < 1) return t('server.prodavajici_nema_stroj');
  } else if (nab.predmet === 'pradlomat') {
    const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: nab.spot_id || '' } });
    if (!c || c.player_id !== prodavajici.id) return t('server.pradlomat_uz_nepatri');
  } else if (nab.predmet === 'pozemek') {
    // Holá zem — zábor bez stroje. Zastavěný pozemek se prodává jako prádlomat,
    // protože zábor si zem nese s sebou. (Požadavek #158)
    const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: nab.spot_id || '' } });
    if (!c || c.player_id !== prodavajici.id || !c.pozemek) return t('server.pozemek_uz_nepatri');
    // Zem pod vlastním prádlomatem prodat jde — provozovatel zůstane stát a
    // od té chvíle platí nájem novému majiteli. Co už jednou prodané je,
    // prodat podruhé nelze. (Požadavek #158)
    if (c.pozemek_majitel_id) return t('server.zem_uz_patri_nekomu_jinemu');
  } else if (nab.predmet === 'karta') {
    // Uvítací karta se nepřevádí — nabídka s ní je mrtvá hned, ne až při přijetí.
    // Kdo ji má, musí se dozvědět proč: „kartu nemáš" by u karty, která mu
    // svítí v ruce, vypadalo jako porucha.
    const k = await prisma.gameCard.count({ where: { player_id: prodavajici.id,
      kind: nab.card_kind || '', used_at: null, puvod: null } });
    if (!k) {
      const vse = await prisma.gameCard.count({ where: { player_id: prodavajici.id,
        kind: nab.card_kind || '', used_at: null } });
      return t(vse ? 'server.uvitaci_karta_se_neprevadi' : 'server.prodavajici_nema_kartu');
    }
  } else if (nab.predmet === 'pobocka') {
    // Pobočky žijí ve stavu hry, ne v tabulce — hledáme ji podle názvu.
    const pob = Array.isArray(st.pobocky) ? st.pobocky : [];
    if (!pob.some((x) => x && x.name === nab.pobocka)) return t('server.prodavajici_nema_pobocku');
  } else if (nab.predmet === 'pujcka' || nab.predmet === 'podil'
    || nab.predmet === 'odkup' || nab.predmet === 'prevod' || nab.predmet === 'vstup'
    || nab.predmet === 'odklad' || nab.predmet === 'vyrovnani') {
    return null;        // peníze a podíl se kontrolují zvlášť, nic se nepřevádí ze skladu
  } else return t('server.tohle_se_obchodovat_neda');
  return null;
}
// Kdo u téhle nabídky platí hotovost. U půjčky je to věřitel — ten, od koho
// se peníze „kupují"; u všeho ostatního kupující.
function platiciId(t) {
  const kupujici = t.smer === 'koupim' ? t.from_id : t.to_id;
  const prodavajici = t.smer === 'koupim' ? t.to_id : t.from_id;
  return t.predmet === 'pujcka' ? prodavajici : kupujici;
}
// Co má hráč rozjednané a zaplatil by, kdyby to protistrana přijala.
// Bez tohohle jde rozeslat deset nabídek po milionu s milionem v kase —
// devět z nich pak nejde přijmout a hráč se diví proč.
// Počítají se jen nabídky, které hráč sám poslal — ty jsou jeho slib. Co
// přijde od ostatních, ho nezavazuje k ničemu (a kdyby se to počítalo, stačilo
// by poslat komukoli velkou nabídku a zablokovat mu tím hotovost).
async function vazanaHotovost(playerId, kromeId) {
  const rows = await prisma.gameTrade.findMany({
    where: { stav: 'ceka', from_id: playerId },
    select: { id: true, from_id: true, to_id: true, smer: true, predmet: true, cena: true },
  });
  return rows.reduce((a, t) => a
    + (t.id !== kromeId && platiciId(t) === playerId ? (t.cena || 0) : 0), 0);
}
// Vejde se nová nabídka do toho, co hráči zbývá? Vrací chybovou větu, nebo null.
async function hotovostStaci(hrac, cena, kromeId, t) {
  const cash = Math.round((stavu(hrac).cash) || 0);
  const vazano = await vazanaHotovost(hrac.id, kromeId);
  const volne = cash - vazano;
  if (cena <= volne) return null;
  return t('server.nemas_volnou_hotovost',
    { mas: cash, vazano: vazano, volne: Math.max(0, volne) });
}

// Kolik procent firmy už je prodáno jinde.
async function prodanyPodil(firmaId) {
  const [rows, pujcky] = await Promise.all([
    prisma.gameEquity.findMany({ where: { firma_id: firmaId, stav: 'bezi' }, select: { podil: true } }),
    // Zastavený podíl je stejně vázaný jako prodaný. Bez tohohle by dlužník
    // zastavil dvacet procent, hned prodal osmdesát někomu jinému a věřiteli
    // by při propadnutí nezbylo nic — zástava by byla jen na oko.
    prisma.gameLoan.findMany({ where: { borrower_id: firmaId, stav: 'bezi', zastava_podil: { not: null } },
      select: { zastava_podil: true } }),
  ]);
  return rows.reduce((a, x) => a + (x.podil || 0), 0)
    + pujcky.reduce((a, x) => a + (x.zastava_podil || 0), 0);
}

// Procenta do názvů a hlášek: 0,05 → „5", 0,025 → „2,5". Celá čísla zůstávají
// celá, desetinná mají čárku — ať to v dražbě vypadá česky.
const pct = (x) => String(Math.round((Number(x) || 0) * 1000) / 10).replace('.', ',');

// Práva podílníků v jedné firmě: kdo určuje dividendu a kdo blokuje zástavu.
// Podíly se sčítají na člověka — kdo koupil třikrát po dvaceti procentech,
// drží šedesát a tři řádky v databázi na tom nic nemění.
async function pravaFirmy(firmaId) {
  const rows = await prisma.gameEquity.findMany({
    where: { firma_id: firmaId, stav: 'bezi' },
    select: { investor_id: true, podil: true, zakaz_zastavy: true },
  });
  const poHraci = PRAVA.souhrn(rows);
  // Aliance se slučují tady, na jediném místě. Všechno ostatní — dividenda,
  // blokace zástavy, výstupní nabídka — pak funguje beze změny a bez výjimek
  // pro bloky: právo prostě má ten, kdo za blok jedná.
  return ALIANCE.slucPodily(poHraci, await clenstvi(poHraci.map((e) => e.investor_id)));
}

// Aliance, které v téhle firmě drží podíl, i s jejich jmény.
async function alianceBloky(firmaId) {
  const rows = await prisma.gameEquity.findMany({
    where: { firma_id: firmaId, stav: 'bezi' },
    select: { investor_id: true, podil: true },
  });
  const poHraci = PRAVA.souhrn(rows);
  const s = ALIANCE.souhrn(poHraci, await clenstvi(poHraci.map((e) => e.investor_id)));
  if (!s.length) return [];
  const [aliance, hraci] = await Promise.all([
    prisma.gameAliance.findMany({ where: { id: { in: s.map((x) => x.aliance_id) } },
      select: { id: true, nazev: true } }),
    prisma.gamePlayer.findMany({ where: { id: { in: s.map((x) => x.mluvci).filter(Boolean) } },
      select: { id: true, nick: true, company: true } }),
  ]);
  const nazvy = new Map(aliance.map((a) => [a.id, a.nazev]));
  const jm = new Map(hraci.map((h) => [h.id, h.company || h.nick]));
  return s.map((x) => ({ nazev: nazvy.get(x.aliance_id) || '', podil: x.podil,
    clenu: x.clenu, mluvci: jm.get(x.mluvci) || '' }));
}

// Mapa hráč → aliance pro zadané hráče. Kdo v žádné není, v mapě chybí
// a zůstává sám za sebe.
async function clenstvi(ids) {
  const m = new Map();
  if (!ids || !ids.length) return m;
  const rows = await prisma.gameAlianceClen.findMany({
    where: { player_id: { in: ids }, stav: 'clen' },
    select: { player_id: true, aliance_id: true },
  }).catch(() => []);
  rows.forEach((r) => m.set(r.player_id, r.aliance_id));
  return m;
}

// Kdo majiteli zakázal dát firmu do zástavy. Vrací jméno, se kterým se má
// bavit, nebo null, když nikdo. Běžících půjček se zákaz netýká — platí
// jen na nově sjednané zástavy.
async function blokujeZastavu(firmaId) {
  const seznam = await pravaFirmy(firmaId);
  const klic = PRAVA.kdoBlokuje(seznam);
  if (!klic) return null;
  const DRZ = require('../services/game/drzitel');
  const d = DRZ.zKlice(klic);
  if (!d) return null;
  // Blokovat může i fond aliance. Majitel má vědět, s kým se má bavit, a
  // u fondu je to jméno aliance, ne jméno hráče.
  if (d.typ === 'fond') {
    const al = await prisma.gameAliance.findUnique({ where: { id: d.id },
      select: { nazev: true } }).catch(() => null);
    return al ? al.nazev : null;
  }
  const h = await prisma.gamePlayer.findUnique({ where: { id: d.id },
    select: { nick: true, company: true } });
  return h ? (h.company || h.nick) : null;
}

// Kolik z téhle firmy drží jeden konkrétní investor. Rozhoduje to o většině:
// padesát procent rozdrobených mezi pět lidí nikomu kontrolu nedává.
async function podilInvestora(firmaId, investorId) {
  const rows = await prisma.gameEquity.findMany({
    where: { firma_id: firmaId, investor_id: investorId, stav: 'bezi' }, select: { podil: true } });
  return rows.reduce((a, x) => a + (x.podil || 0), 0);
}

// POST /trade/offer { to_id, smer, predmet, model, spot_id, card_kind, cena, karty[], vzkaz }
router.post('/trade/offer', hrac, api(async (req, res) => {
  const b = req.body || {};
  const to_id = parseInt(b.to_id, 10);
  const smer = s(b.smer, 8);
  const predmet = s(b.predmet, 12);
  if (to_id === req.player.id) return res.status(400).json({ error: stx(req)('server.sam_sobe_nabidku_posilat_nemusis') });
  if (!['koupim', 'prodam'].includes(smer)) return res.status(400).json({ error: stx(req)('server.neznamy_smer_obchodu') });
  if (!PREDMETY.includes(predmet)) return res.status(400).json({ error: stx(req)('server.tohle_se_obchodovat_neda') });
  const cena = Math.max(0, Math.min(MAX_CENA, Math.round(Number(b.cena) || 0)));
  const karty = Array.isArray(b.karty) ? b.karty.map((x) => s(x, 24)).filter(Boolean).slice(0, 10) : [];
  if (!cena && !karty.length) return res.status(400).json({ error: stx(req)('server.nabidni_aspon_nejakou_cenu_nebo_kartu') });

  const druhy = await prisma.gamePlayer.findUnique({ where: { id: to_id } });
  if (!druhy || druhy.disabled) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni_2') });

  const nab = { predmet, model: s(b.model, 10) || null, spot_id: s(b.spot_id, 120) || null,
    card_kind: s(b.card_kind, 24) || null, pobocka: s(b.pobocka, 80) || null };
  // Podmínky půjčky a podílu. U půjčky je „prodávající" ten, kdo peníze dává,
  // takže směr čteme stejně jako u věcí: koupim = chci je od něj.
  let data = null;
  if (predmet === 'pujcka') {
    const urok = Math.max(0, Math.min(UROK_MAX, Number(b.urok) || 0));
    const mesicu = Math.max(1, Math.min(PUJCKA_MESICU_MAX, Math.round(Number(b.mesicu) || 0)));
    if (cena < PUJCKA_MIN) {
      return res.status(400).json({ error: stx(req)('server.nejmensi_pujcka_je') + PUJCKA_MIN.toLocaleString('cs-CZ') + ' L$.' });
    }
    // Zástavou ručí vždycky dlužník — ten, kdo si půjčuje.
    const dluznik = smer === 'koupim' ? req.player : druhy;
    const zast = s(b.zastava, 120) || null;
    let zastavaNazev = null;
    if (zast) {
      const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: zast } });
      if (!c || c.player_id !== dluznik.id) {
        return res.status(409).json({ error: stx(req)('server.zastavou_muze_byt_jen_pradlomat_toho') });
      }
      zastavaNazev = c.name || zast;
    }
    // Věřitel může zástavu podmínit, i když ještě neví, čím mu dlužník ručí —
    // ten ji vybere, až bude nabídku přijímat.
    const zadam = smer === 'prodam' && !zast && !!b.zadam_zastavu;
    // Zástava podílem. Procento si říká věřitel — je to cena za půjčku stejně
    // jako úrok, dlužník to buď vezme, nebo ne. Vylučuje se se zástavou
    // prádlomatem i s požadavkem „vyber si sám“.
    let zastPodil = null;
    if (!zast && !zadam && Number(b.zastava_podil) > 0) {
      zastPodil = Math.max(PODIL_MIN, Math.min(PODIL_MAX, Number(b.zastava_podil)));
      const volne = PODIL_MAX - await prodanyPodil(dluznik.id);
      if (zastPodil > volne + 1e-9) {
        return res.status(409).json({ error: stx(req)('server.na_zastavu_podilem_nema_tolik',
          { p1: Math.round(zastPodil * 100), p2: Math.round(Math.max(0, volne) * 100) }) });
      }
    }
    // Konverze na nově vydaný podíl. Dělá totéž co zástava podílem — při
    // poslední nezaplacené splátce dostane věřitel kus firmy — ale podíl se
    // vydá nově a všichni dosavadní se o stejný poměr zředí. Nepotřebuje
    // proto volný podíl, a je tím použitelná i tam, kde je prodané všechno.
    // Právě taková firma přitom záchranné peníze potřebuje nejvíc.
    let konvPodil = null;
    if (!zast && !zadam && !zastPodil && Number(b.konverze_podil) > 0) {
      konvPodil = Math.max(PODIL_MIN, Math.min(VSTUP_MAX, Number(b.konverze_podil)));
    }
    // Blokační menšina. Kdo drží čtvrtinu firmy, může zastavení zakázat —
    // zástava je nevratná a propadne z ní majetek, na kterém visí i jeho
    // peníze. Hlídá se to tady, aby se dlužník nedozvěděl až od protistrany,
    // že se nabídka nedá přijmout.
    if (zast || zastPodil || konvPodil) {
      const blokuje = await blokujeZastavu(dluznik.id);
      if (blokuje) {
        return res.status(409).json({ error: stx(req)('server.zastavu_blokuje_podilnik', { p1: blokuje }) });
      }
    }
    data = { urok, mesicu, zastava: zast, zastava_nazev: zastavaNazev,
      zastava_podil: zastPodil, konverze_podil: konvPodil,
      zadam_zastavu: zadam, splatka: anuita(cena, urok, mesicu) };
  } else if (predmet === 'pozemek') {
    // U země pod prádlomatem jde s nabídkou i nájem a podmínky smlouvy —
    // kupující musí vidět, co mu zem ponese a jak je vázaný. (Požadavek #158)
    const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: s(b.spot_id, 120) } });
    if (c && c.model) data = podminkyNajmu(b);
  } else if (predmet === 'podil') {
    const podil = Math.max(PODIL_MIN, Math.min(PODIL_MAX, Number(b.podil) || 0));
    // Podíl prodává majitel firmy — u „koupim" je to ten druhý, u „prodam" já.
    const firma = smer === 'koupim' ? druhy : req.player;
    const uz = await prodanyPodil(firma.id);
    if (uz + podil > PODIL_MAX + 1e-9) {
      return res.status(409).json({ error: stx(req)('server.z_firmy_je_prodano_uz_pct', { p1: Math.round(uz * 100) }) });
    }
    // Kolik bude kupující držet, až to projde — a jestli tím získá většinu.
    // Posíláme to v nabídce, aby obě strany viděly totéž a prodávající se
    // nedozvěděl až po kliknutí, že se právě zbavil kontroly nad firmou.
    const kupujici = smer === 'koupim' ? req.player : druhy;
    const po = (await podilInvestora(firma.id, kupujici.id)) + podil;
    data = { podil, po_prodeji: po, vetsina: po > PODIL_VETSINA + 1e-9 };
  } else if (predmet === 'odklad') {
    // O odklad žádá vždycky dlužník, a vždycky u konkrétní půjčky.
    const pujckaId = parseInt(b.loan_id, 10) || 0;
    const mesicu2 = Math.max(1, Math.min(ODKLAD_MAX_MESICU, Math.round(Number(b.odklad_mesicu) || 1)));
    const pujcka = await prisma.gameLoan.findUnique({ where: { id: pujckaId } });
    if (!pujcka || pujcka.stav !== 'bezi') {
      return res.status(409).json({ error: stx(req)('server.takova_pujcka_uz_nebezi') });
    }
    if (pujcka.borrower_id !== req.player.id || pujcka.lender_id !== druhy.id) {
      return res.status(403).json({ error: stx(req)('server.o_odklad_zada_dluznik_sveho_veritele') });
    }
    data = { loan_id: pujcka.id, odklad_mesicu: mesicu2,
      splatka: pujcka.splatka, zmeskano: pujcka.zmeskano,
      zbyva_splatek: Math.max(0, (pujcka.mesicu || 0) - (pujcka.splaceno || 0)) };
  } else if (predmet === 'vyrovnani') {
    // Předčasné vyrovnání nabízí VĚŘITEL dlužníkovi: „doplať mi teď tolik a
    // jsme si kvit". Dlužník si o doplacení řekne sám, kdykoli chce; tohle je
    // ta druhá strana, která dosud neměla jak hnout vůbec ničím — jen čekala,
    // jestli splátky přijdou.
    const pujckaId = parseInt(b.loan_id, 10) || 0;
    const pujcka = await prisma.gameLoan.findUnique({ where: { id: pujckaId } });
    if (!pujcka || pujcka.stav !== 'bezi') {
      return res.status(409).json({ error: stx(req)('server.takova_pujcka_uz_nebezi') });
    }
    if (pujcka.lender_id !== req.player.id || pujcka.borrower_id !== druhy.id) {
      return res.status(403).json({ error: stx(req)('server.vyrovnani_nabizi_veritel') });
    }
    // Platí dlužník, takže je to prodej: věřitel „prodává" ukončení půjčky.
    if (smer !== 'prodam') {
      return res.status(400).json({ error: stx(req)('server.vyrovnani_nabizi_veritel') });
    }
    // Víc než doplatek si říct nejde. Sleva ano — v tom je ta nabídka: dlužník
    // zaplatí hned a věřitel za to slevu dá, nebo nedá a dlužník odmítne.
    const plny = doplatek(pujcka);
    if (cena > plny) {
      return res.status(409).json({ error: stx(req)('server.vyrovnani_nad_doplatek', { p1: plny }) });
    }
    data = { loan_id: pujcka.id, doplatek: plny,
      zbyva_splatek: Math.max(0, (pujcka.mesicu || 0) - (pujcka.splaceno || 0)),
      splatka: pujcka.splatka };
  } else if (predmet === 'vstup') {
    // Peníze jdou do firmy, investor za ně dostane nově vydaný podíl a
    // všichni dosavadní se o stejný poměr zředí.
    const podil = Math.max(VSTUP_MIN, Math.min(VSTUP_MAX, Number(b.podil) || 0));
    // Firmou je ten, kdo peníze dostává: u „koupim" kupuje podíl odesílatel,
    // firmou je tedy ten druhý.
    const firma = smer === 'koupim' ? druhy : req.player;
    const investor = smer === 'koupim' ? req.player : druhy;
    if (firma.id === investor.id) {
      return res.status(400).json({ error: stx(req)('server.do_vlastni_firmy_vstoupit_nejde') });
    }
    // Čím firma je, počítá server z vlastních dat — ne z toho, co o sobě
    // tvrdí prohlížeč. Z toho plyne, jaký podíl by za ty peníze slušel;
    // je to vodítko do nabídky, ne povinnost. Kolik si plácnou, je na nich.
    const hodnotaPred = Math.max(0, await JMENI.proHrace(firma.id, stavu(firma)));
    const uz = await prodanyPodil(firma.id);
    const investoru = await prisma.gameEquity.count({ where: { firma_id: firma.id, stav: 'bezi' } });
    data = { podil,
      hodnota_pred: Math.round(hodnotaPred),
      hodnota_po: Math.round(hodnotaPred + cena),
      podil_dle_ceny: Math.round(PODILY.podilDleCeny(hodnotaPred, cena) * 1000) / 1000,
      prodano_pred: Math.round(uz * 1000) / 1000,
      redi_se: investoru,
      po_prodeji: podil,
      vetsina: podil > PODIL_VETSINA + 1e-9 };
  } else if (predmet === 'odkup') {
    // Zpětný odkup je obchod jako každý jiný: souhlasit musí obě strany a cenu
    // si řeknou samy. Kupuje vždycky majitel firmy, prodává podílník.
    const e = await prisma.gameEquity.findUnique({ where: { id: parseInt(b.equity_id, 10) || 0 } });
    if (!e || e.stav !== 'bezi') return res.status(409).json({ error: stx(req)('server.takovy_podil_uz_nebezi') });
    const kupujiciId = smer === 'koupim' ? req.player.id : to_id;
    const prodavajiciId = smer === 'koupim' ? to_id : req.player.id;
    if (e.firma_id !== kupujiciId || e.investor_id !== prodavajiciId) {
      return res.status(409).json({ error: stx(req)('server.tenhle_podil_spolu_nedrzite_odkup_kupuje') });
    }
    data = { equity_id: e.id, podil: e.podil, cena_puvodni: e.cena, vyplaceno: e.vyplaceno };
  } else if (predmet === 'prevod') {
    // Podíl v cizí firmě je majetek investora jako každý jiný — může ho prodat
    // dál komukoli. Firma do toho nemluví; kdyby musela kývnout, byl by podíl
    // neprodejný pokaždé, když má její majitel zrovna jiné starosti.
    const e = await prisma.gameEquity.findUnique({ where: { id: parseInt(b.equity_id, 10) || 0 } });
    if (!e || e.stav !== 'bezi') return res.status(409).json({ error: stx(req)('server.takovy_podil_uz_nebezi_2') });
    const kupujiciId = smer === 'koupim' ? req.player.id : to_id;
    const prodavajiciId = smer === 'koupim' ? to_id : req.player.id;
    if (e.investor_id !== prodavajiciId) {
      return res.status(409).json({ error: stx(req)('server.ten_podil_prodavajici_nedrzi') });
    }
    if (e.firma_id === kupujiciId) {
      return res.status(409).json({ error: stx(req)('server.majitel_firmy_si_podil_bere_zpatky') });
    }
    // Nabídnout jde i kus drženého podílu — po procentech, stejně jako v dražbě.
    // Když klient nic nepošle, nabízí se celý.
    let podilP = b.podil == null ? e.podil : Math.round(Number(b.podil) * 1000) / 1000;
    if (!(podilP > 0)) return res.status(400).json({ error: stx(req)('server.kolik_procent_podilu_nabizis') });
    if (podilP > e.podil + 1e-9) {
      return res.status(409).json({ error: stx(req)('server.prodavajici_drzi_jen') + pct(e.podil) + ' %.' });
    }
    // Zbytek pod desetinou procenta nemá cenu držet — vezme se to celé.
    if (e.podil - podilP < 0.001) podilP = e.podil;
    // Pořizovací cena a vyplacené se v nabídce krátí na nabízený kus, ať druhá
    // strana nevidí čísla za celý balík.
    const dilP = (v) => Math.round((Number(v) || 0) * (podilP / e.podil));
    data = { equity_id: e.id, podil: podilP, cena_puvodni: dilP(e.cena),
      vyplaceno: dilP(e.vyplaceno), firma_id: e.firma_id, firma_nick: e.firma_nick };
  }
  // Kdo věc má: u „koupim" ji má ten druhý, u „prodam" ji mám já.
  const majitel = smer === 'koupim' ? druhy : req.player;
  const chyba = await zkontroluj(nab, majitel, stx(req));
  if (chyba) return res.status(409).json({ error: chyba });
  // Co se vlastně nabízí. „prádlomat na místě" bez dalšího slova je nabídka
  // naslepo: kupující nevidí jaký stroj, kde stojí, co se tam platí na nájmu
  // ani jestli na něm vázne dluh. Zapíše se to proto do nabídky ve chvíli
  // jejího vzniku. Čísla jsou k dnešku — závazné je až přepočtení při přijetí.
  if (predmet === 'pradlomat') {
    const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: nab.spot_id || '' } });
    const d = await DLUH.naMiste(prisma, majitel, nab.spot_id);
    data = Object.assign({}, data || {}, { dluh: d.celkem,
      dluh_banka: d.banka, dluh_zastava: d.zastava },
      c ? { misto: {
        name: c.name || null, model: c.model || null, area_key: c.area_key || null,
        score: c.score == null ? null : c.score,
        rent: Math.max(0, Math.round(c.rent || 0)),
        lat: c.lat == null ? null : c.lat, lon: c.lon == null ? null : c.lon,
        // Vlastní zem se neplatí; cizí zem pod sebou znamená nájem majiteli.
        pozemek: !!c.pozemek, cizi_zem: !!c.pozemek_majitel_id,
      } } : {});
  }
  // Karty přihozené k ceně platí vždycky ten, kdo kupuje.
  const platici = smer === 'koupim' ? req.player : druhy;
  for (const k of karty) {
    const m = await prisma.gameCard.count({ where: { player_id: platici.id, kind: k,
      used_at: null, puvod: null } });
    if (!m) return res.status(409).json({ error: stx(req)('server.karta_chybi_platicimu', { p1: k }) });
  }

  // Platím-li já, musí na to být volná hotovost — jinak je nabídka od začátku mrtvá.
  const platimJa = predmet === 'pujcka' ? smer === 'prodam' : smer === 'koupim';
  if (platimJa && cena > 0) {
    const chybi = await hotovostStaci(req.player, cena, null, stx(req));
    if (chybi) return res.status(409).json({ error: chybi });
  }

  const t = await prisma.gameTrade.create({ data: {
    from_id: req.player.id, from_nick: req.player.nick, to_id, to_nick: druhy.nick,
    smer, predmet, model: nab.model,
    // U pobočky nese její název sloupec spot_id — nový sloupec kvůli tomu nezakládáme.
    spot_id: predmet === 'pobocka' ? nab.pobocka : nab.spot_id, card_kind: nab.card_kind,
    cena, karty, data, vzkaz: s(b.vzkaz, 200) || null,
  } });
  // AI hlídání vzkazu (na pozadí; při škodě/podezření jde upozornění do Velína)
  require('../services/game/pristupy').zapis(req, req.player.id, 'nabidka', t.id);
  if (t.vzkaz) require('../services/game/moderace').zkontroluj({ player: req.player, zdroj: 'vzkaz', refId: t.id, text: t.vzkaz, komu: druhy.nick });
  res.json({ ok: true, trade: verejny(t, req.player.id, await firmyPro(t)) });
}));

// POST /trade/:id/counter { cena, karty[], vzkaz } — protinávrh (otočí se role)
router.post('/trade/:id/counter', hrac, api(async (req, res) => {
  const t = await prisma.gameTrade.findUnique({ where: { id: parseInt(req.params.id, 10) } });
  if (!t) return res.status(404).json({ error: stx(req)('server.nabidka_nenalezena') });
  if (t.to_id !== req.player.id) return res.status(403).json({ error: stx(req)('server.tahle_nabidka_neni_pro_tebe') });
  if (t.stav !== 'ceka') return res.status(409).json({ error: stx(req)('server.tahle_nabidka_uz_neni_ve_hre') });
  const b = req.body || {};   // větev pro podíl níž na něj spoléhá — bez toho spadne na „b is not defined"
  const cena = Math.max(0, Math.min(MAX_CENA, Math.round(Number((req.body || {}).cena) || 0)));
  const karty = Array.isArray((req.body || {}).karty) ? (req.body || {}).karty.map((x) => s(x, 24)).filter(Boolean).slice(0, 10) : [];
  if (!cena && !karty.length) return res.status(400).json({ error: stx(req)('server.protinavrh_potrebuje_cenu_nebo_kartu') });

  // Směr se prohodí, takže se prohodí i to, kdo platí.
  const novySmer = t.smer === 'koupim' ? 'prodam' : 'koupim';
  // Podmínky půjčky a podílu jdou s předmětem — jinak by protinávrh udělal
  // z dvacetiprocentní půjčky na rok bezúročnou na měsíc.
  let data = t.data || null;
  // U prádlomatu se místo i dluh počítají znovu. Protinávrh je nová nabídka
  // za novou cenu a mezitím mohl přibýt úvěr; a nabídky vyvěšené dřív, než
  // se tohle začalo zapisovat, by si přes protinávrh nesly prázdno dál —
  // kupující by zase koukal na holé „prádlomat na místě".
  if (t.predmet === 'pradlomat') {
    // Věc má pořád tentýž hráč, ať se směr prohodí jakkoli: u „koupim"
    // ji má příjemce (tedy já), u „prodam" odesílatel.
    const majitel = t.smer === 'koupim' ? req.player
      : await prisma.gamePlayer.findUnique({ where: { id: t.from_id } });
    if (majitel) {
      const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: t.spot_id || '' } });
      const dl = await DLUH.naMiste(prisma, majitel, t.spot_id);
      data = Object.assign({}, data || {}, { dluh: dl.celkem,
        dluh_banka: dl.banka, dluh_zastava: dl.zastava },
        c ? { misto: {
          name: c.name || null, model: c.model || null, area_key: c.area_key || null,
          score: c.score == null ? null : c.score,
          rent: Math.max(0, Math.round(c.rent || 0)),
          lat: c.lat == null ? null : c.lat, lon: c.lon == null ? null : c.lon,
          pozemek: !!c.pozemek, cizi_zem: !!c.pozemek_majitel_id,
        } } : {});
    }
  }
  if (t.predmet === 'pujcka') {
    const d = Object.assign({}, data || {});
    if (cena < PUJCKA_MIN) {
      return res.status(400).json({ error: stx(req)('server.nejmensi_pujcka_je_2') + PUJCKA_MIN.toLocaleString('cs-CZ') + ' L$.' });
    }
    // Zástavu dává dlužník — a po prohození směru se pozná stejně jako u nabídky.
    const dluznikJaJa = novySmer === 'koupim';
    const zast = s((req.body || {}).zastava, 120);
    if (zast === '-') { d.zastava = null; d.zastava_nazev = null; }
    else if (zast) {
      if (!dluznikJaJa) return res.status(409).json({ error: stx(req)('server.zastavu_muze_dat_jen_ten_kdo') });
      const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: zast } });
      if (!c || c.player_id !== req.player.id) {
        return res.status(409).json({ error: stx(req)('server.zastavou_muze_byt_jen_tvuj_pradlomat') });
      }
      d.zastava = zast; d.zastava_nazev = c.name || zast;
      d.zadam_zastavu = false;      // požadavek je splněný, zástava je na stole
    }
    d.splatka = anuita(cena, Math.max(0, Number(d.urok) || 0), Math.max(1, Math.round(Number(d.mesicu) || 1)));
    data = d;
  }
  // U podílu se dá smlouvat i o procentech, nejen o ceně — „beru, ale za deset
  // procent" je stejně legitimní protinávrh jako jiná cena.
  if (t.predmet === 'podil' && b.podil != null) {
    const podil = Math.max(PODIL_MIN, Math.min(PODIL_MAX, Number(b.podil) || 0));
    // Prodává majitel firmy: u „koupim" je to protistrana, u „prodam" já.
    const firmaId = novySmer === 'koupim' ? t.from_id : req.player.id;
    const uz = await prodanyPodil(firmaId);
    if (uz + podil > PODIL_MAX + 1e-9) {
      return res.status(409).json({ error: stx(req)('server.z_firmy_je_prodano_uz_pct', { p1: Math.round(uz * 100) }) });
    }
    const kupujiciId = novySmer === 'koupim' ? req.player.id : t.from_id;
    const po = (await podilInvestora(firmaId, kupujiciId)) + podil;
    data = Object.assign({}, data || {}, { podil, po_prodeji: po,
      vetsina: po > PODIL_VETSINA + 1e-9 });
  }
  // Platím-li po prohození já, musí na to být volná hotovost.
  const platimJa = t.predmet === 'pujcka' ? novySmer === 'prodam' : novySmer === 'koupim';
  if (platimJa && cena > 0) {
    const chybi = await hotovostStaci(req.player, cena, t.id, stx(req));
    if (chybi) return res.status(409).json({ error: chybi });
  }

  let novy;
  try {
  novy = await prisma.$transaction(async (tx) => {
    // Protinávrh starou nabídku zavírá — a zavřít ji smí jen ten, kdo ji
    // zastihl ještě čekající.
    SOUBEH.zamkni(await tx.gameTrade.updateMany({ where: { id: t.id, stav: 'ceka' },
      data: { stav: 'protinavrh', resolved_at: new Date() } }),
      'server.tahle_nabidka_uz_neni_ve_hre');
    // Předmět i směr zůstávají, jen se prohodí, kdo komu píše.
    return tx.gameTrade.create({ data: {
      from_id: req.player.id, from_nick: req.player.nick, to_id: t.from_id, to_nick: t.from_nick,
      smer: novySmer,
      predmet: t.predmet, model: t.model, spot_id: t.spot_id, card_kind: t.card_kind,
      cena, karty, data, vzkaz: s((req.body || {}).vzkaz, 200) || null, parent_id: t.id,
    } });
  });
  } catch (e) { if (SOUBEH.odpoved(e, res, stx(req))) return; throw e; }
  if (novy) require('../services/game/pristupy').zapis(req, req.player.id, 'protinavrh', novy.id);
  if (novy && novy.vzkaz) require('../services/game/moderace').zkontroluj({ player: req.player, zdroj: 'vzkaz', refId: novy.id, text: novy.vzkaz, komu: t.from_nick });
  res.json({ ok: true, trade: verejny(novy, req.player.id, await firmyPro(novy)) });
}));

// POST /trade/:id/decline — odmítnutí
router.post('/trade/:id/decline', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const t = await prisma.gameTrade.findUnique({ where: { id } });
  if (!t) return res.status(404).json({ error: stx(req)('server.nabidka_nenalezena_2') });
  if (t.to_id !== req.player.id && t.from_id !== req.player.id) return res.status(403).json({ error: stx(req)('server.tahle_nabidka_neni_tvoje') });
  if (t.stav !== 'ceka') return res.status(409).json({ error: stx(req)('server.tahle_nabidka_uz_neni_ve_hre_2') });
  // Podmíněně: mezi kontrolou a zápisem ji mohl protějšek přijmout. Pak je
  // převod hotový a přepsat stav na „odmítnuto" by o něm lhalo.
  const r = await prisma.gameTrade.updateMany({ where: { id, stav: 'ceka' },
    data: { stav: t.from_id === req.player.id ? 'zruseno' : 'odmitnuto', resolved_at: new Date() } });
  if (r.count !== 1) {
    return res.status(409).json({ error: stx(req)('server.tahle_nabidka_uz_neni_ve_hre_2') });
  }
  res.json({ ok: true });
}));

// POST /trade/:id/accept — přijetí a samotný převod
// Doplacení toho, co na prádlomatu vázne, z ceny. Volá to obchod i dražba —
// když se změní jedno, musí se i druhé. Vrací doručenky k zapsání a to, co
// z ceny zbyde prodávajícímu.
async function doplatDluhZCeny(tx, prodavajici, spotId, cena) {
  const vse = Math.max(0, Math.round(Number(cena) || 0));
  const vazne = await DLUH.naMiste(tx, prodavajici, spotId);
  if (!vazne.celkem) return { davky: [], prodavajicimu: vse };
  const d = DLUH.rozdel(vse, vazne);
  const davky = [];
  const doplacene = new Set(d.pujcky.map((x) => x.id));
  // Na co cena nestačila: zástava stejně mizí, prádlomat je pryč. Věřitel
  // se to musí dozvědět hned — ne až mu při nezaplacené splátce zůstane
  // místo stroje jenom vymáhání.
  for (const pj of vazne.pujcky) {
    if (doplacene.has(pj.id)) continue;
    await tx.gameLoan.update({ where: { id: pj.id }, data: { zastava_spot: null } });
    davky.push({ player_id: pj.lender_id, kind: 'zprava', amount: null,
      popis: prodavajici.nick + ' prodal zastavený prádlomat — půjčka běží dál bez zástavy',
      text_kod: 'dor.zastava_zmizela_pujcka_bezi', text_data: { p1: prodavajici.nick } });
  }
  for (const pj of d.pujcky) {
    await tx.gameLoan.update({ where: { id: pj.id },
      data: { stav: 'splaceno', splaceno: pj.mesicu, zmeskano: 0, zastava_spot: null } });
    davky.push({ player_id: pj.lender_id, kind: 'cash', amount: pj.zaplatit,
      popis: prodavajici.nick + ' prodal zastavený prádlomat a půjčku doplatil',
      text_kod: 'dor.zastava_prodana_pujcka_doplacena', text_data: { p1: prodavajici.nick } });
    davky.push({ player_id: prodavajici.id, kind: 'zprava', amount: null,
      popis: 'Z ceny se doplatila půjčka — ' + pj.lender_nick,
      text_kod: 'dor.z_ceny_doplacena_pujcka', text_data: { p1: pj.lender_nick, penize: pj.zaplatit } });
  }
  if (d.banka > 0) {
    // Bankovní úvěr zná jen hra. Dostane pokyn s částkou i místem a splatí,
    // co na tom místě opravdu má; co přebude, vrátí do hotovosti.
    davky.push({ player_id: prodavajici.id, kind: 'uver_splatka',
      spot_id: spotId, amount: d.banka,
      popis: 'Z ceny se doplatil úvěr na ' + (spotId || ''),
      text_kod: 'dor.z_ceny_doplacen_uver', text_data: { penize: d.banka } });
  }
  return { davky, prodavajicimu: d.prodavajicimu };
}

router.post('/trade/:id/accept', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const t = await prisma.gameTrade.findUnique({ where: { id } });
  if (!t) return res.status(404).json({ error: stx(req)('server.nabidka_nenalezena_3') });
  if (t.to_id !== req.player.id) return res.status(403).json({ error: stx(req)('server.prijmout_ji_muze_jen_ten_komu') });
  if (t.stav === 'ceka') require('../services/game/pristupy').zapis(req, req.player.id, 'prijeti', t.id);
  if (t.stav !== 'ceka') return res.status(409).json({ error: stx(req)('server.tahle_nabidka_uz_neni_ve_hre_3') });

  const odesilatel = await prisma.gamePlayer.findUnique({ where: { id: t.from_id } });
  if (!odesilatel || odesilatel.disabled) return res.status(409).json({ error: stx(req)('server.druhy_hrac_uz_nehraje') });

  // Kdo je kdo: u „koupim" kupuje odesílatel, u „prodam" kupuje příjemce.
  const kupujici = t.smer === 'koupim' ? odesilatel : req.player;
  const prodavajici = t.smer === 'koupim' ? req.player : odesilatel;

  const chyba = await zkontroluj(t, prodavajici, stx(req));
  if (chyba) {
    await prisma.gameTrade.update({ where: { id }, data: { stav: 'neplatne', resolved_at: new Date() } });
    return res.status(409).json({ error: chyba });
  }
  // Má kupující na to? Čteme z jeho poslední uložené hry — není to neprůstřelné,
  // ale zachytí to poctivý omyl.
  // U půjčky dává peníze ten, od koho se „kupují" — tedy věřitel.
  const platici = t.predmet === 'pujcka' ? prodavajici : kupujici;
  const hotovost = Math.round((stavu(platici).cash) || 0);
  if (t.cena > hotovost) {
    return res.status(409).json({ error: stx(req)(t.predmet === 'pujcka'
      ? 'server.veritel_nema_dost_hotovosti' : 'server.kupujici_nema_dost_hotovosti',
      { penize: hotovost }) });
  }
  // Odkup: podíl musí pořád běžet a držet ho spolu ti dva, co se domlouvají.
  let odkupEq = null;
  if (t.predmet === 'odkup') {
    odkupEq = await prisma.gameEquity.findUnique({ where: { id: ((t.data || {}).equity_id) || 0 } });
    if (!odkupEq || odkupEq.stav !== 'bezi'
      || odkupEq.firma_id !== kupujici.id || odkupEq.investor_id !== prodavajici.id) {
      await prisma.gameTrade.update({ where: { id }, data: { stav: 'neplatne', resolved_at: new Date() } });
      return res.status(409).json({ error: stx(req)('server.ten_podil_uz_mezi_vami_nebezi') });
    }
  }
  // Převod podílu na třetího: musí pořád běžet a pořád ho musí držet prodávající.
  let prevodEq = null;
  if (t.predmet === 'prevod') {
    prevodEq = await prisma.gameEquity.findUnique({ where: { id: ((t.data || {}).equity_id) || 0 } });
    if (!prevodEq || prevodEq.stav !== 'bezi' || prevodEq.investor_id !== prodavajici.id
      || prevodEq.firma_id === kupujici.id) {
      await prisma.gameTrade.update({ where: { id }, data: { stav: 'neplatne', resolved_at: new Date() } });
      return res.status(409).json({ error: stx(req)('server.ten_podil_uz_takhle_nebezi') });
    }
  }
  if (t.predmet === 'podil') {
    const uz = await prodanyPodil(prodavajici.id);
    const p = Number((t.data || {}).podil) || 0;
    if (uz + p > PODIL_MAX + 1e-9) {
      await prisma.gameTrade.update({ where: { id }, data: { stav: 'neplatne', resolved_at: new Date() } });
      return res.status(409).json({ error: stx(req)('server.z_firmy_je_mezitim_prodano_uz') + Math.round(uz * 100) + ' %.' });
    }
  }
  let zastavaSpot = t.predmet === 'pujcka' ? ((t.data || {}).zastava || null) : null;
  let zastavaNazev = t.predmet === 'pujcka' ? ((t.data || {}).zastava_nazev || null) : null;
  const zastavaPodil = t.predmet === 'pujcka' ? (Number((t.data || {}).zastava_podil) || null) : null;
  // Konverze volný podíl nepotřebuje — vydává se nový — takže se tu na nic
  // neptáme. Stačí, že se vejde do stropu, který platí i pro vstup.
  const konverzePodil = t.predmet === 'pujcka'
    ? (Number((t.data || {}).konverze_podil) ? Math.min(VSTUP_MAX, Number((t.data || {}).konverze_podil)) : null)
    : null;
  // Mezi vystavením a přijetím mohl podílník zákaz zapnout. Rozhoduje stav
  // v okamžiku, kdy zástava doopravdy vzniká — tedy teď.
  if (zastavaSpot || zastavaPodil || konverzePodil) {
    const blokuje = await blokujeZastavu(kupujici.id);
    if (blokuje) {
      return res.status(409).json({ error: stx(req)('server.zastavu_blokuje_podilnik', { p1: blokuje }) });
    }
  }
  if (zastavaPodil) {
    // Od vystavení nabídky mohl dlužník podíl prodat jinam. Zastavit se dá
    // jen to, co je pořád volné.
    const volne = PODIL_MAX - await prodanyPodil(kupujici.id);
    if (zastavaPodil > volne + 1e-9) {
      await prisma.gameTrade.update({ where: { id }, data: { stav: 'neplatne', resolved_at: new Date() } });
      return res.status(409).json({ error: stx(req)('server.na_zastavu_podilem_uz_nema',
        { p1: Math.round(zastavaPodil * 100), p2: Math.round(Math.max(0, volne) * 100) }) });
    }
  }
  if (zastavaSpot) {
    const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: zastavaSpot } });
    if (!c || c.player_id !== kupujici.id) {
      await prisma.gameTrade.update({ where: { id }, data: { stav: 'neplatne', resolved_at: new Date() } });
      return res.status(409).json({ error: stx(req)('server.zastaveny_pradlomat_uz_dluznikovi_nepatri') });
    }
  } else if (t.predmet === 'pujcka' && (t.data || {}).zadam_zastavu) {
    // Věřitel si zástavu vymínil, ale vybrat ji může jen dlužník — ten ví,
    // který prádlomat je ochotný dát v sázku.
    if (req.player.id !== kupujici.id) {
      return res.status(409).json({ error: stx(req)('server.dluznik_nevybral_zastavu_cela') });
    }
    const z = s((req.body || {}).zastava, 120);
    if (!z) {
      return res.status(409).json({ error: stx(req)('server.veritel_u_tehle_pujcky_chce_zastavu') });
    }
    const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: z } });
    if (!c || c.player_id !== kupujici.id) {
      return res.status(409).json({ error: stx(req)('server.zastavou_muze_byt_jen_tvuj_postaveny') });
    }
    zastavaSpot = z; zastavaNazev = c.name || z;
  }

  const karty = Array.isArray(t.karty) ? t.karty : [];
  const tx = stx(req);
  const popisPredmetu = t.predmet === 'stroj' ? (t.model || '').toUpperCase()
    : t.predmet === 'pradlomat' ? tx('predmet.pradlomat')
    : t.predmet === 'pozemek' ? tx('predmet.pozemek', { p1: (t.spot_id || '') })
    : t.predmet === 'pobocka' ? tx('predmet.pobocku', { p1: (t.spot_id || '') })
    : t.predmet === 'pujcka' ? tx('predmet.pujcku')
    : t.predmet === 'podil' ? tx('predmet.podil_pct', { p1: Math.round(((t.data || {}).podil || 0) * 100) })
    : t.predmet === 'vstup' ? tx('predmet.vstup_pct', { p1: Math.round(((t.data || {}).podil || 0) * 100) })
    : t.predmet === 'odklad' ? tx('predmet.odklad_mesicu', { p1: ((t.data || {}).odklad_mesicu || 1) })
    : t.predmet === 'vyrovnani' ? tx('predmet.vyrovnani')
    // Karta je poslední známý předmět, ne odkladiště pro všechno ostatní:
    // dokud byla ve větvi „co zbyde", ukázal se každý nový druh obchodu
    // jako „karta" bez názvu — v nabídce i v doručence.
    : t.predmet !== 'karta' ? String(t.predmet || '?')
    : t.predmet === 'odkup' ? tx('predmet.odkup_pct', { p1: Math.round(((t.data || {}).podil || 0) * 100) })
    : t.predmet === 'prevod' ? tx('predmet.podil_pct_firma',
      { p1: pct((t.data || {}).podil), p2: ((t.data || {}).firma_nick || '') })
    : tx('predmet.karta');

  // Čí vlastnictví se tímhle obchodem může pohnout. U podílu a vstupu je to
  // firma prodávajícího, u odkupu a převodu ta, ke které se podíl váže.
  const auditFirma = t.predmet === 'podil' || t.predmet === 'vstup' ? prodavajici.id
    : t.predmet === 'odkup' ? (odkupEq && odkupEq.firma_id)
    : t.predmet === 'prevod' ? (prevodEq && prevodEq.firma_id)
    : null;

  try {
  await prisma.$transaction(async (tx) => {
    // Nabídku zabereme hned prvním zápisem, ne až na konci. Kontrola
    // „stav je ceka" nahoře proběhla před pár desetinami vteřiny a mezitím
    // ji mohl přijmout druhý klik nebo druhý člověk; teprve tohle rozhodne,
    // kdo ji má. Když nezabere, transakce padá a nepřevede se nic.
    SOUBEH.zamkni(await tx.gameTrade.updateMany({ where: { id, stav: 'ceka' },
      data: { stav: 'prijato', resolved_at: new Date() } }),
      'server.tahle_nabidka_uz_neni_ve_hre_3');
    // Otisk před změnou. Zapisuje se uvnitř transakce: buď se stane převod
    // i jeho záznam, nebo ani jedno.
    const auditPred = auditFirma ? await AUDIT.otisk(tx, auditFirma) : null;
    // 1. karty přihozené k ceně → od kupujícího prodávajícímu
    for (const k of karty) {
      const c = await tx.gameCard.findFirst({ where: { player_id: kupujici.id, kind: k,
        used_at: null, puvod: null }, orderBy: { id: 'asc' } });
      if (!c) throw new Error(stx(req)('server.karta_se_ztratila', { p1: k }));
      await tx.gameCard.update({ where: { id: c.id }, data: { player_id: prodavajici.id } });
    }
    // 2. samotný předmět
    if (t.predmet === 'karta') {
      const c = await tx.gameCard.findFirst({ where: { player_id: prodavajici.id,
        kind: t.card_kind, used_at: null, puvod: null }, orderBy: { id: 'asc' } });
      if (!c) throw new Error(stx(req)('server.karta_se_ztratila_2'));
      await tx.gameCard.update({ where: { id: c.id }, data: { player_id: kupujici.id } });
    } else if (t.predmet === 'stroj') {
      await tx.gameDelivery.createMany({ data: [
        { player_id: prodavajici.id, trade_id: t.id, kind: 'stock', model: t.model, amount: -1, popis: 'Prodal jsi ' + popisPredmetu,
      text_kod: 'dor.prodal_jsi', text_data: { p1: popisPredmetu } },
        { player_id: kupujici.id, trade_id: t.id, kind: 'stock', model: t.model, amount: 1, popis: 'Koupil jsi ' + popisPredmetu },
      ] });
    } else if (t.predmet === 'pradlomat') {
      const c = await tx.gameSpotClaim.update({ where: { spot_id: t.spot_id },
        data: { player_id: kupujici.id, nick: kupujici.nick } });
      await tx.gameDelivery.createMany({ data: [
        { player_id: prodavajici.id, trade_id: t.id, kind: 'unit_remove', spot_id: t.spot_id, popis: 'Prodal jsi prádlomat ' + (c.name || '') , text_kod: 'dor.prodal_jsi_pradlomat', text_data: { p1: (c.name || '') }},
        { player_id: kupujici.id, trade_id: t.id, kind: 'unit_add', spot_id: t.spot_id, model: c.model,
          data: { name: c.name, lat: c.lat, lon: c.lon, rent: c.rent, area_key: c.area_key },
          popis: 'Koupil jsi prádlomat ' + (c.name || '') , text_kod: 'dor.koupil_jsi_pradlomat', text_data: { p1: (c.name || '') }},
      ] });
    } else if (t.predmet === 'pozemek') {
      const davky = await prevedPozemek(tx, t.spot_id, prodavajici, kupujici, t.data);
      await tx.gameDelivery.createMany({ data: davky.map((d) => ({ ...d, trade_id: t.id })) });
    } else if (t.predmet === 'pobocka') {
      // Pobočka se přesouvá přes doručenky — stav hry si ji přepíše sám.
      await tx.gameDelivery.createMany({ data: [
        { player_id: prodavajici.id, trade_id: t.id, kind: 'pobocka_remove', spot_id: t.spot_id,
          popis: 'Prodal jsi pobočku ' + (t.spot_id || '') , text_kod: 'dor.prodal_jsi_pobocku', text_data: { p1: (t.spot_id || '') }},
        { player_id: kupujici.id, trade_id: t.id, kind: 'pobocka_add', spot_id: t.spot_id,
          popis: 'Koupil jsi pobočku ' + (t.spot_id || '') , text_kod: 'dor.koupil_jsi_pobocku', text_data: { p1: (t.spot_id || '') }},
      ] });
    }
    // 3a. půjčka: peníze jdou od věřitele dlužníkovi a rozjede se splátkový kalendář
    if (t.predmet === 'pujcka') {
      const d = t.data || {};
      const mesicu = Math.max(1, Math.round(Number(d.mesicu) || 1));
      const urok = Math.max(0, Number(d.urok) || 0);
      const splatka = Math.max(1, Math.round(Number(d.splatka) || anuita(t.cena, urok, mesicu)));
      await tx.gameLoan.create({ data: {
        trade_id: t.id,
        lender_id: prodavajici.id, lender_nick: prodavajici.nick,
        borrower_id: kupujici.id, borrower_nick: kupujici.nick,
        castka: t.cena, urok, mesicu, splatka,
        zastava_spot: zastavaSpot, zastava_nazev: zastavaNazev,
        zastava_podil: zastavaPodil, konverze_podil: konverzePodil,
        dalsi_at: new Date(Date.now() + MESIC_MS),
      } });
      await tx.gameDelivery.createMany({ data: [
        { player_id: prodavajici.id, trade_id: t.id, kind: 'cash', amount: -t.cena,
          popis: 'Půjčil jsi ' + kupujici.nick , text_kod: 'dor.pujcil_jsi', text_data: { p1: kupujici.nick }},
        { player_id: kupujici.id, trade_id: t.id, kind: 'cash', amount: t.cena,
          popis: 'Půjčka od ' + prodavajici.nick , text_kod: 'dor.pujcka_od', text_data: { p1: prodavajici.nick }},
      ] });
      return;
    }
    // 3b. podíl: investor zaplatí majiteli a od příštího herního měsíce s ním
    // nese zisk i ztrátu.
    if (t.predmet === 'podil') {
      const podil = Number((t.data || {}).podil) || 0;
      await tx.gameEquity.create({ data: {
        trade_id: t.id,
        investor_id: kupujici.id, investor_nick: kupujici.nick,
        firma_id: prodavajici.id, firma_nick: prodavajici.nick,
        podil, cena: t.cena, dalsi_at: new Date(Date.now() + MESIC_MS),
      } });
    }
    // 3b1. odklad: splátka se posune a zmeškané se odpustí. Je to jediné
    // místo, kde se počítadlo zmeškaných vrací na nulu — dohodou obou stran.
    // Proto se taky hned ověřuje, že půjčka pořád běží a pořád patří těmhle
    // dvěma: od vystavení nabídky mohla propadnout.
    if (t.predmet === 'odklad') {
      const pid = parseInt((t.data || {}).loan_id, 10) || 0;
      const mes = Math.max(1, Math.min(ODKLAD_MAX_MESICU, Math.round(Number((t.data || {}).odklad_mesicu) || 1)));
      const pujcka = await tx.gameLoan.findUnique({ where: { id: pid } });
      if (!pujcka || pujcka.stav !== 'bezi'
        || pujcka.borrower_id !== kupujici.id || pujcka.lender_id !== prodavajici.id) {
        throw new Error('odklad-neplatny');
      }
      await tx.gameLoan.update({ where: { id: pid }, data: {
        zmeskano: 0,
        dalsi_at: new Date(Math.max(Date.now(), new Date(pujcka.dalsi_at).getTime()) + mes * MESIC_MS),
      } });
      await tx.gameDelivery.createMany({ data: [
        { player_id: kupujici.id, trade_id: t.id, kind: 'zprava',
          popis: prodavajici.nick + ' ti odložil splátku', text_kod: 'dor.odklad_tobe',
          text_data: { p1: prodavajici.nick, p2: mes } },
        { player_id: prodavajici.id, trade_id: t.id, kind: 'zprava',
          popis: 'Odložil jsi splátku ' + kupujici.nick, text_kod: 'dor.odklad_tvuj',
          text_data: { p1: kupujici.nick, p2: mes } },
      ] });
    }
    // 3b1b. předčasné vyrovnání: dlužník zaplatil dohodnutou částku a půjčka
    // tím končí. Peníze projdou běžnou cestou níž — tady se jen zavírá.
    // Ověřuje se znovu, komu půjčka patří a že pořád běží: od vystavení
    // nabídky mohla být doplacena nebo propadnout.
    if (t.predmet === 'vyrovnani') {
      const pid = parseInt((t.data || {}).loan_id, 10) || 0;
      const pujcka = await tx.gameLoan.findUnique({ where: { id: pid } });
      if (!pujcka || pujcka.stav !== 'bezi'
        || pujcka.lender_id !== prodavajici.id || pujcka.borrower_id !== kupujici.id) {
        throw new Error('vyrovnani-neplatne');
      }
      await tx.gameLoan.update({ where: { id: pid },
        data: { stav: 'splaceno', splaceno: pujcka.mesicu, zmeskano: 0 } });
      await tx.gameDelivery.createMany({ data: [
        { player_id: kupujici.id, trade_id: t.id, kind: 'zprava',
          popis: 'Vyrovnal jsi půjčku s ' + prodavajici.nick, text_kod: 'dor.vyrovnani_tvoje',
          text_data: { p1: prodavajici.nick } },
        { player_id: prodavajici.id, trade_id: t.id, kind: 'zprava',
          popis: kupujici.nick + ' vyrovnal půjčku', text_kod: 'dor.vyrovnani_prislo',
          text_data: { p1: kupujici.nick } },
      ] });
    }
    // 3b2. kapitálový vstup: peníze jdou majiteli firmy a investor za ně
    // dostane nově vydaný podíl. Dosavadní podíly se musí PŘEPOČÍTAT, ne jen
    // doplnit o nový — jinak by součet přerostl sto procent, nebo by se
    // někomu potichu ubralo. Krátí se podíl, ne pořizovací cena a vyplacené
    // dividendy: ty jsou historie a ředěním se nemění.
    if (t.predmet === 'vstup') {
      const f = Math.max(VSTUP_MIN, Math.min(VSTUP_MAX, Number((t.data || {}).podil) || 0));
      const stavajici = await tx.gameEquity.findMany({
        where: { firma_id: prodavajici.id, stav: 'bezi' },
        select: { id: true, podil: true, investor_id: true },
      });
      for (const e of PODILY.redeni(stavajici, f)) {
        await tx.gameEquity.update({ where: { id: e.id }, data: { podil: e.podil } });
      }
      await tx.gameEquity.create({ data: {
        trade_id: t.id,
        investor_id: kupujici.id, investor_nick: kupujici.nick,
        firma_id: prodavajici.id, firma_nick: prodavajici.nick,
        podil: f, cena: t.cena, dalsi_at: new Date(Date.now() + MESIC_MS),
      } });
      // Dosavadním podílníkům to musí někdo říct. Zředili se a nikdo se jich
      // neptal — doručenka bez peněz je jediné místo, kde se to dozvědí.
      const komu = PODILY.redeni(stavajici, f).filter((e) => e.investor_id !== kupujici.id);
      if (komu.length) {
        await tx.gameDelivery.createMany({ data: komu.map((e) => ({
          player_id: e.investor_id, trade_id: t.id, kind: 'cash', amount: 0,
          popis: 'Do firmy ' + prodavajici.nick + ' vstoupil nový investor, tvůj podíl se zředil',
          text_kod: 'dor.redeni_podilu',
          text_data: { p1: prodavajici.nick, p2: Math.round(f * 100) },
        })) });
      }
    }
    // 3d. převod: podíl nezaniká, jen mění držitele. Pořizovací cena a vyplaceno
    // se novému majiteli počítají od nuly — jinak by zdědil cizí výnos a jeho
    // „kolik mi to vyneslo" by lhalo. Termín dalšího vyrovnání zůstává, takže
    // nejbližší výplata jde celá tomu, kdo podíl drží v tu chvíli.
    if (t.predmet === 'prevod' && prevodEq) {
      // Nabídnout šel i kus podílu. Kolik se opravdu převádí, se ověřuje až
      // tady — mezitím mohl prodávající část pustit jinudy.
      let podil = Number((t.data || {}).podil);
      if (!(podil > 0) || podil > prevodEq.podil + 1e-9) podil = prevodEq.podil;
      const zbytek = prevodEq.podil - podil;
      // Co zůstává prodávajícímu: pořizovací cena i vyplacené dividendy se
      // krátí ve stejném poměru, jinak by zbytek v knize vypadal dráž, než je.
      const dil = (v) => Math.round((Number(v) || 0) * (zbytek / prevodEq.podil));
      if (zbytek < 1e-9) {
        await tx.gameEquity.update({ where: { id: prevodEq.id }, data: {
          investor_id: kupujici.id, investor_nick: kupujici.nick,
          cena: t.cena, vyplaceno: 0, trade_id: t.id,
        } });
      } else {
        await tx.gameEquity.update({ where: { id: prevodEq.id },
          data: { podil: zbytek, cena: dil(prevodEq.cena), vyplaceno: dil(prevodEq.vyplaceno) } });
        await tx.gameEquity.create({ data: {
          trade_id: t.id,
          investor_id: kupujici.id, investor_nick: kupujici.nick,
          firma_id: prevodEq.firma_id, firma_nick: prevodEq.firma_nick,
          podil, cena: t.cena, dalsi_at: prevodEq.dalsi_at,
        } });
      }
    }
    // 3c. odkup: podíl se uzavírá, peníze pak projdou běžnou cestou níž
    if (t.predmet === 'odkup' && odkupEq) {
      await tx.gameEquity.update({ where: { id: odkupEq.id }, data: { stav: 'odkoupeno' } });
    }
    // 3. peníze
    if (t.cena > 0) {
      const davky = [{ player_id: kupujici.id, trade_id: t.id, kind: 'cash',
        amount: -t.cena, popis: 'Zaplatil jsi za ' + popisPredmetu,
        text_kod: 'dor.zaplatil_jsi_za', text_data: { p1: popisPredmetu } }];
      let prodavajicimu = t.cena;
      // Prádlomat se prodává bez dluhu. Co na něm vázne, se doplatí z ceny
      // dřív, než se prodávajícímu něco připíše — jinak kupující platí
      // stroj a k tomu zdědí cizí splátky.
      if (t.predmet === 'pradlomat') {
        const vyr = await doplatDluhZCeny(tx, prodavajici, t.spot_id, t.cena);
        prodavajicimu = vyr.prodavajicimu;
        vyr.davky.forEach((x) => davky.push(Object.assign({ trade_id: t.id }, x)));
      }
      if (prodavajicimu > 0) {
        davky.push({ player_id: prodavajici.id, trade_id: t.id, kind: 'cash', amount: prodavajicimu,
          popis: 'Utržil jsi za ' + popisPredmetu,
          text_kod: 'dor.utrzil_jsi_za', text_data: { p1: popisPredmetu } });
      }
      await tx.gameDelivery.createMany({ data: davky });
    }
    if (auditPred) {
      await AUDIT.zapis(tx, auditFirma, auditPred,
        { duvod: t.predmet, trade_id: t.id, protistrana_id: kupujici.id });
    }
  });
  } catch (e) { if (SOUBEH.odpoved(e, res, stx(req))) return; throw e; }

  console.log('[game] obchod #' + id + ': ' + prodavajici.nick + ' → ' + kupujici.nick
    + ' · ' + popisPredmetu + ' za ' + t.cena + ' L$' + (karty.length ? ' + ' + karty.length + ' karet' : ''));
  res.json({ ok: true });
}));

// Kolik stojí doplatit půjčku hned. Je to současná hodnota zbývajících splátek:
// dlužník vrátí jistinu, úrok platí jen za dobu, kterou peníze měl. Lichvu
// za předčasné splacení hra nedělá — kdo má, může kdykoli skončit.
// Počítá se na jednom místě: stejné číslo platí i při prodeji zastaveného
// prádlomatu, kde se půjčka doplácí z ceny.
const doplatek = DLUH.doplatek;

// ─── Půjčky a podíly: přehled a odkup ───────────────────────────────────────
// GET /trade/finance → co komu dlužím, kdo dluží mně, kdo má podíl ve mně
// a v kom mám podíl já.

// ─── Veřejná nabídka na odkup podílů ────────────────────────────────────────
// Míří na všechny podílníky firmy najednou. Prodat musí chtít, mlčení je
// odmítnutí a převede se jen to, co kdo doopravdy prodal.
const PREVZETI = require('../services/game/prevzeti');

// POST /trade/prevzeti { firma_id, cena_za_pct, pct, hodin }
router.post('/trade/prevzeti', hrac, api(async (req, res) => {
  const b = req.body || {};
  const firmaId = parseInt(b.firma_id, 10) || 0;
  if (!firmaId || firmaId === req.player.id) {
    return res.status(400).json({ error: stx(req)('server.na_vlastni_firmu_nabidku_nedavas') });
  }
  const firma = await prisma.gamePlayer.findUnique({ where: { id: firmaId } });
  if (!firma || firma.disabled) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });

  const cenaZaPct = Math.max(PREVZETI.CENA_MIN, Math.round(Number(b.cena_za_pct) || 0));
  const pct = Math.max(PREVZETI.PCT_MIN, Math.min(PREVZETI.PCT_MAX, Number(b.pct) || 0));
  const hodin = Math.max(PREVZETI.HODIN_MIN,
    Math.min(PREVZETI.HODIN_MAX, Math.round(Number(b.hodin) || PREVZETI.HODIN_VYCHOZI)));

  // Výstupní nabídka: trvalý odkup zbytku od toho, kdo firmu ovládá. Nemá
  // lhůtu a nevykupuje nikoho násilím — menšina prodat může, ale nemusí.
  // Je to jediná cesta ven z firmy, do které už nikdo jiný neinvestuje.
  const trvala = !!b.trvala;
  if (trvala) {
    const seznam = await pravaFirmy(firmaId);
    if (!PREVZETI.smiVystupni(seznam, req.player.id)) {
      return res.status(403).json({ error: stx(req)('server.vystupni_nabidku_smi_az_od_pct',
        { p1: Math.round(PREVZETI.PRAH_VYSTUPNI * 100) }) });
    }
    // Cena nesmí být pod oceněním firmy. Pod ním už to není nabídka na
    // odchod, ale pokuta za to, že někdo zůstal v menšině.
    const JMENI = require('../services/game/jmeni');
    const jmeni = await JMENI.proHrace(firma.id, stavu(firma));
    const dno = PREVZETI.minCenaZaPct(jmeni);
    if (cenaZaPct < dno) {
      return res.status(409).json({ error: stx(req)('server.vystupni_cena_pod_ocenenim', { p1: dno }) });
    }
  }

  // Jedna běžící nabídka na firmu od jednoho útočníka. Dvě by si navzájem
  // přebíjely cenu a podílník by nevěděl, které věřit.
  const uz = await prisma.gameTender.findFirst({
    where: { utocnik_id: req.player.id, firma_id: firmaId, stav: 'bezi', do: { gt: new Date() } },
  });
  if (uz) return res.status(409).json({ error: stx(req)('server.na_tuhle_firmu_uz_nabidku_mas') });

  // Peníze se doopravdy zamknout nedají — hotovost žije ve stavu hry. Co se
  // ale dá, je nepustit druhý slib z týchž peněz: co zbývá doplatit pod už
  // běžícími nabídkami, se z hotovosti odečítá. Bez toho šlo vyhlásit tři
  // nabídky na tři firmy z jedněch peněz a dvěma podílníkům pak říct, že se
  // to nějak nepovedlo.
  // U trvalé nabídky se dopředu kontrolovat nedá: neví se, kolik jí kdo
  // prodá ani kdy. Hlídá se proto při každém jednotlivém prodeji.
  const potreba = trvala ? 0 : Math.round(pct * 100 * cenaZaPct);
  const REZ = require('../services/game/rezervace');
  const r = await REZ.vejdeSe(req.player, stavu(req.player), potreba);
  if (!r.ok) {
    return res.status(409).json(r.zamceno > 0
      ? { error: stx(req)('server.na_nabidku_mas_zamcene',
        { p1: potreba, p2: r.volne, p3: r.zamceno }) }
      : { error: stx(req)('server.na_celou_nabidku_nemas',
        { p1: potreba, p2: r.hotovost }) });
  }

  const t = await prisma.gameTender.create({ data: {
    utocnik_id: req.player.id, utocnik_nick: req.player.nick,
    firma_id: firma.id, firma_nick: firma.nick,
    cena_za_pct: cenaZaPct, trvala,
    // Trvalá vykupuje, co kdo přinese, a konec nemá.
    max_pct: trvala ? PREVZETI.PCT_MAX : pct,
    do: trvala ? null : new Date(Date.now() + hodin * 3600000),
  } });

  // Podílníkům a majiteli to musí někdo říct — nabídka, o které nikdo neví,
  // je k ničemu a hráč by o ní zjistil, až by bylo po lhůtě.
  const podilnici = await prisma.gameEquity.findMany({
    where: { firma_id: firma.id, stav: 'bezi' }, select: { investor_id: true },
  });
  const komu = Array.from(new Set(podilnici.map((e) => e.investor_id).concat([firma.id])))
    .filter((x) => x !== req.player.id);
  if (komu.length) {
    await prisma.gameDelivery.createMany({ data: komu.map((pid) => ({
      player_id: pid, kind: 'zprava',
      popis: req.player.nick + ' vyhlásil nabídku na odkup podílů ve firmě ' + firma.nick,
      text_kod: 'dor.prevzeti_vyhlaseno',
      text_data: { p1: req.player.nick, p2: firma.nick, p3: cenaZaPct },
    })) });
  }
  console.log('[game] převzetí: ' + req.player.nick + ' → ' + firma.nick
    + ' · ' + Math.round(pct * 100) + ' % za ' + cenaZaPct + ' L$/%');
  res.json({ ok: true, nabidka: PREVZETI.verejna(t, req.player.id) });
}));

// POST /trade/zastava-souhlas { firma_id, zakaz } → blokační menšina
// zapíná nebo vypíná zákaz zastavit majetek firmy.
//
// Je to přepínač, ne žádost o souhlas. Majitel na nic nečeká a rovnou vidí,
// na čem je — kdyby to byla žádost, stál by s rozjednanou půjčkou tři dny,
// než se podílník přihlásí.
router.post('/trade/zastava-souhlas', hrac, api(async (req, res) => {
  const b = req.body || {};
  const firmaId = parseInt(b.firma_id, 10) || 0;
  const firma = await prisma.gamePlayer.findUnique({ where: { id: firmaId } });
  if (!firma) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });

  const seznam = await pravaFirmy(firmaId);
  if (!PRAVA.smiBlokovat(seznam, req.player.id)) {
    return res.status(403).json({ error: stx(req)('server.na_blokaci_zastavy_nemas_dost',
      { p1: Math.round(PRAVA.BLOKACNI * 100) }) });
  }
  const zakaz = !!b.zakaz;
  // Zákaz se zapisuje na všechny moje podíly v té firmě — nastavuje si ho
  // člověk pro celý svůj podíl, ne pro jednu řádku v databázi.
  await prisma.gameEquity.updateMany({
    where: { firma_id: firmaId, investor_id: req.player.id, stav: 'bezi' },
    data: { zakaz_zastavy: zakaz },
  });

  // Majitel se to musí dozvědět hned. Zjistit až od protistrany, že se
  // sjednaná půjčka nedá přijmout, by bylo nepěkné.
  await prisma.gameDelivery.create({ data: {
    player_id: firmaId, kind: 'zprava',
    popis: req.player.nick + (zakaz ? ' zakázal zastavit majetek firmy' : ' zastavení majetku firmy zase povolil'),
    text_kod: zakaz ? 'dor.zastava_zakazana' : 'dor.zastava_povolena',
    text_data: { p1: req.player.nick },
  } });
  console.log('[game] zástava: ' + req.player.nick + ' → ' + firma.nick
    + ' · ' + (zakaz ? 'zákaz' : 'povoleno'));
  res.json({ ok: true, zakaz });
}));

// ─── Investiční aliance ──────────────────────────────────────────────────────
// Podíly členů se v jedné firmě sčítají, takže blok dosáhne na prahy, na
// které sám nedosáhne nikdo. Kdo vstoupí, přenechává svůj hlas mluvčímu —
// je to skutečná cena za vstup a musí ji vidět dřív, než pozvánku přijme.

// GET /trade/aliance → moje aliance, členové a nevyřízené pozvánky
router.get('/trade/aliance', hrac, api(async (req, res) => {
  const ja = req.player.id;
  // Hráč může být v několika fondech. Nejstarší zůstává „ten první" kvůli
  // starší hře, která o přepínači neví; seznam všech jde vedle.
  const moje = await mojeAliance(ja);
  const vsechna = await mojeAliance_vse(ja);
  const pozvanky = await prisma.gameAlianceClen.findMany({
    where: { player_id: ja, stav: 'pozvan' }, orderBy: { created_at: 'desc' }, take: 10 });
  const ids = Array.from(new Set(pozvanky.map((p) => p.aliance_id)
    .concat(vsechna.map((x) => x.aliance_id))));
  const aliance = ids.length
    ? await prisma.gameAliance.findMany({ where: { id: { in: ids } } }) : [];
  const nazvy = new Map(aliance.map((a) => [a.id, a.nazev]));

  let clenove = [];
  if (moje) {
    const rows = await prisma.gameAlianceClen.findMany({
      where: { aliance_id: moje.aliance_id }, orderBy: { created_at: 'asc' } });
    const hraci = await prisma.gamePlayer.findMany({
      where: { id: { in: rows.map((r) => r.player_id) } },
      select: { id: true, nick: true, company: true } });
    const jm = new Map(hraci.map((h) => [h.id, h.company || h.nick]));
    clenove = rows.map((r) => ({ id: r.player_id, kdo: jm.get(r.player_id) || ('#' + r.player_id),
      stav: r.stav, ja: r.player_id === ja }));
  }
  res.json({ ok: true,
    // Starší hra čte jen tohle jedno — zůstává jí nejstarší členství.
    aliance: moje ? { id: moje.aliance_id, nazev: nazvy.get(moje.aliance_id) || '', clenove } : null,
    // Nová hra si z tohohle staví přepínač fondů.
    aliance_vse: vsechna.map((x) => ({ id: x.aliance_id,
      nazev: nazvy.get(x.aliance_id) || '' })),
    pozvanky: pozvanky.map((p) => ({ aliance_id: p.aliance_id,
      nazev: nazvy.get(p.aliance_id) || '' })),
    max_clenu: ALIANCE.MAX_CLENU });
}));

// POST /trade/aliance { nazev } → založit
router.post('/trade/aliance', hrac, api(async (req, res) => {
  const nazev = ALIANCE.nazevOk((req.body || {}).nazev);
  if (!nazev) return res.status(400).json({ error: stx(req)('server.nazev_aliance_je_kratky_nebo_dlouhy',
    { p1: ALIANCE.NAZEV_MIN, p2: ALIANCE.NAZEV_MAX }) });
  // Být členem jinde založení nebrání — v kolika fondech hráč je, je jeho věc.
  const a = await prisma.gameAliance.create({
    data: { nazev, zakladatel_id: req.player.id } });
  await prisma.gameAlianceClen.create({
    data: { aliance_id: a.id, player_id: req.player.id, stav: 'clen' } });
  console.log('[game] aliance #' + a.id + ' ' + nazev + ' založil ' + req.player.nick);
  res.json({ ok: true, aliance_id: a.id, nazev });
}));

// POST /trade/aliance/pozvat { player_id }
router.post('/trade/aliance/pozvat', hrac, api(async (req, res) => {
  const koho = parseInt((req.body || {}).player_id, 10) || 0;
  if (koho === req.player.id) return res.status(400).json({ error: stx(req)('server.sam_sebe_zvat_nemusis') });
  // Do kterého fondu se zve. Zvát smí jen člen TOHO fondu.
  const moje = await mojeAliance(req.player.id, (req.body || {}).aliance_id);
  if (!moje) return res.status(403).json({ error: stx(req)('server.v_zadne_alianci_nejsi') });
  const kdo = await prisma.gamePlayer.findUnique({ where: { id: koho } });
  if (!kdo || kdo.disabled) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });

  // Strop se počítá i s nevyřízenými pozvánkami: kdyby ne, pozve se jich
  // deset a aliance se naplní podle toho, kdo byl zrovna u telefonu.
  const kolik = await prisma.gameAlianceClen.count({ where: { aliance_id: moje.aliance_id } });
  if (!ALIANCE.jeMisto(kolik)) {
    return res.status(409).json({ error: stx(req)('server.aliance_je_plna', { p1: ALIANCE.MAX_CLENU }) });
  }
  // Že je zvaný i jinde, nevadí — vadilo by jen, kdyby už byl v tomhle fondu.
  const uzClen = await prisma.gameAlianceClen.findFirst({
    where: { player_id: koho, aliance_id: moje.aliance_id, stav: 'clen' } });
  if (uzClen) return res.status(409).json({ error: stx(req)('server.ten_hrac_uz_clenem_je') });

  const a = await prisma.gameAliance.findUnique({ where: { id: moje.aliance_id } });
  await prisma.gameAlianceClen.createMany({
    data: [{ aliance_id: moje.aliance_id, player_id: koho, stav: 'pozvan', pozval_id: req.player.id }],
    skipDuplicates: true,
  });
  await prisma.gameDelivery.create({ data: {
    player_id: koho, kind: 'zprava',
    popis: req.player.nick + ' tě zve do aliance ' + (a ? a.nazev : ''),
    text_kod: 'dor.aliance_pozvanka',
    text_data: { p1: req.player.nick, p2: a ? a.nazev : '' },
  } });
  res.json({ ok: true });
}));

// POST /trade/aliance/pozvanku-zrusit { player_id } → stáhnout pozvánku
//
// Nevyřízená pozvánka drží místo: do stropu se počítá s ní stejně jako se
// členem. Kdo nikdy neodpoví, tak fondu jedno místo zablokuje napořád — a
// stáhnout ji dosud neměl kdo. Stáhnout ji smí kterýkoli člen: zvát smí taky.
router.post('/trade/aliance/pozvanku-zrusit', hrac, api(async (req, res) => {
  const koho = parseInt((req.body || {}).player_id, 10) || 0;
  const moje = await mojeAliance(req.player.id, (req.body || {}).aliance_id);
  if (!moje) return res.status(403).json({ error: stx(req)('server.v_zadne_alianci_nejsi') });
  const p = await prisma.gameAlianceClen.findFirst({
    where: { aliance_id: moje.aliance_id, player_id: koho, stav: 'pozvan' } });
  if (!p) return res.status(404).json({ error: stx(req)('server.takovou_pozvanku_nemas') });
  const a = await prisma.gameAliance.findUnique({ where: { id: moje.aliance_id } });
  await prisma.gameAlianceClen.delete({ where: { id: p.id } });
  // Pozvaný už zprávu dostal, takže se musí dozvědět i to, že už neplatí.
  await prisma.gameDelivery.create({ data: {
    player_id: koho, kind: 'zprava', text_kod: 'dor.fond_pozvanka_zrusena',
    text_data: { p1: (a && a.nazev) || '' } } });
  res.json({ ok: true });
}));

// POST /trade/aliance/odmitnout { aliance_id } → pozvaný děkuje, nechce
router.post('/trade/aliance/odmitnout', hrac, api(async (req, res) => {
  const id = parseInt((req.body || {}).aliance_id, 10) || 0;
  const p = await prisma.gameAlianceClen.findFirst({
    where: { aliance_id: id, player_id: req.player.id, stav: 'pozvan' } });
  if (!p) return res.status(404).json({ error: stx(req)('server.takovou_pozvanku_nemas') });
  await prisma.gameAlianceClen.delete({ where: { id: p.id } });
  res.json({ ok: true });
}));

// POST /trade/aliance/prijmout { aliance_id }
router.post('/trade/aliance/prijmout', hrac, api(async (req, res) => {
  const id = parseInt((req.body || {}).aliance_id, 10) || 0;
  const p = await prisma.gameAlianceClen.findFirst({
    where: { aliance_id: id, player_id: req.player.id, stav: 'pozvan' } });
  if (!p) return res.status(404).json({ error: stx(req)('server.takovou_pozvanku_nemas') });
  const kolik = await prisma.gameAlianceClen.count({ where: { aliance_id: id, stav: 'clen' } });
  if (!ALIANCE.jeMisto(kolik)) {
    return res.status(409).json({ error: stx(req)('server.aliance_je_plna', { p1: ALIANCE.MAX_CLENU }) });
  }
  try {
    await prisma.gameAlianceClen.update({ where: { id: p.id }, data: { stav: 'clen' } });
  } catch (e) {
    // Do téhož fondu dvakrát nejde — to hlídá unikátní index na dvojici
    // fond + hráč. Dvě přijetí téže pozvánky ve stejnou vteřinu tu skončí.
    return res.status(409).json({ error: stx(req)('server.ten_hrac_uz_clenem_je') });
  }
  // Ostatní pozvánky ZŮSTÁVAJÍ. Dokud bylo členství jedno, bylo by jejich
  // smazání milosrdné; teď by to byla ztráta — hráč může přijmout i ty další.
  const a = await prisma.gameAliance.findUnique({ where: { id } });
  const ostatni = await prisma.gameAlianceClen.findMany({
    where: { aliance_id: id, stav: 'clen', player_id: { not: req.player.id } },
    select: { player_id: true } });
  if (ostatni.length) {
    await prisma.gameDelivery.createMany({ data: ostatni.map((o) => ({
      player_id: o.player_id, kind: 'zprava',
      popis: req.player.nick + ' vstoupil do aliance ' + (a ? a.nazev : ''),
      text_kod: 'dor.aliance_vstoupil',
      text_data: { p1: req.player.nick, p2: a ? a.nazev : '' },
    })) });
  }
  res.json({ ok: true });
}));

// POST /trade/aliance/odejit → odchod je okamžitý, práva se přepočítají
router.post('/trade/aliance/odejit', hrac, api(async (req, res) => {
  // Odejít jde jen z konkrétního fondu — jinak by hráč se třemi členstvími
  // klikl na odchod a nevěděl, které zrovna skončilo.
  const moje = await mojeAliance(req.player.id, (req.body || {}).aliance_id);
  if (!moje) return res.status(404).json({ error: stx(req)('server.v_zadne_alianci_nejsi') });
  // Z fondu se neodnáší vklad, ale díl dnešní hodnoty. Kdo vložil do fondu,
  // který mezitím vydělal, odchází bohatší; kdo do prodělečného, chudší.
  const al = await prisma.gameAliance.findUnique({ where: { id: moje.aliance_id } });
  const radky = await vkladyFondu(moje.aliance_id);
  const odch = FOND.odchod(radky, req.player.id, (al && al.pokladna) || 0);
  if (odch.vyplatit > 0 || odch.vklad) {
    await prisma.$transaction(async (tx) => {
      await tx.gameFondVklad.deleteMany({
        where: { aliance_id: moje.aliance_id, clen_id: req.player.id } });
      if (odch.vyplatit > 0) {
        await tx.gameAliance.update({ where: { id: moje.aliance_id },
          data: { pokladna: { decrement: odch.vyplatit } } });
        await tx.gameDelivery.create({ data: {
          player_id: req.player.id, kind: 'cash', amount: odch.vyplatit,
          popis: 'Výplata z fondu aliance ' + (al ? al.nazev : ''),
          text_kod: 'dor.fond_vyplata',
          text_data: { p1: al ? al.nazev : '', p2: Math.round(odch.podil * 100) + ' %' } } });
      }
    });
  }
  await prisma.gameAlianceClen.delete({ where: { id: moje.id } });
  const zbyva = await prisma.gameAlianceClen.count({
    where: { aliance_id: moje.aliance_id, stav: 'clen' } });
  // Aliance bez členů nemá co držet. Pozvánky do ní by zůstaly viset.
  if (!zbyva) {
    await prisma.gameAlianceClen.deleteMany({ where: { aliance_id: moje.aliance_id } }).catch(() => {});
    await prisma.gameAliance.delete({ where: { id: moje.aliance_id } }).catch(() => {});
  }
  vzorekFondu(moje.aliance_id);
  console.log('[game] aliance #' + moje.aliance_id + ': odešel ' + req.player.nick
    + ', zbývá ' + zbyva);
  res.json({ ok: true, zrusena: !zbyva });
}));

// ─── Fond aliance ────────────────────────────────────────────────────────────
// Aliance dosud byla jen hlasovací blok: podíly členů se sečetly a za blok
// jednal mluvčí. Fond je něco jiného — členové do něj skládají peníze a
// podle vložené částky z něj mají díl. Kdo vloží víc, má větší slovo
// i větší výplatu; kdo odejde, nedostane zpátky svůj vklad, ale svůj díl
// dnešní hodnoty fondu.
//
// Peníze se hýbou doručenkou, stejně jako u všeho ostatního: server vloží
// zápornou doručenku a hra si ji připíše. Vlastní výpočet — podíly,
// rozdělení, odchod, převod — dělá services/game/fond.js, který se počítá
// bez databáze a je otestovaný do koruny.
const FOND = require('../services/game/fond');
const FONDNAB = require('../services/game/fond-nabidka');
const VKLAD_MIN = 10000;

// Členství v konkrétním fondu. Hráč jich může mít víc, takže se musí říct,
// o který jde — jinak by se vklad, hlas nebo návrh trefil do toho, který
// databáze vrátila první.
//
// Bez fondu se spadne na NEJSTARŠÍ členství. Je to kvůli hrám, které mají
// načtenou starší verzi a fond neposílají: ty mají dál fungovat, jen pořád
// s tím jedním. Jakmile si hra načte novou verzi, posílá fond ke všemu.
async function mojeAliance(playerId, alianceId) {
  const id = parseInt(alianceId, 10);
  if (Number.isFinite(id) && id > 0) {
    return prisma.gameAlianceClen.findFirst({
      where: { player_id: playerId, aliance_id: id, stav: 'clen' } });
  }
  return prisma.gameAlianceClen.findFirst({
    where: { player_id: playerId, stav: 'clen' }, orderBy: { id: 'asc' } });
}
// Návrh, o kterém smím rozhodovat — a moje členství ve fondu, KTERÉMU ten
// návrh patří.
//
// Dřív se fond bral z mojeAliance(), tedy z toho, ve kterém je hráč „zrovna".
// Od chvíle, kdy jde být členem víc fondů, vrací ta funkce bez výslovného id
// ten NEJSTARŠÍ — takže hlasování o návrhu z kteréhokoli jiného fondu padalo
// na „Takový návrh tu není". Hráč ConteDeJure to hlásil takhle: „Dám proti
// a nic se nestane, vyskočí chyba."
//
// Správné pořadí je obrácené: najdi návrh, podívej se, čí je, a teprve pak se
// ptej, jestli je hráč členem TOHO fondu. Nic se tím nepovoluje navíc — kdo
// ve fondu není, dostane tutéž odpověď jako dřív.
async function navrhMuj(playerId, navrhId) {
  const n = await prisma.gameFondNavrh.findUnique({
    where: { id: parseInt(navrhId, 10) || 0 } });
  if (!n) return { n: null, moje: null };
  const moje = await prisma.gameAlianceClen.findFirst({
    where: { player_id: playerId, aliance_id: n.aliance_id, stav: 'clen' } });
  return { n, moje: moje || null };
}
// Všechna moje členství, od nejstaršího. Hra si z toho staví přepínač fondů.
async function mojeAliance_vse(playerId) {
  return prisma.gameAlianceClen.findMany({
    where: { player_id: playerId, stav: 'clen' }, orderBy: { id: 'asc' },
    select: { aliance_id: true } });
}
async function vkladyFondu(alianceId) {
  const rows = await prisma.gameFondVklad.findMany({ where: { aliance_id: alianceId } });
  return rows.map((r) => ({ clen_id: r.clen_id, castka: r.castka, vlozeno: r.vlozeno,
    id: r.id, dividenda_do: r.dividenda_do }));
}

// GET /trade/aliance/fond → kolik fond drží, kdo kolik vložil a jaký má díl
router.get('/trade/aliance/fond', hrac, api(async (req, res) => {
  // Člen fondu bývá i akcionářem. Panel fondu je místo, kam se dívá nejčastěji,
  // takže se tu naběhlá dividenda doúčtuje taky.
  await DIV.dorovnej(req.player.id).catch(() => 0);
  await DIVC.dorovnej(req.player.id).catch(() => 0);
  const moje = await mojeAliance(req.player.id, (req.query || {}).aliance_id);
  if (!moje) return res.json({ ok: true, fond: null });
  const REZ = require('../services/game/rezervace');
  const HIST = require('../services/game/fond-historie');
  const [al, radky, nabidky, drzene, historie, drzbyPred, akcieObchody] = await Promise.all([
    prisma.gameAliance.findUnique({ where: { id: moje.aliance_id } }),
    vkladyFondu(moje.aliance_id),
    // Co má fond vyvěšené. Bez toho člen neviděl, kde leží peníze, které
    // v pokladně jsou, ale už je nejde utratit.
    prisma.gameTender.findMany({ where: { fond_id: moje.aliance_id, stav: 'bezi' },
      orderBy: { id: 'desc' }, take: 20 }).catch(() => []),
    // Co už fond koupí. Bez toho člen neviděl, kam peníze z pokladny odešly.
    prisma.gameEquity.findMany({ where: { fond_id: moje.aliance_id, stav: 'bezi' },
      select: { firma_id: true, firma_nick: true, podil: true, cena: true } }).catch(() => []),
    // Křivka jde s fondem v jedné odpovědi — je to pár kilobajtů a hra se
    // nemusí ptát podruhé. Když tabulka ještě není, graf prostě nebude.
    HIST.proFond(moje.aliance_id).catch(() => []),
    // Poslední zapsaný výnos u každého podílu — proti němu se kreslí šipka.
    HIST.drzbyPred(moje.aliance_id).catch(() => new Map()),
    // Obchody s akciemi fondu. Z nich je graf ceny i to, kolik peněz fondu
    // akcie doopravdy přinesly — člen to jinak nemá odkud vědět.
    prisma.gameAkcieObchod.findMany({ where: { aliance_id: moje.aliance_id },
      orderBy: { kdy: 'asc' }, take: 2000,
      select: { kdy: true, cena: true, pocet: true,
        kupujici_id: true, prodavajici_id: true } }).catch(() => []),
  ]);
  // Kolik fondu akcie vynesly. Počítá to services/game/akcie — je to otázka
  // o skutečných penězích členů a patří k ostatnímu počítání akcií, ne do
  // routy.
  const akcieKap = require('../services/game/akcie').kapital(akcieObchody);
  // Kolik z držených podílů fondu měsíčně teče. Bez toho panel ukazoval, co
  // fond koupil a za kolik, ale už ne, jestli to vůbec něco nese — a právě
  // kvůli tomu se do fondu skládají peníze. Čte se to z posledního uloženého
  // stavu té firmy, tedy ze stejného čísla, podle kterého se podíl o půlnoci
  // herního měsíce doopravdy vyplácí.
  const firmyFondu = new Map();
  for (const e of drzene) {
    if (firmyFondu.has(e.firma_id)) continue;
    const f = await prisma.gamePlayer.findUnique({ where: { id: e.firma_id },
      select: { state: true, state_at: true, dividenda_pct: true, nick: true, company: true } }).catch(() => null);
    firmyFondu.set(e.firma_id, { zbyde: Math.round(acct._zbydeMesicne(stavu(f), ulozeno(f)) || 0),
      pct: f ? f.dividenda_pct : null,
      // Jméno firmy, ne přezdívka majitele. V zábor koupeném přes equity je
      // uložený nick, takže se v nabídkách svítilo „Josef" u firmy, kterou
      // hráč zná jako „Mýdlový prádlo" — a tu firmu pak v seznamu nenašel.
      nazev: f ? (f.company || (f.nick + ' s.r.o.')) : null });
  }
  const p = FOND.podily(radky);
  const ids = p.map((x) => x.clen_id);
  const lide = ids.length ? await prisma.gamePlayer.findMany({
    where: { id: { in: ids } }, select: { id: true, nick: true, company: true } }) : [];
  const jmena = new Map(lide.map((h) => [h.id, h.company || h.nick]));
  const vlozil = new Map(radky.map((r) => [r.clen_id, r.vlozeno]));
  const hodnota = Math.round((al && al.pokladna) || 0);
  const ted = new Date();
  const bezici = nabidky.filter((t) => !t.do || new Date(t.do) > ted);
  const zamceno = bezici.reduce((a, t) => a + REZ.zbyvaZNabidky(t), 0);
  res.json({ ok: true, fond: {
    aliance_id: moje.aliance_id, nazev: al ? al.nazev : '',
    pokladna: hodnota, vkladu_celkem: Math.round(p.celkem || 0),
    // Celá hodnota fondu — pokladna plus to, co drží. Podle ní se počítá,
    // jaký kus fondu se vydáním akcií prodá, takže ji člen musí vidět dřív,
    // než o vydání hlasuje.
    hodnota_fondu: await hodnotaFondu(moje.aliance_id),
    akcie_vydano: Math.max(0, (al && al.akcie_vydano) || 0),
    akcie_podil: Math.max(0, (al && al.akcie_podil) || 0),
    akcie_celkem: Math.max(0, (al && al.akcie_celkem) || 0),
    akcie_cena: Math.max(0, Math.round((al && al.akcie_cena) || 0)),
    // Sazba dividendy, kterou fond slíbil akcionářům. Člen musí vidět, co se
    // z pokladny průběžně odlévá.
    akcie_sazba: Math.max(0, (al && al.akcie_sazba) || 0),
    // Průběžná dividenda členům: sazba, co to stojí fond za rok a co z toho
    // nabíhá právě tomuhle členovi.
    clen_sazba: Math.max(0, (al && al.clen_sazba) || 0),
    clen_dividenda_rocne: Math.round(Math.max(0, (al && al.clen_zaklad) || 0)
      * Math.max(0, (al && al.clen_sazba) || 0)),
    clen_dividenda: DIVC.stav(al, (p.find((x) => x.clen_id === req.player.id) || {}).podil || 0,
      (radky.find((x) => x.clen_id === req.player.id) || {}).dividenda_do),
    akcie_dividenda_rocne: Math.round(Math.max(0, (al && al.akcie_ucetni) || 0)
      * Math.max(0, (al && al.akcie_sazba) || 0)
      * Math.max(0, (al && al.akcie_vydano) || 0)),
    // Kapitál z akcií: co se vybralo, minus co se zpátky vykoupilo. Tohle
    // je ta částka, kterou do fondu přinesli akcionáři místo členů.
    akcie_vybrano: akcieKap.vybrano,
    akcie_vyplaceno: akcieKap.vyplaceno,
    akcie_kapital: akcieKap.kapital,
    akcie_graf: akcieObchody.slice(-30).map((o) => ({ kdy: o.kdy, cena: o.cena })),
    vklad_min: VKLAD_MIN,
    zamceno: Math.round(zamceno), volne: Math.round(hodnota - zamceno),
    historie,
    // Podíly se sčítají po firmách: tři nákupy po deseti procentech jsou
    // třicet procent jedné firmy, ne tři různé podíly. Většina se měří
    // z toho součtu — stejně jako ji měří práva.
    drzi: (() => {
      const m = new Map();
      drzene.forEach((e) => {
        const r = m.get(e.firma_id) || { firma_id: e.firma_id, firma_nick: e.firma_nick,
          podil: 0, cena: 0 };
        r.podil += e.podil || 0; r.cena += e.cena || 0;
        m.set(e.firma_id, r);
      });
      return [...m.values()].map((r) => {
        const f = firmyFondu.get(r.firma_id) || {};
        return Object.assign(r, {
          firma_nazev: f.nazev || r.firma_nick,
          cena: Math.round(r.cena), vetsina: r.podil > PRAVA.VETSINA + 1e-9,
          // Kolik ten podíl nesl při minulém vzorku. Z toho je šipka: proti
          // předchozímu vzorku, ne proti tomu, co kdo kdy viděl — jinak by
          // každý člen viděl jinou šipku u téhož podílu.
          mesicne_pred: drzbyPred.has(r.firma_id) ? drzbyPred.get(r.firma_id) : null,
          // Kolik fondu z toho podílu teče měsíčně a jakou část zisku ta firma
          // vůbec vyplácí — při nule nenese ani většinový podíl nic.
          mesicne: DIVIDENDA.castka(f.zbyde || 0, r.podil, f.pct),
          dividenda_pct: DIVIDENDA.platna(f.pct) });
      });
    })(),
    nabidky: bezici.map((t) => ({ id: t.id, firma_nick: t.firma_nick,
      cena_za_pct: t.cena_za_pct, max_pct: t.max_pct, koupeno_pct: t.koupeno_pct,
      do: t.do, zamceno: REZ.zbyvaZNabidky(t) })),
    // Práh u každého druhu rozhodnutí. Člen musí vědět PŘEDEM, kolik hlasů
    // je potřeba — jinak dá návrh hlasovat, nic se nestane a vypadá to jako
    // porouchaná hra. Přitom jen čeká na někoho dalšího.
    prahy: Object.keys(DRUHY).reduce((m, k) => Object.assign(m, { [k]: DRUHY[k].prah }), {}),
    podilnici: p.map((x) => ({
      clen_id: x.clen_id, kdo: jmena.get(x.clen_id) || ('#' + x.clen_id),
      vklad: Math.round(x.vklad), vlozil: Math.round(vlozil.get(x.clen_id) || 0),
      podil: x.podil, hodnota: Math.round(hodnota * x.podil),
      ja: x.clen_id === req.player.id })),
  } });
}));

// POST /trade/aliance/fond/vklad { castka } → složit do fondu
router.post('/trade/aliance/fond/vklad', hrac, api(async (req, res) => {
  const moje = await mojeAliance(req.player.id, (req.body || {}).aliance_id);
  if (!moje) return res.status(404).json({ error: stx(req)('server.v_zadne_alianci_nejsi') });
  const castka = Math.round(Number((req.body || {}).castka) || 0);
  if (castka < VKLAD_MIN) {
    return res.status(400).json({ error: stx(req)('server.vklad_je_maly', { p1: VKLAD_MIN }) });
  }
  // Co je slíbené jinde, se vložit nedá — jinak by šel jedněmi penězi
  // podložit nabídka na převzetí i vklad do fondu.
  const REZ = require('../services/game/rezervace');
  const v = await REZ.vejdeSe(req.player, stavu(req.player), castka);
  if (!v.ok) return res.status(409).json({ error: stx(req)('server.na_vklad_nemas', { p1: v.volne }) });

  const al = await prisma.gameAliance.findUnique({ where: { id: moje.aliance_id } });
  if (!al) return res.status(404).json({ error: stx(req)('server.v_zadne_alianci_nejsi') });
  await prisma.$transaction(async (tx) => {
    await tx.gameFondVklad.upsert({
      where: { aliance_id_clen_id: { aliance_id: moje.aliance_id, clen_id: req.player.id } },
      create: { aliance_id: moje.aliance_id, clen_id: req.player.id,
        castka, vlozeno: castka },
      update: { castka: { increment: castka }, vlozeno: { increment: castka } },
    });
    await tx.gameAliance.update({ where: { id: moje.aliance_id },
      data: { pokladna: { increment: castka } } });
    await tx.gameDelivery.create({ data: {
      player_id: req.player.id, kind: 'cash', amount: -castka,
      popis: 'Vklad do fondu aliance ' + al.nazev,
      text_kod: 'dor.fond_vklad', text_data: { p1: al.nazev } } });
  });
  console.log('[game] fond #' + moje.aliance_id + ': ' + req.player.nick + ' vložil ' + castka);
  vzorekFondu(moje.aliance_id);
  res.json({ ok: true, castka });
}));

// POST /trade/aliance/fond/prevod { komu, castka } → převod podílu ve fondu
// Nehýbe se žádná hotovost: mění se jen to, komu z fondu kolik patří.
router.post('/trade/aliance/fond/prevod', hrac, api(async (req, res) => {
  const moje = await mojeAliance(req.player.id, (req.body || {}).aliance_id);
  if (!moje) return res.status(404).json({ error: stx(req)('server.v_zadne_alianci_nejsi') });
  const b = req.body || {};
  const komu = parseInt(b.komu, 10) || 0;
  if (komu === req.player.id) return res.status(400).json({ error: stx(req)('server.prevod_sam_sobe') });
  const cil = await prisma.gameAlianceClen.findFirst({
    where: { aliance_id: moje.aliance_id, player_id: komu, stav: 'clen' } });
  if (!cil) return res.status(404).json({ error: stx(req)('server.ten_neni_ve_fondu') });

  const radky = await vkladyFondu(moje.aliance_id);
  const r = FOND.prevod(radky, req.player.id, komu, b.castka);
  if (!r.ok) {
    return res.status(409).json({ error: stx(req)(r.duvod === 'tolik nedrží'
      ? 'server.tolik_ve_fondu_nedrzis' : 'server.ve_fondu_nic_nemas') });
  }
  const castka = Math.round(Number(b.castka) || 0);
  const al = await prisma.gameAliance.findUnique({ where: { id: moje.aliance_id } });
  await prisma.$transaction(async (tx) => {
    await tx.gameFondVklad.update({
      where: { aliance_id_clen_id: { aliance_id: moje.aliance_id, clen_id: req.player.id } },
      data: { castka: { decrement: castka } } });
    await tx.gameFondVklad.upsert({
      where: { aliance_id_clen_id: { aliance_id: moje.aliance_id, clen_id: komu } },
      create: { aliance_id: moje.aliance_id, clen_id: komu, castka, vlozeno: 0 },
      update: { castka: { increment: castka } } });
    await tx.gameDelivery.create({ data: {
      player_id: komu, kind: 'zprava',
      popis: req.player.nick + ' ti převedl podíl ve fondu aliance ' + (al ? al.nazev : ''),
      text_kod: 'dor.fond_prevod',
      text_data: { p1: req.player.nick, p2: al ? al.nazev : '' } } });
  });
  res.json({ ok: true, castka });
}));

// ─── Návrhy a hlasování ve fondu ─────────────────────────────────────────────
// O penězích fondu nerozhoduje jeden člověk. Váhu hlasu dává podíl na
// vkladech, mlčení je ne, a dokud návrh neprojde, nestane se nic. Prahy jsou
// stejné jako u firem, ať se hráč neučí dvoje pravidlo: nákup podílu je
// běžné rozhodnutí (víc než polovina), výplata z fondu zásadní (tři
// čtvrtiny) — rozdávat peníze má být těžší než je investovat.
const NAVRH_HODIN = 24;
// Popis návrhu se neskládá v kódu: každý druh má vlastní text v katalogu,
// aby se věta složila až u toho, kdo ji čte, v jeho jazyce.
const DRUHY = {
  koupit: { prah: FOND.prahDruhu('koupit'), kod: 'dor.fond_navrh_koupit',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: Math.round((d.pct || 0) * 100),
      p4: d.firma_nick || '' }) },
  vyplatit: { prah: FOND.prahDruhu('vyplatit'), kod: 'dor.fond_navrh_vyplatit',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: Math.round(d.castka || 0) }) },
  zrusit: { prah: FOND.prahDruhu('zrusit'), kod: 'dor.fond_navrh_zrusit',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: d.firma_nick || '' }) },
  dividenda: { prah: FOND.prahDruhu('dividenda'), kod: 'dor.fond_navrh_dividenda',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: d.firma_nick || '',
      p4: Math.round((d.pct || 0) * 100) }) },
  // Jediný druh, který vzniká ZVENČU: majitel firmy nabízí fondu podíl ve
  // své firmě. Autor proto není člen a nehlasuje — zakládá se vlastní cestou
  // /trade/fond/nabidka, ne přes /trade/aliance/fond/navrh.
  nabidka: { prah: FOND.prahDruhu('koupit'), kod: 'dor.fond_nabidka_zvenci',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: Math.round((d.podil || 0) * 100),
      p4: Math.round(d.cena || 0) }) },
  // Žádost o členství. Druhý druh, který vzniká ZVENČÍ: hráč sám se hlásí do
  // fondu. Autor proto není člen a nehlasuje — zakládá se vlastní cestou
  // /trade/fond/zadost, ne přes /trade/aliance/fond/navrh.
  zadost: { prah: FOND.prahDruhu('zadost'), kod: 'dor.fond_zadost',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al }) },
  // Fond kupuje akcie JINÉHO fondu. Platí se z pokladny, takže o tom musí
  // rozhodnout členové — je to nakládání s jejich penězi, a navíc nákup, po
  // kterém fond drží kus někoho, koho neřídí. Zásadní práh schválně.
  akcie_nakup: { prah: FOND.prahDruhu('akcie_nakup'), kod: 'dor.fond_navrh_akcie_nakup',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: Math.round(d.pocet || 0),
      p4: d.cil_nazev || '' }) },
  // Vydání akcií: fond prodá kus sebe komukoli. Hlasuje se o ceně a počtu
  // kusů; kolik procent se tím prodá, vyjde z hodnoty fondu až při provedení,
  // protože ta se mezi hlasováním a provedením hýbe.
  akcie: { prah: FOND.prahDruhu('akcie'), kod: 'dor.fond_navrh_akcie',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: Math.round(d.pocet || 0),
      p4: Math.round(d.cena || 0) }) },
  // Dividenda akcionářům. Platí se z pokladny po kusech, ne procentem —
  // akcionář drží kusy a chce vědět, kolik dostane za jeden.
  akcie_dividenda: { prah: FOND.prahDruhu('akcie_dividenda'), kod: 'dor.fond_navrh_akcie_dividenda',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: Math.round(d.na_akcii || 0) }) },
  // Sazba dividendy: kolik procent účetní hodnoty akcie fond vyplatí za
  // herní rok. Nabíhá pak plynule, dokud má fond volné peníze.
  akcie_sazba: { prah: FOND.prahDruhu('akcie_sazba'), kod: 'dor.fond_navrh_akcie_sazba',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al,
      p3: Math.round((d.sazba || 0) * 1000) / 10 }) },
  // Průběžná dividenda členům: totéž pro ty, kdo do fondu složili peníze.
  // Platí se z dílu, který nepatří akcionářům, a dělí se podle vkladů.
  clen_sazba: { prah: FOND.prahDruhu('clen_sazba'), kod: 'dor.fond_navrh_clen_sazba',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al,
      p3: Math.round((d.sazba || 0) * 1000) / 10 }) },
  // Člen prodává fondu podíl, který sám drží v cizí firmě. Cenu si neurčuje:
  // bere se ocenění, kterým hra měří každý podíl. Hlasuje se jen o tom,
  // jestli to fond chce.
  odkup_podilu: { prah: FOND.prahDruhu('odkup_podilu'), kod: 'dor.fond_navrh_odkup_podilu',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: d.firma_nick || '',
      p4: Math.round((d.podil || 0) * 100), p5: Math.round(d.cena || 0) }) },
  // Druhý druh, který vzniká ZVENČU: majitel firmy chce zpátky kus sebe,
  // který drží fond. Smlouvá se stejně jako u nabídky — fond může jednou
  // odhlasovat jiné podmínky a majitel je bere, nebo nebere.
  odkup_zpet: { prah: FOND.prahDruhu('odkup_zpet'), kod: 'dor.fond_odkup_zpet_navrh',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: Math.round((d.podil || 0) * 100),
      p4: Math.round(d.cena || 0) }) },
  // Stažení rozhodnutí, které čeká na druhou stranu. Vlastní návrh si smí
  // stáhnout autor sám — jenže u nabídky zvenčí a u zpětného odkupu je autor
  // někdo, kdo ve fondu není, a fond si tím pádem nemohl vzít zpátky ani
  // vlastní protinávrh. Bere ho zpět většina, stejně jako ho většina poslala.
  stahnout: { prah: FOND.prahDruhu('stahnout'), kod: 'dor.fond_navrh_stahnout',
    udaje: (d, kdo, al) => ({ p1: kdo, p2: al, p3: d.popis || '' }) },
};

// Rozhodnutí, která čekají na druhou stranu: protinávrh u nabídky i u odkupu
// a schválený obchod, který musí potvrdit někdo mimo fond. Tyhle fond sám
// nedotáhne, a proto jsou to jediné, které jde stáhnout hlasováním a které
// po lhůtě zhasnou samy.
const CEKA_NA_DRUHOU_STRANU = (n) => !!n && (n.stav === 'protinavrh'
  || (n.stav === 'prijat' && (n.druh === 'nabidka' || n.druh === 'odkup_zpet')));

// Co fond za podíl zaplatí. Není to číslo od prodávajícího — kdyby si cenu
// říkal sám a ještě pro ni hlasoval, prodal by fondu cokoli za cokoli.
// Oceňuje se stejně jako všude jinde: jmění firmy krát podíl.
async function cenaPodiluDnes(e) {
  const VLAST = require('../services/game/vlastnictvi');
  const firma = await prisma.gamePlayer.findUnique({ where: { id: e.firma_id },
    select: { id: true, state: true, state_at: true } }).catch(() => null);
  const jm = new Map();
  if (firma) {
    jm.set(firma.id, Math.max(0, await JMENI.proHrace(firma.id, firma.state || {}).catch(() => 0)));
  }
  return Math.max(0, Math.round(VLAST.hodnotaPodilu(jm, e)));
}

// Kolik fond drží v jedné firmě a jestli to stačí na většinu. Dividendu
// nastavuje většinový podílník — a tím může být i fond.
async function fondVeFirme(alianceId, firmaId) {
  const radky = await prisma.gameEquity.findMany({
    where: { firma_id: firmaId, stav: 'bezi' },
    select: { investor_id: true, fond_id: true, podil: true } });
  return { radky, smi: DIVIDENDA.smiMenit(radky, 'f:' + alianceId) };
}

async function hlasyNavrhu(navrhId) {
  const rows = await prisma.gameFondHlas.findMany({ where: { navrh_id: navrhId } });
  const m = {};
  rows.forEach((h) => { m[h.clen_id] = h.volba; });
  return m;
}

// Spočítá, jak návrh stojí. Nerozhoduje — to dělá volající, protože
// rozhodnutí se zapisuje a odesílají se k němu zprávy.
async function stavNavrhu(navrh) {
  const radky = await vkladyFondu(navrh.aliance_id);
  const hlasy = await hlasyNavrhu(navrh.id);
  return FOND.hlasovani(radky, hlasy, navrh.prah);
}

// GET /trade/aliance/fond/navrhy → co se ve fondu zrovna rozhoduje
router.get('/trade/aliance/fond/navrhy', hrac, api(async (req, res) => {
  const moje = await mojeAliance(req.player.id, (req.query || {}).aliance_id);
  if (!moje) return res.json({ ok: true, navrhy: [] });
  const rows = await prisma.gameFondNavrh.findMany({
    where: { aliance_id: moje.aliance_id }, orderBy: { id: 'desc' }, take: 20 });
  const out = [];
  for (const n of rows) {
    const v = n.stav === 'bezi' ? await stavNavrhu(n) : (n.vysledek || {});
    const muj = n.stav === 'bezi'
      ? await prisma.gameFondHlas.findUnique({
        where: { navrh_id_clen_id: { navrh_id: n.id, clen_id: req.player.id } } })
      : null;
    out.push({ id: n.id, druh: n.druh, detail: n.detail, prah: n.prah, stav: n.stav,
      do: n.do, autor_id: n.autor_id, muj_hlas: muj ? muj.volba : null,
      // Jestli je návrh můj, rozhodne server. Hra to dřív porovnávala sama proti
      // ME.id — jenže ME se naplňuje až při jiných krocích a často je prázdné,
      // takže tlačítko „Zrušit" se u vlastního návrhu většinou neukázalo.
      muj: n.autor_id === req.player.id,
      pro: v.pro || 0, proti: v.proti || 0, mlci: v.mlci || 0, chybi: v.chybi || 0 });
  }
  res.json({ ok: true, navrhy: out });
}));

// GET /trade/aliance/hlasovani → běžící návrhy, u kterých člen ještě nehlasoval
//
// Hlasování ve fondu má lhůtu a propadne mlčením. Kdo panel fondu neotevře,
// o návrhu vůbec neví — a většina členů ho neotevře. Hra se proto ptá při
// spuštění a nehlasovaný návrh ukáže ve vyskakovacím okně.
//
// Schválně to NENÍ celé /navrhy: tahle routa běží každému při každém spuštění
// hry, takže se musí rychle a lacino rozhodnout, že se hráče netýká. Kdo není
// v žádném fondu, odejde po jednom dotazu.
router.get('/trade/aliance/hlasovani', hrac, api(async (req, res) => {
  // Ze VŠECH fondů, kde jsem členem. Dokud se bral jen ten „zrovna otevřený",
  // hráč o návrzích z ostatních fondů vůbec nevěděl — a když se k nim dostal
  // jinudy, hlasování mu padalo.
  const moje = await mojeAliance_vse(req.player.id);
  if (!moje.length) return res.json({ ok: true, navrhy: [] });
  const rows = await prisma.gameFondNavrh.findMany({
    where: { aliance_id: { in: moje.map((x) => x.aliance_id) }, stav: 'bezi' },
    orderBy: { id: 'desc' }, take: 10 });
  const ted = new Date();
  const out = [];
  for (const n of rows) {
    // Po lhůtě se nehlasuje, i když uklízeč ještě nedoběhl.
    if (n.do && new Date(n.do) <= ted) continue;
    const muj = await prisma.gameFondHlas.findUnique({
      where: { navrh_id_clen_id: { navrh_id: n.id, clen_id: req.player.id } } });
    if (muj) continue;
    const v = await stavNavrhu(n);
    out.push({ id: n.id, druh: n.druh, detail: n.detail, prah: n.prah, do: n.do,
      pro: v.pro || 0, chybi: v.chybi || 0 });
  }
  res.json({ ok: true, navrhy: out });
}));

// GET /trade/fond/:id → veřejná vizitka cizího fondu
//
// Žebříček fondů ukazoval jen jméno a číslo. Kdo chtěl vědět, s kým má co do
// činění — jestli ten fond něco drží, kolik má členů, jestli vydal akcie —
// neměl se kde podívat. Ven jde to, co je stejně veřejné jinde: kniha
// akcionářů, podílníci firem na jejich vizitce, hodnota v žebříčku. Nejde
// ven, o čem fond zrovna hlasuje a kdo kolik vložil — to je věc členů.
// POZOR na pořadí: tahle routa MUSÍ být nad '/trade/fond/:id'. Express bere
// první, která sedí, a dynamická by si „nabidky" přečetla jako číslo fondu —
// parseInt('nabidky') je NaN, tedy fond 0, tedy 404 „Takový fond tu není".
// Přesně tím to taky bylo: hra si o rozjednané nabídky říkala na každém
// otevření Burzy, dostávala 404, a protože výpadek bere jako prázdný seznam,
// nezobrazila ani běžící nabídky, ani tlačítko na zpětný odkup. Vypadalo to,
// že ta možnost ve hře vůbec není.
// GET /trade/fond/nabidky → co mám u fondů rozjednané
router.get('/trade/fond/nabidky', hrac, api(async (req, res) => {
  const rows = await prisma.gameFondNavrh.findMany({
    where: { autor_id: req.player.id, druh: { in: ['nabidka', 'odkup_zpet'] } },
    orderBy: { id: 'desc' }, take: 20 });
  const fondy = await prisma.gameAliance.findMany({ select: { id: true, nazev: true } });
  const nazev = new Map(fondy.map((f) => [f.id, f.nazev]));
  // Které fondy drží kus mojí firmy. Bez toho nemá hráč v okně odkupu z čeho
  // vybírat a nevidí, kolik si vůbec může vzít zpátky.
  const veMne = await prisma.gameEquity.findMany({
    where: { firma_id: req.player.id, fond_id: { not: null }, stav: 'bezi' },
    select: { fond_id: true, podil: true } });
  const podle = new Map();
  veMne.forEach((e) => podle.set(e.fond_id, (podle.get(e.fond_id) || 0) + (Number(e.podil) || 0)));
  res.json({ ok: true, nabidky: rows.map((n) => ({ id: n.id, stav: n.stav, do: n.do,
    druh: n.druh, fond: nazev.get(n.aliance_id) || '', detail: n.detail,
    // Na čem se zrovna stojí: původní nabídka, nebo protinávrh fondu.
    na_stole: FONDNAB.naStole(n.detail) })),
    drzi_ve_mne: Array.from(podle.entries()).map(([id, podil]) => ({
      aliance_id: id, nazev: nazev.get(id) || '', podil: Math.round(podil * 1000) / 1000 })) });
}));

router.get('/trade/fond/:id', hrac, api(async (req, res) => {
  const alianceId = parseInt(req.params.id, 10) || 0;
  const al = await prisma.gameAliance.findUnique({ where: { id: alianceId } });
  if (!al) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
  // Vizitka se ptá na JEDEN fond, takže „můj" znamená „jsem členem tohohle" —
  // ne „mám nějaký". S několika členstvími by se to jinak minulo.
  const moje = await mojeAliance(req.player.id, alianceId);
  const [hodnota, clenove, drzene] = await Promise.all([
    hodnotaFondu(alianceId),
    prisma.gameAlianceClen.findMany({ where: { aliance_id: alianceId, stav: 'clen' },
      select: { player_id: true } }),
    prisma.gameEquity.findMany({ where: { fond_id: alianceId, stav: 'bezi' },
      select: { firma_id: true, firma_nick: true, podil: true } }).catch(() => []),
  ]);
  const ids = Array.from(new Set(clenove.map((c) => c.player_id)
    .concat(drzene.map((e) => e.firma_id))));
  const lide = ids.length ? await prisma.gamePlayer.findMany({ where: { id: { in: ids } },
    select: { id: true, nick: true, company: true } }) : [];
  const jm = new Map(lide.map((h) => [h.id, h]));
  const jmeno = (id, zaloha) => {
    const h = jm.get(id);
    return (h && (h.company || (h.nick + ' s.r.o.'))) || zaloha || ('#' + id);
  };
  // Podíly se sčítají po firmách — tři nákupy po deseti procentech jedné firmy
  // jsou třicet procent, ne tři různé podíly. Za kolik je fond koupil, ven
  // nejde: to je věc toho obchodu.
  const m = new Map();
  drzene.forEach((e) => {
    const r = m.get(e.firma_id) || { firma_id: e.firma_id, nazev: jmeno(e.firma_id, e.firma_nick),
      nick: e.firma_nick, podil: 0 };
    r.podil += e.podil || 0;
    m.set(e.firma_id, r);
  });
  const s = akcieStav(al, hodnota);
  // Může se tenhle hráč do fondu přihlásit? Ptá se na to vizitka, protože
  // tlačítko, které po stisku jen řekne „to nejde", je k ničemu. Server si
  // všechno ověřuje znovu při podání i při provedení žádosti.
  const bezi = await prisma.gameFondNavrh.findFirst({
    where: { aliance_id: alianceId, druh: 'zadost', autor_id: req.player.id,
      stav: 'bezi', do: { gt: new Date() } }, select: { id: true } });
  const pozvan = await prisma.gameAlianceClen.findFirst({
    where: { player_id: req.player.id, aliance_id: alianceId, stav: 'pozvan' },
    select: { id: true } });
  const obsazeno = await prisma.gameAlianceClen.count({ where: { aliance_id: alianceId } });
  // Co fond drží v JINÝCH fondech. Je to veřejné stejně jako podíly ve
  // firmách — a bez toho by hodnota fondu obsahovala peníze, které na
  // vizitce nemají původ. Cena je pořizovací, tou se to i oceňuje.
  const vCizich = await prisma.gameAkcie.findMany({
    where: { fond_id: alianceId, pocet: { gt: 0 } },
    select: { aliance_id: true, pocet: true, porizovaci: true } }).catch(() => []);
  const cizichJmena = vCizich.length ? await prisma.gameAliance.findMany({
    where: { id: { in: vCizich.map((x) => x.aliance_id) } },
    select: { id: true, nazev: true } }) : [];
  const cizichMapa = new Map(cizichJmena.map((f) => [f.id, f.nazev]));
  res.json({ ok: true, fond: {
    id: al.id, nazev: al.nazev, zalozen: al.created_at,
    hodnota, pokladna: Math.max(0, Math.round(al.pokladna || 0)),
    muj: !!(moje && moje.aliance_id === alianceId),
    zadost_bezi: !!bezi,
    pozvanku_mam: !!pozvan,
    plno: !ALIANCE.jeMisto(obsazeno),
    // Členství jinde už žádosti nebrání: hráč může být v kolika fondech chce.
    // Pole zůstává kvůli starší hře, která ho čte — a je v něm natvrdo
    // nepravda, aby jí tlačítko nezmizelo.
    jinde: false,
    jinde_nazev: null,
    clenove: clenove.map((c) => ({ id: c.player_id, nazev: jmeno(c.player_id),
      nick: (jm.get(c.player_id) || {}).nick || null,
      ja: c.player_id === req.player.id })),
    drzi: [...m.values()].map((r) => Object.assign(r,
      { vetsina: r.podil > PRAVA.VETSINA + 1e-9 })).sort((a, b) => b.podil - a.podil),
    // Akcie CIZÍCH fondů, které tenhle fond drží. Pořizovací cena je BigInt,
    // do JSONu se musí přelít na číslo.
    akcie_cizi: vCizich.map((x) => ({ aliance_id: x.aliance_id,
      nazev: cizichMapa.get(x.aliance_id) || ('#' + x.aliance_id),
      pocet: x.pocet, porizovaci: Number(x.porizovaci || 0) })),
    // Akcie fondu jsou veřejné už z burzy — tady jen patří k vizitce.
    akcie: s.celkem > 0
      ? { celkem: s.celkem, vydano: s.vydano, volne: s.volne, podil: s.podil,
        cena: s.cena, ucetni: s.ucetni, sazba: Math.max(0, al.akcie_sazba || 0) }
      : null,
  } });
}));

// GET /trade/fond/odkup/:equityId → za kolik by fond ten podíl koupil
//
// Cenu musí člen vidět PŘEDEM. Neurčuje si ji — je to ocenění, kterým hra
// měří každý podíl — ale je rozdíl dát hlasovat o částce, kterou vidíš,
// a o částce, kterou se dozvíš až potom.
router.get('/trade/fond/odkup/:equityId', hrac, api(async (req, res) => {
  const moje = await mojeAliance(req.player.id, (req.query || {}).aliance_id);
  const e = await prisma.gameEquity.findUnique({
    where: { id: parseInt(req.params.equityId, 10) || 0 } });
  if (!e || e.investor_id !== req.player.id || e.stav !== 'bezi') {
    return res.status(404).json({ error: stx(req)('server.takovy_podil_nemas') });
  }
  const cena = await cenaPodiluDnes(e);
  if (!moje) return res.json({ ok: true, cena, fond: null });
  const v = await fondVolne(moje.aliance_id);
  res.json({ ok: true, cena,
    fond: { aliance_id: moje.aliance_id, nazev: (v.al && v.al.nazev) || '',
      volne: v.volne, zamceno: v.zamceno },
    firma_nick: e.firma_nick, podil: e.podil });
}));

// POST /trade/aliance/fond/navrh { druh, ... } → dát věc k hlasování
router.post('/trade/aliance/fond/navrh', hrac, api(async (req, res) => {
  const moje = await mojeAliance(req.player.id, (req.body || {}).aliance_id);
  if (!moje) return res.status(404).json({ error: stx(req)('server.v_zadne_alianci_nejsi') });
  const b = req.body || {};
  const druh = String(b.druh || '');
  if (!DRUHY[druh] || druh === 'nabidka') {
    return res.status(400).json({ error: stx(req)('server.navrh_neznamy_druh') });
  }

  // Navrhovat smí jen ten, kdo do fondu vložil — o cizí peníze se nehlasuje.
  const radky = await vkladyFondu(moje.aliance_id);
  if (!radky.some((r) => r.clen_id === req.player.id && r.castka > 0)) {
    return res.status(403).json({ error: stx(req)('server.ve_fondu_nehlasujes') });
  }
  const al = await prisma.gameAliance.findUnique({ where: { id: moje.aliance_id } });

  let detail = null;
  if (druh === 'koupit') {
    const firmaId = parseInt(b.firma_id, 10) || 0;
    const firma = await prisma.gamePlayer.findUnique({ where: { id: firmaId } });
    if (!firma || firma.disabled) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });
    const pct = Math.max(0.01, Math.min(1, Number(b.pct) || 0));
    const cena = Math.max(0, Math.round(Number(b.cena) || 0));
    // Nula projít nesmí. Nabídka se vyhlašuje jako cena za procento a ta má
    // svoje dno — návrh „koupit sto procent za nic" by se vyhlásil za to dno
    // a nikdo by nechápal, odkud se ta cena vzala.
    const cenaMin = Math.round(PREVZETI.CENA_MIN * pct * 100);
    if (cena < cenaMin) {
      return res.status(400).json({ error: stx(req)('server.navrh_cena_mala', { p1: cenaMin }) });
    }
    // Co fond nemá, o tom nemá smysl hlasovat den a pak zjistit, že to nejde.
    // Měřit se musí proti VOLNÝM penězům, ne proti celé pokladně: co je
    // slíbené ve vyvěšených nabídkách, se nesmí utratit podruhé. Proti
    // pokladně to procházelo a provedení pak padlo na tutéž hlášku o den
    // později — fond mezitím o návrhu celý den hlasoval pro nic.
    const { volne, zamceno } = await fondVolne(moje.aliance_id, al);
    if (cena > volne) {
      return res.status(409).json({ error: nestaciHlaska(req, volne, zamceno) });
    }
    detail = { firma_id: firmaId, firma_nick: firma.company || firma.nick, pct, cena };
  } else if (druh === 'dividenda') {
    const firmaId = parseInt(b.firma_id, 10) || 0;
    const firma = await prisma.gamePlayer.findUnique({ where: { id: firmaId } });
    if (!firma || firma.disabled) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });
    // Hlasovat o věci, kterou fond stejně nemůže provést, je ztráta dne.
    const ve = await fondVeFirme(moje.aliance_id, firmaId);
    if (!ve.smi) {
      return res.status(403).json({ error: stx(req)('server.fond_v_te_firme_nerozhoduje') });
    }
    const pct = DIVIDENDA.platna(b.pct);
    const minChce = DIVIDENDA.platnyMin(b.min);
    const stropMin = DIVIDENDA.stropMin(acct._zbydeMesicne(stavu(firma), ulozeno(firma)) || 0);
    if (minChce > stropMin) {
      return res.status(409).json({ error: stx(req)('server.minimum_nad_zisk', { p1: stropMin }) });
    }
    detail = { firma_id: firmaId, firma_nick: firma.company || firma.nick, pct, min: minChce };
  } else if (druh === 'akcie') {
    const AKCIE = require('../services/game/akcie');
    const pocet = Math.max(0, Math.floor(Number(b.pocet) || 0));
    const cena = Math.max(0, Math.round(Number(b.cena) || 0));
    // Hodnotu fondu bereme k dnešku jen na kontrolu: o den později se
    // spočítá znovu a platit bude ta. Smysl téhle kontroly je, aby se
    // nehlasovalo o nesmyslu, ne aby se tu zamkla čísla.
    const h = await hodnotaFondu(moje.aliance_id);
    const v = AKCIE.vydani(h, al ? al.akcie_vydano : 0, al ? al.akcie_podil : 0, pocet, cena);
    if (!v.ok) return res.status(400).json({ error: akcieChyba(req, v.duvod) });
    detail = { pocet, cena };
  } else if (druh === 'akcie_nakup') {
    const AKCIE = require('../services/game/akcie');
    const cilId = parseInt(b.cil_id, 10) || 0;
    const pocet = Math.max(0, Math.floor(Number(b.pocet) || 0));
    if (cilId === moje.aliance_id) {
      return res.status(400).json({ error: stx(req)('server.fond_sam_sebe_nekoupi') });
    }
    const cil = await prisma.gameAliance.findUnique({ where: { id: cilId } });
    if (!cil) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
    if (!(cil.akcie_celkem > 0)) {
      return res.status(409).json({ error: stx(req)('server.fond_akcie_nevydal') });
    }
    // Kolik se dá upsat a za kolik, se počítá u CÍLE — kupuje se z jeho
    // emise za cenu, kterou si odhlasoval on. Hodnota se den nato spočítá
    // znovu; tahle kontrola je proto, aby se nehlasovalo o nesmyslu.
    const hCil = await hodnotaFondu(cilId);
    const sCil = akcieStav(cil, hCil);
    const { volne } = await fondVolne(moje.aliance_id, al);
    const r = AKCIE.koupit(Object.assign({}, sCil, { hotovost: volne }), pocet);
    if (!r.ok) return res.status(409).json({ error: akcieChyba(req, r.duvod) });
    detail = { cil_id: cilId, cil_nazev: cil.nazev, pocet, cena: r.cena, castka: r.castka };
  } else if (druh === 'akcie_dividenda') {
    const naAkcii = Math.max(1, Math.round(Number(b.na_akcii) || 0));
    const vydano = Math.max(0, Math.round((al && al.akcie_vydano) || 0));
    if (!vydano) return res.status(409).json({ error: stx(req)('server.fond_akcie_nevydal') });
    // O výplatě, na kterou fond nemá, nemá smysl hlasovat den a pak zjistit,
    // že to nejde — stejné pravidlo jako u výplaty členům.
    const { volne, zamceno } = await fondVolne(moje.aliance_id, al);
    if (naAkcii * vydano > volne) return res.status(409).json({ error: nestaciHlaska(req, volne, zamceno) });
    detail = { na_akcii: naAkcii, kusu: vydano };
  } else if (druh === 'akcie_sazba') {
    // Sazba se zadává v procentech za herní rok. Nula je platná hodnota —
    // tak se dividenda vypíná.
    const pct = Math.max(0, Math.min(AKCIE.SAZBA_MAX * 100, Number(b.sazba_pct) || 0));
    const vydano = Math.max(0, Math.round((al && al.akcie_vydano) || 0));
    if (!vydano) return res.status(409).json({ error: stx(req)('server.fond_akcie_nevydal') });
    detail = { sazba: pct / 100 };
  } else if (druh === 'odkup_podilu') {
    const e = await prisma.gameEquity.findUnique({
      where: { id: parseInt(b.equity_id, 10) || 0 } });
    // Prodávat jde jen vlastní, běžící podíl. Cizí by člen fondu prodal
    // něco, co mu nepatří, a odkoupený už neexistuje.
    if (!e || e.investor_id !== req.player.id || e.stav !== 'bezi') {
      return res.status(404).json({ error: stx(req)('server.takovy_podil_nemas') });
    }
    // Fond nekupuje podíl v sobě samém ani to, co už drží.
    const cena = await cenaPodiluDnes(e);
    if (!(cena > 0)) return res.status(409).json({ error: stx(req)('server.podil_nema_cenu') });
    const { volne, zamceno } = await fondVolne(moje.aliance_id, al);
    if (cena > volne) {
      return res.status(409).json({ error: nestaciHlaska(req, volne, zamceno) });
    }
    detail = { equity_id: e.id, firma_id: e.firma_id, firma_nick: e.firma_nick,
      podil: e.podil, cena };
  } else if (druh === 'clen_sazba') {
    // Sazba se zadává v procentech za herní rok. Nula je platná hodnota —
    // tak se dividenda členům vypíná.
    const pct = Math.max(0, Math.min(AKCIE.SAZBA_MAX * 100, Number(b.sazba_pct) || 0));
    detail = { sazba: pct / 100 };
  } else if (druh === 'stahnout') {
    const cil = await prisma.gameFondNavrh.findUnique({
      where: { id: parseInt(b.navrh_id, 10) || 0 } });
    if (!cil || cil.aliance_id !== moje.aliance_id) {
      return res.status(404).json({ error: stx(req)('server.navrh_neni') });
    }
    // Stahovat jde jen to, co opravdu čeká na druhou stranu. Vlastní vnitřní
    // návrh si autor stáhne sám a hlasovat o tom znovu by bylo kolečko navíc.
    if (!CEKA_NA_DRUHOU_STRANU(cil)) {
      return res.status(409).json({ error: stx(req)('server.navrh_stahnout_nejde') });
    }
    detail = { navrh_id: cil.id, druh_cile: cil.druh,
      popis: (cil.detail || {}).firma_nick || '' };
  } else if (druh === 'zrusit') {
    const t = await prisma.gameTender.findUnique({
      where: { id: parseInt(b.tender_id, 10) || 0 } });
    if (!t || t.fond_id !== moje.aliance_id || PREVZETI.stav(t) !== 'bezi') {
      return res.status(404).json({ error: stx(req)('server.tahle_nabidka_uz_nebezi') });
    }
    detail = { tender_id: t.id, firma_nick: t.firma_nick };
  } else {
    const castka = Math.max(1, Math.round(Number(b.castka) || 0));
    // Měří se proti volným penězům, ne proti celé pokladně: co je slíbené ve
    // vyvěšené nabídce, se nesmí rozdat podruhé.
    const { volne, zamceno } = await fondVolne(moje.aliance_id, al);
    if (castka > volne) {
      return res.status(409).json({ error: nestaciHlaska(req, volne, zamceno) });
    }
    detail = { castka };
  }

  // Dva stejné návrhy naráz by si braly hlasy a ani jeden by neprošel. U stažení
  // se ale sráží jen návrhy na tutéž nabídku — dvě různé nabídky se dají
  // stahovat každá zvlášť.
  const bezici = await prisma.gameFondNavrh.findMany({
    where: { aliance_id: moje.aliance_id, druh, stav: 'bezi' } });
  // Stažení se u většinového člena překlopí na „přijato" hned prvním hlasem,
  // takže by se dalo založit podruhé a na kartě by visela dvě stejná. Sráží
  // se proto i s tím, co už je odhlasované a čeká jen na vyhlášení.
  const uzStahuje = druh === 'stahnout'
    ? await prisma.gameFondNavrh.findMany({
      where: { aliance_id: moje.aliance_id, druh, stav: { in: ['bezi', 'prijat'] } } })
    : [];
  const koliduje = druh === 'zrusit'
    ? bezici.some((x) => (x.detail || {}).tender_id === detail.tender_id)
    : druh === 'stahnout'
      ? uzStahuje.some((x) => (x.detail || {}).navrh_id === detail.navrh_id)
      : bezici.length > 0;
  if (koliduje) return res.status(409).json({ error: stx(req)('server.navrh_uz_bezi') });

  const n = await prisma.gameFondNavrh.create({ data: {
    aliance_id: moje.aliance_id, autor_id: req.player.id, druh, detail,
    prah: DRUHY[druh].prah,
    do: new Date(Date.now() + NAVRH_HODIN * 3600000) } });
  // Navrhovatel je pro — jinak by musel hlasovat o vlastním návrhu zvlášť.
  await prisma.gameFondHlas.create({ data: {
    navrh_id: n.id, clen_id: req.player.id, volba: 'pro' } }).catch(() => {});
  // A hned se podívat, jestli to tím neprošlo. Kdo drží většinu vkladů sám
  // — třeba jediný člen fondu — má rozhodnuto už tímhle hlasem a nemá na co
  // čekat. Bez tohohle řádku návrh uvízl: stav se překlápěl jen při
  // hlasování, takže už schválený návrh nešlo vyhlásit.
  const hned = await stavNavrhu(n);
  if (hned.proslo) {
    await prisma.gameFondNavrh.update({ where: { id: n.id },
      data: { stav: 'prijat', vysledek: hned } });
  }

  const komu = radky.map((r) => r.clen_id).filter((x) => x !== req.player.id);
  if (komu.length) {
    const udaje = DRUHY[druh].udaje(detail, req.player.nick, al ? al.nazev : '');
    await prisma.gameDelivery.createMany({ data: komu.map((pid) => ({
      player_id: pid, kind: 'zprava',
      text_kod: DRUHY[druh].kod, text_data: udaje,
    })) });
  }
  res.json({ ok: true, id: n.id, prijat: !!hned.proslo });
}));

// POST /trade/aliance/fond/navrh/:id/hlas { volba } → pro, nebo proti
router.post('/trade/aliance/fond/navrh/:id/hlas', hrac, api(async (req, res) => {
  const { n, moje } = await navrhMuj(req.player.id, req.params.id);
  if (!n || !moje) return res.status(404).json({ error: stx(req)('server.navrh_neni') });
  if (n.stav !== 'bezi' || new Date(n.do) <= new Date()) {
    return res.status(409).json({ error: stx(req)('server.navrh_dobehl') });
  }
  const radky = await vkladyFondu(moje.aliance_id);
  if (!radky.some((r) => r.clen_id === req.player.id && r.castka > 0)) {
    return res.status(403).json({ error: stx(req)('server.ve_fondu_nehlasujes') });
  }
  const volba = String((req.body || {}).volba || '') === 'proti' ? 'proti' : 'pro';
  await prisma.gameFondHlas.upsert({
    where: { navrh_id_clen_id: { navrh_id: n.id, clen_id: req.player.id } },
    create: { navrh_id: n.id, clen_id: req.player.id, volba },
    update: { volba } });
  const v = await stavNavrhu(n);
  // Jakmile je většina pro, nemá smysl čekat na lhůtu — výsledek se už
  // nezmění. Mlčení je ne, takže zbytek hlasů návrh nepřehlasuje.
  if (v.proslo) {
    // U nabídky zvenču s protinávrhem fond odsouhlasil SVÉ podmínky, ne ty
    // majitelovy — míč je proto na jeho straně a provede se to až když
    // kejvne. Bez tohohle by fond jednostranně změnil cenu a rovnou nákup
    // provedl za částku, se kterou druhá strana nesouhlasila.
    const ceka = n.druh === 'nabidka' && !FONDNAB.smiProtinavrh(n.detail);
    await prisma.gameFondNavrh.update({ where: { id: n.id },
      data: { stav: ceka ? 'protinavrh' : 'prijat', vysledek: v } });
    if (ceka) {
      const al = await prisma.gameAliance.findUnique({ where: { id: n.aliance_id } });
      const na = FONDNAB.naStole(n.detail);
      await prisma.gameDelivery.create({ data: { player_id: n.autor_id, kind: 'zprava',
        text_kod: 'dor.fond_protinavrh_tobe',
        text_data: { p1: (al && al.nazev) || '', p2: Math.round(na.podil * 100),
          p3: Math.round(na.cena) } } }).catch(() => {});
    }
  }
  res.json({ ok: true, volba, pro: v.pro, chybi: v.chybi, prijat: !!v.proslo });
}));

// POST /trade/aliance/fond/navrh/:id/zrusit → stáhnout vlastní návrh
//
// Překlep v ceně se jinak nedá vzít zpátky a návrh by na kartě visel
// napořád. Stáhnout ho smí jen ten, kdo ho podal — cizí návrh se přebíjí
// hlasováním, ne mazáním. Co už se vyhlásilo, se neruší: nabídka běží ve
// hře a podílníci se podle ní rozhodují.
router.post('/trade/aliance/fond/navrh/:id/zrusit', hrac, api(async (req, res) => {
  const { n, moje } = await navrhMuj(req.player.id, req.params.id);
  if (!n || !moje) return res.status(404).json({ error: stx(req)('server.navrh_neni') });
  if (n.autor_id !== req.player.id) {
    return res.status(403).json({ error: stx(req)('server.navrh_neni_tvuj') });
  }
  if (n.stav === 'proveden') return res.status(409).json({ error: stx(req)('server.navrh_uz_proveden') });
  await prisma.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'zrusen' } });
  res.json({ ok: true });
}));


// ─── Nabídka podílu fondu zvenčí ────────────────────────────────────────────
// Majitel firmy nabídne fondu podíl ve své firmě. Fond to dostane mezi věci
// k rozhodnutí a hlasuje o tom stejně jako o čemkoli jiném — jen autorem je
// někdo, kdo ve fondu není a hlasovat v něm nesmí. Proto se mu, na rozdíl od
// vnitřních návrhů, nepřipisuje hlas „pro".
//
// Smlouvá se jedno kolo: fond může místo přijetí odhlasovat jinou cenu nebo
// procento, nabídka se vrátí majiteli a ten ji přijme, nebo odmítne.

// Kolik té firmy fond drží dnes. Obě strany mají předem vidět, jestli tím
// fond získá většinu — rozhoduje kolektivně a zpátky se to nekoupí.
async function fondDrziVeFirme(alianceId, firmaId) {
  const r = await prisma.gameEquity.findMany({
    where: { fond_id: alianceId, firma_id: firmaId, stav: 'bezi' }, select: { podil: true } });
  return r.reduce((a, x) => a + (Number(x.podil) || 0), 0);
}
// Křivka hodnoty fondu se vzorkuje jednou za hodinu — na to, aby vůbec
// existovala. Po pohybu penězi ale musí mít bod hned: člen se po nákupu za
// šedesát milionů podívá do grafu okamžitě a dosud viděl rovnou čáru, jako
// by se nestalo nic. Volá se AŽ PO dokončení transakce, jinak by se vzorek
// vzal ze stavu před zápisem. Selhat smí tiše — graf není důvod shodit
// hráči obchod, který už proběhl.
const vzorekFondu = (alianceId) => {
  require('../services/game/fond-historie').vzorkujFond(alianceId)
    .catch((e) => console.warn('[game-fond-historie]', e && e.message));
};

// Volné peníze fondu: pokladna mínus to, co je slíbené ve vyvěšených nabídkách.
// Vrací se i ta zamčená částka — bez ní je hláška „fond na to nemá" k ničemu.
// Podílník vidí v pokladně šedesát milionů a nemá šanci uhodnout, že dvě
// třetiny z nich drží sedm nabídek, které fond sám vyvěsil.
async function fondVolne(alianceId, alianceHotova) {
  return VOLNE.volne(alianceId, alianceHotova);
}
// Jediné znění pro všechna místa, kde fondu nestačí peníze.
const nestaciHlaska = (req, volne, zamceno) =>
  stx(req)('server.fond_na_to_nema', { p1: volne, p2: zamceno });

// Dnešní hodnota fondu: pokladna plus to, co fond drží. Bere se TOTÉŽ číslo,
// jaké kreslí graf — kdyby si vydání akcií počítalo hodnotu po svém, prodal
// by fond kus sebe podle jiné hodnoty, než jakou členům ukazuje panel.
async function hodnotaFondu(alianceId) {
  const HIST = require('../services/game/fond-historie');
  const f = (await HIST.hodnoty().catch(() => [])).find((x) => x.id === alianceId);
  if (f) return Math.max(0, Math.round(f.hodnota));
  // Když se ocenění nepovede, zbývá aspoň pokladna. Nula by tvrdila, že fond
  // nestojí nic, a vydání akcií by podle ní prodalo celý fond za hubičku.
  const al = await prisma.gameAliance.findUnique({ where: { id: alianceId } });
  return Math.max(0, Math.round((al && al.pokladna) || 0));
}

// Proč vydání nebo nabídka neprošly. Jedno znění pro podání i provedení.
function akcieChyba(req, duvod) {
  const AKCIE = require('../services/game/akcie');
  if (duvod === 'pocet_maly' || duvod === 'pocet_velky') {
    return stx(req)('server.akcie_pocet_mimo', { p1: AKCIE.POCET_MAX });
  }
  if (duvod === 'cena_mala' || duvod === 'cena_velka') {
    return stx(req)('server.akcie_cena_mimo', { p1: AKCIE.CENA_MIN });
  }
  if (duvod === 'podil_velky') {
    return stx(req)('server.akcie_podil_velky', { p1: Math.round(AKCIE.PODIL_MAX * 100) });
  }
  if (duvod === 'fond_nema_hodnotu') return stx(req)('server.fond_nema_hodnotu');
  if (duvod === 'fond_tolik_nema') return stx(req)('server.fond_akcie_tolik_nema');
  if (duvod === 'tolik_nedrzis') return stx(req)('server.tolik_akcii_nedrzis');
  if (duvod === 'nemas_hotovost') return stx(req)('server.na_akcie_nemas');
  return stx(req)('server.nabidka_nejde');
}
// Hláška k důvodu, proč nabídka neprošla. Jeden překlad pro obě místa, kde se
// kontroluje — při podání a znovu při provedení.
function nabidkaChyba(req, duvod, udaje) {
  if (duvod === 'cena_mala') return stx(req)('server.navrh_cena_mala', { p1: FONDNAB.CENA_MIN });
  if (duvod === 'uz_prodano') {
    return stx(req)('server.z_firmy_je_prodano_uz_pct', { p1: Math.round((udaje.prodano || 0) * 100) });
  }
  if (duvod === 'fond_nema') return nestaciHlaska(req, udaje.volne || 0, udaje.zamceno || 0);
  if (duvod === 'fond_nedrzi') return stx(req)('server.fond_ve_tve_firme_nic_nedrzi');
  if (duvod === 'fond_tolik_nedrzi') {
    return stx(req)('server.fond_drzi_jen_pct', { p1: Math.round((udaje.drzi || 0) * 100) });
  }
  if (duvod === 'majitel_nema') {
    // Dvě místa, dvě různá „ty". Když odkup zakládá majitel, je to o jeho
    // penězích. Když ho provádí člen fondu, peníze chybí MAJITELI — a hláška
    // „Na tolik nemáš" pak člena posílala shánět je u sebe, nebo rovnou
    // v pokladně fondu, kde jich byly stovky milionů.
    return udaje.kdo
      ? stx(req)('server.na_odkup_nema_firma', { p1: udaje.kdo, p2: Math.round(udaje.hotovost || 0) })
      : stx(req)('server.na_odkup_nemas', { p1: Math.round(udaje.hotovost || 0) });
  }
  return stx(req)('server.nabidka_nejde');
}

// POST /trade/fond/zadost { aliance_id } → požádat o členství ve fondu
//
// Do fondu se dosud dalo dostat jen na pozvání. Kdo si fond vyhlédl sám,
// neměl jak dát o sobě vědět — a členové se o něm nedozvěděli vůbec.
//
// Žádost je návrh jako každý jiný, jen přichází zvenčí: hlasují o ní
// členové podle svých vkladů a žadatel do toho nemluví. Nic to nestojí a
// nikomu to nebere peníze, takže běžný práh.
router.post('/trade/fond/zadost', hrac, api(async (req, res) => {
  const alianceId = parseInt((req.body || {}).aliance_id, 10) || 0;
  const al = await prisma.gameAliance.findUnique({ where: { id: alianceId } });
  if (!al) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
  // V jednom fondu najednou. Kdo už někde je, musí nejdřív odejít — jinak by
  // se přihlásil všude a čekal, kde ho vezmou.
  // Být členem jinde nevadí: hráč může být v kolika fondech chce. Vadí jen
  // to, být už v TOMHLE.
  const uzClen = await prisma.gameAlianceClen.findFirst({
    where: { player_id: req.player.id, aliance_id: alianceId, stav: 'clen' } });
  if (uzClen) return res.status(409).json({ error: stx(req)('server.v_tomhle_fondu_uz_jsi') });
  // Pozvánka je rychlejší cesta: kdo ji má, ať ji přijme, ne aby o totéž
  // ještě žádal.
  const pozvan = await prisma.gameAlianceClen.findFirst({
    where: { player_id: req.player.id, aliance_id: alianceId, stav: 'pozvan' } });
  if (pozvan) return res.status(409).json({ error: stx(req)('server.pozvanku_uz_mas') });
  // Místo se počítá i s nevyřízenými pozvánkami, stejně jako u zvaní.
  const kolik = await prisma.gameAlianceClen.count({ where: { aliance_id: alianceId } });
  if (!ALIANCE.jeMisto(kolik)) {
    return res.status(409).json({ error: stx(req)('server.aliance_je_plna', { p1: ALIANCE.MAX_CLENU }) });
  }
  // Dvakrát o totéž se nežádá — jinak by žadatel členům zaplnil panel.
  const bezi = await prisma.gameFondNavrh.findFirst({
    where: { aliance_id: alianceId, druh: 'zadost', autor_id: req.player.id,
      stav: 'bezi', do: { gt: new Date() } } });
  if (bezi) return res.status(409).json({ error: stx(req)('server.zadost_uz_bezi') });

  const kdo = req.player.company || req.player.nick;
  const n = await prisma.gameFondNavrh.create({ data: {
    aliance_id: alianceId, autor_id: req.player.id, druh: 'zadost',
    detail: { hrac_id: req.player.id, hrac_nick: kdo },
    prah: DRUHY.zadost.prah, do: new Date(Date.now() + NAVRH_HODIN * 3600000) } });
  // Členové se to musí dozvědět — rozhodují oni, ne ten, kdo se hlásí.
  const clenove = await prisma.gameAlianceClen.findMany({
    where: { aliance_id: alianceId, stav: 'clen' }, select: { player_id: true } });
  if (clenove.length) {
    await prisma.gameDelivery.createMany({ data: clenove.map((c) => ({
      player_id: c.player_id, kind: 'zprava', text_kod: 'dor.fond_zadost',
      text_data: { p1: kdo, p2: al.nazev } })) }).catch(() => null);
  }
  console.log('[game] fond #' + alianceId + ': ' + kdo + ' žádá o členství (návrh #' + n.id + ')');
  res.json({ ok: true, navrh_id: n.id });
}));

// POST /trade/fond/nabidka { aliance_id, podil, cena } → nabídnout podíl fondu
router.post('/trade/fond/nabidka', hrac, api(async (req, res) => {
  const b = req.body || {};
  const alianceId = parseInt(b.aliance_id, 10) || 0;
  const { al, volne, zamceno } = await fondVolne(alianceId);
  if (!al) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
  const podil = Math.max(FONDNAB.PODIL_MIN,
    Math.min(FONDNAB.PODIL_MAX, Number(b.podil) || 0));
  const cena = Math.max(0, Math.min(MAX_CENA, Math.round(Number(b.cena) || 0)));
  const prodano = await prodanyPodil(req.player.id);
  const kontrola = FONDNAB.zkontroluj(podil, cena, prodano, volne);
  if (!kontrola.ok) {
    return res.status(409).json({ error: nabidkaChyba(req, kontrola.duvod, { prodano, volne, zamceno }) });
  }
  const nasl = FONDNAB.nasledky(podil, await fondDrziVeFirme(alianceId, req.player.id));
  const detail = { firma_id: req.player.id,
    firma_nick: req.player.company || req.player.nick,
    podil, cena, podil_po: nasl.podil_po, vetsina: nasl.vetsina };
  const n = await prisma.gameFondNavrh.create({ data: {
    aliance_id: alianceId, autor_id: req.player.id, druh: 'nabidka', detail,
    prah: DRUHY.nabidka.prah, do: new Date(Date.now() + NAVRH_HODIN * 3600000) } });
  // Členům to musí přijít — jsou to jejich peníze, o kterých se bude hlasovat.
  const clenove = (await vkladyFondu(alianceId)).filter((r) => r.castka > 0);
  if (clenove.length) {
    await prisma.gameDelivery.createMany({ data: clenove.map((r) => ({
      player_id: r.clen_id, kind: 'zprava', text_kod: DRUHY.nabidka.kod,
      text_data: DRUHY.nabidka.udaje(detail, detail.firma_nick, al.nazev) })) });
  }
  console.log('[game] nabídka fondu #' + alianceId + ': ' + detail.firma_nick
    + ' nabízí ' + Math.round(podil * 100) + ' % za ' + cena);
  res.json({ ok: true, navrh_id: n.id, vetsina: nasl.vetsina });
}));

// POST /trade/fond/odkup-zpet { aliance_id, podil, cena }
// Majitel firmy kupuje zpátky kus sebe, který drží fond. Vzniká to zvenčí
// stejně jako nabídka: autor není člen fondu a nehlasuje v něm.
router.post('/trade/fond/odkup-zpet', hrac, api(async (req, res) => {
  const b = req.body || {};
  const alianceId = parseInt(b.aliance_id, 10) || 0;
  const al = await prisma.gameAliance.findUnique({ where: { id: alianceId } });
  if (!al) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
  const drzi = await fondDrziVeFirme(alianceId, req.player.id);
  const podil = Math.max(0, Math.min(FONDNAB.PODIL_MAX, Number(b.podil) || 0));
  const cena = Math.max(0, Math.min(MAX_CENA, Math.round(Number(b.cena) || 0)));
  const hotovost = Math.round(stavu(req.player).cash || 0);
  const kontrola = FONDNAB.zkontrolujZpet(podil, cena, drzi, hotovost);
  if (!kontrola.ok) {
    return res.status(409).json({ error: nabidkaChyba(req, kontrola.duvod, { drzi, hotovost }) });
  }
  const nasl = FONDNAB.nasledkyZpet(podil, drzi);
  const detail = { firma_id: req.player.id,
    firma_nick: req.player.company || req.player.nick,
    podil, cena, drzi_ted: drzi, podil_po: nasl.podil_po, vetsina: nasl.vetsina };
  const n = await prisma.gameFondNavrh.create({ data: {
    aliance_id: alianceId, autor_id: req.player.id, druh: 'odkup_zpet', detail,
    prah: DRUHY.odkup_zpet.prah, do: new Date(Date.now() + NAVRH_HODIN * 3600000) } });
  const clenove = (await vkladyFondu(alianceId)).filter((r) => r.castka > 0);
  if (clenove.length) {
    await prisma.gameDelivery.createMany({ data: clenove.map((r) => ({
      player_id: r.clen_id, kind: 'zprava', text_kod: DRUHY.odkup_zpet.kod,
      text_data: DRUHY.odkup_zpet.udaje(detail, detail.firma_nick, al.nazev) })) });
  }
  console.log('[game] zpětný odkup #' + alianceId + ': ' + detail.firma_nick
    + ' chce zpět ' + Math.round(podil * 100) + ' % za ' + cena);
  res.json({ ok: true, navrh_id: n.id, podil_po: nasl.podil_po });
}));

// POST /trade/aliance/fond/navrh/:id/protinavrh { podil, cena }
// Fond místo přijetí nabídne jiné podmínky. Hlasy se mažou — hlasovalo se
// o něčem jiném a nechat je ležet by znamenalo schválit podmínky, které
// nikdo neviděl.
router.post('/trade/aliance/fond/navrh/:id/protinavrh', hrac, api(async (req, res) => {
  const { n, moje } = await navrhMuj(req.player.id, req.params.id);
  if (!n || !moje || (n.druh !== 'nabidka' && n.druh !== 'odkup_zpet')) {
    return res.status(404).json({ error: stx(req)('server.navrh_neni') });
  }
  if (n.stav !== 'bezi') return res.status(409).json({ error: stx(req)('server.navrh_dobehl') });
  // Protinávrh smí podat jen ten, kdo do fondu vložil — jako každý návrh.
  const radky = await vkladyFondu(moje.aliance_id);
  if (!radky.some((r) => r.clen_id === req.player.id && r.castka > 0)) {
    return res.status(403).json({ error: stx(req)('server.ve_fondu_nehlasujes') });
  }
  if (!FONDNAB.smiProtinavrh(n.detail)) {
    return res.status(409).json({ error: stx(req)('server.protinavrh_uz_byl') });
  }
  const b = req.body || {};
  const podil = Math.max(FONDNAB.PODIL_MIN,
    Math.min(FONDNAB.PODIL_MAX, Number(b.podil) || 0));
  const cena = Math.max(0, Math.min(MAX_CENA, Math.round(Number(b.cena) || 0)));
  const { al, volne, zamceno } = await fondVolne(moje.aliance_id);
  const firmaId = (n.detail || {}).firma_id || 0;
  const drzi = await fondDrziVeFirme(moje.aliance_id, firmaId);
  let kontrola, nasl;
  if (n.druh === 'odkup_zpet') {
    // U zpětného odkupu se nekontroluje pokladna fondu, ale to, co fond drží
    // a na co má majitel. Hotovost se bere k dnešku — od podání návrhu mohl
    // majitel utratit, a hlasovat den o ceně, kterou nemá, nemá smysl.
    const majitel = await prisma.gamePlayer.findUnique({ where: { id: firmaId },
      select: { state: true, state_at: true } }).catch(() => null);
    const hotovost = Math.round(stavu(majitel).cash || 0);
    kontrola = FONDNAB.zkontrolujZpet(podil, cena, drzi, hotovost);
    if (!kontrola.ok) {
      return res.status(409).json({ error: nabidkaChyba(req, kontrola.duvod, { drzi, hotovost }) });
    }
    nasl = FONDNAB.nasledkyZpet(podil, drzi);
  } else {
    const prodano = await prodanyPodil(firmaId);
    kontrola = FONDNAB.zkontroluj(podil, cena, prodano, volne);
    if (!kontrola.ok) {
      return res.status(409).json({ error: nabidkaChyba(req, kontrola.duvod, { prodano, volne, zamceno }) });
    }
    nasl = FONDNAB.nasledky(podil, drzi);
  }
  const detail = Object.assign({}, n.detail, { podil_po: nasl.podil_po, vetsina: nasl.vetsina,
    protinavrh: { podil, cena, od_id: req.player.id, od: req.player.nick, kdy: new Date() } });
  await prisma.$transaction([
    prisma.gameFondHlas.deleteMany({ where: { navrh_id: n.id } }),
    prisma.gameFondNavrh.update({ where: { id: n.id },
      data: { detail, do: new Date(Date.now() + NAVRH_HODIN * 3600000) } }),
  ]);
  const komu = radky.map((r) => r.clen_id).filter((x) => x !== req.player.id);
  if (komu.length) {
    await prisma.gameDelivery.createMany({ data: komu.map((pid) => ({
      player_id: pid, kind: 'zprava', text_kod: 'dor.fond_protinavrh',
      text_data: { p1: req.player.nick, p2: (al && al.nazev) || '',
        p3: Math.round(podil * 100), p4: cena } })) });
  }
  res.json({ ok: true });
}));

// POST /trade/fond/nabidka/:id/odpoved { volba } → majitel na protinávrh
router.post('/trade/fond/nabidka/:id/odpoved', hrac, api(async (req, res) => {
  const n = await prisma.gameFondNavrh.findUnique({
    where: { id: parseInt(req.params.id, 10) || 0 } });
  if (!n || (n.druh !== 'nabidka' && n.druh !== 'odkup_zpet')) {
    return res.status(404).json({ error: stx(req)('server.nabidka_neni') });
  }
  if (n.autor_id !== req.player.id) return res.status(403).json({ error: stx(req)('server.nabidka_neni_tvoje') });
  if (n.stav !== 'protinavrh') return res.status(409).json({ error: stx(req)('server.nabidka_uz_nebezi') });
  const prijmout = String((req.body || {}).volba || '') === 'prijmout';
  await prisma.gameFondNavrh.update({ where: { id: n.id },
    data: { stav: prijmout ? 'prijat' : 'zamitnut' } });
  const al = await prisma.gameAliance.findUnique({ where: { id: n.aliance_id } });
  const clenove = (await vkladyFondu(n.aliance_id)).filter((r) => r.castka > 0);
  if (clenove.length) {
    await prisma.gameDelivery.createMany({ data: clenove.map((r) => ({
      player_id: r.clen_id, kind: 'zprava',
      text_kod: prijmout ? 'dor.fond_nabidka_prijata' : 'dor.fond_nabidka_odmitnuta',
      text_data: { p1: (n.detail || {}).firma_nick || '', p2: (al && al.nazev) || '' } })) });
  }
  res.json({ ok: true, stav: prijmout ? 'prijat' : 'zamitnut' });
}));

// POST /trade/fond/nabidka/:id/stahnout → majitel vezme nabídku zpět
router.post('/trade/fond/nabidka/:id/stahnout', hrac, api(async (req, res) => {
  const n = await prisma.gameFondNavrh.findUnique({
    where: { id: parseInt(req.params.id, 10) || 0 } });
  if (!n || (n.druh !== 'nabidka' && n.druh !== 'odkup_zpet')) {
    return res.status(404).json({ error: stx(req)('server.nabidka_neni') });
  }
  if (n.autor_id !== req.player.id) return res.status(403).json({ error: stx(req)('server.nabidka_neni_tvoje') });
  if (n.stav === 'proveden') return res.status(409).json({ error: stx(req)('server.navrh_uz_proveden') });
  await prisma.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'zrusen' } });
  res.json({ ok: true });
}));

// POST /trade/aliance/fond/navrh/:id/provest → přijatý návrh se provede
//
// Fond nikomu podíl nebere. Co se provedením stane, je VEŘEJNÁ NABÍDKA na
// firmu: cena za procento a lhůta, a každý podílník se rozhoduje sám za
// sebe. Tak to v téhle hře chodí u všech podílů a fond v tom není výjimka.
router.post('/trade/aliance/fond/navrh/:id/provest', hrac, api(async (req, res) => {
  const { n, moje } = await navrhMuj(req.player.id, req.params.id);
  if (!n || !moje || !DRUHY[n.druh]) {
    return res.status(404).json({ error: stx(req)('server.navrh_neni') });
  }
  if (n.stav === 'proveden') return res.status(409).json({ error: stx(req)('server.navrh_uz_proveden') });
  if (n.stav !== 'prijat') return res.status(409).json({ error: stx(req)('server.navrh_neni_prijaty') });

  const d = n.detail || {};
  const al = await prisma.gameAliance.findUnique({ where: { id: moje.aliance_id } });
  const clenove = (await vkladyFondu(moje.aliance_id)).filter((r) => r.castka > 0);
  const zprava = async (kod, udaje, komu) => {
    const lide = (komu || clenove.map((r) => r.clen_id)).filter((x) => x != null);
    if (!lide.length) return;
    await prisma.gameDelivery.createMany({ data: lide.map((pid) => ({
      player_id: pid, kind: 'zprava', text_kod: kod, text_data: udaje })) });
  };

  // ── Stažení rozhodnutí, které čeká na druhou stranu ───────────────────────
  // Fond ho poslal většinou a většinou ho bere zpátky. Co se mezitím stihlo
  // provést nebo zhaslo samo, se nestahuje — návrh ale nemá důvod viset dál.
  if (n.druh === 'stahnout') {
    const cil = await prisma.gameFondNavrh.findUnique({ where: { id: d.navrh_id || 0 } });
    const uzavri = () => prisma.gameFondNavrh.update({ where: { id: n.id },
      data: { stav: 'proveden' } });
    if (!cil || cil.aliance_id !== moje.aliance_id || !CEKA_NA_DRUHOU_STRANU(cil)) {
      await uzavri();
      return res.json({ ok: true, uz_nebezi: true });
    }
    await prisma.gameFondNavrh.update({ where: { id: cil.id }, data: { stav: 'zrusen' } });
    await uzavri();
    await zprava('dor.fond_stazen_navrh',
      { p1: (al && al.nazev) || '', p2: d.popis || '' });
    console.log('[game] fond #' + moje.aliance_id + ': stáhl návrh #' + cil.id);
    return res.json({ ok: true });
  }

  // ── Stažení vyvěšené nabídky ───────────────────────────────────────────────
  // Dokud tohle nebylo, neměl fond jak nabídku vzít zpět: stáhnout ji smí jen
  // ten, kdo ji vyhlásil, a fondová nabídka žádného hráče jako vyhlašovatele
  // nemá. Peníze pod ní zůstávaly zamčené až do konce lhůty.
  if (n.druh === 'zrusit') {
    const t = await prisma.gameTender.findUnique({ where: { id: d.tender_id || 0 } });
    const uzavri = () => prisma.gameFondNavrh.update({ where: { id: n.id },
      data: { stav: 'proveden' } });
    // Nabídka mezitím doběhla nebo se naplnila — není co stahovat, ale návrh
    // nemá důvod viset dál.
    if (!t || t.fond_id !== moje.aliance_id || PREVZETI.stav(t) !== 'bezi') {
      await uzavri();
      return res.json({ ok: true, uz_nebezi: true });
    }
    await prisma.gameTender.update({ where: { id: t.id }, data: { stav: 'zrusena' } });
    await uzavri();
    await zprava('dor.fond_stazeno',
      { p1: (al && al.nazev) || '', p2: t.firma_nick || '' });
    console.log('[game] fond #' + moje.aliance_id + ': stáhl nabídku na ' + t.firma_nick);
    return res.json({ ok: true });
  }

  // ── Žádost o členství ─────────────────────────────────────────────────────
  // Členové kývli. Než se ale žadatel zapíše, musí platit totéž co při
  // podání: pořád nesmí být v jiném fondu a pořád se musí vejít do stropu.
  // Mezi hlasováním a provedením je až den a za ten se obojí může změnit.
  if (n.druh === 'zadost') {
    const koho = parseInt(d.hrac_id, 10) || 0;
    const uzavri = () => prisma.gameFondNavrh.update({ where: { id: n.id },
      data: { stav: 'proveden' } });
    // Mezi hlasováním a provedením mohl žadatel vstoupit sem i jinam. Jinam
    // nevadí — členství se nevylučují. Sem ano: podruhé přijmout nejde.
    const jinde = await prisma.gameAlianceClen.findFirst({
      where: { player_id: koho, aliance_id: moje.aliance_id, stav: 'clen' } });
    if (jinde) {
      await uzavri();
      return res.status(409).json({ error: stx(req)('server.ten_hrac_uz_clenem_je') });
    }
    const kolik = await prisma.gameAlianceClen.count({ where: { aliance_id: moje.aliance_id } });
    if (!ALIANCE.jeMisto(kolik)) {
      return res.status(409).json({ error: stx(req)('server.aliance_je_plna', { p1: ALIANCE.MAX_CLENU }) });
    }
    // Upsert, ne create: žadatel tu může mít starý řádek po odmítnuté
    // pozvánce a unikátní index by zápis shodil.
    await prisma.gameAlianceClen.upsert({
      where: { aliance_id_player_id: { aliance_id: moje.aliance_id, player_id: koho } },
      create: { aliance_id: moje.aliance_id, player_id: koho, stav: 'clen',
        pozval_id: req.player.id },
      update: { stav: 'clen', pozval_id: req.player.id } });
    await uzavri();
    await prisma.gameDelivery.create({ data: { player_id: koho, kind: 'zprava',
      text_kod: 'dor.fond_zadost_prijata',
      text_data: { p1: (al && al.nazev) || '' } } }).catch(() => null);
    await zprava('dor.fond_zadost_hotovo',
      { p1: d.hrac_nick || '', p2: (al && al.nazev) || '' });
    console.log('[game] fond #' + moje.aliance_id + ': přijat nový člen #' + koho);
    return res.json({ ok: true });
  }

  // ── Nabídka podílu zvenčí ─────────────────────────────────────────────────
  // Tady se teprve hýbou peníze, takže se všechno kontroluje ZNOVU. Mezi
  // hlasováním a provedením mohl majitel prodat podíl někomu jinému nebo
  // fond utratit pokladnu — a hlasování staré dvacet hodin o tom neví.
  if (n.druh === 'nabidka') {
    const firma = await prisma.gamePlayer.findUnique({ where: { id: d.firma_id || 0 } });
    if (!firma || firma.disabled) {
      return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });
    }
    const na = FONDNAB.naStole(d);
    const { volne, zamceno } = await fondVolne(moje.aliance_id, al);
    const prodano = await prodanyPodil(firma.id);
    const kontrola = FONDNAB.zkontroluj(na.podil, na.cena, prodano, volne);
    if (!kontrola.ok) {
      return res.status(409).json({ error: nabidkaChyba(req, kontrola.duvod, { prodano, volne, zamceno }) });
    }
    await prisma.$transaction(async (tx) => {
      // Otisk před změnou — bez něj by tahle cesta byla jediná, po které
      // v evidenci vlastnictví nezůstane stopa.
      const auditPred = await AUDIT.otisk(tx, firma.id);
      // Podíl patří FONDU, ne komukoli z členů — investor_id zůstává prázdné
      // a CHECK v databázi to hlídá.
      await tx.gameEquity.create({ data: {
        investor_id: null, investor_nick: (al && al.nazev) || '', fond_id: moje.aliance_id,
        firma_id: firma.id, firma_nick: firma.company || firma.nick,
        podil: na.podil, cena: na.cena, dalsi_at: new Date(Date.now() + MESIC_MS) } });
      await tx.gameAliance.update({ where: { id: moje.aliance_id },
        data: { pokladna: { decrement: na.cena } } });
      // Majitel dostane peníze doručenkou — hotovost drží jeho prohlížeč.
      await tx.gameDelivery.create({ data: { player_id: firma.id, kind: 'cash',
        amount: na.cena, popis: 'Fond ' + ((al && al.nazev) || '') + ' koupil podíl',
        text_kod: 'dor.nabidka_fondu_prodano',
        text_data: { p1: (al && al.nazev) || '', p2: Math.round(na.podil * 100),
          p3: Math.round(na.cena) } } });
      await tx.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
      await AUDIT.zapis(tx, firma.id, auditPred, { duvod: 'nabidka' });
    });
    await zprava('dor.fond_nabidka_koupeno',
      { p1: (al && al.nazev) || '', p2: firma.company || firma.nick,
        p3: Math.round(na.podil * 100), p4: Math.round(na.cena) });
    vzorekFondu(moje.aliance_id);
    console.log('[game] fond #' + moje.aliance_id + ': koupil ' + Math.round(na.podil * 100)
      + ' % ve firmě ' + firma.nick + ' za ' + na.cena);
    return res.json({ ok: true, podil: na.podil, cena: na.cena });
  }

  // ── Dividendová politika ve firmě, kde má fond většinu ──────────────
  // Většina se ověřuje znovu: mezi hlasováním a provedením mohl fond část
  // podílu prodat, a pak už mu to nepřísluší.
  if (n.druh === 'dividenda') {
    const firma = await prisma.gamePlayer.findUnique({ where: { id: d.firma_id || 0 } });
    if (!firma || firma.disabled) {
      return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });
    }
    const ve = await fondVeFirme(moje.aliance_id, firma.id);
    if (!ve.smi) {
      return res.status(403).json({ error: stx(req)('server.fond_v_te_firme_nerozhoduje') });
    }
    const pct = DIVIDENDA.platna(d.pct);
    const minChce = DIVIDENDA.platnyMin(d.min);
    const stropMin = DIVIDENDA.stropMin(acct._zbydeMesicne(stavu(firma), ulozeno(firma)) || 0);
    if (minChce > stropMin) {
      return res.status(409).json({ error: stx(req)('server.minimum_nad_zisk', { p1: stropMin }) });
    }
    await prisma.gamePlayer.update({ where: { id: firma.id },
      data: { dividenda_pct: pct, dividenda_min: minChce,
        dividenda_kdo: req.player.id, dividenda_at: new Date() } });
    await prisma.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
    const komu = await komuVeFirme(ve.radky, firma.id, req.player.id);
    if (komu.length) {
      await prisma.gameDelivery.createMany({ data: komu.map((pid) => ({
        player_id: pid, kind: 'zprava', text_kod: 'dor.fond_dividenda',
        text_data: { p1: (al && al.nazev) || '', p2: firma.company || firma.nick,
          p3: Math.round(pct * 100) } })) });
    }
    console.log('[game] fond #' + moje.aliance_id + ': dividenda ve firmě '
      + firma.nick + ' na ' + Math.round(pct * 100) + ' %');
    return res.json({ ok: true, pct });
  }

  // ── Vydání akcií ──────────────────────────────────────────────────────────
  // Akcie se vydáním NEPRODÁVAJÍ nikomu konkrétnímu: fond je vyvěsí do
  // pořadníku jako svůj prodej za odhlasovanou cenu a kdokoli si je odtamtud
  // může koupit. Teprve až se akcie opravdu prodají, přibudou fondu peníze
  // a akcionářům díl — proto se tady jen založí nabídka a zapíše, za kolik
  // se vydává. Kdyby se díl posunul hned při vydání, členové by se zředili
  // za akcie, které si nikdo nekoupil.
  if (n.druh === 'akcie') {
    const AKCIE = require('../services/game/akcie');
    const pocet = Math.max(0, Math.floor(Number(d.pocet) || 0));
    const cena = Math.max(0, Math.round(Number(d.cena) || 0));
    const h = await hodnotaFondu(moje.aliance_id);
    const v = AKCIE.vydani(h, (al && al.akcie_vydano) || 0, (al && al.akcie_podil) || 0, pocet, cena);
    if (!v.ok) return res.status(409).json({ error: akcieChyba(req, v.duvod) });
    // Akcie se vydáním NEPRODÁVAJÍ nikomu konkrétnímu: jen vzniknou a fond
    // je drží jako nevydané. Díl akcionářů se posune teprve tím, co se
    // opravdu prodá — kdyby se posunul hned, členové by se zředili za akcie,
    // které si nikdo nekoupil. Odhlasovaná cena je ta vyvolávací; od ní pak
    // s cenou hýbe jen obchodování.
    await prisma.$transaction(async (tx) => {
      await tx.gameAliance.update({ where: { id: moje.aliance_id },
        data: { akcie_celkem: { increment: pocet }, akcie_cena: cena } });
      await tx.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
    });
    await zprava('dor.fond_akcie_vydany',
      { p1: (al && al.nazev) || '', p2: pocet, p3: cena });
    console.log('[game] fond #' + moje.aliance_id + ': vydal ' + pocet
      + ' akcií po ' + cena);
    return res.json({ ok: true, pocet, cena });
  }

  // ── Sazba dividendy ─────────────────────────────────────────
  // Nic se teď nevyplácí — jen se zapne nabíhání. Od téhle chvíle, ne zpětně:
  // akcionářům se proto posune začátek na teď, jinak by první pohled do hry
  // vyplatil celou dobu, kdy žádná sazba neplatila.
  if (n.druh === 'akcie_sazba') {
    const sazba = Math.max(0, Math.min(AKCIE.SAZBA_MAX, Number(d.sazba) || 0));
    await prisma.$transaction(async (tx) => {
      await tx.gameAliance.update({ where: { id: moje.aliance_id },
        data: { akcie_sazba: sazba } });
      await tx.gameAkcie.updateMany({ where: { aliance_id: moje.aliance_id },
        data: { dividenda_do: new Date() } });
      await tx.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
    });
    await zprava('dor.fond_akcie_sazba',
      { p1: (al && al.nazev) || '', p2: Math.round(sazba * 1000) / 10 });
    console.log('[game] fond #' + moje.aliance_id + ': sazba dividendy '
      + Math.round(sazba * 1000) / 10 + ' % p.a.');
    return res.json({ ok: true, sazba });
  }

  // ── Odkup podílu od člena ───────────────────────────────────
  // Podíl přejde na fond a člen dostane peníze. Cena se počítá ZNOVU k dnešku:
  // mezi hlasováním a provedením může uběhnout den a firma se mezitím hne.
  if (n.druh === 'odkup_podilu') {
    const e = await prisma.gameEquity.findUnique({
      where: { id: parseInt(d.equity_id, 10) || 0 } });
    if (!e || e.stav !== 'bezi' || e.investor_id == null) {
      return res.status(409).json({ error: stx(req)('server.takovy_podil_nemas') });
    }
    const prodavajici = e.investor_id;
    const cena = await cenaPodiluDnes(e);
    const { volne, zamceno } = await fondVolne(moje.aliance_id, al);
    if (cena > volne) {
      return res.status(409).json({ error: nestaciHlaska(req, volne, zamceno) });
    }
    try {
      await prisma.$transaction(async (tx) => {
        const auditPred = await AUDIT.otisk(tx, e.firma_id);
        // Podíl teď patří FONDU: investor_id se vyprázdní, fond_id se vyplní.
        // CHECK v databázi hlídá, že to není obojí ani ani jedno.
        const presun = await tx.gameEquity.updateMany({
          where: { id: e.id, stav: 'bezi', investor_id: prodavajici },
          data: { investor_id: null, investor_nick: (al && al.nazev) || '',
            fond_id: moje.aliance_id } });
        if (!presun.count) throw new SOUBEH.Soubeh('server.takovy_podil_nemas');
        await tx.gameAliance.update({ where: { id: moje.aliance_id },
          data: { pokladna: { decrement: cena } } });
        // Peníze jdou doručenkou — hotovost drží prohlížeč prodávajícího.
        await tx.gameDelivery.create({ data: { player_id: prodavajici, kind: 'cash',
          amount: cena, popis: 'Fond ' + ((al && al.nazev) || '') + ' koupil tvůj podíl',
          text_kod: 'dor.fond_koupil_podil',
          text_data: { p1: (al && al.nazev) || '', p2: e.firma_nick,
            p3: Math.round((e.podil || 0) * 100), p4: cena } } });
        await tx.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
        await AUDIT.zapis(tx, e.firma_id, auditPred, { duvod: 'odkup_fondem' });
      });
    } catch (er) { if (SOUBEH.odpoved(er, res, stx(req))) return; throw er; }
    vzorekFondu(moje.aliance_id);
    await zprava('dor.fond_odkoupil_podil',
      { p1: (al && al.nazev) || '', p2: e.firma_nick,
        p3: Math.round((e.podil || 0) * 100), p4: cena });
    console.log('[game] fond #' + moje.aliance_id + ': odkoupil podíl ' + e.id
      + ' od #' + prodavajici + ' za ' + cena);
    return res.json({ ok: true, cena });
  }

  // ── Zpětný odkup: fond prodá majiteli kus jeho firmy ─────────
  // Peníze jdou do pokladny fondu, podíl se uzavírá — majitel nedrží podíl
  // sám v sobě, prostě mu ta část firmy zase patří. Platí se to, na čem se
  // strany dohodly (naStole), ne to, co bylo v prvním návrhu.
  if (n.druh === 'odkup_zpet') {
    const na = FONDNAB.naStole(d);
    const firmaId = parseInt(d.firma_id, 10) || 0;
    const majitel = await prisma.gamePlayer.findUnique({ where: { id: firmaId },
      select: { id: true, nick: true, company: true, state: true, state_at: true } }).catch(() => null);
    if (!majitel) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });
    const hotovost = Math.round(stavu(majitel).cash || 0);
    const drzi = await fondDrziVeFirme(moje.aliance_id, firmaId);
    const kontrola = FONDNAB.zkontrolujZpet(na.podil, na.cena, drzi, hotovost);
    if (!kontrola.ok) {
      return res.status(409).json({ error: nabidkaChyba(req, kontrola.duvod,
        { drzi, hotovost, kdo: majitel.company || majitel.nick }) });
    }
    // Řádky fondu v té firmě. Ubírá se od největšího, ať jich zbyde co
    // nejmíň — podíl se může skládat z několika nákupů.
    const rows = await prisma.gameEquity.findMany({
      where: { fond_id: moje.aliance_id, firma_id: firmaId, stav: 'bezi' },
      orderBy: { podil: 'desc' } });
    try {
      await prisma.$transaction(async (tx) => {
        const auditPred = await AUDIT.otisk(tx, firmaId);
        let zbyva = na.podil;
        for (const e of rows) {
          if (zbyva <= 1e-9) break;
          // Zbytek pod desetinou procenta nemá cenu držet — vezme se celý.
          if (e.podil - zbyva < 0.001) {
            const hotovo = await tx.gameEquity.updateMany({
              where: { id: e.id, stav: 'bezi' }, data: { stav: 'odkoupeno' } });
            if (!hotovo.count) throw new SOUBEH.Soubeh('server.takovy_podil_uz_nebezi');
            zbyva -= e.podil;
          } else {
            // Pořizovací cena se krátí na zbytek, ať nezůstane u malého
            // podílu cena za celý původní balík.
            const dil = (v) => Math.round((Number(v) || 0) * ((e.podil - zbyva) / e.podil));
            const hotovo = await tx.gameEquity.updateMany({
              where: { id: e.id, stav: 'bezi' },
              data: { podil: Math.round((e.podil - zbyva) * 1000) / 1000,
                cena: dil(e.cena), vyplaceno: dil(e.vyplaceno) } });
            if (!hotovo.count) throw new SOUBEH.Soubeh('server.takovy_podil_uz_nebezi');
            zbyva = 0;
          }
        }
        await tx.gameAliance.update({ where: { id: moje.aliance_id },
          data: { pokladna: { increment: na.cena } } });
        // Hotovost drží prohlížeč majitele, takže mu peníze odejdou doručenkou.
        await tx.gameDelivery.create({ data: { player_id: firmaId, kind: 'cash',
          amount: -na.cena, popis: 'Odkoupil jsi podíl zpět od fondu ' + ((al && al.nazev) || ''),
          text_kod: 'dor.fond_odkup_zpet_zaplaceno',
          text_data: { p1: (al && al.nazev) || '', p2: Math.round(na.podil * 100), p3: na.cena } } });
        await tx.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
        await AUDIT.zapis(tx, firmaId, auditPred, { duvod: 'odkup_zpet_od_fondu' });
      });
    } catch (er) { if (SOUBEH.odpoved(er, res, stx(req))) return; throw er; }
    vzorekFondu(moje.aliance_id);
    await zprava('dor.fond_odkup_zpet_hotovo',
      { p1: (al && al.nazev) || '', p2: d.firma_nick || '',
        p3: Math.round(na.podil * 100), p4: na.cena });
    console.log('[game] fond #' + moje.aliance_id + ': prodal zpět '
      + Math.round(na.podil * 100) + ' % firmy #' + firmaId + ' za ' + na.cena);
    return res.json({ ok: true, cena: na.cena, podil: na.podil });
  }

  // ── Sazba dividendy členům ───────────────────────────────────
  // Stejně jako u akcionářů: nic se teď nevyplácí, jen se zapne nabíhání
  // od téhle chvíle. Zpětně by první pohled vyplatil celou dobu, kdy žádná
  // sazba neplatila.
  if (n.druh === 'clen_sazba') {
    const sazba = Math.max(0, Math.min(AKCIE.SAZBA_MAX, Number(d.sazba) || 0));
    await prisma.$transaction(async (tx) => {
      await tx.gameAliance.update({ where: { id: moje.aliance_id },
        data: { clen_sazba: sazba } });
      await tx.gameFondVklad.updateMany({ where: { aliance_id: moje.aliance_id },
        data: { dividenda_do: new Date() } });
      await tx.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
    });
    await zprava('dor.fond_clen_sazba',
      { p1: (al && al.nazev) || '', p2: Math.round(sazba * 1000) / 10 });
    console.log('[game] fond #' + moje.aliance_id + ': sazba dividendy členům '
      + Math.round(sazba * 1000) / 10 + ' % p.a.');
    return res.json({ ok: true, sazba });
  }

  // ── Dividenda akcionářům ──────────────────────────────────────────────────
  // Platí se po kusech z pokladny. Akcionář nemusí být člen fondu, takže
  // doručenka je jediná cesta, jak mu peníze poslat.
  // ── Nákup akcií jiného fondu ──────────────────────────────────────────────
  // Fond kupuje z EMISE cíle: stejná cesta jako úpis hráčem, jen držitelem je
  // fond a platí se z pokladny, ne z hotovosti. Hodnota se počítá znovu —
  // mezi hlasováním a provedením je až den a cíl mezitím mohl akcie doprodat
  // nebo změnit cenu.
  if (n.druh === 'akcie_nakup') {
    const AKCIE = require('../services/game/akcie');
    const cilId = parseInt(d.cil_id, 10) || 0;
    if (cilId === moje.aliance_id) {
      return res.status(400).json({ error: stx(req)('server.fond_sam_sebe_nekoupi') });
    }
    const cil = await prisma.gameAliance.findUnique({ where: { id: cilId } });
    if (!cil) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
    // Dividenda cíle se musí doúčtovat PŘED úpisem: po něm má fond jiný počet
    // kusů a nabíhalo by se z něj.
    await DIV.dorovnejFond(moje.aliance_id).catch(() => 0);
    const hPred = await hodnotaFondu(cilId);
    const { volne } = await fondVolne(moje.aliance_id, al);
    const r = AKCIE.koupit(Object.assign({}, akcieStav(cil, hPred), { hotovost: volne }),
      Math.max(0, Math.floor(Number(d.pocet) || 0)));
    if (!r.ok) return res.status(409).json({ error: akcieChyba(req, r.duvod) });
    const hodnotaPo = Math.max(0, hPred + r.castka);
    const ucetniPo = AKCIE.ucetniPresna(hodnotaPo, r.podil_po, r.vydano_po);
    try {
      await prisma.$transaction(async (tx) => {
        // Stav cíle čteme znovu uvnitř: mezi kontrolou a zápisem mohl koupit
        // někdo další. Podmínkou zápisu je přesně to, s čím jsme počítali.
        SOUBEH.zamkni(await tx.gameAliance.updateMany({
          where: { id: cilId, akcie_cena: cil.akcie_cena, akcie_vydano: cil.akcie_vydano },
          data: { akcie_vydano: r.vydano_po, akcie_podil: r.podil_po,
            akcie_ucetni: ucetniPo, pokladna: { increment: r.castka } } }),
        'server.cena_akcie_se_zmenila');
        // A z pokladny kupujícího to musí ubýt jen tehdy, když na to má.
        SOUBEH.zamkni(await tx.gameAliance.updateMany({
          where: { id: moje.aliance_id, pokladna: { gte: r.castka } },
          data: { pokladna: { decrement: r.castka } } }),
        'server.na_akcie_nemas');
        const radek = await tx.gameAkcie.findFirst({
          where: { aliance_id: cilId, fond_id: moje.aliance_id } });
        if (radek) {
          await tx.gameAkcie.update({ where: { id: radek.id },
            data: { pocet: { increment: r.pocet },
              porizovaci: { increment: BigInt(r.castka) } } });
        } else {
          await tx.gameAkcie.create({ data: { aliance_id: cilId,
            fond_id: moje.aliance_id, pocet: r.pocet, porizovaci: BigInt(r.castka) } });
        }
        await tx.gameAkcieObchod.create({ data: { aliance_id: cilId,
          // Úpis nemá prodávajícího: akcie tehdy vznikly. Kupujícím je fond,
          // ne hráč — proto tu žádné kupujici_id hráče není.
          kupujici_id: null, kupujici_fond_id: moje.aliance_id,
          prodavajici_id: null, pocet: r.pocet, cena: r.cena } });
        await tx.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
      });
    } catch (e) { if (SOUBEH.odpoved(e, res, stx(req))) return; throw e; }
    vzorekFondu(moje.aliance_id);
    vzorekFondu(cilId);
    await zprava('dor.fond_akcie_koupeny',
      { p1: (al && al.nazev) || '', p2: r.pocet, p3: cil.nazev, p4: r.castka });
    console.log('[game] fond #' + moje.aliance_id + ' koupil ' + r.pocet
      + ' akcií fondu #' + cilId + ' za ' + r.castka);
    return res.json({ ok: true, pocet: r.pocet, castka: r.castka });
  }

  if (n.druh === 'akcie_dividenda') {
    const naAkcii = Math.max(0, Math.round(Number(d.na_akcii) || 0));
    // Držitelem může být hráč NEBO jiný fond. Hráči se posílá doručenka,
    // fondu se připíše rovnou do pokladny — doručenky jsou vedené na hráče
    // a fond žádnou nevyzvedává.
    const drzitele = await prisma.gameAkcie.findMany({
      where: { aliance_id: moje.aliance_id, pocet: { gt: 0 } },
      select: { player_id: true, fond_id: true, pocet: true } });
    const celkem = drzitele.reduce((a, x) => a + Math.max(0, x.pocet) * naAkcii, 0);
    const { volne, zamceno } = await fondVolne(moje.aliance_id, al);
    if (celkem > volne) {
      return res.status(409).json({ error: nestaciHlaska(req, volne, zamceno) });
    }
    if (!celkem) {
      await prisma.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
      return res.json({ ok: true, vyplaceno: 0 });
    }
    await prisma.$transaction(async (tx) => {
      await tx.gameAliance.update({ where: { id: moje.aliance_id },
        data: { pokladna: { decrement: celkem } } });
      for (const x of drzitele) {
        const castka = Math.max(0, x.pocet) * naAkcii;
        if (x.fond_id != null) {
          await tx.gameAliance.update({ where: { id: x.fond_id },
            data: { pokladna: { increment: castka } } });
          continue;
        }
        await tx.gameDelivery.create({ data: {
          player_id: x.player_id, kind: 'cash', amount: castka,
          popis: 'Dividenda z akcií fondu ' + ((al && al.nazev) || ''),
          text_kod: 'dor.akcie_dividenda',
          text_data: { p1: (al && al.nazev) || '', p2: x.pocet, p3: naAkcii } } });
      }
      await tx.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
    });
    vzorekFondu(moje.aliance_id);
    // Fondům, kterým dividenda přistála do pokladny, se taky hnula hodnota —
    // bez vzorku by jim křivka ten skok zamlčela.
    drzitele.forEach((x) => { if (x.fond_id != null) vzorekFondu(x.fond_id); });
    console.log('[game] fond #' + moje.aliance_id + ': dividenda ' + naAkcii
      + ' na akcii, celkem ' + celkem);
    return res.json({ ok: true, vyplaceno: celkem, na_akcii: naAkcii });
  }

  // ── Výplata členům ────────────────────────────────────────────────────────
  // Schválená výplata se dosud neměla čím provést: návrh se překlopil na
  // „přijatý" a tím to skončilo. Peníze se dělí podle dílů ve fondu, po celých
  // korunách a beze zbytku — součet výplat se rovná rozdělované částce.
  if (n.druh === 'vyplatit') {
    const castka = Math.max(0, Math.round(d.castka || 0));
    const { volne, zamceno } = await fondVolne(moje.aliance_id, al);
    if (castka > volne) {
      return res.status(409).json({ error: nestaciHlaska(req, volne, zamceno) });
    }
    const dily = FOND.rozdeleni(castka, clenove).filter((x) => x.castka > 0);
    await prisma.$transaction(async (tx) => {
      await tx.gameAliance.update({ where: { id: moje.aliance_id },
        data: { pokladna: { decrement: castka } } });
      for (const x of dily) {
        await tx.gameDelivery.create({ data: {
          player_id: x.clen_id, kind: 'cash', amount: x.castka,
          popis: 'Výplata z fondu ' + ((al && al.nazev) || ''),
          text_kod: 'dor.fond_vyplata_dil',
          text_data: { p1: (al && al.nazev) || '', p2: x.castka } } });
      }
      await tx.gameFondNavrh.update({ where: { id: n.id }, data: { stav: 'proveden' } });
    });
    console.log('[game] fond #' + moje.aliance_id + ': vyplatil ' + castka + ' členům');
  vzorekFondu(moje.aliance_id);
    return res.json({ ok: true, vyplaceno: castka });
  }

  const { volne, zamceno } = await fondVolne(moje.aliance_id, al);
  const cena = Math.max(0, Math.round(d.cena || 0));
  if (cena > volne) {
    return res.status(409).json({ error: nestaciHlaska(req, volne, zamceno) });
  }
  const pct = Math.max(0.01, Math.min(1, Number(d.pct) || 0));
  // Stejná spodní mez jako při podání návrhu. Starý návrh, schválený ještě
  // než mez vznikla, by se jinak vyvěsil za dno a nikdo by nechápal, odkud
  // se ta cena vzala. Autor takový návrh stáhne a dá hlasovat znovu.
  const cenaMin = Math.round(PREVZETI.CENA_MIN * pct * 100);
  if (cena < cenaMin) {
    return res.status(400).json({ error: stx(req)('server.navrh_cena_mala', { p1: cenaMin }) });
  }
  const cenaZaPct = Math.max(PREVZETI.CENA_MIN, Math.round(cena / (pct * 100)));

  const t = await prisma.gameTender.create({ data: {
    fond_id: moje.aliance_id, utocnik_id: null,
    utocnik_nick: (al && al.nazev) || 'fond',
    firma_id: d.firma_id, firma_nick: d.firma_nick || '',
    cena_za_pct: cenaZaPct, max_pct: pct,
    do: new Date(Date.now() + PREVZETI.HODIN_VYCHOZI * 3600000) } });
  await prisma.gameFondNavrh.update({ where: { id: n.id },
    data: { stav: 'proveden', vysledek: Object.assign({}, n.vysledek || {}, { tender_id: t.id }) } });

  // Podílníci firmy se o nabídce musí dozvědět, stejně jako u hráčovy.
  const podilnici = await prisma.gameEquity.findMany({
    where: { firma_id: d.firma_id, stav: 'bezi' }, select: { investor_id: true } });
  const komu = Array.from(new Set(podilnici.map((e) => e.investor_id).concat([d.firma_id])))
    .filter((x) => x != null);
  if (komu.length) {
    await prisma.gameDelivery.createMany({ data: komu.map((pid) => ({
      player_id: pid, kind: 'zprava', text_kod: 'dor.fond_nabidka',
      text_data: { p1: (al && al.nazev) || '', p2: d.firma_nick || '' },
    })) });
  }
  console.log('[game] fond #' + moje.aliance_id + ': vyhlásil nabídku na ' + d.firma_nick);
  res.json({ ok: true, tender_id: t.id });
}));

// Co má fond zamčené pod svými běžícími nabídkami. Stejná úvaha jako
// u hráče: slíbené peníze se nedají slíbit podruhé.
// Počítá services/game/fond-volne — stejné číslo potřebuje i nabíhající
// dividenda a dvě různé odpovědi na „kolik fond může utratit" by byly past.
const VOLNE = require('../services/game/fond-volne');
async function fondZamceno(alianceId) {
  return VOLNE.zamceno(alianceId);
}

// POST /trade/dividenda { firma_id, pct } → většinový podílník určuje,
// kolik procent měsíčního zisku firma vyplácí.
//
// Je to první pravomoc, kterou většina ve hře má, a schválně je úzká: mění
// se jedno číslo a nic jiného. Nikdo nesahá na cizí uloženou hru — majitel
// si dál staví, co chce, jen mu z firmy odchází víc nebo míň peněz.
// Komu ve firmě poslat zprávu o změně politiky: podílníkům-hráčům, členům
// fondů, které v ní drží podíl, a majiteli firmy. Fond sám zvonek nemá a
// doručenka na jeho prázdné investor_id by zápis shodila.
async function komuVeFirme(radky, firmaId, krome) {
  const lide = new Set();
  const fondy = [];
  (radky || []).forEach((e) => {
    if (e.fond_id != null) fondy.push(e.fond_id);
    else if (e.investor_id != null) lide.add(e.investor_id);
  });
  if (fondy.length) {
    const vklady = await prisma.gameFondVklad.findMany({
      where: { aliance_id: { in: [...new Set(fondy)] }, castka: { gt: 0 } },
      select: { clen_id: true } }).catch(() => []);
    vklady.forEach((v) => lide.add(v.clen_id));
  }
  if (firmaId != null) lide.add(firmaId);
  if (krome != null) lide.delete(krome);
  return [...lide];
}

router.post('/trade/dividenda', hrac, api(async (req, res) => {
  const DIVIDENDA = require('../services/game/dividenda');
  const b = req.body || {};
  const firmaId = parseInt(b.firma_id, 10) || 0;
  const firma = await prisma.gamePlayer.findUnique({ where: { id: firmaId } });
  if (!firma || firma.disabled) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni') });

  // Většinu má držitel, ne řádka — a držitelem může být i fond aliance.
  // Sčítat podle investor_id znamenalo, že fondový podíl spadl pod prázdný
  // klíč: fond svou většinu neměl a zároveň ji „neměl nikdo", takže politika
  // zamrzla i ostatním podílníkům.
  const seznam = await prisma.gameEquity.findMany({
    where: { firma_id: firmaId, stav: 'bezi' },
    select: { investor_id: true, fond_id: true, podil: true } });
  if (!DIVIDENDA.smiMenit(seznam, req.player.id)) {
    return res.status(403).json({ error: stx(req)('server.dividendu_urcuje_vetsinovy_podilnik') });
  }

  const pct = DIVIDENDA.platna(b.pct);
  // Minimální měsíční výplata. Slíbit jde nanejvýš to, co firma teď vydělá:
  // nad tím by to nebyla dividendová politika, ale způsob, jak majiteli
  // nasbírat nedoplatek, který nemůže splatit, a tím mu zavřít obchod.
  const minChce = DIVIDENDA.platnyMin(b.min != null ? b.min : firma.dividenda_min);
  const stropMin = DIVIDENDA.stropMin(acct._zbydeMesicne(stavu(firma), ulozeno(firma)) || 0);
  if (minChce > stropMin) {
    return res.status(409).json({ error: stx(req)('server.minimum_nad_zisk', { p1: stropMin }) });
  }
  const minStary = DIVIDENDA.platnyMin(firma.dividenda_min);
  if (pct === DIVIDENDA.platna(firma.dividenda_pct) && minChce === minStary) {
    return res.json({ ok: true, pct, min: minChce });
  }

  await prisma.gamePlayer.update({ where: { id: firmaId },
    data: { dividenda_pct: pct, dividenda_min: minChce,
      dividenda_kdo: req.player.id, dividenda_at: new Date() } });

  // Majitel i ostatní podílníci se to musí dozvědět. Mění se jim příjem —
  // zjistit to až z výplaty by bylo nepěkné překvapení.
  const komu = await komuVeFirme(seznam, firmaId, req.player.id);
  if (komu.length) {
    await prisma.gameDelivery.createMany({ data: komu.map((pid) => ({
      player_id: pid, kind: 'zprava',
      popis: req.player.nick + ' nastavil ve firmě ' + firma.nick + ' výplatu zisku na '
        + Math.round(pct * 100) + ' %',
      text_kod: 'dor.dividenda_zmenena',
      text_data: { p1: req.player.nick, p2: firma.nick, p3: Math.round(pct * 100) },
    })) });
    // Minimum je druhý slib a mění příjem jinak než procento — vlastní zpráva.
    if (minChce !== minStary) {
      await prisma.gameDelivery.createMany({ data: komu.map((pid) => ({
        player_id: pid, kind: 'zprava',
        popis: req.player.nick + ' nastavil ve firmě ' + firma.nick
          + ' minimální měsíční výplatu na ' + minChce,
        text_kod: 'dor.dividenda_min_zmenena',
        text_data: { p1: req.player.nick, p2: firma.nick, p3: minChce },
      })) });
    }
  }
  console.log('[game] dividenda: ' + req.player.nick + ' → ' + firma.nick
    + ' · ' + Math.round(pct * 100) + ' %');
  res.json({ ok: true, pct });
}));

// POST /trade/prevzeti/:id/zrusit → útočník stahuje svou nabídku
router.post('/trade/prevzeti/:id/zrusit', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const t = await prisma.gameTender.findUnique({ where: { id } });
  if (!t || PREVZETI.stav(t) !== 'bezi') {
    return res.status(409).json({ error: stx(req)('server.tahle_nabidka_uz_nebezi') });
  }
  if (t.utocnik_id !== req.player.id) {
    return res.status(403).json({ error: stx(req)('server.stahnout_ji_muze_jen_kdo_ji_dal') });
  }
  await prisma.gameTender.update({ where: { id }, data: { stav: 'zrusena' } });
  console.log('[game] převzetí #' + id + ' staženo: ' + req.player.nick);
  res.json({ ok: true });
}));

// GET /trade/prevzeti → nabídky, které se mě týkají
router.get('/trade/prevzeti', hrac, api(async (req, res) => {
  res.json({ ok: true, nabidky: await PREVZETI.proHrace(req.player.id) });
}));

// POST /trade/prevzeti/:id/prodat { podil } → podílník prodává svůj kus
router.post('/trade/prevzeti/:id/prodat', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const t = await prisma.gameTender.findUnique({ where: { id } });
  if (!t || PREVZETI.stav(t) !== 'bezi') {
    return res.status(409).json({ error: stx(req)('server.tahle_nabidka_uz_nebezi') });
  }
  if (t.utocnik_id === req.player.id) {
    return res.status(400).json({ error: stx(req)('server.vlastni_nabidce_prodat_nejdes') });
  }
  // Kupujícím může být hráč, nebo fond aliance. Dál se s ním pracuje
  // stejně; liší se jen to, odkud se berou peníze a komu podíl připadne.
  let utocnik = null;
  let fond = null;
  if (t.fond_id != null) {
    fond = await prisma.gameAliance.findUnique({ where: { id: t.fond_id } });
    if (!fond) return res.status(409).json({ error: stx(req)('server.tahle_nabidka_uz_nebezi') });
  } else {
    utocnik = await prisma.gamePlayer.findUnique({ where: { id: t.utocnik_id } });
    if (!utocnik || utocnik.disabled) {
      return res.status(409).json({ error: stx(req)('server.druhy_hrac_uz_nehraje') });
    }
  }

  // Předběžně, ať se hráč dozví slušnou hlášku dřív, než se sáhne na
  // databázi. Závazné je ale až to, co se spočítá uvnitř transakce —
  // mezi těmihle řádky a zápisem může prodat někdo další.
  // Majitel firmy v evidenci podílů řádek nemá — drží ten zbytek, který
  // nikomu neprodal. Dřív se tady odmítl s tím, že v té firmě nic nedrží,
  // takže do nabídky na vlastní firmu nemohl prodat vůbec. Přitom nabídka
  // míří hlavně na něj: ostatní podílníci drží jen to, co jim sám prodal.
  const jsemFirma = t.firma_id === req.player.id;
  const mamHrube = jsemFirma
    ? await PREVZETI.zbyvaMajiteli(t.firma_id)
    : (await prisma.gameEquity.findMany({
        where: { firma_id: t.firma_id, investor_id: req.player.id, stav: 'bezi' },
        select: { podil: true },
      })).reduce((a, e) => a + (e.podil || 0), 0);
  if (!(mamHrube > 0)) return res.status(409).json({ error: stx(req)('server.v_teto_firme_nic_nedrzis') });
  const zadano = Number(req.body && req.body.podil) || 0;

  let prodano = 0, zaplaceno = 0;
  try {
  await prisma.$transaction(async (tx) => {
    // Nabídku i vlastní podíl čteme znovu a uvnitř transakce. Číslo načtené
    // venku je staré o pár desetin vteřiny a přesně do nich se trefí druhý
    // prodávající — oba by si ukrojili ze stejného zbytku a útočník by
    // vykoupil víc, než nabídl.
    const tt = await tx.gameTender.findUnique({ where: { id: t.id } });
    if (!tt || PREVZETI.stav(tt) !== 'bezi') throw new SOUBEH.Soubeh('server.tahle_nabidka_uz_nebezi');
    const moje = await tx.gameEquity.findMany({
      where: { firma_id: tt.firma_id, investor_id: req.player.id, stav: 'bezi' },
      orderBy: { id: 'asc' },
    });
    const mam = jsemFirma
      ? await PREVZETI.zbyvaMajiteli(tt.firma_id)
      : moje.reduce((a, e) => a + (e.podil || 0), 0);
    if (!(mam > 0)) throw new SOUBEH.Soubeh('server.v_teto_firme_nic_nedrzis');

    const podil = Math.min(zadano > 0 ? zadano : mam, mam, PREVZETI.zbyva(tt));
    if (!(podil > 0)) throw new SOUBEH.Soubeh('server.nabidka_je_uz_naplnena');
    const cena = PREVZETI.cenaZa(tt, podil);
    // Fond platí z pokladny, hráč z hotovosti. Pokladnu čteme uvnitř
    // transakce: mezi dvěma prodeji do téže nabídky se mohla ztenčit.
    if (fond) {
      const f = await tx.gameAliance.findUnique({ where: { id: tt.fond_id } });
      if (!f || cena > Math.round(f.pokladna || 0)) {
        throw new SOUBEH.Soubeh('server.utocnik_uz_na_to_nema');
      }
    } else if (cena > Math.round(stavu(utocnik).cash || 0)) {
      throw new SOUBEH.Soubeh('server.utocnik_uz_na_to_nema');
    }

    const auditPred = await AUDIT.otisk(tx, tt.firma_id);
    // Zbytek nabídky zabrat dřív, než se sáhne na podíly. Podmínkou je přesně
    // to číslo, se kterým jsme počítali; změnilo-li se, transakce padá a
    // nezapíše se nic.
    const koupeno = (tt.koupeno_pct || 0) + podil;
    SOUBEH.zamkni(await tx.gameTender.updateMany({
      where: { id: tt.id, stav: 'bezi', koupeno_pct: tt.koupeno_pct },
      data: { koupeno_pct: koupeno, stav: koupeno >= tt.max_pct - 1e-9 ? 'naplnena' : 'bezi' },
    }), 'server.tahle_nabidka_uz_nebezi');

    // Bereme z vlastních podílů od nejstaršího, dokud není pokryto. Každý
    // zápis má v podmínce původní velikost řádku — kdyby ho mezitím někdo
    // ukrojil (prodej do druhé nabídky, která běží nad toutéž firmou),
    // netrefí se a padá celá transakce.
    // Komu podíl připadne. U fondu zůstává investor_id prázdné — podíl
    // patří fondu, ne komukoli z členů, a CHECK v databázi to hlídá.
    const komuPatri = fond
      ? { investor_id: null, investor_nick: fond.nazev, fond_id: fond.id }
      : { investor_id: utocnik.id, investor_nick: utocnik.nick, fond_id: null };
    // Majitel nemá z čeho ukrajovat — jeho podíl je dopočet do sta procent.
    // Prodejem tedy jen přibude řádek kupujícímu a majiteli se zbytek
    // zmenší sám tím, že prodaného je víc.
    if (jsemFirma) {
      await tx.gameEquity.create({ data: Object.assign({
        firma_id: tt.firma_id, firma_nick: tt.firma_nick,
        podil, cena: PREVZETI.cenaZa(tt, podil),
        dalsi_at: new Date(Date.now() + MESIC_MS) }, komuPatri) });
    }
    let zbyvaVzit = jsemFirma ? 0 : podil;
    for (const e of moje) {
      if (zbyvaVzit <= 1e-9) break;
      const vezmi = Math.min(e.podil, zbyvaVzit);
      const zbytek = e.podil - vezmi;
      const dil = (v) => Math.round((Number(v) || 0) * (zbytek / e.podil));
      const kde = { id: e.id, investor_id: req.player.id, stav: 'bezi', podil: e.podil };
      if (zbytek < 1e-9) {
        SOUBEH.zamkni(await tx.gameEquity.updateMany({ where: kde,
          data: Object.assign({ cena: PREVZETI.cenaZa(tt, vezmi), vyplaceno: 0 }, komuPatri) }),
          'server.tvuj_podil_se_mezitim_zmenil');
      } else {
        SOUBEH.zamkni(await tx.gameEquity.updateMany({ where: kde,
          data: { podil: zbytek, cena: dil(e.cena), vyplaceno: dil(e.vyplaceno) } }),
          'server.tvuj_podil_se_mezitim_zmenil');
        await tx.gameEquity.create({ data: Object.assign({
          firma_id: tt.firma_id, firma_nick: tt.firma_nick,
          podil: vezmi, cena: PREVZETI.cenaZa(tt, vezmi), dalsi_at: e.dalsi_at }, komuPatri) });
      }
      zbyvaVzit -= vezmi;
    }
    // Prodávající dostane peníze doručenkou vždycky. Kupující je buď
    // taky hráč s doručenkou, nebo fond — tomu se strhne z pokladny,
    // protože doručenku nemá kdo vyzvednout.
    const dorucenky = [{ player_id: req.player.id, kind: 'cash', amount: cena,
      popis: 'Prodal jsi podíl ve firmě ' + tt.firma_nick,
      text_kod: 'dor.prevzeti_prodal', text_data: { p1: Math.round(podil * 100), p2: tt.firma_nick } }];
    if (fond) {
      await tx.gameAliance.update({ where: { id: fond.id },
        data: { pokladna: { decrement: cena } } });
      // Členové se musí dozvědět, že fond nakoupil — jsou to jejich peníze.
      const clenove = await tx.gameAlianceClen.findMany({
        where: { aliance_id: fond.id, stav: 'clen' }, select: { player_id: true } });
      clenove.forEach((c) => dorucenky.push({ player_id: c.player_id, kind: 'zprava',
        text_kod: 'dor.fond_koupil',
        text_data: { p1: fond.nazev, p2: Math.round(podil * 100), p3: tt.firma_nick } }));
    } else {
      dorucenky.push({ player_id: utocnik.id, kind: 'cash', amount: -cena,
        popis: 'Odkoupil jsi podíl ve firmě ' + tt.firma_nick,
        text_kod: 'dor.prevzeti_koupil', text_data: { p1: Math.round(podil * 100), p2: tt.firma_nick } });
    }
    await tx.gameDelivery.createMany({ data: dorucenky });
    await AUDIT.zapis(tx, tt.firma_id, auditPred,
      { duvod: 'prevzeti', protistrana_id: fond ? null : utocnik.id });
    prodano = podil; zaplaceno = cena;
  });
  } catch (e) { if (SOUBEH.odpoved(e, res, stx(req))) return; throw e; }
  console.log('[game] převzetí #' + t.id + ': ' + req.player.nick + ' prodal '
    + Math.round(prodano * 100) + ' % za ' + zaplaceno + ' L$');
  if (fond) vzorekFondu(fond.id);
  res.json({ ok: true, prodano, cena: zaplaceno });
}));


// ─── Akcie fondu ─────────────────────────────────────────────────────────────
// Akcionář nemusí být člen fondu: akcie si může koupit kdokoli. Proto tyhle
// cesty nekontrolují členství — jen to, jestli hráč má co prodat a čím platit.
//
// Cenu si NEURČUJE kupující. Je jedna platná cena, při vydání ji určí fond
// hlasováním a pak s ní hýbe jen obchodování. Protistranou je vždycky fond:
// prodává ze svých nevydaných kusů a vykupuje zpátky z pokladny.
const AKCIE = require('../services/game/akcie');
const CENA = require('../services/game/akcie-cena');
const DIVC = require('../services/game/fond-dividenda');

// Složený klíč se v Prisma klientovi NEJMENUJE podle @@unique(map: ...) —
// `map` přejmenuje jen omezení v databázi. Spoléhat se na vygenerované jméno
// je past, na které tohle jednou spadlo: celý nákup skončil na vnitřní chybě
// serveru. Hledá se proto přes findFirst, kde na jménu nezáleží.
async function akciiRadek(klient, alianceId, playerId) {
  return klient.gameAkcie.findFirst({
    where: { aliance_id: alianceId, player_id: playerId } });
}
async function akciiDrzi(alianceId, playerId) {
  const r = await akciiRadek(prisma, alianceId, playerId).catch(() => null);
  return r ? Math.max(0, r.pocet) : 0;
}
// Co o akciích fondu potřebuje vědět obchod i přehled.
function akcieStav(al, hodnota) {
  const celkem = Math.max(0, al.akcie_celkem || 0);
  const vydano = Math.max(0, al.akcie_vydano || 0);
  return { celkem, vydano, volne: Math.max(0, celkem - vydano),
    podil: Math.max(0, al.akcie_podil || 0),
    cena: Math.max(0, Math.round(al.akcie_cena || 0)),
    hodnota: Math.max(0, Math.round(hodnota || 0)),
    ucetni: AKCIE.ucetni(hodnota, al.akcie_podil || 0, vydano) };
}

// Co akcie vydělávají. Dvě různé věci, které si hráč nesmí plést:
//  • nárok — díl měsíčního výnosu fondu, který na akcii připadá,
//  • dividenda — co fond doopravdy vyhlásil a vyplatil.
// První je příslib, druhé jsou peníze, které už přišly.
async function akcieVynosy(ids) {
  const out = new Map();
  if (!ids.length) return out;
  const HIST = require('../services/game/fond-historie');
  const [drzby, dividendy] = await Promise.all([
    HIST.drzby().catch(() => []),
    prisma.gameFondNavrh.findMany({ where: { aliance_id: { in: ids },
      druh: 'akcie_dividenda', stav: 'proveden' }, orderBy: { id: 'desc' },
      select: { aliance_id: true, detail: true } }).catch(() => []),
  ]);
  ids.forEach((id) => out.set(id, { nese: 0, posledni: 0, celkem: 0 }));
  drzby.forEach((d) => {
    const r = out.get(d.aliance_id);
    if (r) r.nese += Math.max(0, Math.round(d.mesicne || 0));
  });
  dividendy.forEach((n) => {
    const r = out.get(n.aliance_id);
    if (!r) return;
    const naAkcii = Math.max(0, Math.round(((n.detail || {}).na_akcii) || 0));
    // Pořadí je od nejnovějšího, takže první nalezená je ta poslední.
    if (!r.posledni) r.posledni = naAkcii;
    r.celkem += naAkcii;
  });
  return out;
}

// Kolik obchodů se vejde do malého grafu v seznamu. Dost na to, aby byl
// vidět pohyb, a málo na to, aby seznam nenesl stovky čísel pro nic.
const AKCIE_GRAF_SEZNAM = 30;
// Kolik obchodů se kreslí do grafu. Padesát je tak akorát: hráč vidí, jak se
// s akcií obchoduje, a ne jen poslední dva pohyby.
const AKCIE_GRAF_OBCHODU = 50;
// Graf fondu: nejdřív obchody, a teprve když se ještě neobchodovalo, řada
// cen. Prázdný graf vypadá jako rozbitá hra, rovná čára je poctivá odpověď.
async function grafFondu(alianceId) {
  const obchody = await CENA.radaObchodu(alianceId, AKCIE_GRAF_OBCHODU);
  if (obchody.length >= 2) return obchody;
  return CENA.radaCen(alianceId, AKCIE_GRAF_SEZNAM);
}

// GET /trade/akcie → fondy, jejichž akcie se dají koupit
//
// Seznam nese i malý graf a cenu na jeho začátku. Šipka u ceny se měří
// proti ní, aby ukazovala právě ten pohyb, který je v grafu vidět.
router.get('/trade/akcie', hrac, api(async (req, res) => {
  // Nejdřív se doúčtuje, co akcionáři naběhlo od minulého pohledu — jinak by
  // se díval na počítadlo, které běží, ale peníze nikde.
  await DIV.dorovnej(req.player.id).catch(() => 0);
  const [fondy, moje] = await Promise.all([
    prisma.gameAliance.findMany({ select: { id: true, nazev: true, akcie_celkem: true,
      akcie_vydano: true, akcie_podil: true, akcie_cena: true,
      akcie_sazba: true, akcie_ucetni: true, pokladna: true } }),
    prisma.gameAkcie.findMany({ where: { player_id: req.player.id, pocet: { gt: 0 } },
      select: { aliance_id: true, pocet: true, dividenda_do: true, porizovaci: true } }),
  ]);
  const mam = new Map(moje.map((x) => [x.aliance_id, x.pocet]));
  const odKdy = new Map(moje.map((x) => [x.aliance_id, x.dividenda_do]));
  // Za kolik hráč své kusy pořídil. Server si to vede u držby a při prodeji
  // krátí, takže je to cena toho, co mu v ruce zbylo. BigInt do JSONu neumí.
  const porizovaci = new Map(moje.map((x) => [x.aliance_id, Number(x.porizovaci || 0)]));
  const zajimave = fondy.filter((f) => (f.akcie_celkem || 0) > 0);
  const vynosy = await akcieVynosy(zajimave.map((f) => f.id));
  const out = [];
  for (const f of zajimave) {
    // Řada cen se čte fond po fondu schválně: jeden společný dotaz s limitem
    // by u fondu, kde se děje nejvíc, sebral řádky všem ostatním.
    const [hodnota, graf] = await Promise.all([
      hodnotaFondu(f.id),
      grafFondu(f.id),
    ]);
    const s = akcieStav(f, hodnota);
    const vyn = vynosy.get(f.id) || { nese: 0, posledni: 0, celkem: 0 };
    out.push({ aliance_id: f.id, nazev: f.nazev, cena: s.cena, ucetni: s.ucetni,
      vydano: s.vydano, volne: s.volne, podil: s.podil,
      moje_kusy: mam.get(f.id) || 0,
      // Pořizovací cena balíku. Bez ní se z karty nepozná, jestli se prodej
      // vyplatí — cena akcie sama o sobě to neřekne.
      moje_porizovaci: mam.get(f.id) ? porizovaci.get(f.id) || 0 : 0,
      // Co akcie nese a co už vyplatila — jedno je nárok, druhé peníze.
      nese_mesicne: vyn.nese,
      na_akcii_mesicne: AKCIE.vynosNaAkcii(vyn.nese, s.podil, s.vydano),
      dividenda_posledni: vyn.posledni,
      dividenda_celkem: vyn.celkem,
      // Sazba, která nabíhá plynule, a co z ní padá na moje kusy za sekundu.
      // Hra si z toho kreslí počítadlo běžící před očima.
      dividenda: DIV.stav(f, mam.get(f.id) || 0, odKdy.get(f.id)),
      graf,
      // Cena na začátku grafu. Null = cena se zatím nikdy nepohnula, a to
      // není pokles: šipka se pak neukáže vůbec.
      cena_drive: graf.length ? graf[0].cena : null });
  }
  res.json({ ok: true, fondy: out });
}));

// GET /trade/akcie/:id → cena, stav a graf
router.get('/trade/akcie/:id', hrac, api(async (req, res) => {
  const alianceId = parseInt(req.params.id, 10) || 0;
  await DIV.dorovnej(req.player.id).catch(() => 0);
  const al = await prisma.gameAliance.findUnique({ where: { id: alianceId } });
  if (!al) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
  const [obchody, graf, moje, hodnota, fondVolno, mujRadek] = await Promise.all([
    // Obchody jsou na výpis posledních obchodů. Graf se kreslí zvlášť: jsou
    // v něm obchody, ne přecenění, a je jich tolik, kolik jich bylo.
    prisma.gameAkcieObchod.findMany({ where: { aliance_id: alianceId },
      orderBy: { kdy: 'desc' }, take: 200 }),
    grafFondu(alianceId),
    akciiDrzi(alianceId, req.player.id),
    hodnotaFondu(alianceId),
    fondVolne(alianceId, al),
    akciiRadek(prisma, alianceId, req.player.id).catch(() => null),
  ]);
  const s = akcieStav(al, hodnota);
  const vyn = (await akcieVynosy([alianceId])).get(alianceId)
    || { nese: 0, posledni: 0, celkem: 0 };
  res.json({ ok: true, akcie: Object.assign(s, {
    aliance_id: alianceId, nazev: al.nazev,
    moje_kusy: moje,
    // Za kolik má hráč svoje kusy pořízené — proti dnešní ceně je z toho
    // vidět zisk nebo ztráta. (Karta na burze ukazuje totéž.)
    moje_porizovaci: mujRadek ? Number(mujRadek.porizovaci || 0) : 0,
    nese_mesicne: vyn.nese,
    na_akcii_mesicne: AKCIE.vynosNaAkcii(vyn.nese, s.podil, s.vydano),
    dividenda_posledni: vyn.posledni,
    dividenda_celkem: vyn.celkem,
    dividenda: DIV.stav(al, moje, mujRadek && mujRadek.dividenda_do),
    // Má fond vůbec z čeho platit? Když ne, dividenda NENABÍHÁ a hráč to má
    // vědět dřív, než si akcii koupí kvůli ní.
    dividenda_ma_z_ceho: fondVolno.volne > 0,
    posledni_cena: obchody.length ? obchody[0].cena : null,
    graf: graf.map((c) => ({ kdy: c.kdy, cena: c.cena, duvod: c.duvod })),
    // Poslední obchody zvlášť: graf je o ceně, tohle o tom, kdo kolik koupil.
    // Ke každému se pošle i to, o kolik cenou hnul — obchody chodí od
    // nejnovějšího, takže předchozí cena je ta o řádek níž. Bez toho se ze
    // seznamu nepozná, jestli šla cena nahoru, nebo dolů.
    obchody: obchody.slice(0, 6).map((o, i) => ({ kdy: o.kdy, cena: o.cena, pocet: o.pocet,
      zmena: obchody[i + 1] ? o.cena - obchody[i + 1].cena : null })),
  }) });
}));

// GET /trade/akcie/:id/kniha → kdo drží akcie fondu a kolik
//
// Kniha akcionářů je veřejná schválně: akcie si může koupit kdokoli a kdo
// do fondu dává peníze, má vědět, s kým je v tom — a jestli už někdo nedírží
// balík, kterým se dá hnout cenou.
router.get('/trade/akcie/:id/kniha', hrac, api(async (req, res) => {
  const alianceId = parseInt(req.params.id, 10) || 0;
  const al = await prisma.gameAliance.findUnique({ where: { id: alianceId } });
  if (!al) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
  const radky = await prisma.gameAkcie.findMany({
    where: { aliance_id: alianceId, pocet: { gt: 0 } },
    orderBy: { pocet: 'desc' }, take: 200,
    select: { player_id: true, fond_id: true, pocet: true } });
  // Mezi akcionáři může sedět jiný fond. Bez tohohle filtru by se do dotazu
  // na hráče dostalo null a Prisma by na tom spadla.
  const hraciId = radky.map((r) => r.player_id).filter((x) => x != null);
  const lide = hraciId.length ? await prisma.gamePlayer.findMany({
    where: { id: { in: hraciId } },
    select: { id: true, nick: true, company: true } }) : [];
  const fondyId = radky.map((r) => r.fond_id).filter((x) => x != null);
  const fondy = fondyId.length ? await prisma.gameAliance.findMany({
    where: { id: { in: fondyId } }, select: { id: true, nazev: true } }) : [];
  const fondJmeno = new Map(fondy.map((f) => [f.id, f.nazev]));
  const jm = new Map(lide.map((h) => [h.id, h.company || h.nick]));
  const celkem = Math.max(0, al.akcie_celkem || 0);
  const vydano = Math.max(0, al.akcie_vydano || 0);
  const cena = Math.max(0, Math.round(al.akcie_cena || 0));
  const podil = Math.max(0, al.akcie_podil || 0);
  res.json({ ok: true, kniha: {
    aliance_id: alianceId, nazev: al.nazev, celkem, vydano, cena,
    // Co fond nevydal, drží dál sám — patří to do knihy, jinak procínta
    // neseděla na sto.
    nevydano: Math.max(0, celkem - vydano),
    // Pročentu počítá services/game/akcie — dvě různá procenta, která se
    // snadno pletou, patří k ostatnímu počítání akcií, ne do routy.
    akcionari: AKCIE.kniha(radky, vydano, podil, cena).map((x) => Object.assign(x, {
      kdo: x.fond_id != null
        ? (fondJmeno.get(x.fond_id) || ('#' + x.fond_id))
        : (jm.get(x.player_id) || ('#' + x.player_id)),
      // Že je akcionářem fond, musí být v knize vidět: je to jiný druh
      // majitele než hráč a hlasuje o něm někdo jiný.
      fond: x.fond_id != null,
      ja: x.player_id != null && x.player_id === req.player.id })),
  } });
}));

// POST /trade/akcie/:id/obchod { pocet } → úpis: koupit od fondu
//
// Jediné, co fond s akciemi dělá: rozprodá, co odhlasoval, za cenu, kterou
// odhlasoval. Cena se úpisem nehýbe a zpátky fond nevykupuje — kdo chce
// prodat, položí příkaz do knihy a najde si kupce. Smer se posílá kvůli
// starším verzím hry; jiný než „koupit" se odmítne.
router.post('/trade/akcie/:id/obchod', hrac, api(async (req, res) => {
  const alianceId = parseInt(req.params.id, 10) || 0;
  const b = req.body || {};
  const smer = String(b.smer || 'koupit');
  const pocet = Math.max(0, Math.floor(Number(b.pocet) || 0));
  if (smer === 'prodat') {
    return res.status(409).json({ error: stx(req)('server.fond_akcie_nevykupuje') });
  }
  if (smer !== 'koupit') {
    return res.status(400).json({ error: akcieChyba(req, 'smer') });
  }
  const al = await prisma.gameAliance.findUnique({ where: { id: alianceId } });
  if (!al) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
  if (!(al.akcie_celkem > 0)) {
    return res.status(409).json({ error: stx(req)('server.fond_akcie_nevydal') });
  }
  // Hodnota fondu se počítá PŘED transakcí: uvnitř by to byl dotaz na stavy
  // všech hráčů s otevřenou transakcí, tedy na její časový strop.
  // Doúčtovat naběhlou dividendu MUSÍ PŘED úpisem: po něm má hráč jiný počet
  // kusů a dividenda by se počítala z něj.
  await DIV.dorovnej(req.player.id).catch(() => 0);
  const hodPred = await hodnotaFondu(alianceId);
  const REZ = require('../services/game/rezervace');
  const v = await REZ.volne(req.player, stavu(req.player));
  const s = akcieStav(al, hodPred);

  const r = AKCIE.koupit(Object.assign({}, s, { hotovost: v.volne }), pocet);
  if (!r.ok) return res.status(409).json({ error: akcieChyba(req, r.duvod) });

  try {
  await prisma.$transaction(async (tx) => {
    // Stav fondu čteme znovu uvnitř: mezi kontrolou a zápisem mohl koupit
    // někdo další a posunout cenu i počty. Podmínkou zápisu je přesně to,
    // s čím jsme počítali — netrefí-li se, padá celá transakce.
    // Účetní hodnota PO úpisu. Upsané peníze přitekly do fondu, takže na
    // akcii stojí víc než před chvílí — a proti tomuhle číslu se měří další
    // přecenění. Cena sama se nehýbe.
    const hodnotaPo = Math.max(0, hodPred + r.castka);
    const ucetniPo = AKCIE.ucetniPresna(hodnotaPo, r.podil_po, r.vydano_po);
    SOUBEH.zamkni(await tx.gameAliance.updateMany({
      where: { id: alianceId, akcie_cena: al.akcie_cena, akcie_vydano: al.akcie_vydano },
      data: { akcie_vydano: r.vydano_po, akcie_podil: r.podil_po,
        akcie_ucetni: ucetniPo,
        pokladna: { increment: r.castka } } }),
      'server.cena_akcie_se_zmenila');

    const radek = await akciiRadek(tx, alianceId, req.player.id);
    if (radek) {
      await tx.gameAkcie.update({ where: { id: radek.id },
        data: { pocet: { increment: r.pocet },
          porizovaci: { increment: BigInt(r.castka) } } });
    } else {
      await tx.gameAkcie.create({ data: { aliance_id: alianceId,
        player_id: req.player.id, pocet: r.pocet, porizovaci: BigInt(r.castka) } });
    }
    await tx.gameAkcieObchod.create({ data: { aliance_id: alianceId,
      kupujici_id: req.player.id,
      // Úpis nemá prodávajícího: akcie tehdy vznikly.
      prodavajici_id: null, pocet: r.pocet, cena: r.cena } });
    // Hotovost hráče hýbe doručenkou — drží ji jeho prohlížeč.
    await tx.gameDelivery.create({ data: { player_id: req.player.id, kind: 'cash',
      amount: -r.castka,
      popis: 'Koupil jsi akcie fondu ' + al.nazev,
      text_kod: 'dor.akcie_koupil',
      text_data: { p1: al.nazev, p2: r.pocet, p3: r.cena } } });
  });
  } catch (e) { if (SOUBEH.odpoved(e, res, stx(req))) return; throw e; }
  console.log('[game] akcie #' + alianceId + ': ' + req.player.nick + ' upsal '
    + r.pocet + ' po ' + r.cena);
  vzorekFondu(alianceId);
  res.json({ ok: true, pocet: r.pocet, cena: r.cena, castka: r.castka, cena_po: r.cena_po });
}));

// Je operátorská role zapnutá? Zatím ne: nabízet na Market place smí jen
// master území. Pravidla operátora zůstala za vypínačem v nastavení Unie.
async function unieOperatorZapnut() {
  const UNIE = require('../services/game/unie');
  return !!Number((await UNIE.nastaveni()).operator_zapnut);
}

// ─── Burza: kniha příkazů mezi hráči ─────────────────────────────────────────
// Fond akcie jednou upíše a tím pro něj obchod končí. Dál si je hráči
// předávají mezi sebou: kdo chce prodat, položí nabídku, kdo chce koupit,
// položí poptávku, a když se potkají, obchod se uzavře za cenu toho, kdo byl
// v knize dřív. Cena akcie je poslední uzavřený obchod.
const KNIHA = require('../services/game/akcie-kniha');

// Běžící příkazy jednoho fondu. Čte se i uvnitř transakce, proto klient.
async function prikazyFondu(klient, alianceId, smer) {
  const kde = { aliance_id: alianceId, stav: 'bezi' };
  if (smer) kde.smer = smer;
  return (klient || prisma).gameAkciePrikaz.findMany({ where: kde,
    orderBy: [{ cena: 'asc' }, { created_at: 'asc' }] }).catch(() => []);
}
// Moje příkazy v jednom fondu. Podle nich se počítá, co mám volné: akcie pod
// nabídkou se nedají nabídnout podruhé a peníze pod poptávkou se nedají
// slíbit podruhé.
async function mojePrikazy(klient, alianceId, playerId) {
  return (klient || prisma).gameAkciePrikaz.findMany({
    where: { aliance_id: alianceId, player_id: playerId, stav: 'bezi' },
    orderBy: { created_at: 'desc' } }).catch(() => []);
}

// GET /trade/akcie/:id/trh → stav knihy, moje příkazy a meze pásma
router.get('/trade/akcie/:id/trh', hrac, api(async (req, res) => {
  const alianceId = parseInt(req.params.id, 10) || 0;
  const al = await prisma.gameAliance.findUnique({ where: { id: alianceId },
    select: { id: true, nazev: true, akcie_cena: true, akcie_celkem: true, akcie_vydano: true } });
  if (!al) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
  const REZ = require('../services/game/rezervace');
  const [vse, moje, drzi, v] = await Promise.all([
    prikazyFondu(prisma, alianceId, null),
    mojePrikazy(prisma, alianceId, req.player.id),
    akciiDrzi(alianceId, req.player.id),
    REZ.volne(req.player, stavu(req.player)),
  ]);
  const zamcene = KNIHA.zamceneAkcie(moje);
  res.json({ ok: true, trh: Object.assign(KNIHA.hloubka(vse, 8, req.player.id), {
    aliance_id: alianceId, nazev: al.nazev,
    cena: Math.max(0, Math.round(al.akcie_cena || 0)),
    // Meze pásma. Hra je ukazuje u políčka s cenou, ať hráč nezadává příkaz,
    // který se stejně odmítne.
    mez: KNIHA.mez(al.akcie_cena) || { min: 0, max: 0 },
    pasmo_pct: Math.round(KNIHA.PASMO * 100),
    // Fond ještě doprodává z úpisu? Dokud ano, dá se koupit i bez protistrany.
    upis_zbyva: Math.max(0, (al.akcie_celkem || 0) - (al.akcie_vydano || 0)),
    moje_kusy: drzi,
    // Kolik kusů můžu ještě nabídnout a kolik mám volných peněz. Bez tohohle
    // by hráč zadal příkaz a dozvěděl se to až z chybové hlášky.
    volne_kusy: Math.max(0, drzi - zamcene),
    zamcene_kusy: zamcene,
    volna_hotovost: v.volne,
    prikazu_max: KNIHA.PRIKAZU_MAX,
    prikazy: moje.map((p) => ({ id: p.id, smer: p.smer, pocet: p.pocet,
      pocet_pvodni: p.pocet_pvodni, cena: p.cena, castka: KNIHA.castka(p.cena, p.pocet),
      kdy: p.created_at })),
  }) });
}));

// POST /trade/akcie/:id/prikaz { smer, pocet, cena } → do knihy, co se dá hned
// spárovat, se zobchoduje
router.post('/trade/akcie/:id/prikaz', hrac, api(async (req, res) => {
  const alianceId = parseInt(req.params.id, 10) || 0;
  const b = req.body || {};
  const al = await prisma.gameAliance.findUnique({ where: { id: alianceId } });
  if (!al) return res.status(404).json({ error: stx(req)('server.takovy_fond_tu_neni') });
  if (!(al.akcie_vydano > 0)) {
    return res.status(409).json({ error: stx(req)('server.fond_akcie_nevydal') });
  }
  // Naběhlá dividenda se doúčtuje dřív, než se s kusy hne: po prodeji už je
  // hráč nedrží a to, co na nich naběhlo, by propadlo.
  await DIV.dorovnej(req.player.id).catch(() => 0);
  const REZ = require('../services/game/rezervace');
  const [v, drzi, moje] = await Promise.all([
    REZ.volne(req.player, stavu(req.player)),
    akciiDrzi(alianceId, req.player.id),
    mojePrikazy(prisma, alianceId, req.player.id),
  ]);
  const zadani = { smer: String(b.smer || ''), pocet: b.pocet, cena: b.cena,
    player_id: req.player.id };
  const k = KNIHA.zkontroluj(zadani, {
    cenaTed: al.akcie_cena,
    volna_hotovost: v.volne,
    volne_akcie: Math.max(0, drzi - KNIHA.zamceneAkcie(moje)),
    mych_prikazu: moje.length,
  });
  if (!k.ok) return res.status(409).json({ error: knihaChyba(req, k) });

  // Protistranám se taky doúčtuje dividenda — a musí to být PŘED transakcí,
  // protože dorovnej() si otevírá vlastní a podmiňuje zápis počtem kusů.
  // Kdo se do knihy přidá až mezitím, má ji doúčtovanou z vlastního zadání.
  const protiPred = await prikazyFondu(prisma, alianceId,
    k.smer === 'koupit' ? 'prodat' : 'koupit');
  for (const p of protiPred.slice(0, 20)) {
    if (p.player_id !== req.player.id) await DIV.dorovnej(p.player_id).catch(() => 0);
  }

  let vysledek = null;
  try {
  await prisma.$transaction(async (tx) => {
    // Kniha se čte znovu uvnitř: mezi kontrolou a zápisem se mohla změnit.
    const kniha = (await prikazyFondu(tx, alianceId,
      k.smer === 'koupit' ? 'prodat' : 'koupit'));
    const r = KNIHA.sparuj({ smer: k.smer, pocet: k.pocet, cena: k.cena,
      player_id: req.player.id }, kniha);

    for (const o of r.obchody) {
      const puvodni = kniha.find((x) => x.id === o.prikaz_id);
      const zbytek = Math.max(0, puvodni.pocet - o.pocet);
      // Podmínkou zápisu je přesně ten počet, se kterým jsme počítali.
      SOUBEH.zamkni(await tx.gameAkciePrikaz.updateMany({
        where: { id: o.prikaz_id, stav: 'bezi', pocet: puvodni.pocet },
        data: { pocet: zbytek, stav: zbytek > 0 ? 'bezi' : 'splneno' } }),
        'server.kniha_se_zmenila');
      const prodavajici = k.smer === 'koupit' ? o.player_id : req.player.id;
      const kupujici = k.smer === 'koupit' ? req.player.id : o.player_id;
      const castka = KNIHA.castka(o.cena, o.pocet);
      await prevedAkcie(tx, alianceId, prodavajici, kupujici, o.pocet, castka);
      await tx.gameAkcieObchod.create({ data: { aliance_id: alianceId,
        kupujici_id: kupujici, prodavajici_id: prodavajici,
        pocet: o.pocet, cena: o.cena } });
      // Peníze mezi hráči. Fondu se obchod netýká: pokladna ani podíl
      // akcionářů se nemění, mění se jen to, kdo akcie drží.
      await tx.gameDelivery.create({ data: { player_id: kupujici, kind: 'cash',
        amount: -castka, popis: 'Koupil jsi akcie fondu ' + al.nazev,
        text_kod: 'dor.akcie_koupil', text_data: { p1: al.nazev, p2: o.pocet, p3: o.cena } } });
      await tx.gameDelivery.create({ data: { player_id: prodavajici, kind: 'cash',
        amount: castka, popis: 'Prodal jsi akcie fondu ' + al.nazev,
        text_kod: 'dor.akcie_prodal', text_data: { p1: al.nazev, p2: o.pocet, p3: o.cena } } });
    }

    if (r.cena_po > 0) {
      // Cena akcie je poslední uzavřený obchod. Účetní hodnota se nemění:
      // mezi hráči se jen přesouvají kusy, do fondu ani z fondu nic neteče.
      await tx.gameAliance.update({ where: { id: alianceId },
        data: { akcie_cena: r.cena_po } });
      await CENA.zapisCenu(tx, alianceId, r.cena_po, 'obchod', al.akcie_ucetni);
    }
    // Co se nespárovalo, zůstane v knize ležet. Nic nezbylo → nic se nezakládá.
    let prikaz = null;
    if (r.zbyva > 0) {
      prikaz = await tx.gameAkciePrikaz.create({ data: { aliance_id: alianceId,
        player_id: req.player.id, smer: k.smer, pocet: r.zbyva,
        pocet_pvodni: k.pocet, cena: k.cena } });
    }
    vysledek = { zobchodovano: r.zobchodovano, castka: r.castka, cena_po: r.cena_po,
      zbyva: r.zbyva, prikaz_id: prikaz ? prikaz.id : null };
  });
  } catch (e) { if (SOUBEH.odpoved(e, res, stx(req))) return; throw e; }
  console.log('[game] burza #' + alianceId + ': ' + req.player.nick + ' ' + k.smer
    + ' ' + k.pocet + ' za ' + k.cena + ' → zobchodováno ' + vysledek.zobchodovano
    + ', v knize ' + vysledek.zbyva);
  res.json(Object.assign({ ok: true, smer: k.smer, cena: k.cena }, vysledek));
}));

// POST /trade/akcie/:id/prikaz/:pid/zrusit → příkaz z knihy pryč
router.post('/trade/akcie/:id/prikaz/:pid/zrusit', hrac, api(async (req, res) => {
  const alianceId = parseInt(req.params.id, 10) || 0;
  const prikazId = parseInt(req.params.pid, 10) || 0;
  // Podmínkou je hráč i stav: cizí příkaz zrušit nejde a už vyřízený taky ne.
  const r = await prisma.gameAkciePrikaz.updateMany({
    where: { id: prikazId, aliance_id: alianceId, player_id: req.player.id, stav: 'bezi' },
    data: { stav: 'zruseno' } });
  if (!r.count) return res.status(409).json({ error: stx(req)('server.prikaz_uz_neni') });
  res.json({ ok: true });
}));

// Převod akcií mezi dvěma hráči. Pořizovací cena jde s nimi: prodávajícímu se
// krátí poměrně, kupujícímu přičítá, co zaplatil — jinak by si oba v kartě
// četli zisk, který nemají.
async function prevedAkcie(tx, alianceId, prodavajiciId, kupujiciId, pocet, castka) {
  const prodal = await akciiRadek(tx, alianceId, prodavajiciId);
  if (!prodal || prodal.pocet < pocet) throw new SOUBEH.Soubeh('server.tolik_akcii_nedrzis');
  const zbytek = prodal.pocet - pocet;
  if (zbytek > 0) {
    await tx.gameAkcie.update({ where: { id: prodal.id }, data: { pocet: zbytek,
      porizovaci: BigInt(Math.round(Number(prodal.porizovaci) * (zbytek / prodal.pocet))) } });
  } else {
    await tx.gameAkcie.delete({ where: { id: prodal.id } });
  }
  const koupil = await akciiRadek(tx, alianceId, kupujiciId);
  if (koupil) {
    await tx.gameAkcie.update({ where: { id: koupil.id },
      data: { pocet: { increment: pocet }, porizovaci: { increment: BigInt(castka) } } });
  } else {
    await tx.gameAkcie.create({ data: { aliance_id: alianceId, player_id: kupujiciId,
      pocet, porizovaci: BigInt(castka) } });
  }
}

// Proč příkaz neprošel. Hlášky jsou konkrétní schválně: „nepovedlo se" je
// u peněz k ničemu.
function knihaChyba(req, k) {
  const t = stx(req);
  const d = (k && k.duvod) || '';
  if (d === 'pocet_maly' || d === 'pocet_velky') {
    return t('server.akcie_pocet_mimo', { p1: KNIHA.POCET_MAX });
  }
  if (d === 'cena_mala' || d === 'cena_velka') {
    return t('server.akcie_cena_mimo', { p1: KNIHA.CENA_MIN });
  }
  if (d === 'mimo_pasmo') {
    return t('server.akcie_mimo_pasmo', { p1: k.mez.min, p2: k.mez.max,
      p3: Math.round(KNIHA.PASMO * 100) });
  }
  if (d === 'bez_ceny') return t('server.fond_akcie_nevydal');
  if (d === 'prikazu_moc') return t('server.akcie_prikazu_moc', { p1: KNIHA.PRIKAZU_MAX });
  if (d === 'nemas_hotovost') return t('server.na_akcie_nemas');
  if (d === 'tolik_nedrzis') return t('server.tolik_akcii_nedrzis');
  return t('server.nabidka_nejde');
}

// GET /trade/krize → kdo nemá na splátku.
// Nikdo se o nic nehlásí a o nic nežádá: kdo nemá na splátku, ten je vidět.
// Tak to chodí i doopravdy a je to lepší hra než tlačítko „požádat o pomoc",
// které nikdo nestiskne. Vlastní stav posíláme zvlášť — varování vidí jen
// dlužník sám, na nástěnce je až krize.
router.get('/trade/krize', hrac, api(async (req, res) => {
  const KRIZE = require('../services/game/krize');
  const moje = await prisma.gameLoan.findMany({
    where: { borrower_id: req.player.id, stav: 'bezi' },
  });
  const [seznam, ja] = await Promise.all([
    KRIZE.seznam(),
    Promise.resolve(KRIZE.stav(moje, stavu(req.player))),
  ]);
  res.json({ ok: true, ja, firmy: seznam.filter((f) => f.id !== req.player.id) });
}));

router.get('/trade/finance', hrac, api(async (req, res) => {
  const ja = req.player.id;
  const [pujcky, podily] = await Promise.all([
    // Hotové půjčky a odkoupené podíly jdou ven taky — u uzavřené nabídky
    // na burze pak jde napsat, jak to dopadlo. Přehled nahoře si běžící
    // vyfiltruje sám.
    prisma.gameLoan.findMany({
      where: { OR: [{ borrower_id: ja }, { lender_id: ja }] },
      orderBy: { dalsi_at: 'asc' }, take: 100,
    }),
    prisma.gameEquity.findMany({
      where: { OR: [{ investor_id: ja }, { firma_id: ja }] },
      orderBy: { created_at: 'asc' }, take: 100,
    }),
  ]);
  // Kolik z podílu teče teď: procento z toho, co dané firmě měsíčně zbyde.
  // Čteme to z posledního uloženého stavu té firmy — stejné číslo, podle
  // kterého se podíl o půlnoci herního měsíce doopravdy vyplácí.
  const firmy = new Map();
  const politiky = new Map();
  for (const e of podily) {
    const kdo = e.firma_id;
    if (firmy.has(kdo)) continue;
    const f = await prisma.gamePlayer.findUnique({ where: { id: kdo },
      select: { state: true, state_at: true, dividenda_pct: true, dividenda_kdo: true, dividenda_at: true } });
    firmy.set(kdo, Math.round(acct._zbydeMesicne(stavu(f), ulozeno(f)) || 0));
    politiky.set(kdo, f || {});
  }
  // Práva podílníků ve firmě: kdo určuje výplatu zisku a kdo blokuje
  // zastavení majetku. Musí to vidět majitel i podílníci — jsou to jediná
  // dvě nastavení, do kterých může mluvit někdo jiný než majitel.
  const DIVIDENDA = require('../services/game/dividenda');
  async function jmeno(id) {
    if (!id) return null;
    const h = await prisma.gamePlayer.findUnique({ where: { id },
      select: { nick: true, company: true } });
    return h ? (h.company || h.nick) : null;
  }
  async function politika(firmaId) {
    const f = politiky.get(firmaId) || {};
    const seznam = await pravaFirmy(firmaId);
    const pr = PRAVA.proHrace(seznam, ja);
    // Výstupní nabídka: kdo firmu ovládá, může nechat viset trvalý odkup
    // zbytku. Dno ceny se počítá z ocenění firmy, a jen jemu — ostatním
    // by to byl dotaz navíc pro číslo, které stejně neuvidí.
    const smimVystupni = PREVZETI.smiVystupni(seznam, ja);
    let minCena = null;
    if (smimVystupni) {
      const JMENI = require('../services/game/jmeni');
      minCena = PREVZETI.minCenaZaPct(await JMENI.proHrace(firmaId, stavu(f)));
    }
    // Bloky, které v téhle firmě drží podíl. Majitel je musí vidět i se
    // jménem — skrytý kartel by byl past: nechápal by, proč mu najednou
    // někdo mluví do firmy, a neměl by se jak zařídit.
    const bloky = await alianceBloky(firmaId);
    return Object.assign({}, pr, {
      pct: DIVIDENDA.platna(f.dividenda_pct),
      bloky,
      smim_vystupni: smimVystupni, min_cena: minCena,
      urcuje_nick: await jmeno(pr.urcuje),
      blokuje_nick: await jmeno(pr.blokuje),
      // Jméno z dřívějška: klient ho zná jako „smím měnit dividendu".
      smim: pr.smim_urcovat,
      kdy: f.dividenda_at || null,
    });
  }
  // U podílu je srozumitelnější název firmy než přezdívka hráče — kupuje se
  // kus firmy, ne kus člověka. Bereme aktuální název, ne ten z chvíle prodeje.
  const nazvy = new Map();
  // Podíl ve firmě může držet FOND. Ten nemá investor_id — má fond_id — takže
  // u řádku, kde je protistranou fond, vyšlo z téhle mapy null, spadlo to do
  // dotazu na hráče a Prisma na tom shodila CELOU cestu. Hra si z neúspěchu
  // udělala prázdné finance a hráči zmizely i PŮJČKY: žádná karta, žádné
  // tlačítko na splacení, a to bez jediné hlášky. Odtud „pořád to nevidím".
  const protistrany = podily
    .map((e) => (e.investor_id === ja ? e.firma_id : e.investor_id))
    .filter((x) => x != null);
  if (protistrany.length) {
    const lide = await prisma.gamePlayer.findMany({
      where: { id: { in: Array.from(new Set(protistrany)) } },
      select: { id: true, nick: true, company: true },
    });
    lide.forEach((h) => { nazvy.set(h.id, h.company || (h.nick + ' s.r.o.')); });
  }
  // Jména fondů, které drží podíl v mé firmě. Bez nich by u řádku svítilo
  // prázdno a majitel by nevěděl, kdo v jeho firmě vlastně sedí.
  const fondyId = podily.map((e) => e.fond_id).filter((x) => x != null);
  const fondNazvy = new Map();
  if (fondyId.length) {
    (await prisma.gameAliance.findMany({
      where: { id: { in: Array.from(new Set(fondyId)) } },
      select: { id: true, nazev: true } })).forEach((f) => fondNazvy.set(f.id, f.nazev));
  }
  res.json({ ok: true,
    pujcky: pujcky.map((p) => ({ id: p.id, trade_id: p.trade_id,
      moje: p.borrower_id === ja ? 'dluzim' : 'pujcil',
      kdo: p.borrower_id === ja ? p.lender_nick : p.borrower_nick,
      // Komu psát, když si chce dlužník říct o odklad.
      kdo_id: p.borrower_id === ja ? p.lender_id : p.borrower_id,
      castka: p.castka, urok: p.urok, mesicu: p.mesicu, splatka: p.splatka,
      splaceno: p.splaceno, zmeskano: p.zmeskano, stav: p.stav, doplatek: doplatek(p),
      // Kolik už přes splátky proteklo a kolik má ještě přijít, v penězích.
      zaplaceno: p.splaceno * p.splatka, celkem: p.mesicu * p.splatka,
      zastava: p.zastava_nazev || null, zastava_podil: p.zastava_podil || null,
      konverze_podil: p.konverze_podil || null, dalsi: p.dalsi_at })),
    podily: podily.map((e) => ({ id: e.id, trade_id: e.trade_id,
      moje: e.investor_id === ja ? 'mam' : 'prodal',
      kdo: e.investor_id === ja ? e.firma_nick
        : (e.fond_id != null ? (fondNazvy.get(e.fond_id) || ('#' + e.fond_id))
          : e.investor_nick),
      kdo_id: e.investor_id === ja ? e.firma_id : e.investor_id,
      // Že v mé firmě sedí fond, a ne hráč: s fondem se nevyjednává napřímo,
      // rozhodují jeho členové hlasováním.
      fond_id: e.fond_id == null ? null : e.fond_id,
      kdo_firma: nazvy.get(e.investor_id === ja ? e.firma_id : e.investor_id) || null,
      podil: e.podil, cena: e.cena, vyplaceno: e.vyplaceno, stav: e.stav,
      // Co by z podílu přišlo při dnešním výdělku firmy. Záporné = firma
      // prodělává a podílník se na ztrátě podílí stejným dílem.
      mesicne: DIVIDENDA.castka(firmy.get(e.firma_id) || 0, e.podil,
        (politiky.get(e.firma_id) || {}).dividenda_pct),
      odkup: Math.round(e.cena * ODKUP_NASOBEK), dalsi: e.dalsi_at })),
    dividendy: Object.fromEntries(await Promise.all(
      Array.from(politiky.keys()).map(async (id) => [id, await politika(id)]))),
    odkup_nasobek: ODKUP_NASOBEK });
}));

// POST /trade/pujcka/:id/splatit → dlužník doplatí zbytek a je hotovo
// POST /trade/pujcka/:id/splatit { castka } → mimořádná splátka
//
// Bez částky (nebo s částkou na celý doplatek) se půjčka doplatí a končí.
// S menší částkou je to mimořádná splátka: o co se zmenší dluh, o to klesne
// splátka za herní měsíc — doba splácení zůstává. Dlužník se stovkami
// milionů měsíčně jinak nemá jak dluh umazat, protože hotovost mu leží jen
// chvíli, než ji zase utratí za stroje.
const SPLATKA_MIN = 1000;
router.post('/trade/pujcka/:id/splatit', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = await prisma.gameLoan.findUnique({ where: { id } });
  if (!p || p.stav !== 'bezi') return res.status(404).json({ error: stx(req)('server.takova_pujcka_tu_nebezi') });
  if (p.borrower_id !== req.player.id) return res.status(403).json({ error: stx(req)('server.splatit_ji_muze_jen_dluznik') });
  const dluh = doplatek(p);
  if (dluh <= 0) {
    await prisma.gameLoan.update({ where: { id }, data: { stav: 'splaceno' } });
    return res.json({ ok: true, castka: 0, doplaceno: true });
  }
  // Nic neposlal = chce doplatit celé, jako dřív.
  const chce = (req.body || {}).castka == null
    ? dluh : Math.round(Number((req.body || {}).castka) || 0);
  const castka = Math.max(0, Math.min(dluh, chce));
  if (castka < Math.min(SPLATKA_MIN, dluh)) {
    return res.status(400).json({ error: stx(req)('server.splatka_je_mala', { p1: SPLATKA_MIN }) });
  }
  const hotovost = Math.round(stavu(req.player).cash || 0);
  if (castka > hotovost) {
    return res.status(409).json({ error: stx(req)('server.na_doplaceni_potrebujes') + castka.toLocaleString('cs-CZ')
      + ' L$, máš ' + hotovost.toLocaleString('cs-CZ') + ' L$.' });
  }
  const cele = castka >= dluh;
  // Zbytek dluhu rozpočítaný na tytéž měsíce, co zbývaly. Kratší dobu
  // schválně nenabízíme: dlužník, který platí mimořádně, si chce ulevit
  // od splátky, ne si ji nechat stejnou a jen dřív skončit.
  const zbyvaMesicu = Math.max(1, (p.mesicu || 0) - (p.splaceno || 0));
  const novaSplatka = cele ? p.splatka
    : Math.max(1, anuita(dluh - castka, p.urok, zbyvaMesicu));
  await prisma.$transaction(async (tx) => {
    await tx.gameDelivery.createMany({ data: [
      { player_id: p.borrower_id, kind: 'cash', amount: -castka,
        popis: cele ? 'Doplatil jsi půjčku — ' + p.lender_nick
          : 'Mimořádná splátka půjčky — ' + p.lender_nick,
        text_kod: cele ? 'dor.doplatil_jsi_pujcku' : 'dor.mimoradna_splatka_jsi',
        text_data: { p1: p.lender_nick }},
      { player_id: p.lender_id, kind: 'cash', amount: castka,
        popis: cele ? p.borrower_nick + ' doplatil půjčku předčasně'
          : p.borrower_nick + ' poslal mimořádnou splátku',
        text_kod: cele ? 'dor.doplatil_pujcku_predcasne' : 'dor.mimoradna_splatka_prisla',
        text_data: { p1: p.borrower_nick }},
    ] });
    await tx.gameLoan.update({ where: { id },
      data: cele
        ? { stav: 'splaceno', splaceno: p.mesicu, zmeskano: 0 }
        : { splatka: novaSplatka } });
  });
  console.log('[game] půjčka #' + id + (cele ? ' doplacena předčasně: ' : ' mimořádná splátka: ')
    + castka + ' L$' + (cele ? '' : ', splátka ' + p.splatka + ' → ' + novaSplatka));
  res.json({ ok: true, castka, doplaceno: cele, splatka: novaSplatka,
    zbyva: Math.max(0, dluh - castka) });
}));

// ─── Vlastnická struktura ────────────────────────────────────────────────────
// GET /trade/struktura/:id → kdo vlastní kus téhle firmy a kde má její majitel
// podíl jinde. Je to veřejné schválně: kdo do koho investoval, patří k obrazu
// trhu stejně jako to, kde komu stojí prádlomat. Ceny a výplaty ven nejdou —
// ty jsou věc těch dvou, co se domluvili.
router.get('/trade/struktura/:id', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni_3') });
  const p = await prisma.gamePlayer.findUnique({ where: { id },
    select: { id: true, nick: true, company: true, disabled: true, hodnost: true } });
  if (!p || p.disabled) return res.status(404).json({ error: stx(req)('server.takovy_hrac_tu_neni_3') });
  const jazyk = TEXTY.jazykHrace(req.player);
  const [vMe, jinde, mista] = await Promise.all([
    prisma.gameEquity.findMany({ where: { firma_id: id, stav: 'bezi' },
      orderBy: { podil: 'desc' }, take: 50 }),
    prisma.gameEquity.findMany({ where: { investor_id: id, stav: 'bezi' },
      orderBy: { podil: 'desc' }, take: 50 }),
    // Kde komu stojí prádlomat, je vidět na mapě — v rejstříku to tedy patří
    // taky. Holé pozemky (model je prázdný) do seznamu provozoven nejdou.
    prisma.gameSpotClaim.findMany({ where: { player_id: id, NOT: { model: '' } },
      select: { spot_id: true, name: true, model: true, area_key: true, lat: true, lon: true },
      orderBy: [{ area_key: 'asc' }, { spot_id: 'asc' }], take: 60 }),
  ]);
  // Podíl může držet i fond (investor_id je prázdné, vyplněné fond_id) — null do dotazu nesmí, shodil by ho.
  const ids = Array.from(new Set(vMe.map((e) => e.investor_id).concat(jinde.map((e) => e.firma_id)))).filter((i) => Number.isInteger(i));
  const fondIds = Array.from(new Set(vMe.filter((e) => !e.investor_id && e.fond_id).map((e) => e.fond_id)));
  const fondy = new Map();
  if (fondIds.length) {
    (await prisma.gameAliance.findMany({ where: { id: { in: fondIds } }, select: { id: true, nazev: true } }).catch(() => []))
      .forEach((a) => fondy.set(a.id, a.nazev));
  }
  const nazvy = new Map();
  if (ids.length) {
    const lide = await prisma.gamePlayer.findMany({ where: { id: { in: ids } },
      select: { id: true, nick: true, company: true, emblem: true } });
    lide.forEach((h) => nazvy.set(h.id, { nick: h.nick, firma: h.company || (h.nick + ' s.r.o.'),
      znak: h.emblem || null }));
  }
  const kdo = (i) => nazvy.get(i) || { nick: '?', firma: stx(req)('server.neznama_firma'), znak: null };
  const prodano = vMe.reduce((a, e) => a + e.podil, 0);
  // Jedna firma může podíl kupovat na víckrát. V rejstříku patří dohromady —
  // dvakrát jedno procento je prostě dvě procenta, ne dva řádky.
  const sect = (rows, klic) => {
    const m = new Map();
    rows.forEach((e) => {
      const i = e[klic];
      // Držitelem je fond: vlastní řádek, bez odkazu na hráče
      if (i == null && klic === 'investor_id' && e.fond_id) {
        const k = 'fond:' + e.fond_id, nazev = fondy.get(e.fond_id) || e.investor_nick || '?';
        const f = m.get(k) || { id: null, fond: true, podil: 0, smluv: 0, nick: nazev, firma: nazev, znak: null };
        f.podil += e.podil; f.smluv++; m.set(k, f); return;
      }
      const x = m.get(i) || { id: i, podil: 0, smluv: 0,
        nick: kdo(i).nick, firma: kdo(i).firma, znak: kdo(i).znak };
      x.podil += e.podil; x.smluv++;
      m.set(i, x);
    });
    return Array.from(m.values()).sort((a, b) => b.podil - a.podil);
  };
  const odz = await prisma.gameOdmena.findMany({
    where: { player_id: id, druh: 'odznak' }, select: { kod: true } }).catch(() => []);
  res.json({ ok: true,
    hrac: { id: p.id, nick: p.nick, firma: p.company || (p.nick + ' s.r.o.'),
      hodnost: p.hodnost || null, hodnost_nazev: hodnostNazev(p.hodnost, jazyk),
      odznaky: odz.map((x) => odznakPro(x.kod, jazyk)).filter(Boolean)
        .map((o) => ({ kod: o.kod, nazev: o.nazev, ikona: o.ikona, popis: o.popis,
          barva: o.barva || null })) },
    prodano,
    // Kde má provozovny. Nájem, obrat ani zisk ven nejdou — to je věc majitele.
    pradlomaty: mista.map((m) => ({ spot_id: m.spot_id, name: m.name || null,
      model: m.model, area_key: m.area_key, lat: m.lat, lon: m.lon })),
    // Kdo drží kus téhle firmy.
    podilnici: sect(vMe, 'investor_id'),
    // A kde má tenhle hráč podíl on sám.
    drzi: sect(jinde, 'firma_id') });
}));

// ─── Vyzvednutí následků ─────────────────────────────────────────────────────
// GET /trade/deliveries → co si mám připsat do rozehrané hry
router.get('/trade/deliveries', hrac, api(async (req, res) => {
  const rows = await prisma.gameDelivery.findMany({
    where: { player_id: req.player.id, claimed_at: null }, orderBy: { id: 'asc' }, take: 50,
  });
  // created_at posíláme kvůli účetní knize: doručenka mohla čekat i půl dne,
  // než si ji hráč vyzvedl, a v knize má být vidět, kdy ta provize vznikla.
  const jazyk = TEXTY.jazykHrace(req.player);
  // nick → název firmy, ať hlášky ukazují firmy
  const jmena = {};
  (await prisma.gamePlayer.findMany({ select: { nick: true, company: true } }))
    .forEach((h) => { if (h.nick && h.company) jmena[h.nick.toLowerCase()] = h.company; });
  res.json({ ok: true, deliveries: rows.map((d) => ({ id: d.id, kind: d.kind, model: d.model,
    amount: d.amount, spot_id: d.spot_id, data: d.data || null,
    // Věta se skládá až tady, v jazyce toho, kdo ji čte. Starší řádky mají
    // jen hotový český popis — ty se nechávají být.
    popis: textDorucenky(d, jazyk, jmena),
    vzniklo: d.created_at })) });
}));

// POST /trade/deliveries/claim { ids: [] } — klient potvrdí, že to zapsal
router.post('/trade/deliveries/claim', hrac, api(async (req, res) => {
  const ids = Array.isArray((req.body || {}).ids)
    ? (req.body || {}).ids.map((x) => parseInt(x, 10)).filter(Number.isFinite).slice(0, 50) : [];
  if (!ids.length) return res.json({ ok: true, claimed: 0 });
  const r = await prisma.gameDelivery.updateMany({
    where: { id: { in: ids }, player_id: req.player.id, claimed_at: null },
    data: { claimed_at: new Date() },
  });
  res.json({ ok: true, claimed: r.count });
}));

// ─── Konkurzní rozprodej ────────────────────────────────────────────────────
// Majetek zkrachovalé firmy je herní měsíc na Burze. Cena začíná na 80 %
// hodnoty a lineárně klesá ke 40 % — kdo chce jistotu, kupuje dřív a dráž.
const AUKCE_OD = 0.8, AUKCE_DO = 0.4;
const AUKCE_MESIC = 43200000;      // herní měsíc = 12 skutečných hodin
function aukceCena(a, ted) {
  const cely = Math.max(1, new Date(a.do).getTime() - new Date(a.od).getTime());
  const ubehlo = Math.min(1, Math.max(0, ((ted || Date.now()) - new Date(a.od).getTime()) / cely));
  const podil = AUKCE_OD - (AUKCE_OD - AUKCE_DO) * ubehlo;
  return Math.max(1000, Math.round(a.hodnota * podil / 1000) * 1000);
}
function aukcePub(a, ted) {
  return { id: a.id, nick: a.nick, predmet: a.predmet, model: a.model, spot_id: a.spot_id,
    card_kind: a.card_kind, popis: a.popis, hodnota: a.hodnota, cena: aukceCena(a, ted),
    konci: a.do, moje: false };
}

// POST /trade/konkurz { polozky:[{predmet,model,spot_id,card_kind,popis,hodnota,data}] }
// Hlásí klient ve chvíli, kdy jeho firma padla. Server z toho udělá nabídky.
router.post('/trade/konkurz', hrac, api(async (req, res) => {
  const polozky = Array.isArray((req.body || {}).polozky) ? (req.body || {}).polozky.slice(0, 60) : [];
  if (!polozky.length) return res.json({ ok: true, zalozeno: 0 });
  const konec = new Date(Date.now() + AUKCE_MESIC);
  const data = polozky.map((x) => ({
    player_id: req.player.id, nick: req.player.nick,
    predmet: String(x.predmet || 'stroj').slice(0, 12),
    model: x.model ? String(x.model).slice(0, 10) : null,
    spot_id: x.spot_id ? String(x.spot_id).slice(0, 120) : null,
    card_kind: x.card_kind ? String(x.card_kind).slice(0, 24) : null,
    popis: String(x.popis || 'majetek').slice(0, 160),
    hodnota: Math.max(1000, Math.round(Number(x.hodnota) || 0)),
    data: x.data || null, do: konec,
  }));
  await prisma.gameAuction.createMany({ data });
  console.log('[game] konkurz ' + req.player.nick + ': ' + data.length + ' položek na burze');
  res.json({ ok: true, zalozeno: data.length });
}));

// GET /trade/aukce → co je teď v rozprodeji
router.get('/trade/aukce', hrac, api(async (req, res) => {
  const ted = Date.now();
  const rows = await prisma.gameAuction.findMany({
    where: { koupil_id: null, do: { gt: new Date(ted) } },
    orderBy: { do: 'asc' }, take: 200,
  });
  res.json({ ok: true, aukce: rows.map((a) => {
    const v = aukcePub(a, ted);
    v.moje = a.player_id === req.player.id;
    return v;
  }) });
}));

// POST /trade/aukce/:id/koupit → kupující platí, majetek jde přes doručenky
router.post('/trade/aukce/:id/koupit', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const a = await prisma.gameAuction.findUnique({ where: { id } });
  if (!a || a.koupil_id) return res.status(409).json({ error: stx(req)('server.tohle_uz_nekdo_koupil') });
  if (new Date(a.do).getTime() < Date.now()) return res.status(409).json({ error: stx(req)('server.rozprodej_uz_skoncil') });
  if (a.player_id === req.player.id) return res.status(400).json({ error: stx(req)('server.vlastni_majetek_si_zpatky_nekoupis') });
  const cena = aukceCena(a);

  try {
  await prisma.$transaction(async (tx) => {
    const zabrano = await tx.gameAuction.updateMany({
      where: { id: a.id, koupil_id: null },
      data: { koupil_id: req.player.id, koupil_za: cena, koupeno_at: new Date() },
    });
    SOUBEH.zamkni(zabrano, 'server.tohle_uz_nekdo_koupil');

    const dorucenky = [
      { player_id: req.player.id, kind: 'cash', amount: -cena, popis: 'Koupil jsi z konkurzu: ' + a.popis,
        text_kod: 'dor.koupil_z_konkurzu', text_data: { p1: a.popis } },
    ];
    // Z majetku po ukončené hře se prodávajícímu nic nevyplácí. Kdyby ano,
    // vyplatilo by se resetovat se dokola a liquidaci inkasovat.
    if (!(a.data && a.data.bez_vyplaty)) {
      dorucenky.push({ player_id: a.player_id, kind: 'cash', amount: cena,
        popis: 'Z konkurzu se prodalo: ' + a.popis,
        text_kod: 'dor.prodalo_z_konkurzu', text_data: { p1: a.popis } });
    }
    if (a.predmet === 'stroj') {
      dorucenky.push({ player_id: req.player.id, kind: 'stock', model: a.model, amount: 1, popis: 'Z konkurzu: ' + a.popis });
    } else if (a.predmet === 'pobocka') {
      dorucenky.push({ player_id: req.player.id, kind: 'pobocka_add', spot_id: a.spot_id, popis: 'Z konkurzu: ' + a.popis });
    } else if (a.predmet === 'pradlomat') {
      // Místo po zkrachovalém je volné — kupující ho musí zabrat jako každé jiné,
      // ale stroj dostane na sklad.
      dorucenky.push({ player_id: req.player.id, kind: 'stock', model: a.model || 'mini', amount: 1,
        popis: 'Z konkurzu stroj z místa ' + a.popis , text_kod: 'dor.z_konkurzu_stroj_z_mista', text_data: { p1: a.popis }});
    }
    await tx.gameDelivery.createMany({ data: dorucenky });
  });
  } catch (e) { if (SOUBEH.odpoved(e, res, stx(req))) return; throw e; }

  res.json({ ok: true, cena });
}));

// ─── Tržiště ─────────────────────────────────────────────────────────────────
// Hráč veřejně nabídne postavený prádlomat i s místem za cenu, kterou si řekne.
// Dokud se nabídka neprodá, prádlomat dál patří jemu a normálně vydělává —
// nabídka je jen inzerát. Kdo ji koupí, dostane stroj, nájemní smlouvu,
// přípojky i rozvržení plochy a vydělává hned, bez čekání na výrobu.
const TRH_MESICU = [1, 3, 6, 12];      // na jak dlouho se dá vystavit (herní měsíce)
const TRH_MESIC_MS = 43200000;         // herní měsíc = 12 skutečných hodin
const TRH_MAX_NABIDEK = 12;            // kolik nabídek může mít jeden hráč naráz

function trhPub(m, ja) {
  return {
    id: m.id, nick: m.nick, firma: m.firma || (m.nick + ' s.r.o.'),
    spot_id: m.spot_id, name: m.name, model: m.model, kind: m.kind, score: m.score,
    lat: m.lat, lon: m.lon, rent: m.rent, zisk: m.zisk, obrat: m.obrat,
    investice: m.investice, cena: m.cena, od: m.od, konci: m.do,
    moje: m.player_id === ja,
    // Market place: co se nabízí, pro jaký model je místo připravené, rozpis
    // ceny a čím se prodávající zaručuje za servis.
    druh: m.druh || 'provozovna', model_pro: m.model_pro || null,
    cena_misto: m.cena_misto, cena_pripojky: m.cena_pripojky,
    // Cena stroje se neukládá k nabídce — bere se z ceníku teď, ať nezůstane
    // viset číslo z doby, kdy stroje stály jinak. U místa bez stroje je nula.
    // Ceník, ne uložené číslo: Market place slibuje nový stroj za ceníkovou
    // cenu, ne za cenu z doby, kdy se nabídka vypsala.
    cena_stroj: (m.druh === 'se_strojem')
      ? (JMENI.CENY_STROJU[m.model_pro || m.model] || 0) : 0,
    pobocka: m.pobocka || null, area_key: m.area_key || null,
  };
}

// Má prodávající v lokalitě pobočku? Pobočky žijí ve stavu hry jako jméno
// města a souřadnice, ne jako klíč oblasti — berou se tedy obě cesty: shodné
// jméno, nebo pobočka do osmi kilometrů od místa. Stejných osm kilometrů
// používá hra, když nabízí, kde ještě pobočku zřídit.
function kmMezi(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return Infinity;
  const r = Math.PI / 180, R = 6371;
  const dx = (b.lon - a.lon) * r * Math.cos((a.lat + b.lat) / 2 * r);
  const dy = (b.lat - a.lat) * r;
  return Math.sqrt(dx * dx + dy * dy) * R;
}
function pobockaVLokalite(st, c, nazevOblasti) {
  const pob = Array.isArray(st && st.pobocky) ? st.pobocky : [];
  const jmeno = String(nazevOblasti || '').trim().toLowerCase();
  for (const b of pob) {
    if (!b) continue;
    if (jmeno && String(b.name || '').trim().toLowerCase() === jmeno) return b;
    if (kmMezi(b, c) <= 8) return b;
  }
  return null;
}

// GET /trade/trh → co je právě na tržišti
router.get('/trade/trh', hrac, api(async (req, res) => {
  const rows = await prisma.gameMarket.findMany({
    where: { koupil_id: null, zruseno_at: null, do: { gt: new Date() } },
    orderBy: { created_at: 'desc' }, take: 200,
  });
  // Jména lokalit jdou ven s nabídkami: Market place je řadí podle měst a
  // „praha-6" nad výlohou nikomu nic neřekne.
  const klice = [...new Set(rows.map((m) => m.area_key).filter(Boolean))];
  const oblasti = klice.length
    ? await prisma.gameArea.findMany({ where: { key: { in: klice } },
      select: { key: true, name: true, country: true } }).catch(() => [])
    : [];
  const nazev = new Map(oblasti.map((a) => [a.key, a]));
  res.json({ ok: true, trh: rows.map((m) => {
    const a = nazev.get(m.area_key) || null;
    return Object.assign(trhPub(m, req.player.id), {
      area_nazev: (a && a.name) || m.area_key || null,
      zeme: (a && a.country) || null,
    });
  }) });
}));

// POST /trade/trh { spot_id, cena, mesicu, zisk, obrat, investice, plan }
// Vystavení vlastního prádlomatu. Místo musí pořád patřit prodávajícímu a musí
// na něm opravdu stroj stát — holý pozemek se takhle neprodává.
router.post('/trade/trh', hrac, api(async (req, res) => {
  const b = req.body || {};
  const spot = s(b.spot_id, 120);
  const cena = Math.round(Number(b.cena) || 0);
  const mesicu = TRH_MESICU.includes(parseInt(b.mesicu, 10)) ? parseInt(b.mesicu, 10) : 3;
  if (!spot) return res.status(400).json({ error: stx(req)('server.ktere_misto') });
  if (!(cena >= 1000) || cena > MAX_CENA) return res.status(400).json({ error: stx(req)('server.cena_musi_byt_aspon_1_000') });
  const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: spot } });
  if (!c || c.player_id !== req.player.id) return res.status(409).json({ error: stx(req)('server.tohle_misto_ti_nepatri') });
  if (c.najemce_id) return res.status(409).json({ error: stx(req)('server.pozemek_mas_pronajaty_jinemu_hraci') });
  // Market place: bez stroje se smí nabídnout jen PŘIPRAVENÉ místo, a jen
  // tomu, kdo za ně v okrese ručí — masterovi území nebo jeho operátorovi.
  // Market place má být záruka, ne vývěska: kupující si kupuje i to, že se
  // o místo má kdo starat. K tomu pobočka v lokalitě, jinak servis nemá kdo
  // dojet. Prázdná parcela bez přípojek je pro kupujícího totéž co kus mapy.
  // Zápůjčka: master nabídne místo, na kterém už JEHO stroj stojí. Kupující
  // ho přebírá v chodu a vydělává od první minuty, v ceně má nový stroj za
  // ceník a ten masterovi přijde na sklad — tedy si ho odveze na další místo.
  // Pro hru je to totéž jako „až dojde nový, stroje se vymění", jen bez
  // čekání a bez evidence, která by se mohla zaseknout v půlce.
  const seStrojem = !!c.model && String(b.druh || '') === 'se_strojem';
  const jenMisto = !c.model;
  let pobocka = null, modelPro = null;
  if (seStrojem) {
    if (!(await acct._unieSmi(req.player.id))) {
      return res.status(403).json({ error: stx(req)('server.unie_zatim_nedostupna') });
    }
    const oblast = await prisma.gameArea.findUnique({ where: { key: c.area_key } }).catch(() => null);
    const okres = oblast ? await OKRESY.proOblastTed(oblast).catch(() => null) : null;
    const uzemi = okres ? await prisma.gameTerritory.findUnique({ where: { okres_key: okres.key } }).catch(() => null) : null;
    // Operátor je zatím vypnutý — nabízet smí jen master území. Až se zapne,
    // vrátí se i jeho licence jako druhá cesta.
    const licence = (okres && await unieOperatorZapnut()) ? await prisma.gameOperatorLicence.findFirst({
      where: { okres_key: okres.key, player_id: req.player.id, zrusena: false } }).catch(() => null) : null;
    if (!(uzemi && uzemi.master_id === req.player.id) && !licence) {
      return res.status(409).json({ error: stx(req)('server.market_jen_master') });
    }
    const pob = pobockaVLokalite(stavu(req.player), c, oblast && oblast.name);
    if (!pob) return res.status(409).json({ error: stx(req)('server.market_bez_pobocky') });
    pobocka = String(pob.name || '').slice(0, 80);
    modelPro = c.model;
  }
  if (jenMisto) {
    if (!c.pripojky) return res.status(400).json({ error: stx(req)('server.na_tomhle_miste_zadny_pradlomat_nestoji') });
    if (!(await acct._unieSmi(req.player.id))) {
      return res.status(403).json({ error: stx(req)('server.unie_zatim_nedostupna') });
    }
    const oblast = await prisma.gameArea.findUnique({ where: { key: c.area_key } }).catch(() => null);
    const okres = oblast ? await OKRESY.proOblastTed(oblast).catch(() => null) : null;
    const uzemi = okres ? await prisma.gameTerritory.findUnique({ where: { okres_key: okres.key } }).catch(() => null) : null;
    // Operátor je zatím vypnutý — nabízet smí jen master území. Až se zapne,
    // vrátí se i jeho licence jako druhá cesta.
    const licence = (okres && await unieOperatorZapnut()) ? await prisma.gameOperatorLicence.findFirst({
      where: { okres_key: okres.key, player_id: req.player.id, zrusena: false } }).catch(() => null) : null;
    const jsemMaster = !!(uzemi && uzemi.master_id === req.player.id);
    if (!jsemMaster && !licence) {
      return res.status(409).json({ error: stx(req)('server.market_jen_master') });
    }
    const pob = pobockaVLokalite(stavu(req.player), c, oblast && oblast.name);
    if (!pob) return res.status(409).json({ error: stx(req)('server.market_bez_pobocky') });
    pobocka = String(pob.name || '').slice(0, 80);
    modelPro = s(b.model_pro, 10) || 'flex';
  }
  const bezi = await prisma.gameMarket.findFirst({
    where: { spot_id: spot, koupil_id: null, zruseno_at: null, do: { gt: new Date() } } });
  if (bezi) return res.status(409).json({ error: stx(req)('server.tohle_misto_uz_na_trzisti_je') });
  const kolik = await prisma.gameMarket.count({
    where: { player_id: req.player.id, koupil_id: null, zruseno_at: null, do: { gt: new Date() } } });
  if (kolik >= TRH_MAX_NABIDEK) return res.status(429).json({ error: stx(req)('server.vic_nabidek_naraz', { p1: TRH_MAX_NABIDEK }) });

  const m = await prisma.gameMarket.create({ data: {
    player_id: req.player.id, nick: req.player.nick, firma: req.player.company,
    spot_id: spot, area_key: c.area_key, name: c.name, model: c.model,
    druh: jenMisto ? 'misto' : (seStrojem ? 'se_strojem' : 'provozovna'),
    model_pro: modelPro, pobocka,
    // U místa si master nacení jedinou věc: co stálo místo najít, připravit
    // a co je na něm navíc (třeba že tu prádlomat už stál a čísla jsou známá).
    // Cena stroje se nesmlouvá — bere se z ceníku, protože Market place slibuje
    // nový stroj, ne bazar.
    cena_misto: (jenMisto || seStrojem) ? Math.max(0, Math.round(c.cena || 0)) : null,
    // U zápůjčky je zadaná cena taky jen za místo — stroj se přičte z ceníku
    // až při zobrazení, aby u nabídky nezůstalo viset staré číslo.
    cena_pripojky: (jenMisto || seStrojem) ? cena : null,
    kind: s(b.kind, 40) || null, score: Math.max(0, Math.min(100, Math.round(Number(b.score) || 60))),
    lat: c.lat, lon: c.lon, rent: Math.max(0, Math.round(c.rent || 0)),
    zisk: Math.round(Number(b.zisk) || 0), obrat: Math.max(0, Math.round(Number(b.obrat) || 0)),
    investice: Math.max(0, Math.round(Number(b.investice) || 0)),
    cena, plan: b.plan || null,
    do: new Date(Date.now() + mesicu * TRH_MESIC_MS),
  } });
  console.log('[game] tržiště: ' + req.player.nick + ' nabízí ' + (c.name || spot) + ' za ' + cena + ' L$');
  res.json({ ok: true, nabidka: trhPub(m, req.player.id) });
}));

// POST /trade/trh/:id/stahnout → vlastní nabídku jde kdykoli stáhnout
router.post('/trade/trh/:id/stahnout', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const m = await prisma.gameMarket.findUnique({ where: { id } });
  if (!m || m.player_id !== req.player.id) return res.status(404).json({ error: stx(req)('server.takova_nabidka_tu_neni') });
  if (m.koupil_id) return res.status(409).json({ error: stx(req)('server.tohle_uz_nekdo_koupil_2') });
  await prisma.gameMarket.update({ where: { id }, data: { zruseno_at: new Date() } });
  res.json({ ok: true });
}));

// POST /trade/trh/:id/koupit → kupující platí, místo i stroj mění majitele
router.post('/trade/trh/:id/koupit', hrac, api(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const m = await prisma.gameMarket.findUnique({ where: { id } });
  if (!m || m.zruseno_at) return res.status(404).json({ error: stx(req)('server.takova_nabidka_tu_neni_2') });
  if (m.koupil_id) return res.status(409).json({ error: stx(req)('server.tohle_uz_nekdo_koupil_3') });
  if (new Date(m.do).getTime() < Date.now()) return res.status(409).json({ error: stx(req)('server.nabidka_uz_vyprsela') });
  if (m.player_id === req.player.id) return res.status(400).json({ error: stx(req)('server.vlastni_nabidku_si_nekoupis') });
  // Mezitím mohl prodávající místo prodat jinak nebo o něj přijít.
  const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: m.spot_id } });
  const jenMisto = (m.druh || 'provozovna') === 'misto';
  const seStrojem = (m.druh || '') === 'se_strojem';
  // Zápůjčka: v ceně je nový stroj za ceník. Bere se teď, ne z nabídky —
  // u staré nabídky by jinak zůstalo viset číslo z doby, kdy stroje stály jinak.
  const strojCena = seStrojem ? Math.max(0, Math.round(JMENI.CENY_STROJU[m.model] || 0)) : 0;
  const celkem = Math.max(0, Math.round(m.cena + strojCena));
  // U hotové provozovny musí stroj pořád stát, u místa naopak pořád nestát —
  // kdyby na něm prodávající mezitím postavil, kupuje kupující něco jiného,
  // než co viděl v nabídce.
  if (!c || c.player_id !== m.player_id || (jenMisto ? !!c.model || !c.pripojky : !c.model)) {
    await prisma.gameMarket.update({ where: { id }, data: { zruseno_at: new Date() } });
    return res.status(409).json({ error: stx(req)('server.pradlomat_uz_prodavajicimu_nepatri_nabidku_jsme') });
  }

  // Prodávající — kvůli dluhu, který na prádlomatu vázne. Platí tu totéž co
  // v obchodu i v dražbě: kupující má dostat prádlomat, ne cizí splátky.
  const prodavajici = await prisma.gamePlayer.findUnique({ where: { id: m.player_id } });

  try {
  await prisma.$transaction(async (tx) => {
    const zabrano = await tx.gameMarket.updateMany({
      where: { id: m.id, koupil_id: null, zruseno_at: null },
      data: { koupil_id: req.player.id, koupil_nick: req.player.nick, koupeno_at: new Date() },
    });
    SOUBEH.zamkni(zabrano, 'server.tohle_uz_nekdo_koupil');
    await tx.gameSpotClaim.update({ where: { spot_id: m.spot_id },
      data: { player_id: req.player.id, nick: req.player.nick } });
    const popis = jenMisto
      ? 'připravené místo ' + (m.name || m.spot_id)
      : (seStrojem
        ? 'místo i se strojem ' + (m.name || m.spot_id)
        : 'prádlomat ' + (m.name || m.spot_id) + ' z tržiště');
    const vyr = prodavajici
      ? await doplatDluhZCeny(tx, prodavajici, m.spot_id, m.cena)
      : { davky: [], prodavajicimu: m.cena };
    // U místa se nepřevádí žádná jednotka — mění se jen to, komu zábor patří.
    // Zprávu ale dostanou oba, jinak by to vypadalo, že se nestalo nic.
    const jednotky = jenMisto
      ? [{ player_id: m.player_id, kind: 'zprava', spot_id: m.spot_id,
          popis: 'Prodal jsi ' + popis + ' hráči ' + req.player.nick,
          text_kod: 'dor.prodal_jsi_hraci', text_data: { p1: popis, p2: req.player.nick } },
        { player_id: req.player.id, kind: 'zprava', spot_id: m.spot_id,
          popis: 'Koupil jsi ' + popis + ' — přípojky jsou natažené, stačí sem postavit stroj',
          text_kod: 'dor.koupil_jsi_misto', text_data: { p1: m.name || m.spot_id } }]
      : [{ player_id: m.player_id, kind: 'unit_remove', spot_id: m.spot_id,
          popis: 'Prodal jsi ' + popis + ' hráči ' + req.player.nick , text_kod: 'dor.prodal_jsi_hraci', text_data: { p1: popis, p2: req.player.nick }},
        { player_id: req.player.id, kind: 'unit_add', spot_id: m.spot_id, model: m.model,
          data: { name: m.name, lat: m.lat, lon: m.lon, rent: m.rent, area_key: m.area_key,
            kind: m.kind, score: m.score, invest: m.cena, plan: m.plan || null },
          popis: 'Koupil jsi ' + popis }];
    await tx.gameDelivery.createMany({ data: (jednotky.concat([
      { player_id: req.player.id, kind: 'cash', amount: -celkem, popis: 'Zaplatil jsi za ' + popis,
        text_kod: 'dor.zaplatil_jsi_za', text_data: { p1: popis } },
    // Nový stroj z ceníku jde rovnou na sklad prodávajícímu: ten svůj nechal
    // kupujícímu, aby vydělával hned, a odveze si místo něj nový. Pro hru je
    // to táž výměna, jen bez čekání a bez evidence, co se může zaseknout.
    ]).concat(seStrojem
      ? [{ player_id: m.player_id, kind: 'stock', model: m.model, amount: 1,
          popis: 'Nový stroj místo zapůjčeného — ' + (m.name || m.spot_id),
          text_kod: 'dor.market_stroj_nahrada', text_data: { p1: m.name || m.spot_id } }]
      : []).concat(vyr.davky).concat(vyr.prodavajicimu > 0
      ? [{ player_id: m.player_id, kind: 'cash', amount: vyr.prodavajicimu, popis: 'Utržil jsi za ' + popis , text_kod: 'dor.utrzil_jsi_za', text_data: { p1: popis }}]
      : [])) });
  });
  } catch (e) { if (SOUBEH.odpoved(e, res, stx(req))) return; throw e; }

  console.log('[game] tržiště prodej: ' + m.nick + ' → ' + req.player.nick + ' · ' + (m.name || m.spot_id)
    + ' za ' + celkem + ' L$' + (seStrojem ? ' (z toho stroj ' + strojCena + ')' : ''));
  res.json({ ok: true, cena: celkem, stroj: strojCena });
}));

module.exports = router;

// ─── Dražby na tržišti ───────────────────────────────────────────────────────
// Obrácená aukce: příhozy cenu snižují, ne zvyšují. Pravidla a výpočty jsou
// v services/game/drazby.js, tady je jen obsluha a peníze.
//
// Převod vydražené věci je schválně napsaný zvlášť a ne vytažený z přijetí
// nabídky výš: ta cesta je funkční a bez testů, a rozebírat ji kvůli dražbám
// by znamenalo sáhnout do peněz, které chodí. Když se tady něco změní, musí
// se to změnit i v /trade/:id/accept.
const DRZ = require('../services/game/drazby');

// Kolik hráč v téhle dražbě už přihodil — nemůže slíbit víc, než má.
async function mojePrihozy(drazbaId, playerId) {
  const r = await prisma.gameDrazbaPrihoz.aggregate({
    where: { drazba_id: drazbaId, player_id: playerId }, _sum: { castka: true } });
  return (r._sum && r._sum.castka) || 0;
}

// GET /trade/drazba → co se zrovna draží (a chvíli po konci i výsledek)
router.get('/trade/drazba', hrac, api(async (req, res) => {
  let d = await DRZ.bezici();
  if (d && new Date(d.konec).getTime() <= Date.now()) d = await vyporadejDrazbu(d.id);
  if (!d) {
    // Posledních pár vteřin po konci ukážeme výsledek, ať hráč vidí, jak dopadl.
    d = await prisma.gameDrazba.findFirst({
      where: { stav: 'hotovo', updated_at: { gte: new Date(Date.now() - 25000) } },
      orderBy: { id: 'desc' } });
  }
  if (!d) return res.json({ ok: true, drazba: null, predvolby: DRZ.PREDVOLBY, min: DRZ.PRIHOZ_MIN });
  // Kdo má okno dražby opravdu před sebou, přidá ?vidim=1. Schovaná záložka
  // se ptá dál (aby o dražbě věděla), ale do počtu diváků nepatří.
  if (d.stav === 'bezi' && String((req.query || {}).vidim) === '1') DRZ.divak(d.id, req.player.id);
  const v = DRZ.verejna(d, req.player.id);
  const [mp, posledni, prihazujici] = await Promise.all([
    mojePrihozy(d.id, req.player.id),
    prisma.gameDrazbaPrihoz.findMany({ where: { drazba_id: d.id }, orderBy: { id: 'desc' }, take: 6,
      select: { nick: true, castka: true } }),
    prisma.gameDrazbaPrihoz.findMany({ where: { drazba_id: d.id },
      select: { player_id: true }, distinct: ['player_id'] }),
  ]);
  v.moje_prihozy = mp;
  v.divaku = DRZ.divaku(d.id);
  v.prihazujicich = prihazujici.length;
  // Minimum i předvolby se odvíjejí od posledního příhozu — přihodit se musí
  // aspoň tolik, co dal on.
  const minimum = DRZ.minPrihoz(posledni.length ? posledni[0].castka : 0);
  v.minimum = minimum;
  res.json({ ok: true, drazba: v, prihozy: posledni,
    predvolby: DRZ.predvolby(minimum), min: minimum });
}));

// POST /trade/drazba { predmet, model, spot_id, card_kind, pobocka, podil, equity_id, vyvolavaci }
router.post('/trade/drazba', hrac, api(async (req, res) => {
  const b = req.body || {};
  const predmet = s(b.predmet, 12);
  if (!DRZ.PREDMETY.includes(predmet)) return res.status(400).json({ error: stx(req)('server.tohle_vydrazit_nejde') });
  const vyvolavaci = Math.min(MAX_CENA, Math.max(0, Math.round(Number(b.vyvolavaci) || 0)));
  if (vyvolavaci < DRZ.VYVOLAVACI_MIN) {
    return res.status(400).json({ error: stx(req)('server.nejnizsi_vyvolavaci_cena_je')
      + DRZ.VYVOLAVACI_MIN.toLocaleString('cs-CZ') + ' L$.' });
  }
  // Jedna dražba ve světě naráz. Jinak by z události byly tři vyskakující okna.
  const uz = await DRZ.bezici();
  if (uz && new Date(uz.konec).getTime() > Date.now()) {
    return res.status(409).json({ error: stx(req)('server.zrovna_bezi_jina_drazba_zkus_to') });
  }
  if (uz) await vyporadejDrazbu(uz.id);

  const ja = req.player;
  const st = stavu(ja);
  // Vedle českého názvu se posílá i kód a proměnná část — název dražby vidí
  // všichni hráči naráz a každý ve svém jazyce. Jde to do sloupce data, který
  // je JSON a klient ho dostává celý, takže kvůli tomu nemusí nic přibýt.
  let nazev = '', data = null, model = null, spotId = null, cardKind = null, nazevKod = null;
  if (predmet === 'stroj') {
    model = s(b.model, 10);
    if (!MODELY.includes(model)) return res.status(400).json({ error: stx(req)('server.takovy_model_neznam') });
    if (skladu(st)[model] < 1) return res.status(409).json({ error: stx(req)('server.ten_stroj_nemas_skladem') });
    nazev = 'prádlomat ' + model.toUpperCase() + ' (stroj ze skladu)';
    nazevKod = { kod: 'drazba.nazev_stroj', cast: model.toUpperCase() };
  } else if (predmet === 'pradlomat') {
    spotId = s(b.spot_id, 120);
    const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: spotId } });
    if (!c || c.player_id !== ja.id || !c.model) return res.status(409).json({ error: stx(req)('server.ten_pradlomat_ti_nepatri') });
    nazev = 'prádlomat ' + (c.name || spotId);
    nazevKod = { kod: 'drazba.nazev_pradlomat', cast: (c.name || spotId) };
    // Co na prádlomatu vázne, musí dražící vědět dřív, než přihodí —
    // z vydražené ceny se to doplatí a prodávajícímu zbyde zbytek.
    const dl = await DLUH.naMiste(prisma, ja, spotId);
    data = Object.assign({}, data || {}, { dluh: dl.celkem,
      dluh_banka: dl.banka, dluh_zastava: dl.zastava,
      misto: { name: c.name || null, model: c.model || null, area_key: c.area_key || null,
        score: c.score == null ? null : c.score,
        rent: Math.max(0, Math.round(c.rent || 0)),
        lat: c.lat == null ? null : c.lat, lon: c.lon == null ? null : c.lon,
        pozemek: !!c.pozemek, cizi_zem: !!c.pozemek_majitel_id } });
  } else if (predmet === 'pozemek') {
    spotId = s(b.spot_id, 120);
    const c = await prisma.gameSpotClaim.findUnique({ where: { spot_id: spotId } });
    if (!c || c.player_id !== ja.id || !c.pozemek) return res.status(409).json({ error: stx(req)('server.ten_pozemek_ti_nepatri') });
    if (c.pozemek_majitel_id) return res.status(409).json({ error: stx(req)('server.zem_uz_patri_nekomu_jinemu') });
    if (c.model) {
      // Zem pod vlastním prádlomatem. Nájem a podmínky smlouvy jdou do dražby
      // s sebou, ať dražící ví, co mu zem ponese a jak dlouho je vázaný.
      data = podminkyNajmu(b);
      nazev = 'pozemek pod prádlomatem ' + (c.name || spotId);
      nazevKod = { kod: 'drazba.nazev_pozemek_pod', cast: (c.name || spotId) };
    } else {
      nazev = 'pozemek ' + (c.name || spotId);
      nazevKod = { kod: 'drazba.nazev_pozemek', cast: (c.name || spotId) };
    }
  } else if (predmet === 'pobocka') {
    spotId = s(b.pobocka, 120);
    const pob = Array.isArray(st.pobocky) ? st.pobocky : [];
    if (!pob.some((x) => x && x.name === spotId)) return res.status(409).json({ error: stx(req)('server.takovou_pobocku_nemas') });
    nazev = 'pobočka ' + spotId;
    nazevKod = { kod: 'drazba.nazev_pobocka', cast: spotId };
  } else if (predmet === 'karta') {
    cardKind = s(b.card_kind, 24);
    const k = await prisma.gameCard.count({ where: { player_id: ja.id, kind: cardKind,
      used_at: null, puvod: null } });
    if (!k) {
      const vse = await prisma.gameCard.count({ where: { player_id: ja.id, kind: cardKind,
        used_at: null } });
      return res.status(409).json({ error: stx(req)(vse
        ? 'server.uvitaci_karta_se_neprevadi' : 'server.tu_kartu_nemas') });
    }
    // V dražbě musí být poznat, o co se hraje — „karta connect" nikomu nic neřekne.
    const kat = (acct._cards || {})[cardKind];
    nazev = 'karta ' + ((kat && kat.name) || cardKind);
  } else if (predmet === 'podil') {
    const podil = Math.max(PODIL_MIN, Math.min(PODIL_MAX, Number(b.podil) || 0));
    const prodano = await prodanyPodil(ja.id);
    if (prodano + podil > PODIL_MAX + 1e-9) {
      return res.status(409).json({ error: stx(req)('server.z_firmy_prodano_sto', { p1: Math.round(prodano * 100) }) });
    }
    data = { podil };
    nazev = 'podíl ' + pct(podil) + ' % ve firmě ' + (ja.company || ja.nick);
    nazevKod = { kod: 'drazba.nazev_podil', cast: (ja.company || ja.nick), pct: pct(podil) };
  } else if (predmet === 'prevod') {
    const e = await prisma.gameEquity.findUnique({ where: { id: parseInt(b.equity_id, 10) || 0 } });
    if (!e || e.stav !== 'bezi' || e.investor_id !== ja.id) {
      return res.status(409).json({ error: stx(req)('server.takovy_podil_nedrzis') });
    }
    // Držený podíl jde rozdražit po kouscích — kdo má pět procent, může
    // pustit jedno. Když klient nic nepošle, jde do dražby celý.
    let podil = b.podil == null ? e.podil : Math.round(Number(b.podil) * 1000) / 1000;
    if (!(podil > 0)) return res.status(400).json({ error: stx(req)('server.kolik_procent_chces_vydrazit') });
    if (podil > e.podil + 1e-9) {
      return res.status(409).json({ error: stx(req)('server.drzis_jen') + pct(e.podil) + ' %.' });
    }
    // Zbytek pod desetinou procenta nemá cenu držet — vezme se to celé.
    if (e.podil - podil < 0.001) podil = e.podil;
    data = { equity_id: e.id, podil, firma_id: e.firma_id, firma_nick: e.firma_nick };
    nazev = 'podíl ' + pct(podil) + ' % ve firmě ' + e.firma_nick;
    nazevKod = { kod: 'drazba.nazev_podil', cast: e.firma_nick, pct: pct(podil) };
  }

  const d = await prisma.gameDrazba.create({ data: {
    prodavajici_id: ja.id, prodavajici_nick: ja.nick,
    predmet, model, spot_id: spotId, card_kind: cardKind,
    data: nazevKod ? Object.assign({}, data || {}, { nazev_kod: nazevKod }) : data,
    nazev: nazev.slice(0, 160), vyvolavaci,
    konec: new Date(Date.now() + DRZ.DRAZBA_MS),
  } });
  console.log('[game-drazba] #' + d.id + ' ' + ja.nick + ' vyvolává ' + nazev + ' za ' + vyvolavaci);
  res.json({ ok: true, drazba: DRZ.verejna(d, ja.id) });
}));

// POST /trade/drazba/prihoz { castka }
router.post('/trade/drazba/prihoz', hrac, api(async (req, res) => {
  const castka = Math.max(0, Math.round(Number((req.body || {}).castka) || 0));
  if (castka < DRZ.PRIHOZ_MIN) {
    return res.status(400).json({ error: stx(req)('server.nejmensi_prihoz_je')
      + DRZ.PRIHOZ_MIN.toLocaleString('cs-CZ') + ' L$.' });
  }
  const d = await DRZ.bezici();
  if (!d) return res.status(409).json({ error: stx(req)('server.zadna_drazba_nebezi') });
  if (new Date(d.konec).getTime() <= Date.now()) {
    await vyporadejDrazbu(d.id);
    return res.status(409).json({ error: stx(req)('server.drazba_uz_skoncila') });
  }
  // Přihazuje se nahoru: aspoň tolik, kolik dal poslední. Dvě současná
  // přihození si tím můžou vzájemně podrazit minimum — to ale stejně odchytí
  // zámek na konci dražby o kus níž a jeden z nich dostane „někdo byl rychlejší".
  const posl = await prisma.gameDrazbaPrihoz.findFirst({
    where: { drazba_id: d.id }, orderBy: { id: 'desc' }, select: { castka: true } });
  const minimum = DRZ.minPrihoz(posl ? posl.castka : 0);
  if (castka < minimum) {
    return res.status(400).json({ error: stx(req)('server.prihodit_aspon_posledni', { penize: minimum }) });
  }
  const ja = req.player;
  const jsemProdavajici = d.prodavajici_id === ja.id;
  // Prodávající smí přihazovat na svou věc: sráží tím cenu a přidává čas,
  // takže může dražbu natahovat a nalákat další. Platí to ale ze svého —
  // příhozy mu sice spadnou zpátky, ale vítězův doplatek o ně klesne, takže
  // ho to vyjde přesně na to, co do toho vloží.
  if (jsemProdavajici) {
    // Žádný strop: prodávající smí přihazovat pořád, i nad vyvolávací cenou,
    // aby dražbu udržel naživu jak dlouho chce. Platí to ze svého jako každý
    // jiný. Nad vyvolávací cenou tím ale zvedá doplatek vedoucímu, který se
    // bránit nemůže — tak je ta hra postavená a je to vědomé rozhodnutí.
  } else if (d.vedouci_id === ja.id) {
    // Vedoucí sám proti sobě nepřihazuje — jen by pálil peníze a natahoval čas.
    return res.status(409).json({ error: stx(req)('server.vedes_pockej_az_nekdo_prihodi') });
  }
  // Na příhozy musí mít. Počítá se z poslední uložené hry, co už v téhle dražbě
  // slíbil a co má rozjednané na burze — stejně jako u nabídek.
  const mam = Math.round(stavu(ja).cash || 0);
  const uz = await mojePrihozy(d.id, ja.id);
  const vazane = await vazanaHotovost(ja.id, null);
  if (mam - uz - vazane < castka) {
    return res.status(409).json({ error: stx(req)('server.na_tenhle_prihoz_nemas_volnou_hotovost')
      + Math.max(0, mam - uz - vazane).toLocaleString('cs-CZ') + ' L$.' });
  }
  // Prodloužení i součet v jedné aktualizaci: dva příhozy ve stejnou chvíli si
  // tak nepřepíšou čas konce.
  const novyKonec = new Date(new Date(d.konec).getTime() + DRZ.PRIHOZ_MS);
  const r = await prisma.gameDrazba.updateMany({
    where: { id: d.id, stav: 'bezi', konec: d.konec },
    data: Object.assign({ suma: { increment: castka }, prihozu: { increment: 1 },
      konec: novyKonec },
      // Prodávající se svým příhozem nikdy nestává vedoucím — vlastní věc
      // vyhrát nemůže. Vede dál poslední skutečný zájemce.
      jsemProdavajici ? {} : { vedouci_id: ja.id, vedouci_nick: ja.nick }),
  });
  if (!r.count) return res.status(409).json({ error: stx(req)('server.nekdo_byl_rychlejsi_zkus_to_znovu') });
  await prisma.gameDrazbaPrihoz.create({ data: { drazba_id: d.id, player_id: ja.id,
    nick: ja.nick, castka } });
  const cer = await prisma.gameDrazba.findUnique({ where: { id: d.id } });
  const ven = DRZ.verejna(cer, ja.id);
  // Po vlastním příhozu se minimum zvedlo na něj — klient si hned přepíše tlačítka.
  ven.minimum = DRZ.minPrihoz(castka);
  res.json({ ok: true, drazba: ven, moje_prihozy: uz + castka,
    predvolby: DRZ.predvolby(castka), min: DRZ.minPrihoz(castka) });
}));

// Vypořádání: peníze a převod věci. Vrací null, protože po vypořádání už
// žádná dražba neběží.
async function vyporadejDrazbu(id) {
  const d = await prisma.gameDrazba.findUnique({ where: { id } });
  if (!d || d.stav !== 'bezi') return null;
  // Zamknout dražbu dřív, než se začnou hýbat peníze — jinak by ji dvě
  // současná dotázání vypořádala dvakrát.
  const zamek = await prisma.gameDrazba.updateMany({
    where: { id, stav: 'bezi' }, data: { stav: 'hotovo' } });
  if (!zamek.count) return null;

  const cena = DRZ.cenaZa(d.vyvolavaci, d.suma);
  const prihozy = await prisma.gameDrazbaPrihoz.groupBy({
    by: ['player_id', 'nick'], where: { drazba_id: id }, _sum: { castka: true } });
  const vitez = d.vedouci_id
    ? await prisma.gamePlayer.findUnique({ where: { id: d.vedouci_id } })
    : null;
  const prodavajici = await prisma.gamePlayer.findUnique({ where: { id: d.prodavajici_id } });

  try {
    await prisma.$transaction(async (tx) => {
      // 1. příhozy: každému přihazujícímu se strhne, co v dražbě utratil
      for (const p of prihozy) {
        const c = (p._sum && p._sum.castka) || 0;
        if (c <= 0) continue;
        await tx.gameDelivery.create({ data: { player_id: p.player_id, kind: 'cash', amount: -c,
          popis: 'Příhozy v dražbě: ' + d.nazev , text_kod: 'dor.prihozy_v_drazbe', text_data: { p1: d.nazev }} });
      }
      // 2. prodávající dostane příhozy i doplatek — a u prádlomatu až to,
      //    co zbyde po doplacení dluhu, který na něm vázne. Vydražený
      //    prádlomat má být bez dluhu stejně jako koupený v obchodu.
      let utrzil = d.suma + (vitez ? cena : 0);
      if (vitez && prodavajici && d.predmet === 'pradlomat' && utrzil > 0) {
        const vyr = await doplatDluhZCeny(tx, prodavajici, d.spot_id, utrzil);
        utrzil = vyr.prodavajicimu;
        for (const x of vyr.davky) await tx.gameDelivery.create({ data: x });
      }
      if (utrzil > 0) {
        await tx.gameDelivery.create({ data: { player_id: d.prodavajici_id, kind: 'cash',
          amount: utrzil,
          popis: vitez ? ('Vydražil jsi ' + d.nazev) : ('Dražba bez vítěze: ' + d.nazev) } });
      }
      // 3. vítěz doplatí a dostane věc. Bez příhozu se nic nepřevádí a
      //    prodávajícímu věc zůstává.
      if (vitez) {
        if (cena > 0) {
          await tx.gameDelivery.create({ data: { player_id: vitez.id, kind: 'cash', amount: -cena,
            popis: 'Doplatek za vydražené: ' + d.nazev , text_kod: 'dor.doplatek_za_vydrazene', text_data: { p1: d.nazev }} });
        }
        await prevedVydrazene(tx, d, prodavajici, vitez);
      }
      await tx.gameDrazba.update({ where: { id }, data: {
        vitez_id: vitez ? vitez.id : null, vitez_nick: vitez ? vitez.nick : null,
        cena: vitez ? cena : null } });
    });
  } catch (e) {
    console.error('[game-drazba] vypořádání #' + id + ' selhalo:', e && e.message);
    await prisma.gameDrazba.update({ where: { id }, data: { stav: 'neplatna' } }).catch(() => {});
    return null;
  }
  console.log('[game-drazba] #' + id + ' hotovo · ' + d.nazev
    + (vitez ? (' → ' + vitez.nick + ' za ' + cena + ' L$ (příhozy ' + d.suma + ')') : ' → nikdo nepřihodil'));
  return null;
}


// Podmínky nájmu, za kterých zůstane prodávající stát na prodané zemi.
// Vázanost drží kupujícího (do té doby nemůže vypovědět), výpovědní doba je
// lhůta po ní. Obojí si volí prodávající při vyvolání. (Požadavek #158)
const NAJEM_MAX_HRA = 5000000;
const VAZANOST_MAX_HRA = 60, VYPOVED_MAX_HRA = 12;
function podminkyNajmu(b) {
  const mes = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
  return {
    pod_pradlomatem: true,
    najem: Math.max(0, Math.min(NAJEM_MAX_HRA, Math.round(Number((b || {}).najem) || 0))),
    vazanost_mesicu: mes((b || {}).vazanost_mesicu, VAZANOST_MAX_HRA),
    vypoved_mesicu: Math.max(1, mes((b || {}).vypoved_mesicu, VYPOVED_MAX_HRA)),
  };
}

// Převod pozemku. Zem je zábor jako každý jiný, takže stačí přepsat majitele;
// nájemní smlouva visí na témže řádku, a proto přechází i s ním — nájemce
// o místo nepřijde, jen od teď platí někomu jinému. (Požadavek #158)
// Vrací doručenky k zapsání, aby si je volající mohl doplnit o trade_id.
async function prevedPozemek(tx, spotId, prodavajici, kupujici, podminky) {
  const pred = await tx.gameSpotClaim.findUnique({ where: { spot_id: spotId } });
  if (!pred) throw new Error('pozemek zmizel');

  // Zem pod prádlomatem: zábor zůstává provozovateli i se svým spot_id —
  // nepřejmenovává se, takže plány, mapa ani ekonomika se nehnou. Mění se
  // jen to, komu zem patří a za jakých podmínek tam prodávající stojí.
  if (pred.model) {
    const u = podminky || {};
    const ted = new Date();
    const c2 = await tx.gameSpotClaim.update({ where: { spot_id: spotId }, data: {
      pozemek_majitel_id: kupujici.id, pozemek_majitel_nick: kupujici.nick,
      pronajem_cena: Math.max(0, Math.round(Number(u.najem) || 0)) || null,
      vazano_do: u.vazanost_mesicu ? new Date(Date.now() + u.vazanost_mesicu * MESIC_MS) : null,
      vypoved_mesicu: Math.max(1, Math.round(Number(u.vypoved_mesicu) || 1)),
      najem_od: ted, najem_do: ted,
    } });
    const jm = c2.name || spotId;
    const najem = Math.max(0, Math.round(Number(u.najem) || 0));
    return [
      { player_id: prodavajici.id, kind: 'pozemek_pod_prodan', spot_id: spotId,
        data: { majitel_id: kupujici.id, majitel_nick: kupujici.nick, najem: najem,
          vazano_do: c2.vazano_do, vypoved_mesicu: c2.vypoved_mesicu },
        popis: 'Zem pod ' + jm + ' je teď ' + kupujici.nick,
        text_kod: 'dor.zem_pod_prodana', text_data: { p1: jm, p2: kupujici.nick, penize: najem } },
      { player_id: kupujici.id, kind: 'pozemek_pod_koupen', spot_id: spotId,
        data: { name: c2.name, lat: c2.lat, lon: c2.lon, area_key: c2.area_key,
          najemce_id: prodavajici.id, najemce_nick: prodavajici.nick, najem: najem },
        popis: 'Koupil jsi zem pod ' + jm,
        text_kod: 'dor.zem_pod_koupena', text_data: { p1: jm, p2: prodavajici.nick, penize: najem } },
    ];
  }

  const c = await tx.gameSpotClaim.update({ where: { spot_id: spotId },
    data: { player_id: kupujici.id, nick: kupujici.nick } });
  const popis = c.name || spotId;
  const davky = [
    { player_id: prodavajici.id, kind: 'pozemek_remove', spot_id: spotId,
      popis: 'Pozemek ' + popis + ' je teď ' + kupujici.nick,
      text_kod: 'dor.pozemek_prodal', text_data: { p1: popis } },
    { player_id: kupujici.id, kind: 'pozemek_add', spot_id: spotId,
      // Rozvržení plochy jde s pozemkem — kupující přebírá připravené místo,
      // ne holou parcelu, a nestaví plochu znovu. Stejně to dělá unit_add
      // u prodeje prádlomatu. (Unie, krok 1)
      data: { name: c.name, lat: c.lat, lon: c.lon, area_key: c.area_key, cena: c.cena,
        pripojky: c.pripojky || null,
        plan: ((stavu(prodavajici).plany || {})[spotId]) || null },
      popis: 'Pozemek ' + popis + ' je teď tvůj',
      text_kod: 'dor.pozemek_koupil', text_data: { p1: popis } },
  ];
  // Nájemci se majitel mění pod rukama — ať se to nedozví až z výpisu.
  if (c.najemce_id && c.najemce_id !== kupujici.id) {
    davky.push({ player_id: c.najemce_id, kind: 'zprava',
      popis: 'Pozemek ' + popis + ' má nového majitele: ' + kupujici.nick,
      text_kod: 'dor.pozemek_novy_majitel', text_data: { p1: popis, p2: kupujici.nick } });
  }
  return davky;
}

// Převod vydražené věci. Dvojče k tomu, co dělá /trade/:id/accept — když se
// změní jedno, musí se i druhé.
async function prevedVydrazene(tx, d, prodavajici, vitez) {
  const popis = d.nazev;
  if (d.predmet === 'karta') {
    const c = await tx.gameCard.findFirst({ where: { player_id: prodavajici.id,
      kind: d.card_kind, used_at: null, puvod: null }, orderBy: { id: 'asc' } });
    // Dražbu vyhodnocuje úloha na pozadí, ne požadavek hráče — hláška se proto
    // skládá v jazyce prodávajícího, ne přes stx(req), který tu nemá odkud vzít req.
    if (!c) throw new Error(TEXTY.tHraci(prodavajici, 'server.karta_se_ztratila_2'));
    await tx.gameCard.update({ where: { id: c.id }, data: { player_id: vitez.id } });
  } else if (d.predmet === 'stroj') {
    await tx.gameDelivery.createMany({ data: [
      { player_id: prodavajici.id, kind: 'stock', model: d.model, amount: -1, popis: 'Vydražil se tvůj ' + popis , text_kod: 'dor.vydrazil_se_tvuj', text_data: { p1: popis }},
      { player_id: vitez.id, kind: 'stock', model: d.model, amount: 1, popis: 'Vydražil jsi ' + popis , text_kod: 'dor.vydrazil_jsi', text_data: { p1: popis }},
    ] });
  } else if (d.predmet === 'pradlomat') {
    const c = await tx.gameSpotClaim.update({ where: { spot_id: d.spot_id },
      data: { player_id: vitez.id, nick: vitez.nick } });
    await tx.gameDelivery.createMany({ data: [
      { player_id: prodavajici.id, kind: 'unit_remove', spot_id: d.spot_id, popis: 'Vydražil se tvůj ' + popis , text_kod: 'dor.vydrazil_se_tvuj', text_data: { p1: popis }},
      { player_id: vitez.id, kind: 'unit_add', spot_id: d.spot_id, model: c.model,
        data: { name: c.name, lat: c.lat, lon: c.lon, rent: c.rent, area_key: c.area_key },
        popis: 'Vydražil jsi ' + popis , text_kod: 'dor.vydrazil_jsi', text_data: { p1: popis }},
    ] });
  } else if (d.predmet === 'pozemek') {
    await tx.gameDelivery.createMany({ data: await prevedPozemek(tx, d.spot_id, prodavajici, vitez, d.data) });
  } else if (d.predmet === 'pobocka') {
    await tx.gameDelivery.createMany({ data: [
      { player_id: prodavajici.id, kind: 'pobocka_remove', spot_id: d.spot_id, popis: 'Vydražila se tvá ' + popis , text_kod: 'dor.vydrazila_se_tva', text_data: { p1: popis }},
      { player_id: vitez.id, kind: 'pobocka_add', spot_id: d.spot_id, popis: 'Vydražil jsi ' + popis , text_kod: 'dor.vydrazil_jsi', text_data: { p1: popis }},
    ] });
  } else if (d.predmet === 'podil') {
    const podil = Number((d.data || {}).podil) || 0;
    await tx.gameEquity.create({ data: {
      investor_id: vitez.id, investor_nick: vitez.nick,
      firma_id: prodavajici.id, firma_nick: prodavajici.nick,
      podil, cena: DRZ.cenaZa(d.vyvolavaci, d.suma), dalsi_at: new Date(Date.now() + MESIC_MS),
    } });
  } else if (d.predmet === 'prevod') {
    const eq = await tx.gameEquity.findUnique({ where: { id: (d.data || {}).equity_id || 0 } });
    if (!eq || eq.stav !== 'bezi' || eq.investor_id !== prodavajici.id) {
      throw new Error(TEXTY.tHraci(prodavajici, 'server.podil_uz_takhle_nebezi'));
    }
    // Do dražby mohl jít jen kus. Kolik, se ověřuje až tady — mezitím mohl
    // prodávající část podílu prodat jinudy a slíbit víc, než drží.
    let podil = Number((d.data || {}).podil);
    if (!(podil > 0) || podil > eq.podil + 1e-9) podil = eq.podil;
    const zbytek = eq.podil - podil;
    const cely = zbytek < 1e-9;
    const cena = DRZ.cenaZa(d.vyvolavaci, d.suma);
    // Co zůstává prodávajícímu: pořizovací cena i vyplacené dividendy se
    // krátí ve stejném poměru, jinak by zbytek v knize vypadal dráž, než je.
    const dil = (v) => Math.round((Number(v) || 0) * (zbytek / eq.podil));
    if (eq.firma_id === vitez.id) {
      // Vydražil si vlastní podíl zpátky — to je odkup.
      if (cely) await tx.gameEquity.update({ where: { id: eq.id }, data: { stav: 'odkoupeno' } });
      else {
        await tx.gameEquity.update({ where: { id: eq.id },
          data: { podil: zbytek, cena: dil(eq.cena), vyplaceno: dil(eq.vyplaceno) } });
      }
    } else if (cely) {
      await tx.gameEquity.update({ where: { id: eq.id }, data: {
        investor_id: vitez.id, investor_nick: vitez.nick, cena, vyplaceno: 0 } });
    } else {
      // Prodaný kus se odštípne do vlastního záznamu. Součty obou stran dělá
      // podilInvestora() přes řádky, takže na většinu to sedí dál.
      await tx.gameEquity.update({ where: { id: eq.id },
        data: { podil: zbytek, cena: dil(eq.cena), vyplaceno: dil(eq.vyplaceno) } });
      await tx.gameEquity.create({ data: {
        investor_id: vitez.id, investor_nick: vitez.nick,
        firma_id: eq.firma_id, firma_nick: eq.firma_nick,
        // Výplatní termín si bere z původního záznamu: vítěz nemá dostat
        // dividendu navíc, ani o rozjetý měsíc přijít.
        podil, cena, dalsi_at: eq.dalsi_at } });
    }
  }
}
module.exports._vyporadejDrazbu = vyporadejDrazbu;
