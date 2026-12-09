// HolyOS — Akciovka: AI stratég dividendové politiky a strategie emise
// =============================================================================
// POST /api/akciovka/agent — Claude s nástrojem `vyhodnot`, který spouští STEJNÝ výpočetní
// model jako kalkulačka (modules/akciovka/model.js). Agent si tak nic nevymýšlí: každou
// variantu nejdřív přepočítá a teprve pak doporučí. Návrh vrací jako blok ```json {"zmeny":{…}}```,
// který si uživatel v kalkulačce jedním klikem použije.
// Přístup: jen přihlášení s oprávněním do sekce Soukromé (bs2Allowed).

const express = require('express');
const router = express.Router();
const Anthropic = require('@anthropic-ai/sdk');
const { requireAuth } = require('../middleware/auth');
const { messagesCreate, humanizeAiError } = require('../services/anthropic-retry');
const M = require('../modules/akciovka/model.js');

router.use(requireAuth);
router.use(async (req, res, next) => {
  try { if (await require('./auth.routes').bs2Allowed(req.user)) return next(); } catch (e) { /* bez přístupu */ }
  res.status(403).json({ error: 'Nemáte přístup k Akciovce.' });
});

const MODEL = process.env.AKCIOVKA_MODEL || 'claude-sonnet-4-6';
const MAX_ROUNDS = 8;
// Páky, které smí agent navrhnout. Provozní fakta (návštěvnost, ceny, náklady, investice) jsou
// odhady provozovatele — agent je smí jen otestovat jako „co kdyby“, ne navrhnout jako změnu.
const NAVRH_KLICE = ['akcie_pocet', 'akcie_cena', 'akcie_jmenovita', 'podil_investoru', 'div_koef', 'div_mesic', 'div_nerozdeleny', 'rezerva',
  'banka_pct', 'splatnost_mes', 'vklad_zakladatele', 'dalsi_zdroje', 'odpis_mes', 'odpis_dan_mes', 'odpis_zaklad', 'cil_rok', 'cil_vynos', 'kupuji_akcii', 'horizont', 'tempo', 'strategie', 'zakl_ks', 'zakl_cena', 'k2_rok', 'k2_castka', 'k2_nasobek', 'k2_sleva', 'ipo_rok', 'ipo_castka', 'ipo_nasobek', 'ipo_sleva'];

const r2 = (x) => (x == null || !isFinite(x) ? null : Math.round(x * 100) / 100);

