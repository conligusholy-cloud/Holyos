// Výplata podílu, který drží fond aliance.
//
// Fond nemá doručenky — peníze mu chodí rovnou do pokladny, odkud si je
// členové rozdělují. Tohle je to místo, kde se dá nejsnáz ztratit cizí
// peníze: kdyby se fondu poslala doručenka, nikdo by si ji nevyzvedl,
// a kdyby se mu nepřipsalo nic, výplata by zmizela úplně.
//
// Přesně to se taky stalo, a tenhle test to neodhalil: falešná databáze
// vracela hráče na každé id, i na prázdné. Fond ale žádné investor_id nemá —
// drží ho fond_id — a skutečná Prisma na dotazu „hráč #null" spadne. Celý
// řádek pak skončil v záchytu, dalsi_at se neposunul a fondu nepřišlo nic.
// Proto se tady teď databáze chová stejně nevlídně jako ta opravdová.
const Module = require('module');
const puvodni = Module.prototype.require;

let EQUITY = [];
// Jaké fondy existují. Podíl fondu, který už není, se musí umět uzavřít.
let FONDY = new Map([[3, { id: 3, nazev: 'Fond' }]]);
let NULL_DOTAZ = 0;            // kolikrát se někdo zeptal na hráče #null
const POKLADNY = new Map();
const DORUCENKY = [];
const ZMENY = [];
const prazdne = { findMany: async () => [], findFirst: async () => null,
  findUnique: async () => null, update: async () => ({}), updateMany: async () => ({ count: 0 }) };
function db() {
  const tx = {
    gameAliance: { update: async (x) => {
      const id = x.where.id;
      POKLADNY.set(id, (POKLADNY.get(id) || 0) + (x.data.pokladna.increment || 0));
      return {}; } },
    gameDelivery: { create: async (x) => { DORUCENKY.push(x.data); return x.data; } },
    gameEquity: { update: async (x) => { ZMENY.push(x); return {}; } },
  };
  return { prisma: Object.assign({}, {
    gameEquity: { findMany: async (q) => (q && q.where && q.where.stav === 'bezi' ? EQUITY : []),
      update: tx.gameEquity.update },
    gamePlayer: { findUnique: async (q) => {
      if (q.where.id === null || q.where.id === undefined) {
        NULL_DOTAZ++;
        throw new Error('Argument id must not be null');   // takhle zlobí Prisma
      }
      return { id: q.where.id, nick: 'H' + q.where.id,
        state: { cash: 9000000, units: [] }, dividenda_pct: 1, dividenda_min: 0 };
    } },
    gameLoan: prazdne, gameSpotClaim: prazdne, gameZlocin: prazdne,
    gameAliance: Object.assign(
      { findUnique: async (q) => FONDY.get(q.where.id) || null }, tx.gameAliance),
    gameDelivery: tx.gameDelivery,
    $transaction: async (fn) => fn(tx),
  }) };
}
Module.prototype.require = function (co) {
  if (/config\/database$/.test(co)) return db();
  if (/game-account\.routes$/.test(co)) return { _zbydeMesicne: () => 1000000 };
  // Úklid mrtvých podílů sem nepatří — testuje se výplata, ne úklid.
  if (/\/konec$/.test(co)) return { uklidMrtvePodily: async () => {} };
  return puvodni.apply(this, arguments);
};
const FIN = require('../services/game/finance');
// Hák se schválně NEodstraňuje: finance si berou jak databázi, tak modul
// s výpočtem měsíčního zisku až uvnitř volání, kdy by jim jinak propadl
// ten skutečný — a test by pak tiše počítal s nulovým ziskem.

let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}

(async () => {
  const vcera = new Date(Date.now() - 86400000);
  EQUITY = [
    { id: 1, investor_id: 50, investor_nick: 'Hráč', fond_id: null,
      firma_id: 9, firma_nick: 'Firma', podil: 0.2, vyplaceno: 0, nedoplatek: 0,
      stav: 'bezi', dalsi_at: vcera },
    { id: 2, investor_id: null, investor_nick: 'Fond', fond_id: 3,
      firma_id: 9, firma_nick: 'Firma', podil: 0.3, vyplaceno: 0, nedoplatek: 0,
      stav: 'bezi', dalsi_at: vcera },
  ];
  await FIN.tik();

  // Firma vydělá milion měsíčně, takže hráč bere 200 tisíc a fond 300.
  const proHrace = DORUCENKY.filter((d) => d.player_id === 50 && d.kind === 'cash');
  ok('hráč dostane svou výplatu doručenkou',
    proHrace.length === 1 && proHrace[0].amount === 200000,
    '— ' + JSON.stringify(proHrace));

  // Fond se hledá mezi aliancemi, ne mezi hráči. Jeden dotaz na hráče #null
  // stačí k tomu, aby výplata celého řádku spadla dřív, než se k fondu dojde.
  ok('na hráče #null se nikdo neptá', NULL_DOTAZ === 0, '— dotazů: ' + NULL_DOTAZ);
  ok('fondu se připíše do pokladny', POKLADNY.get(3) === 300000, '— ' + POKLADNY.get(3));
  // Tohle je ta past: doručenka pro fond by zůstala ležet navždycky.
  ok('a nechodí mu žádná doručenka',
    !DORUCENKY.some((d) => d.player_id === 3 && d.kind === 'cash'));
  ok('fond se nevydává za hráče',
    !DORUCENKY.some((d) => d.player_id === null || d.player_id === undefined));

  // Firma musí přijít o obojí — svoje peníze nevydává jen hráčům.
  const odFirmy = DORUCENKY.filter((d) => d.player_id === 9 && d.kind === 'cash');
  ok('firmě se strhne i to, co šlo fondu',
    odFirmy.reduce((a, d) => a + d.amount, 0) === -500000,
    '— ' + odFirmy.reduce((a, d) => a + d.amount, 0));

  // Nestačí, že se řádek zapsal: bez posunutého dalsi_at by se stejná výplata
  // opakovala při každém tiku, tedy každých pět minut.
  ok('oba podíly se posunuly na další měsíc',
    ZMENY.length === 2 && ZMENY.every((z) => z.data.dalsi_at instanceof Date),
    '— ' + JSON.stringify(ZMENY.map((z) => z.data.dalsi_at)));
  ok('a oběma se zapsalo vyplaceno',
    ZMENY.every((z) => z.data.vyplaceno > 0), '— ' + JSON.stringify(ZMENY.map((z) => z.data.vyplaceno)));

  // Fond, který mezitím zanikl. Podíl se musí uzavřít, ne vyplácet do prázdna
  // a ne spadnout — jinak by se tenhle řádek zkoušel donekonečna.
  DORUCENKY.length = 0; ZMENY.length = 0; POKLADNY.clear(); NULL_DOTAZ = 0;
  FONDY = new Map();
  EQUITY = [{ id: 3, investor_id: null, investor_nick: 'Fond', fond_id: 77,
    firma_id: 9, firma_nick: 'Firma', podil: 0.3, vyplaceno: 0, nedoplatek: 0,
    stav: 'bezi', dalsi_at: vcera }];
  await FIN.tik();
  ok('podíl zaniklého fondu se uzavře',
    ZMENY.length === 1 && ZMENY[0].data.stav === 'odkoupeno', '— ' + JSON.stringify(ZMENY));
  ok('a nikomu se nic nevyplatí',
    POKLADNY.size === 0 && !DORUCENKY.length, '— ' + JSON.stringify(DORUCENKY));

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
