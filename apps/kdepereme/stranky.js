// Vykreslení stránek webu kdepereme.cz. Žádný build krok, žádný framework —
// stránka se skládá na serveru a do prohlížeče jde hotové HTML.
'use strict';

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const tel = (s) => String(s || '').replace(/[^0-9+]/g, '');

const STYL = `
*{box-sizing:border-box}
:root{--ink:#0b1b2b;--ink2:#56697c;--line:#e4ebf0;--bg:#f5f8fa;--card:#fff;--ac:#0ea5a4;--ac2:#0a7d7b;--soft:#e8f7f6;--warm:#f59e0b;--r:18px}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}
img{max-width:100%}
.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
h1,h2,h3{line-height:1.2;margin:0 0 .5em;letter-spacing:-.02em}
h1{font-size:clamp(34px,6vw,58px);font-weight:800}
h2{font-size:clamp(26px,3.6vw,38px);font-weight:800}
h3{font-size:19px;font-weight:700}
p{margin:0 0 1em}
.lead{font-size:clamp(17px,2vw,20px);color:var(--ink2)}
.btn{display:inline-flex;align-items:center;gap:9px;background:var(--ac);color:#fff;border:1px solid var(--ac);padding:13px 22px;border-radius:999px;font-weight:700;text-decoration:none;font-size:15px;transition:.15s}
.btn:hover{background:var(--ac2);border-color:var(--ac2)}
.btn.o{background:#fff;color:var(--ink);border-color:var(--line)}
.btn.o:hover{background:#fff;border-color:var(--ac);color:var(--ac2)}
/* hlavička */
header{position:sticky;top:0;z-index:50;background:rgba(255,255,255,.88);backdrop-filter:blur(10px);border-bottom:1px solid var(--line)}
.hd{display:flex;align-items:center;gap:18px;height:68px}
.logo{display:flex;align-items:center;gap:10px;font-weight:800;font-size:18px;text-decoration:none;letter-spacing:-.02em}
.logo .b{width:34px;height:34px;border-radius:11px;background:linear-gradient(135deg,var(--ac),#38bdf8);display:grid;place-items:center;color:#fff;font-size:17px}
nav{margin-left:auto;display:flex;gap:4px;align-items:center}
nav a{padding:9px 12px;border-radius:9px;text-decoration:none;font-size:14px;font-weight:600;color:var(--ink2)}
nav a:hover{background:var(--soft);color:var(--ac2)}
nav a.on{color:var(--ink)}
.navtel{margin-left:6px}
.burger{display:none;margin-left:auto;background:none;border:1px solid var(--line);border-radius:10px;width:42px;height:42px;font-size:19px;cursor:pointer}
@media(max-width:860px){
  nav{position:fixed;inset:68px 0 auto;background:#fff;border-bottom:1px solid var(--line);flex-direction:column;align-items:stretch;padding:10px 20px 18px;gap:2px;display:none;margin:0}
  nav.open{display:flex}
  nav a{padding:13px 10px;font-size:16px}
  .burger{display:block}
}
/* hero */
.hero{position:relative;overflow:hidden;padding:72px 0 64px}
.hero:before{content:"";position:absolute;inset:-30% -10% auto;height:620px;background:radial-gradient(60% 60% at 20% 20%,rgba(14,165,164,.20),transparent 70%),radial-gradient(55% 55% at 85% 10%,rgba(56,189,248,.20),transparent 70%);pointer-events:none}
.hero .wrap{position:relative;display:grid;grid-template-columns:1.15fr .85fr;gap:48px;align-items:center}
.kicker{display:inline-flex;align-items:center;gap:8px;background:var(--soft);color:var(--ac2);border-radius:999px;padding:7px 15px;font-size:13px;font-weight:700;margin-bottom:18px}
.cta{display:flex;gap:12px;flex-wrap:wrap;margin:26px 0 0}
.pozn{margin-top:18px;color:var(--ink2);font-size:14px}
.sip{display:grid;gap:10px;margin-top:30px;grid-template-columns:repeat(3,1fr)}
.sip div{background:#fff;border:1px solid var(--line);border-radius:14px;padding:12px 14px}
.sip b{display:block;font-size:19px}
.sip span{font-size:12px;color:var(--ink2)}
@media(max-width:900px){.hero .wrap{grid-template-columns:1fr;gap:34px}.hero{padding:48px 0 44px}}
/* sekce */
section{padding:64px 0}
section.alt{background:#fff;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.sec-h{max-width:720px;margin-bottom:38px}
.grid{display:grid;gap:18px}
.g3{grid-template-columns:repeat(3,1fr)}
.g2{grid-template-columns:repeat(2,1fr)}
@media(max-width:860px){.g3,.g2{grid-template-columns:1fr}section{padding:48px 0}}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:26px}
.card .ic{width:44px;height:44px;border-radius:13px;background:var(--soft);color:var(--ac2);display:grid;place-items:center;font-size:21px;margin-bottom:14px}
.card p:last-child{margin:0;color:var(--ink2)}
/* čísla */
.cis{display:grid;grid-template-columns:repeat(2,1fr);gap:18px}
.cis .card{display:flex;gap:20px;align-items:flex-start}
.cis .n{font-size:52px;font-weight:800;color:var(--ac);line-height:1;letter-spacing:-.04em;white-space:nowrap}
.cis .n small{font-size:17px;font-weight:700;color:var(--ink2);margin-left:4px}
@media(max-width:700px){.cis{grid-template-columns:1fr}}
/* kroky */
.krok{position:relative;padding-left:66px}
.krok .c{position:absolute;left:0;top:-2px;width:48px;height:48px;border-radius:14px;background:var(--ink);color:#fff;display:grid;place-items:center;font-weight:800;font-size:16px}
/* ceník */
.cn{display:grid;grid-template-columns:repeat(3,1fr);gap:18px}
@media(max-width:860px){.cn{grid-template-columns:1fr}}
.cn .card{display:flex;flex-direction:column}
.cn .cena{font-size:44px;font-weight:800;letter-spacing:-.03em;color:var(--ink)}
.cn .cena small{font-size:19px;color:var(--ink2);margin-left:3px}
.cn h3{margin:6px 0 4px}
.cn .dod{color:var(--warm);font-weight:700;font-size:14px;margin-bottom:14px}
.cn ul{list-style:none;margin:0;padding:0;border-top:1px solid var(--line);padding-top:14px}
.cn li{padding:5px 0 5px 26px;position:relative;color:var(--ink2);font-size:15px}
.cn li:before{content:"✓";position:absolute;left:0;color:var(--ac);font-weight:800}
/* recenze */
.rec{background:#fff;border:1px solid var(--line);border-radius:var(--r);padding:24px}
.rec p{font-size:16px;margin:0 0 14px}
.rec .a{font-size:13px;color:var(--ink2);font-weight:600}
.hvez{color:var(--warm);letter-spacing:2px;margin-bottom:10px}
/* faq */
details{background:#fff;border:1px solid var(--line);border-radius:14px;margin-bottom:10px}
details[open]{border-color:var(--ac)}
summary{cursor:pointer;padding:17px 20px;font-weight:700;list-style:none;display:flex;gap:12px;align-items:flex-start}
summary::-webkit-details-marker{display:none}
summary:after{content:"+";margin-left:auto;color:var(--ac);font-weight:800;font-size:20px;line-height:1}
details[open] summary:after{content:"–"}
details .od{padding:0 20px 18px;color:var(--ink2)}
/* provozovny */
#mapa{height:460px;border-radius:var(--r);border:1px solid var(--line);overflow:hidden;background:#dfe9ee}
.leaflet-container{font:inherit}
.hled{display:flex;gap:10px;flex-wrap:wrap;margin:22px 0 16px}
.hled input{flex:1 1 260px;max-width:380px;padding:12px 16px;border:1px solid var(--line);border-radius:999px;font:inherit;background:#fff}
.mesta{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:14px}
.mesto h3{margin:0 0 8px;font-size:15px;text-transform:uppercase;letter-spacing:.06em;color:var(--ac2)}
.mesto ul{list-style:none;margin:0;padding:0}
.mesto li{background:#fff;border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:8px}
.mesto b{display:block;font-size:15px}
.mesto span{display:block;font-size:13px;color:var(--ink2)}
/* pruh */
.pruh{background:linear-gradient(135deg,#0b1b2b,#13364a);color:#fff;border-radius:22px;padding:42px;display:flex;gap:28px;align-items:center;flex-wrap:wrap}
.pruh h2{margin:0;color:#fff}
.pruh p{margin:8px 0 0;color:#b9cbd8}
.pruh .btn{background:#fff;color:var(--ink);border-color:#fff;margin-left:auto}
.pruh .btn:hover{background:var(--soft);border-color:var(--soft);color:var(--ac2)}
@media(max-width:760px){.pruh{padding:30px}.pruh .btn{margin:6px 0 0}}
/* patička */
footer{background:#0b1b2b;color:#9fb4c4;padding:52px 0 30px;font-size:14px}
footer a{color:#dbe6ee;text-decoration:none}
footer a:hover{color:#fff;text-decoration:underline}
.fg{display:grid;grid-template-columns:1.6fr 1fr 1fr;gap:32px;margin-bottom:34px}
@media(max-width:760px){.fg{grid-template-columns:1fr;gap:22px}}
.fg b{color:#fff;display:block;margin-bottom:10px;font-size:14px}
.fg ul{list-style:none;margin:0;padding:0}
.fg li{margin-bottom:7px}
.soc{display:flex;gap:10px;margin-top:14px}
.soc a{width:38px;height:38px;border-radius:11px;background:rgba(255,255,255,.08);display:grid;place-items:center;font-size:14px;font-weight:700}
.copy{border-top:1px solid rgba(255,255,255,.1);padding-top:20px;font-size:13px;display:flex;gap:16px;flex-wrap:wrap}
`;