// Kompaktní výsledek modelu pro agenta (stejná čísla jako v kalkulačce)
function vyhodnot(inputs) {
  const p = M.normalize(inputs);
  const A = M.runVariant(p, 'A'), B = M.runVariant(p, 'B');
  const S = M.shares(A, p), L = M.leverage(p), ref = M.referenceMonth(p), NW = M.network(p);
  const N = p.akcie_pocet, price = p.akcie_cena;
  const dps = S.years.map((y) => r2(y.dpsDeclared));
  const avg = (a, b) => { const s = S.years.slice(a - 1, b); return s.length ? s.reduce((t, y) => t + y.dpsDeclared, 0) / s.length : 0; };
  const idle5 = A.years[Math.min(4, A.years.length - 1)];
  const RP = M.roundsPlan(p, NW);
  const kola = { kola: RP.rounds.map((r) => r.error ? { kolo: r.name, rok: r.year, chyba: r.error } : { kolo: r.name, rok: r.year, akcii: r.shares, cena: r2(r.price), vybrano: r2(r.raised), oceneni_pred: r2(r.preMoney), kiosku: r.kiosks }),
    investor_1_kola: { cena_k2: r2(RP.investor1.k2Price), cena_ipo: r2(RP.investor1.ipoPrice), nasobek_pri_ipo: r2(RP.investor1.multipleAtIpo), irr_prodej_ipo_pct: RP.investor1.irrIpo != null ? r2(RP.investor1.irrIpo * 100) : null, irr_drzeni_pct: RP.investor1.irrHold != null ? r2(RP.investor1.irrHold * 100) : null, vynos_k_cene_ipo_pct: r2(RP.investor1.yieldAtIpoPrice) },
    hotovost_lezici_rok_ipo: r2(RP.years[Math.max(0, Math.round(p.ipo_rok) - 1)] ? RP.years[Math.max(0, Math.round(p.ipo_rok) - 1)].cash : null), kiosku_rok_ipo: RP.years[Math.max(0, Math.round(p.ipo_rok) - 1)] ? RP.years[Math.max(0, Math.round(p.ipo_rok) - 1)].active : null };
  const sit = {
    kapital_k_proinvestovani: r2(NW.capital), vlastni_na_kiosek_bez_uveru: r2(NW.K.ownE), vlastni_na_kiosek_s_uverem: r2(NW.K.ownB), uver_na_kiosek: r2(NW.K.loanB),
    zvolena_strategie: NW.chosen.id, automaticky: NW.auto, nejlepsi_strategie: NW.best.id,
    strategie: NW.strategies.map((x) => ({ id: x.id, nazev: x.label, kiosku_start: x.startKiosks, kiosku_konec: x.endKiosks, max_uvery: r2(x.maxLoan), vynos_rok1_pct: r2(x.yield1), vynos_2_5_pct: r2(x.avgYield25),
      kumul_na_akcii: r2(x.cumPerShare), nasobek_ceny: r2(price > 0 ? x.cumPerShare / price : null), navrat_rok: x.payback, irr_pct: x.irr != null ? r2(x.irr * 100) : null, min_volna_hotovost: r2(x.minFree),
      dividenda_na_akcii_po_letech: x.dpsDecl.slice(0, 12).map(r2) })),
  };
  return {
    SIT_CELA_EMISE: sit,
    PLAN_KOL_DO_BURZY: kola,
    emise: { akcii: N, cena: price, vybrano: r2(N * price), potreba: r2(A.need), mezera_plus_chybi_minus_prebytek: r2(A.gap), min_cena_pro_financovani: r2(S.minPriceFin), jmenovity_kapital: r2(S.nominalCapital), azio: r2(S.agio) },
    dividenda_na_akcii_podle_roku_zisku: dps.slice(0, Math.min(dps.length, 20)),
    vynos_pct: { rok1: r2(S.yieldOf(S.years[0].dpsDeclared)), prumer_2_5: r2(price > 0 ? avg(2, 5) / price * 100 : null), prumer_1_10: r2(price > 0 ? avg(1, 10) / price * 100 : null), rok6_po_odpisech: r2(S.years[5] ? S.yieldOf(S.years[5].dpsDeclared) : null), referencni_rok: r2(ref.yieldPct) },
    investor: { navrat_rok: S.payback, irr_pct: S.irrDiv.ok ? r2(S.irrDiv.r * 100) : null, kumul_dividendy_na_akcii_za_horizont: r2(S.years.reduce((t, y) => t + y.dpsPaid, 0)), horizont_let: p.horizont },
    hotovost_ktera_lezi_ve_firme_po_5_letech: r2(idle5 ? idle5.free : null),
    paka_druhy_kiosek: { vlastni_podil_as: r2(L.ownFunds), uver: r2(L.loanP), nejlepsi: L.best ? { po_roce: L.best.startYear, kumul_na_akcii: r2(L.best.cumPerShare), irr_pct: r2(L.best.irr * 100), navrat_rok: L.best.payback } : null,
      scenare: L.scenarios.map((s) => ({ po_roce: s.startYear || 0, proveditelne: s.startYear ? s.feasible : true, kumul_na_akcii: r2(s.cumPerShare), irr_pct: s.irr != null ? r2(s.irr * 100) : null })) },
    varianta_B_samostatne: { vlastni_penize: r2(B.need), cisty_zisk_rok1: r2(B.years[0].netProfit), vynos_na_vlastni_rok3_pct: r2(B.need > 0 && B.years[2] ? B.years[2].declared / B.need * 100 : null) },
    vymeny_stroju: A.machines.map((m) => ({ stroj: m.name, roky: m.replacements.map((x) => Math.ceil(x.t / 12)) })),
    varovani: [
      A.gap > 0.5 ? 'Emise nepokryje potřebu, chybí ' + Math.round(A.gap) + ' Kč' : null,
      -A.gap > Math.max(50000, A.need * 0.1) ? 'Přebytek kapitálu ' + Math.round(-A.gap) + ' Kč leží nevyužitý' : null,
      A.gapEvents.length ? 'Fond obnovy nestačí na výměnu strojů' : null,
      p.dph_cas !== 1 ? 'Bez financování DPH — potřeba kapitálu neúplná' : null,
      !(p.rezerva > 0) ? 'Nulová provozní rezerva' : null,
    ].filter(Boolean),
  };
}

