// Laundromat Tycoon — prozkoumaná města bydlí ve vlastním sloupci.
//
// `areas` je mapa měst, která hráč prozkoumal, i s nalezenými místy. Nejsou
// to data hráče: hra si je stáhla od nás a jen je posílá zpátky. U velké sítě
// jsou to přitom DVĚ PĚTINY celého uloženého stavu — Honza (USD WASH) má
// 1 016 kB měst z 2 594 kB. Dokud ležela ve stejném poli jako zbytek hry,
// počítala se do stropu, cestovala s každým celým uložením a nafukovala
// každou zálohu. Petulakovi se hra kvůli velikosti osm dní neuložila vůbec.
//
// Teď mají svůj sloupec. Stav hráče se tím zmenší o ty dvě pětiny a strop se
// o města už nikdy nezašpiní.
//
// Žádná dávková migrace se nekoná. Stará uložená hra má města pořád uvnitř
// stavu a čte se odtamtud; při prvním uložení se přestěhují sama. Je to
// bezpečnější než jeden velký UPDATE přes celou tabulku a hráč o tom neví.
'use strict';

// Města hráče, ať leží kdekoli. Nový sloupec má přednost; stará uložená hra
// se čte z pole uvnitř stavu.
function mestaHrace(p) {
  if (!p) return null;
  if (p.areas && typeof p.areas === 'object') return p.areas;
  const st = p.state;
  if (st && typeof st === 'object' && st.areas && typeof st.areas === 'object') return st.areas;
  return null;
}

// Stav tak, jak ho hra čeká: i s městy. Ven jde vždycky celek, ať je uvnitř
// rozdělený jakkoli — hra o sloupcích nic neví a vědět nemusí.
function stavVen(p) {
  const st = p && p.state && typeof p.state === 'object' ? p.state : null;
  if (!st) return st || null;
  const m = mestaHrace(p);
  if (!m) return st;
  if (st.areas === m) return st;
  const ven = {};
  for (const k in st) if (Object.prototype.hasOwnProperty.call(st, k)) ven[k] = st[k];
  ven.areas = m;
  return ven;
}

// Rozdělení stavu před zápisem: co do `state` a co do `areas`.
// `mesta` je null, když se města tímhle uložením nemění (hra poslala značku) —
// pak se do sloupce nesahá a zůstane, co tam je.
function rozdel(st) {
  const stav = {};
  for (const k in st) if (Object.prototype.hasOwnProperty.call(st, k)) stav[k] = st[k];
  const m = stav.areas;
  delete stav.areas;
  return { stav, mesta: (m && typeof m === 'object') ? m : null };
}

module.exports = { mestaHrace, stavVen, rozdel };