// Pračka v hero — vlastní kresba, žádná externí ilustrace.
const PRACKA = `<svg viewBox="0 0 320 340" width="100%" role="img" aria-label="Prádlomat" style="max-width:360px;margin:0 auto;display:block">
<defs><linearGradient id="g1" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#e8f1f5"/></linearGradient>
<linearGradient id="g2" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0ea5a4"/><stop offset="1" stop-color="#38bdf8"/></linearGradient></defs>
<rect x="18" y="14" width="284" height="312" rx="30" fill="url(#g1)" stroke="#d7e3ea" stroke-width="2"/>
<rect x="42" y="40" width="236" height="46" rx="14" fill="#0b1b2b"/>
<circle cx="70" cy="63" r="9" fill="#0ea5a4"/><rect x="92" y="56" width="92" height="7" rx="3.5" fill="#33506a"/><rect x="92" y="70" width="58" height="6" rx="3" fill="#24405a"/>
<circle cx="250" cy="63" r="12" fill="#22405c"/><circle cx="250" cy="63" r="4" fill="#7dd3fc"/>
<circle cx="160" cy="204" r="98" fill="#eef4f7" stroke="#d7e3ea" stroke-width="2"/>
<circle cx="160" cy="204" r="76" fill="url(#g2)" opacity=".16"/>
<circle cx="160" cy="204" r="76" fill="none" stroke="#0ea5a4" stroke-width="3" opacity=".5"/>
<path d="M92 214c16-13 32-13 48 0s32 13 48 0 32-13 48 0v38c0 6-5 10-11 10H103c-6 0-11-4-11-10z" fill="#0ea5a4" opacity=".28"/>
<circle cx="132" cy="176" r="13" fill="#fff" opacity=".85"/><circle cx="186" cy="162" r="9" fill="#fff" opacity=".7"/><circle cx="198" cy="196" r="6" fill="#fff" opacity=".6"/>
<circle cx="160" cy="204" r="98" fill="none" stroke="#c7d8e1" stroke-width="6" opacity=".6"/>
</svg>`;

