// =============================================================================
// Laundromat Tycoon — co ve fondu čeká na druhou stranu, po lhůtě zhasne
// =============================================================================
// Rozhodnutí fondu, které musí potvrdit někdo zvenčí — protinávrh na nabídku,
// zpětný odkup, na který majitel teprve shání peníze — viselo v panelu
// napořád. Stáhnout ho směl jen autor, a ten je u obou druhů někdo, kdo ve
// fondu není. Členové se tak dívali na dvě karty, se kterými nemohli nic
// udělat, a nová nabídka na tutéž firmu se kvůli nim nedala podat.
//
// Lhůta je už v databázi (sloupec `do`, 24 hodin, a u protinávrhu se posouvá
// od chvíle, kdy ho fond poslal). Nikdo ji jen nevyhodnocoval.
//
// Co lhůtě NEPODLÉHÁ: vnitřní rozhodnutí fondu. Schválený nákup nebo výplata
// čekají jen na to, až někdo z členů zmáčkne tlačítko, a nechat je zhasnout
// by znamenalo hlasovat znovu o tomtéž. Na ta se vztahuje druhá cesta —
// stažení hlasováním.
'use strict';

const { prisma } = require('../../config/database');

// Čeká to na druhou stranu? Stejné pravidlo jako v routách — a schválně
// na jednom místě, aby se stažení a lhůta nerozešly v tom, čeho se týkají.
function cekaNaDruhouStranu(n) {
  if (!n) return false;
  if (n.stav === 'protinavrh') return true;
  return n.stav === 'prijat' && (n.druh === 'nabidka' || n.druh === 'odkup_zpet');
}

// Které návrhy už propadly. Oddělené od databáze, aby se to dalo testovat.
function kProsli(navrhy, ted) {
  const t = ted instanceof Date ? ted.getTime() : Number(ted) || Date.now();
  return (navrhy || []).filter((n) => {
    if (!cekaNaDruhouStranu(n)) return false;
    const konec = n.do instanceof Date ? n.do.getTime() : Date.parse(n.do);
    // Bez platné lhůty se nic neruší. Chybějící datum je chyba dat, ne
    // důvod zahodit někomu rozjednaný obchod.
    if (!Number.isFinite(konec)) return false;
    return konec <= t;
  });
}

// Pošle propadlé spát. Vrací, kolika se to týkalo — ať je v logu vidět,
// že to vůbec běží.
async function uklid(ted) {
  const kdy = ted instanceof Date ? ted : new Date();
  const rows = await prisma.gameFondNavrh.findMany({
    where: { stav: { in: ['protinavrh', 'prijat'] }, do: { lte: kdy } },
    select: { id: true, druh: true, stav: true, do: true, aliance_id: true } });
  const propadle = kProsli(rows, kdy);
  if (!propadle.length) return 0;
  await prisma.gameFondNavrh.updateMany({
    where: { id: { in: propadle.map((n) => n.id) } },
    data: { stav: 'zrusen' } });
  console.log('[game-fond] propadlo rozhodnutí čekající na druhou stranu: '
    + propadle.map((n) => '#' + n.id + ' (' + n.druh + ')').join(', '));
  return propadle.length;
}

module.exports = { uklid, kProsli, cekaNaDruhouStranu };
