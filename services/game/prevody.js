// =============================================================================
// Kdo komu vzal místo
// =============================================================================
// Hra o převzatých místech dosud nevedla nic. U záboru zůstalo počítadlo
// takeovers — to ale říká jen „tohle místo je žádané", ne komu se vzalo.
// Hráč, kterému konkurence ukusuje síť, tak neměl jak zjistit, kdo za tím
// stojí; dozvěděl se to z jedné doručenky a tím to skončilo.
//
// Tenhle modul zapisuje každý převod do game_spot_prevody a umí ty staré
// dopočítat zpětně z doručenek, které o nich tehdy přišly.
'use strict';

const DUVODY = ['vypoved', 'prepad'];

// Jeden řádek do evidence. Nikdy nesmí shodit převod samotný — místo už
// přešlo, evidence je jen záznam o tom. Proto se chyba jen loguje.
async function zapis(prisma, r) {
  if (!r || !Number.isFinite(r.z_id) || !Number.isFinite(r.na_id)) return false;
  if (r.z_id === r.na_id) return false;            // sám sobě místo nebere
  if (DUVODY.indexOf(r.duvod) < 0) return false;
  try {
    await prisma.gameSpotPrevod.create({ data: {
      spot_id: r.spot_id || null,
      nazev: r.nazev || null,
      z_id: r.z_id, z_nick: String(r.z_nick || '?').slice(0, 24),
      na_id: r.na_id, na_nick: String(r.na_nick || '?').slice(0, 24),
      pocet: 1, duvod: r.duvod, zdroj: 'zapis',
    } });
    return true;
  } catch (e) {
    console.warn('[game] zápis převodu místa:', e.message);
    return false;
  }
}

// Totéž pro víc míst naráz (bleskové převzetí bere desítky míst jednou ranou).
async function zapisVic(prisma, radky) {
  const data = (Array.isArray(radky) ? radky : [])
    .filter((r) => r && Number.isFinite(r.z_id) && Number.isFinite(r.na_id)
      && r.z_id !== r.na_id && DUVODY.indexOf(r.duvod) >= 0)
    .map((r) => ({
      spot_id: r.spot_id || null, nazev: r.nazev || null,
      z_id: r.z_id, z_nick: String(r.z_nick || '?').slice(0, 24),
      na_id: r.na_id, na_nick: String(r.na_nick || '?').slice(0, 24),
      pocet: 1, duvod: r.duvod, zdroj: 'zapis',
    }));
  if (!data.length) return 0;
  try {
    const r = await prisma.gameSpotPrevod.createMany({ data });
    return r.count || 0;
  } catch (e) {
    console.warn('[game] zápis převodů míst:', e.message);
    return 0;
  }
}

// ─── Dopočet historie ────────────────────────────────────────────────────────
// Co o starých převodech víme: doručenku dostal ten, komu se bralo (player_id),
// a v text_data je p1 jméno útočníkovy firmy a p2 kolik míst. Která místa to
// byla, tam není — proto dopočítaný řádek nese jen počet.
//
// U dor.vyzva_obet navíc nevíme, jestli hráč nakonec nabídku dorovnal a místa
// si udržel; doručenka hlásí vypsanou výpověď, ne hotový převod. Bereme ji
// přesto — jinak by z historie zmizela celá jedna cesta, jak se místa přebírají
// — a hráči to u dopočítaných řádků řekneme rovnou.
//
// Firmu na hráče párujeme podle jména. Kdo se mezitím přejmenoval, se nenajde:
// takový řádek zůstane bez na_id a na útočníkově straně se neukáže.
const DORUCENKY = { 'dor.prepad_obet': 'prepad', 'dor.vyzva_obet': 'vypoved' };

async function dopocitej(prisma) {
  // HRANICE dopočtu. Od chvíle, kdy se převody začaly zapisovat živě, se
  // dopočítávat NESMÍ: doručenka o téže akci by přidala druhý řádek a souboj
  // by se počítal dvakrát. Přesně to se stalo hned první noc — 396 převzatých
  // míst se ukázalo jako 792.
  const prvni = await prisma.gameSpotPrevod.findFirst({
    where: { zdroj: 'zapis' }, orderBy: { kdy: 'asc' }, select: { kdy: true } });
  const mez = prvni ? prvni.kdy : new Date();
  // Náprava po té první verzi: zdvojené řádky z doby živého zápisu pryč.
  // Po prvním průchodu už nic nemaže, jen se zeptá.
  if (prvni) {
    const zdvojene = await prisma.gameSpotPrevod.deleteMany({
      where: { zdroj: 'dopocet', kdy: { gte: mez } } });
    if (zdvojene.count) {
      console.log('[game] zdvojené dopočty převodů smazány:', zdvojene.count);
    }
  }
  const hotovo = await prisma.gameSpotPrevod.count({ where: { zdroj: 'dopocet' } });
  if (hotovo > 0) return 0;                        // dopočet už proběhl
  const [dor, hraci] = await Promise.all([
    prisma.gameDelivery.findMany({
      where: { text_kod: { in: Object.keys(DORUCENKY) }, created_at: { lt: mez } },
      select: { id: true, player_id: true, text_kod: true, text_data: true, created_at: true },
      take: 20000,
    }),
    prisma.gamePlayer.findMany({ select: { id: true, nick: true, company: true } }),
  ]);
  if (!dor.length) return 0;
  const podleJmena = new Map();
  const nickPodleId = new Map();
  hraci.forEach((h) => {
    nickPodleId.set(h.id, h.nick);
    const klic = (s) => String(s || '').trim().toLowerCase();
    if (h.company) podleJmena.set(klic(h.company), h);
    // Nick je záloha pro doručenky poslané dřív, než si hráč firmu pojmenoval.
    if (!podleJmena.has(klic(h.nick))) podleJmena.set(klic(h.nick), h);
  });
  const data = [];
  for (const d of dor) {
    const td = (d.text_data && typeof d.text_data === 'object') ? d.text_data : {};
    const jmeno = String(td.p1 || '').trim();
    const pocet = Math.max(1, Math.round(Number(td.p2) || 0));
    if (!jmeno || !Number.isFinite(d.player_id)) continue;
    const utocnik = podleJmena.get(jmeno.toLowerCase()) || null;
    if (utocnik && utocnik.id === d.player_id) continue;
    data.push({
      spot_id: null, nazev: null,
      z_id: d.player_id, z_nick: (nickPodleId.get(d.player_id) || '?').slice(0, 24),
      na_id: utocnik ? utocnik.id : null, na_nick: jmeno.slice(0, 24),
      pocet, duvod: DORUCENKY[d.text_kod],
      zdroj: 'dopocet', dor_id: d.id, kdy: d.created_at,
    });
  }
  if (!data.length) return 0;
  try {
    const r = await prisma.gameSpotPrevod.createMany({ data, skipDuplicates: true });
    console.log('[game] dopočet převodů míst z doručenek:', r.count);
    return r.count || 0;
  } catch (e) {
    console.warn('[game] dopočet převodů míst:', e.message);
    return 0;
  }
}

module.exports = { zapis, zapisVic, dopocitej, DUVODY, DORUCENKY };
