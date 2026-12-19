// Diagnostika herního stavu hráče.
//
// Z reklamace hráče Petulak s.r.o.: pod jedním účtem měl na notebooku a na
// telefonu dvě různé hry, které se nikdy nesrovnaly. Simulace běží v
// prohlížeči a server je úložiště — dokud se ukládat daří, zařízení se
// srovnají; jakmile se ukládat přestane dařit, každé si počítá svoje.
//
// Tenhle nástroj je k tomu, aby se na takovou reklamaci dalo odpovědět daty,
// ne dohadem. Proto musí platit:
//   • NESMÍ nic měnit — do uložené hry hráče se při vyšetřování nesahá,
//   • velikost stavu musí měřit proti TOMUTÉŽ stropu, podle kterého server
//     ukládání odmítá (dvě kopie čísla se rozejdou a administrace pak tvrdí
//     něco jiného, než co server dělá),
//   • čísla musí číst z polí, která hra doopravdy ukládá,
//   • a varování „nad stropem" smí padnout jen tehdy, když opravdu je.
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const DIAG = require(path.join(KOREN, 'services/game/diagnostika-hrace'));
// Hlášky z prohlížečů se ve zkoušce podstrkávají, ať se nesahá na databázi.
let CHYBY_TEST = [];
const D = Object.assign({}, DIAG, {
  diagnostika: (p, o) => DIAG.diagnostika(p, o, () => CHYBY_TEST)
});
const LIMITY = require(path.join(KOREN, 'services/game/limity'));
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const ucet = fs.readFileSync(path.join(KOREN, 'routes/game-account.routes.js'), 'utf8');
const admin = fs.readFileSync(path.join(KOREN, 'routes/game-admin.routes.js'), 'utf8');
const sluzba = fs.readFileSync(path.join(KOREN, 'services/game/diagnostika-hrace.js'), 'utf8');
const stranka = fs.readFileSync(path.join(KOREN, 'public/velin/hrac-diagnostika.html'), 'utf8');

// Falešný prisma: každý zápis je chyba, čtení vrací připravená data.
function fake(hraci, extra) {
  const zapsano = [];
  const past = () => { zapsano.push('zápis'); throw new Error('do stavu hráče se sahat nesmí'); };
  const pocet = (extra && extra.pocty) || {};
  return {
    zapsano,
    gamePlayer: {
      findUnique: async (q) => hraci.find((h) => h.id === q.where.id) || null,
      findMany: async (q) => hraci.filter((h) => h.id !== q.where.id.not
        && String(h.email || '').toLowerCase() === String(q.where.email.equals || '').toLowerCase()),
      update: past, updateMany: past, create: past, delete: past
    },
    gameSpotClaim: { count: async () => pocet.zaboru || 0, deleteMany: past },
    gameOrder: { count: async (q) => (q.where.postaveno_at === null ? (pocet.volnych || 0) : (pocet.postavenych || 0)), updateMany: past },
    gameCard: { findMany: async () => (extra && extra.karty) || [], create: past }
  };
}
function stav(zmeny) {
  return Object.assign({
    lastTick: Date.now() - 60000, cash: 180600000, bank: 5000,
    units: [{ porucha: { od: 1 } }, { katastrofa: { od: 1 } }, { technik: { hotovo: 1 } }, {}],
    stock: { mini: 10, flex: 2, max: 1 },
    orders: [{ model: 'mini' }, { model: 'max' }],
    loans: [{ zbyva: 1000000 }, { zbyva: 500000 }],
    upoz: [{ x: 'a', p: 1 }, { x: 'b', p: 0 }, { x: 'c', p: 0 }],
    povest: 42, linkaDo: Date.now() + 86400000, denni: { den: 3, kdy: '2026-12-14' }
  }, zmeny || {});
}
const HRAC = (zmeny) => Object.assign({
  id: 98, nick: 'petulak', company: 'Petulak s.r.o.', email: 'a@b.cz',
  created_at: new Date('2026-09-01'), last_login_at: new Date(), jazyk: 'cs',
  state: stav(), state_rev: 417, state_at: new Date(Date.now() - 3600000)
}, zmeny || {});

