// Investorská zóna — „Čekárna pro spolumajitele" pro registrované zájemce (před otevřením emise).
// Investiční čísla a nezávazná rezervace akcií jsou jen tady (po registraci), vždy s upozorněním na rizika.
'use strict';
const S = require('./stranky');
const { ic, esc, odst, datum, F } = S;
const kc = (n) => Math.round(Number(n) || 0).toLocaleString('cs-CZ').replace(/\s/g, ' ') + ' Kč';
const ks = (n) => (Number(n) || 0).toLocaleString('cs-CZ').replace(/\s/g, ' ');

const CSS2 = `
.uvod .f{position:relative}.vizt{position:absolute;right:12px;bottom:12px;background:rgba(0,0,0,.55);color:#fff;font-size:12px;padding:3px 9px;border-radius:6px;letter-spacing:.02em}
.akt{display:grid;grid-template-columns:1.1fr 1fr;background:#fff;border-radius:var(--r);overflow:hidden;box-shadow:var(--sh);margin-top:20px;min-height:220px}.akt .f{position:relative;background:center/cover no-repeat}
.akt .t{padding:24px 28px;display:flex;flex-direction:column;gap:6px;justify-content:center;border-left:3px solid var(--gold2)}.akt .t .ico{width:26px;height:26px;color:var(--gold)}.akt h3{font-family:Outfit,sans-serif;color:var(--g);font-size:22px;margin:4px 0}.akt p{margin:0;color:var(--ink2)}.akt a{color:var(--g);font-weight:700;margin-top:6px}
@media(max-width:820px){.akt{grid-template-columns:1fr}.akt .f{min-height:200px}.akt .t{border-left:0;border-top:3px solid var(--gold2)}}
body{background:#f6f2e8}.zl-app{display:grid;grid-template-columns:250px 1fr;min-height:100vh}
.side{background:linear-gradient(180deg,#0d4532,#003D29 40%,#072a1e);color:#fff;padding:26px 16px;display:flex;flex-direction:column;position:sticky;top:0;height:100vh}
.side .logo{flex-direction:column;gap:8px;align-items:center;margin-bottom:28px}.side .mk{font-size:46px}.side .mk i{color:#fff}.side .wm{color:#fff;font-size:12.5px}
.side nav a{display:flex;align-items:center;gap:13px;color:rgba(255,255,255,.88);text-decoration:none;padding:11px 14px;border-radius:12px;font-size:15.5px;margin-bottom:4px}
.side nav a:hover{background:rgba(255,255,255,.07);color:#fff}.side nav a.on{background:linear-gradient(180deg,#f3d48a,#d9b25c);color:#132;font-weight:700}
.side nav a .ico{width:22px;height:22px}.side hr{border:0;border-top:1px solid rgba(212,181,106,.35);margin:16px 8px}
.side .pod{margin-top:auto;border:1px solid rgba(212,181,106,.45);border-radius:12px;padding:12px 14px;font-size:13.5px;display:flex;gap:10px;align-items:flex-start}.side .pod a{color:#fff;text-decoration:none}.side .pod .ico{color:var(--gold2)}
.top{display:flex;align-items:center;gap:16px;padding:14px 30px;background:#fff;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:20}
.top .t{display:flex;gap:12px;align-items:center}.top .t .ico{color:var(--gold);width:30px;height:30px}.top b{font-size:19px;display:block;line-height:1.2}.top small{color:var(--ink2)}
.top .u{margin-left:auto;display:flex;gap:12px;align-items:center}.top .av{width:42px;height:42px;border-radius:50%;border:1.5px solid var(--line);display:grid;place-items:center;color:var(--ink2)}
.top .u b{font-size:15.5px}.top .u a{font-size:13.5px;color:var(--ink2)}
.obsah{padding:26px 30px 50px;max-width:1340px}
.uvod{display:grid;grid-template-columns:1fr 1.05fr;background:#fff;border-radius:var(--r);overflow:hidden;box-shadow:var(--sh);min-height:250px}
.uvod .tx{padding:30px 34px}.uvod h1{font-size:clamp(28px,3vw,42px);font-family:Outfit,sans-serif;font-weight:700;color:var(--ink)}.uvod h1 em{color:var(--gold)}
.uvod .f{background:center/cover no-repeat;clip-path:polygon(12% 0,100% 0,100% 100%,0 100%)}
.krok{display:flex;align-items:stretch;gap:10px;margin-top:6px}.krok>.a{align-self:center;color:var(--gold);flex:0 0 auto}.krok>.a .ico{width:22px;height:22px}
.krok a.k{text-decoration:none;color:inherit;cursor:pointer;transition:transform .15s,box-shadow .15s}.krok a.k:hover{transform:translateY(-2px);box-shadow:0 10px 24px -12px rgba(11,61,44,.35)}
.krok .k{flex:1;border:1px solid var(--line);border-radius:14px;padding:16px 12px;text-align:center;background:#fff;display:flex;flex-direction:column;align-items:center}
.krok .k .n{width:30px;height:30px;border-radius:50%;background:#e9e6df;color:var(--ink2);display:grid;place-items:center;font-weight:700;align-self:flex-start;margin-bottom:-8px}
.krok .k .ico{width:40px;height:40px;color:var(--ink2);stroke-width:1.3;margin:2px 0 8px}.krok .k b{font-size:17px;line-height:1.2;margin-bottom:6px}.krok .k span{font-size:14px;color:var(--ink2);line-height:1.4;flex:1}
.krok .k .st{margin-top:12px;font-size:13.5px;background:#f4f1ea;border-radius:8px;padding:7px 10px;width:100%;display:flex;gap:6px;justify-content:center;align-items:center}.krok .k .st .ico{width:15px;height:15px;margin:0}
.krok .k.ok{background:#eef6f0;border-color:#cfe3d5}.krok .k.ok .n{background:var(--g);color:#fff}.krok .k.ok .ico{color:var(--g)}.krok .k.ok .st{background:transparent;color:var(--g);font-weight:700}
.krok .k.ted{background:#fdf6e4;border:1.5px solid var(--gold2);box-shadow:0 6px 18px -10px rgba(184,150,62,.6)}.krok .k.ted .n{background:var(--gold);color:#fff}.krok .k.ted .ico{color:var(--gold)}.krok .k.ted .st{background:linear-gradient(180deg,#f3d48a,#d9b25c);font-weight:700;color:#132}
.rez{display:grid;grid-template-columns:1fr 330px;gap:20px;margin-top:20px}
.rez .b{background:var(--g);color:#fff;border-radius:var(--r);display:flex;align-items:center;gap:18px;padding:20px 24px}.rez .b>.ico{width:46px;height:46px;color:var(--gold2);stroke-width:1.3}.rez .b .btn .ico{width:20px;height:20px;color:#132}.rez .b h2{color:#fff;font-family:Outfit,sans-serif;font-size:23px;margin:0}.rez .b p{margin:2px 0 0;color:rgba(255,255,255,.85)}
.rez .c{background:#fff;border-radius:var(--r);box-shadow:var(--sh);display:flex;gap:14px;align-items:center;padding:18px 20px}.rez .c .ico{width:40px;height:40px;color:var(--gold)}.rez .c b{font-size:18px;color:var(--g)}
.rez .b .btn{flex:0 0 auto}
.souh{display:grid;grid-template-columns:1fr 1.15fr;gap:20px;margin-top:20px}
.velke{display:flex;gap:0;margin:6px 0 14px}.velke>div{flex:1;padding:0 14px;border-left:1px solid var(--line)}.velke>div:first-child{border-left:0;padding-left:0}.velke b{display:block;font-size:26px;color:var(--g);line-height:1.15}.velke span{font-size:13.5px;color:var(--ink2)}
.hist{list-style:none;margin:0;padding:0}.hist li{display:flex;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line);font-size:15px}.hist li:last-child{border-bottom:0}
.hist .av2{width:36px;height:36px;border-radius:50%;background:#eef6f0;color:var(--g);display:grid;place-items:center;font-weight:700;font-size:13px;flex:0 0 auto}.hist .ja .av2{background:var(--gold);color:#fff}.hist small{color:var(--ink2);display:block;font-size:12.5px}.hist .c{margin-left:auto;font-weight:700;color:var(--g);white-space:nowrap}
.schody{display:flex;align-items:flex-end;gap:10px;height:190px;margin:26px 0 8px}.schody>div{flex:1;border-radius:8px 8px 0 0;background:#e4ddcb;position:relative;display:flex;align-items:flex-end;justify-content:center;padding-bottom:8px;color:var(--ink);font-weight:700;font-size:13px}
.schody>div.akt{background:linear-gradient(180deg,#f3d48a,#d9b25c)}.schody>div.done{background:var(--g);color:#fff}.schody>div i{position:absolute;top:-24px;left:0;right:0;text-align:center;font-style:normal;font-size:13.5px;color:var(--ink);font-weight:700;white-space:nowrap}
.schody-osa{display:flex;gap:10px}.schody-osa span{flex:1;text-align:center;font-size:13px;color:var(--ink2);line-height:1.3}
.prin{display:flex;align-items:stretch;background:#fff;border-radius:var(--r);box-shadow:var(--sh);margin-top:20px;padding:18px 10px}.prin>div{flex:1;text-align:center;padding:4px 12px;border-left:1px solid var(--line);font-size:15px}.prin>div:first-child{flex:1.3;border-left:0;text-align:left;display:flex;gap:14px;align-items:center}
.prin .ico{width:34px;height:34px;color:var(--gold);stroke-width:1.4;margin:0 auto 6px}.prin>div:first-child .ico{width:44px;height:44px;margin:0}.prin h3{font-family:Outfit,sans-serif;font-size:20px;margin:0;color:var(--ink)}
.upoz{font-size:13px;color:var(--ink2);margin-top:22px;border-top:1px solid var(--line);padding-top:14px}
@media(max-width:700px){.tab.em thead{display:none}.tab.em tr{display:grid;grid-template-columns:1fr 1fr;gap:4px 12px;padding:14px 0;border-bottom:1px solid var(--line)}.tab.em td{border:0;padding:2px 0;font-size:14.5px}.tab.em td:first-child{grid-column:1/-1;font-size:17px}.tab.em td[data-l]:before{content:attr(data-l);display:block;font-size:11.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink2)}}
.tab{width:100%;border-collapse:collapse;font-size:15px}.tab th,.tab td{padding:11px 10px;border-bottom:1px solid var(--line);text-align:left}.tab th{font-size:12.5px;text-transform:uppercase;letter-spacing:.06em;color:var(--ink2)}
.stv{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12.5px;font-weight:700;background:#eee}.stv.probiha{background:#e6f2ec;color:#0d5a3b}.stv.pripravovana{background:#fbf0d6;color:#7a5a12}.stv.ukoncena{background:#eceae4;color:#555}
.bar{height:12px;background:#ece6d6;border-radius:99px;overflow:hidden}.bar i{display:block;height:100%;background:linear-gradient(90deg,var(--g),var(--g2))}
details.faq{border-bottom:1px solid var(--line);padding:14px 0}details.faq summary{font-weight:700;cursor:pointer;font-size:16.5px}details.faq p{margin:10px 0 0;color:var(--ink)}
.mob{display:none}
@media(max-width:1100px){.krok{flex-wrap:wrap}.krok>.a{display:none}.krok .k{flex:1 1 30%}.prin{flex-wrap:wrap}.prin>div{flex:1 1 30%;border-left:0;padding:10px}.prin>div:first-child{flex-basis:100%}}
@media(max-width:900px){.rez .b{flex-wrap:wrap}.rez .b .btn{width:100%}.souh{grid-template-columns:1fr}.velke{flex-wrap:wrap;row-gap:12px}.velke>div{flex:1 1 45%}.velke>div:nth-child(3){border-left:0;padding-left:0}.zl-app{display:block}.side{position:static;height:auto;padding:12px 14px;flex-direction:row;flex-wrap:wrap;align-items:center;gap:10px}.side .logo{flex-direction:row;margin:0}.side .mk{font-size:30px}
 .side nav{display:none;flex-basis:100%}.side nav.open{display:block}.side hr,.side .pod{display:none}.mob{display:grid;place-items:center;margin-left:auto;width:42px;height:42px;border:1px solid rgba(255,255,255,.3);border-radius:10px;background:none;color:#fff}
 .top{position:static;padding:12px 16px;flex-wrap:wrap}.obsah{padding:16px 14px 40px}.uvod{grid-template-columns:1fr}.uvod .f{min-height:170px;clip-path:none;order:-1}.uvod .tx{padding:22px}.rez{grid-template-columns:1fr}.krok .k{flex:1 1 45%}}
@media(max-width:520px){.krok .k{flex-basis:100%}.prin>div{flex-basis:45%}.top .t small{display:none}}
`;

