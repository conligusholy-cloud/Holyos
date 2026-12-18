// Stránky webu elvios-corp.com — serverově vykreslené HTML, bez frameworku.
'use strict';
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const odst = (t) => esc(t).split(/\n{2,}/).map((p) => '<p>' + p.replace(/\n/g, '<br>') + '</p>').join('');
const datum = (d) => { if (!d) return ''; const x = new Date(d); return isNaN(x) ? esc(d) : x.toLocaleDateString('cs-CZ', { day: 'numeric', month: 'long', year: 'numeric' }); };
const kb = (n) => (n > 1048576 ? (n / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1024)) + ' kB');

const CSS = `
:root{--g:#003D29;--g2:#00543a;--g3:#002a1c;--gold:#B49A50;--gold2:#cdb575;--iv:#FAF6ED;--ink:#10241c;--ink2:#5b6b63;--line:#e7e1d2;--r:14px}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;font-family:Lato,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--iv);line-height:1.65;font-size:16.5px}
a{color:var(--g)}a:hover{color:var(--gold)}
h1,h2,h3{font-family:Montserrat,system-ui,sans-serif;font-weight:700;line-height:1.15;margin:0 0 .5em;letter-spacing:-.01em;color:var(--g)}
h1{font-size:clamp(32px,5vw,54px);font-weight:800}h2{font-size:clamp(25px,3.2vw,36px)}h3{font-size:19px}
.slogan{font-family:Merriweather,Georgia,serif;font-style:italic;font-weight:400}
.wrap{max-width:1140px;margin:0 auto;padding:0 22px}
header{background:var(--g);color:#fff;position:sticky;top:0;z-index:50;border-bottom:1px solid rgba(180,154,80,.25)}
.hd{display:flex;align-items:center;gap:18px;height:74px}
.logo{display:flex;align-items:center;gap:14px;text-decoration:none}
.mk{display:inline-flex;align-items:center;font-family:Montserrat,sans-serif;font-weight:800;font-size:30px;line-height:1;letter-spacing:-.02em}
.mk i{font-style:normal;color:var(--iv)}.mk b{display:inline-block;width:2px;height:1.05em;background:var(--gold);margin:0 .16em}.mk em{font-style:normal;color:var(--gold)}
.wm{font-family:Montserrat,sans-serif;font-weight:600;font-size:13px;letter-spacing:.34em;color:var(--iv);white-space:nowrap}
nav{margin-left:auto;display:flex;gap:2px;flex-wrap:wrap}
nav a{color:rgba(250,246,237,.8);text-decoration:none;padding:9px 13px;border-radius:8px;font-size:15px;font-family:Montserrat,sans-serif;font-weight:500}
nav a:hover,nav a.on{color:#fff;background:rgba(255,255,255,.07)}
nav a.akc{border:1px solid var(--gold);color:var(--gold2);margin-left:6px}nav a.akc:hover{background:var(--gold);color:var(--g)}
.burger{display:none;margin-left:auto;background:none;border:1px solid rgba(255,255,255,.3);color:#fff;border-radius:8px;width:42px;height:42px;font-size:18px}
.hero{position:relative;background:linear-gradient(135deg,var(--g3) 0%,var(--g) 45%,#0b6b4f 100%);color:#fff;overflow:hidden;min-height:520px;display:flex;align-items:center}
.hero .foto{position:absolute;right:0;top:0;bottom:0;width:58%;background:url(/img/hero.jpg) center/cover no-repeat}
.hero .foto:before{content:"";position:absolute;inset:0;background:linear-gradient(90deg,var(--g) 0%,rgba(0,61,41,.55) 28%,rgba(0,61,41,0) 60%)}
.hero .wrap{position:relative;width:100%;padding-top:80px;padding-bottom:86px}
.hero .tx{max-width:560px}
.hero .k{color:var(--gold2);letter-spacing:.3em;text-transform:uppercase;font-size:12.5px;font-weight:700;margin-bottom:20px;font-family:Montserrat,sans-serif}
.hero h1{color:#fff;margin-bottom:.35em}.hero h1 span{color:var(--gold)}
.hero .slogan{color:var(--gold2);font-size:clamp(17px,1.8vw,21px);margin:0 0 18px}
.hero p{color:rgba(250,246,237,.82);font-size:18px}
.linka{width:64px;height:2px;background:var(--gold);margin:0 0 22px}
.btn{display:inline-flex;align-items:center;gap:8px;padding:13px 24px;border-radius:8px;font-weight:700;text-decoration:none;border:1px solid var(--gold);background:var(--gold);color:var(--g);cursor:pointer;font-size:15px;font-family:Montserrat,sans-serif}
.btn:hover{background:var(--gold2);color:var(--g)}.btn.o{background:transparent;color:var(--gold2)}.btn.o:hover{background:rgba(180,154,80,.14)}
.btn.t{background:var(--g);border-color:var(--g);color:var(--iv)}.btn.t:hover{background:var(--g2);color:#fff}
section{padding:76px 0}section.w{background:#fff}section.z{background:var(--g);color:var(--iv)}section.z h2{color:#fff}
.nad{color:var(--gold);letter-spacing:.22em;text-transform:uppercase;font-size:12.5px;font-weight:700;display:flex;align-items:center;gap:12px;margin-bottom:12px;font-family:Montserrat,sans-serif}
.nad:after{content:"";width:48px;height:1px;background:var(--gold)}
.lead{color:var(--ink2);font-size:18px;max-width:44em}
.g2{display:grid;grid-template-columns:1fr 1fr;gap:34px}.g3{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}
.ka{background:#fff;border:1px solid var(--line);border-radius:var(--r);padding:26px}
.vm{display:flex;gap:16px;margin:18px 0}.vm .ic{flex:0 0 46px;height:46px;border:1.5px solid var(--gold);border-radius:50%;display:grid;place-items:center;color:var(--gold);font-size:20px}
.vm b{display:block;font-family:Montserrat,sans-serif;color:var(--g);font-size:17px}.vm span{color:var(--ink2)}
.hodn{display:grid;grid-template-columns:repeat(6,1fr);margin-top:30px}
.hodn div{padding:6px 18px;border-left:1px solid rgba(180,154,80,.4);text-align:center}.hodn div:first-child{border-left:0}
.hodn .p{font-family:Montserrat,sans-serif;font-size:46px;font-weight:700;color:#fff;line-height:1.1}
.hodn b{display:block;font-family:Montserrat,sans-serif;color:var(--gold2);font-size:15px;margin:8px 0 4px}.hodn span{font-size:14px;color:rgba(250,246,237,.75)}
.org b{display:block;font-size:17px;font-family:Montserrat,sans-serif;color:var(--g)}.org span{color:var(--ink2);font-size:14px}
.ozn{border-left:3px solid var(--gold);padding:4px 0 4px 18px;margin:0 0 26px}.ozn .d{color:var(--ink2);font-size:13.5px}.ozn h3{margin:.2em 0 .3em}
.dok{display:flex;align-items:center;gap:14px;padding:14px 16px;border:1px solid var(--line);border-radius:10px;background:#fff;margin-bottom:10px;text-decoration:none;color:var(--ink)}
.dok:hover{border-color:var(--gold)}.dok .i{width:40px;height:46px;border:1.5px solid var(--g);border-radius:4px;display:grid;place-items:center;font-size:11px;font-weight:800;color:var(--g)}
.dok small{display:block;color:var(--ink2)}.dok .p{margin-left:auto;color:var(--gold);font-weight:700;font-size:14px}
.tag{display:inline-block;background:#f1ead6;color:#6e5a22;font-size:11.5px;font-weight:700;padding:2px 9px;border-radius:999px;margin-left:6px;vertical-align:middle}
.form{max-width:440px}.form input{width:100%;padding:14px 16px;border:1px solid var(--line);border-radius:8px;font:inherit;font-size:16px;margin:6px 0 14px;background:#fff}
.form input:focus{outline:none;border-color:var(--gold);box-shadow:0 0 0 3px rgba(180,154,80,.22)}
.msg{padding:14px 18px;border-radius:10px;margin:0 0 20px}.msg.ok{background:#e6f2ec;color:#0d5a3b}.msg.err{background:#fdecec;color:#8a1c1c}
.cisla{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin:10px 0 30px}.cisla .ka{border-top:3px solid var(--gold)}.cisla .ka b{display:block;font-family:Montserrat,sans-serif;font-size:36px;color:var(--g)}.cisla .ka span{color:var(--ink2);font-size:14px}
footer{background:var(--g3);color:rgba(250,246,237,.7);padding:54px 0 30px;font-size:14px}footer a{color:var(--iv)}footer b{color:#fff;font-family:Montserrat,sans-serif}
footer .slogan{color:var(--gold2);font-size:15px;margin-top:10px}
.soc{display:flex;gap:10px;margin-top:16px}.soc a{width:40px;height:40px;border-radius:50%;border:1px solid rgba(180,154,80,.5);display:grid;place-items:center;color:var(--gold2);text-decoration:none;transition:.15s}.soc a:hover{background:var(--gold);color:var(--g);border-color:var(--gold)}
.soc.sv a{border-color:var(--line);color:var(--g);background:#fff}.soc.sv a:hover{background:var(--g);color:var(--gold2);border-color:var(--g)}
.fg{display:grid;grid-template-columns:1.4fr 1fr 1fr;gap:30px}.disc{border-top:1px solid rgba(180,154,80,.25);margin-top:30px;padding-top:18px;font-size:12.5px;color:rgba(250,246,237,.5)}
@media(max-width:900px){.hodn{grid-template-columns:repeat(3,1fr);row-gap:26px}.hodn div:nth-child(4){border-left:0}}
@media(max-width:820px){.g2,.g3,.fg,.cisla{grid-template-columns:1fr}section{padding:54px 0}
 .hero{min-height:0;display:block}.hero .foto{position:relative;width:100%;height:240px;background-position:center 18%}.hero .foto:before{background:linear-gradient(0deg,var(--g) 0%,rgba(0,61,41,0) 55%)}.hero .wrap{padding-top:22px;padding-bottom:54px}
 .wm{font-size:10.5px;letter-spacing:.26em}.mk{font-size:26px}.logo{gap:10px}.burger{display:block}nav{display:none;position:absolute;left:0;right:0;top:74px;background:var(--g);flex-direction:column;padding:10px 16px 18px}nav.open{display:flex}nav a{padding:13px 10px;font-size:17px}nav a.akc{margin:8px 0 0}}
@media(max-width:520px){body{font-size:16px}.hero .btn,.form .btn{width:100%;justify-content:center;padding:15px 20px}.hero .tx>div[style]{flex-direction:column}h1{font-size:32px}.lead{font-size:16.5px}.ka{padding:20px}.cisla .ka b{font-size:30px}footer{line-height:2}.dok{flex-wrap:wrap}.dok .p{margin-left:54px}.hodn .p{font-size:38px}.hodn div{padding:6px 10px}.hodn{grid-template-columns:repeat(2,1fr)}.hodn div:nth-child(3),.hodn div:nth-child(5){border-left:0}.hodn div:nth-child(4){border-left:1px solid rgba(180,154,80,.4)}}
`;

