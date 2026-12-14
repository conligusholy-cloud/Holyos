// HolyOS — Kde pereme (kdepereme.cz): obsah veřejného webu pro zákazníky prádlomatů.
//
// Web běží jako samostatná aplikace (apps/kdepereme, vlastní Railway služba a doména)
// a vlastní databázi nemá — obsah si bere odsud. Dva routery:
//   adminRouter   /api/kdepereme      — modul v HolyOS (přihlášený člověk, cookie/JWT)
//   serviceRouter /api/auth/kp        — server webu, servisní JWT podepsaný KP_SSO_SECRET
//
// Všechno leží v jediném AppSetting `kdepereme_obsah` (JSON). Žádná migrace, žádná
// nová tabulka: obsahu je málo, mění se ručně a zálohuje se s ostatním nastavením.
'use strict';
const express = require('express');
const jwt = require('jsonwebtoken');
const settings = require('../services/settings');
const { requireAuth } = require('../middleware/auth');

const KEY = 'kdepereme_obsah';

// ── Výchozí obsah ─────────────────────────────────────────────────────────
// Přepsané ze současné kdepereme.cz, aby nový web nebyl po nasazení prázdný.
// Provozovny se sem nedoplňují — ty se naplní v modulu (ručně nebo hromadným vložením).
const VYCHOZI = {
  texty: {
    hero_nadpis: 'Čistota na dosah',
    hero_podnadpis: 'V našich prádlomatech je praní hračka. Čisté a voňavé prádlo už za 30 minut.',
    hero_poznamka: 'Samoobslužné prádelny otevřené nonstop. Vyperete i to, co se doma do pračky nevejde.',
  },
  prednosti: [
    { nadpis: 'Provoz 24/7', text: 'Prádelny jsou samoobslužné a naše podpora je vám k dispozici nepřetržitě.' },
    { nadpis: 'Vlastní prací prostředky', text: 'Používáme prostředky, které jsme vyvinuli na základě vlastních zkušeností. Jejich cena je v ceně praní.' },
    { nadpis: 'Jsme na 110+ místech', text: 'Síť prádelen každý den roste. Sledujte, jestli už jsme nablízku i vám.' },
  ],
  kroky: [
    { cislo: '01', nadpis: 'Bezpečnost a čistota', text: 'Prádlo je po celou dobu praní uzamčeno v pračce až do vašeho příchodu. Prádlomaty mají automatický čisticí program.' },
    { cislo: '02', nadpis: 'Platba a ovládání', text: 'Nejnovější modely používají technologii one-touch — ovládání je jednoduché a rychlé. Platit lze vždy kartou, v některých kioscích i hotovostí.' },
    { cislo: '03', nadpis: 'Podpora', text: 'Pokud si nevíte s praním rady, stačí zavolat na linku podpory. Je vám k dispozici 24/7 a vyřeší s vámi vše na dálku.' },
  ],
  cisla: [
    { hodnota: '18', jednotka: 'kg', popis: 'Vyperete až 18 kg prádla na jedno praní. Nejmodernější kiosky mají velkou pračku i sušičku.' },
    { hodnota: '30', jednotka: 'min', popis: 'Zabere vyprání velké pračky. Dojděte si v klidu nakoupit — až bude prádlo hotové, pošleme vám SMS.' },
  ],
  cenik: [
    { cena: '200', mena: 'Kč', nazev: 'Pračka 8 kg', dodatek: '+ 30 Kč aviváž', polozky: ['Plyšáci', 'Povlečení', 'Velké prádlo'] },
    { cena: '300', mena: 'Kč', nazev: 'Pračka 18 kg', dodatek: '+ 50 Kč aviváž', polozky: ['Peřiny', 'Plyšáci', 'Povlečení', 'Velké prádlo'] },
    { cena: '50', mena: 'Kč', nazev: 'Sušička 18 kg, 15 minut', dodatek: '', polozky: ['Peřiny', 'Plyšáci', 'Povlečení', 'Velké prádlo'] },
  ],
  faq: [
    { otazka: 'Musím používat vlastní prací prostředky při praní v Prádlomatu?', odpoved: 'Ne, naše zařízení automaticky dávkují prací prostředky, jejichž cena je zahrnuta v ceně služby.' },
    { otazka: 'Jak připravit své věci k praní?', odpoved: 'Příprava se prakticky neliší od domácího praní. Vyprázdněte kapsy, obraťte oblečení naruby, zapněte zipy, knoflíky, háčky a suché zipy. Pozor: silně znečištěné věci (bláto, hlína, lepidlo, sádra) nejdřív očistěte a vyklepejte, teprve potom je vložte do Prádlomatu.' },
    { otazka: 'Jak dlouho trvá praní?', odpoved: 'Záleží na velikosti pračky a teplotě praní. Průměrně 30–40 minut.' },
    { otazka: 'Mohu rychle vyprat své věci volbou programu „Osvěžení"?', odpoved: 'Bohužel ne. Program „Osvěžení" sice trvá velmi krátce, ale slouží k vyčištění bubnu pračky před vložením prádla. Není povinný a pro rychlé praní se nehodí.' },
    { otazka: 'Jak zaplatit za praní?', odpoved: 'Zaplatit lze kartou, v některých kioscích i hotově — po výběru pračky a teploty praní. Obrazovka Prádlomatu a hlasové pokyny vás platbou provedou. Pozor: Prádlomat nevrací drobné.' },
    { otazka: 'Funguje infolinka 24 hodin denně?', odpoved: 'Ano. Může se ale stát, že kvůli obsazeným linkám bude spojení chvíli trvat. V tom případě nám pošlete SMS s tím, co potřebujete — zavoláme zpět.' },
    { otazka: 'Mohu dát do velké pračky několik přikrývek najednou?', odpoved: 'Bez problémů. Přikrývky neváží tolik, ale zaberou hodně místa — na skleněných dvířkách každé pračky je proto vyznačeno maximální množství, které do bubnu patří, aby praní, máchání i odstřeďování dopadlo nejlépe.' },
  ],
  recenze: [
    { text: 'Vyprání dočista za 40 min a usušeno za dalších 30. Pecka. Navíc tu i vyperu deku, která se mi doma nevejde do pračky na 9 kg. Super služba.', autor: 'Matěj', zdroj: 'Google' },
    { text: 'Skvělá věc, jednoduchá obsluha.', autor: 'Robert', zdroj: 'Google' },
    { text: 'Perfektní na deky, peřiny a polštáře — prostě objemné prádlo.', autor: 'Jan', zdroj: 'Google' },
  ],
  kontakt: {
    linka: '+420 792 319 961',
    email: '',
    provozovatel: 'Best Series s.r.o.',
    adresa: 'Zámostní 1155/27, Slezská Ostrava, 710 00 Ostrava',
    ico: '05643724',
    facebook: 'https://www.facebook.com/bestseriescz',
    linkedin: 'https://cz.linkedin.com/company/bestseriessro',
    youtube: 'https://www.youtube.com/watch?v=9o5hRKRXC1w',
    spoluprace_url: 'https://www.laundromats.eu',
  },
  provozovny: [],
};