const MENU = [['', 'home', 'Čekárna pro spolumajitele'], ['emise', 'chat', 'O emisi'], ['vize', 'sun', 'Naše vize a strategie', '/vize'], ['model', 'bars', 'Investiční model'], ['aktuality', 'news', 'Aktuality'], ['faq', 'help', 'FAQ']];
const MENU2 = [['profil', 'user', 'Můj profil'], ['bezpecnost', 'shield', 'Zabezpečení']];
const STAV_POPIS = { registrovan: 'Registrovaný zájemce', rezervace: 'Zájemce s rezervací', overen: 'Ověřený zájemce', potvrzeno: 'Potvrzená rezervace', akcionar: 'Spolumajitel' };

function layout(d, sekce, titulek, telo) {
  const z = d.zajemce, sp = d.spolecnost || {}, pod = d.podpora || {};
  const odkaz = ([k, i, n, ext]) => `<a href="${ext || '/zona' + (k ? '/' + k : '')}"${k === sekce ? ' class="on"' : ''}>${ic(i)}${n}</a>`;
  return `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(titulek)} — Investorská zóna ELVIOS CORP</title><link rel="icon" href="/img/favicon.png" type="image/png"><link rel="stylesheet" href="/img/fonty/fonty.css"><style>${S.CSS}${CSS2}</style></head><body>
<div class="zl-app"><aside class="side"><a class="logo" href="/" aria-label="ELVIOS CORP"><span class="mk"><i>E</i><b></b><em>C</em></span><span class="wm">ELVIOS CORP</span></a>
<button class="mob" type="button" aria-label="Menu" onclick="document.querySelector('.side nav').classList.toggle('open')">${ic('menu')}</button>
<nav>${MENU.map(odkaz).join('')}<hr>${MENU2.map(odkaz).join('')}<a href="/zona/odhlasit">${ic('arrow')}Odhlásit se</a></nav>
<div class="pod">${ic('chat')}<div><b>Podpora pro investory</b><br><a href="mailto:${esc(pod.email || sp.email || 'info@elvios-corp.com')}">${esc(pod.email || sp.email || 'info@elvios-corp.com')}</a>${pod.telefon ? '<br>' + esc(pod.telefon) : ''}</div></div></aside>
<div><div class="top"><div class="t">${ic('lock')}<div><b>Čekárna pro spolumajitele</b><small>${esc(sp.nazev || 'ELVIOS CORP a.s.')} – před otevřením emise</small></div></div>
<div class="u"><span class="av">${ic('user')}</span><div><b>${esc(z.jmeno + ' ' + z.prijmeni)}</b><br><small>${esc(STAV_POPIS[z.stav] || 'Registrovaný zájemce')}</small></div></div></div>
<div class="obsah">${d.zprava ? `<div class="msg ${/^err:/.test(d.zprava) ? 'err' : 'ok'}">${esc(d.zprava.replace(/^(ok|err):/, ''))}</div>` : ''}${telo}
<p class="upoz">${esc((d.cekarna && d.cekarna.upozorneni) || '')}</p></div></div></div></body></html>`;
}