function hlavicka(o, cesta) {
  const k = o.kontakt || {};
  const polozky = [['/', 'Úvod'], ['/provozovny', 'Kde nás najdete'], ['/cenik', 'Ceník'], ['/faq', 'Časté dotazy'], ['/kontakt', 'Kontakt']];
  return `<header><div class="wrap hd">
    <a class="logo" href="/"><span class="b">💧</span>Kde pereme</a>
    <button class="burger" type="button" aria-label="Menu" onclick="document.querySelector('nav').classList.toggle('open')">☰</button>
    <nav>${polozky.map(([h, n]) => `<a href="${h}"${h === cesta ? ' class="on"' : ''}>${esc(n)}</a>`).join('')}
    ${k.linka ? `<a class="btn navtel" href="tel:${esc(tel(k.linka))}">📞 ${esc(k.linka)}</a>` : ''}</nav>
  </div></header>`;
}

function paticka(o) {
  const k = o.kontakt || {};
  const soc = [[k.facebook, 'f', 'Facebook'], [k.linkedin, 'in', 'LinkedIn'], [k.youtube, '▶', 'YouTube']].filter(([u]) => u);
  return `<footer><div class="wrap">
    <div class="fg">
      <div>
        <b>Kde pereme</b>
        <p style="margin:0;max-width:380px">Samoobslužné prádelny Best Series. Vyperete a usušíte i to, co se doma do pračky nevejde — každý den, kdykoli.</p>
        ${soc.length ? `<div class="soc">${soc.map(([u, z, t]) => `<a href="${esc(u)}" target="_blank" rel="noopener" title="${esc(t)}" aria-label="${esc(t)}">${z}</a>`).join('')}</div>` : ''}
      </div>
      <div><b>Web</b><ul>
        <li><a href="/provozovny">Kde nás najdete</a></li>
        <li><a href="/cenik">Ceník</a></li>
        <li><a href="/faq">Časté dotazy</a></li>
        <li><a href="/media">Média</a></li>
        ${k.spoluprace_url ? `<li><a href="${esc(k.spoluprace_url)}" target="_blank" rel="noopener">Spolupráce ↗</a></li>` : ''}
      </ul></div>
      <div><b>Kontakt</b><ul>
        ${k.linka ? `<li><a href="tel:${esc(tel(k.linka))}">${esc(k.linka)}</a><br><span style="font-size:12px">zákaznická linka 24/7</span></li>` : ''}
        ${k.email ? `<li><a href="mailto:${esc(k.email)}">${esc(k.email)}</a></li>` : ''}
        ${k.adresa ? `<li>${esc(k.adresa)}</li>` : ''}
        ${k.ico ? `<li>IČO ${esc(k.ico)}</li>` : ''}
      </ul></div>
    </div>
    <div class="copy"><span>© ${new Date().getFullYear()} ${esc(k.provozovatel || 'Best Series s.r.o.')}</span><span>Všechna práva vyhrazena.</span></div>
  </div></footer>`;
}