// ── Načtení a uložení ─────────────────────────────────────────────────────
const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const cislo = (v) => { const x = parseFloat(String(v == null ? '' : v).replace(',', '.')); return Number.isFinite(x) ? x : null; };
const pole = (v) => (Array.isArray(v) ? v : []);

async function nacti() {
  const v = await settings.getSetting(KEY, { type: 'json', defaultValue: null }).catch(() => null);
  if (!v || typeof v !== 'object') return JSON.parse(JSON.stringify(VYCHOZI));
  // Chybějící sekce doplníme z výchozího obsahu — starší uložený dokument tak
  // po přidání nové sekce nezůstane poloprázdný.
  const out = JSON.parse(JSON.stringify(VYCHOZI));
  Object.keys(out).forEach((k) => { if (v[k] != null) out[k] = v[k]; });
  out.kontakt = Object.assign({}, VYCHOZI.kontakt, v.kontakt || {});
  out.texty = Object.assign({}, VYCHOZI.texty, v.texty || {});
  // oprava starého údaje: kapacita velké pračky je 18 kg (dřív uloženo 20 kg)
  (out.cisla || []).forEach((c) => { if (c && String(c.hodnota) === '20' && c.jednotka === 'kg') { c.hodnota = '18'; c.popis = String(c.popis || '').replace(/20\s*kg/g, '18 kg'); } });
  return out;
}