const emiseCekarny = (d) => (d.emise || []).find((x) => x.id === (d.cekarna || {}).emise_id) || (d.emise || [])[0] || null;

// Poslední aktualita (veřejná nebo pro zájemce) s fotkou recepce
function aktualitaKarta(d) {
  const x = (d.oznameni || []).filter((o) => o.pro !== 'koncept').slice().sort((a, b) => String(b.datum).localeCompare(String(a.datum)))[0];
  const t = x ? String(x.text || '').replace(/\s+/g, ' ').trim() : '';
  return `<div class="akt"><div class="f" style="background-image:url(${F('cek-lobby')})"><span class="vizt">Vizualizace</span></div><div class="t"><div style="display:flex;gap:10px;align-items:center;color:var(--g)">${ic('mega')}<b style="font-family:Outfit,sans-serif;font-size:20px">Aktuality</b></div>
${x ? `<small style="color:var(--ink2)">${datum(x.datum)}</small><h3>${esc(x.nadpis)}</h3><p>${esc(t.length > 260 ? t.slice(0, 260).replace(/\s\S*$/, '') + '…' : t)}</p><a href="/zona/aktuality">Všechny aktuality →</a>`
    : `<h3>O dalším postupu vás budeme informovat</h3><p>O otevření emise, jejích parametrech a dalších krocích vás budeme včas informovat e-mailem a zde v investorské zóně.</p>`}</div></div>`;
}
function prehled(d) {
  const z = d.zajemce, c = d.cekarna || {}, st = ['registrovan', 'rezervace', 'overen', 'potvrzeno', 'akcionar'].indexOf(z.stav);
  const K = [['user', 'Vytvořte si účet', 'Registrace je zdarma a nezavazuje vás k investici.', 'Dokončeno', 'Nyní na řadě'],
    ['layers', 'Rezervujte si akcie', 'Vyberte počet akcií a orientační výši investice.', 'Rezervováno', 'Nyní na řadě'],
    ['idcard', 'Ověřte svou totožnost', 'Rychlé a bezpečné ověření dle regulatorních požadavků.', 'Ověřeno', 'Po rezervaci'],
    ['sign', 'Potvrďte rezervaci', 'Elektronicky potvrďte rezervaci a podmínky emise.', 'Potvrzeno', 'Po ověření'],
    ['users', 'Vstupte do spolumajitelské zóny', 'Získejte přístup k vašim akciím, dividendám a dalším funkcím.', 'Aktivní', 'Po potvrzení']];
  const kroky = K.map(([i, b, s, hot, ceka], k) => {
    const stav = k <= st ? 'ok' : k === st + 1 ? 'ted' : '';
    // Aktuální (a hotové) kroky jsou proklikávací — vedou na stránku, kde se krok dělá
    const kam = ['/zona/profil', '/zona/rezervace', '/zona/overeni', '/zona/potvrzeni', '/akcionar'][k];
    const zadano = k === 2 && stav === 'ted' && z.overeni_zadost;
    const stx = stav === 'ok' ? ic('check') + hot : stav === 'ted' ? (zadano ? ic('clock') + 'Žádost odeslána' : 'Nyní na řadě' + ic('arrow')) : ic('lock') + ceka;
    const tag = stav ? 'a' : 'div';
    return `<${tag} class="k ${stav}"${stav ? ` href="${kam}"` : ''}><span class="n">${k + 1}</span>${ic(i)}<b>${b}</b><span>${s}</span><div class="st">${stx}</div></${tag}>`;
  }).join(`<span class="a">${ic('arrow')}</span>`);
  const em = emiseCekarny(d);
  const odpocet = c.otevreni ? `<div class="c">${ic('clock')}<div><span>Otevření investorské zóny</span><br><b id="odp" data-cil="${esc(c.otevreni)}">…</b></div></div>
<script>(function(){var e=document.getElementById('odp');var cil=new Date(e.dataset.cil.length>10?e.dataset.cil:e.dataset.cil+'T00:00');function t(){var x=cil-new Date();if(x<=0){e.textContent='Právě probíhá';return}var dd=Math.floor(x/864e5),h=Math.floor(x%864e5/36e5),m=Math.floor(x%36e5/6e4);e.textContent='za '+dd+' dní '+h+' hodin '+m+' minut'}t();setInterval(t,30000)})();</script>`
    : `<div class="c">${ic('clock')}<div><span>Otevření emise</span><br><b>Termín oznámíme e-mailem</b></div></div>`;
  return layout(d, '', 'Čekárna', `<div class="uvod"><div class="tx"><h1>Vítejte v čekárně pro spolumajitele <em>ELVIOS CORP a.s.</em></h1>
<p style="font-size:17px">Jste mezi prvními, kdo mají možnost nezávazně si rezervovat akcie před otevřením emise a stát se spolumajitelem rostoucí evropské sítě samoobslužných prádelen.</p></div><div class="f" style="background-image:url(${F('cek-budova')});background-position:62% 45%"><span class="vizt">Vizualizace</span></div></div>
<div class="ka" style="margin-top:20px"><div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-bottom:16px">${ic('rocket').replace('class="ico"', 'class="ico" style="width:40px;height:40px;color:var(--gold)"')}<h2 style="margin:0;font-family:Outfit,sans-serif">Váš onboarding</h2><span style="flex:1;height:1.5px;background:var(--gold2);min-width:40px"></span><span style="color:var(--ink2)">Postup k rezervaci akcií a vstupu do spolumajitelské zóny</span></div>
<div class="krok">${kroky}</div></div>
<div class="rez"><div class="b">${ic('layers')}<div style="flex:1"><h2>${z.rezervace ? 'Vaše rezervace: ' + ks(z.rezervace.pocet) + ' akcií' : 'Rezervujte si akcie ještě dnes'}</h2><p>${z.rezervace ? 'Rezervaci můžete kdykoli upravit.' : 'Zajistěte si přednostní zájem o akcie v ' + esc(em ? em.nazev : '1. emisi') + '.'}</p></div>${c.rezervace_zapnuta ? `<a class="btn zl" href="/zona/rezervace">${ic('clock')}${z.rezervace ? 'Upravit rezervaci' : 'Rezervovat akcie'}${ic('arrow')}</a>` : ''}</div>${odpocet}</div>
${souhrnRez(d)}${schodyEmisi(d)}
${aktualitaKarta(d)}
<div class="prin"><div>${ic('target')}<h3>Co vám přinese spolumajitelská zóna?</h3></div>${[['sign', 'Přehled vašich akcií'], ['coins', 'Výplata dividend<br><small>(podle dividendové politiky)</small>'], ['chartup', 'Vývoj hodnoty investice'], ['users', 'Účast na valných hromadách'], ['doc', 'Exkluzivní dokumenty a materiály']].map(([i, t]) => `<div>${ic(i)}${t}</div>`).join('')}</div>`);
}