const TOOLS = [{
  name: 'vyhodnot',
  description: 'Přepočítá kalkulačku Prádlomatu s danými změnami vstupů (proti aktuálnímu nastavení uživatele) a vrátí výsledky pro akcionáře: emisi a mezeru financování, dividendu na akcii po letech, výnosy, návratnost, IRR, nevyužitou hotovost, scénáře páky (druhý kiosek na úvěr po N letech) a varování. Volej opakovaně a porovnávej varianty, než něco doporučíš.',
  input_schema: { type: 'object', properties: {
    popis: { type: 'string', description: 'Krátký název testované varianty' },
    zmeny: { type: 'object', description: 'Klíče vstupů a nové hodnoty, např. {"akcie_cena": 1000, "div_koef": 95}. Prázdný objekt = aktuální stav.', additionalProperties: true },
  }, required: ['zmeny'] },
}];

function systemPrompt(inputs) {
  const popis = M.INPUTS.map((i) => `${i.k} = ${inputs[i.k] == null ? '(nezadáno)' : inputs[i.k]} ${i.u} — ${i.l}${NAVRH_KLICE.includes(i.k) ? '' : ' [fakt/odhad provozovatele: jen „co kdyby“]'}`).join('\n');
  return `Jsi špičkový stratég kapitálových trhů a dividendové politiky pro malé české akciové společnosti. Pomáháš Tomášovi Holému (Best Series) nastavit emisi akcií, strategii financování a dividendovou politiku projektu samoobslužných prádelen Prádlomat. Celý vybraný kapitál se PROINVESTUJE do sítě kiosků (SIT_CELA_EMISE): rozhoduješ, zda stavět jen z peněz akcionářů, nebo s bankou (úvěr znásobí počet kiosků, ale splátky berou hotovost a zvyšují riziko), jaké tempo výstavby a zda reinvestovat volnou hotovost do dalších kiosků. Cílem je, aby akcie byla pro akcionáře co nejatraktivnější a zároveň projekt rostl dynamicky (reinvestice, páka bankovním úvěrem na další kiosky).

JAK PRACUJEŠ
- Každé tvrzení o číslech ověř nástrojem „vyhodnot“. Nejdřív vyhodnoť aktuální stav ({}), pak porovnej 3–6 smysluplných variant a vyber nejlepší. Nikdy čísla neodhaduj z hlavy.
- Hodnoť z pohledu akcionáře: stabilní a předvídatelný výnos od 1.–2. roku, rychlý návrat, IRR, kumulované dividendy za horizont, žádná nevyužitá hotovost ani přebytek kapitálu. Zároveň z pohledu firmy: dost hotovosti na fond obnovy, rezervu a vlastní podíl dalšího kiosku.
- Klíčový mechanismus modelu: dividendu omezuje účetní zisk (po odpisech) i volná hotovost. V letech odpisování proto ve firmě zůstává hotovost z odpisů — nejlepší využití je obvykle vlastní podíl dalšího kiosku na úvěr (páka). Ukaž, kdy je páka proveditelná a co přinese.
- Hlavní rozhodnutí je strategie sítě (strategie 1 jen akcionáři, 2 banka, 3 akcionáři + reinvestice, 4 banka + reinvestice; 0 = automaticky nejlepší) a tempo výstavby. Porovnej výnos v prvních letech, kumulaci, IRR, výši úvěrů a minimální volnou hotovost. Upozorni na reálnost: kapacitu výroby a míst (tempo, max_kiosku) a ochotu banky půjčit (max_uver) — ty jsou fakta, která musí potvrdit Tomáš.
- Plán kol (PLAN_KOL_DO_BURZY): zakladatelské akcie s hlasovacím právem bez dividend, 1. kolo investorů, 2. kolo a vstup na burzu (IPO). Optimalizuj roky a objemy kol, násobky ocenění a slevy tak, aby investor 1. kola měl co nejlepší zhodnocení, kola byla up-round a peníze nečekaly nevyužité (objem kola ≈ kapacita výstavby). Upozorni, že prioritní akcie bez hlasovacího práva a IPO (trh START BCPP) musí potvrdit právník a burzovní poradce.
- Emise: velikost emise určuje velikost sítě; část kapitálu, která nestačí na další kiosek, zůstane neproinvestovaná. Cena akcie má dávat srozumitelný výnos (např. 8–12 %); zvaž dostupnost pro drobné investory (nižší cena, víc akcií — procentní výnos se tím nemění).
- Odpisy (odpis_mes, odpis_dan_mes) mění rozdělitelný zisk; navrhuj je jen s upozorněním, že skutečné zařazení majetku musí potvrdit účetní.
- Provozní fakta (návštěvnost, ceny, náklady, investice) neměň — smíš je jen otestovat jako citlivost a riziko.

PRAVIDLA A POCTIVOST
- Česky, stručně, konkrétně, s čísly z nástroje. Žádné sliby výnosu: jde o modelové scénáře z odhadů provozovatele. Skutečnou dividendu schvaluje valná hromada podle účetní závěrky, zákona o obchodních korporacích (kapitálový a insolvenční test) a stanov. Nejsi daňový ani právní poradce — upozorni na to krátce.
- Neskrývej rizika: nižší návštěvnost, úvěr a omezení dividend bankou, výměny strojů, DPH a rezerva.

VÝSTUP
1) Doporučení v několika bodech (co nastavit a proč), 2) srovnávací tabulka aktuální stav vs. doporučení (výnos rok 1, průměr 2–5, návrat, IRR, kumulace na akcii, páka), 3) rizika, 4) na konci PŘESNĚ jeden blok:
\`\`\`json
{"zmeny": {"klic": hodnota}, "paka_po_roce": N_nebo_null}
\`\`\`
V „zmeny“ použij jen tyto klíče: ${NAVRH_KLICE.join(', ')}. Pokud nic neměnit, dej prázdný objekt.

AKTUÁLNÍ NASTAVENÍ KALKULAČKY
${popis}`;
}

