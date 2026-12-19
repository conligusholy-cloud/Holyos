// Laundromat Tycoon — co o hráči a jeho uložené hře víme. Jen čte, nic nemění.
//
// Vzniklo z reklamace hráče, který měl na notebooku a na telefonu dvě různé
// hry pod jedním účtem. Odpovědět se na to nedá od stolu: je potřeba vidět,
// co je na serveru uložené, jak je to staré, jestli se to vůbec ukládat dá
// a co hlásil jeho prohlížeč.
//
// Proč to vůbec může nastat: simulace běží v prohlížeči, server je úložiště.
// Každé zařízení má v localStorage svoji kopii a tu posílá sem. Dokud se
// ukládání daří, zařízení se srovnají (kdo prohraje verzi, převezme novější
// stav). Jakmile se ukládat PŘESTANE dařit, obě zařízení si dál počítají
// svoje a nikdy se o sobě nedozvědí — a přesně tak vzniknou dvě hry.
const CHYBY = require('./chyby');
const LIMITY = require('./limity');
const MESTA = require('./mesta');

function kb(x) { return Math.round(x / 1024); }
function cas(d) {
  if (!d) return '—';
  const t = new Date(d);
  if (isNaN(t)) return '—';
  const p = (n) => (n < 10 ? '0' : '') + n;
  return t.getDate() + '. ' + (t.getMonth() + 1) + '. ' + t.getFullYear()
    + ' ' + t.getHours() + ':' + p(t.getMinutes()) + ':' + p(t.getSeconds());
}
function pred(d) {
  if (!d) return '';
  const ms = Date.now() - new Date(d).getTime();
  if (!(ms >= 0)) return '';
  const m = Math.round(ms / 60000);
  if (m < 60) return 'před ' + m + ' min';
  const h = Math.round(m / 60);
  if (h < 48) return 'před ' + h + ' h';
  return 'před ' + Math.round(h / 24) + ' dny';
}

// Co z uložené hry hráč vidí na obrazovce. Podle těchhle čísel se pozná,
// které z jeho zařízení server drží.
function zeStavu(st) {
  if (!st || typeof st !== 'object') return null;
  const units = Array.isArray(st.units) ? st.units : [];
  const sklad = st.stock && typeof st.stock === 'object' ? st.stock : {};
  const uvery = Array.isArray(st.loans) ? st.loans : [];
  const upoz = Array.isArray(st.upoz) ? st.upoz : [];
  return {
    lastTick: st.lastTick || 0,
    pradlomatu: units.length,
    stoji: units.filter((u) => u && (u.porucha || u.katastrofa)).length,
    techniku: units.filter((u) => u && u.technik).length,
    hotovost: Math.round(Number(st.cash) || 0),
    banka: Math.round(Number(st.bank) || 0),
    skladem: Object.keys(sklad).reduce((a, k) => a + (Number(sklad[k]) || 0), 0),
    naceste: (Array.isArray(st.orders) ? st.orders : []).length,
    uveru: uvery.length,
    dluh: Math.round(uvery.reduce((a, u) => a + (Number(u && u.zbyva) || 0), 0)),
    upozorneni: upoz.length,
    neprectenych: upoz.filter((x) => x && !x.p).length,
    povest: Number(st.povest) || 0,
    linkaDo: Number(st.linkaDo) || 0,
    linkaStop: !!st.linkaStop,
    denni: st.denni && st.denni.kdy ? String(st.denni.kdy) : null,
    denniDen: st.denni && st.denni.den ? Number(st.denni.den) : null
  };
}

