// Stránky webu elvios-corp.com — serverově vykreslené HTML, bez frameworku.
'use strict';
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const odst = (t) => esc(t).split(/\n{2,}/).map((p) => '<p>' + p.replace(/\n/g, '<br>') + '</p>').join('');
const datum = (d) => { if (!d) return ''; const x = new Date(d); return isNaN(x) ? esc(d) : x.toLocaleDateString('cs-CZ', { day: 'numeric', month: 'long', year: 'numeric' }); };
const kb = (n) => (n > 1048576 ? (n / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1024)) + ' kB');

const CSS = `
:root{--navy:#0b1b2b;--navy2:#12283d;--gold:#c9a227;--gold2:#e3c565;--ink:#14202c;--ink2:#5b6b7b;--line:#e4e8ee;--bg:#f6f7f9;--r:14px}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--bg);line-height:1.6;font-size:16px}
a{color:var(--navy2)}a:hover{color:var(--gold)}
h1,h2,h3{font-family:Georgia,"Times New Roman",serif;font-weight:700;line-height:1.15;margin:0 0 .5em;letter-spacing:-.01em}
h1{font-size:clamp(34px,5.4vw,58px)}h2{font-size:clamp(26px,3.4vw,38px)}h3{font-size:20px}
.wrap{max-width:1100px;margin:0 auto;padding:0 22px}
header{background:var(--navy);color:#fff;position:sticky;top:0;z-index:50;border-bottom:1px solid rgba(255,255,255,.08)}
.hd{display:flex;align-items:center;gap:18px;height:70px}
.logo{display:flex;align-items:center;gap:11px;color:#fff;text-decoration:none;font-family:Georgia,serif;font-size:20px;font-weight:700;letter-spacing:.02em}
.logo .m{width:38px;height:38px;border:1.5px solid var(--gold);color:var(--gold);display:grid;place-items:center;font-size:20px;border-radius:4px}
nav{margin-left:auto;display:flex;gap:4px;flex-wrap:wrap}
nav a{color:rgba(255,255,255,.78);text-decoration:none;padding:9px 13px;border-radius:8px;font-size:15px;font-weight:500}
nav a:hover,nav a.on{color:#fff;background:rgba(255,255,255,.08)}
nav a.akc{border:1px solid var(--gold);color:var(--gold2)}nav a.akc:hover{background:var(--gold);color:var(--navy)}
.burger{display:none;margin-left:auto;background:none;border:1px solid rgba(255,255,255,.3);color:#fff;border-radius:8px;width:42px;height:42px;font-size:18px}
.hero{background:linear-gradient(160deg,var(--navy) 0%,var(--navy2) 100%);color:#fff;padding:96px 0 104px;position:relative;overflow:hidden}
.hero:after{content:"";position:absolute;right:-160px;top:-160px;width:520px;height:520px;border:1px solid rgba(201,162,39,.25);border-radius:50%}
.hero .k{color:var(--gold2);letter-spacing:.18em;text-transform:uppercase;font-size:13px;font-weight:600;margin-bottom:18px}
.hero p{color:#c4d0dc;font-size:19px;max-width:40em}
.btn{display:inline-flex;align-items:center;gap:8px;padding:13px 24px;border-radius:8px;font-weight:600;text-decoration:none;border:1px solid var(--gold);background:var(--gold);color:var(--navy);cursor:pointer;font-size:15px;font-family:inherit}
.btn:hover{background:var(--gold2);color:var(--navy)}.btn.o{background:transparent;color:var(--gold2)}.btn.o:hover{background:rgba(201,162,39,.12)}
section{padding:72px 0}section.w{background:#fff}
.nad{color:var(--gold);letter-spacing:.16em;text-transform:uppercase;font-size:12.5px;font-weight:700;display:block;margin-bottom:10px}
.lead{color:var(--ink2);font-size:18px;max-width:44em}
.g2{display:grid;grid-template-columns:1fr 1fr;gap:28px}.g3{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}
.ka{background:#fff;border:1px solid var(--line);border-radius:var(--r);padding:26px}
.org b{display:block;font-size:17px}.org span{color:var(--ink2);font-size:14px}
.ozn{border-left:3px solid var(--gold);padding:4px 0 4px 18px;margin:0 0 26px}.ozn .d{color:var(--ink2);font-size:13.5px}.ozn h3{margin:.2em 0 .3em}
.dok{display:flex;align-items:center;gap:14px;padding:14px 16px;border:1px solid var(--line);border-radius:10px;background:#fff;margin-bottom:10px;text-decoration:none;color:var(--ink)}
.dok:hover{border-color:var(--gold)}.dok .i{width:40px;height:46px;border:1.5px solid var(--navy2);border-radius:4px;display:grid;place-items:center;font-size:11px;font-weight:800;color:var(--navy2)}
.dok small{display:block;color:var(--ink2)}.dok .p{margin-left:auto;color:var(--gold);font-weight:600;font-size:14px}
.tag{display:inline-block;background:#f3ecd3;color:#7a5f0c;font-size:11.5px;font-weight:700;padding:2px 9px;border-radius:999px;margin-left:6px;vertical-align:middle}
.form{max-width:440px}.form input{width:100%;padding:14px 16px;border:1px solid var(--line);border-radius:8px;font:inherit;font-size:16px;margin:6px 0 14px}
.form input:focus{outline:none;border-color:var(--gold);box-shadow:0 0 0 3px rgba(201,162,39,.2)}
.msg{padding:14px 18px;border-radius:10px;margin:0 0 20px}.msg.ok{background:#e9f7ef;color:#15603a}.msg.err{background:#fdecec;color:#8a1c1c}
.cisla{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin:10px 0 30px}.cisla .ka b{display:block;font-family:Georgia,serif;font-size:36px;color:var(--navy2)}.cisla .ka span{color:var(--ink2);font-size:14px}
footer{background:var(--navy);color:#9fb0c1;padding:50px 0 30px;font-size:14px}footer a{color:#dbe4ec}footer b{color:#fff}
.fg{display:grid;grid-template-columns:1.4fr 1fr 1fr;gap:30px}.disc{border-top:1px solid rgba(255,255,255,.1);margin-top:30px;padding-top:18px;font-size:12.5px;color:#7d8fa1}
@media(max-width:820px){.g2,.g3,.fg,.cisla{grid-template-columns:1fr}.hero{padding:60px 0 66px}section{padding:52px 0}
 .burger{display:block}nav{display:none;position:absolute;left:0;right:0;top:70px;background:var(--navy);flex-direction:column;padding:10px 16px 18px}nav.open{display:flex}nav a{padding:13px 10px;font-size:17px}}
`;

