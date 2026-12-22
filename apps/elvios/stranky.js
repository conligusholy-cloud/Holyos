// Stránky webu elvios-corp.com — serverově vykreslené HTML, bez frameworku (design podle předlohy 12/2026).
// Veřejné stránky firmu jen prezentují: žádné výnosy, marže ani rezervace akcií (kvůli pravidlům
// veřejné nabídky cenných papírů). Investiční čísla a rezervace jsou až v investorské zóně po registraci.
'use strict';
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const odst = (t) => esc(t).split(/\n{2,}/).map((p) => '<p>' + p.replace(/\n/g, '<br>') + '</p>').join('');
const datum = (d) => { if (!d) return ''; const x = new Date(d); return isNaN(x) ? esc(d) : x.toLocaleDateString('cs-CZ', { day: 'numeric', month: 'long', year: 'numeric' }); };

// ── Ikony (tenká linka, barva přes currentColor) ────────────────────────────
const IC = {
  bars: '<path d="M5 20v-6M10 20V10M15 20V6M20 20V3"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  layers: '<path d="M12 3 3 8l9 5 9-5-9-5z"/><path d="m3 13 9 5 9-5"/><path d="m3 17.5 9 5 9-5" opacity=".0"/>',
  shield: '<path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6l-8-3z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  leaf: '<path d="M20 4C10 4 4 9 4 16c0 1.4.3 2.6.8 3.6C6 13 10 9.5 15 8c-4 2.4-7.4 6.4-8.7 11.4.9.4 1.9.6 3 .6C16 20 20 14 20 4z"/>',
  target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".8"/><path d="m15 9 5-5M17 4h3v3"/>',
  hand: '<path d="m2 12 4-4 4 2 3-2 3 1 6 4"/><path d="m6 8 6 7c.8.9 2 .9 2.8.1M10 13l3 3c.8.8 2 .8 2.7 0M13 11l3.3 3.3c.8.8 2 .8 2.7 0L22 12"/>',
  pin: '<path d="M12 21s-7-6.2-7-12a7 7 0 0 1 14 0c0 5.8-7 12-7 12z"/><circle cx="12" cy="9" r="2.6"/>',
  cart: '<path d="M3 4h2l2.4 11h10.8L21 7H6.2"/><circle cx="9.5" cy="19" r="1.4"/><circle cx="17" cy="19" r="1.4"/>',
  fuel: '<path d="M4 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16M3 21h12M6 8h6"/><path d="M14 10h2a2 2 0 0 1 2 2v4a1.5 1.5 0 0 0 3 0V8l-3-3"/>',
  bag: '<path d="M5 8h14l-1 13H6L5 8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
  park: '<circle cx="12" cy="12" r="9"/><path d="M10 17V7h3a3 3 0 0 1 0 6h-3"/>',
  drop: '<path d="M12 3s-6 6.6-6 11a6 6 0 0 0 12 0c0-4.4-6-11-6-11z"/>',
  bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>',
  co2: '<path d="M7 18a4 4 0 0 1-.6-8 5.5 5.5 0 0 1 10.6-1.6A4 4 0 0 1 17 18H7z"/><path d="M12 13v7m-2.5-2.5L12 20l2.5-2.5"/>',
  recycle: '<path d="m7 19-3-5 2-3.5M17 19h-6M13 4l3 5.2L14 13"/><path d="m4.5 9 2-3.5L9 7M14 16l3 3-3 3M19 12l1.5 2.5L18 19"/>',
  cog: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  check: '<path d="m4 12.5 5 5L20 6.5"/>',
  arrow: '<path d="M4 12h15m-5-5 5 5-5 5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.2-4 4.3-6 8-6s6.8 2 8 6"/>',
  userplus: '<circle cx="10" cy="8" r="4"/><path d="M2.5 21c1.2-4 4.1-6 7.5-6 2 0 3.8.6 5.2 1.8M19 14v6m-3-3h6"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.9-3.5 3.4-5.5 6.5-5.5s5.6 2 6.5 5.5"/><circle cx="17" cy="9" r="2.8"/><path d="M16.5 14.6c2.6.2 4.4 2 5 4.9"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 7 8.5-7"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.6 3.8 5.6 3.8 9s-1.2 6.4-3.8 9c-2.6-2.6-3.8-5.6-3.8-9S9.4 5.6 12 3z"/>',
  building: '<path d="M4 21V7l8-4 8 4v14M2 21h20M9 21v-5h6v5M8 10h.01M12 10h.01M16 10h.01M8 13.5h.01M12 13.5h.01M16 13.5h.01"/>',
  coins: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v4c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 10v4c0 1.7 3.1 3 7 3s7-1.3 7-3v-4M5 14v4c0 1.7 3.1 3 7 3s7-1.3 7-3v-4"/>',
  cycle: '<path d="M20 11a8 8 0 0 0-14.6-4.4L3 9M4 13a8 8 0 0 0 14.6 4.4L21 15"/><path d="M3 4v5h5M21 20v-5h-5"/>',
  network: '<circle cx="12" cy="12" r="2.2"/><circle cx="5" cy="5" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="m6.5 6.5 4 4M17.5 6.5l-4 4M6.5 17.5l4-4M17.5 17.5l-4-4"/>',
  flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',
  play: '<circle cx="12" cy="12" r="9"/><path d="m10 8.5 5 3.5-5 3.5z"/>',
  down: '<path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/>',
  lock: '<rect x="4.5" y="10.5" width="15" height="10.5" rx="2"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.8"/><path d="m21 16-5.5-5.5L5 20"/>',
  washer: '<rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="13" r="4.5"/><path d="M7 6.5h.01M10 6.5h4"/>',
  store: '<path d="M3 9.5 4.5 4h15L21 9.5"/><path d="M3 9.5a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0M5 12v9h14v-9M10 21v-5h4v5"/>',
  infinity: '<path d="M7.5 8.5C4.5 8.5 3 10.2 3 12s1.5 3.5 4.5 3.5c3.5 0 5.5-7 9-7 3 0 4.5 1.7 4.5 3.5s-1.5 3.5-4.5 3.5c-3.5 0-5.5-7-9-7z"/>',
  city: '<path d="M3 21h18M5 21V10l5-3v14M10 21V4l6 3v14M16 21V11l3 1.5V21"/>',
  bank: '<path d="m3 9 9-5 9 5H3zM5 9v9M9.5 9v9M14.5 9v9M19 9v9M3 21h18M3 18h18"/>',
  social: '<circle cx="12" cy="7" r="3"/><circle cx="5" cy="10" r="2.3"/><circle cx="19" cy="10" r="2.3"/><path d="M6.5 20c.6-3.6 2.8-6 5.5-6s4.9 2.4 5.5 6M1.5 18c.3-2 1.6-3.4 3.5-3.4M22.5 18c-.3-2-1.6-3.4-3.5-3.4"/>',
  chat: '<path d="M4 5h16v11H9l-5 4V5z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  news: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 8h10M7 12h10M7 16h6"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01"/>',
  home: '<path d="m3 11 9-7 9 7"/><path d="M5 10v10h14V10M10 20v-6h4v6"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4l2-2zM10 21h4"/>',
  rocket: '<path d="M14 4c3.5-1 6-1 6-1s0 2.5-1 6l-6 6-5-5 6-6zM8 10l-4 1 3 3M14 16l-1 4-3-3"/><circle cx="15" cy="9" r="1.5"/>',
  idcard: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="11" r="2.2"/><path d="M5.5 16.5c.5-1.6 1.8-2.6 3.5-2.6s3 1 3.5 2.6M14.5 10h4M14.5 13.5h4"/>',
  sign: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z"/><path d="M14 3v6h6M8 17c1-2 2-2 3 0s2 2 3 0"/>',
  doc: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  pie: '<path d="M12 3v9h9A9 9 0 1 1 12 3z"/><path d="M15 3.5A9 9 0 0 1 20.5 9H15V3.5z"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  phone: '<path d="M5 3h4l2 5-2.5 1.5a11 11 0 0 0 6 6L16 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 5a2 2 0 0 1 2-2z"/>',
  sparkle: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18"/>',
  shirt: '<path d="M8 3 3 6l2 5 3-1v11h8V10l3 1 2-5-5-3c-.5 1.7-2 3-4 3s-3.5-1.3-4-3z"/>',
  mega: '<path d="M3 10v4h3l7 4V6L6 10H3z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11"/>',
  upload: '<path d="M7 18a4 4 0 0 1-.6-8 5.5 5.5 0 0 1 10.6-1.6A4 4 0 0 1 17 18"/><path d="M12 20v-8m-3 3 3-3 3 3"/>',
  cross: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6z"/>',
  house: '<path d="m3 11 9-7 9 7"/><path d="M5 10v10h5v-6h4v6h5V10"/>',
  factory: '<path d="M3 21V10l6 4V10l6 4V5h4l2 16H3z"/><path d="M7 17h2M12 17h2"/>',
  cloche: '<path d="M4 17a8 8 0 0 1 16 0H4zM2 20h20M12 6v3M10 6h4"/>',
  chartup: '<path d="M3 20h18M5 16l5-5 4 3 6-7"/><path d="M15 7h5v5"/>',
};
const ic = (n, cls) => `<svg class="ico${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[n] || ''}</svg>`;
const SOC = {
  facebook: '<path d="M13.5 21v-7.5h2.5l.4-3h-2.9V8.6c0-.9.3-1.5 1.5-1.5h1.5V4.4c-.3 0-1.2-.1-2.2-.1-2.2 0-3.7 1.3-3.7 3.8v2.4H8v3h2.6V21h2.9z"/>',
  instagram: '<path d="M12 7.3A4.7 4.7 0 1 0 12 16.7 4.7 4.7 0 0 0 12 7.3zm0 7.7a3 3 0 1 1 0-6 3 3 0 0 1 0 6zm6-7.9a1.1 1.1 0 1 1-2.2 0 1.1 1.1 0 0 1 2.2 0zM21 8.2c-.1-1.5-.4-2.8-1.5-3.8S17.3 3 15.8 3H8.2C6.7 3.1 5.4 3.4 4.4 4.4S3 6.7 3 8.2v7.6c.1 1.5.4 2.8 1.5 3.8s2.3 1.4 3.8 1.4h7.6c1.5-.1 2.8-.4 3.8-1.5s1.4-2.3 1.4-3.8V8.2z"/>',
  linkedin: '<path d="M6.9 21H3.3V9.3h3.6V21zM5.1 7.7a2.1 2.1 0 1 1 0-4.2 2.1 2.1 0 0 1 0 4.2zM21 21h-3.6v-5.7c0-1.4 0-3.1-1.9-3.1s-2.2 1.5-2.2 3V21H9.7V9.3h3.4v1.6h.1c.5-.9 1.6-1.9 3.4-1.9 3.6 0 4.3 2.4 4.3 5.5V21z"/>',
};
const SOC_N = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn' };
function socialni(sp, svetle) {
  const k = ['facebook', 'instagram', 'linkedin'].filter((x) => sp && /^https:\/\//.test(sp[x] || ''));
  if (!k.length) return '';
  return '<div class="soc' + (svetle ? ' sv' : '') + '">' + k.map((x) => `<a href="${esc(sp[x])}" target="_blank" rel="noopener" aria-label="${SOC_N[x]}" title="${SOC_N[x]}"><svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor" aria-hidden="true">${SOC[x]}</svg></a>`).join('') + '</div>';
}

const CSS = `
:root{--g:#003D29;--g2:#0f5a3f;--g3:#072a1e;--gold:#B49A50;--gold2:#d4b56a;--gold3:#f3e3b5;--iv:#FAF6ED;--iv2:#f4efe3;--ink:#13261e;--ink2:#56645d;--line:#e8e0cd;--r:16px;--sh:0 10px 30px -14px rgba(11,61,44,.25),0 2px 6px -2px rgba(11,61,44,.08)}
*{box-sizing:border-box}html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
html,body{overflow-x:clip}body{margin:0;font-family:Outfit,Lato,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--iv);line-height:1.6;font-size:16px}
img{max-width:100%;display:block}a{color:var(--g)}a:hover{color:var(--gold)}
h1,h2,h3{font-family:Outfit,system-ui,sans-serif;font-weight:700;line-height:1.12;margin:0 0 .45em;color:var(--g);letter-spacing:-.02em}
.serif{font-family:"Playfair Display",Georgia,serif;font-weight:700;line-height:1.12;color:var(--g)}
h1{font-size:clamp(34px,4.6vw,60px)}h2{font-size:clamp(26px,2.8vw,36px)}h3{font-size:20px}
h1 em,h2 em,.zl{font-style:normal;color:var(--gold)}
.wrap{max-width:1280px;margin:0 auto;padding:0 28px}
.ico{width:24px;height:24px;flex:0 0 auto}
/* hlavička */
header{background:rgba(251,248,241,.94);backdrop-filter:saturate(1.4) blur(8px);position:sticky;top:0;z-index:50;border-bottom:1px solid var(--line)}
.hd{display:flex;align-items:center;gap:20px;height:78px}
.logo{display:flex;flex-direction:column;align-items:center;gap:5px;text-decoration:none;flex:0 0 auto}.hd .logo .mk{font-size:35px}.hd .logo .wm{font-size:9.5px}
.mk{display:inline-flex;align-items:center;font-family:Montserrat,sans-serif;font-weight:800;font-size:34px;line-height:1;letter-spacing:0}
.mk i{font-style:normal;color:var(--g)}.mk b{display:inline-block;width:.055em;min-width:2px;height:.78em;background:var(--gold);margin:0 .1em}.mk em{font-style:normal;color:var(--gold);background:linear-gradient(180deg,#D9C07A 15%,#9A7E36 85%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.wm{font-family:Montserrat,sans-serif;font-weight:600;font-size:15px;letter-spacing:.45em;margin-right:-.45em;color:var(--g);white-space:nowrap}
.hd .sep{width:1px;height:34px;background:var(--gold);opacity:.6;margin:0 4px}
nav.men{display:flex;align-items:center;gap:2px;margin-left:auto}
nav.men a{color:var(--ink);text-decoration:none;padding:10px 7px;font-size:13.8px;position:relative;white-space:nowrap}
nav.men a:hover{color:var(--g)}nav.men a.on{font-weight:700;color:var(--g)}
nav.men a.on:after{content:"";position:absolute;left:14%;right:14%;bottom:2px;height:2px;border-radius:2px;background:var(--gold)}
.jaz{display:flex;align-items:center;gap:6px;color:var(--ink);font-size:14.5px;padding:0 8px}.jaz .ico{width:20px;height:20px}.jaz a{color:var(--ink2);text-decoration:none;padding:2px 2px!important;border:0!important;font-size:14.5px!important}.jaz a.on{color:var(--g);font-weight:800}.jaz a:after{display:none!important}.jaz i{font-style:normal;color:var(--line)}
.izona{display:inline-flex;align-items:center;gap:9px;background:var(--g);color:#fff!important;text-decoration:none;padding:11px 18px;border-radius:9px;font-size:14.5px;font-weight:600;white-space:nowrap}
.izona:hover{background:var(--g2)}.izona .ico{width:20px;height:20px;color:var(--gold2)}
.burger{display:none;margin-left:auto;background:none;border:1px solid var(--line);color:var(--g);border-radius:10px;width:44px;height:44px}
/* tlačítka */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:10px;padding:14px 24px;border-radius:9px;font-weight:700;text-decoration:none;border:1.5px solid var(--g);background:var(--g);color:#fff;cursor:pointer;font-size:15.5px;font-family:inherit;line-height:1.2}
.btn:hover{background:var(--g2);border-color:var(--g2);color:#fff}.btn .ico{width:20px;height:20px}
.btn.o{background:#fff;color:var(--g);border-color:var(--gold2)}.btn.o:hover{background:var(--iv2);color:var(--g)}
.btn.zl{background:linear-gradient(180deg,#f3d48a,#d9b25c);border-color:#d6ae55;color:#1a2a20}.btn.zl:hover{filter:brightness(1.04);color:#1a2a20}
.btn.sm{padding:9px 16px;font-size:14px}
/* hero */
.hero{position:relative;overflow:hidden;min-height:440px;display:flex;align-items:center}
.hero .foto{position:absolute;right:0;top:0;bottom:0;width:62%;background:center/cover no-repeat;-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 26%);mask-image:linear-gradient(90deg,transparent 0,#000 26%)}
.hero .wrap{position:relative;width:100%;padding-top:46px;padding-bottom:70px}
.hero .tx{max-width:610px}
.nad{color:var(--ink);letter-spacing:.26em;text-transform:uppercase;font-size:13px;font-weight:600;display:flex;align-items:center;gap:16px;margin-bottom:16px;font-family:Outfit,sans-serif}
.nad:after{content:"";width:70px;height:1.5px;background:var(--gold)}
.nad.zl{color:var(--gold)}
.hero h1{margin-bottom:.2em}.hero .pod{font-family:Outfit,sans-serif;font-weight:500;color:var(--gold);font-size:clamp(21px,2.2vw,30px);line-height:1.2;margin:0 0 18px}
.hero .pod.t{color:var(--g)}
.hero p.lead{font-size:18px;color:var(--ink);max-width:560px;margin:0 0 26px}
.akce{display:flex;gap:14px;flex-wrap:wrap}
/* pás výhod (karta přes spodek hero) */
.pas{background:#fff;border-radius:var(--r);box-shadow:var(--sh);display:flex;align-items:stretch;padding:24px 10px;margin-top:-46px;position:relative;z-index:2}
.pas>div{flex:1;padding:4px 18px;border-left:1px solid var(--line);text-align:center}.pas>div:first-child{border-left:0}
.pas .ico{width:40px;height:40px;color:var(--gold);margin:0 auto 10px;stroke-width:1.4}
.pas b{display:block;font-size:16.5px;color:var(--ink);margin-bottom:4px}.pas span{font-size:14.5px;color:var(--ink2);line-height:1.45;display:block}
.pas.vl>div{display:flex;gap:14px;text-align:left;align-items:center}.pas.vl .ico{margin:0}
.pas .tit{flex:1.25;text-align:left;display:flex;align-items:center}.pas .tit h2{font-size:clamp(22px,2.2vw,30px);margin:0;position:relative;padding-bottom:16px}
.pas .tit h2:after{content:"";position:absolute;left:0;bottom:0;width:56px;height:2.5px;background:var(--gold)}
/* sekce, karty */
section{padding:56px 0}.sek-t{margin-bottom:26px}
.ka{background:#fff;border-radius:var(--r);box-shadow:var(--sh);padding:28px;position:relative;overflow:hidden}
.ka h2{font-size:clamp(23px,2.2vw,30px)}
.g2{display:grid;grid-template-columns:1fr 1fr;gap:24px}.g3{display:grid;grid-template-columns:repeat(3,1fr);gap:24px}.g4{display:grid;grid-template-columns:repeat(4,1fr);gap:20px}
.gx{display:grid;grid-template-columns:var(--c);gap:24px}
.cara{width:56px;height:2.5px;background:var(--gold);margin:6px 0 18px}
/* karty s fotkou (domů) */
.kf{display:grid;grid-template-columns:1fr 1fr;align-items:center;background:#fff;border-radius:var(--r);box-shadow:var(--sh);overflow:hidden;min-height:230px}
.kf .f{height:100%;min-height:230px;background:center/cover no-repeat}
.kf .t{padding:24px 24px 24px 20px}.kf .t .nad{font-size:11.5px;color:var(--gold);margin-bottom:10px}.kf .t .nad:after{display:none}
.kf h3{font-size:24px;line-height:1.15}
/* lokality */
.lok{border-radius:var(--r);overflow:hidden;box-shadow:var(--sh);background:var(--g);color:#fff;display:flex;flex-direction:column}
.lok .f{aspect-ratio:16/9;background:center/cover no-repeat}
.lok .t{display:flex;gap:12px;align-items:flex-start;padding:16px 16px 18px}.lok .t .ico{width:32px;height:32px;color:var(--gold2)}
.lok b{display:block;font-family:"Playfair Display",Georgia,serif;font-size:19px;margin-bottom:3px}.lok span{font-size:13.5px;color:rgba(255,255,255,.8);line-height:1.4;display:block}
.lokm2{grid-template-columns:1fr 1fr!important}.lokm{border-radius:12px;overflow:hidden;background:#fff;box-shadow:var(--sh)}.lokm .f{aspect-ratio:4/3;background:center/cover no-repeat}.lokm .t{display:flex;gap:8px;align-items:center;padding:10px 12px;font-weight:700;font-size:14.5px;line-height:1.2}.lokm .ico{color:var(--gold);width:26px;height:26px}
/* tmavý pruh */
.pruh{background:radial-gradient(120% 140% at 0% 50%,#174f3b 0%,var(--g) 45%,var(--g3) 100%);border-radius:var(--r);color:#fff;display:flex;align-items:center;gap:30px;overflow:hidden;position:relative;min-height:130px}
.pruh .mapa{align-self:stretch;width:340px;flex:0 0 auto;background:center/cover no-repeat;-webkit-mask-image:linear-gradient(90deg,#000 55%,transparent);mask-image:linear-gradient(90deg,#000 55%,transparent)}
.pruh .tx{flex:1;padding:24px 0;border-left:1px solid rgba(212,181,106,.5);padding-left:30px}.pruh h2{color:#fff;margin:0;font-size:clamp(24px,2.6vw,36px)}.pruh h2 em{color:var(--gold2)}
.pruh .nad{color:#fff}.pruh p{margin:6px 0 0;color:rgba(255,255,255,.85)}
.pruh .bo{display:flex;align-items:stretch;padding-right:26px}.pruh .bo>div{text-align:center;padding:6px 22px;border-left:1px solid rgba(212,181,106,.45);display:flex;flex-direction:column;align-items:center;gap:8px;font-size:15px;min-width:120px}
.pruh .bo .ico{width:38px;height:38px;color:var(--gold2);stroke-width:1.4}
.pruh .bo2>div{flex-direction:row;text-align:left;gap:12px}.pruh .bo2 .ico{width:46px;height:46px;border:1.4px solid var(--gold2);border-radius:50%;padding:9px}
.pruh .cta{padding:22px 28px 22px 0;display:flex;align-items:center;gap:24px}.pruh .cta p{max-width:340px;font-size:15px;border-left:1px solid rgba(212,181,106,.5);padding-left:24px}
/* seznam s fajfkami */
.fajf{list-style:none;padding:0;margin:0}.fajf li{display:flex;gap:12px;align-items:flex-start;padding:5px 0;font-size:15.5px}.fajf .ico{color:var(--g);width:20px;height:20px;margin-top:2px;stroke-width:2}
/* graf */
.cis{display:flex;gap:0;margin:8px 0 16px}.cis>div{flex:1;padding:0 16px;border-left:1px solid var(--line)}.cis>div:first-child{border-left:0;padding-left:0}
.cis b{display:block;font-family:Lato,sans-serif;font-weight:700;font-size:clamp(24px,2.3vw,32px);color:var(--g);line-height:1.15}.cis b small{font-size:.62em}.cis span{font-size:14px;color:var(--ink2)}
.cis.c3>div{text-align:center}.cis .ico{width:36px;height:36px;color:var(--gold);margin:0 auto 8px;stroke-width:1.4}
.sloup{display:flex;align-items:flex-end;gap:14px;height:170px;padding-top:30px;border-bottom:1px solid var(--line);position:relative}
.sloup>div{flex:1;background:var(--g);border-radius:3px 3px 0 0;position:relative}.sloup>div i{position:absolute;top:-24px;left:0;right:0;text-align:center;font-style:normal;font-weight:700;font-size:14.5px;color:var(--ink)}
.sloup>div.z{background:var(--gold2)}.sloup>div.s{background:#d6d6d0}
.osa{display:flex;gap:14px;margin-top:6px}.osa>span{flex:1;text-align:center;font-size:13.5px;color:var(--ink2);line-height:1.3}
.pozn{font-size:12.5px;color:var(--ink2);font-style:italic;margin-top:12px}
/* časová osa */
.tl{display:flex;position:relative;margin-top:6px}.tl:before{content:"";position:absolute;left:8%;right:8%;top:62px;height:1.5px;background:var(--gold)}
.tl>div{flex:1;text-align:center;position:relative;padding:0 8px}.tl .ico{width:38px;height:38px;color:var(--gold);stroke-width:1.4;margin:0 auto 6px}
.tl .bod{width:13px;height:13px;border:2px solid var(--gold);background:#fff;border-radius:50%;margin:4px auto 10px}
.tl b{display:block;font-size:24px;font-family:Lato,sans-serif;color:var(--ink)}.tl span{font-size:15px;color:var(--ink)}
/* formuláře */
label.f{display:block;font-weight:700;font-size:14.5px;margin:14px 0 6px}label.f small{font-weight:400;color:var(--ink2)}
.in{width:100%;padding:13px 15px;border:1px solid #d9d2c0;border-radius:9px;font:inherit;font-size:16px;background:#fff;color:var(--ink)}
.in:focus{outline:none;border-color:var(--gold);box-shadow:0 0 0 3px rgba(184,150,62,.18)}
.ini{position:relative}.ini .ico{position:absolute;left:13px;top:50%;transform:translateY(-50%);color:var(--ink2);width:20px;height:20px}.ini .in{padding-left:44px}
.ini .oko{position:absolute;right:8px;top:50%;transform:translateY(-50%);background:none;border:0;color:var(--ink2);cursor:pointer;padding:6px}
.vol{display:flex;gap:10px;flex-wrap:wrap}.vol label{flex:1;min-width:120px;display:flex;align-items:center;gap:10px;border:1px solid #d9d2c0;border-radius:9px;padding:11px 14px;cursor:pointer;font-weight:700;font-size:15px;background:#fff}
.vol input{accent-color:var(--g);width:17px;height:17px;margin:0}.vol label:has(input:checked){background:var(--g);color:#fff;border-color:var(--g)}.vol label:has(input:checked) .ico{color:var(--gold2)}.vol .ico{color:var(--gold);width:22px;height:22px}
.drop{border:1.5px dashed #cfc6af;border-radius:10px;padding:18px;text-align:center;color:var(--ink);cursor:pointer;display:flex;gap:12px;align-items:center;justify-content:center;background:#fff}
.drop.over{border-color:var(--gold);background:var(--iv2)}.drop .ico{color:var(--g)}
.nahl{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.nahl div{width:74px;height:74px;border-radius:8px;background:center/cover;position:relative}.nahl button{position:absolute;top:-6px;right:-6px;width:22px;height:22px;border-radius:50%;border:0;background:var(--g);color:#fff;cursor:pointer;line-height:1}
.chk{display:flex;gap:12px;align-items:flex-start;margin:14px 0;font-size:15.5px}.chk input{width:22px;height:22px;accent-color:var(--g);flex:0 0 auto;margin:1px 0 0}
.msg{padding:14px 18px;border-radius:10px;margin:0 0 18px;font-size:15.5px}.msg.ok{background:#e6f2ec;color:#0d5a3b}.msg.err{background:#fdecec;color:#8a1c1c}
.box2{display:flex;gap:14px;align-items:flex-start;background:#eef6f0;border-radius:12px;padding:16px 18px;color:var(--ink)}.box2 .ico{color:var(--g);width:28px;height:28px}
.ozn{border-left:3px solid var(--gold);padding:4px 0 4px 18px;margin:0 0 24px}.ozn .d{color:var(--ink2);font-size:13.5px}.ozn h3{margin:.2em 0 .3em}
.dok{display:flex;align-items:center;gap:14px;padding:14px 16px;border:1px solid var(--line);border-radius:10px;background:#fff;margin-bottom:10px;text-decoration:none;color:var(--ink)}
.dok:hover{border-color:var(--gold)}.dok .i{width:40px;height:46px;border:1.5px solid var(--g);border-radius:4px;display:grid;place-items:center;font-size:11px;font-weight:800;color:var(--g)}.dok small{display:block;color:var(--ink2)}.dok .p{margin-left:auto;color:var(--gold);font-weight:700;font-size:14px}
.form{max-width:460px}
/* patička */
footer{background:var(--g3);color:rgba(251,248,241,.72);padding:50px 0 28px;font-size:14.5px;margin-top:30px}footer a{color:var(--iv);text-decoration:none}footer a:hover{color:var(--gold2)}footer b{color:#fff}
footer .mk i{color:#fff}.fg{display:grid;grid-template-columns:1.5fr 1fr 1fr 1fr;gap:30px}.fg a,.fg .fr{display:block;padding:3px 0}.fg>div>b{display:block;margin-bottom:8px;font-family:Outfit,sans-serif;font-size:15px;letter-spacing:.02em}
.soc{display:flex;gap:10px;margin-top:16px}.soc a{width:40px;height:40px;border-radius:50%;border:1px solid rgba(212,181,106,.5);display:grid;place-items:center;color:var(--gold2);text-decoration:none;padding:0}.soc a:hover{background:var(--gold);color:var(--g)}
.soc.sv a{border-color:var(--line);color:var(--g);background:#fff}.soc.sv a:hover{background:var(--g);color:var(--gold2)}
.disc{border-top:1px solid rgba(212,181,106,.25);margin-top:30px;padding-top:18px;font-size:12.5px;color:rgba(251,248,241,.55)}.disc a{display:inline}
/* ── v2: vlny, sekční nadpisy, řady ikon, pásy ambic, zlatá karta ── */
.hero h1{font-size:clamp(32px,3.6vw,48px);font-weight:800;line-height:1.1}.hero .tx{max-width:560px}.hero p.lead{font-size:17px}
.sir{margin-left:calc(50% - 50vw);margin-right:calc(50% - 50vw)}
.bleed{display:grid;grid-template-columns:1fr 1fr;align-items:center;gap:0}.bleed .f{min-height:340px;align-self:stretch;background:center/cover no-repeat}
.bleed .t{padding:36px max(28px,calc((100vw - 1280px)/2 + 28px)) 36px 54px}.bleed.r .t{padding:36px 54px 36px max(28px,calc((100vw - 1280px)/2 + 28px));order:-1}
.bleed.r .f{-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 22%);mask-image:linear-gradient(90deg,transparent 0,#000 22%)}
.pas2{position:relative;background:linear-gradient(115deg,#0d4a35 0%,var(--g) 45%,var(--g3) 100%);color:#fff;display:grid;grid-template-columns:1.05fr 1fr;min-height:330px;margin-top:20px}
.pas2:before,.pas2:after{content:"";position:absolute;left:0;right:0;height:40px;background:var(--iv);z-index:2}
.pas2:before{top:-1px;border-radius:0 0 50% 50%/0 0 100% 100%;clip-path:polygon(0 0,100% 0,100% 30%,0 100%)}
.pas2:after{bottom:-1px;clip-path:polygon(0 100%,100% 100%,100% 0,0 60%)}
.pas2 .tx{padding:70px 40px 70px max(28px,calc((100vw - 1280px)/2 + 28px))}.pas2 h2{color:#fff;font-size:clamp(28px,3vw,42px)}.pas2 .nad{color:#fff}.pas2 .nad:after{background:var(--gold2)}.pas2 p{color:rgba(255,255,255,.86);font-size:17px;max-width:540px}
.pas2 .f{background:center/cover no-repeat;-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 28%);mask-image:linear-gradient(90deg,transparent 0,#000 28%)}
.pas2 .btn.bila{background:#fff;color:var(--g);border-color:#fff}
.dno{display:grid;grid-template-columns:1fr 380px;align-items:stretch;gap:0;margin-top:-40px;position:relative;z-index:3}
.dno .ob{padding:56px 30px 40px max(28px,calc((100vw - 1280px)/2 + 28px))}
.dno .pol b{display:block;font-family:Outfit,sans-serif;font-size:18px;color:var(--g);margin-bottom:6px}.dno .pol span{color:var(--ink2);font-size:15px}.dno .pol .ico{width:44px;height:44px;color:var(--gold);stroke-width:1.4;flex:0 0 auto}.dno .ob{align-self:center}
.dno .zk2{border-radius:160px 0 0 0;background:radial-gradient(130% 120% at 100% 100%,#d4a94a 0%,#ecd39a 40%,#f8eccd 75%,#fbf3df 100%);padding:60px 30px 44px;text-align:center;display:flex;flex-direction:column;justify-content:center;align-items:center;min-height:230px}
.dno .zk2 .mk{font-size:52px}.dno .zk2 .wm{margin-top:6px;display:inline}.dno .zk2 i.s{font-family:Merriweather,Georgia,serif;font-style:italic;font-weight:400;color:var(--ink);font-size:18px;margin-top:16px;display:block;line-height:1.4}
.pri6>div.fot{background:#fff center right/auto 100% no-repeat;position:relative;overflow:hidden;min-height:180px}.pri6>div.fot:before{content:"";position:absolute;inset:0;background:linear-gradient(90deg,#fff 48%,rgba(255,255,255,.55) 70%,rgba(255,255,255,0) 100%)}.pri6>div.fot>*{position:relative}.pri6>div.fot>div{max-width:62%}
.hero{padding-bottom:30px}.hero .vlna{position:absolute;left:0;right:0;bottom:-1px;height:70px;pointer-events:none}
.sek-h{display:flex;align-items:center;gap:22px;justify-content:center;margin:6px 0 30px;text-align:center}
.sek-h:before,.sek-h:after{content:"";flex:0 1 120px;height:1.5px;background:var(--gold)}
.sek-h span{font-family:Outfit,sans-serif;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:#7a5418;font-size:clamp(14px,1.4vw,19px)}
.sek-h.velky span{letter-spacing:0;text-transform:uppercase;color:var(--g);font-size:clamp(20px,2.3vw,30px);font-weight:800}
.ik{display:grid;grid-template-columns:repeat(var(--n,4),1fr)}.ik>div{text-align:center;padding:4px 18px;border-left:1px solid var(--line)}.ik>div:first-child{border-left:0}
.ik .ico{width:56px;height:56px;color:#b8862e;stroke-width:1.8;margin:0 auto 12px}.ik b{display:block;font-family:Outfit,sans-serif;font-size:19px;color:var(--g);line-height:1.25;margin-bottom:6px}.ik span{font-size:15.5px;color:var(--ink2);line-height:1.45;display:block}
.split{display:grid;grid-template-columns:1fr 1fr;gap:40px;align-items:center}.split .f{border-radius:var(--r);min-height:300px;background:center/cover no-repeat;box-shadow:var(--sh)}
.split.full .f{border-radius:0 var(--r) var(--r) 0;margin-left:calc(-1 * max(28px,(100vw - 1280px)/2 + 28px))}
.split .lead2{font-weight:700;font-size:18px;color:var(--ink)}
.ambice{position:relative;background:linear-gradient(115deg,#0d4a35 0%,var(--g) 45%,var(--g3) 100%);color:#fff;border-radius:28px 28px 28px 28px;overflow:hidden;display:grid;grid-template-columns:1.05fr 1fr;min-height:300px}
.ambice .tx{padding:44px 44px}.ambice h2{color:#fff;font-size:clamp(26px,3vw,40px)}.ambice .nad{color:#fff}.ambice .nad:after{background:var(--gold2)}.ambice p{color:rgba(255,255,255,.86);font-size:17px;max-width:520px}
.ambice .f{background:center/cover no-repeat;-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 30%);mask-image:linear-gradient(90deg,transparent 0,#000 30%)}
.ambice .btn.bila{background:#fff;color:var(--g);border-color:#fff}.ambice .btn.bila:hover{background:var(--iv)}
.zaver{display:grid;grid-template-columns:1fr 1fr 330px;gap:24px;align-items:stretch;margin-top:28px}
.zaver .pol{display:flex;gap:16px;align-items:flex-start;padding:10px 4px}.zaver .pol .ico{width:44px;height:44px;color:var(--gold);stroke-width:1.4}.zaver .pol b{font-family:Outfit,sans-serif;font-size:18px;color:var(--g);display:block;margin-bottom:6px}.zaver .pol span{color:var(--ink2);font-size:15px}
.zk{border-radius:22px;background:radial-gradient(120% 120% at 100% 100%,#d9b25c 0%,#f1dfae 45%,#fbf3df 80%);padding:28px 26px;text-align:center;display:flex;flex-direction:column;justify-content:center;align-items:center;box-shadow:var(--sh)}
.zk i.s,.dno .zk2 i.s{border-top:1.5px solid var(--gold);padding-top:12px;max-width:340px;margin-left:auto;margin-right:auto}.zk .mk{font-size:46px}.zk .wm{margin-top:6px}.zk i.s{font-family:Merriweather,Georgia,serif;font-style:italic;font-weight:400;color:var(--ink);font-size:17px;margin-top:14px;display:block;line-height:1.4}
.zaver.ikony{grid-template-columns:1fr 330px}
.karta-ob{background:#fff;border-radius:var(--r);box-shadow:var(--sh);overflow:hidden;display:flex;flex-direction:column;text-decoration:none;color:var(--ink)}
.karta-ob .f{aspect-ratio:2.6/1;background:center/cover no-repeat}.karta-ob .t{display:flex;gap:16px;align-items:flex-start;padding:18px 20px}.karta-ob .t .ico{width:50px;height:50px;color:var(--gold);stroke-width:1.3}
.karta-ob h3{font-size:21px;margin:0 0 6px}.karta-ob p{margin:0;font-size:15px;color:var(--ink2)}.karta-ob .sip{margin-left:auto;flex:0 0 auto;width:34px;height:34px;border-radius:50%;background:#f5ecd6;display:grid;place-items:center;color:var(--g);align-self:center}.karta-ob .sip .ico{width:18px;height:18px;color:var(--g)}
.karta-ob:hover{transform:translateY(-2px);transition:.15s}
.vyuz{display:grid;grid-template-columns:repeat(5,1fr);gap:16px}.vyuz>div{border-radius:14px;overflow:hidden;box-shadow:var(--sh);background:var(--g)}.vyuz .f{aspect-ratio:16/10;background:center/cover}.vyuz .t{display:flex;gap:10px;align-items:center;padding:12px 14px;color:#fff;font-weight:700;font-size:15px;line-height:1.25}.vyuz .ico{color:var(--gold2);width:30px;height:30px}
.grafy{display:grid;grid-template-columns:.9fr 1fr 1fr;gap:0;background:#fff;border-radius:var(--r);box-shadow:var(--sh)}.grafy>div{padding:28px;border-left:1px solid var(--line)}.grafy>div:first-child{border-left:0}
.gr{display:flex;align-items:flex-end;gap:22px;height:180px;margin-top:40px;padding-left:6px;border-bottom:1.5px solid #d8d2c0;position:relative}.gr>div{flex:1;border-radius:6px 6px 0 0;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;padding-top:14px;color:#fff;font-weight:800;font-size:24px;line-height:1.05;font-family:Outfit,sans-serif}
.gr>div small{font-size:12px;font-weight:600;opacity:.85}.gr .a{background:#cdb98c;color:#fff}.gr .b{background:var(--g)}
.gr .pct{position:absolute;left:18%;top:-30px;background:var(--gold);color:#fff;font-weight:800;border-radius:999px;padding:4px 12px;font-size:14px}
.gr-osa{display:flex;gap:22px;padding-left:6px}.gr-osa span{flex:1;text-align:center;font-size:13.5px;font-weight:700;color:var(--ink);margin-top:6px;line-height:1.25}.gr-osa small{font-weight:400;color:var(--ink2)}
.kroky4{display:grid;grid-template-columns:repeat(4,1fr);gap:18px}.kroky4>div{background:#fff;border:1px solid var(--line);border-radius:16px;padding:22px 18px;text-align:center;position:relative}.kroky4 .n{position:absolute;left:14px;top:14px;width:38px;height:38px;border-radius:50%;background:var(--gold);color:#fff;font-weight:800;display:grid;place-items:center}.kroky4 .ico{width:46px;height:46px;color:var(--gold);stroke-width:1.3;margin:4px auto 10px}.kroky4 b{display:block;font-family:Outfit,sans-serif;font-size:18px;color:var(--g);margin-bottom:6px}.kroky4 span{font-size:14.5px;color:var(--ink2)}
.zel2{display:grid;grid-template-columns:1fr 1fr;gap:22px}.zel2>div{background:linear-gradient(120deg,#0f5a3f,var(--g) 60%,var(--g3));border-radius:20px;color:#fff;display:grid;grid-template-columns:.8fr 1.2fr;overflow:hidden;min-height:220px}
.zel2 .f{background:center/cover}.zel2 .t{padding:26px 26px}.zel2 h3{color:#fff;font-size:24px}.zel2 .box-z{border:1.5px solid var(--gold2);border-radius:14px;padding:12px 16px;color:var(--gold2);font-weight:800;font-family:Outfit,sans-serif;font-size:20px;margin:10px 0}.zel2 p{color:rgba(255,255,255,.85);font-size:14.5px;margin:0}
.sloupky{display:flex;align-items:flex-end;gap:8px;height:120px}.sloupky i{flex:1;background:linear-gradient(180deg,#5bb38a,#1e7a55);border-radius:4px 4px 0 0}
.pri6{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}.pri6>div{background:linear-gradient(135deg,#fff 0%,#fff 55%,#eef5ef 100%);border-radius:18px;padding:24px;box-shadow:var(--sh);display:flex;gap:16px}.pri6 .ico{width:42px;height:42px;color:var(--gold);stroke-width:1.4;flex:0 0 auto}.pri6 b{font-family:Outfit,sans-serif;font-size:19px;color:var(--g);display:block;margin-bottom:6px;line-height:1.2}.pri6 span{font-size:14.5px;color:var(--ink2)}
.esg3{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}.esg3>div{background:#fff;border:1px solid var(--line);border-radius:16px;padding:22px}.esg3 h3{display:flex;gap:12px;align-items:center;font-size:21px}.esg3 h3 .ico{width:40px;height:40px;color:var(--gold);stroke-width:1.4}
.kat4{display:grid;grid-template-columns:repeat(4,1fr);gap:18px}.kat4 a{background:#fff;border:1px solid var(--line);border-radius:16px;padding:22px;text-decoration:none;color:var(--ink);display:flex;flex-direction:column;position:relative;min-height:170px}.kat4 .ico{width:42px;height:42px;color:var(--gold);stroke-width:1.4;margin-bottom:10px}.kat4 b{font-family:Outfit,sans-serif;font-size:19px;color:var(--g);line-height:1.2;margin-bottom:6px}.kat4 span{font-size:14.5px;color:var(--ink2);padding-right:30px}.kat4 .sip{position:absolute;right:16px;bottom:16px;width:30px;height:30px;border-radius:50%;background:#f5ecd6;display:grid;place-items:center}.kat4 .sip .ico{width:16px;height:16px;margin:0;color:var(--g)}
.news-hl{display:grid;grid-template-columns:1.1fr 1fr;background:#fff;border-radius:var(--r);box-shadow:var(--sh);overflow:hidden}.news-hl .f{min-height:240px;background:center/cover}.news-hl .t{padding:28px}.tag2{display:inline-block;background:#fff;border-radius:999px;padding:4px 12px;font-size:12.5px;font-weight:700;color:var(--ink);box-shadow:0 2px 8px rgba(0,0,0,.15);margin:14px}
.news3{display:grid;grid-template-columns:repeat(3,1fr);gap:20px;margin-top:20px}.news3>div{background:#fff;border-radius:16px;box-shadow:var(--sh);overflow:hidden}.news3 .f{height:120px;background:center/cover}.news3 .t{padding:16px 18px}.news3 h3{font-size:18px;margin:4px 0 8px}
.odkaz-sip{font-weight:700;color:var(--g);text-decoration:none;border-bottom:1.5px solid var(--gold);display:inline-flex;gap:8px;align-items:center}.odkaz-sip .ico{width:18px;height:18px}
@media(max-width:1280px){nav.men a{padding:10px 5px;font-size:13px}.hd .sep{display:none}}
@media(max-width:1020px){.ik{grid-template-columns:repeat(2,1fr);row-gap:24px}.ik>div:nth-child(odd){border-left:0}.zaver,.zaver.ikony{grid-template-columns:1fr 1fr}.zaver .zk{grid-column:1/-1}.vyuz{grid-template-columns:repeat(3,1fr)}.grafy{grid-template-columns:1fr}.grafy>div{border-left:0;border-top:1px solid var(--line)}.kroky4,.kat4{grid-template-columns:1fr 1fr}.pri6,.esg3,.news3{grid-template-columns:1fr 1fr}.zel2{grid-template-columns:1fr}}
.hk-h{font-family:Outfit,sans-serif;font-weight:800;font-size:clamp(30px,3.4vw,46px);color:var(--g);margin:0 0 14px}.hk-h:after{content:'';display:block;width:72px;height:3px;background:var(--gold);margin-top:14px}.hk-g{display:grid;grid-template-columns:1fr 1fr;gap:22px}.hk{background:radial-gradient(130% 120% at 0% 0%,#0b5238 0%,#004a32 40%,#003826 75%,#002c1e 100%);border-radius:16px;padding:28px 34px 30px;color:#fff;box-shadow:0 18px 36px -18px rgba(0,30,18,.6);position:relative;overflow:hidden}.hk:after{content:'';position:absolute;inset:0;background:linear-gradient(180deg,rgba(255,255,255,.05),transparent 45%);pointer-events:none}.hk-t{display:flex;align-items:center;gap:16px;margin-bottom:6px}.hk-t b{font-family:Outfit,sans-serif;font-weight:700;font-size:clamp(20px,1.9vw,26px)}.hk-i{width:40px;height:40px;color:var(--gold);stroke-width:1.6}.hk-d{width:1.5px;height:34px;background:var(--gold);opacity:.85}.hk-n{font-family:'Playfair Display',Georgia,serif;font-weight:700;font-size:clamp(46px,5.2vw,76px);line-height:1.05;color:#C9A55A;background:linear-gradient(180deg,#E3C47A,#B4914A);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;margin:6px 0 2px;white-space:nowrap;font-variant-numeric:lining-nums;font-feature-settings:'lnum' 1}.hk-s{font-family:Outfit,sans-serif;font-weight:700;font-size:clamp(18px,1.7vw,23px);margin-bottom:12px}.hk p{color:rgba(255,255,255,.9);font-size:16.5px;line-height:1.5;margin:0;max-width:460px}.hk-n2{font-size:clamp(22px,2.2vw,28px)!important;line-height:1.2;margin:10px 0 8px}
@media(min-width:1100px){.kat4.kat6{grid-template-columns:repeat(3,1fr)}}.rub .ozn{padding:12px 0;border-bottom:1px solid var(--line)}.rub .ozn:last-child{border:0}.rub h2 .ico{width:28px;height:28px;color:var(--gold)}
.dcta{max-width:640px}.dcta h3{font-family:Outfit,sans-serif;font-weight:800;color:var(--g);font-size:clamp(22px,2.2vw,28px);line-height:1.2;margin:8px 0 10px}.dcta p{color:var(--ink2);margin:0 0 18px;font-size:16px}.dcta .akce{display:flex;gap:12px;flex-wrap:wrap}
.pozn.viz{font-size:13px;color:var(--ink2);margin:14px 0 0;font-style:italic}
.zdroje{margin-top:28px;padding:22px 26px;background:#fff;border:1px solid var(--line);border-radius:14px}.zdroje p{margin:0 0 8px}.zdroje ul{margin:0 0 10px;padding-left:20px}.zdroje li{margin:6px 0;font-size:14.5px;line-height:1.55}.zdroje a{color:var(--g);font-weight:600;word-break:break-word}
.zvs h3{display:flex;gap:10px;align-items:center;font-family:Outfit,sans-serif;color:var(--g);margin:0}.zvs h3 .ico{width:28px;height:28px;color:var(--gold)}.zvs .btn{margin-top:14px}
.rizika .fajf li{align-items:flex-start}.rizika h2 .ico{width:30px;height:30px;color:var(--gold)}
@media(max-width:820px){.zvs,.rizika .g2{grid-template-columns:1fr!important}.zdroje{padding:18px}}
@media(max-width:820px){.hk-g{grid-template-columns:1fr}.hk{padding:24px 22px 26px}}.udk{display:grid;grid-template-columns:1fr 1.75fr;gap:30px;align-items:center;background:#fbf7ee;border:1px solid var(--line);border-radius:14px;padding:12px;box-shadow:0 12px 30px -20px rgba(40,30,10,.35)}.udk .udf{min-height:150px;align-self:stretch;border-radius:10px;background:center/cover no-repeat;box-shadow:0 8px 18px -10px rgba(0,0,0,.45)}.udk .udt h2{margin:6px 0 8px;font-size:clamp(24px,2.3vw,32px)}.udk .udt p{font-size:16.5px;margin:0 0 14px}@media(max-width:620px){.udk{grid-template-columns:1fr}.udk .udf{min-height:180px}}@media(max-width:820px){.bleed,.pas2,.dno{grid-template-columns:1fr!important}.pas2>div{border-left:0!important;padding-left:22px!important;padding-right:22px!important}.bleed .t,.bleed.r .t{padding:26px 18px;order:0}.bleed .f{min-height:230px}.bleed.r .f{-webkit-mask-image:none;mask-image:none}.pas2 .tx{padding:56px 22px 20px}.pas2 .f{min-height:220px;-webkit-mask-image:linear-gradient(180deg,transparent 0,#000 30%);mask-image:linear-gradient(180deg,transparent 0,#000 30%)}.dno{margin-top:0}.dno .ob{padding:24px 18px}.dno .zk2{border-radius:60px 0 0 0}.pri6>div.fot>div{max-width:70%}
.split,.ambice,.news-hl{grid-template-columns:1fr}.split.full .f{margin-left:0;border-radius:var(--r)}.split .f{min-height:220px}.ambice .f{min-height:200px;-webkit-mask-image:linear-gradient(180deg,transparent 0,#000 30%);mask-image:linear-gradient(180deg,transparent 0,#000 30%)}.ambice .tx{padding:30px 24px}.vyuz{grid-template-columns:1fr 1fr}.pri6,.esg3,.news3{grid-template-columns:1fr}.sek-h:before,.sek-h:after{flex-basis:30px}}
@media(max-width:520px){.ik{grid-template-columns:1fr}.ik>div{border-left:0}.zaver,.zaver.ikony,.kroky4,.kat4{grid-template-columns:1fr}.zel2>div{grid-template-columns:1fr}.zel2 .f{min-height:160px}}
@media(max-width:1180px){
 .burger{display:grid;place-items:center}nav.men{display:none;position:absolute;left:0;right:0;top:78px;background:var(--iv);flex-direction:column;align-items:stretch;padding:8px 20px 20px;border-bottom:1px solid var(--line);box-shadow:0 20px 30px -20px rgba(0,0,0,.25)}
 nav.men.open{display:flex}nav.men a{padding:13px 4px;font-size:17px;border-bottom:1px solid var(--line)}nav.men a.on:after{display:none}.jaz{padding:12px 4px}.izona{justify-content:center;margin-top:10px}.wm{display:inline}
 .pas{flex-wrap:wrap;padding:14px}.pas>div{flex:1 1 45%;border-left:0;padding:14px 10px}.pas .tit{flex-basis:100%}
 .g4{grid-template-columns:1fr 1fr}.gx{grid-template-columns:1fr 1fr}.gx>:first-child:nth-last-child(3){grid-column:1/-1}.pruh{flex-wrap:wrap}.pruh .mapa{display:none}.pruh .tx{border-left:0;padding:24px 24px 0}.pruh .bo,.pruh .cta{padding:0 24px 24px;flex-wrap:wrap}.pruh .bo>div{border-left:0;padding:8px 10px;min-width:0;flex:1 1 40%}
 .fg{grid-template-columns:1fr 1fr}}
@media(max-width:820px){
 .wrap{padding:0 18px}.hero{display:block;min-height:0}.hero .foto{position:relative;width:auto;height:250px;-webkit-mask-image:linear-gradient(0deg,transparent 0,#000 30%);mask-image:linear-gradient(0deg,transparent 0,#000 30%)}
 .hero .wrap{padding-top:6px;padding-bottom:64px}.g2,.g3,.gx{grid-template-columns:1fr}.reg{background:var(--g)!important}.reg>.wrap>div:last-child{padding:0 0 30px!important}.kf{grid-template-columns:1fr}.kf .f{min-height:190px}
 .cis{flex-wrap:wrap;row-gap:16px}.cis>div{flex:1 1 45%}.tl{flex-wrap:wrap;row-gap:20px}.tl:before{display:none}.tl>div{flex:1 1 45%}
 section{padding:40px 0}.ka{padding:22px}}
@media(max-width:520px){body{font-size:15.5px}.hd{height:66px}nav.men{top:66px}.hd .logo .mk{font-size:30px}.hd .logo .wm{font-size:8.5px}.logo{gap:4px}
 .akce .btn{width:100%}.pas>div{flex-basis:100%}.g4{grid-template-columns:1fr}.fg{grid-template-columns:1fr}.hero p.lead{font-size:16.5px}.vol label{flex-basis:100%}}
`;

const MENU = [['/', 'Úvod'], ['/o-spolecnosti', 'O společnosti'], ['/vize', 'Vize a strategie'], ['/proc-pradelny', 'Proč prádelenské odvětví'], ['/oblasti', 'Oblasti našeho působení'],
  ['/udrzitelnost', 'Udržitelnost'], ['/investori', 'Pro investory'], ['/media', 'Média'], ['/kontakt', 'Kontakt']];
const F = (n) => `/img/foto/${n}.jpg`;
const OR_URL = (ico) => `https://or.justice.cz/ias/ui/rejstrik-$firma?ico=${encodeURIComponent(ico || '29791391')}&amp;jenPlatne=PLATNE`;

function layout({ o, cesta, titulek, popis, telo, prihlasen, obrazek }) {
  const sp = (o && o.spolecnost) || {}, nazev = sp.nazev || 'Elvios Corp a.s.';
  return `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(titulek ? titulek + ' — ' + nazev : nazev + ' — síť samoobslužných prádelen')}</title>
<meta name="description" content="${esc(popis || '')}"><meta name="theme-color" content="#003D29">
<link rel="icon" href="/img/favicon.png" type="image/png"><link rel="apple-touch-icon" href="/img/apple-touch-icon.png">
<meta property="og:title" content="${esc(titulek || nazev)}"><meta property="og:description" content="${esc(popis || '')}"><meta property="og:image" content="${obrazek ? F(obrazek) : '/img/og.jpg'}">
<link rel="canonical" href="https://www.elvios-corp.com${cesta || '/'}">${cesta ? `<link rel="alternate" hreflang="cs" href="https://www.elvios-corp.com${cesta}"><link rel="alternate" hreflang="en" href="https://www.elvios-corp.com/en${cesta !== '/' ? cesta : ''}"><link rel="alternate" hreflang="x-default" href="https://www.elvios-corp.com${cesta}">` : ''}<meta property="og:type" content="website"><meta property="og:locale" content="cs_CZ"><meta property="og:url" content="https://www.elvios-corp.com${cesta || '/'}">
<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Corporation', name: nazev, legalName: 'Elvios Corp a.s.', url: 'https://www.elvios-corp.com/', logo: 'https://www.elvios-corp.com/img/logo.png', email: sp.email || 'info@elvios-corp.com', taxID: sp.ico || '29791391', foundingDate: '2026-07-15', address: { '@type': 'PostalAddress', streetAddress: 'Primátorská 296/38', addressLocality: 'Praha 8 – Libeň', postalCode: '180 00', addressCountry: 'CZ' }, sameAs: ['facebook', 'instagram', 'linkedin'].map((k) => sp[k]).filter(Boolean) }).replace(/</g, '\\u003c')}</script>
<link rel="stylesheet" href="/img/fonty/fonty.css"><style>${CSS}</style></head><body>
<header><div class="wrap hd"><a class="logo" href="/" aria-label="${esc(nazev)}"><span class="mk"><i>E</i><b></b><em>C</em></span><span class="wm">ELVIOS CORP</span></a><span class="sep"></span>
<button class="burger" type="button" aria-label="Menu" onclick="document.querySelector('nav.men').classList.toggle('open')">${ic('menu')}</button>
<nav class="men">${MENU.map(([h, n]) => `<a href="${h}"${h === cesta ? ' class="on"' : ''}>${n}</a>`).join('')}
<span class="jaz">${ic('globe')}<a class="jcs on" href="https://www.elvios-corp.com${cesta || '/'}" hreflang="cs" lang="cs">CS</a><i>|</i><a class="jen" href="https://www.elvios-corp.com/en${cesta && cesta !== '/' ? cesta : ''}" hreflang="en" lang="en">EN</a></span><a class="izona" href="/investor">${ic('user')}${prihlasen ? 'Můj účet' : 'Investorská zóna'}</a></nav></div></header>
<main>${telo}</main>
<footer><div class="wrap"><div class="fg">
<div><span class="mk" style="font-size:36px"><i>E</i><b></b><em>C</em></span><div class="wm" style="color:#fff;margin:10px 0 6px">ELVIOS CORP</div><div>Budujeme evropskou síť moderních samoobslužných prádelen.</div>${socialni(sp)}</div>
<div><b>Společnost</b><a href="/o-spolecnosti">O společnosti</a><a href="/vize">Vize a strategie</a><a href="/proc-pradelny">Proč prádelenské odvětví</a><a href="/oblasti">Oblasti našeho působení</a><a href="/reseni">Obchodní model</a><a href="/udrzitelnost">Udržitelnost</a></div>
<div><b>Investoři</b><a href="/investori">Pro investory</a><a href="/registrace">Registrace</a><a href="/investor">Investorská zóna</a><a href="/media">Média a dokumenty</a></div>
<div><b>Kontakt</b><span class="fr">${esc(nazev)}</span><span class="fr">Sídlo: ${esc(sp.sidlo || 'Primátorská 296/38, Libeň, 180 00 Praha 8')}</span><span class="fr">IČO: ${esc(sp.ico || '29791391')}</span><span class="fr">Zapsáno v obchodním rejstříku: ${esc(sp.spisova_znacka || 'B 30808 vedená u Městského soudu v Praze')}</span><a href="${OR_URL(sp.ico)}" target="_blank" rel="noopener">Výpis z obchodního rejstříku ↗</a>${sp.email ? `<a href="mailto:${esc(sp.email)}">${esc(sp.email)}</a>` : ''}${sp.telefon ? `<span class="fr">${esc(sp.telefon)}</span>` : ''}</div></div>
<div class="disc"><a href="/zasady">Ochrana osobních údajů a cookies</a> · © ${new Date().getFullYear()} ${esc(nazev)}<br>Informace na tomto webu mají pouze informativní charakter. Nejsou nabídkou, výzvou k úpisu ani doporučením ke koupi cenných papírů. Údaje o trhu a plány společnosti jsou orientační a nejsou příslibem budoucích výsledků.</div></div></footer>
</body></html>`;
}

// ── stavební kameny ─────────────────────────────────────────────────────────
const hero = ({ foto, nad, h1, pod, podT, lead, akce, fotoStyl }) => `<div class="hero"><div class="foto" style="background-image:url(${F(foto)});${fotoStyl || ''}" role="img" aria-label=""></div><div class="wrap"><div class="tx">
<div class="nad">${nad}</div><h1>${h1}</h1>${pod ? `<p class="pod${podT ? ' t' : ''}">${pod}</p>` : ''}${lead ? `<p class="lead">${lead}</p>` : ''}${akce ? `<div class="akce">${akce}</div>` : ''}</div></div><svg class="vlna" viewBox="0 0 1440 70" preserveAspectRatio="none" aria-hidden="true"><path d="M0 44C380 84 920 4 1440 30V70H0z" fill="#fbf8f1"/><path d="M0 44C380 84 920 4 1440 30" stroke="#d4b56a" stroke-width="2.5" fill="none"/></svg></div>`;
const btn = (href, text, cls, ikona, pred) => `<a class="btn${cls ? ' ' + cls : ''}" href="${href}">${pred ? ic(pred) : ''}${text}${ikona ? ic(ikona) : ''}</a>`;
const pas = (polozky, titul, vl) => `<div class="wrap"><div class="pas${vl ? ' vl' : ''}">${titul ? `<div class="tit"><h2>${titul}</h2></div>` : ''}${polozky.map(([i, b, s]) => `<div>${ic(i)}<div><b>${b}</b><span>${s}</span></div></div>`).join('')}</div></div>`;

// ── Domů ────────────────────────────────────────────────────────────────────
function domu(o, pr) {
  const telo = hero({ foto: 'hero-domu', nad: 'ELVIOS CORP a.s.', h1: 'Investice do moderní <em>retailové infrastruktury.</em>',
    lead: 'Budujeme a provozujeme síť samoobslužných prádelen s evropským dosahem a dlouhodobou hodnotou pro naše akcionáře.',
    akce: btn('/registrace', 'Investorská zóna', '', 'arrow', 'bars') + btn('/o-spolecnosti', 'Představení společnosti', 'o', '', 'play') })
  + pas([['target', 'Jasná vize', 'Evropská provozní síť'], ['layers', 'Reálná aktiva', 'Vlastní provozovny'], ['bars', 'Škálovatelný model', 'Ověřená poptávka'], ['shield', 'Transparentní řízení', 'Otevřená komunikace'], ['leaf', 'Udržitelnost', 'Efektivní a odpovědný provoz']], '', true)
  + `<section><div class="wrap g3">
<div class="kf"><div class="f" style="background-image:url(${F('karta-mapa')})"></div><div class="t"><div class="nad">Naše vize</div><h3>Panevropská retailová síť prádelen.</h3>${btn('/vize', 'Více o strategii', 'o sm', 'arrow')}</div></div>
<div class="kf"><div class="f" style="background-image:url(${F('pradlomat-parkoviste-foto')})"></div><div class="t"><div class="nad">Naše řešení</div><h3>Moderní, spolehlivé a plně digitální provozovny.</h3>${btn('/reseni', 'Naše řešení', 'o sm', 'arrow')}</div></div>
<div class="kf"><div class="f" style="background-image:url(${F('karta-laptop')})"></div><div class="t"><div class="nad">Pro investory</div><h3>Sledujte růst ELVIOS a budování evropské sítě.</h3>${btn('/investori', 'Zjistit více', 'zl sm', 'arrow')}</div></div>
</div></section>
<div class="wrap"><div class="pruh"><div class="mapa" style="background-image:url(${F('mapa')})"></div><div class="tx"><h2>Dlouhodobá hodnota.<br>Reálná aktiva. <em>Evropský potenciál.</em></h2></div>
<div class="bo bo2"><div>${ic('building')}<span>Vlastní<br>provozní síť</span></div><div>${ic('leaf')}<span>Odpovědný<br>provoz</span></div><div>${ic('coins')}<span>Růstový potenciál<br>v celé Evropě</span></div></div></div></div>`;
  return layout({ o, cesta: '/', popis: 'ELVIOS CORP buduje a provozuje síť moderních samoobslužných prádelen na strategických retailových lokalitách v Evropě.', telo, prihlasen: pr, obrazek: 'hero-domu' });
}

// ── O společnosti ───────────────────────────────────────────────────────────
function oSpolecnosti(o, pr) {
  const t = o.texty || {}, org = o.organy || [], sp = o.spolecnost || {};
  const sloupec = (nazev, tagy, popis, ikona) => `<div style="flex:1;min-width:220px"><div style="display:flex;gap:12px;align-items:center">${ic(ikona).replace('class="ico"', 'class="ico" style="width:38px;height:38px;color:var(--gold);stroke-width:1.4"')}<h3 style="margin:0;font-size:22px">${nazev}</h3></div>
<p style="margin:10px 0 8px;color:var(--ink2);font-size:15px">${popis}</p><div style="display:flex;flex-wrap:wrap;gap:6px">${tagy.map((x) => `<span style="font-size:12.5px;font-weight:700;padding:4px 10px;border-radius:999px;background:var(--iv2);color:var(--g)">${x}</span>`).join('')}</div></div>`;
  const HODN = [['sparkle', 'Excellence', 'Kvalita'], ['flag', 'Leadership', 'Vedení'], ['eye', 'Vision', 'Vize'], ['bolt', 'Innovation', 'Inovace'], ['hand', 'Partnership', 'Partnerství'], ['leaf', 'Sustainability', 'Udržitelnost']];
  const telo = hero({ foto: 'hero-domu', nad: 'O společnosti', h1: 'ELVIOS <em>CORP a.s.</em>', pod: 'Budujeme evropskou síť moderních samoobslužných prádelen.',
    lead: esc(t.hero_podnadpis && !/Prádlomat\.$/.test(t.hero_podnadpis) ? t.hero_podnadpis : 'Investujeme, vlastníme a provozujeme samoobslužné prádelny v Evropě i ve světě.'),
    akce: btn('/registrace', 'Staňte se spolumajitelem', '', 'arrow', 'users') + btn('/kontakt#lokalita', 'Nabídněte nám lokalitu', 'o', '', 'pin') })
  + pas([['building', 'Akciová společnost', 'Transparentní řízení'], ['network', 'Škálovatelný model', 'Ověřený koncept'], ['store', 'Vlastní provozní síť', 'Reálná aktiva'], ['pin', 'Strategické lokality', 'Vysoká návštěvnost'], ['globe', 'Mezinárodní expanze', 'Evropa i svět']], '', true)
  // Strategické partnerství
  + `<section><div class="wrap gx" style="--c:1fr 1.15fr;align-items:stretch">
<div class="ka" style="padding:0;min-height:300px;background:center/cover url(${F('hero-proc')})"><span class="btn sm" style="position:absolute;left:14px;bottom:14px;pointer-events:none">${ic('washer')}Výroba a vývoj v ČR</span></div>
<div class="ka"><div class="nad zl">Strategické partnerství</div><h2>Silný partner pro výrobu a technologie</h2><div class="cara"></div>
<p>Ve spolupráci s <b>BS Laundromats Industries</b> využíváme jejich špičkový vývoj, výrobu a technologie a společně realizujeme dlouhodobý rollout na evropském trhu.</p>
<div style="display:flex;gap:22px;flex-wrap:wrap;margin-top:18px">${sloupec('ELVIOS CORP a.s.', ['Investice', 'Lokality', 'Vlastnictví', 'Provoz', 'Rollout'], 'Investuje do sítě, zajišťuje lokality, vlastní a provozuje prádelny.', 'building')}
${sloupec('BS Laundromats Industries', ['Vývoj', 'Výroba prádelen', 'Technologie', 'Servisní podpora'], 'Vyvíjí a vyrábí prádelny, dodává technologie a servis.', 'cog')}</div></div></div></section>`
  // One-Touch
  + `<div class="wrap"><div class="pruh" style="flex-wrap:wrap"><div class="tx" style="border-left:0;padding-left:30px;max-width:520px"><div class="nad" style="color:var(--gold2)">Technologie</div><h2>One-Touch</h2><p>Jednoduché ovládání. Vysoký spolehlivost. Vzdálená diagnostika a řízení servisu.</p></div>
<div class="bo bo2" style="flex:1;justify-content:flex-end">${[['globe', 'Vzdálený<br>provoz'], ['bolt', 'Vysoký<br>výkon'], ['cog', 'Centrální<br>správa']].map(([i, x]) => `<div>${ic(i)}<span>${x}</span></div>`).join('')}</div></div></div>`.replace('Vysoký spolehlivost', 'Vysoká spolehlivost')
  // Outdoor / Indoor
  + `<section><div class="wrap g2">${[['pradlomat-parkoviste-foto', 'ELVIOS Outdoor', 'Venkovní samoobslužná prádelna nonstop 24/7: pračky 8 a 18 kg, sušička 18 kg, platba kartou přes dotykový terminál.'], ['indoor', 'ELVIOS Indoor', 'Komerční samoobslužné prádelny do retailu, obchodních center a dalších areálů.']]
    .map(([f, n, x]) => `<div class="kf"><div class="f" style="background-image:url(${F(f)})${f === 'pradlomat-parkoviste-foto' ? `,${'url(' + F('kiosek-outdoor') + ')'};background-size:cover,contain;background-repeat:no-repeat;background-color:#fff` : ''}"></div><div class="t"><h3 style="font-size:26px">${n}</h3><p style="font-size:15px;margin:0 0 14px">${x}</p>${btn('/reseni', 'Naše řešení', 'o sm', 'arrow')}</div></div>`).join('')}</div></section>`
  // Evropský rollout
  + `<section style="padding-top:0"><div class="wrap"><div class="ka gx" style="--c:1fr 1.1fr;align-items:center;gap:30px"><div><div class="nad zl">Rollout</div><h2>Evropský rollout <em>s velkým potenciálem</em></h2><div class="cara"></div>
<p>Postupně budujeme síť moderních prádelen na strategických lokalitách v Evropě.</p>
<div class="cis" style="margin-top:18px"><div><b>30+</b><span>prvních lokalit (2027)</span></div><div><b>400+</b><span>druhá fáze rolloutu</span></div><div><b>3 500+</b><span>potenciálních lokalit v EU</span></div></div>
<p class="pozn">Plán společnosti, ne příslib. Skutečný vývoj se může lišit.</p></div>
<div style="border-radius:var(--r);min-height:280px;background:center/cover url(${F('mapa')})"></div></div></div></section>`
  // Vedení (z HolyOS)
  + (org.length ? `<section style="padding-top:0"><div class="wrap"><div class="ka"><div class="nad zl">Orgány společnosti</div><h2>Vedení</h2><div class="cara"></div><div class="g3">${org.map((x) => `<div><b style="font-size:17px">${esc(x.jmeno)}</b><br><span style="color:var(--ink2)">${esc(x.funkce)}${x.od ? ' · od ' + esc(x.od) : ''}</span></div>`).join('')}</div>
<p style="margin:18px 0 0;color:var(--ink2);font-size:14.5px">${esc(sp.nazev || 'Elvios Corp a.s.')}${sp.ico ? ' · IČO ' + esc(sp.ico) : ''}${sp.sidlo ? ' · ' + esc(sp.sidlo) : ''}${sp.spisova_znacka ? ' · ' + esc(sp.spisova_znacka) : ''}</p></div></div></section>` : '')
  // Dvě výzvy
  + `<section style="padding-top:0"><div class="wrap gx" style="--c:1.6fr 1fr">
<div class="pruh" style="padding:22px 26px;gap:18px;flex-wrap:wrap">${ic('users').replace('class="ico"', 'class="ico" style="width:46px;height:46px;color:var(--gold2);stroke-width:1.4"')}<div style="flex:1;min-width:220px"><h2 style="font-size:26px">Staňte se spolumajitelem ELVIOS CORP</h2><p style="margin:4px 0 0">Zaregistrujte se a získejte přednostní informace o připravované emisi.</p></div>${btn('/registrace', 'Registrovat se zdarma', 'zl', 'arrow')}</div>
<div class="ka" style="display:flex;gap:16px;align-items:center;flex-wrap:wrap">${ic('pin').replace('class="ico"', 'class="ico" style="width:42px;height:42px;color:var(--gold);stroke-width:1.4"')}<div style="flex:1;min-width:180px"><h3 style="margin:0 0 4px">Máte atraktivní lokalitu?</h3><span style="color:var(--ink2);font-size:15px">Nabídněte nám ji a staňte se součástí sítě.</span></div>${btn('/kontakt#lokalita', 'Nabídnout', 'o sm', 'arrow')}</div></div></section>`
  // Hodnoty
  + `<div class="wrap"><div class="pruh" style="flex-wrap:wrap;padding:6px 0"><div class="tx" style="border-left:0;padding:22px 30px;flex:0 0 auto"><span class="mk" style="font-size:40px"><i style="color:#fff">E</i><b></b><em>C</em></span><div class="wm" style="color:#fff;margin-top:6px">ELVIOS CORP</div></div>
<div class="bo" style="flex:1;flex-wrap:wrap;padding:14px 20px">${HODN.map(([i, a, c]) => `<div style="min-width:110px">${ic(i)}<span><b style="color:#fff">${a}</b><br><small style="color:rgba(255,255,255,.75)">${c}</small></span></div>`).join('')}</div></div></div>`;
  return layout({ o, cesta: '/o-spolecnosti', titulek: 'O společnosti', popis: 'ELVIOS CORP a.s. buduje evropskou síť moderních samoobslužných prádelen ve strategickém partnerství s BS Laundromats Industries.', telo, prihlasen: pr, obrazek: 'hero-domu' });
}

// ── Vize a strategie ────────────────────────────────────────────────────────
function vize(o, pr) {
  const telo = hero({ foto: 'hero-vize', nad: 'ELVIOS CORP a.s.', h1: 'Vize a strategie', pod: 'Budujeme evropskou síť moderních samoobslužných prádelen.',
    lead: 'Naším cílem je stát se předním evropským provozovatelem retailových prádelen na strategických lokalitách s vysokou návštěvností a stabilním provozem.' })
  + `<section><div class="wrap gx" style="--c:300px 1fr;gap:28px;align-items:start" id="lokality">
<div><div class="nad">Naše strategické zaměření</div><h2>Lokality s maximálním potenciálem</h2><p>Soustřeďujeme se výhradně na prověřené retailové lokality s vysokou návštěvností, službami v okolí a dlouhodobou stabilitou.</p></div>
<div class="g4">${[['lok-retail', 'cart', 'Retailové parky', 'Silná návštěvnost a synergie s retailovými službami.'], ['lok-benzin', 'fuel', 'Benzinové pumpy', 'Ideální doplnění služeb pro řidiče na cestách.'], ['lok-centrum', 'bag', 'Obchodní centra', 'Vysoký a stabilní provoz po celý rok.'], ['lok-parking', 'park', 'Parkoviště', 'Strategické lokality s přirozeným pohybem lidí.']]
    .map(([f, i, b, s]) => `<div class="lok"><div class="f" style="background-image:${f === 'lok-benzin' ? `url(${F('pradlomat-pumpa-foto')}),` : ''}url(${F(f)})"></div><div class="t">${ic(i)}<div><b>${b}</b><span>${s}</span></div></div></div>`).join('')}</div></div></section>
<div class="wrap"><div class="pruh" style="align-items:stretch"><div class="mapa" style="background-image:url(${F('mapa')})"></div><div class="tx" style="max-width:330px;border-left:0;padding-left:0"><h2 style="font-size:30px">Strategie růstu</h2><p>Postupně budujeme rozsáhlou síť provozoven v ČR a dále v Evropě na pečlivě vybraných retailových lokalitách.</p></div>
<div style="flex:2;padding:26px 30px 26px 0;border-left:1px solid rgba(212,181,106,.5);padding-left:30px"><div class="tl" style="color:#fff">${[['layers', '2027', 'Rozšíření sítě v ČR'], ['pin', '2028', 'Vstup na klíčové zahraniční trhy'], ['bars', '2029', 'Škálování sítě a optimalizace provozu'], ['flag', '2030+', 'Evropská síť s dlouhodobou hodnotou']]
    .map(([i, r, s]) => `<div>${ic(i)}<div class="bod" style="background:var(--g)"></div><b style="color:#fff">${r}</b><span style="color:rgba(255,255,255,.85)">${s}</span></div>`).join('')}</div></div></div></div>`;
  return layout({ o, cesta: '/vize', titulek: 'Vize a strategie', popis: 'Strategie ELVIOS CORP: síť samoobslužných prádelen na retailových lokalitách v ČR a v Evropě.', telo, prihlasen: pr, obrazek: 'hero-vize' });
}

// ── Proč právě prádelny ─────────────────────────────────────────────────────
function procPradelny(o, pr) {
  const T = [['2025', 5.71], ['2026', 6.26], ['2027', 6.87], ['2028', 7.54], ['2029', 8.27], ['2030', 9.08]];
  const max = 9.08;
  const C = [[1, .6], [1.5, .9], [2.2, 1.2], [3, 1.5], [3.9, 1.8], [5, 2.1]];
  const telo = hero({ foto: 'hero-proc', nad: 'ELVIOS CORP a.s.', h1: 'Proč právě <em>prádelny?</em>', pod: 'Stabilní a dlouhodobě rostoucí obor.', podT: true,
    lead: 'Samoobslužné prádelny jsou moderní retailová služba s trvalou poptávkou a výrazným růstovým potenciálem v celé Evropě.', akce: btn('/vize', 'Naše strategie', '', 'arrow') })
  + `<section style="padding-top:10px"><div class="wrap g2 gx" style="--c:1fr 1.3fr">
<div class="ka"><h2>Evropský trh samoobslužných prádelen</h2><p style="margin-top:-6px">Velikost trhu a očekávaný růst v Evropě.</p>
<div class="cis"><div><b>5,71 <small>mld. USD</small></b><span>2025</span></div><div><b>9,08 <small>mld. USD</small></b><span>2030 (prognóza)</span></div><div><b>+9,7 %</b><span>CAGR (2025–2030)</span></div></div>
<div class="sloup">${T.map(([r, v]) => `<div style="height:${Math.round(v / max * 100)}%"><i>${String(v).replace('.', ',')}</i></div>`).join('')}</div><div class="osa">${T.map(([r]) => `<span>${r}</span>`).join('')}</div></div>
<div class="ka"><h2>Střední a východní Evropa <em>vč. Německa a Balkánu</em></h2><p style="margin-top:-6px">Nejrychleji rostoucí část evropského trhu s vyšším potenciálem expanze.</p>
<div class="gx" style="--c:1.3fr 1fr;gap:22px;align-items:end"><div><div style="display:flex;gap:18px;font-size:13.5px;margin-bottom:6px"><span><i style="display:inline-block;width:12px;height:12px;background:var(--g);border-radius:2px;margin-right:6px"></i>Střední a východní Evropa</span><span><i style="display:inline-block;width:12px;height:12px;background:var(--gold2);border-radius:2px;margin-right:6px"></i>Západní Evropa</span></div>
<div class="sloup" style="gap:6px">${C.map(([a, b]) => `<div style="height:${Math.round(a / 5 * 100)}%"></div><div class="z" style="height:${Math.round(b / 5 * 100)}%"></div>`).join('')}</div><div class="osa">${T.map(([r]) => `<span>${r}</span>`).join('')}</div></div>
<div><p><b class="serif" style="font-size:40px;color:var(--gold)">2×</b><br>rychlejší růst než v západní Evropě</p><p><b style="font-size:28px;color:var(--g)">+8–12 %</b><br>očekávaný roční růst v regionu CEE vč. Německa a Balkánu</p><p style="margin:0"><b style="font-size:28px;color:var(--g)">+4–6 %</b><br>očekávaný roční růst v západní Evropě</p></div></div></div>
</div><div class="wrap"><p class="pozn">Orientační údaje o vývoji trhu z veřejně dostupných tržních odhadů. Nejde o údaje o výsledcích společnosti ani o příslib výnosu.</p></div></section>
${pas([['cart', 'Trvalá poptávka', 'Základní služba, která bude vždy potřebná.'], ['chartup', 'Efektivní provoz', 'Bez stálé obsluhy, s dálkovým řízením.'], ['shield', 'Odolný obor', 'Služba nezávislá na módních trendech.'], ['pin', 'Prémiové lokality', 'Retailové parky, čerpací stanice, obchodní centra a parkoviště.'], ['network', 'Škálovatelnost', 'Ověřený model a rychlá expanze.'], ['leaf', 'Udržitelnost', 'Úsporné technologie a odpovědný provoz.']], 'Hlavní důvody')}
<section><div class="wrap"><div class="pruh"><div class="mapa" style="background-image:url(${F('globus')})"></div><div class="tx"><h2>Rostoucí trh. Silná pozice v Evropě.<br><em>Dlouhodobá hodnota pro akcionáře.</em></h2></div>
<div class="cta"><p>ELVIOS CORP — evropská síť moderních prádelen na strategických retailových lokalitách.</p>${btn('/investor', 'Investorská zóna', 'zl', 'arrow')}</div></div></div></section>`;
  return layout({ o, cesta: '/proc-pradelny', titulek: 'Proč právě prádelny?', popis: 'Evropský trh samoobslužných prádelen roste. Proč ELVIOS CORP staví právě na prádelnách.', telo, prihlasen: pr, obrazek: 'hero-proc' });
}

// ── Naše řešení ─────────────────────────────────────────────────────────────
function reseni(o, pr) {
  const telo = hero({ foto: 'hero-reseni', nad: 'ELVIOS CORP', h1: 'Naše řešení', pod: 'Moderní, škálovatelná a plně provozní řešení samoobslužných prádelen pro retailové lokality.', podT: true,
    lead: 'Kombinujeme špičkovou technologii, moderní design a efektivní provozní model s důrazem na spolehlivost a nízkou náročnost provozu.',
    akce: btn('/kontakt', 'Kontaktujte nás', '', 'arrow') + btn('/media', 'Dokumenty ke stažení', 'o', 'down') })
  + pas([['layers', 'Turnkey řešení', 'Od návrhu a výroby po instalaci a provoz.'], ['cog', 'Plně automatizovaný provoz', 'Vzdálený dohled, monitoring a servis.'], ['bars', 'Vysoká efektivita', 'Optimalizované náklady provozu.'], ['pin', 'Pro ověřené lokality', 'Retailové parky, čerpací stanice, obchodní centra a parkoviště.'], ['leaf', 'Udržitelný provoz', 'Úsporné technologie, nižší spotřeba vody a energie.']])
  + `<section><div class="wrap gx" style="--c:1.9fr 1fr;gap:24px;align-items:start"><div><h2>Produktová řešení pro různé lokality</h2><div class="g2">
${[['indoor', 'Indoor', 'Prémiové vnitřní prádelny pro obchodní centra a retailové prostory.'], ['pradlomat-parkoviste-foto', 'Outdoor', 'Kompaktní venkovní prádelna nonstop 24/7 — pračky 8 a 18 kg a sušička 18 kg, rychlá instalace, vysoká odolnost.']].map(([f, n, s]) => `<div class="kf" style="min-height:200px"><div class="f" style="background-image:url(${F(f)})${f === 'pradlomat-parkoviste-foto' ? `,${'url(' + F('kiosek-outdoor') + ')'};background-size:cover,contain;background-repeat:no-repeat;background-color:#fff` : ''};min-height:200px"></div><div class="t"><div class="nad" style="color:var(--ink);letter-spacing:.3em">ELVIOS</div><h3 style="font-size:34px;color:var(--gold)">${n}</h3><p style="font-size:14.5px;margin:0 0 14px">${s}</p>${btn('/kontakt', 'Mám zájem', 'o sm', 'arrow')}</div></div>`).join('')}
</div></div><div class="ka"><h2 style="font-size:26px">Klíčové technologie a služby</h2><ul class="fajf">${['Průmyslové pračky a sušičky nejvyšší řady', 'Bezhotovostní platby a uživatelsky přívětivé ovládání', 'Vzdálený dohled, servis a prediktivní údržba', 'Automatické dávkování detergentů', 'Energeticky úsporný a ekologický provoz', 'Možnost škálování do rozsáhlé sítě'].map((x) => `<li>${ic('check')}${x}</li>`).join('')}</ul></div></div></section>
<div class="wrap"><div class="pruh"><div class="mapa" style="background-image:url(${F('mapa')})"></div><div class="tx"><h2>Řešení pro strategické<br><em>retailové lokality po celé Evropě.</em></h2></div>
<div class="bo">${[['cart', 'Retailové<br>parky'], ['fuel', 'Čerpací<br>stanice'], ['bag', 'Obchodní<br>centra'], ['park', 'Parkoviště']].map(([i, t]) => `<div>${ic(i)}<span>${t}</span></div>`).join('')}</div></div></div>`;
  return layout({ o, cesta: '/reseni', titulek: 'Naše řešení', popis: 'ELVIOS Indoor a Outdoor: samoobslužné prádelny na klíč pro retailové lokality.', telo, prihlasen: pr, obrazek: 'hero-reseni' });
}

// ── Pro investory (bez výnosů a rezervací) ──────────────────────────────────
function investori(o, pr) {
  const E = [['70', 'poboček ČR (2026)', 's', 22], ['500+', 'Evropa (2028)', '', 42], ['1 500+', 'Evropa (2030)', '', 62], ['3 500+', 'Evropa (2032+)', '', 100]];
  const telo = hero({ foto: 'hero-investori', nad: 'Pro investory', h1: 'Investice do moderní a rostoucí <em>retailové infrastruktury.</em>',
    lead: 'ELVIOS CORP buduje a provozuje síť samoobslužných prádelen na atraktivních retailových lokalitách v Evropě. Spojujeme stabilní poptávku, efektivní provoz a škálovatelný model s jasnou vizí evropské expanze.',
    akce: btn('/registrace', 'Projevte investiční zájem', '', 'arrow') + btn('/vize', 'Představit strategii', 'o', 'play') })
  + pas([['bars', 'Rostoucí trh', 'Evropa +9,7 % ročně (odhad)'], ['coins', 'Efektivní model', 'Nízké provozní náklady'], ['shield', 'Stabilní poptávka', 'Každodenní služba s opakovanou poptávkou.'], ['network', 'Škálovatelný model', 'Rychlá a efektivní expanze napříč Evropou.'], ['leaf', 'Odolný byznys', 'Nízká provozní režie, bez nutnosti stálé obsluhy.']], 'Proč ELVIOS CORP?')
  + `<section><div class="wrap gx" style="--c:1fr 1.25fr 1fr;gap:24px">
<div class="ka"><h2>Jak funguje ekonomika lokality</h2><div class="cara"></div><ul class="fajf">${['Příjmy z každého pracího a sušicího cyklu', 'Provoz 24/7 bez stálé obsluhy', 'Dálkové řízení, monitoring a servis', 'Nájem a energie jako hlavní provozní náklady', 'Výsledky každé lokality pravidelně vyhodnocujeme'].map((x) => `<li>${ic('check')}${x}</li>`).join('')}</ul>
<p class="pozn">Podrobné ekonomické údaje najdete po registraci v investorské zóně, vždy s popisem rizik.</p></div>
<div class="ka" style="background:var(--g);color:#fff"><h2 style="color:#fff">Naše cílové lokality</h2><p style="color:rgba(255,255,255,.85);margin-top:-4px">Zaměřujeme se výhradně na prémiové retailové lokality s vysokým provozem a dlouhodobým potenciálem.</p>
<div class="g2 lokm2" style="gap:12px">${[['lok-benzin', 'fuel', 'Čerpací stanice'], ['lok-retail', 'cart', 'Retailové parky'], ['lok-centrum', 'bag', 'Obchodní centra'], ['lok-parking', 'park', 'Parkoviště']].map(([f, i, n]) => `<div class="lokm"><div class="f" style="background-image:${f === 'lok-benzin' ? `url(${F('pradlomat-pumpa-foto')}),` : ''}url(${F(f)})"></div><div class="t" style="color:var(--ink)">${ic(i)}${n}</div></div>`).join('')}</div></div>
<div class="ka"><h2>Ambiciózní plán expanze</h2><p style="margin-top:-6px">Výstavba silné evropské sítě.</p><div class="cara"></div>
<div class="sloup" style="height:180px">${E.map(([c, , k, h]) => `<div class="${k}" style="height:${h}%"><i>${c}</i></div>`).join('')}</div><div class="osa">${E.map(([, n]) => `<span>${n}</span>`).join('')}</div><p class="pozn">Plán společnosti, ne příslib. Skutečný vývoj se může lišit.</p></div></div></section>
<div class="wrap"><div class="pruh" style="background:#fff;color:var(--ink);box-shadow:var(--sh)"><div class="mapa" style="background-image:url(${F('globus')})"></div><div class="tx" style="border-color:var(--gold2)"><h2 style="color:var(--g)">Staňte se součástí růstu<br><em>moderní evropské sítě prádelen.</em></h2></div>
<div class="cta"><p style="color:var(--ink);border-color:var(--gold2)">Zaregistrujte se a získejte přednostní informace o investičních příležitostech.</p>${btn('/registrace', 'Mám zájem o více informací', 'zl', 'arrow')}</div></div></div>`;
  return layout({ o, cesta: '/investori', titulek: 'Pro investory', popis: 'Informace pro investory ELVIOS CORP a.s. — strategie, lokality a plán expanze.', telo, prihlasen: pr, obrazek: 'hero-investori' });
}

// ── Udržitelnost ────────────────────────────────────────────────────────────
function udrzitelnost(o, pr) {
  const telo = `<div class="hero"><div class="foto" style="background-image:url(${F('hero-udrz')})"></div><div class="wrap"><div class="tx"><div class="nad">ELVIOS CORP</div><h1>Udržitelnost</h1>
<p class="pod">Odpovědný byznys<br>s pozitivním dopadem.</p><p class="lead">Samoobslužné prádelny ELVIOS přinášejí reálný přínos pro životní prostředí, komunity a moderní, udržitelná města.</p>
<div class="akce">${btn('#esg', 'Náš přístup k ESG', '', 'arrow')}${btn('#prinosy', 'Environmentální přínosy', 'o', 'leaf')}</div></div></div></div>
<div id="prinosy"></div>${pas([['drop', 'Úspora vody', 'Až o 40–60 % oproti domácímu praní.'], ['bolt', 'Nižší spotřeba energie', 'Moderní technologie a chytré řízení provozu.'], ['leaf', 'Méně chemie', 'Precizní dávkování detergentů bez plýtvání.'], ['co2', 'Nižší emise', 'Efektivní provoz a možnost zelené energie.'], ['recycle', 'Dlouhá životnost', 'Odolné technologie, možnost repase a recyklace.']], 'Konkrétní přínosy našeho řešení')}
<section><div class="wrap gx" style="--c:1fr 1.15fr 1.15fr;gap:24px">
<div class="ka" style="padding:0;background:center/cover url(${F('buben')});min-height:220px"></div>
<div class="ka"><h2>Měřitelný dopad <small style="font-family:Lato;font-size:15px;font-weight:400;color:var(--ink2)">(na 1 prádelnu ročně)</small></h2><div class="cis c3">
<div>${ic('drop')}<b>až 1 000 000 l</b><span>ušetřené vody</span></div><div>${ic('bolt')}<b>až 40 000 kWh</b><span>nižší spotřeba energie</span></div><div>${ic('co2')}<b>až 15 t CO₂</b><span>méně emisí</span></div></div>
<p class="pozn">Odhad oproti praní v domácnostech při plném vytížení. Skutečné hodnoty závisí na lokalitě a provozu.</p></div>
<div class="ka" style="background:#eef5ef"><h2 style="display:flex;gap:12px;align-items:center">${ic('city')}Podpora moderních měst</h2><ul class="fajf">${['Čistší a udržitelnější retailové lokality', 'Služba s vysokou přidanou hodnotou pro zákazníky', 'Efektivní využití prostoru a infrastruktury', 'Soulad s ESG cíli partnerů i investorů'].map((x) => `<li>${ic('check')}${x}</li>`).join('')}</ul></div></div></section>
<div class="wrap" id="esg"><div class="pruh"><div class="mapa" style="background-image:url(${F('les')})"></div><div class="tx"><h2>Náš závazek</h2><p>Budujeme síť prádelen, která spojuje vysokou výkonnost s odpovědností vůči životnímu prostředí.</p></div>
<div class="bo">${[['leaf', 'Environment (E)'], ['social', 'Social (S)'], ['bank', 'Governance (G)']].map(([i, t]) => `<div>${ic(i)}<span>${t}</span></div>`).join('')}</div></div></div>`;
  return layout({ o, cesta: '/udrzitelnost', titulek: 'Udržitelnost', popis: 'Úspora vody a energie, méně chemie a nižší emise: udržitelnost samoobslužných prádelen ELVIOS.', telo, prihlasen: pr, obrazek: 'hero-udrz' });
}

// ── Média (oznámení + dokumenty) ────────────────────────────────────────────
const seradit = (a) => a.slice().sort((x, y) => String(y.datum).localeCompare(String(x.datum)));
const oznameniHtml = (list) => list.length ? list.map((x) => `<div class="ozn"><div class="d">${datum(x.datum)}</div><h3>${esc(x.nadpis)}</h3>${odst(x.text)}</div>`).join('') : '<p>Zatím nejsou žádná oznámení.</p>';
const dokumentyHtml = (list) => list.length ? list.map((d) => `<a class="dok" href="/soubor/${encodeURIComponent(d.id)}" target="_blank" rel="noopener"><span class="i">${esc(((d.soubor && d.soubor.jmeno) || '').split('.').pop().slice(0, 4).toUpperCase() || 'DOC')}</span><span><b>${esc(d.nazev)}</b><small>${datum(d.datum)}</small></span><span class="p">Otevřít →</span></a>`).join('') : '<p>Zatím nejsou zveřejněné žádné dokumenty.</p>';
function media(o, pr) {
  const sp = o.spolecnost || {};
  const telo = `<section><div class="wrap"><div class="nad">Média</div><h1>Média a dokumenty</h1><p class="lead" style="max-width:720px">Oznámení společnosti, povinně zveřejňované informace a dokumenty ke stažení. Pro dotazy médií pište na ${sp.email ? `<a href="mailto:${esc(sp.email)}">${esc(sp.email)}</a>` : 'náš e-mail'}.</p></div></section>
<section style="padding-top:0"><div class="wrap g2"><div class="ka"><h2 style="display:flex;gap:12px;align-items:center">${ic('news')}Oznámení</h2><div class="cara"></div>${oznameniHtml(seradit(o.oznameni || []))}</div>
<div class="ka"><h2 style="display:flex;gap:12px;align-items:center">${ic('doc')}Dokumenty</h2><div class="cara"></div>${dokumentyHtml(seradit(o.dokumenty || []))}<p style="font-size:14.5px;color:var(--ink2);margin-top:16px">Dokumenty pro akcionáře najdete po přihlášení v <a href="/investor">investorské zóně</a>.</p></div></div></section>`;
  return layout({ o, cesta: '/media', titulek: 'Média', popis: 'Oznámení a dokumenty společnosti ELVIOS CORP a.s.', telo, prihlasen: pr });
}

// ── Kontakt: zájem investovat + nabídka lokality ────────────────────────────
function kontakt(o, pr, zprava) {
  const sp = o.spolecnost || {};
  const telo = `<section style="padding-top:34px"><div class="wrap gx" style="--c:420px 1fr;gap:28px;align-items:start">
<div><div class="nad">Kontakt</div><h1 style="font-size:clamp(34px,4vw,54px)">Spojte se s námi</h1><p class="pod serif" style="color:var(--gold);font-size:26px;line-height:1.2;font-weight:600">Investujte, nebo nám nabídněte vhodnou lokalitu.</p>
<p>Naší strategií je budovat síť samoobslužných prádelen ve velkém a strategicky — prostřednictvím silných partnerství a dlouhodobých lokalit po celé Evropě.</p></div>
<div class="g2"><div class="ka" style="padding:0;min-height:230px;background:#fff;background-image:url(${F('pradlomat-parkoviste-foto')}),url(${F('kiosek-outdoor')});background-size:cover,contain;background-position:center;background-repeat:no-repeat"><span class="btn sm" style="position:absolute;left:14px;bottom:14px;pointer-events:none">${ic('store')}Venkovní prostor (Outdoor)</span></div>
<div class="ka" style="padding:0;min-height:230px;background:center/cover url(${F('kontakt-in')})"><span class="btn sm" style="position:absolute;left:14px;bottom:14px;pointer-events:none">${ic('washer')}Vnitřní prostor (Indoor)</span></div></div></div></section>
<section style="padding-top:0"><div class="wrap gx" style="--c:300px 1fr 1.25fr;gap:24px;align-items:start">
<div>${[['bars', 'Strategická expanze', 'Cíl: stovky lokalit napříč Evropou.'], ['hand', 'Silná partnerství', 'Spolupráce s předními retailovými a palivovými sítěmi.'], ['target', 'Dlouhodobá hodnota', 'Stabilní a rostoucí síť provozoven.']].map(([i, b, s]) => `<div style="display:flex;gap:16px;margin-bottom:26px">${ic(i, 'v')}<div><b class="serif" style="font-size:21px;color:var(--ink)">${b}</b><br>${s}</div></div>`).join('').replace(/class="ico v"/g, 'class="ico" style="width:46px;height:46px;color:var(--gold);stroke-width:1.4"')}
<div style="border-top:1.5px solid var(--gold2);padding-top:20px">${sp.email ? `<a href="mailto:${esc(sp.email)}" style="display:flex;gap:12px;align-items:center;font-size:19px;color:var(--ink);text-decoration:none">${ic('mail')}${esc(sp.email)}</a>` : ''}${sp.telefon ? `<p style="display:flex;gap:12px;align-items:center;font-size:17px">${ic('phone')}${esc(sp.telefon)}</p>` : ''}${socialni(sp, true)}</div></div>
<div class="ka" style="padding:0"><div style="background:var(--g);color:#fff;padding:18px 22px;display:flex;gap:14px;align-items:center;font-size:21px;font-weight:700">${ic('bars')}Mám zájem investovat</div>
<div style="padding:18px 22px 24px"><div class="box2" style="background:#fbf3df">${ic('userplus')}<span>Vytvořte si <b>účet zdarma</b> a získejte přednostní informace o připravované emisi.</span></div>
<form method="get" action="/registrace"><label class="f">Jméno a příjmení *</label><input class="in" name="jmeno" required maxlength="120" placeholder="Zadejte své jméno a příjmení" autocomplete="name">
<label class="f">E-mail *</label><input class="in" type="email" name="email" required maxlength="160" placeholder="Zadejte e-mail" autocomplete="email">
<label class="f">Předpokládaná výše investice (orientačně)</label><select class="in" name="castka"><option value="">Vyberte částku</option>${CASTKY.map((c) => `<option>${c}</option>`).join('')}</select>
<button class="btn" type="submit" style="width:100%;margin-top:20px">${ic('userplus')}Vytvořit účet zdarma${ic('arrow')}</button></form></div></div>
<div class="ka" style="padding:0" id="lokalita"><div style="padding:18px 22px;display:flex;gap:14px;align-items:center;font-size:21px;font-weight:700;border-bottom:1px solid var(--line)">${ic('pin', '')}Nabízím vhodnou lokalitu</div>
<div style="padding:4px 22px 24px">${zprava ? `<div class="msg ${zprava.ok ? 'ok' : 'err'}" style="margin-top:16px">${esc(zprava.text)}</div>` : ''}
<form id="flok" method="post" action="/kontakt/lokalita" novalidate>
<label class="f">Typ prostoru *</label><div class="vol">${[['venkovni', 'store', 'Venkovní'], ['vnitrni', 'washer', 'Vnitřní'], ['oboji', 'layers', 'Obojí']].map(([v, i, n], k) => `<label><input type="radio" name="typ_prostoru" value="${v}"${k ? '' : ' checked'}>${ic(i)}${n}</label>`).join('')}</div>
<div class="g2" style="gap:14px"><div><label class="f">Typ nabídky *</label><div class="vol">${[['prodej', 'Prodej'], ['pronajem', 'Pronájem']].map(([v, n], k) => `<label><input type="radio" name="typ_nabidky" value="${v}"${k ? '' : ' checked'}>${n}</label>`).join('')}</div></div>
<div><label class="f">Počet míst k dispozici *</label><select class="in" name="pocet_mist" required><option value="">Vyberte počet</option><option>1</option><option>2–3</option><option>4–10</option><option>více než 10</option></select></div></div>
<div class="g2" style="gap:14px"><div><label class="f">Adresa lokality *</label><input class="in" name="adresa" required maxlength="300" placeholder="Ulice, město, PSČ, stát"></div>
<div><label class="f">Požadovaná cena / nájem *</label><input class="in" name="cena" required maxlength="120" placeholder="Zadejte částku (Kč / EUR)"></div></div>
<div class="g2" style="gap:14px"><div><label class="f">Vaše jméno *</label><input class="in" name="jmeno" required maxlength="120" autocomplete="name"></div><div><label class="f">E-mail *</label><input class="in" type="email" name="email" required maxlength="160" autocomplete="email"></div></div>
<label class="f">Telefon <small>(nepovinné)</small></label><input class="in" name="telefon" maxlength="40" autocomplete="tel">
<label class="f">Fotky lokality <small>(max. 6 fotek, JPG/PNG)</small></label><div class="drop" id="drop">${ic('image')}<span>Přetáhněte sem fotky nebo klikněte pro nahrání</span></div><input type="file" id="foto" accept="image/jpeg,image/png,image/webp" multiple hidden><div class="nahl" id="nahl"></div>
<label class="chk"><input type="checkbox" name="souhlas" value="1" required><span>Souhlasím se zpracováním údajů pro vyřízení nabídky podle <a href="/zasady" target="_blank">zásad ochrany osobních údajů</a>. *</span></label>
<input type="text" name="web" tabindex="-1" autocomplete="off" style="position:absolute;left:-5000px" aria-hidden="true">
<div class="msg err" id="ferr" hidden></div><button class="btn zl" type="submit" style="width:100%;font-size:17px">Odeslat nabídku lokality${ic('arrow')}</button></form></div></div></div></section>
<section style="padding-top:10px"><div class="wrap"><div class="pruh"><div class="mapa" style="background-image:url(${F('mapa')})"></div><div class="tx"><div class="nad" style="color:#fff">Naše strategie</div><h2>Budovat <em>ve velkém a strategicky.</em></h2></div>
<div class="bo">${[['layers', 'Škálovatelná síť'], ['pin', 'Strategické lokality'], ['bars', 'Dlouhodobý růst']].map(([i, t]) => `<div>${ic(i)}<span>${t}</span></div>`).join('')}</div></div></div></section>
<script>${KONTAKT_JS}</script>`;
  return layout({ o, cesta: '/kontakt', titulek: 'Kontakt', popis: 'Investujte do ELVIOS CORP, nebo nám nabídněte vhodnou lokalitu pro samoobslužnou prádelnu.', telo, prihlasen: pr });
}
const CASTKY = ['do 100 000 Kč', '100 000 – 500 000 Kč', '500 000 – 1 000 000 Kč', '1 – 5 mil. Kč', 'více než 5 mil. Kč'];
// Fotky se v prohlížeči zmenší (max 1600 px, JPEG) a pošlou spolu s formulářem jako JSON.
const KONTAKT_JS = `(function(){var f=document.getElementById('flok');if(!f)return;var fotky=[],d=document.getElementById('drop'),inp=document.getElementById('foto'),nahl=document.getElementById('nahl'),err=document.getElementById('ferr');
function kresli(){nahl.innerHTML='';fotky.forEach(function(x,i){var e=document.createElement('div');e.style.backgroundImage='url('+x.data+')';var b=document.createElement('button');b.type='button';b.textContent='×';b.onclick=function(){fotky.splice(i,1);kresli()};e.appendChild(b);nahl.appendChild(e)})}
function pridej(files){Array.prototype.slice.call(files).forEach(function(file){if(fotky.length>=6||!/^image\\//.test(file.type))return;var r=new FileReader();r.onload=function(){var im=new Image();im.onload=function(){var m=1600,w=im.width,h=im.height,s=Math.min(1,m/Math.max(w,h));var c=document.createElement('canvas');c.width=Math.round(w*s);c.height=Math.round(h*s);c.getContext('2d').drawImage(im,0,0,c.width,c.height);if(fotky.length<6){fotky.push({jmeno:file.name,data:c.toDataURL('image/jpeg',.82)});kresli()}};im.src=r.result};r.readAsDataURL(file)})}
d.onclick=function(){inp.click()};inp.onchange=function(){pridej(inp.files);inp.value=''};
['dragenter','dragover'].forEach(function(t){d.addEventListener(t,function(e){e.preventDefault();d.classList.add('over')})});['dragleave','drop'].forEach(function(t){d.addEventListener(t,function(e){e.preventDefault();d.classList.remove('over')})});d.addEventListener('drop',function(e){pridej(e.dataTransfer.files)});
f.addEventListener('submit',function(e){e.preventDefault();err.hidden=true;if(!f.checkValidity()){f.reportValidity();return}
var o={};new FormData(f).forEach(function(v,k){o[k]=v});o.fotky=fotky;var b=f.querySelector('button[type=submit]');b.disabled=true;b.style.opacity=.6;
fetch('/kontakt/lokalita',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)}).then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})}).then(function(x){if(x.ok){location.href='/kontakt?ok=1#lokalita'}else{throw new Error(x.j.error||'Odeslání se nepodařilo.')}}).catch(function(e){err.textContent=e.message;err.hidden=false;b.disabled=false;b.style.opacity=1})})})();`;

// ── Registrace / přihlášení do investorské zóny ─────────────────────────────
function registrace(o, pr, { zprava, data } = {}) {
  const v = data || {};
  const telo = `<section class="reg" style="padding:0;background:linear-gradient(90deg,var(--g3) 0%,var(--g) 50%,var(--iv) 50%)"><div class="wrap gx" style="--c:1fr 1fr;gap:0;align-items:stretch">
<div style="position:relative;color:#fff;padding:54px 40px 54px 0;overflow:hidden"><div style="position:absolute;inset:0 -28px 0 40%;background:center/cover url(${F('registrace')});-webkit-mask-image:linear-gradient(90deg,transparent,#000 45%);mask-image:linear-gradient(90deg,transparent,#000 45%);opacity:.9"></div>
<div style="position:relative;max-width:470px"><div class="nad" style="color:#fff">Registrace investora</div><h1 style="color:#fff">Staňte se součástí <em>ELVIOS CORP</em></h1>
<p style="font-size:19px;color:rgba(255,255,255,.88)">Založte si účet a získejte přednostní informace o připravované emisi akcií a o budování evropské sítě samoobslužných prádelen.</p>
${[['pie', 'Transparentní informace', 'Strategie, výsledky a dokumenty na jednom místě.'], ['bars', 'Podíl na růstu', 'Informace o vývoji sítě a hodnoty společnosti.'], ['layers', 'Přednostní informace o emisi', 'Dozvíte se o emisi dřív než veřejnost.']].map(([i, b, s], k) => `<div style="display:flex;gap:16px;align-items:center;margin:${k ? 18 : 26}px 0 0;${k ? '' : 'border:1.5px solid var(--gold2);border-radius:14px;padding:14px 16px;background:rgba(7,42,30,.55)'}">${ic(i).replace('class="ico"', 'class="ico" style="width:44px;height:44px;color:var(--gold2);stroke-width:1.4"')}<div><b style="font-size:19px;color:${k ? '#fff' : 'var(--gold2)'}">${b}</b><br><span style="color:rgba(255,255,255,.82)">${s}</span></div></div>`).join('')}</div></div>
<div style="padding:40px 0 40px 34px"><div class="ka" style="padding:30px 30px 26px">
<div style="display:flex;gap:16px;align-items:center;margin-bottom:6px"><span style="width:60px;height:60px;border-radius:12px;background:var(--g);display:grid;place-items:center;color:#fff;flex:0 0 auto">${ic('users').replace('class="ico"', 'class="ico" style="width:34px;height:34px"')}</span><div><h2 style="margin:0">Registrace investora</h2><span style="color:var(--ink2)">Účet je zdarma a k ničemu vás nezavazuje.</span></div></div>
<div style="display:flex;justify-content:space-between;margin:20px 0 6px;font-size:14px;text-align:center;color:var(--ink2)">${['Registrace účtu', 'Ověření e-mailu', 'Přístup do investorské zóny'].map((t, i) => `<div style="flex:1"><div style="width:34px;height:34px;border-radius:50%;margin:0 auto 6px;display:grid;place-items:center;font-weight:700;${i ? 'border:1.5px solid #cfc6af;color:var(--ink2)' : 'background:var(--g);color:#fff'}">${i + 1}</div>${t}</div>`).join('')}</div>
${zprava ? `<div class="msg ${zprava.ok ? 'ok' : 'err'}">${esc(zprava.text)}</div>` : ''}
${zprava && zprava.ok ? `<p>Zkontrolujte svou e-mailovou schránku (i složku Hromadné / Spam). Odkaz platí 24 hodin.</p>` : `<form method="post" action="/registrace" autocomplete="on">
<div class="g2" style="gap:14px"><div><label class="f">Jméno *</label><div class="ini">${ic('user')}<input class="in" name="jmeno" required maxlength="60" value="${esc(v.jmeno)}" placeholder="Zadejte své jméno" autocomplete="given-name"></div></div>
<div><label class="f">Příjmení *</label><div class="ini">${ic('user')}<input class="in" name="prijmeni" required maxlength="80" value="${esc(v.prijmeni)}" placeholder="Zadejte své příjmení" autocomplete="family-name"></div></div></div>
<label class="f">E-mail *</label><div class="ini">${ic('mail')}<input class="in" type="email" name="email" required maxlength="160" value="${esc(v.email)}" placeholder="Zadejte e-mail" autocomplete="email"></div>
<div class="g2" style="gap:14px"><div><label class="f">Heslo *</label><div class="ini">${ic('lock')}<input class="in" type="password" name="heslo" required minlength="8" maxlength="200" placeholder="Min. 8 znaků" autocomplete="new-password"><button type="button" class="oko" aria-label="Zobrazit heslo" onclick="var i=this.previousElementSibling;i.type=i.type==='password'?'text':'password'">${ic('eye')}</button></div></div>
<div><label class="f">Potvrzení hesla *</label><div class="ini">${ic('lock')}<input class="in" type="password" name="heslo2" required minlength="8" maxlength="200" placeholder="Zadejte heslo znovu" autocomplete="new-password"><button type="button" class="oko" aria-label="Zobrazit heslo" onclick="var i=this.previousElementSibling;i.type=i.type==='password'?'text':'password'">${ic('eye')}</button></div></div></div>
<input type="hidden" name="castka" value="${esc(v.castka)}"><input type="text" name="web" tabindex="-1" autocomplete="off" style="position:absolute;left:-5000px" aria-hidden="true">
<label class="chk"><input type="checkbox" name="souhlas" value="1" required><span>Seznámil(a) jsem se se <a href="/zasady" target="_blank">zásadami ochrany osobních údajů</a> a beru na vědomí, že registrace je bezplatná a nezávazná. *</span></label>
<label class="chk"><input type="checkbox" name="info" value="1"${v.info === '1' ? ' checked' : ''}><span><b>Nepovinné:</b> Souhlasím se zasíláním obchodních a informačních sdělení společnosti ELVIOS CORP a.s. e-mailem. Souhlas mohu kdykoli odvolat.</span></label>
<button class="btn zl" type="submit" style="width:100%;font-size:18px;padding:16px">${ic('users')}Vytvořit účet${ic('arrow')}</button></form>`}
<div class="box2" style="margin-top:18px">${ic('info')}<span><b>Registrace je zdarma a nezavazuje vás k nákupu akcií.</b><br>Informace v investorské zóně nejsou nabídkou cenných papírů. Podmínky případné emise budou zveřejněny v souladu s právními předpisy.</span></div>
<p style="text-align:center;margin:18px 0 0">Už máte účet? <a href="/investor"><b>Přihlaste se</b></a></p></div></div></div></section>`;
  return layout({ o, cesta: '/registrace', titulek: 'Registrace investora', popis: 'Založte si zdarma účet v investorské zóně ELVIOS CORP.', telo, prihlasen: pr });
}

function prihlaseniZona(o, { zprava, email, rezim } = {}) {
  const telo = `<section class="reg" style="padding:0;background:linear-gradient(90deg,var(--g3) 0%,var(--g) 50%,var(--iv) 50%)"><div class="wrap gx" style="--c:1fr 1fr;align-items:stretch">
<div style="position:relative;color:#fff;padding:60px 40px 60px 0;overflow:hidden;min-height:520px"><div style="position:absolute;inset:0 -28px 0 30%;background:center/cover url(${F('registrace')});-webkit-mask-image:linear-gradient(90deg,transparent,#000 50%);mask-image:linear-gradient(90deg,transparent,#000 50%);opacity:.9"></div>
<div style="position:relative;max-width:440px"><div class="nad" style="color:#fff">Investorská zóna</div><h1 style="color:#fff">Vítejte zpět v <em>ELVIOS CORP</em></h1><p style="font-size:18px;color:rgba(255,255,255,.88)">Registrovaní zájemci se přihlásí e-mailem a heslem. Akcionáři se přihlašují odkazem, který jim pošleme e-mailem.</p></div></div>
<div style="padding:44px 0 44px 34px"><div class="ka" style="padding:30px">
<h2>Přihlášení</h2><div class="cara"></div>${zprava ? `<div class="msg ${zprava.ok ? 'ok' : 'err'}">${esc(zprava.text)}</div>` : ''}
${rezim === 'zapomenute' ? `<p>Zadejte e-mail, se kterým jste se registrovali. Pošleme vám odkaz pro nastavení nového hesla.</p><form method="post" action="/investor/zapomenute"><label class="f">E-mail</label><div class="ini">${ic('mail')}<input class="in" type="email" name="email" required maxlength="160" value="${esc(email)}" autocomplete="email"></div><button class="btn" type="submit" style="width:100%;margin-top:18px">Poslat odkaz</button></form><p style="margin-top:16px"><a href="/investor">← Zpět na přihlášení</a></p>` : `
<form method="post" action="/investor/prihlaseni"><label class="f">E-mail</label><div class="ini">${ic('mail')}<input class="in" type="email" name="email" required maxlength="160" value="${esc(email)}" autocomplete="email"></div>
<label class="f">Heslo</label><div class="ini">${ic('lock')}<input class="in" type="password" name="heslo" required maxlength="200" autocomplete="current-password"><button type="button" class="oko" aria-label="Zobrazit heslo" onclick="var i=this.previousElementSibling;i.type=i.type==='password'?'text':'password'">${ic('eye')}</button></div>
<button class="btn" type="submit" style="width:100%;margin-top:20px">${ic('lock')}Přihlásit se</button></form>
<p style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;margin:16px 0 0;font-size:15px"><a href="/investor?zapomenute=1">Zapomněli jste heslo?</a><a href="/registrace"><b>Vytvořit účet zdarma</b></a></p>
<div style="border-top:1px solid var(--line);margin-top:24px;padding-top:20px"><b>Jste akcionář?</b><p style="margin:4px 0 12px;color:var(--ink2);font-size:15px">Přihlaste se odkazem do e-mailu, který máte evidovaný u společnosti.</p>
<form method="post" action="/akcionar/prihlaseni" style="display:flex;gap:10px;flex-wrap:wrap"><input class="in" style="flex:1;min-width:200px" type="email" name="email" required placeholder="E-mail akcionáře" autocomplete="email"><button class="btn o" type="submit">Poslat odkaz</button></form></div>`}
</div></div></div></section>`;
  return layout({ o, cesta: '/investor', titulek: 'Investorská zóna', popis: 'Přihlášení do investorské zóny ELVIOS CORP.', telo });
}
function noveHeslo(o, t, zprava) {
  const telo = `<section><div class="wrap" style="max-width:560px"><div class="ka"><h2>Nastavení nového hesla</h2><div class="cara"></div>${zprava ? `<div class="msg ${zprava.ok ? 'ok' : 'err'}">${esc(zprava.text)}</div>` : ''}
<form method="post" action="/investor/nove-heslo"><input type="hidden" name="t" value="${esc(t)}"><label class="f">Nové heslo</label><input class="in" type="password" name="heslo" required minlength="8" maxlength="200" autocomplete="new-password"><label class="f">Potvrzení hesla</label><input class="in" type="password" name="heslo2" required minlength="8" maxlength="200" autocomplete="new-password">
<button class="btn" type="submit" style="width:100%;margin-top:20px">Uložit heslo</button></form></div></div></section>`;
  return layout({ o, cesta: '/investor', titulek: 'Nové heslo', telo });
}

// Stará přihlašovací stránka akcionáře (odkazem) → teď je součástí /investor
const prihlaseni = (o, zprava) => prihlaseniZona(o, { zprava });
const chyba = (o, nadpis, text) => layout({ o, titulek: nadpis, telo: `<section><div class="wrap" style="min-height:40vh"><h1>${esc(nadpis)}</h1><p class="lead">${esc(text)}</p>${btn('/', 'Na úvod', '', 'arrow')}</div></section>` });

// Zásady ochrany osobních údajů a cookies (jen nezbytné cookies → bez lišty)
function zasady(o, pr) {
  const ZS = require('./zasady'), sp = (o && o.spolecnost) || {};
  const obsah = ZS.zasadyHtml({ lang: 'cs', web: 'www.elvios-corp.com',
    spravce: { nazev: sp.nazev || 'Elvios Corp a.s.', ico: sp.ico || '29791391', adresa: sp.sidlo || '', email: sp.email || 'info@elvios-corp.com' },
    zpracovani: [
      { ucel: { cs: 'Registrace zájemce a investorská zóna', en: 'Investor registration and investor area' }, udaje: { cs: 'jméno, příjmení, e-mail, otisk hesla (heslo samotné neukládáme), orientační výše investice, nezávazná rezervace, záznamy o přihlášení', en: 'name, e-mail, password hash, indicative investment amount, non-binding reservation, login records' }, zaklad: 'smlouva', doba: { cs: 'do zrušení účtu, nejdéle 3 roky od posledního přihlášení', en: 'until the account is deleted, at most 3 years after last login' } },
      { ucel: { cs: 'Zasílání informací o připravované emisi a vývoji společnosti', en: 'Information about the planned share issue and company news' }, udaje: { cs: 'jméno, e-mail', en: 'name, e-mail' }, zaklad: 'souhlas', doba: { cs: 'do odvolání souhlasu', en: 'until consent is withdrawn' } },
      { ucel: { cs: 'Vyřízení nabídky lokality', en: 'Handling a location offer' }, udaje: { cs: 'jméno, e-mail, telefon, adresa a fotky lokality, požadovaná cena', en: 'name, e-mail, phone, address and photos of the location, price' }, zaklad: 'smlouva', doba: { cs: 'po dobu jednání, nejdéle 2 roky', en: 'during negotiations, at most 2 years' } },
      { ucel: { cs: 'Evidence akcionářů a přístup do prostředí pro akcionáře', en: 'Shareholder records and access to the shareholder area' }, udaje: { cs: 'jméno / firma, e-mail, telefon, počet a druh akcií, datum a výše investice, záznamy o přihlášení', en: 'name / company, e-mail, phone, number and type of shares, investment date and amount, login records' }, zaklad: 'zakon', doba: { cs: 'po dobu trvání akcionářství a dále podle zákona', en: 'while you are a shareholder and as required by law' } },
      { ucel: { cs: 'Technický provoz a zabezpečení webu', en: 'Operation and security of the website' }, udaje: { cs: 'IP adresa a technické údaje prohlížeče v záznamech serveru', en: 'IP address and browser data in server logs' }, zaklad: 'zajem', doba: { cs: 'nejvýše 30 dní', en: 'up to 30 days' } }],
    cookies: [{ nazev: 'elv_akc', kat: 'nez', ucel: { cs: 'Přihlášení akcionáře. Vzniká, jen když se přihlásíte.', en: 'Shareholder login. Set only when you log in.' }, doba: { cs: '30 dní', en: '30 days' } },
      { nazev: 'elv_zaj', kat: 'nez', ucel: { cs: 'Přihlášení do investorské zóny. Vzniká, jen když se přihlásíte.', en: 'Investor area login. Set only when you log in.' }, doba: { cs: '30 dní', en: '30 days' } }],
    prijemci: [ZS.PRIJEMCI.railway, ZS.PRIJEMCI.holyos, ZS.PRIJEMCI.ses, ZS.PRIJEMCI.ms] });
  return layout({ o, cesta: '/zasady', titulek: 'Ochrana osobních údajů a cookies', popis: 'Jak Elvios Corp a.s. zachází s osobními údaji a cookies.', prihlasen: pr,
    telo: `<section><div class="wrap"><style>${ZS.ZASADY_CSS}</style>${obsah}</div></section>` });
}

module.exports = { hero: (o) => hero(o), btn, MENU, OR_URL, domu, oSpolecnosti, vize, procPradelny, reseni, investori, udrzitelnost, media, kontakt, registrace, prihlaseniZona, noveHeslo, prihlaseni, chyba, zasady,
  layout, ic, IC, esc, odst, datum, F, CASTKY, socialni, CSS, oznameniHtml, dokumentyHtml, seradit };