// `nactiChyby` jde podstrčit, aby se dalo vyšetřování zkoušet bez databáze.
async function diagnostika(prisma, opt, nactiChyby) {
  const id = parseInt(String((opt || {}).hrac || ''), 10);
  if (!Number.isFinite(id)) return { chyba: 'Chybí nebo nesedí id hráče (?hrac=98).' };
  const p = await prisma.gamePlayer.findUnique({ where: { id } });
  if (!p) return { chyba: 'Hráč #' + id + ' neexistuje.' };

  // Druhý herní profil pod stejným e-mailem by byla jediná cesta, jak může
  // jeden člověk mít doopravdy dvě hry. Ověřit se to musí, ne odhadnout.
  let dvojnici = [];
  if (p.email) {
    dvojnici = await prisma.gamePlayer.findMany({
      where: { email: { equals: p.email, mode: 'insensitive' }, id: { not: p.id } },
      select: { id: true, nick: true, company: true, state_at: true, state_rev: true },
      take: 10
    }).catch(() => []);
  }

  // Města bydlí ve vlastním sloupci (stará uložená hra je má ještě uvnitř
  // stavu). Ven se počítá obojí: co se otírá o strop, a celek i s městy.
  const st = MESTA.stavVen(p);
  const velikost = st ? LIMITY.velikostStavu(st) : 0;
  const velikostCela = st ? JSON.stringify(st).length : 0;

  // Co o jeho síti ví server sám — nezávisle na uložené hře.
  const [zaboru, strojuVolnych, strojuPostavenych, karet] = await Promise.all([
    prisma.gameSpotClaim.count({ where: { player_id: p.id } }).catch(() => null),
    prisma.gameOrder.count({ where: { player_id: p.id, postaveno_at: null, zruseno_at: null } }).catch(() => null),
    prisma.gameOrder.count({ where: { player_id: p.id, postaveno_at: { not: null }, zruseno_at: null } }).catch(() => null),
    prisma.gameCard.findMany({
      where: { player_id: p.id },
      select: { kind: true, created_at: true, purchase_id: true },
      orderBy: { created_at: 'desc' }, take: 40
    }).catch(() => [])
  ]);

  // Co hlásil jeho prohlížeč. Tohle je nejdůležitější: když se tam opakuje
  // „ulozeni", hra se neukládá a dvě zařízení se nemají jak potkat.
  const nacti = typeof nactiChyby === 'function' ? nactiChyby : CHYBY.nacti;
  const chyby = (await Promise.resolve().then(nacti).catch(() => []))
    .filter((x) => x.player_id === p.id).slice(0, 25);

  return {
    id: p.id, nick: p.nick, firma: p.company, email: p.email || null,
    zalozen: p.created_at, posledniPrihlaseni: p.last_login_at, jazyk: p.jazyk || 'cs',
    dvojnici,
    stav: { je: !!st, velikost, velikostCela, rev: p.state_rev, ulozeno: p.state_at,
      shrnuti: zeStavu(st) },
    server: { zaboru, strojuVolnych, strojuPostavenych, karet },
    chyby
  };
}