function layout({ o, cesta, titulek, popis, telo, akcionar }) {
  const sp = (o && o.spolecnost) || {};
  const polozky = [['/', 'O společnosti'], ['/oznameni', 'Oznámení'], ['/dokumenty', 'Dokumenty'], ['/kontakt', 'Kontakt']];
  return `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(titulek ? titulek + ' — ' + (sp.nazev || 'Elvios Corp a.s.') : (sp.nazev || 'Elvios Corp a.s.'))}</title>
<meta name="description" content="${esc(popis || '')}"><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${CSS}</style></head><body>
<header><div class="wrap hd"><a class="logo" href="/"><span class="m">E</span>${esc(sp.nazev || 'Elvios Corp a.s.')}</a>
<button class="burger" type="button" aria-label="Menu" onclick="document.querySelector('nav').classList.toggle('open')">☰</button>
<nav>${polozky.map(([h, n]) => `<a href="${h}"${h === cesta ? ' class="on"' : ''}>${n}</a>`).join('')}<a class="akc${cesta === '/akcionar' ? ' on' : ''}" href="/akcionar">${akcionar ? 'Můj účet' : 'Pro akcionáře'}</a></nav></div></header>
${telo}
<footer><div class="wrap"><div class="fg">
<div><b>${esc(sp.nazev || 'Elvios Corp a.s.')}</b><br>${sp.sidlo ? esc(sp.sidlo) + '<br>' : ''}${sp.ico ? 'IČO ' + esc(sp.ico) : ''}${sp.dic ? ' · DIČ ' + esc(sp.dic) : ''}${sp.spisova_znacka ? '<br>' + esc(sp.spisova_znacka) : ''}</div>
<div><b>Web</b><br><a href="/oznameni">Oznámení</a><br><a href="/dokumenty">Dokumenty</a><br><a href="/akcionar">Pro akcionáře</a></div>
<div><b>Kontakt</b><br>${sp.email ? `<a href="mailto:${esc(sp.email)}">${esc(sp.email)}</a><br>` : ''}${sp.telefon ? esc(sp.telefon) : ''}</div></div>
<div class="disc">Informace na tomto webu mají informativní charakter a nejsou nabídkou ani výzvou k úpisu či koupi cenných papírů. © ${new Date().getFullYear()} ${esc(sp.nazev || 'Elvios Corp a.s.')}</div></div></footer>
</body></html>`;
}