function ocisti(vstup) {
  const b = vstup && typeof vstup === 'object' ? vstup : {};
  return {
    texty: {
      hero_nadpis: s(b.texty && b.texty.hero_nadpis, 120) || VYCHOZI.texty.hero_nadpis,
      hero_podnadpis: s(b.texty && b.texty.hero_podnadpis, 400),
      hero_poznamka: s(b.texty && b.texty.hero_poznamka, 400),
    },
    prednosti: pole(b.prednosti).slice(0, 8).map((x) => ({ nadpis: s(x.nadpis, 80), text: s(x.text, 400) })).filter((x) => x.nadpis),
    kroky: pole(b.kroky).slice(0, 8).map((x) => ({ cislo: s(x.cislo, 4), nadpis: s(x.nadpis, 80), text: s(x.text, 500) })).filter((x) => x.nadpis),
    cisla: pole(b.cisla).slice(0, 4).map((x) => ({ hodnota: s(x.hodnota, 10), jednotka: s(x.jednotka, 12), popis: s(x.popis, 400) })).filter((x) => x.hodnota),
    cenik: pole(b.cenik).slice(0, 12).map((x) => ({
      cena: s(x.cena, 12), mena: s(x.mena, 6) || 'Kč', nazev: s(x.nazev, 120), dodatek: s(x.dodatek, 120),
      polozky: pole(x.polozky).slice(0, 10).map((p) => s(p, 60)).filter(Boolean),
    })).filter((x) => x.nazev),
    faq: pole(b.faq).slice(0, 40).map((x) => ({ otazka: s(x.otazka, 300), odpoved: s(x.odpoved, 2000) })).filter((x) => x.otazka && x.odpoved),
    recenze: pole(b.recenze).slice(0, 20).map((x) => ({ text: s(x.text, 600), autor: s(x.autor, 60), zdroj: s(x.zdroj, 40) })).filter((x) => x.text),
    kontakt: {
      linka: s(b.kontakt && b.kontakt.linka, 40), email: s(b.kontakt && b.kontakt.email, 120),
      provozovatel: s(b.kontakt && b.kontakt.provozovatel, 160), adresa: s(b.kontakt && b.kontakt.adresa, 300),
      ico: s(b.kontakt && b.kontakt.ico, 20),
      facebook: s(b.kontakt && b.kontakt.facebook, 300), linkedin: s(b.kontakt && b.kontakt.linkedin, 300),
      youtube: s(b.kontakt && b.kontakt.youtube, 300), spoluprace_url: s(b.kontakt && b.kontakt.spoluprace_url, 300),
    },
    provozovny: pole(b.provozovny).slice(0, 1000).map((x, i) => ({
      id: s(x.id, 40) || ('p' + Date.now().toString(36) + i),
      nazev: s(x.nazev, 160), adresa: s(x.adresa, 300), mesto: s(x.mesto, 120), kraj: s(x.kraj, 120),
      lat: cislo(x.lat), lng: cislo(x.lng), kod: s(x.kod, 40), u: s(x.u, 80),
      otevreno: s(x.otevreno, 120), poznamka: s(x.poznamka, 300),
      verejne: x.verejne !== false,
      ...(x.geo_nenalezeno && (x.lat == null || x.lng == null) ? { geo_nenalezeno: true } : {}),
    })).filter((x) => x.nazev),
  };
}

const uloz = (obsah, userId) => settings.setSetting(KEY, obsah, {
  type: 'json', scope: 'kdepereme', userId,
  description: 'Kde pereme (kdepereme.cz) — obsah veřejného webu: provozovny, ceník, FAQ, texty',
});

// Co vidí veřejný web: jen zveřejněné provozovny a bez interních poznámek.
function proWeb(o) {
  const out = JSON.parse(JSON.stringify(o));
  out.provozovny = (o.provozovny || [])
    .filter((p) => p.verejne !== false && p.nazev)
    .map((p) => ({ id: p.id, nazev: p.nazev, adresa: p.adresa, mesto: p.mesto, kraj: p.kraj, lat: p.lat, lng: p.lng, otevreno: p.otevreno, u: p.u || '' }));
  return out;
}

// ── Administrace (modul v HolyOS) ─────────────────────────────────────────
const adminRouter = express.Router();
adminRouter.use(express.json({ limit: '2mb' }));
adminRouter.use(requireAuth);

