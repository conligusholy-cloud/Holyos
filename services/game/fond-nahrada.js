// =============================================================================
// Laundromat Tycoon — jednorázová náhrada fondům za nevyplacené podíly
// =============================================================================
// Od 19. 11., kdy fond mohl začít držet podíly ve firmách, se mu z nich
// nevyplácelo nic: výplata se ptala databáze na hráče #null, spadla a datum
// příští výplaty se neposunulo. Hra přitom členům ukazovala, že fondu „teče
// z firem" dvacet milionů měsíčně. Opraveno 4. 12.
//
// Zpětně to nejde dohnat přes firmy: peníze u nich zůstaly a mezitím je
// utratily za stroje. Účet na stovky milionů by jejich majitele položil, a to
// za chybu, kterou neudělali. Fondům se proto doplácí z banky.
//
// Kolik? Ne odhadem od oka. Hra si u každého drženého podílu vzorkuje, kolik
// nese měsíčně (GameFondDrzba) — stejné číslo, podle kterého by se vyplácel.
// Náhrada je plocha pod touhle křivkou: každý vzorek platí až do dalšího a
// za herní měsíc (12 hodin) se z něj nasčítá právě jedna měsíční výplata.
//
// Dvě meze, obě schválně:
//  • Začátek. Vzorkování začalo později než chyba. Podílům, které tu byly už
//    při prvním vzorku, se ten kus dopočítá jejich nejstarší známou sazbou —
//    tehdy byly firmy nejmenší, takže se tím spíš podstřelí než přestřelí.
//    Podílu, který se objevil až později, se nedopočítává nic: fond ho tehdy
//    ještě nedržel.
//  • Konec. Oprava při prvním běhu vyplatila jeden herní měsíc. Okno proto
//    končí dvanáct hodin PŘED opravou — jinak by se ten měsíc platil dvakrát.
'use strict';

const MESIC_MS = 43200000;          // herní měsíc = 12 skutečných hodin

// Kdy fond poprvé mohl držet podíl (nasazení) a kdy se výplata opravila.
// Pevná data schválně: je to jednorázová náhrada za jednu konkrétní chybu,
// ne mechanika, která se má sama spouštět znovu.
const ROZBITO_OD = Date.parse('2026-11-19T13:21:46Z');
const OPRAVENO_V = Date.parse('2026-12-04T11:15:00Z');

// Jak blízko prvnímu vzorku v celé tabulce musí podíl být, aby se mu začátek
// dopočítal. Vzorky chodí po hodině; co se objevilo později, fond tehdy
// opravdu ještě nedržel.
const HLAVA_TOLERANCE_MS = 90 * 60000;

function cislo(x) { const n = Number(x); return Number.isFinite(n) ? n : 0; }
function cas(x) { const t = x instanceof Date ? x.getTime() : Date.parse(x); return Number.isFinite(t) ? t : NaN; }

// Konec okna: oprava sama doplatila poslední herní měsíc.
function konecOkna(opraveno) {
  return (Number.isFinite(opraveno) ? opraveno : OPRAVENO_V) - MESIC_MS;
}

// Plocha pod křivkou jednoho podílu. Vzorky musí přijít seřazené od
// nejstaršího; každý platí až do toho dalšího.
function zaPodil(vzorky, meze) {
  const konec = meze.konec;
  const zacatek = meze.zacatek;
  let zmereno = 0, odhad = 0, useku = 0;
  for (let i = 0; i < vzorky.length; i++) {
    const od = Math.max(vzorky[i].kdy, zacatek);
    if (od >= konec) break;
    const dalsi = i + 1 < vzorky.length ? vzorky[i + 1].kdy : konec;
    const doKdy = Math.min(dalsi, konec);
    if (doKdy <= od) continue;
    zmereno += cislo(vzorky[i].mesicne) * ((doKdy - od) / MESIC_MS);
    useku++;
  }
  // Kus před prvním vzorkem. Jen u podílů, které tu byly, když vzorkování
  // začalo — u pozdějších by to byly peníze za dobu, kdy je fond nedržel.
  if (vzorky.length && meze.hlavaDo != null && vzorky[0].kdy <= meze.hlavaDo) {
    const do2 = Math.min(vzorky[0].kdy, konec);
    if (do2 > zacatek) odhad = cislo(vzorky[0].mesicne) * ((do2 - zacatek) / MESIC_MS);
  }
  return { zmereno: Math.round(zmereno), odhad: Math.round(odhad), useku };
}

// Náhrada pro všechny fondy. vzorky = řádky GameFondDrzba (aliance_id,
// firma_id, mesicne, kdy), nemusí přijít seřazené.
function spocti(vzorky, volby) {
  const v = volby || {};
  const zacatek = Number.isFinite(v.zacatek) ? v.zacatek : ROZBITO_OD;
  const konec = Number.isFinite(v.konec) ? v.konec : konecOkna(v.opraveno);
  const radky = (vzorky || []).map((r) => ({ aliance_id: r.aliance_id,
    firma_id: r.firma_id, mesicne: cislo(r.mesicne), kdy: cas(r.kdy) }))
    .filter((r) => Number.isFinite(r.kdy));
  if (!radky.length) return [];
  // Odkdy se vůbec vzorkuje. Podle toho se pozná, čemu se smí dopočítat
  // začátek: tomu, co tu bylo hned, ne tomu, co fond koupil až potom.
  const prvni = radky.reduce((a, r) => Math.min(a, r.kdy), Infinity);
  const hlavaDo = prvni + HLAVA_TOLERANCE_MS;
  const pary = new Map();
  radky.forEach((r) => {
    const k = r.aliance_id + '|' + r.firma_id;
    if (!pary.has(k)) pary.set(k, []);
    pary.get(k).push(r);
  });
  const fondy = new Map();
  pary.forEach((l, k) => {
    l.sort((a, b) => a.kdy - b.kdy);
    const [alianceId, firmaId] = k.split('|').map(Number);
    const d = zaPodil(l, { zacatek, konec, hlavaDo });
    if (!fondy.has(alianceId)) {
      fondy.set(alianceId, { aliance_id: alianceId, zmereno: 0, odhad: 0, celkem: 0, podily: [] });
    }
    const f = fondy.get(alianceId);
    f.zmereno += d.zmereno;
    f.odhad += d.odhad;
    f.podily.push({ firma_id: firmaId, zmereno: d.zmereno, odhad: d.odhad,
      vzorku: l.length, useku: d.useku, prvni: new Date(l[0].kdy).toISOString() });
  });
  const out = [];
  fondy.forEach((f) => {
    // Ztrátový podíl by fond doplácel — v součtu se to odečte. Pod nulu se
    // ale nejde: banka se omlouvá, nevymáhá.
    f.celkem = Math.max(0, f.zmereno + f.odhad);
    f.podily.sort((a, b) => (b.zmereno + b.odhad) - (a.zmereno + a.odhad));
    out.push(f);
  });
  out.sort((a, b) => b.celkem - a.celkem);
  return out;
}

module.exports = { spocti, zaPodil, konecOkna,
  MESIC_MS, ROZBITO_OD, OPRAVENO_V, HLAVA_TOLERANCE_MS };