function layout({ o, cesta, titulek, popis, telo, hlava = '', jsonld = [], url }) {
  const kan = url.zaklad + (cesta === '/' ? '/' : cesta);
  return `<!DOCTYPE html><html lang="cs"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(titulek)}</title>
<meta name="description" content="${esc(popis)}">
<link rel="canonical" href="${esc(kan)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Kde pereme">
<meta property="og:title" content="${esc(titulek)}"><meta property="og:description" content="${esc(popis)}">
<meta property="og:url" content="${esc(kan)}"><meta property="og:locale" content="cs_CZ">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#0ea5a4">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${STYL}</style>${hlava}
${jsonld.map((j) => `<script type="application/ld+json">${JSON.stringify(j).replace(/</g, '\\u003c')}</script>`).join('')}
</head><body>
${hlavicka(o, cesta)}
<main>${telo}</main>
${paticka(o)}
</body></html>`;
}

function organizace(o, url) {
  const k = o.kontakt || {};
  const j = {
    '@context': 'https://schema.org', '@type': 'Organization',
    name: k.provozovatel || 'Best Series s.r.o.', alternateName: 'Kde pereme', url: url.zaklad + '/',
  };
  if (k.linka) j.telephone = k.linka;
  if (k.email) j.email = k.email;
  if (k.ico) j.identifier = k.ico;
  if (k.adresa) j.address = { '@type': 'PostalAddress', streetAddress: k.adresa, addressCountry: 'CZ' };
  const soc = [k.facebook, k.linkedin, k.youtube].filter(Boolean);
  if (soc.length) j.sameAs = soc;
  return j;
}