adminRouter.get('/obsah', async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ obsah: await nacti() }); } catch (e) { next(e); }
});

adminRouter.put('/obsah', async (req, res, next) => {
  try {
    const obsah = ocisti(req.body && req.body.obsah);
    await uloz(obsah, req.user && req.user.id);
    res.json({ ok: true, obsah });
  } catch (e) { next(e); }
});

// POST /provozovny/import — hromadné vložení ze seznamu.
// Formát řádku: Název;Adresa;Město;lat;lng   (lat/lng nepovinné)
// Oddělovač středník nebo tabulátor. `nahradit` smaže dosavadní seznam.
adminRouter.post('/provozovny/import', async (req, res, next) => {
  try {
    const text = String((req.body && req.body.text) || '');
    const nahradit = !!(req.body && req.body.nahradit);
    const radky = text.split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
    const nove = [];
    radky.forEach((r, i) => {
      const c = r.split(/[;\t]/).map((x) => x.trim());
      if (!c[0]) return;
      nove.push({
        id: 'p' + Date.now().toString(36) + i, nazev: s(c[0], 160), adresa: s(c[1], 300), mesto: s(c[2], 120),
        kraj: '', lat: cislo(c[3]), lng: cislo(c[4]), kod: '', otevreno: '', poznamka: '', verejne: true,
      });
    });
    const o = await nacti();
    o.provozovny = nahradit ? nove : (o.provozovny || []).concat(nove);
    const ocistene = ocisti(o);
    await uloz(ocistene, req.user && req.user.id);
    res.json({ ok: true, pridano: nove.length, celkem: ocistene.provozovny.length, obsah: ocistene });
  } catch (e) { next(e); }
});

// POST /provozovny/z-compoundingu — doplní provozovny ze seznamu strojů v Compoundingu (všechny země).
// Lokalita „Město, ulice č., PSČ“ → město + adresa. Stroje, které už v seznamu jsou (podle kódu),
// se nemění — ruční úpravy zůstanou. `nahradit` smaže dosavadní seznam.
// Doplní provozovny ze seznamu strojů v Compoundingu (všechny země). Stroje, které už v seznamu
// jsou (podle kódu), se nemění — ruční úpravy zůstanou. `nahradit` smaže dosavadní seznam.
// „U čeho stojí" — obchod / čerpačka podle názvu v lokalitě z Compoundingu (jen návrh; v modulu jde přepsat)
const OBCHODY = [['TESCO', 'Tesco'], ['KAUFLAND', 'Kaufland'], ['LIDL', 'Lidl'], ['ALBERT', 'Albert'], ['BILLA', 'Billa'], ['PENNY', 'Penny'], ['GLOBUS', 'Globus'],
  ['NORMA', 'Norma'], ['COOP', 'COOP'], ['HORNBACH', 'Hornbach'], ['OBI', 'OBI'], ['BAUMAX', 'Baumax'], ['ORLEN', 'ORLEN'], ['BENZINA', 'Benzina'], ['OMV', 'OMV'],
  ['MOL', 'MOL'], ['SHELL', 'Shell'], ['EUROOIL', 'EuroOil'], ['ROBINOIL', 'Robin Oil'], ['MAKRO', 'Makro'], ['JIP', 'JIP'], ['KEMP', 'kemp'], ['CAMP', 'kemp'],
  ['MARINA', 'marina'], ['NÁDRAŽÍ', 'nádraží'], ['NADRAZI', 'nádraží']];
function uCeho(t) {
  const T = String(t || '').toUpperCase();
  const nal = OBCHODY.filter(([k]) => new RegExp('(^|[^A-ZÁ-Ž])' + k + '([^A-ZÁ-Ž]|$)').test(T)).map(([, v]) => v);
  return Array.from(new Set(nal)).join(', ');
}