const kdyRel = (d) => { const m = Math.round((Date.now() - new Date(d)) / 6e4); return m < 1 ? 'právě teď' : m < 60 ? 'před ' + m + ' min' : m < 1440 ? 'před ' + Math.round(m / 60) + ' h' : datum(d); };
function souhrnRez(d) {
  const r = d.rezervace_souhrn; if (!r) return '';
  const pr = r.pocet_emise ? Math.round(r.pocet_akcii / r.pocet_emise * 100) : 0;
  return `<div class="souh"><div class="ka"><h3 style="font-family:Outfit,sans-serif;display:flex;gap:10px;align-items:center">${ic('pie')}Aktuálně rezervováno${r.emise ? ' — ' + esc(r.emise) : ''}</h3>
<div class="velke"><div><b>${ks(r.pocet_akcii)}</b><span>akcií${r.pocet_emise ? ' z ' + ks(r.pocet_emise) : ''}</span></div><div><b>${kc(r.castka)}</b><span>orientační objem</span></div><div><b>${ks(r.zajemcu)}</b><span>zájemců s rezervací</span></div></div>
${r.pocet_emise ? `<div class="bar"><i style="width:${Math.min(100, pr)}%"></i></div><p style="display:flex;justify-content:space-between;gap:10px;margin:8px 0 0;font-size:14px;color:var(--ink2)"><span>${r.pocet_akcii > r.pocet_emise ? `<b style="color:var(--g)">Zájem převyšuje emisi ${(r.pocet_akcii / r.pocet_emise).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })}×</b>` : `zájem o ${pr} % emise`}</span><span>emise: ${ks(r.pocet_emise)} akcií</span></p>` : ''}
<div class="box2" style="margin-top:14px;background:#fdf6e4">${ic('info')}<span style="font-size:14.5px">Rezervace jsou nezávazné a <b>bez limitu</b>. Akcie se po spuštění plateb přidělují podle pořadí plateb — <b>kdo dříve zaplatí, ten je získá</b> za podmínek dané emise. Když se emise vyprodá, další akcie lze koupit v následující emisi za její (vyšší) cenu.</span></div></div>
<div class="ka"><h3 style="font-family:Outfit,sans-serif;display:flex;gap:10px;align-items:center">${ic('clock')}Historie rezervací</h3>
${r.posledni.length ? `<ul class="hist">${r.posledni.map((x) => `<li${x.ja ? ' class="ja"' : ''}><span class="av2">${esc((x.jmeno.match(/\p{L}/gu) || []).slice(0, 2).join('').toUpperCase() || '•')}</span><div><b>${esc(x.jmeno)}${x.ja ? ' (vy)' : ''}</b> rezervoval(a) ${ks(x.pocet)} akcií<small>${kdyRel(x.kdy)}</small></div><span class="c">${kc(x.castka)}</span></li>`).join('')}</ul>` : '<p style="color:var(--ink2)">Zatím žádné rezervace. Buďte první.</p>'}</div></div>`;
}
const STAV_EM = { pripravovana: 'Připravuje se', probiha: 'Probíhá', ukoncena: 'Ukončena' };
function schodyEmisi(d) {
  const l = d.emise || []; if (!l.length) return '';
  const max = Math.max(...l.map((x) => x.cena || 0)) || 1, min = Math.min(...l.map((x) => x.cena || 0));
  const akt = (d.cekarna || {}).emise_id;
  const narust = min && max > min ? Math.round((max / min - 1) * 100) : 0;
  return `<div class="ka" style="margin-top:20px"><h3 style="font-family:Outfit,sans-serif;display:flex;gap:10px;align-items:center">${ic('chartup')}Plán emisí — cena akcie postupně roste</h3>
<p style="margin:4px 0 0">Každá další emise je plánovaná za vyšší cenu za akcii${narust ? ` — od první k poslední emisi o ${narust} %` : ''}. Akcie se v každé emisi přidělují podle pořadí plateb; jakmile se emise vyprodá, další nákup je možný až v následující emisi za vyšší cenu. Kdo vstoupí dřív, získá akcie za nižší cenu.</p>
<div class="schody">${l.map((x) => `<div class="${x.id === akt ? 'akt' : x.stav === 'ukoncena' ? 'done' : ''}" style="height:${Math.max(18, Math.round((x.cena || 0) / max * 100))}%"><i>${kc(x.cena)}</i>${x.id === akt ? 'teď' : ''}</div>`).join('')}</div>
<div class="schody-osa">${l.map((x) => `<span><b style="color:var(--ink)">${esc(x.nazev)}</b><br>${ks(x.pocet)} akcií<br>${esc(STAV_EM[x.stav] || '')}</span>`).join('')}</div>
<p class="pozn">Plánované ceny jednotlivých emisí. Rozhoduje o nich představenstvo a mohou se změnit; nejde o příslib zhodnocení.</p></div>`;
}