// Sociální sítě (ikony SVG inline, barva přes currentColor)
const IKONY = {
  facebook: '<path d="M13.5 21v-7.5h2.5l.4-3h-2.9V8.6c0-.9.3-1.5 1.5-1.5h1.5V4.4c-.3 0-1.2-.1-2.2-.1-2.2 0-3.7 1.3-3.7 3.8v2.4H8v3h2.6V21h2.9z"/>',
  instagram: '<path d="M12 7.3A4.7 4.7 0 1 0 12 16.7 4.7 4.7 0 0 0 12 7.3zm0 7.7a3 3 0 1 1 0-6 3 3 0 0 1 0 6zm6-7.9a1.1 1.1 0 1 1-2.2 0 1.1 1.1 0 0 1 2.2 0zM21 8.2c-.1-1.5-.4-2.8-1.5-3.8S17.3 3 15.8 3H8.2C6.7 3.1 5.4 3.4 4.4 4.4S3 6.7 3 8.2v7.6c.1 1.5.4 2.8 1.5 3.8s2.3 1.4 3.8 1.4h7.6c1.5-.1 2.8-.4 3.8-1.5s1.4-2.3 1.4-3.8V8.2zm-2 9.3a3 3 0 0 1-1.7 1.7c-1.2.5-4 .4-5.3.4s-4.1.1-5.3-.4a3 3 0 0 1-1.7-1.7c-.5-1.2-.4-4-.4-5.3s-.1-4.1.4-5.3A3 3 0 0 1 6.7 5c1.2-.5 4-.4 5.3-.4s4.1-.1 5.3.4A3 3 0 0 1 19 6.7c.5 1.2.4 4 .4 5.3s.1 4.1-.4 5.5z"/>',
  linkedin: '<path d="M6.9 21H3.3V9.3h3.6V21zM5.1 7.7a2.1 2.1 0 1 1 0-4.2 2.1 2.1 0 0 1 0 4.2zM21 21h-3.6v-5.7c0-1.4 0-3.1-1.9-3.1s-2.2 1.5-2.2 3V21H9.7V9.3h3.4v1.6h.1c.5-.9 1.6-1.9 3.4-1.9 3.6 0 4.3 2.4 4.3 5.5V21z"/>',
};
const NAZVY = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn' };
function socialni(sp, svetle) {
  const k = ['facebook', 'instagram', 'linkedin'].filter((x) => sp && /^https:\/\//.test(sp[x] || ''));
  if (!k.length) return '';
  return '<div class="soc' + (svetle ? ' sv' : '') + '">' + k.map((x) => `<a href="${esc(sp[x])}" target="_blank" rel="noopener" aria-label="${NAZVY[x]}" title="${NAZVY[x]}"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">${IKONY[x]}</svg></a>`).join('') + '</div>';
}

function layout({ o, cesta, titulek, popis, telo, akcionar }) {
  const sp = (o && o.spolecnost) || {};
  const polozky = [['/', 'O společnosti'], ['/oznameni', 'Oznámení'], ['/dokumenty', 'Dokumenty'], ['/kontakt', 'Kontakt']];
  return `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(titulek ? titulek + ' — ' + (sp.nazev || 'Elvios Corp a.s.') : (sp.nazev || 'Elvios Corp a.s.'))}</title>
<meta name="description" content="${esc(popis || '')}"><meta name="theme-color" content="#003D29">
<link rel="icon" href="/img/favicon.png" type="image/png"><link rel="apple-touch-icon" href="/img/apple-touch-icon.png">
<meta property="og:title" content="${esc(sp.nazev || 'Elvios Corp a.s.')}"><meta property="og:image" content="/img/og.jpg"><meta property="og:description" content="Building the future. Creating lasting value.">
<link rel="stylesheet" href="/img/fonty/fonty.css">
<style>${CSS}</style></head><body>
<header><div class="wrap hd"><a class="logo" href="/" aria-label="${esc(sp.nazev || 'Elvios Corp a.s.')}"><span class="mk"><i>E</i><b></b><em>C</em></span><span class="wm">ELVIOS CORP</span></a>
<button class="burger" type="button" aria-label="Menu" onclick="document.querySelector('nav').classList.toggle('open')">☰</button>
<nav>${polozky.map(([h, n]) => `<a href="${h}"${h === cesta ? ' class="on"' : ''}>${n}</a>`).join('')}<a class="akc${cesta === '/akcionar' ? ' on' : ''}" href="/akcionar">${akcionar ? 'Můj účet' : 'Pro akcionáře'}</a></nav></div></header>
${telo}
<footer><div class="wrap"><div class="fg">
<div><span class="mk" style="font-size:34px"><i>E</i><b></b><em>C</em></span><div class="wm" style="margin:10px 0 4px">ELVIOS CORP</div><div class="slogan">Building the future. Creating lasting value.</div>${socialni(sp)}<br><b>${esc(sp.nazev || 'Elvios Corp a.s.')}</b><br>${sp.sidlo ? esc(sp.sidlo) + '<br>' : ''}${sp.ico ? 'IČO ' + esc(sp.ico) : ''}${sp.dic ? ' · DIČ ' + esc(sp.dic) : ''}${sp.spisova_znacka ? '<br>' + esc(sp.spisova_znacka) : ''}</div>
<div><b>Web</b><br><a href="/oznameni">Oznámení</a><br><a href="/dokumenty">Dokumenty</a><br><a href="/akcionar">Pro akcionáře</a></div>
${sp.email || sp.telefon ? `<div><b>Kontakt</b><br>` : '<div>'}${sp.email ? `<a href="mailto:${esc(sp.email)}">${esc(sp.email)}</a><br>` : ''}${sp.telefon ? esc(sp.telefon) : ''}</div></div>
<div class="disc"><a href="/zasady">Ochrana osobních údajů a cookies</a><br>Informace na tomto webu mají informativní charakter a nejsou nabídkou ani výzvou k úpisu či koupi cenných papírů. © ${new Date().getFullYear()} ${esc(sp.nazev || 'Elvios Corp a.s.')}</div></div></footer>
</body></html>`;
}

const oznameniHtml = (list) => list.length ? list.map((x) => `<div class="ozn"><div class="d">${datum(x.datum)}${x.pro === 'akcionari' ? '<span class="tag">pro akcionáře</span>' : ''}</div><h3>${esc(x.nadpis)}</h3>${odst(x.text)}</div>`).join('') : '<p class="lead">Zatím nejsou žádná oznámení.</p>';
const dokumentyHtml = (list) => list.length ? list.map((d) => `<a class="dok" href="/soubor/${encodeURIComponent(d.id)}" target="_blank" rel="noopener"><span class="i">${esc(((d.soubor && d.soubor.jmeno) || '').split('.').pop().slice(0, 4).toUpperCase() || 'DOC')}</span><span><b>${esc(d.nazev)}</b>${d.pro === 'akcionari' ? '<span class="tag">pro akcionáře</span>' : ''}<small>${[d.kategorie, datum(d.datum), d.soubor ? kb(d.soubor.velikost) : ''].filter(Boolean).map(esc).join(' · ')}</small></span><span class="p">Otevřít →</span></a>`).join('') : '<p class="lead">Zatím nejsou zveřejněné žádné dokumenty.</p>';
const seradit = (a) => a.slice().sort((x, y) => String(y.datum).localeCompare(String(x.datum)));

function domu(o, akc) {
  const t = o.texty || {}, org = o.organy || [];
  const telo = `<div class="hero"><div class="foto" role="img" aria-label="Sídlo Elvios Corp"></div><div class="wrap"><div class="tx"><div class="k">Akciová společnost</div>
<h1>${esc(t.hero_nadpis)}</h1><div class="linka"></div><p class="slogan">Building the future. Creating lasting value.</p><p>${esc(t.hero_podnadpis)}</p>
<div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:30px"><a class="btn" href="/akcionar">Prostředí pro akcionáře</a><a class="btn o" href="/dokumenty">Dokumenty společnosti</a></div></div></div></div>
<section class="w"><div class="wrap g2"><div><span class="nad">O společnosti</span><h2>Kdo jsme</h2>${odst(t.o_nas)}<div class="vm"><span class="ic">◎</span><div><b>Vize</b><span>Být lídrem v chytrých službách každodenního života.</span></div></div><div class="vm"><span class="ic">◇</span><div><b>Mise</b><span>Investovat, rozvíjet a škálovat udržitelné a výnosné projekty.</span></div></div></div>
<div>${org.length ? `<span class="nad">Orgány společnosti</span><h2>Vedení</h2>${org.map((x) => `<div class="ka org" style="margin-bottom:12px"><b>${esc(x.jmeno)}</b><span>${esc(x.funkce)}${x.od ? ' · od ' + esc(x.od) : ''}</span></div>`).join('')}` : ''}</div></div></section>
<section class="z"><div class="wrap"><span class="nad">Hodnoty</span><h2>Co znamená ELVIOS</h2><div class="hodn">${[['E','Excellence','Nejvyšší standardy.'],['L','Leadership','Lídrovství a odpovědnost.'],['V','Vision','Dlouhodobá vize a růst.'],['I','Innovation','Inovace, které posouvají trh.'],['O','Opportunity','Vytváření nových příležitostí.'],['S','Stability','Udržitelná a dlouhodobá hodnota.']].map(([p, n, d]) => `<div><div class="p">${p}</div><b>${n}</b><span>${d}</span></div>`).join('')}</div></div></section>
${(o.oznameni || []).length ? `<section><div class="wrap"><span class="nad">Aktuálně</span><h2>Poslední oznámení</h2>${oznameniHtml(seradit(o.oznameni).slice(0, 3))}<a class="btn t" href="/oznameni">Všechna oznámení →</a></div></section>` : ''}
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
<div style="padding-top:60px">${sp.email ? `<p><b>E-mail</b><br><a href="mailto:${esc(sp.email)}">${esc(sp.email)}</a></p>` : ''}${sp.telefon ? `<p><b>Telefon</b><br>${esc(sp.telefon)}</p>` : ''}${socialni(sp) ? `<p style="margin-bottom:0"><b>Sledujte nás</b></p>${socialni(sp, true)}` : ''}</div></div></section>` });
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