const oznameniHtml = (list) => list.length ? list.map((x) => `<div class="ozn"><div class="d">${datum(x.datum)}${x.pro === 'akcionari' ? '<span class="tag">pro akcionáře</span>' : ''}</div><h3>${esc(x.nadpis)}</h3>${odst(x.text)}</div>`).join('') : '<p class="lead">Zatím nejsou žádná oznámení.</p>';
const dokumentyHtml = (list) => list.length ? list.map((d) => `<a class="dok" href="/soubor/${encodeURIComponent(d.id)}" target="_blank" rel="noopener"><span class="i">${esc(((d.soubor && d.soubor.jmeno) || '').split('.').pop().slice(0, 4).toUpperCase() || 'DOC')}</span><span><b>${esc(d.nazev)}</b>${d.pro === 'akcionari' ? '<span class="tag">pro akcionáře</span>' : ''}<small>${[d.kategorie, datum(d.datum), d.soubor ? kb(d.soubor.velikost) : ''].filter(Boolean).map(esc).join(' · ')}</small></span><span class="p">Otevřít →</span></a>`).join('') : '<p class="lead">Zatím nejsou zveřejněné žádné dokumenty.</p>';
const seradit = (a) => a.slice().sort((x, y) => String(y.datum).localeCompare(String(x.datum)));

function domu(o, akc) {
  const t = o.texty || {}, org = o.organy || [];
  const telo = `<div class="hero"><div class="wrap"><div class="k">Akciová společnost</div><h1>${esc(t.hero_nadpis)}</h1><p>${esc(t.hero_podnadpis)}</p>
<div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:28px"><a class="btn" href="/akcionar">Prostředí pro akcionáře</a><a class="btn o" href="/dokumenty">Dokumenty společnosti</a></div></div></div>
<section class="w"><div class="wrap g2"><div><span class="nad">O společnosti</span><h2>Kdo jsme</h2>${odst(t.o_nas)}</div>
<div>${org.length ? `<span class="nad">Orgány společnosti</span><h2>Vedení</h2>${org.map((x) => `<div class="ka org" style="margin-bottom:12px"><b>${esc(x.jmeno)}</b><span>${esc(x.funkce)}${x.od ? ' · od ' + esc(x.od) : ''}</span></div>`).join('')}` : ''}</div></div></section>
${(o.oznameni || []).length ? `<section><div class="wrap"><span class="nad">Aktuálně</span><h2>Poslední oznámení</h2>${oznameniHtml(seradit(o.oznameni).slice(0, 3))}<a class="btn o" href="/oznameni" style="color:var(--navy2)">Všechna oznámení →</a></div></section>` : ''}
<section class="w"><div class="wrap"><span class="nad">Pro akcionáře</span><h2>Prostředí pro akcionáře</h2><p class="lead">${esc(t.pro_akcionare)}</p><a class="btn" href="/akcionar">Přihlásit se</a></div></section>`;
  return layout({ o, cesta: '/', titulek: '', popis: t.hero_podnadpis, telo, akcionar: akc });
}
const oznameni = (o, akc) => layout({ o, cesta: '/oznameni', titulek: 'Oznámení', popis: 'Oznámení společnosti', akcionar: akc,
  telo: `<section><div class="wrap"><span class="nad">Oznámení</span><h1>Oznámení společnosti</h1>${oznameniHtml(seradit(o.oznameni || []))}</div></section>` });