// ── Stránky ───────────────────────────────────────────────────────────────
function domu(o, url) {
  const t = o.texty || {}, k = o.kontakt || {};
  const pocet = (o.provozovny || []).length;
  const telo = `
<div class="hero"><div class="wrap">
  <div>
    <span class="kicker">🧺 Samoobslužné prádelny · nonstop</span>
    <h1>${esc(t.hero_nadpis || 'Čistota na dosah')}</h1>
    <p class="lead">${esc(t.hero_podnadpis || '')}</p>
    <div class="cta"><a class="btn" href="/provozovny">Kde nás najdete</a><a class="btn o" href="/cenik">Ceník praní</a></div>
    ${t.hero_poznamka ? `<p class="pozn">${esc(t.hero_poznamka)}</p>` : ''}
    <div class="sip">
      <div><b>${pocet || '110+'}</b><span>míst v Česku</span></div>
      <div><b>24/7</b><span>otevřeno i podpora</span></div>
      <div><b>30 min</b><span>a máte vyprané</span></div>
    </div>
  </div>
  <div>${PRACKA}</div>
</div></div>

${(o.prednosti || []).length ? `<section class="alt"><div class="wrap">
  <div class="grid g3">${(o.prednosti || []).map((p, i) => `<div class="card"><div class="ic">${['🕐', '🧴', '📍'][i % 3]}</div><h3>${esc(p.nadpis)}</h3><p>${esc(p.text)}</p></div>`).join('')}</div>
</div></section>` : ''}

${(o.cisla || []).length ? `<section><div class="wrap">
  <div class="sec-h"><h2>Perte velké prádlo moderním způsobem</h2><p class="lead">Prádelnám odzvonilo. Peřinu, deku i spacák hodíte do pračky, která na to má.</p></div>
  <div class="cis">${(o.cisla || []).map((c) => `<div class="card"><div class="n">${esc(c.hodnota)}<small>${esc(c.jednotka)}</small></div><p>${esc(c.popis)}</p></div>`).join('')}</div>
</div></section>` : ''}

${(o.kroky || []).length ? `<section class="alt"><div class="wrap">
  <div class="sec-h"><h2>Co musíte vědět</h2><p class="lead">Prádlomaty nejsou žádná věda — zvládnete v nich prát i vy.</p></div>
  <div class="grid g3">${(o.kroky || []).map((s2) => `<div class="card krok"><span class="c">${esc(s2.cislo)}</span><h3>${esc(s2.nadpis)}</h3><p>${esc(s2.text)}</p></div>`).join('')}</div>
</div></section>` : ''}

${(o.cenik || []).length ? `<section><div class="wrap">
  <div class="sec-h"><h2>Ceník praní a sušení</h2><p class="lead">Prací prostředky jsou v ceně. Platíte kartou, v některých kioscích i hotově.</p></div>
  ${cenikKarty(o)}
  <p style="margin-top:22px"><a class="btn o" href="/cenik">Podrobný ceník</a></p>
</div></section>` : ''}

<section class="alt"><div class="wrap">
  <div class="pruh">
    <div><h2>Hledáte nejbližší prádelnu?</h2><p>Najdete nás u obchodních domů a retail parků po celé republice${pocet ? ` — zatím na ${pocet} místech` : ''}.</p></div>
    <a class="btn" href="/provozovny">Otevřít mapu</a>
  </div>
</div></section>

${(o.recenze || []).length ? `<section><div class="wrap">
  <div class="sec-h"><h2>Jak prádlomaty hodnotí zákazníci</h2><p class="lead">Co o našich prádelnách lidé napsali na Googlu.</p></div>
  <div class="grid g3">${(o.recenze || []).map((r) => `<div class="rec"><div class="hvez">★★★★★</div><p>„${esc(r.text)}"</p><div class="a">${esc(r.autor)}${r.zdroj ? ' · ' + esc(r.zdroj) : ''}</div></div>`).join('')}</div>
</div></section>` : ''}

${(o.faq || []).length ? `<section class="alt"><div class="wrap">
  <div class="sec-h"><h2>Časté dotazy</h2></div>
  ${(o.faq || []).slice(0, 4).map(detail).join('')}
  <p style="margin-top:18px"><a class="btn o" href="/faq">Všechny dotazy</a></p>
</div></section>` : ''}

<section><div class="wrap" style="text-align:center">
  <h2>Nevíte si rady?</h2>
  <p class="lead" style="max-width:560px;margin:0 auto 24px">Zákaznická linka je vám k dispozici nepřetržitě — zavoláme i zpátky, když se zrovna nedovoláte.</p>
  ${k.linka ? `<a class="btn" href="tel:${esc(tel(k.linka))}">📞 ${esc(k.linka)}</a>` : ''}
</div></section>`;

  return layout({ o, cesta: '/', url, telo,
    titulek: 'Prádlomaty Kde pereme — samoobslužná prádelna nonstop',
    popis: 'Samoobslužné prádelny po celém Česku. Vyperete a usušíte peřiny, deky i velké prádlo — čisté a voňavé za 30 minut. Otevřeno nonstop, platba kartou.',
    jsonld: [organizace(o, url)] });
}