// POST /api/akciovka/agent  { inputs: {...}, messages: [{role:'user'|'assistant', content:'...'}] }
router.post('/agent', express.json({ limit: '200kb' }), async (req, res) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ ok: false, error: 'AI není nakonfigurovaná (chybí ANTHROPIC_API_KEY).' });
    const base = M.normalize((req.body && req.body.inputs) || {});
    const hist = Array.isArray(req.body && req.body.messages) ? req.body.messages.slice(-12) : [];
    const messages = hist.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content.slice(0, 8000) }));
    if (!messages.length || messages[messages.length - 1].role !== 'user') return res.status(400).json({ ok: false, error: 'Chybí dotaz.' });
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const system = systemPrompt(base);
    const tested = [];
    let resp;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      resp = await messagesCreate(client, { model: MODEL, max_tokens: 4000, system, tools: TOOLS, messages });
      if (resp.stop_reason !== 'tool_use') break;
      messages.push({ role: 'assistant', content: resp.content });
      const results = resp.content.filter((b) => b.type === 'tool_use').map((b) => {
        let out;
        try {
          const z = (b.input && b.input.zmeny && typeof b.input.zmeny === 'object') ? b.input.zmeny : {};
          out = vyhodnot(Object.assign({}, base, z));
          tested.push({ popis: (b.input && b.input.popis) || '', zmeny: z, vynos_2_5: out.vynos_pct.prumer_2_5, irr: out.investor.irr_pct, navrat: out.investor.navrat_rok });
        } catch (e) { out = { chyba: e.message }; }
        return { type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out) };
      });
      messages.push({ role: 'user', content: results });
    }
    const text = (resp && resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    // Návrh změn z bloku ```json``` — jen povolené klíče a čísla
    let navrh = null;
    const m = text.match(/```json\s*([\s\S]*?)```/);
    if (m) {
      try {
        const j = JSON.parse(m[1]);
        const z = {};
        Object.keys((j && j.zmeny) || {}).forEach((k) => { const v = j.zmeny[k]; if (NAVRH_KLICE.includes(k) && (v === null || isFinite(Number(v)))) z[k] = v === null ? null : Number(v); });
        navrh = { zmeny: z, paka_po_roce: j && j.paka_po_roce != null && isFinite(Number(j.paka_po_roce)) ? Number(j.paka_po_roce) : null };
        if (Object.keys(z).length) navrh.vysledek = vyhodnot(Object.assign({}, base, z));
      } catch (e) { navrh = null; }
    }
    res.json({ ok: true, text: text.replace(/```json[\s\S]*?```/, '').trim(), navrh, tested, model: MODEL });
  } catch (e) {
    console.warn('[akciovka-agent]', e && e.message);
    res.status(200).json({ ok: false, error: humanizeAiError ? humanizeAiError(e) : (e.message || 'Chyba AI') });
  }
});

module.exports = router;
module.exports.vyhodnot = vyhodnot;