const dokumenty = (o, akc) => layout({ o, cesta: '/dokumenty', titulek: 'Dokumenty', popis: 'Dokumenty společnosti', akcionar: akc,
  telo: `<section><div class="wrap"><span class="nad">Dokumenty</span><h1>Dokumenty společnosti</h1>${dokumentyHtml(seradit(o.dokumenty || []))}<p class="lead" style="margin-top:24px">Dokumenty pro akcionáře najdete po přihlášení v <a href="/akcionar">prostředí pro akcionáře</a>.</p></div></section>` });
function kontakt(o, akc) {
  const sp = o.spolecnost || {};
  return layout({ o, cesta: '/kontakt', titulek: 'Kontakt', popis: 'Kontakt', akcionar: akc,
    telo: `<section><div class="wrap g2"><div><span class="nad">Kontakt</span><h1>Kontakt</h1><div class="ka"><b style="font-size:18px">${esc(sp.nazev)}</b><br>${esc(sp.sidlo || '')}<br>${sp.ico ? 'IČO ' + esc(sp.ico) : ''}${sp.dic ? ' · DIČ ' + esc(sp.dic) : ''}${sp.spisova_znacka ? '<br><span style="color:var(--ink2)">' + esc(sp.spisova_znacka) + '</span>' : ''}</div></div>
<div style="padding-top:60px">${sp.email ? `<p><b>E-mail</b><br><a href="mailto:${esc(sp.email)}">${esc(sp.email)}</a></p>` : ''}${sp.telefon ? `<p><b>Telefon</b><br>${esc(sp.telefon)}</p>` : ''}</div></div></section>` });
}
function prihlaseni(o, zprava) {
  return layout({ o, cesta: '/akcionar', titulek: 'Pro akcionáře', popis: 'Přihlášení akcionáře',
    telo: `<section><div class="wrap"><span class="nad">Pro akcionáře</span><h1>Prostředí pro akcionáře</h1><p class="lead">Zadejte e-mail, který máte evidovaný u společnosti. Pošleme vám odkaz pro přihlášení — bez hesla.</p>
${zprava ? `<div class="msg ${zprava.ok ? 'ok' : 'err'}">${esc(zprava.text)}</div>` : ''}
<form class="form" method="post" action="/akcionar/prihlaseni"><label>E-mail<input type="email" name="email" required autocomplete="email" placeholder="jmeno@example.cz"></label><button class="btn" type="submit">Poslat odkaz pro přihlášení</button></form></div></section>` });
}
function portal(o, d) {
  const a = d.akcionar || {}, f = (n) => Number(n || 0).toLocaleString('cs-CZ');
  return layout({ o, cesta: '/akcionar', titulek: 'Můj účet', popis: 'Prostředí pro akcionáře', akcionar: true,
    telo: `<section><div class="wrap"><span class="nad">Prostředí pro akcionáře</span><h1>Dobrý den, ${esc(a.jmeno || '')}</h1>
<div class="cisla"><div class="ka"><b>${f(a.akcie_a + a.akcie_b)}</b><span>akcií celkem</span></div><div class="ka"><b>${f(a.akcie_a)}</b><span>kmenové akcie A</span></div><div class="ka"><b>${f(a.akcie_b)}</b><span>akcie B</span></div></div>
<div class="g2"><div><h2>Oznámení</h2>${oznameniHtml(seradit(d.oznameni || []))}</div><div><h2>Dokumenty</h2>${dokumentyHtml(seradit(d.dokumenty || []))}</div></div>
<p style="margin-top:30px"><a href="/akcionar/odhlasit">Odhlásit se</a> · přihlášen jako ${esc(a.email || '')}</p></div></section>` });
}
const chyba = (o, nadpis, text) => layout({ o, titulek: nadpis, telo: `<section><div class="wrap"><h1>${esc(nadpis)}</h1><p class="lead">${esc(text)}</p><a class="btn" href="/">Na úvod</a></div></section>` });

module.exports = { domu, oznameni, dokumenty, kontakt, prihlaseni, portal, chyba };