function rezervace(d) {
  const z = d.zajemce, c = d.cekarna || {}, em = emiseCekarny(d), r = z.rezervace || {};
  return layout(d, '', 'Rezervace akcií', `<div class="g2 gx" style="--c:1.2fr 1fr;align-items:start"><div class="ka"><h2 style="font-family:Outfit,sans-serif">Nezávazná rezervace akcií</h2><div class="cara"></div>
${!c.rezervace_zapnuta ? '<p>Rezervace teď nejsou otevřené. Dáme vám vědět e-mailem.</p>' : `<form method="post" action="/zona/rezervace">
<p>Emise: <b>${esc(em ? em.nazev : '—')}</b>${em && em.cena ? ` · cena 1 akcie <b>${kc(em.cena)}</b>` : ''}</p>
<label class="f">Počet akcií *</label><input class="in" type="number" name="pocet" id="poc" min="${c.min_akcii}" ${c.max_akcii ? `max="${c.max_akcii}"` : ''} step="1" required value="${esc(r.pocet || '')}">
${em && em.cena ? `<p style="margin:8px 0 0">Orientační výše investice: <b id="cas">${r.pocet ? kc(r.pocet * em.cena) : '—'}</b></p><script>(function(){var p=document.getElementById('poc'),o=document.getElementById('cas');p.oninput=function(){var n=parseInt(p.value,10)||0;o.textContent=n?(n*${Number(em.cena)}).toLocaleString('cs-CZ')+' Kč':'—'}})();</script>` : ''}
<label class="f">Poznámka <small>(nepovinné)</small></label><textarea class="in" name="poznamka" rows="3" maxlength="500">${esc(r.poznamka || '')}</textarea>
<label class="chk"><input type="checkbox" name="souhlas" value="1" required><span>Beru na vědomí, že rezervace je <b>nezávazný projev zájmu</b>, nejde o úpis akcií a <b>nezaručuje přidělení akcií</b> — po spuštění plateb je získá ten, kdo dříve zaplatí. Investice do akcií je spojena s rizikem včetně možné ztráty.</span></label>
<button class="btn zl" type="submit" style="width:100%">${ic('layers')}${z.rezervace ? 'Uložit změnu rezervace' : 'Odeslat rezervaci'}${ic('arrow')}</button></form>`}</div>
<div class="ka"><h3>Co bude následovat</h3><ul class="fajf">${['Rezervaci evidujeme a pošleme vám potvrzení e-mailem.', 'Před spuštěním plateb vás kontaktujeme kvůli ověření totožnosti.', 'Podmínky emise obdržíte před tím, než se rozhodnete akcie upsat.', 'Rezervovat můžete libovolný počet akcií. Akcie se přidělují podle pořadí plateb — kdo dříve zaplatí, získá je za podmínek dané emise. Když se emise vyprodá, můžete pokračovat v další emisi za její (vyšší) cenu.', 'Rezervaci můžete kdykoli změnit, případně zrušit e-mailem na podporu.'].map((x) => `<li>${ic('check')}${x}</li>`).join('')}</ul></div></div>`);
}

