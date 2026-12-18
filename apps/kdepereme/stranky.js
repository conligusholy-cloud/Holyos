// Vykreslení stránek webu kdepereme.cz. Žádný build krok, žádný framework —
// stránka se skládá na serveru a do prohlížeče jde hotové HTML.
//
// Fotky jsou nepovinné: když soubor v public/foto/ existuje, použije se;
// když ne, nastoupí kreslená varianta a nikde nezůstane díra.
'use strict';
const fs = require('fs');
const path = require('path');

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const tel = (s) => String(s || '').replace(/[^0-9+]/g, '');
const FOTO_DIR = path.join(__dirname, 'public', 'foto');
const maFoto = (jmeno) => { try { return fs.existsSync(path.join(FOTO_DIR, jmeno)); } catch (e) { return false; } };
const prvniFoto = (...jmena) => jmena.find(maFoto) || null;

// ── Ikony ────────────────────────────────────────────────────────────────
// Kreslené čárou, ne emoji: emoji se na každém systému vykreslí jinak a drobí dojem.
const I = {
  hodiny: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  kapka: '<path d="M12 3s6 6.4 6 10.3A6 6 0 0 1 6 13.3C6 9.4 12 3 12 3z"/>',
  pin: '<path d="M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11z"/><circle cx="12" cy="10" r="2.6"/>',
  karta: '<rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M2.5 10h19"/>',
  zamek: '<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
  sluchatko: '<path d="M4.5 5.5c0-1 .8-1.8 1.8-1.8h2c.8 0 1.5.5 1.7 1.3l.8 2.6c.2.7 0 1.5-.6 1.9l-1.4 1a12 12 0 0 0 5 5l1-1.4c.5-.6 1.2-.8 1.9-.6l2.6.8c.8.2 1.3.9 1.3 1.7v2c0 1-.8 1.8-1.8 1.8C10.6 20.3 4.5 14.2 4.5 5.5z"/>',
  zprava: '<rect x="3" y="5" width="18" height="13" rx="3"/><path d="M3.5 7.5 12 13l8.5-5.5"/>',
  perina: '<path d="M3 9.5c3-2 6-2 9 0s6 2 9 0"/><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 14.5c3-2 6-2 9 0s6 2 9 0"/>',
  buben: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4"/>',
  jiskra: '<path d="M12 3.5 13.7 9l5.5 1.7-5.5 1.7L12 18l-1.7-5.6L4.8 10.7 10.3 9z"/>',
  sipka: '<path d="M5 12h13"/><path d="m12.5 6.5 5.5 5.5-5.5 5.5"/>',
  deka: '<path d="m3.5 8.5 8.5-4.5 8.5 4.5-8.5 4.5z"/><path d="m3.5 12.8 8.5 4.5 8.5-4.5"/><path d="m3.5 16.6 8.5 4.5 8.5-4.5"/>',
  spacak: '<rect x="5.5" y="3" width="13" height="18" rx="6.5"/><path d="M12 5.5v13"/>',
  koberec: '<rect x="2.5" y="8" width="19" height="8" rx="4"/><path d="M7 8v8"/><path d="M11 10.5h7"/>',
};
const ic = (k, v) => '<svg class="i" viewBox="0 0 24 24" width="' + (v || 24) + '" height="' + (v || 24) + '" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + I[k] + '</svg>';