async function zCompoundingu({ nahradit = false, userId = null } = {}) {
  const list = (await require('../services/compounder/kiosk-visits').kioskList()).filter((k) => k.label);
  if (!list.length) return { pridano: 0, preskoceno: 0, prazdne: true };
  const o = await nacti();
  const dosud = nahradit ? [] : (o.provozovny || []);
  const maKod = new Set(dosud.map((p) => p.kod).filter(Boolean));
  const nove = [];
  list.sort((a, b) => a.label.localeCompare(b.label, 'cs')).forEach((k, i) => {
    if (maKod.has(k.code)) return;
    const casti = k.label.split(',').map((x) => x.trim()).filter(Boolean);
    const mesto = casti.length > 1 ? casti[0] : '';
    const adresa = casti.length > 1 ? casti.slice(1).join(', ') : k.label;
    nove.push({ id: 'p' + Date.now().toString(36) + i, nazev: s(casti.slice(0, 2).join(', '), 160), adresa: s(adresa, 300), mesto: s(mesto, 120),
      kraj: '', lat: null, lng: null, kod: s(k.code, 40), otevreno: '', poznamka: k.country && k.country !== 'CZ' ? k.country : '',
      u: s(uCeho(k.label), 80),
      verejne: k.label.trim() !== k.code }); // stroj bez adresy (lokalita = kód) na web nepouštět
  });
  // stávajícím provozovnám bez „u čeho" ho zkusit doplnit z lokality (ruční hodnoty se nepřepisují)
  let doplneno = 0;
  const lab = new Map(list.map((k) => [k.code, k.label]));
  dosud.forEach((p) => { if (!p.u && p.kod && lab.has(p.kod)) { const u = uCeho(lab.get(p.kod)); if (u) { p.u = u; doplneno++; } } });
  if (!nove.length && !nahradit && !doplneno) return { pridano: 0, preskoceno: list.length, celkem: dosud.length, obsah: ocisti(o) };
  o.provozovny = dosud.concat(nove);
  const ocistene = ocisti(o);
  await uloz(ocistene, userId);
  return { pridano: nove.length, preskoceno: list.length - nove.length, celkem: ocistene.provozovny.length, obsah: ocistene };
}
adminRouter.post('/provozovny/z-compoundingu', async (req, res, next) => {
  try {
    const r = await zCompoundingu({ nahradit: !!(req.body && req.body.nahradit), userId: req.user && req.user.id });
    if (r.prazdne) return res.status(400).json({ error: 'Seznam strojů z Compoundingu je zatím prázdný — zkus to za pár minut (data se načítají ze SIS).' });
    res.json(Object.assign({ ok: true }, r));
  } catch (e) { next(e); }
});

// POST /provozovny/geokodovat — doplní souřadnice provozovnám, které je nemají (OpenStreetMap Nominatim,
// max. 1 dotaz za sekundu). Zpracuje dávku `limit` (výchozí 20) a vrátí, kolik zbývá — modul volá opakovaně.
const geoCekej = (ms) => new Promise((r) => setTimeout(r, ms));
async function geokoduj(q, zeme) {
  const u = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=cs&countrycodes=' + (zeme || 'cz,sk,pl,ie') + '&q=' + encodeURIComponent(q);
  const r = await fetch(u, { headers: { 'User-Agent': 'HolyOS kdepereme.cz (geokódování provozoven)' }, signal: AbortSignal.timeout(10000) });
  const j = await r.json();
  return Array.isArray(j) && j[0] ? { lat: Number(j[0].lat), lng: Number(j[0].lon) } : null;
}
async function geokodujDavku(limit, userId) {
  const o = await nacti();
  const chybi = (o.provozovny || []).filter((p) => (p.lat == null || p.lng == null) && !p.geo_nenalezeno && p.mesto);
  let hotovo = 0, nenalezeno = 0;
  for (const p of chybi.slice(0, limit)) {
    const zeme = ({ PL: 'pl', SK: 'sk', IE: 'ie' })[String(p.poznamka || '').trim()] || 'cz,sk,pl,ie';
    const ulice = String(p.adresa || '').replace(/\./g, ',');
    const pokusy = [[ulice, p.mesto].filter(Boolean).join(', '), p.mesto].filter((x, i, a) => x && a.indexOf(x) === i);
    let g = null;
    for (const q of pokusy) { g = await geokoduj(q, zeme).catch(() => null); await geoCekej(1100); if (g) break; }
    if (g) { p.lat = g.lat; p.lng = g.lng; hotovo++; } else { p.geo_nenalezeno = true; nenalezeno++; }
  }
  const ocistene = ocisti(o);
  if (hotovo || nenalezeno) await uloz(ocistene, userId || null);
  const zbyva = ocistene.provozovny.filter((p) => (p.lat == null || p.lng == null) && !p.geo_nenalezeno && p.mesto).length;
  return { hotovo, nenalezeno, zbyva, obsah: ocistene };
}
adminRouter.post('/provozovny/geokodovat', async (req, res, next) => {
  try {
    const limit = Math.min(40, Math.max(1, Number(req.body && req.body.limit) || 20));
    res.json(Object.assign({ ok: true }, await geokodujDavku(limit, req.user && req.user.id)));
  } catch (e) { next(e); }
});

