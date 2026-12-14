// HolyOS — Akciovka: výpočetní model kalkulačky Prádlomatu (jeden kiosek Flex)
// =============================================================================
// Čistý výpočet bez DOM — stejný kód běží v prohlížeči (window.AkcModel) i v Node (testy).
// Všechny výsledky, tabulky i grafy berou čísla odsud. Zaokrouhluje se až při zobrazení.
//
// Časová osa: měsíc 0 = investice, měsíc 1 = první měsíc provozu. „Rok N“ = N-tý provozní
// rok (12 měsíců od uvedení do provozu), ne kalendářní rok. Referenční rok = 365 dní,
// průměrný měsíc = 365/12 dne.
'use strict';
(function (root) {

  // ─── Výchozí vstupy ─────────────────────────────────────────────────────────
  // tag: z = zadáno provozovatelem, p = pracovní předpoklad, o = odvozeno výpočtem
  const INPUTS = [
    // Investice (bez DPH)
    { g: 'inv', k: 'inv_kiosk', l: 'Kompletní kiosek Flex', u: 'Kč', d: 1250000, t: 'z' },
    { g: 'inv', k: 'inv_doprava', l: 'Doprava vč. manipulace (souhrnně)', u: 'Kč', d: 20000, t: 'z' },
    { g: 'inv', k: 'inv_inzenyring', l: 'Inženýring, projekt a povolení', u: 'Kč', d: 5000, t: 'z' },
    { g: 'inv', k: 'inv_stavba', l: 'Stavební úpravy vč. přípojek', u: 'Kč', d: 100000, t: 'z' },
    { g: 'inv', k: 'inv_misto', l: 'Vyhledání a zajištění místa', u: 'Kč', d: 15000, t: 'z' },
    { g: 'inv', k: 'start_hotovost', l: 'Počáteční provozní hotovost', u: 'Kč', d: 0, t: 'p', n: 'Zatím nestanoveno' },
    { g: 'inv', k: 'naklady_emise', l: 'Náklady a.s. a emise', u: 'Kč', d: 0, t: 'p', n: 'Zatím nestanoveno' },
    { g: 'inv', k: 'nezahrnute', l: 'Náklady nezahrnuté v ceně', u: 'Kč', d: 0, t: 'p', n: 'Zatím nestanoveno' },
    { g: 'inv', k: 'rezerva', l: 'Minimální provozní rezerva', u: 'Kč', d: 0, t: 'p', n: '0 = referenční výpočet bez rezervy' },
    // Tržby
    { g: 'trz', k: 'dph', l: 'Sazba DPH', u: '%', d: 21, t: 'p' },
    { g: 'trz', k: 'prani_den', l: 'Praní celkem za den (po záběhu)', u: 'praní', d: 7.5, t: 'z', n: 'Odhad provozovatele, ne ověřená historie', step: 0.1 },
    { g: 'trz', k: 'podil8', l: 'Podíl 8kg praní z počtu praní', u: '%', d: 30, t: 'z' },
    { g: 'trz', k: 'c8', l: 'Praní 8 kg bez aviváže (s DPH)', u: 'Kč', d: 200, t: 'z' },
    { g: 'trz', k: 'c8a', l: 'Praní 8 kg s aviváží (s DPH)', u: 'Kč', d: 230, t: 'z' },
    { g: 'trz', k: 'av8', l: 'Podíl 8kg praní s aviváží', u: '%', d: 50, t: 'z' },
    { g: 'trz', k: 'c18', l: 'Praní 18 kg bez aviváže (s DPH)', u: 'Kč', d: 300, t: 'z' },
    { g: 'trz', k: 'c18a', l: 'Praní 18 kg s aviváží (s DPH)', u: 'Kč', d: 350, t: 'z' },
    { g: 'trz', k: 'av18', l: 'Podíl 18kg praní s aviváží', u: '%', d: 50, t: 'z' },
    { g: 'trz', k: 'susicka_cykly', l: 'Sušení — 15min cyklů za den', u: 'cyklů', d: 8, t: 'z' },
    { g: 'trz', k: 'c_sus', l: 'Cena jednoho cyklu sušení (s DPH)', u: 'Kč', d: 50, t: 'z' },
    { g: 'trz', k: 'nabeh_mes', l: 'Délka náběhu (lineárně 0 → 100 %)', u: 'měs.', d: 6, t: 'p' },
    // Náklady
    { g: 'nak', k: 'najem', l: 'Nájem (bez DPH)', u: 'Kč/měs.', d: 5500, t: 'z', n: 'Rozmezí 3 000–8 000, pracovní střed' },
    { g: 'nak', k: 'energie_pct', l: 'Voda, stočné a elektřina — % tržeb BEZ DPH', u: '%', d: 9.5, t: 'z', step: 0.1 },
    { g: 'nak', k: 'internet', l: 'Internet (bez DPH)', u: 'Kč/měs.', d: 200, t: 'z' },
    { g: 'nak', k: 'ostraha', l: 'Ostraha (bez DPH)', u: 'Kč/měs.', d: 0, t: 'z' },
    { g: 'nak', k: 'servis_pct', l: 'Servis Best Series — % tržeb S DPH (základ faktury bez DPH)', u: '%', d: 13, t: 'z' },
    { g: 'nak', k: 'terminal_pct', l: 'Zpracování plateb — % plateb S DPH', u: '%', d: 2, t: 'z' },
    { g: 'nak', k: 'terminal_fix', l: 'Fixní poplatek za terminál', u: 'Kč/měs.', d: 0, t: 'z' },
    { g: 'nak', k: 'zaruka_mes', l: 'Záruka (díly zdarma)', u: 'měs.', d: 12, t: 'z' },
    { g: 'nak', k: 'dily_rok', l: 'Náhradní díly po záruce (bez DPH)', u: 'Kč/rok', d: 15000, t: 'z' },
    // Stroje
    { g: 'str', k: 'm8_cena', l: 'Výměna pračky 8 kg (dnešní cena bez DPH)', u: 'Kč', d: 150000, t: 'z' },
    { g: 'str', k: 'm18_cena', l: 'Výměna pračky 18 kg (dnešní cena bez DPH)', u: 'Kč', d: 250000, t: 'z' },
    { g: 'str', k: 'msus_cena', l: 'Výměna sušičky 18 kg (dnešní cena bez DPH)', u: 'Kč', d: 200000, t: 'o', n: 'Odvozeno ze součtu 600 000 Kč' },
    { g: 'str', k: 'zivot_cykly', l: 'Životnost jednoho stroje', u: 'cyklů', d: 30000, t: 'z' },
    { g: 'str', k: 'zivot_roky', l: 'Kalendářní limit stroje', u: 'let', d: 15, t: 'p' },
    { g: 'str', k: 'ostatni_obnova', l: 'Obnova ostatních částí kiosku (konstrukce…)', u: 'Kč', d: 0, t: 'p', n: 'Nenaceněno — volitelné' },
    { g: 'str', k: 'ostatni_rok', l: 'Obnova ostatních částí po', u: 'letech', d: 20, t: 'p' },
    // Financování
    { g: 'fin', k: 'banka_pct', l: 'Varianta B: podíl banky z čisté investice', u: '%', d: 70, t: 'z' },
    { g: 'fin', k: 'urok', l: 'Úrok úvěru', u: '% p.a.', d: 9, t: 'z', step: 0.1 },
    { g: 'fin', k: 'splatnost_mes', l: 'Splatnost úvěru', u: 'měs.', d: 60, t: 'z' },
    { g: 'fin', k: 'banka_omezeni', l: 'Banka zakazuje dividendy, dokud trvá úvěr (1 = ano)', u: '0/1', d: 0, t: 'p', n: 'Žádná smluvní podmínka není známa' },
    { g: 'fin', k: 'vklad_zakladatele', l: 'Varianta A: vklad zakladatele', u: 'Kč', d: 0, t: 'p' },
    { g: 'fin', k: 'dalsi_zdroje', l: 'Varianta A: další zdroje a.s.', u: 'Kč', d: 0, t: 'p' },
    // Síť — vybraný kapitál se proinvestuje do kiosků
    { g: 'sit', k: 'tempo', l: 'Tempo výstavby (nových kiosků za měsíc)', u: 'ks/měs.', d: 4, t: 'p', n: 'Kapacita výroby, míst a montáže' },
    { g: 'sit', k: 'max_uver', l: 'Limit bankovních úvěrů celkem (prázdné = bez limitu)', u: 'Kč', d: null, t: 'p', n: 'Nad limit se staví jen z vlastních peněz' },
    { g: 'sit', k: 'max_kiosku', l: 'Maximální počet kiosků (trh, místa; prázdné = bez limitu)', u: 'ks', d: null, t: 'p' },
    // Kola financování až po vstup na burzu
    { g: 'kola', k: 'zakl_ks', l: 'Zakladatelské akcie — počet (hlasovací, bez dividend)', u: 'ks', d: 100, t: 'z' },
    { g: 'kola', k: 'zakl_cena', l: 'Zakladatelské akcie — cena za kus', u: 'Kč', d: 20000, t: 'z' },
    { g: 'kola', k: 'k2_rok', l: '2. kolo — na konci roku', u: 'rok', d: 3, t: 'p', n: 'Po 2 letech provozu prvních kiosků (doložená historie)' },
    { g: 'kola', k: 'k2_castka', l: '2. kolo — objem', u: 'Kč', d: 100000000, t: 'p' },
    { g: 'kola', k: 'k2_nasobek', l: '2. kolo — ocenění: násobek provozního přebytku (EBITDA)', u: '×', d: 6, t: 'p', step: 0.5 },
    { g: 'kola', k: 'k2_sleva', l: '2. kolo — sleva pro investory', u: '%', d: 20, t: 'p' },
    { g: 'kola', k: 'ipo_rok', l: 'Vstup na burzu (IPO) — na konci roku', u: 'rok', d: 6, t: 'p', n: 'Po dokončení odpisů prvních kiosků — skok zisku a dividend' },
    { g: 'kola', k: 'ipo_castka', l: 'IPO — objem nových akcií', u: 'Kč', d: 250000000, t: 'p' },
    { g: 'kola', k: 'ipo_nasobek', l: 'IPO — ocenění: násobek EBITDA', u: '×', d: 8, t: 'p', step: 0.5 },
    { g: 'kola', k: 'ipo_sleva', l: 'IPO — sleva (IPO discount)', u: '%', d: 15, t: 'p' },
    { g: 'sit', k: 'strategie', l: 'Zvolená strategie (0 = automaticky nejlepší, 1–4 podle tabulky)', u: '0–4', d: 0, t: 'p' },
    // Odpisy a daň
    { g: 'dan', k: 'odpis_zaklad', l: 'Odpisovaný základ (prázdné = celá investice)', u: 'Kč', d: null, t: 'p' },
    { g: 'dan', k: 'odpis_mes', l: 'Účetní odpisy — doba', u: 'měs.', d: 60, t: 'z' },
    { g: 'dan', k: 'odpis_dan_mes', l: 'Daňové odpisy — doba', u: 'měs.', d: 60, t: 'p', n: 'Zjednodušeně = účetní' },
    { g: 'dan', k: 'odpis_vymena_mes', l: 'Odpis náhradního stroje', u: 'měs.', d: 60, t: 'p' },
    { g: 'dan', k: 'dan_pct', l: 'Daň z příjmů právnických osob', u: '%', d: 21, t: 'p' },
    { g: 'dan', k: 'dan_mesic', l: 'Úhrada daně — měsíc následujícího roku', u: '1–12', d: 4, t: 'p' },
    // DPH časování
    { g: 'dph', k: 'dph_cas', l: 'Počítat financování DPH (1 = ano)', u: '0/1', d: 0, t: 'p', n: '0 = výpočet bez financování DPH, kapitál neúplný' },
    { g: 'dph', k: 'dph_inv', l: 'DPH investice (zjednodušeně vše stejnou sazbou, plný odpočet)', u: '%', d: 21, t: 'p' },
    { g: 'dph', k: 'dph_najem', l: 'DPH na nájmu', u: '%', d: 21, t: 'p' },
    { g: 'dph', k: 'dph_naklady', l: 'DPH na servisu, energiích, internetu, dílech', u: '%', d: 21, t: 'p' },
    { g: 'dph', k: 'dph_zpozdeni', l: 'Zpoždění vypořádání DPH', u: 'měs.', d: 1, t: 'p' },
    // Změny v čase
    { g: 'zm', k: 'zm_navst', l: 'Změna návštěvnosti (jednorázově)', u: '%', d: 0, t: 'p' },
    { g: 'zm', k: 'zm_ceny', l: 'Růst zákaznických cen', u: '% p.a.', d: 0, t: 'p' },
    { g: 'zm', k: 'zm_naklady', l: 'Růst fixních provozních nákladů', u: '% p.a.', d: 0, t: 'p' },
    { g: 'zm', k: 'zm_obnova', l: 'Inflace cen obnovy strojů', u: '% p.a.', d: 0, t: 'p' },
    { g: 'zm', k: 'horizont', l: 'Horizont projekce', u: 'let', d: 20, t: 'p', min: 5, max: 30 },
    // Dividendy
    { g: 'div', k: 'div_koef', l: 'Koeficient dividendové politiky', u: '%', d: 95, t: 'p' },
    { g: 'div', k: 'div_mesic', l: 'Výplata dividendy — měsíc následujícího roku', u: '1–12', d: 6, t: 'p' },
    { g: 'div', k: 'div_nerozdeleny', l: 'I nerozdělený zisk minulých let (1) / jen poslední rok (0)', u: '0/1', d: 1, t: 'p' },
    { g: 'div', k: 'pocatecni_nerozdeleny', l: 'Počáteční nerozdělený zisk', u: 'Kč', d: 0, t: 'p' },
    { g: 'div', k: 'minule_ztraty', l: 'Minulé účetní ztráty', u: 'Kč', d: 0, t: 'p' },
    // Akcie
    { g: 'akc', k: 'akcie_pocet', l: 'Počet investorských akcií', u: 'ks', d: 1390, t: 'p', n: 'Ilustrativní emise' },
    { g: 'akc', k: 'akcie_cena', l: 'Emisní cena akcie', u: 'Kč', d: 1000, t: 'p' },
    { g: 'akc', k: 'akcie_jmenovita', l: 'Jmenovitá hodnota (nepovinné)', u: 'Kč', d: null, t: 'p' },
    { g: 'akc', k: 'podil_investoru', l: 'Ekonomický podíl investorů na dividendách', u: '%', d: 100, t: 'p', n: 'Jen předpoklad, struktura nedohodnuta' },
    { g: 'akc', k: 'podil_hlasovaci', l: 'Hlasovací podíl investorů (informativně)', u: '%', d: null, t: 'p' },
    { g: 'akc', k: 'kupuji_akcii', l: 'Počet kupovaných akcií (jeden investor)', u: 'ks', d: 10, t: 'p' },
    { g: 'akc', k: 'dan_prijemce', l: 'Srážková daň příjemce (prázdné = neurčeno)', u: '%', d: null, t: 'p' },
    { g: 'akc', k: 'cil_vynos', l: 'Cílový dividendový výnos', u: '%', d: 10, t: 'p' },
    { g: 'akc', k: 'cil_rok', l: 'Rok pro odvození ceny', u: 'rok', d: 3, t: 'p' },
    { g: 'akc', k: 'prodej_cena', l: 'Hypotetický prodej akcie na konci horizontu (prázdné = ne)', u: 'Kč', d: null, t: 'p', n: 'Odhad, ne tržní hodnota' },
  ];

  function defaults() { const o = {}; INPUTS.forEach((i) => { o[i.k] = i.d; }); return o; }
  const num = (v, d) => (v === null || v === undefined || v === '' || !isFinite(Number(v)) ? d : Number(v));

  function normalize(raw) {
    const d = defaults(), o = {};
    INPUTS.forEach((i) => { o[i.k] = i.d === null ? (raw && raw[i.k] !== '' && raw[i.k] != null && isFinite(Number(raw[i.k])) ? Number(raw[i.k]) : null) : num(raw && raw[i.k], d[i.k]); });
    o.horizont = Math.max(5, Math.min(30, Math.round(o.horizont)));
    return o;
  }

  // ─── Odvozené veličiny ──────────────────────────────────────────────────────
  function derived(p) {
    const capex = p.inv_kiosk + p.inv_doprava + p.inv_inzenyring + p.inv_stavba + p.inv_misto;
    const avgP8 = p.c8 * (1 - p.av8 / 100) + p.c8a * p.av8 / 100;
    const avgP18 = p.c18 * (1 - p.av18 / 100) + p.c18a * p.av18 / 100;
    const share8 = p.podil8 / 100;
    const avgWash = avgP8 * share8 + avgP18 * (1 - share8);
    const prani = p.prani_den * (1 + p.zm_navst / 100);
    const sus = p.susicka_cykly * (1 + p.zm_navst / 100);
    const dayGross = prani * avgWash + sus * p.c_sus;
    return { capex, avgP8, avgP18, avgWash, prani, n8: prani * share8, n18: prani * (1 - share8), sus, dayGross,
      odpisZaklad: p.odpis_zaklad != null ? p.odpis_zaklad : capex, days: 365 / 12 };
  }

  function rampFactor(t, months) {
    if (!months || months <= 0 || t > months) return 1;
    return (2 * t - 1) / (2 * months);
  }

  function annuity(P, ratePa, n) {
    if (!(P > 0) || !(n > 0)) return 0;
    const r = ratePa / 100 / 12;
    return r > 0 ? P * r / (1 - Math.pow(1 + r, -n)) : P / n;
  }
  function loanSchedule(P, ratePa, n) {
    const pay = annuity(P, ratePa, n), r = ratePa / 100 / 12, rows = [];
    let bal = P;
    for (let k = 1; k <= n && bal > 1e-9; k++) {
      const interest = bal * r;
      let principal = pay - interest;
      if (k === n || principal > bal) principal = bal;
      rows.push({ k, start: bal, interest, principal, payment: interest + principal, end: bal - principal });
      bal -= principal;
    }
    return { payment: pay, rows };
  }

  // ─── Referenční stabilizovaný měsíc (kontrolní příklad) ─────────────────────
  function referenceMonth(raw) {
    const p = normalize(raw), D = derived(p), v = p.dph / 100;
    const gross = D.dayGross * D.days, net = gross / (1 + v);
    const energie = net * p.energie_pct / 100, servis = gross * p.servis_pct / 100, plat = gross * p.terminal_pct / 100 + p.terminal_fix;
    const dily = p.dily_rok / 12;
    const opex = energie + servis + plat + p.najem + p.internet + p.ostraha + dily;
    const op = net - opex;
    const odpis = D.odpisZaklad / p.odpis_mes, odpisDan = D.odpisZaklad / p.odpis_dan_mes;
    const tax = Math.max(0, op - odpisDan) * p.dan_pct / 100;
    const netProfit = op - odpis - tax;
    const cashAfterTax = op - tax;
    const fullDay = 365 / 12;
    const renewal = machinesDef(p, D).reduce((s, m) => {
      const perMonth = m.perDay * fullDay;
      const lifeM = Math.min(m.lifeMonths, perMonth > 0 ? m.lifeCycles / perMonth : Infinity);
      return s + m.price / lifeM;
    }, 0);
    const div = p.div_koef / 100 * Math.max(0, Math.min(netProfit, cashAfterTax - renewal));
    const divYear = div * 12;
    const dps = divYear * p.podil_investoru / 100 / p.akcie_pocet;
    return { gross, net, energie, servis, plat, najem: p.najem, internet: p.internet, dily, opex, op, odpis, tax, netProfit, cashAfterTax, renewal, div, divYear, dps, yieldPct: dps / p.akcie_cena * 100,
      servisPctNet: servis / net * 100 };
  }

  function machinesDef(p, D) {
    const list = [
      { id: 'm8', name: 'Pračka 8 kg', price: p.m8_cena, perDay: D.n8, lifeCycles: p.zivot_cykly, lifeMonths: p.zivot_roky * 12 },
      { id: 'm18', name: 'Pračka 18 kg', price: p.m18_cena, perDay: D.n18, lifeCycles: p.zivot_cykly, lifeMonths: p.zivot_roky * 12 },
      { id: 'sus', name: 'Sušička 18 kg', price: p.msus_cena, perDay: D.sus, lifeCycles: p.zivot_cykly, lifeMonths: p.zivot_roky * 12 },
    ];
    if (p.ostatni_obnova > 0 && p.ostatni_rok > 0) list.push({ id: 'ost', name: 'Ostatní části kiosku', price: p.ostatni_obnova, perDay: 0, lifeCycles: Infinity, lifeMonths: p.ostatni_rok * 12 });
    return list;
  }

  // ─── Měsíční simulace jedné varianty ────────────────────────────────────────
  // opts.variant 'A' | 'B'; opts.sources = počáteční peníze (A: emise + zakladatel + další; B: vlastní peníze a.s.)
  // opts.dividends = false → běh bez dividend (pro určení potřeby kapitálu)
  function simulate(raw, opts) {
    const p = normalize(raw), D = derived(p), v = p.dph / 100;
    const H = p.horizont, T = H * 12;
    const variant = opts.variant || 'A';
    const loanP = variant === 'B' ? D.capex * p.banka_pct / 100 : 0;
    const loan = loanSchedule(loanP, p.urok, p.splatnost_mes);
    const vatOn = p.dph_cas === 1;
    const vInv = p.dph_inv / 100, vRent = p.dph_najem / 100, vCost = p.dph_naklady / 100, delay = Math.max(0, Math.round(p.dph_zpozdeni));
    const share = p.podil_investoru / 100;

    const mach = machinesDef(p, D).map((m) => Object.assign({}, m, { age: 0, cycles: 0, fund: 0, replacements: [] }));
    const deps = [{ start: 1, months: p.odpis_mes, amount: D.odpisZaklad, tax: false }, { start: 1, months: p.odpis_dan_mes, amount: D.odpisZaklad, tax: true }];
    const vatDue = {}; // měsíc → částka k úhradě (+) / vrácení (−)
    const addVat = (t, a) => { vatDue[t] = (vatDue[t] || 0) + a; };

    const otherStart = p.naklady_emise + p.nezahrnute;
    let cash = (opts.sources || 0) + loanP - D.capex - otherStart;
    if (vatOn) { cash -= D.capex * vInv; addVat(delay, -D.capex * vInv); }
    if (vatDue[0]) { cash -= vatDue[0]; delete vatDue[0]; }
    const cash0 = cash;
    const reserve = p.rezerva;
    let fundTotal = 0, retainedStart = p.pocatecni_nerozdeleny - p.minule_ztraty;
    let cumNet = 0, declaredTotal = 0, unpaidDiv = 0, taxPayable = 0, taxPayAt = null, taxPaidCum = 0;
    let minCash = cash, minCashMonth = 0, gapEvents = [];
    const months = [], years = [];
    let yAcc = null;
    const div = opts.dividends !== false;
    const payouts = []; // {t, amount}

    for (let t = 1; t <= T; t++) {
      const y = Math.ceil(t / 12), yi = y - 1;
      if ((t - 1) % 12 === 0) yAcc = { y, gross: 0, net: 0, opex: 0, op: 0, dep: 0, depTax: 0, interest: 0, taxBase: 0, accBase: 0, principal: 0, capexRepl: 0, fundIn: 0, vat: 0, items: { energie: 0, servis: 0, plat: 0, najem: 0, internet: 0, ostraha: 0, dily: 0 }, repl: [] };
      const ramp = rampFactor(t, p.nabeh_mes);
      const pm = Math.pow(1 + p.zm_ceny / 100, yi), cm = Math.pow(1 + p.zm_naklady / 100, yi);
      const gross = D.dayGross * ramp * D.days * pm;
      const net = gross / (1 + v);
      const it = {
        energie: net * p.energie_pct / 100,
        servis: gross * p.servis_pct / 100,
        plat: gross * p.terminal_pct / 100 + p.terminal_fix * cm,
        najem: p.najem * cm, internet: p.internet * cm, ostraha: p.ostraha * cm,
        dily: t > p.zaruka_mes ? p.dily_rok / 12 * cm : 0,
      };
      const opex = it.energie + it.servis + it.plat + it.najem + it.internet + it.ostraha + it.dily;
      const op = net - opex;
      const lr = loan.rows[t - 1];
      const interest = lr ? lr.interest : 0, principal = lr ? lr.principal : 0;

      // Stroje: tvorba fondu podle zbývající životnosti, pak stárnutí a případná výměna
      let fundIn = 0, replCost = 0, replFromFund = 0;
      const replHere = [];
      mach.forEach((m) => {
        const fullPerMonth = m.perDay * D.days;
        const remCal = m.lifeMonths - m.age;
        const remCyc = fullPerMonth > 0 ? (m.lifeCycles - m.cycles) / fullPerMonth : Infinity;
        const rem = Math.max(1, Math.min(remCal, remCyc));
        const expected = m.price * Math.pow(1 + p.zm_obnova / 100, (t - 1 + rem) / 12);
        const c = Math.max(0, (expected - m.fund) / rem);
        m.fund += c; fundIn += c;
        m.age += 1; m.cycles += m.perDay * ramp * D.days;
        if (m.age >= m.lifeMonths || m.cycles >= m.lifeCycles) {
          const cost = m.price * Math.pow(1 + p.zm_obnova / 100, t / 12);
          const used = Math.min(m.fund, cost);
          m.fund -= used; replCost += cost; replFromFund += used;
          const over = m.cycles >= m.lifeCycles ? m.cycles - m.lifeCycles : 0;
          m.replacements.push({ t, cost, age: m.age, cycles: m.cycles });
          replHere.push({ id: m.id, name: m.name, t, cost, fromFund: used, gap: cost - used });
          m.age = 0; m.cycles = over;
          deps.push({ start: t + 1, months: p.odpis_vymena_mes, amount: cost, tax: false });
          deps.push({ start: t + 1, months: p.odpis_vymena_mes, amount: cost, tax: true });
        }
      });
      fundTotal = mach.reduce((s, m) => s + m.fund, 0);

      let dep = 0, depTax = 0;
      deps.forEach((d) => { if (t >= d.start && t < d.start + d.months) { if (d.tax) depTax += d.amount / d.months; else dep += d.amount / d.months; } });

      // Peníze v měsíci (ekonomicky bez DPH) + případné toky DPH
      cash += op - interest - principal - replCost;
      let vatNet = 0;
      if (vatOn) {
        const outV = gross - net;
        const inV = (it.servis + it.energie + it.internet + it.dily + it.ostraha) * vCost + it.najem * vRent + replCost * vInv;
        vatNet = outV - inV;
        cash += vatNet; addVat(t + delay, vatNet);
      }
      if (vatDue[t]) { cash -= vatDue[t]; delete vatDue[t]; }
      // Úhrada daně za minulý rok
      if (taxPayAt === t) { cash -= taxPayable; taxPaidCum += taxPayable; taxPayable = 0; taxPayAt = null; }

      // Daň: měsíční odhad, roční dorovnání v 12. měsíci roku
      const taxBaseM = op - depTax - interest;
      const accBaseM = op - dep - interest;
      yAcc.taxBase += taxBaseM; yAcc.accBase += accBaseM;
      let taxExp = Math.max(0, taxBaseM) * p.dan_pct / 100;
      if (t % 12 === 0) {
        const yearTax = Math.max(0, yAcc.taxBase) * p.dan_pct / 100;
        const prior = months.filter((m) => m.y === y && m.t < t).reduce((s, m) => s + m.taxExp, 0);
        taxExp = yearTax - prior;
      }
      const netProfit = accBaseM - taxExp;
      cumNet += netProfit;

      // Výplata dividend (měsíc výplaty v následujících letech) — znovu prověřit hotovost
      let paid = 0;
      if (div && unpaidDiv > 0 && t > 12 && (t - 12 - p.div_mesic) % 12 === 0) {
        const avail = cash - fundTotal - reserve - taxPayable;
        paid = Math.min(unpaidDiv, Math.max(0, avail));
        cash -= paid; unpaidDiv -= paid;
        if (paid > 0) payouts.push({ t, amount: paid });
      }

      const free = cash - fundTotal - reserve - taxPayable - unpaidDiv;
      if (cash < minCash) { minCash = cash; minCashMonth = t; }
      replHere.forEach((r) => { if (free < 0) gapEvents.push(Object.assign({}, r, { freeAfter: free })); });

      Object.assign(yAcc, { gross: yAcc.gross + gross, net: yAcc.net + net, opex: yAcc.opex + opex, op: yAcc.op + op, dep: yAcc.dep + dep, depTax: yAcc.depTax + depTax, interest: yAcc.interest + interest, principal: yAcc.principal + principal, capexRepl: yAcc.capexRepl + replCost, fundIn: yAcc.fundIn + fundIn, vat: yAcc.vat + vatNet });
      Object.keys(it).forEach((k) => { yAcc.items[k] += it[k]; });
      replHere.forEach((r) => yAcc.repl.push(r));

      const row = { t, y, ramp, gross, net, items: it, opex, op, dep, depTax, interest, principal, loanBal: lr ? lr.end : (t <= loan.rows.length ? 0 : 0), taxExp, netProfit, fundIn, fundTotal, replCost, replHere, vatNet, cash, free, paid, cashNoTax: cash + taxPaidCum };
      if (!lr) row.loanBal = 0;
      months.push(row);

      if (t % 12 === 0) {
        const yearTax = Math.max(0, yAcc.taxBase) * p.dan_pct / 100;
        const yearNet = yAcc.accBase - yearTax;
        taxPayable += yearTax; taxPayAt = t + Math.max(1, Math.min(12, Math.round(p.dan_mesic)));
        // Přiznání dividendy za rok y
        let declared = 0, profitSpace = 0, cashSpace = 0;
        if (div) {
          const retained = retainedStart + cumNet - declaredTotal;
          profitSpace = Math.max(0, p.div_nerozdeleny === 1 ? retained : Math.min(yearNet, retained));
          cashSpace = cash - fundTotal - reserve - taxPayable - unpaidDiv;
          const bankBlock = variant === 'B' && p.banka_omezeni === 1 && (lr ? lr.end : 0) > 1e-6;
          declared = bankBlock ? 0 : p.div_koef / 100 * Math.max(0, Math.min(profitSpace, cashSpace));
          declaredTotal += declared; unpaidDiv += declared;
        }
        const loanBal = lr ? lr.end : 0;
        years.push(Object.assign({}, yAcc, { tax: yearTax, netProfit: yearNet, loanBal, fundTotal, cash, free: cash - fundTotal - reserve - taxPayable - unpaidDiv, declared, profitSpace, cashSpace, retained: retainedStart + cumNet - declaredTotal, paidInYear: 0 }));
      }
    }
    // Vyplacené dividendy podle roku výplaty
    payouts.forEach((po) => { const yy = Math.ceil(po.t / 12); if (years[yy - 1]) years[yy - 1].paidInYear += po.amount; });
    return { p, D, variant, loanP, loan, cash0, months, years, minCash, minCashMonth, gapEvents, machines: mach, payouts, unpaidDiv, share };
  }

  // ─── Potřeba kapitálu + reálný běh varianty ─────────────────────────────────
  function runVariant(raw, variant) {
    const p = normalize(raw), D = derived(p);
    const dry = simulate(p, { variant, sources: 0, dividends: false });
    const needCash = Math.max(0, -dry.minCash) + p.rezerva;
    const base = D.capex + p.naklady_emise + p.nezahrnute + p.start_hotovost;
    const loanP = variant === 'B' ? D.capex * p.banka_pct / 100 : 0;
    const need = Math.max(needCash, base - loanP); // vlastní zdroje potřebné na start (u B bez úvěru)
    let sources, investors = 0;
    if (variant === 'A') { investors = p.akcie_pocet * p.akcie_cena; sources = investors + p.vklad_zakladatele + p.dalsi_zdroje; }
    else sources = need; // B: a.s. vloží potřebné vlastní peníze
    const sim = simulate(p, { variant, sources, dividends: true });
    const fromInvestorsNeed = Math.max(0, need - p.vklad_zakladatele - p.dalsi_zdroje);
    return Object.assign(sim, { need, needCash, base, sources, investors, gap: need - sources, fromInvestorsNeed, minNoFund: dry.minCash, minNoFundMonth: dry.minCashMonth, vatIncluded: p.dph_cas === 1 });
  }

  // ─── Akcie a návratnost ─────────────────────────────────────────────────────
  function irr(flows) {
    // flows[i] = tok v roce i (0 = počáteční investice)
    const npv = (r) => flows.reduce((s, f, i) => s + f / Math.pow(1 + r, i), 0);
    let lo = -0.99, hi = 1, flo = npv(lo), fhi = npv(hi);
    if (!flows.some((f) => f > 0) || !flows.some((f) => f < 0)) return { ok: false, why: 'Toky nemají kladnou i zápornou část — IRR nelze určit.' };
    if (flo * fhi > 0) { hi = 10; fhi = npv(hi); if (flo * fhi > 0) return { ok: false, why: 'IRR v rozumném rozsahu neexistuje (dividendy nevrátí ani část investice nebo toky mění znaménko vícekrát).' }; }
    for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2, f = npv(mid); if (Math.abs(f) < 1e-7) return { ok: true, r: mid }; if (f * flo > 0) { lo = mid; flo = f; } else { hi = mid; } }
    return { ok: true, r: (lo + hi) / 2 };
  }

  function shares(sim, raw) {
    const p = normalize(raw), N = p.akcie_pocet, price = p.akcie_cena, share = p.podil_investoru / 100;
    const years = sim.years.map((y) => ({ y: y.y, declared: y.declared, dpsDeclared: N > 0 ? y.declared * share / N : 0, paid: y.paidInYear, dpsPaid: N > 0 ? y.paidInYear * share / N : 0 }));
    const yieldOf = (dps) => (price > 0 ? dps / price * 100 : null);
    const k = Math.max(0, p.kupuji_akcii), inv = k * price;
    let cum = 0, payback = null;
    const flows = [-inv];
    const cumRows = years.map((r) => { const inc = r.dpsPaid * k; cum += inc; if (payback === null && inv > 0 && cum >= inv - 1e-6) payback = r.y; flows.push(inc); return { y: r.y, income: inc, cum, ratio: inv > 0 ? cum / inv : null }; });
    const irrDiv = irr(flows);
    let irrSale = null;
    if (p.prodej_cena != null) { const f2 = flows.slice(); f2[f2.length - 1] += p.prodej_cena * k; irrSale = irr(f2); }
    const avg = (n) => { const a = years.slice(0, n); return a.length ? a.reduce((s, r) => s + r.dpsDeclared, 0) / a.length : 0; };
    const sel = years[Math.max(1, Math.min(years.length, Math.round(p.cil_rok))) - 1] || years[0];
    const target = p.cil_vynos / 100;
    const priceFor = (dps) => (target > 0 ? dps / target : null);
    const minPriceFin = N > 0 ? sim.fromInvestorsNeed / N : null;
    const nominal = p.akcie_jmenovita;
    return {
      N, price, share, years, yieldOf, k, inv, cumRows, payback, irrDiv, irrSale,
      raised: N * price,
      sel, priceSel: priceFor(sel.dpsDeclared), priceY1: priceFor(years[0].dpsDeclared), price5: priceFor(avg(5)), price10: priceFor(avg(10)), avg5: avg(5), avg10: avg(10),
      minPriceFin,
      nominalCapital: nominal != null ? N * nominal : null, agio: nominal != null ? N * (price - nominal) : null, belowNominal: nominal != null && price < nominal,
      targets: [8, 10, 12, 15].map((tg) => { const pr = sel.dpsDeclared / (tg / 100); const cap = pr * N; return { tg, price: pr, capital: cap, missing: Math.max(0, sim.fromInvestorsNeed - cap) }; }),
    };
  }

  // ─── Citlivost ──────────────────────────────────────────────────────────────
  function sensitivity(raw, yearSel) {
    const p = normalize(raw);
    const one = (over, label) => {
      const q = Object.assign({}, p, over);
      const r = runVariant(q, 'A'), s = shares(r, q), Y = r.years[Math.max(1, Math.min(r.years.length, yearSel)) - 1];
      const ref = referenceMonth(q);
      return { label, revenue: Y.gross, op: Y.op, netProfit: Y.netProfit, declared: Y.declared, dps: s.years[Y.y - 1].dpsDeclared, yield: s.yieldOf(s.years[Y.y - 1].dpsDeclared), refYield: ref.yieldPct, need: r.need, payback: s.payback };
    };
    return {
      visits: [one({ zm_navst: p.zm_navst - 20 }, 'Návštěvnost −20 %'), one({}, 'Základ'), one({ zm_navst: p.zm_navst + 20 }, 'Návštěvnost +20 %')],
      rent: [3000, 5500, 8000].map((n) => one({ najem: n }, 'Nájem ' + n.toLocaleString('cs-CZ') + ' Kč')),
      share: [80, 99, 100].map((s) => one({ podil_investoru: s }, 'Podíl investorů ' + s + ' %')),
    };
  }

  // ─── Páka: druhý kiosek financovaný z 70 % bankou, spuštěný na konci roku N ───
  // Firma = kiosek A (emise) + kiosek B (úvěr + vlastní peníze a.s. z nashromážděné hotovosti A).
  // Dividendy se počítají za celou firmu stejnými pravidly jako u jednoho kiosku. Nejde o automatický
  // růst sítě — je to scénář „kdy se vyplatí přidat jeden další kiosek na úvěr“.
  function combinedDividends(p, A, B, s) {
    const T = p.horizont * 12, reserve = p.rezerva;
    const taxDue = {}; // měsíc úhrady → částka
    const addTax = (years, offset) => years.forEach((y) => { const tPay = offset + y.y * 12 + Math.max(1, Math.min(12, Math.round(p.dan_mesic))); taxDue[tPay] = (taxDue[tPay] || 0) + y.tax; });
    addTax(A.years, 0); if (B) addTax(B.years.filter((y) => s + y.y * 12 <= T), s);
    let paidTotal = 0, unpaid = 0, declaredTotal = 0, cumNet = 0, taxPayable = 0, minFree = Infinity, minFreeT = 0;
    const retainedStart = p.pocatecni_nerozdeleny - p.minule_ztraty;
    const paidByYear = new Array(p.horizont).fill(0), declByYear = new Array(p.horizont).fill(0);
    let yNet = 0;
    for (let t = 1; t <= T; t++) {
      const a = A.months[t - 1];
      let pre = a.cash, fund = a.fundTotal, np = a.netProfit, loanActive = false;
      if (B && t >= s) {
        const k = t - s;
        pre += k >= 1 ? B.months[k - 1].cash : B.cash0;
        if (k >= 1) { fund += B.months[k - 1].fundTotal; np += B.months[k - 1].netProfit; loanActive = B.months[k - 1].loanBal > 1e-6; }
        else loanActive = B.loanP > 0;
      }
      // daň: vzniká na konci roku, platí se v měsíci úhrady
      if (t % 12 === 0) { const yy = t / 12; taxPayable += A.years[yy - 1].tax; if (B && t > s && (t - s) % 12 === 0) { const by = B.years[(t - s) / 12 - 1]; if (by) taxPayable += by.tax; } }
      if (taxDue[t]) taxPayable = Math.max(0, taxPayable - taxDue[t]);
      cumNet += np; yNet += np;
      const cash = pre - paidTotal;
      if (unpaid > 0 && t > 12 && (t - 12 - p.div_mesic) % 12 === 0) {
        const pay = Math.min(unpaid, Math.max(0, cash - fund - reserve - taxPayable));
        paidTotal += pay; unpaid -= pay; paidByYear[Math.ceil(t / 12) - 1] += pay;
      }
      const free = pre - paidTotal - fund - reserve - taxPayable - unpaid;
      if (t >= Math.max(1, s) && free < minFree) { minFree = free; minFreeT = t; } // u páky jen od nákupu druhého kiosku
      if (t % 12 === 0) {
        const retained = retainedStart + cumNet - declaredTotal;
        const profitSpace = Math.max(0, p.div_nerozdeleny === 1 ? retained : Math.min(yNet, retained));
        const cashSpace = pre - paidTotal - fund - reserve - taxPayable - unpaid;
        const block = p.banka_omezeni === 1 && loanActive;
        const d = block ? 0 : p.div_koef / 100 * Math.max(0, Math.min(profitSpace, cashSpace));
        declaredTotal += d; unpaid += d; declByYear[t / 12 - 1] = d; yNet = 0;
      }
    }
    return { paidByYear, declByYear, minFree, minFreeT };
  }

  function leverage(raw) {
    const p = normalize(raw);
    const A = simulate(p, { variant: 'A', sources: p.akcie_pocet * p.akcie_cena + p.vklad_zakladatele + p.dalsi_zdroje, dividends: false });
    const B0 = simulate(Object.assign({}, p, { naklady_emise: 0, nezahrnute: 0, start_hotovost: 0 }), { variant: 'B', sources: 0, dividends: false });
    const N = p.akcie_pocet, share = p.podil_investoru / 100, k = Math.max(1, p.kupuji_akcii), price = p.akcie_cena, inv = k * price;
    const metrics = (label, startYear, cd) => {
      const dps = cd.paidByYear.map((x) => (N > 0 ? x * share / N : 0));
      let cum = 0, payback = null; const flows = [-inv];
      dps.forEach((d, i) => { cum += d * k; flows.push(d * k); if (payback === null && cum >= inv - 1e-6) payback = i + 1; });
      const ir = irr(flows);
      return { label, startYear, dps, dpsDecl: cd.declByYear.map((x) => (N > 0 ? x * share / N : 0)), cumPerShare: dps.reduce((s2, d) => s2 + d, 0), payback, irr: ir.ok ? ir.r : null, irrWhy: ir.ok ? null : ir.why, feasible: cd.minFree >= -0.5, minFree: cd.minFree, minFreeT: cd.minFreeT,
        ownFunds: startYear ? -B0.cash0 : 0, freeAtStart: startYear ? null : null };
    };
    const base = metrics('Jen jeden kiosek (bez páky)', 0, combinedDividends(p, A, null, 0));
    const out = [base];
    const maxStart = Math.max(1, Math.min(10, p.horizont - 3));
    for (let y = 1; y <= maxStart; y++) {
      const s = y * 12;
      const freeBefore = A.months[s - 1].cash - A.months[s - 1].fundTotal - p.rezerva; // bez dividend — horní odhad
      const m = metrics('Druhý kiosek na úvěr po ' + y + '. roce', y, combinedDividends(p, A, B0, s));
      m.freeBefore = freeBefore;
      out.push(m);
    }
    const feasible = out.filter((o) => o.startYear && o.feasible);
    const best = feasible.slice().sort((a, b) => (b.cumPerShare - a.cumPerShare))[0] || null;
    return { scenarios: out, base, best, B0, ownFunds: -B0.cash0, loanP: B0.loanP };
  }

  // ─── Síť: celá emise se proinvestuje do kiosků ──────────────────────────────
  // Firma = součet stejných kiosků spuštěných v různých měsících (superpozice měsíčních proudů
  // jednoho kiosku). Daň a dividendy se počítají za celou firmu z jejích souhrnných čísel,
  // takže ztráty nových kiosků se ve stejném roce započtou proti ziskům starších.
  // Strategie: 1 jen akcionáři · 2 banka (banka_pct) · 3 akcionáři + reinvestice volné hotovosti · 4 banka + reinvestice.
  const STRATS = [
    { id: 1, label: 'Jen peníze akcionářů', bank: false, reinvest: false },
    { id: 2, label: 'S bankou (' + 'X' + ' % úvěr)', bank: true, reinvest: false },
    { id: 3, label: 'Jen akcionáři + reinvestice', bank: false, reinvest: true },
    { id: 4, label: 'S bankou + reinvestice', bank: true, reinvest: true },
  ];
  function kioskStreams(p) {
    const p0 = Object.assign({}, p, { naklady_emise: 0, nezahrnute: 0, start_hotovost: 0, rezerva: 0 });
    const E = simulate(p0, { variant: 'A', sources: 0, dividends: false });
    const Bk = simulate(p0, { variant: 'B', sources: 0, dividends: false });
    const own = (S) => Math.max(0, -S.minCash);
    return { E, Bk, ownE: own(E), ownB: own(Bk), loanB: Bk.loanP };
  }
  // Jeden běh sítě. plan = { e: počet kiosků bez úvěru, b: počet s úvěrem } (startovní emise),
  // reinvest = při ročním přiznání dividend z volné hotovosti stavět další kiosky.
  function networkRun(p, K, capital, plan, opts) {
    opts = opts || {};
    const T = p.horizont * 12, pace = Math.max(1, Math.round(p.tempo || 1)), reserve = p.rezerva;
    const dm = Math.max(1, Math.min(12, Math.round(p.dan_mesic)));
    const startsE = new Array(T + 1).fill(0), startsB = new Array(T + 1).fill(0);
    let queue = [];                      // naplánované kiosky čekající na kapacitu: 'e' | 'b'
    let qsrc = [];                       // odkud jsou peníze na vlastní podíl: 'akc' (emise / kola) | 'reinv' (reinvestice)
    const zdroj = { akc: { b: 0, e: 0 }, reinv: { b: 0, e: 0 } }; // postavené kiosky podle zdroje a financování
    for (let i = 0; i < plan.b; i++) { queue.push('b'); qsrc.push('akc'); }
    for (let i = 0; i < plan.e; i++) { queue.push('e'); qsrc.push('akc'); }
    const maxK = p.max_kiosku != null ? p.max_kiosku : Infinity;
    const cap = p.max_uver != null ? p.max_uver : Infinity;
    let built = 0, committed = 0, loanNew = 0;
    queue.forEach((q) => { committed += q === 'b' ? K.ownB : K.ownE; if (q === 'b') loanNew += K.loanB; });
    const schedule = (t) => { let n = 0; while (queue.length && n < pace && built < maxK) { const q = queue.shift(); const zs = qsrc.shift() || 'akc'; zdroj[zs][q]++; if (q === 'b') { startsB[t]++; loanNew -= K.loanB; } else startsE[t]++; committed -= q === 'b' ? K.ownB : K.ownE; built++; n++; } };
    let taxPayable = 0, taxDue = {}, taxPaid = 0, paid = 0, unpaid = 0, declaredTotal = 0, cumNet = 0, yBase = 0, yAcc = 0, yNet = 0;
    const retainedStart = p.pocatecni_nerozdeleny - p.minule_ztraty;
    let minFree = Infinity, minFreeT = 0, maxLoan = 0;
    const years = []; let ya = null;
    const agg = (t) => { // souhrn proudů všech spuštěných kiosků v měsíci t
      const o = { cash: 0, fund: 0, op: 0, dep: 0, depTax: 0, interest: 0, principal: 0, loan: 0, gross: 0, active: 0, repl: 0 };
      for (let s = 0; s <= t; s++) {
        [[startsE[s], K.E], [startsB[s], K.Bk]].forEach(([c, S]) => {
          if (!c) return; const k = t - s;
          o.active += c;
          if (k === 0) { o.cash += c * S.cash0; if (S.loanP) o.loan += c * S.loanP; return; }
          const m = S.months[k - 1]; if (!m) return;
          o.cash += c * m.cashNoTax; o.fund += c * m.fundTotal; o.op += c * m.op; o.dep += c * m.dep; o.depTax += c * m.depTax; o.interest += c * m.interest; o.principal += c * m.principal; o.loan += c * m.loanBal; o.gross += c * m.gross; o.repl += c * m.replCost;
        });
      }
      return o;
    };
    const inj = {}; (opts.injections || []).forEach((x) => { inj[x.t] = (inj[x.t] || 0) + x.amount; });
    let extra = 0;
    const injectAt = (t, amount, a) => { // nové peníze z kola → další kiosky do fronty výstavby
      extra += amount; let avail = amount;
      while (built + queue.length < maxK) {
        const useBank = opts.bank && ((a ? a.loan : 0) + loanNew + K.loanB <= cap);
        const u = useBank ? K.ownB : K.ownE; if (avail < u) break;
        queue.push(useBank ? 'b' : 'e'); qsrc.push('akc'); committed += u; if (useBank) loanNew += K.loanB; avail -= u;
      }
    };
    schedule(0);
    for (let t = 1; t <= T; t++) {
      if (inj[t]) injectAt(t, inj[t], agg(t - 1));
      schedule(t);
      const y = Math.ceil(t / 12);
      if ((t - 1) % 12 === 0) ya = { y, gross: 0, op: 0, dep: 0, interest: 0, principal: 0, tax: 0, netProfit: 0, repl: 0, newKiosks: 0 };
      const a = agg(t);
      maxLoan = Math.max(maxLoan, a.loan);
      const base = a.op - a.depTax - a.interest, acc = a.op - a.dep - a.interest;
      yBase += base; yAcc += acc;
      ya.gross += a.gross; ya.op += a.op; ya.dep += a.dep; ya.interest += a.interest; ya.principal += a.principal; ya.repl += a.repl;
      if (taxDue[t]) { taxPaid += taxDue[t]; taxPayable = Math.max(0, taxPayable - taxDue[t]); }
      let cash = capital + extra + a.cash - taxPaid - paid;
      if (opts.dividends !== false && unpaid > 0 && t > 12 && (t - 12 - p.div_mesic) % 12 === 0) {
        const pay = Math.min(unpaid, Math.max(0, cash - a.fund - reserve - taxPayable - committed));
        paid += pay; unpaid -= pay; cash -= pay;
        ya.paid = (ya.paid || 0) + pay;
      }
      const free = cash - a.fund - reserve - taxPayable - unpaid - committed;
      if (free < minFree) { minFree = free; minFreeT = t; }
      if (t % 12 === 0) {
        const tax = Math.max(0, yBase) * p.dan_pct / 100;
        const net = yAcc - tax;
        taxPayable += tax; taxDue[t + dm] = (taxDue[t + dm] || 0) + tax;
        cumNet += net; ya.tax = tax; ya.netProfit = net;
        let declared = 0;
        if (opts.dividends !== false) {
          const retained = retainedStart + cumNet - declaredTotal;
          const profitSpace = Math.max(0, p.div_nerozdeleny === 1 ? retained : Math.min(net, retained));
          const cashSpace = cash - a.fund - reserve - taxPayable - unpaid - committed;
          const block = p.banka_omezeni === 1 && a.loan > 1e-6;
          // Reinvestice: z volné hotovosti nad rámec dividendy postavit další kiosky
          declared = block ? 0 : p.div_koef / 100 * Math.max(0, Math.min(profitSpace, cashSpace));
          declaredTotal += declared; unpaid += declared;
          if (opts.reinvest) {
            let avail = cashSpace - declared;
            const bankOk = opts.bank && (a.loan + loanNew + K.loanB <= cap);
            const unit = bankOk ? K.ownB : K.ownE;
            // jen tolik, kolik se stihne postavit do roka (jinak by peníze čekaly a brzdily dividendy)
            while (avail >= unit && built + queue.length < maxK && queue.length < pace * 12) {
              const useBank = opts.bank && (a.loan + loanNew + K.loanB <= cap);
              const u = useBank ? K.ownB : K.ownE;
              if (avail < u) break;
              queue.push(useBank ? 'b' : 'e'); qsrc.push('reinv'); committed += u; if (useBank) loanNew += K.loanB; avail -= u; ya.newKiosks++;
            }
          }
        }
        years.push(Object.assign(ya, { zdroj: JSON.parse(JSON.stringify(zdroj)), injected: extra, declared, active: a.active, loanBal: a.loan, fund: a.fund, cash, free: cash - a.fund - reserve - taxPayable - unpaid - committed, paid: ya.paid || 0 }));
        yBase = 0; yAcc = 0;
      }
    }
    return { years, minFree, minFreeT, maxLoan, built, plan };
  }
  // Startovní plán: kolik kiosků (a s jakým financováním) emise unese, aby hotovost nikdy neklesla pod rezervu
  function planFor(p, K, capital, bank) {
    const cap = p.max_uver != null ? p.max_uver : Infinity, maxK = p.max_kiosku != null ? p.max_kiosku : Infinity;
    let b = 0, e = 0;
    if (bank) { b = Math.floor(capital / Math.max(1, K.ownB)); if (K.loanB > 0) b = Math.min(b, Math.floor(cap / K.loanB)); }
    b = Math.min(b, maxK);
    e = Math.min(Math.floor(Math.max(0, capital - b * K.ownB) / Math.max(1, K.ownE)), Math.max(0, maxK - b));
    // ověření a případné snížení (rozjezd a překryv výstavby)
    const ok = (n) => { const bb = Math.min(b, n), ee = n - bb; return networkRun(p, K, capital, { b: bb, e: ee }, { dividends: false }).minFree >= -0.5; };
    let n = b + e;
    if (n > 0 && !ok(n)) { let lo = 0, hi = n; while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (ok(mid)) lo = mid; else hi = mid; } n = lo; } // binárně: kolik kiosků emise skutečně unese
    const bb = Math.min(b, n);
    return { b: bb, e: n - bb };
  }
  function network(raw) {
    const p = normalize(raw), K = kioskStreams(p);
    const capital = p.akcie_pocet * p.akcie_cena + p.vklad_zakladatele + p.dalsi_zdroje - p.naklady_emise - p.nezahrnute - p.start_hotovost;
    const N = p.akcie_pocet, share = p.podil_investoru / 100, price = p.akcie_cena;
    const k = Math.max(1, p.kupuji_akcii), inv = k * price;
    const res = STRATS.map((st) => {
      const plan = planFor(p, K, capital, st.bank);
      const r = networkRun(p, K, capital, plan, { bank: st.bank, reinvest: st.reinvest });
      const dpsDecl = r.years.map((y) => (N > 0 ? y.declared * share / N : 0));
      const dpsPaid = r.years.map((y) => (N > 0 ? y.paid * share / N : 0));
      let cum = 0, payback = null; const flows = [-inv];
      dpsPaid.forEach((d, i) => { cum += d * k; flows.push(d * k); if (payback === null && cum >= inv - 1e-6) payback = i + 1; });
      const ir = irr(flows);
      const avg25 = dpsDecl.slice(1, 5).reduce((s2, d) => s2 + d, 0) / Math.max(1, Math.min(4, dpsDecl.length - 1));
      return { id: st.id, label: st.bank ? 'S bankou (' + p.banka_pct + ' % úvěr)' + (st.reinvest ? ' + reinvestice' : '') : st.label, bank: st.bank, reinvest: st.reinvest,
        plan, startKiosks: plan.b + plan.e, endKiosks: r.years.length ? r.years[r.years.length - 1].active : 0, years: r.years, dpsDecl, dpsPaid,
        cumPerShare: dpsPaid.reduce((s2, d) => s2 + d, 0), payback, irr: ir.ok ? ir.r : null, irrWhy: ir.ok ? null : ir.why, avgYield25: price > 0 ? avg25 / price * 100 : null,
        yield1: price > 0 ? dpsDecl[0] / price * 100 : null, maxLoan: r.maxLoan, minFree: r.minFree, unused: Math.max(0, capital - plan.b * K.ownB - plan.e * K.ownE) };
    });
    const best = res.slice().sort((a, b) => (b.cumPerShare - a.cumPerShare))[0];
    const chosen = p.strategie >= 1 && p.strategie <= 4 ? res[p.strategie - 1] : best;
    return { capital, K: { ownE: K.ownE, ownB: K.ownB, loanB: K.loanB }, strategies: res, best, chosen, auto: !(p.strategie >= 1 && p.strategie <= 4) };
  }

  // ─── Plán kol až po vstup na burzu ─────────────────────────────────────────
  // Zakladatelské akcie: hlasovací právo, bez dividend (celý dividendový fond patří investorským akciím).
  // Kolo 1 = emise ze vstupů (akcie_pocet × akcie_cena). Kolo 2 a IPO: peníze se proinvestují do dalších
  // kiosků zvolenou strategií; cena akcie = (EBITDA posledních 12 m × násobek − úvěry + hotovost)
  // / dosavadní investorské akcie × (1 − sleva). Jde o modelové ocenění, ne tržní cenu.
  function roundsPlan(raw, NWin) {
    const p = normalize(raw), K = kioskStreams(p);
    const NW = NWin || network(p), st = NW.chosen;
    const founders = p.zakl_ks * p.zakl_cena;
    const capital0 = p.akcie_pocet * p.akcie_cena + founders + p.dalsi_zdroje - p.naklady_emise - p.nezahrnute - p.start_hotovost;
    const H = p.horizont;
    const r2y = Math.round(p.k2_rok), ipoY = Math.round(p.ipo_rok);
    const injections = [];
    if (r2y >= 1 && r2y < H && p.k2_castka > 0) injections.push({ t: r2y * 12, amount: p.k2_castka });
    if (ipoY >= 1 && ipoY < H && p.ipo_castka > 0) injections.push({ t: ipoY * 12, amount: p.ipo_castka });
    const plan = planFor(p, K, capital0, st.bank);
    const run = networkRun(p, K, capital0, plan, { bank: st.bank, reinvest: st.reinvest, injections });
    const nom1 = p.akcie_jmenovita;
    const rounds = [
      { key: 'zakl', name: 'Zakladatelé', year: 0, shares: p.zakl_ks, price: p.zakl_cena, raised: founders, voting: true, dividends: false },
      { key: 'k1', name: '1. kolo — investoři', year: 0, shares: p.akcie_pocet, price: p.akcie_cena, raised: p.akcie_pocet * p.akcie_cena, nominal: nom1, voting: false, dividends: true },
    ];
    let invShares = p.akcie_pocet;
    const priceAt = (y, mult, disc) => {
      const Y = run.years[y - 1]; if (!Y) return null;
      const equity = Y.op * mult - Y.loanBal + Y.cash;
      return { ebitda: Y.op, debt: Y.loanBal, cash: Y.cash, equity, perShare: invShares > 0 ? equity / invShares : null, price: invShares > 0 ? Math.max(0, equity / invShares * (1 - disc / 100)) : null, kiosks: Y.active };
    };
    [[r2y, p.k2_castka, p.k2_nasobek, p.k2_sleva, 'k2', '2. kolo — růst'], [ipoY, p.ipo_castka, p.ipo_nasobek, p.ipo_sleva, 'ipo', 'Vstup na burzu (IPO)']].forEach(([y, amt, mult, disc, key, name]) => {
      if (!(y >= 1 && y < H && amt > 0)) return;
      const v = priceAt(y, mult, disc);
      if (!v || !(v.price > 0)) { rounds.push({ key, name, year: y, error: 'Ocenění vychází nulové nebo záporné — kolo za těchto podmínek nedává smysl.' }); return; }
      const sh = Math.round(amt / v.price);
      rounds.push({ key, name, year: y, shares: sh, price: v.price, raised: sh * v.price, preMoney: v.equity, postMoney: v.equity + sh * v.price, ebitda: v.ebitda, debt: v.debt, cash: v.cash, kiosks: v.kiosks, mult, disc, voting: false, dividends: true, sharesBefore: invShares });
      invShares += sh;
    });
    // investorské akcie v čase (kolo platí od měsíce po svém konci roku)
    const sharesInYear = (y) => rounds.filter((r) => r.dividends && !r.error && r.year < y + 0 || (r.dividends && r.year === 0)).reduce((s2, r) => s2 + (r.shares || 0), 0);
    const sharesAt = (y) => rounds.filter((r) => r.dividends && !r.error && (r.year === 0 || r.year < y)).reduce((s2, r) => s2 + r.shares, 0);
    const years = run.years.map((Y) => {
      const shDecl = sharesAt(Y.y + 1) - rounds.filter((r) => r.dividends && !r.error && r.year === Y.y).reduce((s2, r) => s2 + r.shares, 0); // přiznání na konci roku Y = akcie platné v roce Y
      const shPaid = sharesAt(Y.y);
      return Object.assign({}, Y, { invShares: shDecl, dpsDecl: shDecl > 0 ? Y.declared / shDecl : 0, dpsPaid: shPaid > 0 ? Y.paid / shPaid : 0 });
    });
    // Investor 1. kola: dividendy + hodnota akcie
    const ipo = rounds.find((r) => r.key === 'ipo' && !r.error), k2 = rounds.find((r) => r.key === 'k2' && !r.error);
    const p1 = p.akcie_cena;
    const flowsHold = [-p1].concat(years.map((y) => y.dpsPaid));
    let flowsIpo = null, cumToIpo = null;
    if (ipo) { flowsIpo = [-p1].concat(years.slice(0, ipo.year).map((y) => y.dpsPaid)); flowsIpo[ipo.year] += ipo.price; cumToIpo = years.slice(0, ipo.year).reduce((s2, y) => s2 + y.dpsPaid, 0); }
    const irrHold = irr(flowsHold), irrIpo = flowsIpo ? irr(flowsIpo) : null;
    const totalShares = p.zakl_ks + invShares;
    return {
      strategy: st, rounds, years, invShares, totalShares, founders, capital0,
      foundersVoting: p.zakl_ks > 0 ? 100 : 0,
      nominalK1: nom1 != null ? p.akcie_pocet * nom1 : null, agioK1: nom1 != null ? p.akcie_pocet * (p.akcie_cena - nom1) : null,
      investor1: { price: p1, cumDiv: years.reduce((s2, y) => s2 + y.dpsPaid, 0), ipoPrice: ipo ? ipo.price : null, k2Price: k2 ? k2.price : null, cumToIpo, multipleAtIpo: ipo ? (cumToIpo + ipo.price) / p1 : null,
        irrHold: irrHold.ok ? irrHold.r : null, irrIpo: irrIpo && irrIpo.ok ? irrIpo.r : null, yieldAtIpoPrice: ipo && years[ipo.year] ? years[ipo.year].dpsDecl / ipo.price * 100 : null },
    };
  }

  // ─── Metriky investora z plánu kol (celá emise → síť) ─────────────────────
  function planMetrics(P, p) {
    const price = p.akcie_cena, k = Math.max(1, p.kupuji_akcii), inv = k * price;
    const dps = P.years.map((y) => y.dpsDecl), paid = P.years.map((y) => y.dpsPaid);
    let cum = 0, payback = null; const flows = [-inv];
    paid.forEach((d, i) => { cum += d * k; flows.push(d * k); if (payback === null && cum >= inv - 1e-6) payback = i + 1; });
    const ir = irr(flows);
    const avg = (a, b) => { const x = dps.slice(a - 1, b); return x.length ? x.reduce((s2, d) => s2 + d, 0) / x.length : 0; };
    return { dps, paid, payback, irr: ir.ok ? ir.r : null, irrWhy: ir.ok ? null : ir.why, cumPerShare: paid.reduce((s2, d) => s2 + d, 0), avg25: avg(2, 5), avg15: avg(1, 5), avg110: avg(1, 10),
      yield25: price > 0 ? avg(2, 5) / price * 100 : null, yield1: price > 0 ? dps[0] / price * 100 : null, irrIpo: P.investor1.irrIpo, ipoPrice: P.investor1.ipoPrice };
  }
  // Citlivost celé firmy (emise → síť → kola): návštěvnost ±20 %, nájem 3 000 / 5 500 / 8 000
  function sensitivityNet(raw) {
    const p = normalize(raw);
    const one = (over, label) => { const q = Object.assign({}, p, over); const P = roundsPlan(q); const m = planMetrics(P, q); const y5 = P.years[Math.min(4, P.years.length - 1)];
      return { label, strategy: P.strategy.label, kiosks: P.strategy.startKiosks, kiosksEnd: P.years[P.years.length - 1].active, profit5: y5.netProfit, yield1: m.yield1, yield25: m.yield25, cum: m.cumPerShare, payback: m.payback, irr: m.irr, irrIpo: m.irrIpo, ipoPrice: m.ipoPrice }; };
    return {
      visits: [one({ zm_navst: p.zm_navst - 20 }, 'Návštěvnost −20 %'), one({}, 'Základ'), one({ zm_navst: p.zm_navst + 20 }, 'Návštěvnost +20 %')],
      rent: [3000, 5500, 8000].map((n) => one({ najem: n }, 'Nájem ' + n.toLocaleString('cs-CZ') + ' Kč')),
    };
  }
  // Optimalizace načasování kol: projde roky 2. kola a IPO a seřadí podle IRR investora 1. kola (prodej v IPO)
  function optimizeRounds(raw) {
    const p = normalize(raw), H = p.horizont, NW = network(p), out = [];
    for (let k2 = 2; k2 <= Math.min(6, H - 3); k2++) {
      for (let ipo = k2 + 2; ipo <= Math.min(10, H - 2); ipo++) {
        const q = Object.assign({}, p, { k2_rok: k2, ipo_rok: ipo });
        const P = roundsPlan(q, NW), m = planMetrics(P, q);
        if (m.irrIpo == null) continue;
        out.push({ k2_rok: k2, ipo_rok: ipo, irrIpo: m.irrIpo, multiple: P.investor1.multipleAtIpo, ipoPrice: P.investor1.ipoPrice, k2Price: P.investor1.k2Price, irrHold: P.investor1.irrHold, cum: m.cumPerShare });
      }
    }
    out.sort((a, b) => b.irrIpo - a.irrIpo);
    return { best: out[0] || null, list: out };
  }

  const api = { INPUTS, defaults, normalize, derived, rampFactor, annuity, loanSchedule, referenceMonth, simulate, runVariant, shares, irr, sensitivity, leverage, network, networkRun, kioskStreams, roundsPlan, planMetrics, sensitivityNet, optimizeRounds };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AkcModel = api;
})(typeof window !== 'undefined' ? window : globalThis);