const STYL = `
*{box-sizing:border-box}
:root{
 --ink:#07141f;--ink2:#51677a;--line:#e3ebf0;--bg:#f6f9fb;--card:#fff;
 --ac:#0ea5a4;--ac2:#0a7f7e;--lt:#5eead4;--soft:#e7f8f6;--warm:#ffb020;--r:20px;
 --sin:cubic-bezier(.22,1,.36,1)}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 "Plus Jakarta Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;-webkit-font-smoothing:antialiased;overflow-x:hidden}
a{color:inherit}
img{max-width:100%;display:block}
.i{flex:none}
.wrap{max-width:1140px;margin:0 auto;padding:0 20px}
h1,h2,h3{line-height:1.08;margin:0 0 .45em;letter-spacing:-.03em;font-weight:800}
h1{font-size:clamp(38px,6.6vw,70px)}
h2{font-size:clamp(28px,4vw,46px)}
h3{font-size:20px;letter-spacing:-.02em}
p{margin:0 0 1em}
.lead{font-size:clamp(17px,1.9vw,20px);color:var(--ink2);line-height:1.6}
.btn{display:inline-flex;align-items:center;gap:10px;background:var(--ac);color:#fff;border:1px solid var(--ac);padding:15px 26px;border-radius:999px;font-weight:700;text-decoration:none;font-size:16px;transition:transform .2s var(--sin),background .2s,box-shadow .2s;box-shadow:0 10px 24px -12px rgba(14,165,164,.9)}
.btn:hover{background:var(--ac2);border-color:var(--ac2);transform:translateY(-2px);box-shadow:0 16px 30px -14px rgba(14,165,164,.95)}
.btn.o{background:transparent;color:var(--ink);border-color:var(--line);box-shadow:none}
.btn.o:hover{border-color:var(--ac);color:var(--ac2);background:#fff}
.btn.sv{background:#fff;color:var(--ink);border-color:#fff}
.btn.sv:hover{background:var(--lt);border-color:var(--lt);color:#07141f}
.btn.pr{background:transparent;color:#fff;border-color:rgba(255,255,255,.3);box-shadow:none}
.btn.pr:hover{background:rgba(255,255,255,.1);border-color:#fff;color:#fff}

/* odkrývání při scrollu — bez JS se nic neschová */
html.rv [data-rv]{opacity:0;transform:translateY(22px)}
html.rv [data-rv].on{opacity:1;transform:none;transition:opacity .7s var(--sin),transform .7s var(--sin)}
@media(prefers-reduced-motion:reduce){html.rv [data-rv]{opacity:1;transform:none}}

/* hlavička */
header{position:sticky;top:0;z-index:60;background:#07141f;border-bottom:1px solid rgba(255,255,255,.08);transition:background .3s}
header.svetla{background:rgba(255,255,255,.86);border-bottom-color:var(--line)}
.hd{display:flex;align-items:center;gap:18px;height:74px}
.logo{display:flex;align-items:center;gap:11px;font-weight:800;font-size:19px;text-decoration:none;letter-spacing:-.03em;color:#fff}
header.svetla .logo{color:var(--ink)}
.logo .b{width:38px;height:38px;border-radius:12px;background:linear-gradient(140deg,var(--lt),var(--ac));display:grid;place-items:center;color:#06231f}
nav{margin-left:auto;display:flex;gap:2px;align-items:center}
nav a{padding:10px 13px;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;color:rgba(255,255,255,.72);transition:.15s}
nav a:hover{background:rgba(255,255,255,.1);color:#fff}
nav a.on{color:#fff}
header.svetla nav a{color:var(--ink2)}
header.svetla nav a:hover{background:var(--soft);color:var(--ac2)}
header.svetla nav a.on{color:var(--ink)}
.navtel{margin-left:8px;padding:11px 20px!important;font-size:15px}
.burger{display:none;margin-left:auto;background:none;border:1px solid rgba(255,255,255,.25);color:#fff;border-radius:11px;width:44px;height:44px;font-size:19px;cursor:pointer}
header.svetla .burger{border-color:var(--line);color:var(--ink)}
@media(max-width:940px){
 nav{position:fixed;inset:74px 0 auto;background:#07141f;border-bottom:1px solid rgba(255,255,255,.1);flex-direction:column;align-items:stretch;padding:12px 20px 20px;gap:2px;display:none;margin:0}
 nav.open{display:flex}
 nav a{padding:14px 10px;font-size:17px;color:#fff}
 .navtel{margin:8px 0 0;justify-content:center}
 .burger{display:block}
}

/* hero */
.hero{position:relative;background:#07141f;color:#fff;padding:92px 0 104px;overflow:hidden}
.hero:before{content:"";position:absolute;width:900px;height:900px;left:-240px;top:-380px;background:radial-gradient(circle,rgba(14,165,164,.38),transparent 62%);pointer-events:none}
.hero:after{content:"";position:absolute;width:760px;height:760px;right:-200px;bottom:-320px;background:radial-gradient(circle,rgba(56,189,248,.26),transparent 62%);pointer-events:none}
.hero .wrap{position:relative;display:grid;grid-template-columns:1.1fr .9fr;gap:56px;align-items:center}
.hero h1{color:#fff}
.hero .lead{color:#b4c8d6;max-width:30em}
.kicker{display:inline-flex;align-items:center;gap:9px;background:rgba(94,234,212,.14);color:var(--lt);border:1px solid rgba(94,234,212,.28);border-radius:999px;padding:8px 17px;font-size:13.5px;font-weight:700;margin-bottom:22px;letter-spacing:.01em}
.cta{display:flex;gap:12px;flex-wrap:wrap;margin:30px 0 0}
.duv{display:flex;gap:10px 26px;flex-wrap:wrap;margin-top:34px;padding-top:26px;border-top:1px solid rgba(255,255,255,.12)}
.duv div{display:flex;align-items:center;gap:9px;font-size:14px;color:#b4c8d6}
.duv b{color:#fff;font-weight:700}
.duv .i{color:var(--lt)}
@media(max-width:940px){.hero .wrap{grid-template-columns:1fr;gap:40px}.hero{padding:60px 0 68px}}

/* pračka v hero */
.stroj{position:relative;max-width:420px;margin:0 auto;aspect-ratio:1/1.06;border-radius:34px;background:linear-gradient(160deg,#122c3c,#0b1f2c);border:1px solid rgba(255,255,255,.1);box-shadow:0 50px 90px -40px rgba(0,0,0,.9);overflow:hidden}
.stroj .panel{position:absolute;left:9%;right:9%;top:7%;height:13%;border-radius:14px;background:#07141f;border:1px solid rgba(255,255,255,.07);display:flex;align-items:center;gap:10px;padding:0 16px}
.stroj .led{width:11px;height:11px;border-radius:50%;background:var(--lt);box-shadow:0 0 14px var(--lt);animation:tep 2.4s infinite}
@keyframes tep{0%,100%{opacity:1}50%{opacity:.35}}
.stroj .cary{flex:1;display:grid;gap:6px}
.stroj .cary span{display:block;height:5px;border-radius:3px;background:rgba(255,255,255,.16)}
.stroj .cary span:last-child{width:52%}
.stroj .dv{position:absolute;left:50%;top:56%;transform:translate(-50%,-50%);width:62%;aspect-ratio:1;border-radius:50%;background:radial-gradient(circle at 34% 30%,rgba(255,255,255,.1),rgba(7,20,31,.85));border:10px solid #16394c;box-shadow:inset 0 0 50px rgba(0,0,0,.65),0 0 60px rgba(14,165,164,.22)}
.stroj .vod{position:absolute;inset:14%;border-radius:50%;overflow:hidden}
.stroj .vod:before{content:"";position:absolute;width:210%;height:210%;left:-55%;top:34%;background:linear-gradient(180deg,rgba(94,234,212,.5),rgba(14,165,164,.26));border-radius:43%;animation:tocit 11s linear infinite}
@keyframes tocit{to{transform:rotate(360deg)}}
.stroj .bub{position:absolute;border-radius:50%;background:rgba(255,255,255,.55);animation:stoup 5.5s ease-in infinite}
@media(prefers-reduced-motion:reduce){.stroj .vod:before,.stroj .bub,.stroj .led{animation:none}}
@keyframes stoup{0%{transform:translateY(0);opacity:0}25%{opacity:.9}100%{transform:translateY(-120px);opacity:0}}
.stroj .foto{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}

/* vystrizeny produkt v hero (prádlomat na pruhledném pozadí) */
.prod{position:relative;max-width:560px;margin:0 auto}
.prod:before{content:"";position:absolute;inset:4% -8% 10%;background:radial-gradient(closest-side,rgba(14,165,164,.34),transparent 72%);filter:blur(10px)}
.prod img{position:relative;width:100%;height:auto;filter:drop-shadow(0 46px 60px rgba(0,0,0,.6));animation:vznas 7s ease-in-out infinite}
.prod .stin{position:absolute;left:12%;right:12%;bottom:1%;height:26px;border-radius:50%;background:radial-gradient(closest-side,rgba(0,0,0,.6),transparent 72%)}
@keyframes vznas{0%,100%{transform:translateY(0)}50%{transform:translateY(-12px)}}
@media(prefers-reduced-motion:reduce){.prod img{animation:none}}

/* sekce */
section{padding:88px 0}
section.bila{background:#fff}
section.tma{background:#07141f;color:#fff}
section.tma h2{color:#fff}
section.tma .lead{color:#9fb6c6}
.sh{max-width:680px;margin-bottom:46px}
.sh .nad{display:inline-flex;align-items:center;gap:8px;color:var(--ac2);font-weight:800;font-size:13px;letter-spacing:.1em;text-transform:uppercase;margin-bottom:14px}
section.tma .sh .nad{color:var(--lt)}
.mr{display:grid;gap:20px}
.m3{grid-template-columns:repeat(3,1fr)}
.m2{grid-template-columns:repeat(2,1fr)}
.m4{grid-template-columns:repeat(4,1fr)}
@media(max-width:980px){.m3,.m4{grid-template-columns:repeat(2,1fr)}}
@media(max-width:680px){.m2,.m3,.m4{grid-template-columns:1fr}section{padding:60px 0}}

.ka{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:28px;transition:transform .3s var(--sin),box-shadow .3s var(--sin),border-color .3s}
.ka:hover{transform:translateY(-4px);box-shadow:0 26px 50px -34px rgba(7,20,31,.5);border-color:#d3e3ea}
.ka .ik{width:50px;height:50px;border-radius:15px;background:var(--soft);color:var(--ac2);display:grid;place-items:center;margin-bottom:18px}
.ka p:last-child{margin:0;color:var(--ink2)}
section.tma .ka{background:rgba(255,255,255,.05);border-color:rgba(255,255,255,.1)}
section.tma .ka p{color:#9fb6c6}
section.tma .ka .ik{background:rgba(94,234,212,.14);color:var(--lt)}

/* vejde se */
.vej{display:grid;grid-template-columns:repeat(4,1fr);gap:16px}
.vej div{background:#fff;border:1px solid var(--line);border-radius:16px;padding:22px;text-align:center;transition:transform .3s var(--sin),border-color .3s}
.vej div:hover{transform:translateY(-4px);border-color:var(--ac)}
.vej .i{color:var(--ac);margin:0 auto 12px}
.vej b{display:block;font-size:16px}
.vej span{font-size:13.5px;color:var(--ink2)}
@media(max-width:680px){.vej{grid-template-columns:1fr 1fr}}
.vej-plus{display:flex;gap:16px;align-items:center;margin-top:16px;background:var(--soft);border:1px solid rgba(14,165,164,.25);border-radius:16px;padding:20px 24px}
.vej-plus .i{color:var(--ac);flex:none}
.vej-plus b{display:block;font-size:16.5px;margin-bottom:2px}
.vej-plus span{font-size:14.5px;color:var(--ink2)}

/* srovnání */
.srv{display:grid;grid-template-columns:1fr 1fr;gap:20px;max-width:880px}
.srv>div{border-radius:var(--r);padding:28px}
.srv .doma{background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1)}
.srv .my{background:linear-gradient(150deg,rgba(94,234,212,.16),rgba(14,165,164,.08));border:1px solid rgba(94,234,212,.34)}
.srv h3{margin-bottom:16px}
.srv ul{list-style:none;margin:0;padding:0}
.srv li{padding:9px 0 9px 30px;position:relative;color:#9fb6c6;font-size:15.5px}
.srv .doma li:before{content:"×";position:absolute;left:4px;top:7px;color:#f87171;font-size:19px;font-weight:700}
.srv .my li{color:#dff6f2}
.srv .my li:before{content:"✓";position:absolute;left:2px;top:9px;color:var(--lt);font-weight:800}
@media(max-width:680px){.srv{grid-template-columns:1fr}}

/* jak to funguje */
.osa{position:relative;display:grid;grid-template-columns:repeat(4,1fr);gap:22px}
.osa:before{content:"";position:absolute;left:28px;right:28px;top:27px;height:2px;background:linear-gradient(90deg,var(--ac),rgba(14,165,164,.15))}
.osa .kr{position:relative}
.osa .c{width:56px;height:56px;border-radius:50%;background:var(--ac);color:#fff;display:grid;place-items:center;font-weight:800;font-size:18px;margin-bottom:18px;box-shadow:0 0 0 8px var(--bg)}
section.bila .osa .c{box-shadow:0 0 0 8px #fff}
.osa .cas{font-size:12.5px;font-weight:800;color:var(--ac2);letter-spacing:.06em;text-transform:uppercase;margin-bottom:6px}
.osa h3{font-size:18px;margin-bottom:6px}
.osa p{color:var(--ink2);font-size:15px;margin:0}
@media(max-width:980px){.osa{grid-template-columns:1fr 1fr}.osa:before{display:none}}
@media(max-width:560px){.osa{grid-template-columns:1fr}}

/* čísla */
.cis{display:grid;grid-template-columns:1fr 1fr;gap:20px}
.cis .ka{display:flex;gap:24px;align-items:flex-start}
.cis .n{font-size:62px;font-weight:800;color:var(--ac);line-height:.9;letter-spacing:-.05em;white-space:nowrap}
.cis .n small{font-size:18px;font-weight:700;color:var(--ink2);margin-left:5px;letter-spacing:0}
section.tma .cis .n{color:var(--lt)}
@media(max-width:760px){.cis{grid-template-columns:1fr}}

/* ceník */
.cn{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}
@media(max-width:860px){.cn{grid-template-columns:1fr}}
.cn .ka{display:flex;flex-direction:column;position:relative}
.cn .ka.hit{border-color:var(--ac);box-shadow:0 26px 50px -34px rgba(14,165,164,.8)}
.cn .stit{position:absolute;top:-12px;left:28px;background:var(--ac);color:#fff;font-size:11.5px;font-weight:800;letter-spacing:.07em;text-transform:uppercase;padding:5px 13px;border-radius:999px}
.cn .cena{font-size:50px;font-weight:800;letter-spacing:-.04em;line-height:1}
.cn .cena small{font-size:20px;color:var(--ink2);margin-left:4px;letter-spacing:0}
.cn h3{margin:12px 0 4px}
.cn .cas{display:flex;align-items:center;gap:6px;font-size:13.5px;font-weight:700;color:var(--ac2);margin:-8px 0 14px}
.cn .dod{color:#b07400;font-weight:700;font-size:14px;margin-bottom:16px;min-height:21px}
.cn ul{list-style:none;margin:0;padding:16px 0 0;border-top:1px solid var(--line)}
.cn li{padding:6px 0 6px 28px;position:relative;color:var(--ink2);font-size:15px}
.cn li:before{content:"✓";position:absolute;left:2px;color:var(--ac);font-weight:800}

/* galerie */
.gal{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.gal figure{margin:0;border-radius:var(--r);overflow:hidden;border:1px solid var(--line);background:#fff;aspect-ratio:4/3}
.gal img{width:100%;height:100%;object-fit:cover;transition:transform .6s var(--sin)}
.gal figure:hover img{transform:scale(1.05)}
@media(max-width:860px){.gal{grid-template-columns:1fr}}

/* recenze */
.rec{background:#fff;border:1px solid var(--line);border-radius:var(--r);padding:26px;display:flex;flex-direction:column}
section.tma .rec{background:rgba(255,255,255,.05);border-color:rgba(255,255,255,.1)}
.rec p{font-size:16.5px;margin:0 0 16px;line-height:1.6}
.rec .a{font-size:13.5px;color:var(--ink2);font-weight:700;margin-top:auto}
section.tma .rec .a{color:#9fb6c6}
.hv{color:var(--warm);letter-spacing:3px;margin-bottom:12px;font-size:14px}

/* faq */
details{background:#fff;border:1px solid var(--line);border-radius:16px;margin-bottom:10px;transition:border-color .2s}
section.tma details{background:rgba(255,255,255,.05);border-color:rgba(255,255,255,.1)}
details[open]{border-color:var(--ac)}
summary{cursor:pointer;padding:19px 22px;font-weight:700;list-style:none;display:flex;gap:14px;align-items:flex-start;font-size:16.5px}
summary::-webkit-details-marker{display:none}
summary:after{content:"";margin-left:auto;flex:none;width:12px;height:12px;border-right:2.5px solid var(--ac);border-bottom:2.5px solid var(--ac);transform:rotate(45deg);margin-top:4px;transition:transform .25s var(--sin)}
details[open] summary:after{transform:rotate(-135deg);margin-top:9px}
details .od{padding:0 22px 20px;color:var(--ink2)}
section.tma details .od{color:#9fb6c6}

/* pruh */
.pruh{background:linear-gradient(135deg,#0b2433,#124a56);color:#fff;border-radius:26px;padding:50px;display:flex;gap:30px;align-items:center;flex-wrap:wrap;position:relative;overflow:hidden}
.pruh:before{content:"";position:absolute;width:420px;height:420px;right:-120px;top:-160px;background:radial-gradient(circle,rgba(94,234,212,.3),transparent 62%)}
.pruh>*{position:relative}
.pruh h2{margin:0;color:#fff}
.pruh p{margin:10px 0 0;color:#b4ccd8;max-width:40em}
.pruh .btn{margin-left:auto}
@media(max-width:820px){.pruh{padding:34px}.pruh .btn{margin:6px 0 0}}

/* provozovny */
#mapa{height:480px;border-radius:var(--r);border:1px solid var(--line);overflow:hidden;background:#dfe9ee}
.leaflet-container{font:inherit}
.hled{display:flex;gap:10px;flex-wrap:wrap;margin:26px 0 18px}
.hled input{flex:1 1 280px;max-width:420px;padding:14px 20px;border:1px solid var(--line);border-radius:999px;font:inherit;background:#fff}
.hled input:focus{outline:none;border-color:var(--ac);box-shadow:0 0 0 4px var(--soft)}
.mesta{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:16px}
.mesto h3{margin:0 0 10px;font-size:14px;text-transform:uppercase;letter-spacing:.09em;color:var(--ac2)}
.mesto ul{list-style:none;margin:0;padding:0}
.mesto li{background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin-bottom:9px;transition:border-color .2s,transform .2s var(--sin)}
.mesto li:hover{border-color:var(--ac);transform:translateX(3px)}
.mesto b{display:block;font-size:15.5px}
.mesto span{display:block;font-size:13.5px;color:var(--ink2)}

.naj{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 12px}
.naj input{flex:1 1 260px;padding:15px 20px;border:1px solid var(--line);border-radius:999px;font:inherit;font-size:16px;background:#fff;min-width:0}
.naj input:focus{outline:none;border-color:var(--ac);box-shadow:0 0 0 4px var(--soft)}
.naj-in{flex:1 1 260px;position:relative;min-width:0;display:flex}
.naj-in input{flex:1}
.nasep{position:absolute;left:0;right:0;top:calc(100% + 6px);background:#fff;border:1px solid var(--line);border-radius:16px;box-shadow:0 18px 40px -18px rgba(7,20,31,.35);z-index:80;overflow:hidden}
.nasep div{padding:11px 18px;cursor:pointer;font-size:15px}
.nasep div small{display:block;color:var(--ink2);font-size:12.5px}
.nasep div:hover,.nasep div.on{background:var(--soft)}
.naj-st{color:var(--ink2);font-weight:700;margin:6px 0 12px;min-height:1.2em}
.naj-v{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:18px}
.naj-k{background:#fff;border:1px solid var(--line);border-radius:16px;padding:16px;display:grid;grid-template-columns:auto 1fr;gap:6px 12px;align-items:start}
.naj-k .btn{grid-column:1/-1;justify-content:center;padding:10px 14px;font-size:14.5px}
.naj-c{width:30px;height:30px;border-radius:50%;background:var(--ac);color:#fff;display:grid;place-items:center;font-weight:800;font-size:14px}
.naj-k b{display:block;font-size:15.5px}.naj-k span{display:block;font-size:13.5px;color:var(--ink2)}
.naj-k .naj-c{display:grid;color:#fff;font-size:14px}
.naj-k .naj-u{display:inline-block;width:auto;margin:3px 0 2px;padding:2px 9px;border-radius:999px;background:var(--soft);color:var(--ac2);font-size:12.5px;font-weight:700}
.naj-k .naj-d{color:var(--ac2);font-weight:700;margin-top:4px}
@media(max-width:860px){.naj-v{grid-template-columns:1fr}}
@media(max-width:680px){.naj .btn{flex:1 1 40%;justify-content:center}}

/* lišta na mobilu */
.lista{position:fixed;left:0;right:0;bottom:0;z-index:70;display:none;gap:10px;padding:10px 14px calc(10px + env(safe-area-inset-bottom));background:rgba(255,255,255,.95);backdrop-filter:blur(12px);border-top:1px solid var(--line)}
.lista .btn{flex:1;justify-content:center;padding:13px 10px;font-size:15px}
@media(max-width:700px){.lista{display:flex}body{padding-bottom:78px}}

/* ── telefon: kompaktnější, palcem ovladatelné ── */
@media(max-width:680px){
 .hd{height:62px}
 nav{inset:62px 0 auto;max-height:calc(100vh - 62px);overflow:auto}
 .logo{font-size:18px}.logo .b{width:34px;height:34px;border-radius:10px}
 section{padding:52px 0}
 h1{font-size:clamp(34px,10vw,44px)}
 h2{font-size:clamp(25px,7.4vw,32px)}
 .hero{padding:30px 0 40px}
 .hero .wrap{gap:22px}
 .kicker{font-size:12.5px;padding:6px 13px;margin-bottom:16px}
 .hero .lead{font-size:16.5px}
 .cta{margin-top:22px;gap:10px}
 .cta .btn{flex:1 1 100%;justify-content:center}
 .duv{margin-top:24px;padding-top:18px;gap:8px 18px}
 .duv div{font-size:13.5px}
 .prod{max-width:300px}
 .prod img{animation:none}
 .ka{padding:22px}
 .ikr .ka{display:grid;grid-template-columns:auto 1fr;column-gap:16px;align-items:start}
 .ikr .ka .ik{grid-row:span 2;margin:0}
 .ikr .ka h3{margin-top:2px}
 .ikr .ka p{grid-column:2}
 .vej{gap:10px}.vej div{padding:16px 10px}
 .srv>div{padding:22px}
 .osa{gap:18px}
 .osa .kr{display:grid;grid-template-columns:44px 1fr;column-gap:14px}
 .osa .c{width:44px;height:44px;font-size:16px;margin:0;grid-row:span 3;box-shadow:none}
 .cis .ka{flex-direction:column;gap:8px}
 .cis .n{font-size:50px}
 .cn .cena{font-size:42px}
 .cn ul{display:grid;grid-template-columns:1fr 1fr;column-gap:10px}
 .cn .dod{margin-bottom:12px}
 .recs{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:12px;margin:0 -20px;padding:0 20px 6px;scrollbar-width:none}
 .recs::-webkit-scrollbar{display:none}
 .recs .rec{flex:0 0 84%;scroll-snap-align:start}
 summary{padding:16px 18px;font-size:15.5px}
 details .od{padding:0 18px 16px}
 .pruh{padding:26px 22px;border-radius:20px}
 .pruh .btn{width:100%;justify-content:center}
 #mapa{height:340px}
 .hled input{font-size:16px;max-width:none}
 .mesta{grid-template-columns:1fr}
 footer{padding:44px 0 26px}
}

/* patička */
footer{background:#07141f;color:#92aabb;padding:64px 0 32px;font-size:14.5px}
footer a{color:#dbe8ef;text-decoration:none}
footer a:hover{color:#fff;text-decoration:underline}
.fg{display:grid;grid-template-columns:1.7fr 1fr 1fr;gap:38px;margin-bottom:40px}
@media(max-width:780px){.fg{grid-template-columns:1fr;gap:26px}}
.fg b{color:#fff;display:block;margin-bottom:12px;font-size:14.5px}
.fg ul{list-style:none;margin:0;padding:0}
.fg li{margin-bottom:8px}
.soc{display:flex;gap:10px;margin-top:18px}
.soc a{width:40px;height:40px;border-radius:12px;background:rgba(255,255,255,.07);display:grid;place-items:center;font-size:14px;font-weight:700;transition:background .2s}
.soc a:hover{background:var(--ac);color:#fff;text-decoration:none}
.copy{border-top:1px solid rgba(255,255,255,.1);padding-top:22px;font-size:13px;display:flex;gap:18px;flex-wrap:wrap}
`;