function emise(d) {
  const a = d.akcie || {}, c = d.cekarna || {};
  const rad = (d.emise || []).map((x) => `<tr><td><b>${esc(x.nazev)}</b>${x.id === c.emise_id ? ' <span class="stv pripravovana">pro rezervace</span>' : ''}</td><td data-l="Období">${x.od ? datum(x.od) : '—'}${x.do ? ' – ' + datum(x.do) : ''}</td><td data-l="Cena akcie">${kc(x.cena)}</td><td data-l="Počet">${ks(x.pocet)} ks</td><td data-l="Objem">${kc(x.cena * x.pocet)}</td><td data-l="Stav"><span class="stv ${esc(x.stav)}">${({ pripravovana: 'Připravuje se', probiha: 'Probíhá', ukoncena: 'Ukončena' })[x.stav] || ''}</span></td></tr>`).join('');
  return layout(d, 'emise', 'O emisi', `<div class="ka"><h2 style="font-family:Outfit,sans-serif">Plán emisí akcií</h2><div class="cara"></div>
<div style="overflow-x:auto"><table class="tab em"><thead><tr><th>Emise</th><th>Období</th><th>Cena akcie</th><th>Počet</th><th>Objem</th><th>Stav</th></tr></thead><tbody>${rad || '<tr><td colspan="6">Plán emisí doplníme.</td></tr>'}</tbody></table></div></div>
<div class="g2" style="margin-top:20px"><div class="ka"><h3>Investorské akcie</h3><ul class="fajf"><li>${ic('check')}Investorské akcie B — jmenovitá hodnota ${kc(a.jmenovita_b)}</li><li>${ic('check')}Akcie nesou podíl na zisku určeném k výplatě (podle rozhodnutí valné hromady)</li></ul></div>
<div class="ka"><h3>Jak se emise připravuje</h3><p>Podmínky každé emise (cena, počet akcií, termíny a rizika) zveřejníme v dokumentech emise. Rezervace v investorské zóně je jen nezávazný projev zájmu, ze kterého nevzniká povinnost akcie upsat.</p></div></div>`);
}