(async () => {
  // ── 1. Nic se nesmí změnit ────────────────────────────────────────────────
  {
    const p = fake([HRAC()], { pocty: { zaboru: 1131, volnych: 12, postavenych: 742 } });
    const v = await D.diagnostika(p, { hrac: 98 });
    ok('diagnostika do databáze nezapsala nic', p.zapsano.length === 0, p.zapsano.join(','));
    ok('a stav hráče našla', v.stav.je === true && v.id === 98);
    ok('ve zdroji služby není žádný zápis',
      !/\.(update|updateMany|create|createMany|delete|deleteMany|upsert|\$executeRaw)\s*\(/.test(sluzba));
  }

  // ── 2. Čte pole, která hra doopravdy ukládá ───────────────────────────────
  {
    const s = D.zeStavu(stav());
    ok('prádlomaty se počítají ze S.units', s.pradlomatu === 4, String(s.pradlomatu));
    ok('stojící stroje = porucha nebo katastrofa', s.stoji === 2, String(s.stoji));
    ok('technici na cestě se počítají zvlášť', s.techniku === 1, String(s.techniku));
    ok('hotovost z S.cash', s.hotovost === 180600000, String(s.hotovost));
    ok('sklad je součet přes modely', s.skladem === 13, String(s.skladem));
    ok('na cestě ze S.orders', s.naceste === 2, String(s.naceste));
    ok('dluh je součet loans[].zbyva', s.dluh === 1500000, String(s.dluh));
    ok('výstrahy a z toho nepřečtené', s.upozorneni === 3 && s.neprectenych === 2,
      s.upozorneni + ' / ' + s.neprectenych);
    ok('denní odměna se čte i se dnem', s.denni === '2026-12-14' && s.denniDen === 3);
    ok('prázdný stav nic neshodí', D.zeStavu(null) === null && D.zeStavu({}).pradlomatu === 0);
  }

  // ── 3. Strop je jeden jediný, sdílený s ukládáním ─────────────────────────
  {
    ok('routa na ukládání si strop nedefinuje sama, bere ho ze služby',
      ucet.indexOf("require('../services/game/limity')") >= 0
      && !/const STAV_MAX = \d/.test(ucet));
    ok('a diagnostika měří proti témuž číslu',
      admin.indexOf("require('../services/game/limity').STAV_MAX") >= 0);
    ok('strop je rozumné číslo', LIMITY.STAV_MAX >= 500000 && LIMITY.STAV_MAX <= 50000000,
      String(LIMITY.STAV_MAX));
  }

  // ── 4. Varování „nad stropem" jen když opravdu je ─────────────────────────
  {
    const maly = fake([HRAC()], { pocty: {} });
    const t1 = D.tisk(await D.diagnostika(maly, { hrac: 98 }), LIMITY.STAV_MAX);
    ok('malý stav se nad stropem nehlásí', t1.indexOf('NAD STROPEM') < 0);

    const velky = fake([HRAC({ state: stav({ balast: 'x'.repeat(200000) }) })], { pocty: {} });
    const v2 = await D.diagnostika(velky, { hrac: 98 });
    const t2 = D.tisk(v2, 100000);
    ok('přerostlý stav se ohlásí', t2.indexOf('NAD STROPEM') >= 0);
    ok('a řekne se i proč se zařízení nesrovnají', t2.indexOf('413') >= 0
      && /než shoda verz/.test(t2));
    ok('velikost se měří z uloženého stavu', v2.stav.velikost > 200000, String(v2.stav.velikost));
  }

  // ── 5. Druhý herní profil pod stejným e-mailem ────────────────────────────
  {
    const sam = fake([HRAC()], { pocty: {} });
    const t1 = D.tisk(await D.diagnostika(sam, { hrac: 98 }), LIMITY.STAV_MAX);
    ok('u jediného účtu se řekne, že druhý není',
      t1.indexOf('žádný druhý herní účet není') >= 0);

    const dva = fake([HRAC(), HRAC({ id: 99, nick: 'petulak2', company: 'Petulak II' })], { pocty: {} });
    const v = await D.diagnostika(dva, { hrac: 98 });
    ok('druhý účet pod stejným e-mailem se najde', v.dvojnici.length === 1
      && v.dvojnici[0].id === 99, JSON.stringify(v.dvojnici.map((x) => x.id)));
    ok('a je v přehledu vidět', D.tisk(v, LIMITY.STAV_MAX).indexOf('POZOR') >= 0);
  }

  // ── 6. Infolinka: proč ji druhé zařízení nevidí ───────────────────────────
  // Čas na lince žije v uložené hře (S.linkaDo), ne na serveru. Jednorázový
  // balíček se připíše tam, kde si ho hráč vyzvedl. Předplatné platí všude.
  {
    ok('hra drží čas na lince ve stavu', /S\.linkaDo = od \+ pridat/.test(hra));
    ok('předplatné se naproti tomu bere ze serveru',
      /function linkaPredplatne/.test(hra) && /PREDPLATNE/.test(hra));
    const t = D.tisk(await D.diagnostika(fake([HRAC()], {
      pocty: {}, karty: [{ kind: 'linka30d', purchase_id: 7, created_at: new Date() }]
    }), { hrac: 98 }), LIMITY.STAV_MAX);
    ok('koupené balíčky linky jsou v přehledu', t.indexOf('linka30d') >= 0);
    ok('a je u toho napsané, proč je druhé zařízení nevidí',
      t.indexOf('Předplatné') >= 0 && t.indexOf('neobjeví') >= 0);
  }

  // ── 7. Denní odměnu server nehlídá ────────────────────────────────────────
  // Pojistka proti tichému předpokladu: kdyby se to někdy doplnilo, tenhle
  // test spadne a odpověď hráči se opraví spolu s ním.
  {
    ok('denní odměna se zapisuje jen do stavu v prohlížeči',
      /S\.denni = \{ den: denniDen\(\), kdy: dnesKlic\(0\) \}/.test(hra));
    ok('server o denní odměně neví',
      !/denni/.test(ucet.slice(ucet.indexOf("router.put('/account/state'"),
        ucet.indexOf("router.put('/account/state'") + 4000)));
  }

  // ── 8. Záloha a stránka ───────────────────────────────────────────────────
  {
    ok('záloha se stahuje jako soubor', admin.indexOf('Content-Disposition') >= 0
      && admin.indexOf('attachment; filename=') >= 0);
    ok('a nese verzi stavu, ať se pozná, co se zálohovalo',
      admin.indexOf("'-rev' + p.state_rev") >= 0);
    ok('obě cesty jsou GET, žádný POST', admin.indexOf("router.get('/stav-hrace'") >= 0
      && admin.indexOf("router.post('/stav-hrace'") < 0);
    ok('stránka posílá cookie, jinak by hlásila Nepřihlášen',
      (stranka.match(/credentials: 'same-origin'/g) || []).length >= 1);
    ok('stránka nemá žádné tlačítko, které by něco měnilo',
      stranka.indexOf("method: 'POST'") < 0 && stranka.indexOf('ostro') < 0);
    // Adresa vepsaná do řádku prohlížeče končila u nepřihlášeného hláškou
    // „chybí token" a vypadalo to jako chyba nástroje. Záloha proto musí jít
    // stejnou cestou jako náhled — přes fetch s cookie.
    ok('záloha se stahuje přes fetch, ne otevřením adresy',
      stranka.indexOf('window.open(') < 0
      && (stranka.match(/credentials: 'same-origin'/g) || []).length >= 2);
    ok('a nepřihlášenému se místo JSONu poradí',
      /NEPRIHLASEN/.test(stranka) && /app\.holyos\.cz/.test(stranka)
      && /status !== 401 && r\.status !== 403\) return r;/.test(stranka));
    // 401 a 403 jsou dvě různé věci. Splácnuté do jedné hlášky poslaly
    // Tomáše dvakrát se přihlašovat, přestože přihlášený byl.
    ok('403 se nehlásí jako nepřihlášení',
      /status === 403/.test(stranka)
      && stranka.indexOf('r.status === 401 || r.status === 403') < 0);
    ok('a řekne se, že účet do herní administrace nesmí',
      /nesm[íi]/.test(stranka) && /Holého/.test(stranka));
    // Povinné dvoufaktorové ověření zavře CELÝ HolyOS kromě /api/auth/* a
    // vrátí 403. Bez tohohle rozlišení to vypadá, že je rozbitá tahle
    // stránka, a člověk se zbytečně přihlašuje dokola.
    ok('povinné 2FA se pozná podle kódu, ne podle textu',
      /2FA_REQUIRED/.test(stranka));
    ok('a řekne se, že přihlášený je a kde si to zapnout',
      /dvoufaktorov/.test(stranka) && /Zabezpe/.test(stranka));
    ok('hláška nikdy nehádá — vždy ukáže, co řekl server',
      /j\.error/.test(stranka) && /Server řekl/.test(stranka));
    // Funkce ze stránky, puštěná doopravdy: tři různé odpovědi, tři různé rady.
    const vm2 = require('vm');
    const ctxH = { NEPRIHLASEN: 'NEPRIHLASEN', String: String };
    vm2.createContext(ctxH);
    vm2.runInContext(stranka.slice(stranka.indexOf('function hlaskaZ('),
      stranka.indexOf('function zkontroluj(')), ctxH);
    const h401 = ctxH.hlaskaZ(401, { error: 'Nepřihlášen — chybí token' });
    const h403 = ctxH.hlaskaZ(403, { error: 'Do této sekce nemáš přístup.' });
    const h2fa = ctxH.hlaskaZ(403, { error: 'Zapněte si dvoufaktorové ověření',
      code: '2FA_REQUIRED' });
    ok('401 radí přihlásit se', h401.indexOf('NEPRIHLASEN') === 0
      && h401.indexOf('chybí token') > 0);
    ok('403 bez kódu radí jiný účet', /Holého/.test(h403) && !/dvoufaktor/.test(h403));
    ok('403 s kódem 2FA radí zapnout 2FA a netvrdí, že nejsi přihlášený',
      /dvoufaktorov/.test(h2fa) && /Zabezpe/.test(h2fa)
      && h2fa.indexOf('NEPRIHLASEN') < 0 && !/Holého/.test(h2fa));
  }

  // ── 9. Neexistující hráč ──────────────────────────────────────────────────
  {
    const v = await D.diagnostika(fake([], {}), { hrac: 1234 });
    ok('neexistující hráč se řekne slušně', /neexistuje/.test(v.chyba || ''));
    const b = await D.diagnostika(fake([], {}), {});
    ok('chybějící id taky', /id hráče/.test(b.chyba || ''));
  }

  // ── 10. Hlášky z hráčova prohlížeče ───────────────────────────────────────
  // Tohle je na celé diagnostice to nejdůležitější: když se tam opakuje
  // „ulozeni", hra se neukládá a dvě zařízení se nemají jak potkat. Bez
  // tohohle řádku se na reklamaci odpovídá dohadem.
  {
    CHYBY_TEST = [
      { player_id: 98, typ: 'ulozeni', text: 'Stav hry je na server moc velký (3412 kB)',
        detail: { status: 413 }, pocet: 184, poprve: '2026-12-10T08:00:00Z', naposledy: '2026-12-15T06:12:00Z' },
      { player_id: 7, typ: 'ulozeni-sit', text: 'cizí hráč', detail: {}, pocet: 2,
        poprve: '2026-12-14T08:00:00Z', naposledy: '2026-12-14T09:00:00Z' }
    ];
    const t = D.tisk(await D.diagnostika(fake([HRAC()], { pocty: {} }), { hrac: 98 }), LIMITY.STAV_MAX);
    ok('hlášky hráčova prohlížeče jsou vidět', t.indexOf('ulozeni') >= 0
      && t.indexOf('moc velk') >= 0);
    ok('i s počtem a kdy naposledy', t.indexOf('×184') >= 0 && t.indexOf('15. 12. 2026') >= 0);
    ok('i s odpovědí serveru', t.indexOf('413') >= 0);
    ok('hlášky cizích hráčů se nepletou', t.indexOf('cizí hráč') < 0);
    CHYBY_TEST = [];
    const t2 = D.tisk(await D.diagnostika(fake([HRAC()], { pocty: {} }), { hrac: 98 }), LIMITY.STAV_MAX);
    ok('a když nic nehlásil, nic se nevymýšlí', /Nic\. Bu/.test(t2));
  }

  console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
  process.exit(chyb ? 1 : 0);
})();