// ── Pračka v hero ────────────────────────────────────────────────────────
function stroj() {
  // Vystřižený prádlomat na průhledném pozadí má přednost — na tmavém hero
  // vypadá líp než cokoli kresleného a je to skutečný stroj, ne ilustrace.
  const pr = prvniFoto('flex.webp', 'flex.png', 'produkt.webp', 'produkt.png');
  if (pr) return `<div class="prod"><img src="/foto/${pr}" alt="Prádlomat FLEX — dvě pračky a sušička" width="1100" height="896" fetchpriority="high"><span class="stin"></span></div>`;
  const f = prvniFoto('hero.jpg', 'hero.jpeg', 'hero.png', 'hero.webp');
  if (f) return `<div class="stroj"><img class="foto" src="/foto/${f}" alt="Prádlomat zevnitř" fetchpriority="high"></div>`;
  const bubliny = [[30, 62, 9, 0], [48, 70, 6, 1.4], [62, 58, 11, 2.8], [40, 52, 5, 4.1]]
    .map(([l, t, d, z]) => `<i class="bub" style="left:${l}%;top:${t}%;width:${d}px;height:${d}px;animation-delay:${z}s"></i>`).join('');
  return `<div class="stroj">
    <div class="panel"><span class="led"></span><span class="cary"><span></span><span></span></span></div>
    <div class="dv"><div class="vod"></div>${bubliny}</div>
  </div>`;
}