function tisk(v, strop) {
  if (v.chyba) return v.chyba + '\n';
  const r = [];
  const s = v.stav.shrnuti || {};
  r.push('HERNÍ STAV NA SERVERU — jen čtení, nic se nezměnilo\n');
  r.push('Hráč #' + v.id + '  ' + (v.firma || v.nick) + (v.firma ? '  (' + v.nick + ')' : '') + '\n');
  r.push('E-mail: ' + (v.email || '—') + '\n');
  r.push('Účet založen: ' + cas(v.zalozen) + '\n\n');

  r.push('── Kolik herních profilů účet má ─────────────────────\n');
  r.push('Hráč má v databázi právě jeden řádek a v něm jedno pole se stavem hry.\n');
  if (v.dvojnici.length) {
    r.push('POZOR: pod stejným e-mailem je ještě ' + v.dvojnici.length + ' další účet:\n');
    v.dvojnici.forEach((d) => r.push('  #' + d.id + '  ' + (d.company || d.nick)
      + '  stav uložen ' + cas(d.state_at) + '\n'));
  } else {
    r.push('Pod stejným e-mailem žádný druhý herní účet není.\n');
  }

  r.push('\n── Co je na serveru uložené ──────────────────────────\n');
  if (!v.stav.je) { r.push('Žádný stav uložený není.\n'); }
  else {
    r.push('Uloženo:      ' + cas(v.stav.ulozeno) + '   ' + pred(v.stav.ulozeno) + '\n');
    r.push('Verze:        ' + v.stav.rev + '\n');
    r.push('Velikost:     ' + kb(v.stav.velikost) + ' kB proti stropu ' + kb(strop) + ' kB'
      + '   (celý stav ' + kb(v.stav.velikostCela) + ' kB, z toho '
      + kb(v.stav.velikostCela - v.stav.velikost) + ' kB prozkoumaná města,\n'
      + '              a ta se do stropu nepočítají — nejsou to data hráče)\n');
    if (v.stav.velikost > strop) {
      r.push('>>> STAV JE NAD STROPEM. Server každé uložení odmítá (413) —\n');
      r.push('    a protože se velikost kontroluje DŘÍV než shoda verzí, hra se\n');
      r.push('    ani nedozví, že jinde existuje novější stav. Obě zařízení si\n');
      r.push('    pak počítají svoje a nikdy se nesrovnají.\n');
    }
    r.push('\nCo v tom stavu stojí (podle tohohle se pozná, které zařízení server drží):\n');
    r.push('  prádlomatů:   ' + s.pradlomatu + '   (stojí ' + s.stoji + ', technik jede k ' + s.techniku + ')\n');
    r.push('  hotovost:     ' + s.hotovost + '\n');
    r.push('  skladem:      ' + s.skladem + ', na cestě ' + s.naceste + '\n');
    r.push('  úvěrů:        ' + s.uveru + ', zbývá splatit ' + s.dluh + '\n');
    r.push('  výstrah:      ' + s.upozorneni + '   (nepřečtených ' + s.neprectenych + ')\n');
    r.push('  pověst:       ' + s.povest + '\n');
    r.push('  infolinka:    ' + (s.linkaStop ? 'pozastavená'
      : (s.linkaDo > Date.now() ? 'běží do ' + cas(s.linkaDo) : 'neběží')) + '\n');
    r.push('  denní odměna: ' + (s.denni ? 'naposledy ' + s.denni + ' (den ' + s.denniDen + ')' : 'nevzata') + '\n');
    r.push('  poslední tik: ' + cas(s.lastTick) + '   ' + pred(s.lastTick) + '\n');
  }

  r.push('\n── Co o jeho síti ví server sám ──────────────────────\n');
  r.push('  zabraných míst:    ' + v.server.zaboru + '\n');
  r.push('  strojů postavených: ' + v.server.strojuPostavenych + '\n');
  r.push('  strojů volných:     ' + v.server.strojuVolnych + '\n');
  const linky = (v.server.karet || []).filter((k) => /linka/.test(k.kind || ''));
  r.push('  koupené infolinky:  ' + (linky.length
    ? linky.map((k) => k.kind + (k.purchase_id ? '' : ' (dar)')).join(', ') : 'žádné') + '\n');
  r.push('  Pozor: jednorázový balíček infolinky se po zaplacení připíše do\n');
  r.push('  uložené hry toho zařízení, kde si ho hráč vyzvedl. Na druhém\n');
  r.push('  zařízení se neobjeví. Předplatné (linka_sub…) platí všude.\n');

  r.push('\n── Co hlásil jeho prohlížeč ──────────────────────────\n');
  if (!v.chyby.length) r.push('Nic. Buď se ukládá, nebo hra chyby hlásit nestihla.\n');
  else v.chyby.forEach((c) => {
    r.push('  ' + c.typ + '  ×' + c.pocet + '   naposledy ' + cas(c.naposledy) + '\n');
    r.push('      ' + String(c.text || '').slice(0, 160) + '\n');
    if (c.detail && Object.keys(c.detail).length) r.push('      ' + JSON.stringify(c.detail) + '\n');
  });

  r.push('\nTohle byl jen náhled. Zálohu stavu stáhneš na /api/game-admin/stav-hrace?hrac='
    + v.id + '&stahnout=1\n');
  return r.join('');
}

module.exports = { diagnostika, tisk, zeStavu };