// Automaticky každých 15 minut: nové stroje z Compoundingu → provozovny, chybějícím doplnit souřadnice.
// Web pak má polohy hned (bere je z HolyOS), nemusí nic dohledávat sám. Vypnutí: KP_SYNC_MIN=0
let kpTimer = null, kpBezi = false;
async function synchronizuj() {
  if (kpBezi) return; kpBezi = true;
  try {
    const r = await zCompoundingu().catch((e) => { console.warn('[kdepereme] Compounding:', e.message); return null; });
    for (let kolo = 0; kolo < 10; kolo++) {
      const g = await geokodujDavku(15).catch((e) => { console.warn('[kdepereme] souřadnice:', e.message); return null; });
      if (!g || !g.zbyva || !(g.hotovo || g.nenalezeno)) break;
    }
    if (r && r.pridano) console.log('[kdepereme] nové provozovny z Compoundingu:', r.pridano);
  } finally { kpBezi = false; }
}
// Jednorázové doplnění obsahu (každá položka jen jednou — když ji pak v modulu smažeš, už se nevrátí)
const DOPLNIT_FAQ = [
  { id: 'faq_stitek_2026_12', otazka: 'Kdo odpovídá za to, jaký program zvolím?', odpoved: 'Vy. Než prádlo vložíte do pračky, podívejte se prosím na štítek s pokyny k údržbě — najdete na něm, na kolik stupňů se smí prát a jestli a jak se smí sušit v sušičce. Podle toho zvolte program praní i sušení. K prádlu v Prádlomatu nemáme přístup a program vybíráte sami, proto za poškození způsobené nevhodnou volbou programu neodpovídáme. Když si nejste jistí, zvolte nižší teplotu nebo zavolejte na zákaznickou linku — poradíme.' },
];
async function doplnObsah() {
  try {
    const hotovo = await settings.getSetting('kdepereme_doplneno', { type: 'json', defaultValue: [] }).catch(() => []);
    const uz = new Set(Array.isArray(hotovo) ? hotovo : []);
    const nove = DOPLNIT_FAQ.filter((f) => !uz.has(f.id));
    if (!nove.length) return;
    const o = await nacti();
    o.faq = (o.faq || []).concat(nove.map((f) => ({ otazka: f.otazka, odpoved: f.odpoved })));
    await uloz(ocisti(o), null);
    nove.forEach((f) => uz.add(f.id));
    await settings.setSetting('kdepereme_doplneno', Array.from(uz), { type: 'json', description: 'Kde pereme — jednorázově doplněný obsah' });
    console.log('[kdepereme] doplněno do FAQ:', nove.length);
  } catch (e) { console.warn('[kdepereme] doplnění obsahu:', e.message); }
}

function start() {
  setTimeout(() => doplnObsah(), 20e3);
  const min = process.env.KP_SYNC_MIN === undefined ? 15 : Number(process.env.KP_SYNC_MIN);
  if (kpTimer || !(min > 0)) return;
  setTimeout(() => synchronizuj().catch(() => {}), 90e3);
  kpTimer = setInterval(() => synchronizuj().catch(() => {}), Math.max(5, min) * 60e3);
}

// ── Most pro server webu ──────────────────────────────────────────────────
const serviceRouter = express.Router();
serviceRouter.use((req, res, next) => {
  const secret = process.env.KP_SSO_SECRET; const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) return res.status(401).json({ error: 'Neautorizováno' });
  try { jwt.verify(m[1], secret, { audience: 'holyos-api', issuer: 'kdepereme' }); return next(); } catch (e) { return res.status(401).json({ error: 'Neplatný token' }); }
});
serviceRouter.get('/obsah', async (req, res, next) => {
  try { res.json({ obsah: proWeb(await nacti()) }); } catch (e) { next(e); }
});

module.exports = { start, synchronizuj, adminRouter, serviceRouter, VYCHOZI, ocisti, proWeb, nacti, KEY };