function hlavicka(o, cesta, tmava) {
  const k = o.kontakt || {};
  const polozky = [['/', 'Úvod'], ['/provozovny', 'Kde nás najdete'], ['/cenik', 'Ceník'], ['/faq', 'Časté dotazy'], ['/kontakt', 'Kontakt']];
  const logo = prvniFoto('logo.png', 'logo.svg', 'logo.jpg');
  return `<header${tmava ? '' : ' class="svetla"'}><div class="wrap hd">
    <a class="logo" href="/">${logo ? `<img src="/foto/${logo}" alt="" style="height:38px;width:auto">` : `<span class="b">${ic('kapka', 21)}</span>`}Kde pereme</a>
    <button class="burger" type="button" aria-label="Menu" aria-expanded="false" onclick="var n=document.querySelector('nav');n.classList.toggle('open');this.setAttribute('aria-expanded',n.classList.contains('open'))">☰</button>
    <nav>${polozky.map(([h, n]) => `<a href="${h}"${h === cesta ? ' class="on"' : ''}>${esc(n)}</a>`).join('')}
    ${k.linka ? `<a class="btn navtel" href="tel:${esc(tel(k.linka))}">${ic('sluchatko', 17)} ${esc(k.linka)}</a>` : ''}</nav>
  </div></header>`;
}

function lista(o) {
  const k = o.kontakt || {};
  return `<div class="lista"><a class="btn" href="/provozovny">${ic('pin', 18)} Najít prádelnu</a>${k.linka ? `<a class="btn o" href="tel:${esc(tel(k.linka))}">${ic('sluchatko', 18)} Zavolat</a>` : ''}</div>`;
}

function paticka(o) {
  const k = o.kontakt || {};
  const soc = [[k.facebook, 'f', 'Facebook'], [k.linkedin, 'in', 'LinkedIn'], [k.youtube, '▶', 'YouTube']].filter(([u]) => u);
  return `<footer><div class="wrap">
    <div class="fg">
      <div>
        <b>Kde pereme</b>
        <p style="margin:0;max-width:400px">Samoobslužné prádelny. Vyperete a usušíte i to, co se doma do pračky nevejde — každý den, kdykoli.</p>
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
        ${k.linka ? `<li><a href="tel:${esc(tel(k.linka))}">${esc(k.linka)}</a><br><span style="font-size:12.5px">zákaznická linka 24/7</span></li>` : ''}
        ${k.email ? `<li><a href="mailto:${esc(k.email)}">${esc(k.email)}</a></li>` : ''}
      </ul></div>
    </div>
    <div class="copy"><span>© ${new Date().getFullYear()} Kde pereme</span><span><a href="/zasady">Ochrana osobních údajů a cookies</a> · Všechna práva vyhrazena.</span></div>
  </div></footer>`;
}

const SKRIPT = `<script>
document.documentElement.className+=' rv';
addEventListener('DOMContentLoaded',function(){
 var h=document.querySelector('header'),tm=h&&!h.classList.contains('svetla');
 if(tm){addEventListener('scroll',function(){h.classList.toggle('svetla',scrollY>window.innerHeight*.72)},{passive:true});}
 var el=[].slice.call(document.querySelectorAll('[data-rv]'));
 if(!('IntersectionObserver' in window)){el.forEach(function(e){e.classList.add('on')});return;}
 var io=new IntersectionObserver(function(z){z.forEach(function(x,i){if(x.isIntersecting){setTimeout(function(){x.target.classList.add('on')},(x.target.dataset.rv|0)*70);io.unobserve(x.target);}})},{rootMargin:'0px 0px -8%'});
 el.forEach(function(e){io.observe(e)});
 setTimeout(function(){el.forEach(function(e){e.classList.add('on')})},2000);
});
</script>`;