function model(d) {
  const i = d.investice || {}, p = i.projekt || {};
  const pr = p.cil ? Math.min(100, Math.round((p.ziskano || 0) / p.cil * 100)) : 0;
  // Cílová dividendová politika a cílové zhodnocení — jen pro registrované (na veřejném webu nejsou)
  const cile = `<div class="zel2" style="margin-bottom:20px"><div style="grid-template-columns:1fr"><div class="t"><h3>Atraktivní výnos pro akcionáře</h3><div class="box-z" style="font-size:34px">až 90 %</div><p>z rozdělitelného zisku* — pravidelné sdílení hospodářských výsledků formou dividend.</p></div></div>
<div style="grid-template-columns:1fr"><div class="t"><h3>Významný růst hodnoty</h3><div class="box-z" style="font-size:34px">18×</div><p>cílové zhodnocení hodnoty akcie v investičním horizontu 12–15 let**</p></div></div></div>
<p class="pozn" style="margin:-8px 0 20px">* Cílová dividendová politika až 90 % z rozdělitelného zisku, v závislosti na výsledcích společnosti, investičních potřebách a rozhodnutí valné hromady.<br>** Cílové zhodnocení představuje strategický cíl společnosti a není zárukou budoucího výnosu. Investování do akcií je spojeno s rizikem ztráty investovaného kapitálu.</p>`;
  // Strategie umisťování — jen pro registrované (z veřejného webu přesunuto sem)
  const umisteni = `<div class="ka" style="margin-bottom:20px"><h2 style="font-family:Outfit,sans-serif">Strategie umisťování prádelen</h2><div class="cara"></div>
<p>Lokality vybíráme podle dostupnosti, návštěvnosti, parkování a podmínek nájmu. Každou posuzujeme individuálně; jde o záměr, nikoli o uzavřené smlouvy.</p>
<div class="g2" style="gap:10px 30px"><ul class="fajf">${['<b>Retailové parky</b> — pravidelná návštěvnost a parkování', '<b>Čerpací stanice</b> — provoz 24/7 a dobrá dostupnost'].map((x) => `<li>${ic('check')}<span>${x}</span></li>`).join('')}</ul><ul class="fajf">${['<b>Obchodní centra</b> — formát ELVIOS Indoor', '<b>Další lokality</b> — parkoviště, sídliště, kampusy a ubytovací zařízení'].map((x) => `<li>${ic('check')}<span>${x}</span></li>`).join('')}</ul></div>
<p class="pozn">Uvedené typy lokalit vyjadřují strategii společnosti. Nejde o seznam jednaných ani realizovaných lokalit.</p></div>`;
  return layout(d, 'model', 'Investiční model', cile + umisteni + `<div class="ka"><h2 style="font-family:Outfit,sans-serif">${esc(i.nadpis || 'Investiční model')}</h2><div class="cara"></div>
<ul class="fajf">${(i.body || []).map((x) => `<li>${ic('check')}${esc(x)}</li>`).join('')}</ul>
${(i.statistiky || []).length ? `<div class="cis c3" style="margin-top:20px">${i.statistiky.map((x) => `<div><b>${esc(x.hodnota)}</b><span>${esc(x.popis)}</span></div>`).join('')}</div>` : ''}</div>
<div class="g2" style="margin-top:20px">${p.nazev ? `<div class="ka"><h3>${esc(p.nazev)}${p.misto ? ' — ' + esc(p.misto) : ''}</h3><div class="bar" style="margin:14px 0 8px"><i style="width:${pr}%"></i></div><p style="display:flex;justify-content:space-between;margin:0"><span>Získáno <b>${kc(p.ziskano)}</b></span><span>Cíl <b>${kc(p.cil)}</b></span></p>${p.otevreni ? `<p style="color:var(--ink2);margin-top:10px">Plánované otevření: ${datum(p.otevreni)}</p>` : ''}</div>` : ''}
<div class="ka"><h3>Výnos a dividendy</h3>${i.vynos ? `<p style="font-size:30px;font-weight:700;color:var(--g);margin:6px 0 0">${esc(i.vynos)}</p><p style="color:var(--ink2);margin-top:0">${esc(i.vynos_popis || '')}</p>` : ''}<p class="pozn">Orientační hodnota, není příslibem. Výše dividend závisí na hospodářském výsledku a rozhodnutí valné hromady.</p></div></div>
${(i.ipo || []).length ? `<div class="ka" style="margin-top:20px"><h3>Cesta na burzu</h3><div class="tl" style="margin-top:16px">${i.ipo.map((x) => `<div>${ic(x.hotovo ? 'check' : 'flag')}<div class="bod"${x.hotovo ? ' style="background:var(--gold)"' : ''}></div><b>${esc(x.rok)}</b><span>${esc(x.nazev)}</span></div>`).join('')}</div></div>` : ''}`);
}

function aktuality(d) {
  return layout(d, 'aktuality', 'Aktuality', `<div class="g2" style="align-items:start"><div class="ka"><h2 style="font-family:Outfit,sans-serif">Aktuality</h2><div class="cara"></div>${S.oznameniHtml(S.seradit(d.oznameni || []))}</div>
<div class="ka"><h2 style="font-family:Outfit,sans-serif">Dokumenty</h2><div class="cara"></div>${S.dokumentyHtml(S.seradit(d.dokumenty || []))}</div></div>`);
}

const FAQ = [['Je registrace zavazující?', 'Ne. Registrace i rezervace jsou zdarma a nezávazné. Nevzniká z nich povinnost akcie upsat ani zaplatit.'],
  ['Kdy se otevře emise?', 'Termín otevření emise oznámíme e-mailem všem registrovaným zájemcům a zobrazíme ho zde v čekárně.'],
  ['Zaručuje rezervace, že akcie dostanu?', 'Ne. Rezervovat může kdokoli libovolný počet akcií. Jakmile spustíme platby, akcie se přidělují podle pořadí plateb — kdo dříve zaplatí, získá akcie za podmínek dané emise, dokud se emise nevyprodá. Potom je možné koupit akcie v následující emisi — za její cenu, která je podle plánu emisí vyšší.'],
  ['Proč musím ověřit totožnost?', 'Ověření totožnosti vyžadují předpisy proti praní peněz. Provedeme ho po vaší rezervaci, ještě před potvrzením podmínek emise.'],
  ['Jaká jsou rizika investice?', 'Hodnota akcií může klesat i stoupat. Výše dividend závisí na hospodářském výsledku společnosti a rozhodnutí valné hromady. Plány společnosti nejsou zárukou budoucích výsledků. Investujte jen prostředky, jejichž ztrátu si můžete dovolit.'],
  ['Jak zruším účet?', 'V sekci Můj profil můžete účet kdykoli zrušit. Vaše údaje tím odstraníme z evidence zájemců.']];
const faq = (d) => layout(d, 'faq', 'Časté dotazy', `<div class="ka"><h2 style="font-family:Outfit,sans-serif">Časté dotazy</h2><div class="cara"></div>${FAQ.map(([q, a]) => `<details class="faq"><summary>${q}</summary><p>${a}</p></details>`).join('')}</div>`);