const detail = (f) => `<details><summary>${esc(f.otazka)}</summary><div class="od">${esc(f.odpoved)}</div></details>`;

function cenikKarty(o) {
  return `<div class="cn">${(o.cenik || []).map((c) => `<div class="card">
    <div class="cena">${esc(c.cena)}<small>${esc(c.mena || 'Kč')}</small></div>
    <h3>${esc(c.nazev)}</h3>
    ${c.dodatek ? `<div class="dod">${esc(c.dodatek)}</div>` : '<div class="dod">&nbsp;</div>'}
    ${(c.polozky || []).length ? `<ul>${(c.polozky || []).map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
  </div>`).join('')}</div>`;
}

function cenik(o, url) {
  const telo = `<section><div class="wrap">
    <div class="sec-h"><h1 style="font-size:clamp(30px,4.5vw,46px)">Ceník praní a sušení</h1>
    <p class="lead">Ceny platí ve všech prádlomatech. Prací prostředky jsou vždy v ceně — vlastní si nosit nemusíte.</p></div>
    ${cenikKarty(o)}
    <div class="card" style="margin-top:24px"><h3>Co se do ceny počítá</h3>
      <p>V ceně praní je voda, ohřev, prací prostředek i jeho dávkování. Aviváž si můžete přikoupit při volbě programu. Sušení se platí zvlášť podle délky.</p>
      <p style="margin:0">Platit lze kartou, v některých kioscích i hotově. Pozor: Prádlomat nevrací drobné.</p></div>
    <p style="margin-top:26px"><a class="btn" href="/provozovny">Najít nejbližší prádelnu</a></p>
  </div></section>`;
  return layout({ o, cesta: '/cenik', url, telo,
    titulek: 'Ceník praní a sušení — Kde pereme',
    popis: 'Kolik stojí praní v prádlomatu: pračka 8 kg, pračka 18 kg a sušička. Prací prostředky jsou v ceně, platba kartou i hotově.',
    jsonld: [organizace(o, url)] });
}

function faq(o, url) {
  const telo = `<section><div class="wrap">
    <div class="sec-h"><h1 style="font-size:clamp(30px,4.5vw,46px)">Časté dotazy</h1>
    <p class="lead">Nenašli jste to, co hledáte? Zavolejte na zákaznickou linku, poradíme i po telefonu.</p></div>
    ${(o.faq || []).map(detail).join('')}
  </div></section>`;
  const j = (o.faq || []).length ? [{
    '@context': 'https://schema.org', '@type': 'FAQPage',
    mainEntity: (o.faq || []).map((f) => ({ '@type': 'Question', name: f.otazka, acceptedAnswer: { '@type': 'Answer', text: f.odpoved } })),
  }] : [];
  return layout({ o, cesta: '/faq', url, telo,
    titulek: 'Časté dotazy o praní v prádlomatu — Kde pereme',
    popis: 'Jak dlouho trvá praní, jak se platí, co s peřinami a přikrývkami a jestli si musíte nosit vlastní prací prostředky.',
    jsonld: [organizace(o, url)].concat(j) });
}

function provozovny(o, url) {
  const p = (o.provozovny || []).filter((x) => x.nazev);
  const sSouradnicemi = p.filter((x) => x.lat != null && x.lng != null);
  const mesta = {};
  p.forEach((x) => { const m = x.mesto || 'Ostatní'; (mesta[m] = mesta[m] || []).push(x); });
  const poradi = Object.keys(mesta).sort((a, b) => a.localeCompare(b, 'cs'));
  const telo = `<section><div class="wrap">
    <div class="sec-h"><h1 style="font-size:clamp(30px,4.5vw,46px)">Kde nás najdete</h1>
    <p class="lead">Najdete nás u obchodních domů a retail parků. Síť prádelen každý den roste${p.length ? ` — zatím je nás ${p.length}` : ''}.</p></div>
    ${sSouradnicemi.length ? '<div id="mapa"></div>' : ''}
    <div class="hled"><input type="search" id="hled" placeholder="Hledat podle města nebo adresy…" aria-label="Hledat provozovnu"></div>
    <div class="mesta" id="seznam">
      ${poradi.map((m) => `<div class="mesto" data-m="${esc(m.toLowerCase())}"><h3>${esc(m)}</h3><ul>${mesta[m].map((x) => `<li data-h="${esc(((x.nazev || '') + ' ' + (x.adresa || '') + ' ' + (x.mesto || '')).toLowerCase())}"><b>${esc(x.nazev)}</b>${x.adresa ? `<span>${esc(x.adresa)}</span>` : ''}${x.otevreno ? `<span>${esc(x.otevreno)}</span>` : ''}</li>`).join('')}</ul></div>`).join('')}
    </div>
    ${p.length ? '' : '<p class="lead">Seznam provozoven právě doplňujeme. Zavolejte nám a rádi vám nejbližší prádelnu poradíme.</p>'}
  </div></section>
  <script>
  (function(){
    var vst=document.getElementById('hled');
    vst&&vst.addEventListener('input',function(){
      var q=this.value.toLowerCase().trim();
      document.querySelectorAll('#seznam .mesto').forEach(function(m){
        var vid=0;
        m.querySelectorAll('li').forEach(function(li){var ok=!q||li.dataset.h.indexOf(q)>=0;li.style.display=ok?'':'none';if(ok)vid++;});
        m.style.display=vid?'':'none';
      });
    });
    var body=${JSON.stringify(sSouradnicemi.map((x) => ({ n: x.nazev, a: x.adresa || '', lat: x.lat, lng: x.lng })))};
    var el=document.getElementById('mapa');
    if(el&&(!body.length||!window.L)){el.style.display='none';}
    if(body.length&&window.L){
      var mapa=L.map('mapa',{scrollWheelZoom:false}).setView([49.8,15.5],7);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'&copy; přispěvatelé OpenStreetMap'}).addTo(mapa);
      var sk=[];
      body.forEach(function(b){
        var mk=L.marker([b.lat,b.lng]).addTo(mapa);
        mk.bindPopup('<b>'+b.n.replace(/</g,'&lt;')+'</b>'+(b.a?'<br>'+b.a.replace(/</g,'&lt;'):''));
        sk.push([b.lat,b.lng]);
      });
      if(sk.length>1)mapa.fitBounds(sk,{padding:[30,30]});else mapa.setView(sk[0],14);
    }
  })();
  </script>`;
  const j = sSouradnicemi.length ? [{
    '@context': 'https://schema.org', '@type': 'ItemList',
    itemListElement: sSouradnicemi.slice(0, 200).map((x, i) => ({
      '@type': 'ListItem', position: i + 1,
      item: Object.assign({ '@type': 'LocalBusiness', name: x.nazev, geo: { '@type': 'GeoCoordinates', latitude: x.lat, longitude: x.lng } },
        x.adresa ? { address: { '@type': 'PostalAddress', streetAddress: x.adresa, addressLocality: x.mesto || undefined, addressCountry: 'CZ' } } : {}),
    })),
  }] : [];
  return layout({ o, cesta: '/provozovny', url, telo,
    titulek: 'Kde nás najdete — prádlomaty po celém Česku',
    popis: 'Mapa a seznam samoobslužných prádelen Kde pereme. Najdete nás u obchodních domů a retail parků po celé republice.',
    hlava: sSouradnicemi.length ? '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css"><script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>' : '',
    jsonld: [organizace(o, url)].concat(j) });
}

function kontakt(o, url) {
  const k = o.kontakt || {};
  const telo = `<section><div class="wrap">
    <div class="sec-h"><h1 style="font-size:clamp(30px,4.5vw,46px)">Kontakt</h1>
    <p class="lead">Linka je otevřená nepřetržitě. Když se zrovna nedovoláte, pošlete SMS — zavoláme zpět.</p></div>
    <div class="grid g2">
      <div class="card"><div class="ic">📞</div><h3>Zákaznická linka</h3>
        ${k.linka ? `<p style="font-size:26px;font-weight:800;margin:0 0 8px"><a href="tel:${esc(tel(k.linka))}" style="text-decoration:none;color:var(--ac2)">${esc(k.linka)}</a></p>` : ''}
        <p>Nonstop, 7 dní v týdnu. Poradíme s praním, platbou i tím, když se něco nepovede.</p>
        ${k.email ? `<p style="margin:0"><a href="mailto:${esc(k.email)}">${esc(k.email)}</a></p>` : ''}</div>
      <div class="card"><div class="ic">🏢</div><h3>Provozovatel</h3>
        <p style="margin:0 0 4px"><b>${esc(k.provozovatel || '')}</b></p>
        ${k.adresa ? `<p style="margin:0 0 4px">${esc(k.adresa)}</p>` : ''}
        ${k.ico ? `<p style="margin:0">IČO ${esc(k.ico)}</p>` : ''}
        ${k.spoluprace_url ? `<p style="margin:16px 0 0"><a class="btn o" href="${esc(k.spoluprace_url)}" target="_blank" rel="noopener">Chci prádlomat provozovat ↗</a></p>` : ''}</div>
    </div>
  </div></section>`;
  return layout({ o, cesta: '/kontakt', url, telo,
    titulek: 'Kontakt — Kde pereme',
    popis: 'Zákaznická linka prádlomatů Kde pereme je otevřená nonstop. Provozovatelem sítě je Best Series s.r.o.',
    jsonld: [organizace(o, url)] });
}

function media(o, url) {
  const k = o.kontakt || {};
  const telo = `<section><div class="wrap">
    <div class="sec-h"><h1 style="font-size:clamp(30px,4.5vw,46px)">Média</h1>
    <p class="lead">Sledujte naši cestu na sociálních sítích a připojte se k nám.</p></div>
    <div class="grid g3">
      ${k.youtube ? `<div class="card"><div class="ic">▶</div><h3>Video</h3><p>Podívejte se, jak praní v prádlomatu vypadá.</p><p style="margin:0"><a class="btn o" href="${esc(k.youtube)}" target="_blank" rel="noopener">Přehrát na YouTube ↗</a></p></div>` : ''}
      ${k.facebook ? `<div class="card"><div class="ic">f</div><h3>Facebook</h3><p>Novinky, nové provozovny a akce.</p><p style="margin:0"><a class="btn o" href="${esc(k.facebook)}" target="_blank" rel="noopener">Otevřít ↗</a></p></div>` : ''}
      ${k.linkedin ? `<div class="card"><div class="ic">in</div><h3>LinkedIn</h3><p>Co se děje ve firmě za prádlomaty.</p><p style="margin:0"><a class="btn o" href="${esc(k.linkedin)}" target="_blank" rel="noopener">Otevřít ↗</a></p></div>` : ''}
    </div>
  </div></section>`;
  return layout({ o, cesta: '/media', url, telo,
    titulek: 'Média — Kde pereme',
    popis: 'Video, Facebook a LinkedIn sítě samoobslužných prádelen Kde pereme.',
    jsonld: [organizace(o, url)] });
}

function nenalezeno(o, url) {
  const telo = `<section><div class="wrap" style="text-align:center;padding:40px 0">
    <h1>Stránka nenalezena</h1>
    <p class="lead" style="max-width:520px;margin:0 auto 26px">Tahle adresa u nás nic nemá. Zkuste mapu provozoven nebo se vraťte na úvod.</p>
    <p><a class="btn" href="/provozovny">Kde nás najdete</a> <a class="btn o" href="/">Na úvod</a></p>
  </div></section>`;
  return layout({ o, cesta: '/404', url, telo, titulek: 'Stránka nenalezena — Kde pereme', popis: 'Stránka nenalezena.' });
}

module.exports = { domu, provozovny, cenik, faq, kontakt, media, nenalezeno, esc };