function layout({ o, cesta, titulek, popis, telo, hlava = '', jsonld = [], url, tmava = false }) {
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
<meta name="theme-color" content="#07141f">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/fonty/fonty.css">
<style>${STYL}</style>${hlava}
${jsonld.map((j) => `<script type="application/ld+json">${JSON.stringify(j).replace(/</g, '\\u003c')}</script>`).join('')}
</head><body>
${hlavicka(o, cesta, tmava)}
<main>${telo}</main>
${paticka(o)}
${lista(o)}
${SKRIPT}
</body></html>`;
}

function organizace(o, url) {
  const k = o.kontakt || {};
  const j = { '@context': 'https://schema.org', '@type': 'Organization',
    name: k.provozovatel || 'Best Series s.r.o.', alternateName: 'Kde pereme', url: url.zaklad + '/' };
  if (k.linka) j.telephone = k.linka;
  if (k.email) j.email = k.email;
  if (k.ico) j.identifier = k.ico;
  if (k.adresa) j.address = { '@type': 'PostalAddress', streetAddress: k.adresa, addressCountry: 'CZ' };
  const soc = [k.facebook, k.linkedin, k.youtube].filter(Boolean);
  if (soc.length) j.sameAs = soc;
  return j;
}

// ── Stránky ───────────────────────────────────────────────────────────────
const VEJDE = [
  ['perina', 'Peřiny', 'i dvojité'],
  ['deka', 'Deky a přehozy', 'včetně zimních'],
  ['spacak', 'Spacáky', 'po víkendu v lese'],
  ['koberec', 'Koberečky', 'co ucpou domácí pračku'],
];

const KROKY_JAK = [
  ['Přijdete', 'kdykoli', 'Otevřeno nonstop, bez objednání. Prádlo nasypete do pračky, která se na to hodí.'],
  ['Vyberete program', '1 minuta', 'Jedno ťuknutí na displej. Prací prostředek dávkuje stroj sám, v ceně.'],
  ['Zaplatíte kartou', 'hned', 'Žádné mince, žádné hledání drobných. V některých kioscích jde i hotovost.'],
  ['Přijde SMS', 'za 30–40 min', 'Mezitím si dojdete nakoupit. Prádlo je zamčené v pračce, dokud se nevrátíte.'],
];

function domu(o, url) {
  const t = o.texty || {}, k = o.kontakt || {};
  const pocet = (o.provozovny || []).length;
  const galerie = ['misto-1.jpg', 'misto-2.jpg', 'misto-3.jpg'].map((f) => prvniFoto(f, f.replace('.jpg', '.png'), f.replace('.jpg', '.webp'))).filter(Boolean);
  const telo = `
<div class="hero"><div class="wrap">
  <div>
    <span class="kicker">${ic('jiskra', 15)} Samoobslužné prádelny · nonstop</span>
    <h1>${esc(t.hero_nadpis || 'Čistota na dosah')}</h1>
    <p class="lead">${esc(t.hero_podnadpis || '')}</p>
    <div class="cta"><a class="btn" href="/provozovny">${ic('pin', 19)} Najít nejbližší prádelnu</a><a class="btn pr" href="/cenik">Kolik to stojí</a></div>
    <div class="duv">
      <div>${ic('pin', 18)}<span><b>${pocet || '110+'}</b> míst v Česku</span></div>
      <div>${ic('hodiny', 18)}<span><b>24/7</b> otevřeno i podpora</span></div>
      <div>${ic('karta', 18)}<span>Platba <b>kartou</b></span></div>
    </div>
  </div>
  <div>${stroj()}</div>
</div></div>

<section class="bila"><div class="wrap">
  <div class="sh" data-rv><span class="nad">${ic('perina', 14)} Co doma nevyperete</span>
    <h2>Deka na balkoně schne tři dny. Tady půl hodiny.</h2>
    <p class="lead">Běžná domácí pračka na 5–7 kg si s peřinou neporadí — a i kdyby, nemáte ji kam usušit. Naše stroje berou až 18 kg a sušička jede hned vedle.</p></div>
  <div class="vej" data-rv>${VEJDE.map(([i, n, p]) => `<div>${ic(i, 30)}<b>${esc(n)}</b><span>${esc(p)}</span></div>`).join('')}</div>
  <div class="vej-plus" data-rv>${ic('buben', 26)}<div><b>A samozřejmě i běžné prádlo</b><span>Trička, povlečení, ručníky, pracovní oblečení — klidně celý týden najednou. Vyperete a usušíte všechno na jedno zastavení.</span></div></div>
</div></section>

<section class="tma"><div class="wrap">
  <div class="sh" data-rv><span class="nad">Proč k nám</span><h2>Jedno odpoledne, nebo 40 minut?</h2></div>
  <div class="srv" data-rv>
    <div class="doma"><h3>Doma</h3><ul>
      <li>Pračka na 5–7 kg, peřina se nevejde</li>
      <li>Tři cykly a celá sobota pryč</li>
      <li>Sušák přes půl obýváku, vlhko</li>
      <li>Velké kusy do čistírny a čekat</li>
    </ul></div>
    <div class="my"><h3>V prádlomatu</h3><ul>
      <li>Pračka na 18 kg, peřina i deka naráz</li>
      <li>Vyprané za 30–40 minut, usušené za dalších 15</li>
      <li>Odnesete si suché a složitelné prádlo</li>
      <li>Hotovo na počkání, bez objednání</li>
    </ul></div>
  </div>
</div></section>

<section><div class="wrap">
  <div class="sh" data-rv><span class="nad">Jak to funguje</span><h2>Čtyři kroky a jdete nakoupit</h2>
    <p class="lead">Poprvé to zvládne každý. Stroj mluví, displej vede za ruku a na lince je vždycky někdo, kdo poradí.</p></div>
  <div class="osa">${KROKY_JAK.map(([n, c, p], i) => `<div class="kr" data-rv="${i}"><div class="c">${i + 1}</div><div class="cas">${esc(c)}</div><h3>${esc(n)}</h3><p>${esc(p)}</p></div>`).join('')}</div>
</div></section>

${(o.cisla || []).length ? `<section class="bila"><div class="wrap">
  <div class="cis">${(o.cisla || []).map((c, i) => `<div class="ka" data-rv="${i}"><div class="n">${esc(c.hodnota)}<small>${esc(c.jednotka)}</small></div><p>${esc(c.popis)}</p></div>`).join('')}</div>
</div></section>` : ''}

${(o.prednosti || []).length ? `<section><div class="wrap">
  <div class="sh" data-rv><span class="nad">Čím se lišíme</span><h2>Prádelna, do které se chcete vracet</h2></div>
  <div class="mr m3 ikr">${(o.prednosti || []).map((p, i) => `<div class="ka" data-rv="${i}"><div class="ik">${ic(['hodiny', 'kapka', 'pin'][i % 3], 24)}</div><h3>${esc(p.nadpis)}</h3><p>${esc(p.text)}</p></div>`).join('')}</div>
</div></section>` : ''}

${galerie.length ? `<section class="bila"><div class="wrap">
  <div class="sh" data-rv><span class="nad">Jak to u nás vypadá</span><h2>Světlo, sucho a čisto</h2></div>
  <div class="gal" data-rv>${galerie.map((f) => `<figure><img src="/foto/${f}" alt="Prádlomat Kde pereme" loading="lazy"></figure>`).join('')}</div>
</div></section>` : ''}

${(o.cenik || []).length ? `<section><div class="wrap">
  <div class="sh" data-rv><span class="nad">Ceník</span><h2>Jasné ceny za každé praní</h2>
    <p class="lead">Prací prostředky jsou v ceně. Platíte jen za to, co opravdu vyperete.</p></div>
  ${cenikKarty(o)}
  <p style="margin-top:26px"><a class="btn o" href="/cenik">Podrobný ceník ${ic('sipka', 17)}</a></p>
</div></section>` : ''}

<section class="bila"><div class="wrap">
  <div class="pruh" data-rv>
    <div><h2>Kde je to nejblíž k vám?</h2><p>Najdete nás u obchodních domů a retail parků${pocet ? ` — zatím na ${pocet} místech` : ''}. Dojedete, vyperete, odvezete suché.</p></div>
    <a class="btn sv" href="/provozovny">Otevřít mapu ${ic('sipka', 17)}</a>
  </div>
</div></section>

${(o.recenze || []).length ? `<section><div class="wrap">
  <div class="sh" data-rv><span class="nad">Recenze</span><h2>Co říkají ti, co už to zkusili</h2></div>
  <div class="mr m3 recs">${(o.recenze || []).map((r, i) => `<div class="rec" data-rv="${i}"><div class="hv">★★★★★</div><p>„${esc(r.text)}"</p><div class="a">${esc(r.autor)}${r.zdroj ? ' · ' + esc(r.zdroj) : ''}</div></div>`).join('')}</div>
</div></section>` : ''}

${(o.kroky || []).length ? `<section class="bila"><div class="wrap">
  <div class="sh" data-rv><span class="nad">Co musíte vědět</span><h2>Nic, co byste nezvládli</h2></div>
  <div class="mr m3 ikr">${(o.kroky || []).map((s2, i) => `<div class="ka" data-rv="${i}"><div class="ik">${ic(['zamek', 'karta', 'sluchatko'][i % 3], 24)}</div><h3>${esc(s2.nadpis)}</h3><p>${esc(s2.text)}</p></div>`).join('')}</div>
</div></section>` : ''}

${(o.faq || []).length ? `<section><div class="wrap">
  <div class="sh" data-rv><span class="nad">Časté dotazy</span><h2>Na co se ptáte nejčastěji</h2></div>
  <div data-rv>${(o.faq || []).slice(0, 4).map(detail).join('')}</div>
  <p style="margin-top:20px"><a class="btn o" href="/faq">Všechny dotazy ${ic('sipka', 17)}</a></p>
</div></section>` : ''}

<section class="tma"><div class="wrap" style="text-align:center">
  <div data-rv>
    <h2 style="max-width:16em;margin:0 auto .4em">Nevíte si rady? Je nás tu někdo pořád.</h2>
    <p class="lead" style="max-width:34em;margin:0 auto 30px">Linka běží ve dne v noci. Když se zrovna nedovoláte, pošlete SMS — zavoláme zpátky.</p>
    ${k.linka ? `<a class="btn sv" href="tel:${esc(tel(k.linka))}">${ic('sluchatko', 19)} ${esc(k.linka)}</a>` : ''}
  </div>
</div></section>`;

  return layout({ o, cesta: '/', url, telo, tmava: true,
    titulek: 'Prádlomaty Kde pereme — samoobslužná prádelna otevřená nonstop',
    popis: 'Vyperete peřinu, deku i spacák, co se doma do pračky nevejdou. Pračka na 18 kg, vyprané za 30–40 minut, sušička hned vedle. Otevřeno nonstop, platba kartou.',
    jsonld: [organizace(o, url)] });
}

const detail = (f) => `<details><summary>${esc(f.otazka)}</summary><div class="od">${esc(f.odpoved)}</div></details>`;

function cenikKarty(o) {
  const n = (o.cenik || []).length;
  return `<div class="cn">${(o.cenik || []).map((c, i) => `<div class="ka${n === 3 && i === 1 ? ' hit' : ''}" data-rv="${i}">
    ${n === 3 && i === 1 ? '<span class="stit">Nejžádanější</span>' : ''}
    <div class="cena">${esc(c.cena)}<small>${esc(c.mena || 'Kč')}</small></div>
    <h3>${esc(c.nazev)}</h3>
    <div class="dod">${c.dodatek ? esc(c.dodatek) : ''}</div>
    ${/^\s*pračka/i.test(c.nazev || '') ? `<div class="cas">${ic('hodiny', 15)} praní trvá cca 30–40 minut</div>` : ''}
    ${(c.polozky || []).length ? `<ul>${(c.polozky || []).map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
  </div>`).join('')}</div>`;
}

function hlava1(nadpis, lead, nad) {
  return `<div class="sh" style="margin-bottom:40px">${nad ? `<span class="nad">${esc(nad)}</span>` : ''}
    <h1 style="font-size:clamp(32px,4.8vw,54px)">${esc(nadpis)}</h1>
    ${lead ? `<p class="lead">${esc(lead)}</p>` : ''}</div>`;
}

function cenik(o, url) {
  const telo = `<section><div class="wrap">
    ${hlava1('Ceník praní a sušení', 'Ceny platí ve všech prádlomatech. Prací prostředky jsou vždy v ceně — vlastní si nosit nemusíte.', 'Ceník')}
    ${cenikKarty(o)}
    <div class="mr m2" style="margin-top:22px">
      <div class="ka" data-rv><div class="ik">${ic('kapka', 24)}</div><h3>Co se do ceny počítá</h3>
        <p>Prací prostředek je v ceně každého praní, aviváž si můžete přikoupit. Pračka a sušička jsou samostatné průmyslové stroje: praní trvá zhruba 30–40 minut, sušení podle druhu prádla obvykle 15–25 minut.</p></div>
      <div class="ka" data-rv="1"><div class="ik">${ic('karta', 24)}</div><h3>Jak se platí</h3>
        <p>Nejčastěji kartou — stačí ji přiložit. Stejně snadno zaplatíte telefonem nebo chytrými hodinkami přes Apple Pay či Google Pay.</p></div>
    </div>
    <p style="margin-top:30px"><a class="btn" href="/provozovny">${ic('pin', 19)} Najít nejbližší prádelnu</a></p>
  </div></section>`;
  return layout({ o, cesta: '/cenik', url, telo,
    titulek: 'Ceník praní a sušení — Kde pereme',
    popis: 'Kolik stojí praní v prádlomatu: pračka 8 kg, pračka 18 kg a sušička. Prací prostředky jsou v ceně, platba kartou i hotově.',
    jsonld: [organizace(o, url)] });
}

function faq(o, url) {
  const telo = `<section><div class="wrap">
    ${hlava1('Časté dotazy', 'Nenašli jste, co hledáte? Zavolejte na zákaznickou linku — poradíme i po telefonu, ve dne v noci.', 'Poradíme')}
    <div data-rv>${(o.faq || []).map(detail).join('')}</div>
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
  const sS = p.filter((x) => x.lat != null && x.lng != null);
  const telo = `<section><div class="wrap">
    ${hlava1('Kde nás najdete', 'Zadejte město nebo adresu, případně použijte svou polohu — ukážeme vám tři nejbližší prádelny.', 'Najít prádelnu')}
    ${p.length ? `<form class="naj" id="naj" autocomplete="off">
      <div class="naj-in"><input type="search" id="kde" placeholder="Město nebo adresa, např. Tábor" aria-label="Město nebo adresa" enterkeyhint="search" autocomplete="off" role="combobox" aria-autocomplete="list" aria-controls="nasep"><div class="nasep" id="nasep" role="listbox" hidden></div></div>
      <button class="btn" type="submit">${ic('pin', 18)} Hledat</button>
      <button class="btn o" type="button" id="poloha">${ic('pin', 18)} Moje poloha</button>
    </form>
    <p class="naj-st" id="stav"></p>
    <div class="naj-v" id="vysl"></div>
    ${sS.length ? '<div id="mapa"></div>' : ''}` : '<p class="lead">Seznam provozoven právě doplňujeme. Zavolejte nám a rádi vám nejbližší prádelnu poradíme.</p>'}
  </div></section>
  <script>
  (function(){
    var vse=${JSON.stringify(p.map((x) => ({ n: x.nazev, a: x.adresa || '', m: x.mesto || '', u: x.u || '', lat: x.lat == null ? null : x.lat, lng: x.lng == null ? null : x.lng })))};
    var body=vse.filter(function(b){return b.lat!=null&&b.lng!=null});
    if(!vse.length)return;
    var el=document.getElementById('mapa'),stav=document.getElementById('stav'),vysl=document.getElementById('vysl');
    function h(t){return String(t||'').replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
    function norm(t){return String(t||'').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').trim()}
    function km(a,b,c,d){var R=6371,x=(c-a)*Math.PI/180,y=(d-b)*Math.PI/180,s=Math.sin(x/2)*Math.sin(x/2)+Math.cos(a*Math.PI/180)*Math.cos(c*Math.PI/180)*Math.sin(y/2)*Math.sin(y/2);return 2*R*Math.asin(Math.sqrt(s))}
    var mapa=null,vrstva=null,ikona=null,ikona2=null;
    function pripravMapu(){
      if(mapa||!el||!body.length)return;
      if(!window.L){el.style.display='none';return;}
      mapa=L.map('mapa',{scrollWheelZoom:false}).setView([49.8,15.5],7);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'&copy; přispěvatelé OpenStreetMap'}).addTo(mapa);
      ikona=L.divIcon({className:'',html:'<div style="width:14px;height:14px;border-radius:50%;background:#0ea5a4;border:2px solid #fff;box-shadow:0 2px 6px rgba(7,20,31,.35)"></div>',iconSize:[14,14],iconAnchor:[7,7]});
      // před hledáním žádné body — na mapě se ukážou jen tři nejbližší k hledanému místu
      vrstva=L.layerGroup().addTo(mapa);
    }
    function cil(i){return L.divIcon({className:'',html:'<div style="width:34px;height:34px;border-radius:50% 50% 50% 4px;transform:rotate(-45deg);background:#0ea5a4;border:3px solid #fff;box-shadow:0 6px 14px rgba(7,20,31,.45);display:grid;place-items:center"><b style="transform:rotate(45deg);color:#fff;font-size:14px">'+i+'</b></div>',iconSize:[34,34],iconAnchor:[17,34],popupAnchor:[0,-30]})}
    function kmTxt(d){return d<1?Math.round(d*1000)+' m':(d<10?d.toFixed(1).replace('.',','):Math.round(d))+' km'}
    function minTxt(m){m=Math.max(1,Math.round(m));return m<60?m+' min':Math.floor(m/60)+' h '+(m%60)+' min'}
    function ukaz(lat,lng,popis){
      pripravMapu();
      stav.textContent='Počítám trasy…';
      var kand=body.map(function(b){return{b:b,d:km(lat,lng,b.lat,b.lng)}}).sort(function(x,y){return x.d-y.d}).slice(0,8);
      var url='/api/trasy?z='+lat+','+lng+'&do='+kand.map(function(t){return t.b.lat+','+t.b.lng}).join(';');
      fetch(url).then(function(r){return r.ok?r.json():null}).catch(function(){return null}).then(function(tr){
        if(tr&&tr.km){kand.forEach(function(t,i){if(tr.km[i]!=null){t.silnice=tr.km[i];t.min=tr.min[i];}});
          kand.sort(function(x,y){return (x.silnice!=null?x.silnice:x.d*1.35)-(y.silnice!=null?y.silnice:y.d*1.35)});}
        vykresli(lat,lng,popis,kand.slice(0,3));
      });
    }
    function vykresli(lat,lng,popis,tri){
      stav.textContent='Nejbližší prádelny '+popis+':';
      vysl.innerHTML=tri.map(function(t,i){var b=t.b;var vz=t.silnice!=null?kmTxt(t.silnice)+' autem · '+minTxt(t.min):kmTxt(t.d)+' vzdušnou čarou';return '<div class="naj-k"><span class="naj-c">'+(i+1)+'</span><div><b>'+h(b.n)+'</b>'+(b.u?'<span class="naj-u">u '+h(b.u)+'</span>':'')+'<span>'+h(b.a)+'</span><span class="naj-d">'+vz+'</span></div><a class="btn o" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination='+b.lat+','+b.lng+'">Navigovat</a></div>'}).join('');
      if(!mapa)return;
      vrstva.clearLayers();
      var body2=[[lat,lng]];
      L.circleMarker([lat,lng],{radius:8,color:'#fff',weight:3,fillColor:'#2563eb',fillOpacity:1}).addTo(vrstva).bindPopup('Hledané místo');
      tri.forEach(function(t,i){L.marker([t.b.lat,t.b.lng],{icon:cil(i+1),zIndexOffset:1000}).addTo(vrstva).bindPopup('<b>'+h(t.b.n)+'</b>'+(t.b.a?'<br>'+h(t.b.a):''));body2.push([t.b.lat,t.b.lng]);});
      mapa.fitBounds(body2,{padding:[40,40],maxZoom:14});
      if(window.innerWidth<700)vysl.scrollIntoView({behavior:'smooth',block:'start'});
    }
    // poslední záchrana při překlepu: nejpodobnější město, kde máme prádelnu (Levenshtein bez diakritiky)
    function lev(a,b){var m=a.length,n=b.length,d=[];for(var i=0;i<=m;i++){d[i]=[i];}for(var j=1;j<=n;j++)d[0][j]=j;for(i=1;i<=m;i++)for(j=1;j<=n;j++)d[i][j]=Math.min(d[i-1][j]+1,d[i][j-1]+1,d[i-1][j-1]+(a[i-1]===b[j-1]?0:1));return d[m][n];}
    function podobne(q){var nq=norm(q),best=null,bd=1e9,mesta={};body.forEach(function(b){if(b.m)(mesta[b.m]=mesta[b.m]||[]).push(b)});
      Object.keys(mesta).forEach(function(m){var d=lev(nq,norm(m));if(d<bd){bd=d;best=m;}});
      return best&&bd<=Math.max(2,Math.round(best.length*0.25))?{m:best,list:mesta[best]}:null;}
    function textem(q){
      var nq=norm(q),sl=nq.split(/[\s,]+/).filter(Boolean);
      var nal=vse.map(function(b){var t=norm(b.n+' '+b.a+' '+b.m),sk=0;if(norm(b.m)===nq)sk+=10;sl.forEach(function(w){if(t.indexOf(w)>=0)sk++});return{b:b,s:sk}}).filter(function(x){return x.s>0}).sort(function(x,y){return y.s-x.s}).slice(0,3);
      if(!nal.length){stav.textContent='Pro „'+q+'" jsme prádelnu nenašli. Zkuste jiné město nebo nám zavolejte.';vysl.innerHTML='';return;}
      stav.textContent='Prádelny pro „'+q+'":';
      vysl.innerHTML=nal.map(function(t,i){var b=t.b,cil=b.lat!=null?b.lat+','+b.lng:encodeURIComponent(b.a+' '+b.m);return '<div class="naj-k"><span class="naj-c">'+(i+1)+'</span><div><b>'+h(b.n)+'</b>'+(b.u?'<span class="naj-u">u '+h(b.u)+'</span>':'')+'<span>'+h(b.a)+'</span></div><a class="btn o" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination='+cil+'">Navigovat</a></div>'}).join('');
    }
    // našeptávač (toleruje překlepy) — výběr rovnou hledá
    var kde=document.getElementById('kde'),nas=document.getElementById('nasep'),nasT=null,nasData=[],nasI=-1,vybrano=null;
    function nasSkryj(){nas.hidden=true;nasI=-1;}
    function nasKresli(){nas.innerHTML=nasData.map(function(x,i){return '<div role="option" data-i="'+i+'"'+(i===nasI?' class="on"':'')+'>'+h(x.nazev)+(x.popis?'<small>'+h(x.popis)+'</small>':'')+'</div>'}).join('');nas.hidden=!nasData.length;}
    kde.addEventListener('input',function(){vybrano=null;clearTimeout(nasT);var q=kde.value.trim();if(q.length<3){nasData=[];nasSkryj();return;}
      nasT=setTimeout(function(){fetch('/api/naseptat?q='+encodeURIComponent(q)).then(function(r){return r.json()}).then(function(a){if(kde.value.trim()!==q)return;nasData=Array.isArray(a)?a:[];nasI=-1;nasKresli();}).catch(function(){});},250);});
    kde.addEventListener('keydown',function(e){if(nas.hidden)return;if(e.key==='ArrowDown'){nasI=Math.min(nasData.length-1,nasI+1);nasKresli();e.preventDefault();}else if(e.key==='ArrowUp'){nasI=Math.max(0,nasI-1);nasKresli();e.preventDefault();}else if(e.key==='Enter'&&nasI>=0){e.preventDefault();vyber(nasI);}else if(e.key==='Escape')nasSkryj();});
    nas.addEventListener('mousedown',function(e){var d=e.target.closest('[data-i]');if(d){e.preventDefault();vyber(+d.dataset.i);}});
    kde.addEventListener('blur',function(){setTimeout(nasSkryj,150)});
    function vyber(i){var x=nasData[i];if(!x)return;vybrano=x;kde.value=x.nazev+(x.popis?', '+x.popis:'');nasSkryj();ukaz(x.lat,x.lng,'u místa „'+x.nazev+'"');}
    pripravMapu();
    document.getElementById('naj').addEventListener('submit',function(e){
      e.preventDefault();
      var q=document.getElementById('kde').value.trim(); if(q.length<2){stav.textContent='Napište město nebo adresu.';return;}
      if(!body.length){textem(q);return;}
      stav.textContent='Hledám…'; vysl.innerHTML='';
      // nejdřív v našich provozovnách (město) — bez dotazu ven
      var nq=norm(q),shoda=body.filter(function(b){return norm(b.m)===nq});
      fetch('/api/geo?q='+encodeURIComponent(q)).then(function(r){return r.json()}).then(function(g){
        if(g&&g.lat!=null)ukaz(g.lat,g.lng,'u místa „'+(g.nazev&&norm(g.nazev).indexOf(norm(q).split(/[ ,]/)[0])<0?g.nazev.split(',')[0]:q)+'"');
        else if(shoda.length){var la=0,ln=0;shoda.forEach(function(b){la+=b.lat;ln+=b.lng});ukaz(la/shoda.length,ln/shoda.length,'ve městě '+q);}
        else { var pod=podobne(q); if(pod){var la=0,ln=0;pod.list.forEach(function(b){la+=b.lat;ln+=b.lng});ukaz(la/pod.list.length,ln/pod.list.length,'ve městě '+pod.m+' (místo „'+q+'")');}
          else stav.textContent=(g&&g.error)||'Místo „'+q+'" jsme nenašli. Zkuste jiný zápis nebo „Moje poloha".'; }
      }).catch(function(){
        if(shoda.length){var la=0,ln=0;shoda.forEach(function(b){la+=b.lat;ln+=b.lng});ukaz(la/shoda.length,ln/shoda.length,'ve městě '+q);}
        else stav.textContent='Hledání teď nefunguje, zkuste „Moje poloha".';
      });
    });
    document.getElementById('poloha').addEventListener('click',function(){
      if(!body.length){stav.textContent='Hledání podle polohy brzy spustíme — zatím prosím napište město.';return;}
      if(!navigator.geolocation){stav.textContent='Váš prohlížeč polohu neumí — napište prosím město.';return;}
      stav.textContent='Zjišťuji vaši polohu…'; vysl.innerHTML='';
      navigator.geolocation.getCurrentPosition(function(p){ukaz(p.coords.latitude,p.coords.longitude,'u vás');},
        function(){stav.textContent='Polohu se nepodařilo zjistit (možná jste ji nepovolili). Napište prosím město.';},{enableHighAccuracy:false,timeout:10000,maximumAge:300000});
    });
  })();
  </script>`;

  const j = sS.length ? [{
    '@context': 'https://schema.org', '@type': 'ItemList',
    itemListElement: sS.slice(0, 200).map((x, i) => ({
      '@type': 'ListItem', position: i + 1,
      item: Object.assign({ '@type': 'LocalBusiness', name: x.nazev, geo: { '@type': 'GeoCoordinates', latitude: x.lat, longitude: x.lng } },
        x.adresa ? { address: { '@type': 'PostalAddress', streetAddress: x.adresa, addressLocality: x.mesto || undefined, addressCountry: 'CZ' } } : {}),
    })),
  }] : [];
  return layout({ o, cesta: '/provozovny', url, telo,
    titulek: 'Najít nejbližší prádelnu — Kde pereme',
    popis: 'Najděte tři nejbližší samoobslužné prádelny Kde pereme podle města, adresy nebo vaší polohy.',
    hlava: sS.length ? '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css"><script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>' : '',
    jsonld: [organizace(o, url)].concat(j) });
}