function profil(d) {
  const z = d.zajemce;
  return layout(d, 'profil', 'Můj profil', `<div class="g2" style="align-items:start"><div class="ka"><h2 style="font-family:Outfit,sans-serif">Můj profil</h2><div class="cara"></div>
<p><b>Jméno:</b> ${esc(z.jmeno + ' ' + z.prijmeni)}<br><b>E-mail:</b> ${esc(z.email)}<br><b>Orientační výše investice:</b> ${esc(z.castka || '—')}<br><b>Registrace:</b> ${datum(z.vytvoreno)}</p>
<form method="post" action="/zona/profil"><label class="chk"><input type="checkbox" name="info" value="1"${z.info ? ' checked' : ''}><span>Chci dostávat informace o připravované emisi a vývoji společnosti.</span></label><button class="btn o sm" type="submit">Uložit</button></form>
<p style="color:var(--ink2);font-size:14.5px;margin-top:18px">Změnu jména nebo e-mailu vám provedeme na požádání — napište na podporu pro investory.</p></div>
<div class="ka"><h3>Zrušení účtu</h3><p>Zrušením účtu smažeme vaše údaje z evidence zájemců včetně případné rezervace. Tento krok nelze vrátit.</p>
<form method="post" action="/zona/zrusit" onsubmit="return confirm('Opravdu zrušit účet a smazat údaje? Tento krok nelze vrátit.')"><button class="btn o sm" type="submit" style="color:#8a1c1c;border-color:#e3b4b4">Zrušit účet</button></form></div></div>`);
}
const bezpecnost = (d) => layout(d, 'bezpecnost', 'Zabezpečení', `<div class="ka" style="max-width:560px"><h2 style="font-family:Outfit,sans-serif">Změna hesla</h2><div class="cara"></div>
<form method="post" action="/zona/heslo"><label class="f">Současné heslo</label><input class="in" type="password" name="stare" required maxlength="200" autocomplete="current-password">
<label class="f">Nové heslo <small>(min. 8 znaků)</small></label><input class="in" type="password" name="nove" required minlength="8" maxlength="200" autocomplete="new-password">
<label class="f">Nové heslo znovu</label><input class="in" type="password" name="nove2" required minlength="8" maxlength="200" autocomplete="new-password">
<button class="btn" type="submit" style="margin-top:18px">${ic('lock')}Změnit heslo</button></form></div>`);

function overeni(d) {
  const z = d.zajemce, o = z.overeni_zadost;
  const hotovo = ['overen', 'potvrzeno', 'akcionar'].includes(z.stav);
  return layout(d, '', 'Ověření totožnosti', `<div class="gx" style="--c:1.2fr 1fr;align-items:start"><div class="ka"><div class="nad zl">Krok 3 z 5</div><h2 style="font-family:Outfit,sans-serif">Ověření totožnosti</h2><div class="cara"></div>
${hotovo ? `<div class="box2">${ic('check')}<span><b>Vaše totožnost je ověřená.</b> Děkujeme.</span></div>` : !z.rezervace ? `<p>Ověření totožnosti následuje po rezervaci akcií.</p><a class="btn zl" href="/zona/rezervace">Nejdřív rezervovat akcie${ic('arrow')}</a>` : `
<p>Před potvrzením rezervace musíme podle zákona proti praní peněz ověřit, kdo jste. Vyberte, jak vám to bude nejpohodlnější — ozveme se vám a ověření společně dokončíme.</p>
${o ? `<div class="box2" style="margin-bottom:16px">${ic('clock')}<span><b>Žádost o ověření jsme přijali</b> (${datum(o.kdy)}, ${esc(ZPUSOBY[o.zpusob] || '')}). Ozveme se vám. Údaje můžete níže změnit.</span></div>` : ''}
<form method="post" action="/zona/overeni"><label class="f">Způsob ověření *</label><div class="vol" style="flex-direction:column">
${Object.entries(ZPUSOBY).map(([k, n], i) => `<label><input type="radio" name="zpusob" value="${k}"${(o ? o.zpusob === k : i === 0) ? ' checked' : ''}>${ic(['idcard', 'play', 'users'][i])}<span>${n}<br><small style="font-weight:400;color:var(--ink2)">${ZPUSOBY_P[k]}</small></span></label>`).join('')}</div>
<label class="f">Telefon pro domluvu *</label><input class="in" name="telefon" required maxlength="40" autocomplete="tel" value="${esc(o ? o.telefon : '')}" placeholder="+420 …">
<label class="f">Kdy se vám hodí zavolat <small>(nepovinné)</small></label><input class="in" name="kdy_volat" maxlength="120" value="${esc(o ? o.kdy_volat : '')}" placeholder="např. všední dny po 16. hodině">
<button class="btn zl" type="submit" style="width:100%;margin-top:18px">${ic('idcard')}${o ? 'Uložit změnu' : 'Požádat o ověření'}${ic('arrow')}</button></form>`}</div>
<div class="ka"><h3>Jak ověření probíhá</h3><ul class="fajf">${['Ozveme se vám na zadaný telefon a domluvíme termín.', 'Ověření trvá jen pár minut.', 'Doklady nám neposíláte e-mailem ani přes web — ověřujeme je bezpečně při hovoru nebo osobně.', 'Po ověření vám zpřístupníme potvrzení rezervace a podmínky emise.'].map((x) => `<li>${ic('check')}${x}</li>`).join('')}</ul></div></div>`);
}
const ZPUSOBY = { bankid: 'Bankovní identita (BankID)', video: 'Videohovor', osobne: 'Osobní schůzka' };
const ZPUSOBY_P = { bankid: 'Nejrychlejší — přihlášením do vaší banky.', video: 'Krátký hovor, při kterém ukážete doklad totožnosti.', osobne: 'Setkání s naším zástupcem.' };
function potvrzeni(d) {
  const z = d.zajemce, ok = ['potvrzeno', 'akcionar'].includes(z.stav);
  return layout(d, '', 'Potvrzení rezervace', `<div class="ka" style="max-width:760px"><div class="nad zl">Krok 4 z 5</div><h2 style="font-family:Outfit,sans-serif">Potvrzení rezervace</h2><div class="cara"></div>
${ok ? `<div class="box2">${ic('check')}<span><b>Rezervace je potvrzená.</b> Další kroky vám pošleme e-mailem.</span></div>` : `<p>Jakmile budou zveřejněné podmínky emise, pošleme vám je e-mailem k elektronickému potvrzení. Před potvrzením se s nimi budete moci v klidu seznámit.</p>
${z.rezervace ? `<p>Vaše rezervace: <b>${ks(z.rezervace.pocet)} akcií</b> (${esc(z.rezervace.emise || '')}).</p>` : ''}<a class="btn o" href="/zona/emise">Informace o emisi${ic('arrow')}</a>`}</div>`);
}

const SEKCE = { '': prehled, overeni, potvrzeni, rezervace, emise, model, aktuality, faq, profil, bezpecnost };
module.exports = { SEKCE };