// Zásady ochrany osobních údajů a cookies (jen nezbytné cookies → bez lišty)
function zasady(o, akc) {
  const ZS = require('./zasady'), sp = (o && o.spolecnost) || {};
  const obsah = ZS.zasadyHtml({ lang: 'cs', web: 'www.elvios-corp.com',
    spravce: { nazev: sp.nazev || 'Elvios Corp a.s.', ico: sp.ico || '29791391', adresa: sp.sidlo || '', email: sp.email || 'info@elvios-corp.com' },
    zpracovani: [
      { ucel: { cs: 'Evidence akcionářů a přístup do prostředí pro akcionáře', en: 'Shareholder records and access to the shareholder area' }, udaje: { cs: 'jméno / firma, e-mail, telefon, počet a druh akcií, datum a výše investice, záznamy o přihlášení', en: 'name / company, e-mail, phone, number and class of shares, investment date and amount, login records' }, zaklad: 'zakon', doba: { cs: 'po dobu, kdy jste akcionářem, a dále po dobu stanovenou zákonem', en: 'while you are a shareholder and as required by law afterwards' } },
      { ucel: { cs: 'Zasílání odkazu pro přihlášení a oznámení akcionářům', en: 'Sending login links and shareholder notices' }, udaje: { cs: 'e-mail, jméno', en: 'e-mail, name' }, zaklad: 'smlouva', doba: { cs: 'po dobu, kdy jste akcionářem', en: 'while you are a shareholder' } },
      { ucel: { cs: 'Technický provoz a zabezpečení webu', en: 'Operation and security of the website' }, udaje: { cs: 'IP adresa a technické údaje prohlížeče v záznamech serveru', en: 'IP address and browser data in server logs' }, zaklad: 'zajem', doba: { cs: 'nejvýše 30 dní', en: 'up to 30 days' } }],
    cookies: [{ nazev: 'elv_akc', kat: 'nez', ucel: { cs: 'Přihlášení do prostředí pro akcionáře. Vzniká, jen když se přihlásíte.', en: 'Login to the shareholder area. Set only when you log in.' }, doba: { cs: '30 dní', en: '30 days' } }],
    prijemci: [ZS.PRIJEMCI.railway, ZS.PRIJEMCI.holyos, ZS.PRIJEMCI.ses, ZS.PRIJEMCI.ms] });
  return layout({ o, cesta: '/zasady', titulek: 'Ochrana osobních údajů a cookies', popis: 'Jak Elvios Corp a.s. zachází s osobními údaji a cookies.', akcionar: akc,
    telo: `<section><div class="wrap"><style>${ZS.ZASADY_CSS}</style>${obsah}</div></section>` });
}

module.exports = { domu, oznameni, dokumenty, kontakt, prihlaseni, portal, chyba, zasady };