function kontakt(o, url) {
  const k = o.kontakt || {};
  const telo = `<section><div class="wrap">
    ${hlava1('Kontakt', 'Linka je otevřená nepřetržitě. Když se zrovna nedovoláte, pošlete SMS — zavoláme zpět.', 'Ozvěte se')}
    <div class="mr m2">
      <div class="ka" data-rv><div class="ik">${ic('sluchatko', 24)}</div><h3>Zákaznická linka</h3>
        ${k.linka ? `<p style="font-size:30px;font-weight:800;letter-spacing:-.03em;margin:0 0 10px"><a href="tel:${esc(tel(k.linka))}" style="text-decoration:none;color:var(--ac2)">${esc(k.linka)}</a></p>` : ''}
        <p>Nonstop, sedm dní v týdnu. Poradíme s praním, platbou i s tím, když se něco nepovede.</p>
        ${k.email ? `<p style="margin:0"><a href="mailto:${esc(k.email)}">${esc(k.email)}</a></p>` : ''}</div>
      <div class="ka" data-rv="1"><div class="ik">${ic('zprava', 24)}</div><h3>Provozovatel</h3>
        <p style="margin:0 0 4px"><b>${esc(k.provozovatel || '')}</b></p>
        ${k.adresa ? `<p style="margin:0 0 4px">${esc(k.adresa)}</p>` : ''}
        ${k.ico ? `<p style="margin:0">IČO ${esc(k.ico)}</p>` : ''}
        ${k.spoluprace_url ? `<p style="margin:18px 0 0"><a class="btn o" href="${esc(k.spoluprace_url)}" target="_blank" rel="noopener">Chci prádlomat provozovat ↗</a></p>` : ''}</div>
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
    ${hlava1('Média', 'Sledujte naši cestu na sociálních sítích a připojte se k nám.', 'Kde nás potkáte')}
    <div class="mr m3">
      ${k.youtube ? `<div class="ka" data-rv><div class="ik">${ic('jiskra', 24)}</div><h3>Video</h3><p>Podívejte se, jak praní v prádlomatu vypadá.</p><p style="margin:0"><a class="btn o" href="${esc(k.youtube)}" target="_blank" rel="noopener">Přehrát na YouTube ↗</a></p></div>` : ''}
      ${k.facebook ? `<div class="ka" data-rv="1"><div class="ik">${ic('zprava', 24)}</div><h3>Facebook</h3><p>Novinky, nové provozovny a akce.</p><p style="margin:0"><a class="btn o" href="${esc(k.facebook)}" target="_blank" rel="noopener">Otevřít ↗</a></p></div>` : ''}
      ${k.linkedin ? `<div class="ka" data-rv="2"><div class="ik">${ic('jiskra', 24)}</div><h3>LinkedIn</h3><p>Co se děje ve firmě za prádlomaty.</p><p style="margin:0"><a class="btn o" href="${esc(k.linkedin)}" target="_blank" rel="noopener">Otevřít ↗</a></p></div>` : ''}
    </div>
  </div></section>`;
  return layout({ o, cesta: '/media', url, telo,
    titulek: 'Média — Kde pereme',
    popis: 'Video, Facebook a LinkedIn sítě samoobslužných prádelen Kde pereme.',
    jsonld: [organizace(o, url)] });
}

// Zásady ochrany osobních údajů a cookies (web cookies nepoužívá, proto bez lišty)
function zasady(o, url) {
  const ZS = require('./zasady'), k = o.kontakt || {};
  const spravce = k.provozovatel ? { nazev: k.provozovatel, ico: k.ico || '', adresa: k.adresa || '', email: k.email || ZS.BEST_SERIES.email } : ZS.BEST_SERIES;
  const obsah = ZS.zasadyHtml({ lang: 'cs', web: 'kdepereme.cz', spravce,
    zpracovani: [{ ucel: { cs: 'Vyhledání nejbližší prádelny', en: 'Finding the nearest laundromat' }, udaje: { cs: 'zadané město či adresa, případně vaše poloha (jen když ji v prohlížeči povolíte); slouží jen k výpočtu vzdálenosti, neukládáme je', en: 'city or address entered, or your location if you allow it; used only to compute distance, not stored' }, zaklad: 'zajem', doba: { cs: 'neukládá se', en: 'not stored' } },
      { ucel: { cs: 'Technický provoz a zabezpečení webu', en: 'Operation and security of the website' }, udaje: { cs: 'IP adresa a technické údaje prohlížeče v záznamech serveru', en: 'IP address and browser data in server logs' }, zaklad: 'zajem', doba: { cs: 'nejvýše 30 dní', en: 'up to 30 days' } }],
    cookies: [],
    tretistrany: [{ cs: 'Mapa: mapové podklady a knihovna pro zobrazení mapy se načítají od externích poskytovatelů — při zobrazení mapy se jim předá vaše IP adresa; cookies nenastavují.', en: 'Map: map tiles and the map library are loaded from external providers — your IP address is passed to them when the map loads; they set no cookies.' },
      { cs: 'Vyhledání místa a výpočet trasy zajišťuje náš server prostřednictvím externích mapových služeb — vaše IP adresa se jim nepředává.', en: 'Place search and route calculation are handled by our server via external map services — your IP address is not passed to them.' }],
    prijemci: [ZS.PRIJEMCI.railway] });
  const telo = `<section><div class="wrap"><style>${ZS.ZASADY_CSS}</style>${obsah}</div></section>`;
  return layout({ o, cesta: '/zasady', titulek: 'Ochrana osobních údajů a cookies', popis: 'Jak web Kde pereme zachází s osobními údaji a cookies.', telo, url });
}

function nenalezeno(o, url) {
  const telo = `<section><div class="wrap" style="text-align:center;padding:40px 0">
    <h1>Stránka nenalezena</h1>
    <p class="lead" style="max-width:520px;margin:0 auto 28px">Tahle adresa u nás nic nemá. Zkuste mapu provozoven nebo se vraťte na úvod.</p>
    <p><a class="btn" href="/provozovny">Kde nás najdete</a> <a class="btn o" href="/">Na úvod</a></p>
  </div></section>`;
  return layout({ o, cesta: '/404', url, telo, titulek: 'Stránka nenalezena — Kde pereme', popis: 'Stránka nenalezena.' });
}

module.exports = { domu, provozovny, cenik, faq, kontakt, media, zasady, nenalezeno, esc };
