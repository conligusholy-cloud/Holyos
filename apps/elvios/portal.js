// Elvios Corp a.s. — akcionářský účet (po přihlášení). Levé menu, přehled s kartami, graf hodnoty,
// dividendy, valné hromady, emise, dokumenty, profil a bezpečnost. Data posílá HolyOS (/akcionar/:sid).
'use strict';
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const odst = (t) => esc(t).split(/\n{2,}/).map((p) => '<p>' + p.replace(/\n/g, '<br>') + '</p>').join('');
const kc = (n) => Math.round(Number(n) || 0).toLocaleString('cs-CZ').replace(/\s/g, ' ') + ' Kč';
const kcPresne = (n) => (Number(n) || 0).toLocaleString('cs-CZ', { minimumFractionDigits: 0, maximumFractionDigits: 2 }).replace(/\s/g, ' ') + ' Kč';
const ks = (n) => (Number(n) || 0).toLocaleString('cs-CZ').replace(/\s/g, ' ') + ' ks';
const proc = (n, d = 2) => (Number(n) || 0).toLocaleString('cs-CZ', { minimumFractionDigits: d, maximumFractionDigits: d }) + ' %';
const datum = (d) => { if (!d) return ''; const x = new Date(d); return isNaN(x) ? esc(d) : x.toLocaleDateString('cs-CZ', { day: '2-digit', month: '2-digit', year: 'numeric' }).replace(/\s/g, ' '); };
const kvartal = (d) => { const x = new Date(d); return isNaN(x) ? '' : ['I', 'II', 'III', 'IV'][Math.floor(x.getMonth() / 3)] + '/' + x.getFullYear(); };
const kb = (n) => (n > 1048576 ? (n / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round((n || 0) / 1024)) + ' kB');
const dnes = () => new Date().toISOString().slice(0, 10);

// ── výpočty ──────────────────────────────────────────────────────────────
function spocti(d) {
  const a = d.akcionar || {}, ak = d.akcie || {};
  const A = +a.akcie_a || 0, B = +a.akcie_b || 0;
  const hodnota = B * (+ak.cena_b || 0) + A * (+ak.cena_a || 0);
  const vstup = +a.vstup_hodnota || 0;
  const zmena = vstup > 0 ? (hodnota - vstup) / vstup * 100 : null;
  // Podíl na zisku: 90 % zisku připadá akciím B, 10 % akciím A (nastavení podil_b / podil_a), uvnitř třídy podle počtu akcií
  const pB = ak.podil_b == null ? 90 : +ak.podil_b, pA = ak.podil_a == null ? 10 : +ak.podil_a;
  const podilB = (+ak.celkem_b || 0) > 0 ? B / ak.celkem_b * pB : 0, podilA = (+ak.celkem_a || 0) > 0 ? A / ak.celkem_a * pA : 0;
  const podil = podilA + podilB;
  const od = a.vstup_datum || '';
  const divs = (d.dividendy || []).slice().sort((x, y) => String(y.datum || y.obdobi).localeCompare(String(x.datum || x.obdobi)));
  const vyplacene = divs.filter((x) => x.stav === 'vyplaceno' && (!od || !x.datum || x.datum >= od));
  const dividendyCelkem = vyplacene.reduce((s, x) => s + (+x.na_akcii || 0) * B + (+x.na_akcii_a || 0) * A, 0);
  // vývoj hodnoty: body ocenění od vstupu + dnešek
  const body = [];
  if (od && vstup > 0) body.push({ datum: od, hodnota: vstup });
  (d.vyvoj_ceny || []).forEach((x) => { if (!od || x.datum > od) body.push({ datum: x.datum, hodnota: B * x.cena_b + A * (x.cena_a || +ak.cena_a || 0) }); });
  if (!body.length || body[body.length - 1].hodnota !== hodnota) body.push({ datum: dnes(), hodnota });
  return { A, B, hodnota, vstup, zmena, podil, podilA, podilB, pA, pB, divs, vyplacene, dividendyCelkem, body, ak };
}

// ── graf (SVG) ───────────────────────────────────────────────────────────
function graf(body, id) {
  if (body.length < 2) return `<div class="g-prazdny" data-g="${id}">Vývoj se zobrazí, jakmile budou k dispozici další ocenění akcií.</div>`;
  const W = 640, H = 230, L = 86, R = 18, T = 20, Bm = 32;
  const t = body.map((p) => new Date(p.datum).getTime()), v = body.map((p) => p.hodnota);
  const t0 = Math.min(...t), t1 = Math.max(...t) || t0 + 1;
  let v0 = Math.min(...v), v1 = Math.max(...v); const pad = (v1 - v0) * 0.15 || v1 * 0.1 || 1; v0 = Math.max(0, v0 - pad); v1 += pad;
  const x = (i) => L + (t1 === t0 ? 0 : (t[i] - t0) / (t1 - t0)) * (W - L - R), y = (val) => T + (1 - (val - v0) / (v1 - v0)) * (H - T - Bm);
  const pts = body.map((p, i) => [x(i), y(p.hodnota)]);
  const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  const area = line + ` L${pts[pts.length - 1][0].toFixed(1)} ${H - Bm} L${pts[0][0].toFixed(1)} ${H - Bm} Z`;
  let osa = ''; for (let k = 0; k <= 4; k++) { const val = v0 + (v1 - v0) * k / 4, yy = y(val); osa += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" class="mr"/><text x="${L - 8}" y="${yy + 4}" text-anchor="end">${esc(kc(val))}</text>`; }
  const step = Math.max(1, Math.ceil(body.length / 6));
  const xl = body.map((p, i) => (i % step === 0 || i === body.length - 1) ? `<text x="${pts[i][0]}" y="${H - 10}" text-anchor="middle">${kvartal(p.datum)}</text>` : '').join('');
  const last = pts[pts.length - 1];
  return `<svg viewBox="0 0 ${W} ${H}" class="graf" data-g="${id}" role="img" aria-label="Vývoj hodnoty investice">
<defs><linearGradient id="gr${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0b6b4f" stop-opacity=".32"/><stop offset="1" stop-color="#0b6b4f" stop-opacity="0"/></linearGradient></defs>
<g class="osa">${osa}${xl}</g><path d="${area}" fill="url(#gr${id})"/><path d="${line}" fill="none" stroke="#003D29" stroke-width="2.5"/>
${pts.map((p, i) => `<circle cx="${p[0]}" cy="${p[1]}" r="${i === pts.length - 1 ? 5.5 : 4}" fill="#fff" stroke="#003D29" stroke-width="2"><title>${esc(datum(body[i].datum) + ': ' + kc(body[i].hodnota))}</title></circle>`).join('')}
<g transform="translate(${Math.min(last[0] - 66, W - R - 132)},${Math.max(4, last[1] - 38)})"><rect width="132" height="26" rx="6" fill="#fff" stroke="#e7e1d2"/><text x="66" y="17" text-anchor="middle" class="tt">${esc(kc(body[body.length - 1].hodnota))}</text></g>
</svg>`;
}

// ── ikony ────────────────────────────────────────────────────────────────
const I = {
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  akcie: '<path d="M4 20V10M9 20V4M14 20v-8M19 20V7"/>',
  div: '<ellipse cx="9" cy="6" rx="6" ry="2.5"/><path d="M3 6v4c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V6M3 10v4c0 1.4 2.7 2.5 6 2.5M15 12.5c3.3 0 6 1.1 6 2.5v3c0 1.4-2.7 2.5-6 2.5s-6-1.1-6-2.5"/>',
  emise: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
  vh: '<circle cx="8" cy="8" r="3"/><circle cx="16" cy="8" r="3"/><path d="M2 20c0-3 2.7-5 6-5s6 2 6 5M14 15.5c.6-.3 1.3-.5 2-.5 3.3 0 6 2 6 5"/>',
  dok: '<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5M9 13h7M9 17h7"/>',
  prof: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/>',
  bezp: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
  zvon: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  zamek: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  vrstvy: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 12l9 5 9-5M3 16l9 5 9-5"/>',
  kufr: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5h6v2M3 12h18"/>',
  kolac: '<path d="M12 3a9 9 0 1 0 9 9h-9z"/><path d="M14 3.2A9 9 0 0 1 20.8 10H14z"/>',
  sluch: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="13" width="4" height="6" rx="1.5"/><rect x="17" y="13" width="4" height="6" rx="1.5"/><path d="M19 19a3 3 0 0 1-3 3h-3"/>',
  sipka: '<path d="M9 6l6 6-6 6"/>',
  stah: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  odhl: '<path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  dolu: '<path d="M6 9l6 6 6-6"/>',
  trh: '<path d="M7 7h11l-3-3M17 17H6l3 3"/>',
  trend: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5 5.5-5.5"/>',
  mapa: '<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
  kal: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  stanek: '<path d="M3 9l2-5h14l2 5M3 9h18v11H3zM3 9c0 1.7 1.3 3 3 3s3-1.3 3-3c0 1.7 1.3 3 3 3s3-1.3 3-3c0 1.7 1.3 3 3 3s3-1.3 3-3"/>',
  pracka: '<rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="13" r="4.5"/><path d="M7 6.5h3"/>',
  pin: '<path d="M12 14s-5-4.3-5-7.7a5 5 0 0 1 10 0c0 3.4-5 7.7-5 7.7z"/><path d="M3 17l9 4 9-4-9-4z"/>',
  banka: '<path d="M3 9l9-5 9 5M5 9v9M9.5 9v9M14.5 9v9M19 9v9M3 20h18"/>',
  globus: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/>',
};
const ic = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${I[n]}</svg>`;

const CSS = `
:root{--g:#003D29;--g2:#00543a;--g3:#002a1c;--gold:#B49A50;--gold2:#cdb575;--iv:#FAF6ED;--ink:#10241c;--ink2:#5b6b63;--line:#ebe5d6;--bg:#f6f4ee}
*{box-sizing:border-box}body{margin:0;font-family:Lato,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg);font-size:15px;line-height:1.5}
a{color:var(--g)}h1,h2,h3{font-family:Montserrat,system-ui,sans-serif;margin:0;color:var(--g)}
.ic{width:22px;height:22px;flex:0 0 auto}
.app{display:grid;grid-template-columns:270px 1fr;min-height:100vh}
.side{background:linear-gradient(180deg,var(--g) 0%,var(--g3) 100%);color:var(--iv);display:flex;flex-direction:column;padding:26px 16px 18px;position:sticky;top:0;height:100vh;overflow:auto}
.side .logo{display:block;text-align:center;text-decoration:none;margin-bottom:28px}
.mk{display:inline-flex;align-items:center;font-family:Montserrat,sans-serif;font-weight:800;font-size:44px;line-height:1;letter-spacing:0}.mk i{font-style:normal;color:var(--iv)}.mk b{display:inline-block;width:.055em;min-width:2px;height:.78em;background:var(--gold);margin:0 .1em}.mk em{font-style:normal;color:var(--gold);background:linear-gradient(180deg,#D9C07A 15%,#9A7E36 85%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.wm{display:block;font-family:Montserrat,sans-serif;font-weight:600;font-size:13px;letter-spacing:.45em;margin-right:-.45em;color:var(--iv);margin-top:8px}
.nav a{display:flex;align-items:center;gap:14px;padding:12px 16px;border-radius:10px;color:rgba(250,246,237,.88);text-decoration:none;font-size:16px;margin-bottom:4px}
.nav a:hover{background:rgba(255,255,255,.06)}
.nav a.on{background:linear-gradient(135deg,#c9ae62,var(--gold));color:#fff;font-weight:700;box-shadow:0 6px 18px rgba(0,0,0,.18)}
.nav hr{border:0;border-top:1px solid rgba(180,154,80,.35);margin:16px 12px}
.pod{margin-top:auto;border:1px solid rgba(180,154,80,.45);border-radius:12px;padding:14px;font-size:13.5px;line-height:1.6;display:flex;gap:10px;background:rgba(255,255,255,.03)}
.pod .ic{color:var(--gold2)}.pod a{color:var(--iv);text-decoration:none}.pod b{display:block;font-weight:600}
.main{min-width:0}
.top{display:flex;align-items:center;gap:14px;padding:14px 30px;background:#fff;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:20}
.top .t1{font-family:Montserrat,sans-serif;font-size:20px;font-weight:600;color:var(--ink)}.top .t2{font-size:13px;color:var(--ink2);letter-spacing:.02em}
.top .ic.z{color:var(--gold);width:28px;height:28px}
.top .r{margin-left:auto;display:flex;align-items:center;gap:18px}
.bell{position:relative;color:var(--ink2);display:flex}.bell .n{position:absolute;top:-6px;right:-7px;background:var(--gold);color:#fff;font-size:11px;font-weight:700;border-radius:999px;min-width:18px;height:18px;display:grid;place-items:center;padding:0 4px}
.usr{position:relative}.usr summary{list-style:none;display:flex;align-items:center;gap:10px;cursor:pointer;border-left:1px solid var(--line);padding-left:18px}.usr summary::-webkit-details-marker{display:none}
.usr .av{width:38px;height:38px;border-radius:50%;border:1.5px solid var(--ink2);display:grid;place-items:center;color:var(--ink2)}.usr b{display:block;font-family:Montserrat,sans-serif;font-size:15px}.usr small{color:var(--ink2)}
.usr .menu{position:absolute;right:0;top:48px;background:#fff;border:1px solid var(--line);border-radius:10px;box-shadow:0 12px 30px rgba(0,0,0,.1);min-width:200px;padding:6px;z-index:30}
.usr .menu a{display:flex;gap:10px;align-items:center;padding:9px 12px;border-radius:8px;text-decoration:none;color:var(--ink)}.usr .menu a:hover{background:var(--bg)}
.burger{display:none;background:none;border:0;color:var(--g);padding:4px}
.obsah{padding:24px 30px 40px}
.hero{position:relative;border-radius:16px;overflow:hidden;background:#fff;min-height:220px;display:flex;align-items:center;margin:-24px -30px 24px;border-radius:0;border-bottom:1px solid var(--line)}
.hero .foto{position:absolute;right:0;top:0;bottom:0;width:52%;background:url(/img/hero.jpg) center 35%/cover}
.hero .foto:before{content:"";position:absolute;inset:0;background:linear-gradient(100deg,#fff 0%,rgba(255,255,255,.85) 12%,rgba(255,255,255,0) 40%)}
.hero .foto:after{content:"";position:absolute;left:4%;top:-10%;bottom:-10%;width:3px;background:linear-gradient(180deg,transparent,var(--gold),transparent);transform:skewX(-22deg)}
.hero .tx{position:relative;padding:34px 40px;max-width:640px}
.hero h1{font-size:clamp(24px,2.6vw,34px);font-weight:700;color:var(--ink);line-height:1.2}.hero h1 span{color:var(--gold);display:block}
.hero p{color:var(--ink2);margin:12px 0 0;font-size:16px}
.karty{display:grid;grid-template-columns:repeat(4,1fr);gap:18px;margin-bottom:20px}
.k{background:#fff;border:1px solid var(--line);border-radius:14px;padding:20px;display:flex;gap:16px;box-shadow:0 2px 10px rgba(0,61,41,.04)}
.k .ic{width:38px;height:38px;color:var(--gold);stroke-width:1.4}
.k .l{font-size:14px;color:var(--ink2)}.k .v{font-family:Montserrat,sans-serif;font-weight:700;font-size:28px;color:var(--g);line-height:1.2;margin:4px 0;white-space:nowrap}.k .s{font-size:13.5px;color:var(--ink2)}.k .s.up{color:#1a7f4b}.k .s.dn{color:#b4412b}
.mriz{display:grid;grid-template-columns:1.45fr 1fr 1fr;gap:18px;margin-bottom:20px}.mriz2{display:grid;grid-template-columns:1.1fr 1fr;gap:18px}
.box{background:#fff;border:1px solid var(--line);border-radius:14px;padding:20px 22px;box-shadow:0 2px 10px rgba(0,61,41,.04);min-width:0}
.box .h{display:flex;align-items:center;gap:12px;margin-bottom:14px}.box .h h2{font-size:19px;font-weight:600}.box .h .ic{color:var(--gold);width:28px;height:28px}
.box .h .more{margin-left:auto;color:var(--ink2);display:flex;text-decoration:none;font-size:14px;align-items:center;gap:2px}.box .h .more.zl{color:var(--gold);font-weight:600}
.rozs{margin-left:auto;display:flex;background:var(--bg);border-radius:8px;padding:3px;gap:2px}.rozs button{border:0;background:none;font:inherit;font-size:13px;padding:5px 12px;border-radius:6px;cursor:pointer;color:var(--ink2)}.rozs button.on{background:var(--g);color:#fff}
.graf{width:100%;height:auto;display:block}.graf .osa text{font-size:11px;fill:var(--ink2)}.graf .mr{stroke:#efeae0}.graf .tt{font-size:12px;font-weight:700;fill:var(--g)}
.g-prazdny{padding:40px 10px;text-align:center;color:var(--ink2)}
.rad{display:flex;justify-content:space-between;gap:10px;padding:6px 0}.rad .l2{color:var(--ink2);font-size:14px}.rad b{font-weight:600}.zel{color:#1a7f4b;font-weight:700}
.btn{display:flex;align-items:center;justify-content:center;gap:8px;border:1px solid var(--gold);border-radius:10px;padding:11px 16px;color:var(--ink);text-decoration:none;font-weight:600;margin-top:16px;background:#fff}.btn:hover{background:#faf6ec}
.btn.p{background:var(--g);border-color:var(--g);color:#fff}
.stit{display:inline-block;font-size:12px;font-weight:600;padding:3px 9px;border-radius:6px;background:#e3f2ea;color:#1a7f4b;border:1px solid #c2e3d1;white-space:nowrap}.stit.z{background:#f6efdc;color:#7a5f17;border-color:#eadbb0}.stit.s{background:#eef0ef;color:#5b6b63;border-color:#dde2df}
table.t{width:100%;border-collapse:collapse;font-size:14.5px}table.t th{text-align:left;font-weight:600;color:var(--ink2);background:#f8f6f0;padding:10px 12px;font-size:13.5px}table.t td{padding:12px;border-bottom:1px solid #f0ece2}
table.t .r{text-align:right}table.t tr.sum td{background:#fbf6e7;color:#8a6d22;font-weight:700;font-family:Montserrat,sans-serif;border-bottom:0}
.dok{display:flex;align-items:center;gap:12px;padding:11px 0;border-bottom:1px solid #f0ece2;text-decoration:none;color:var(--ink)}.dok:last-child{border-bottom:0}
.dok .pdf{width:28px;height:34px;border-radius:4px;background:#c8312b;color:#fff;font-size:9px;font-weight:800;display:grid;place-items:end center;padding-bottom:5px;flex:0 0 auto}
.dok .n{font-weight:600;flex:1;min-width:0}.dok .m{color:var(--ink2);font-size:13px;white-space:nowrap}.dok .ic{color:var(--gold)}
.prazdne{color:var(--ink2);padding:10px 0}
.ozn{border-left:3px solid var(--gold);padding:2px 0 2px 16px;margin-bottom:22px}.ozn .d{color:var(--ink2);font-size:13px}.ozn h3{font-size:17px;margin:4px 0 6px}
.pozn{font-size:12.5px;color:var(--ink2);margin-top:22px;line-height:1.6}
.trh-form{display:grid;grid-template-columns:1fr 1fr;gap:12px}.trh-form label{display:flex;flex-direction:column;gap:5px;font-size:14px;color:var(--ink2)}.trh-form .cel{grid-column:1/-1}
.trh-form input,.trh-form select,.trh-form textarea,.zaj textarea{font:inherit;font-size:15px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:#fff;color:var(--ink);width:100%}
.trh-form button{width:100%}.upoz{border:1.5px solid #e2c36b;background:#fcf6e4;border-radius:12px;padding:14px 16px;margin-top:12px;font-size:14.5px;line-height:1.6;color:#4a3d16}.upoz b{display:block;font-family:Montserrat,sans-serif;color:#7a5f17;margin-bottom:4px}
.souhl{display:flex!important;flex-direction:row!important;gap:8px;align-items:flex-start;font-size:13.5px;color:var(--ink)!important}.souhl input{width:18px!important;height:18px;flex:0 0 auto;margin-top:2px;accent-color:#003D29}.zaj summary{list-style:none;cursor:pointer}.zaj summary::-webkit-details-marker{display:none}.zaj[open] form{margin-top:8px;min-width:240px}
table.trh tr.pozn-r td{padding-top:0;color:var(--ink2);font-size:13.5px;font-style:italic}
.pole{display:grid;grid-template-columns:200px 1fr;gap:10px 20px;font-size:15px}.pole dt{color:var(--ink2)}.pole dd{margin:0;font-weight:600}

.inv-hero{display:grid;grid-template-columns:1.6fr 1fr;gap:20px;margin:-24px -30px 22px;padding:0;background:linear-gradient(120deg,var(--g3) 0%,var(--g) 40%,rgba(0,61,41,.55) 70%),url(/img/hero.jpg) right center/cover;border-bottom:1px solid var(--line)}
.inv-hero .tx{padding:38px 40px;color:#fff}.inv-hero h1{color:#fff;font-size:clamp(24px,2.8vw,38px);line-height:1.15;max-width:560px}
.inv-hero .cara{width:64px;height:2px;background:var(--gold);margin:20px 0}
.inv-hero ul{list-style:none;padding:0;margin:0}.inv-hero li{display:flex;align-items:center;gap:12px;margin:10px 0;font-size:16.5px}.inv-hero li .ic{color:var(--gold2);width:26px;height:26px}
.proj{background:#fff;border-radius:16px;margin:22px 26px 22px 0;padding:20px 22px;box-shadow:0 12px 34px rgba(0,0,0,.18);align-self:center}
.proj h2{font-size:21px}.proj .mist{display:flex;gap:6px;align-items:center;color:var(--ink);margin:4px 0 12px}.proj .mist .ic{color:var(--gold);width:20px;height:20px}
.proj .in{display:grid;grid-template-columns:150px 1fr;gap:16px;align-items:center}
.proj .rr{display:flex;justify-content:space-between;padding:7px 10px;font-size:15px}.proj .rr b{font-family:Montserrat,sans-serif}.proj .rr.zb{background:#f6e7b8;border-radius:8px;font-weight:700}
.proj .ot{display:flex;gap:8px;align-items:center;margin-top:12px;font-size:14.5px}.proj .ot .ic{width:20px;height:20px;color:var(--ink2)}
.divize{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-bottom:18px}
.div{background:#fff;border:1px solid var(--line);border-radius:14px;padding:16px 18px;display:flex;align-items:center;gap:16px;text-decoration:none;color:var(--ink);box-shadow:0 2px 10px rgba(0,61,41,.04)}
.div .ic{width:46px;height:46px;color:var(--g);stroke-width:1.4}.div b{display:block;font-family:Montserrat,sans-serif;font-size:18px;color:var(--g)}.div span{color:var(--ink2)}
.div .sip{margin-left:auto;width:34px;height:34px;border-radius:50%;border:1px solid var(--line);display:grid;place-items:center}.div .sip .ic{width:18px;height:18px}
.inv3{display:grid;grid-template-columns:1.1fr 1.1fr .9fr;gap:18px;margin-bottom:18px}.inv2{display:grid;grid-template-columns:1.6fr 1fr;gap:18px;margin-bottom:18px}
.pruh{height:24px;border-radius:999px;background:#eceae4;overflow:hidden;margin:14px 0}.pruh i{display:block;height:100%;background:linear-gradient(90deg,#c9ae62,var(--gold));border-radius:999px;color:#fff;font-style:normal;font-weight:700;font-size:13px;text-align:right;padding-right:10px;line-height:24px;min-width:48px}
.par{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;font-size:13px;color:var(--ink2)}.par b{display:block;color:var(--ink);font-size:15px;font-family:Montserrat,sans-serif}.par>div{border-left:1px solid var(--line);padding-left:8px}.par>div:first-child{border-left:0;padding-left:0}
.tl2{display:flex;gap:12px;margin-top:16px}.tl2 a{flex:1}.tl2 .btn{margin-top:0}.btn.zl{background:linear-gradient(135deg,#d4b968,var(--gold));border-color:var(--gold);color:var(--ink)}
table.pl{width:100%;border-collapse:collapse;font-size:14px}table.pl td{padding:7px 6px;border-bottom:1px solid #f2eee4}table.pl td.r{text-align:right}table.pl tr.on td{background:#eef4f0}table.pl tr.on .em{background:var(--g);color:#fff;border-radius:6px;padding:3px 10px;font-weight:700}
table.pl .tec{width:14px;height:14px;border-radius:50%;border:2px solid #b9bdb9;display:inline-block}table.pl tr.on .tec{border-color:var(--gold);background:var(--gold)}table.pl tr.sum td{font-weight:700;border-bottom:0}
.dv{display:grid;grid-template-columns:1fr 1fr;gap:12px;text-align:center;align-items:center}.dv .vv{font-family:Montserrat,sans-serif;font-size:34px;font-weight:700;color:var(--g)}.dv .vy{background:#f6e7b8;border-radius:10px;padding:12px 8px;white-space:nowrap;font-family:Montserrat,sans-serif;font-size:clamp(17px,1.6vw,24px);font-weight:800;color:var(--g)}.dv small{display:block;color:var(--ink2);font-size:13px;margin-bottom:6px}
.ipo{display:flex;justify-content:space-between;position:relative;margin:18px 0 4px}.ipo:before{content:"";position:absolute;left:8%;right:8%;top:13px;height:2px;background:#d8d5cc}
.ipo .m{flex:1;text-align:center;position:relative;font-size:13.5px;color:var(--ink2)}.ipo .m .t{width:28px;height:28px;border-radius:50%;border:2px solid #b9bdb9;background:#fff;margin:0 auto 8px;display:grid;place-items:center}
.ipo .m.hot .t{background:var(--g);border-color:var(--g);color:#fff}.ipo .m.a .t{border-color:var(--gold)}.ipo .m b{display:block;font-family:Montserrat,sans-serif;font-size:17px;color:var(--ink)}
.hodn{font-family:Montserrat,sans-serif;font-size:38px;font-weight:700;color:var(--g)}.hodn+.zm{display:inline-block;background:#e3f2ea;color:#1a7f4b;border-radius:10px;padding:4px 12px;font-weight:700;margin-left:10px;vertical-align:middle;font-size:15px}
.stat{display:grid;grid-template-columns:repeat(5,1fr);background:linear-gradient(90deg,var(--g3),var(--g));border-radius:14px;padding:18px 10px;color:#fff}
.stat>div{display:flex;align-items:center;gap:12px;padding:0 16px;border-left:1px solid rgba(180,154,80,.5)}.stat>div:first-child{border-left:0}.stat .ic{width:40px;height:40px;color:var(--gold2);stroke-width:1.4}.stat b{display:block;font-family:Montserrat,sans-serif;font-size:22px}.stat span{font-size:13.5px;color:rgba(250,246,237,.8)}
@media(max-width:1300px){.inv3{grid-template-columns:1fr 1fr}.inv3>.box:last-child{grid-column:1/-1}.stat{grid-template-columns:repeat(3,1fr);row-gap:16px}.stat>div:nth-child(4){border-left:0}}
@media(max-width:900px){.inv-hero{grid-template-columns:1fr;margin:-18px -14px 18px}.inv-hero .tx{padding:26px 20px 6px}.proj{margin:10px 14px 20px}.proj .in{grid-template-columns:110px 1fr}
 .divize,.inv3,.inv2{grid-template-columns:1fr}.par{grid-template-columns:1fr 1fr;row-gap:10px}.par>div:nth-child(3){border-left:0;padding-left:0}.stat{grid-template-columns:1fr 1fr}.stat>div{border-left:0;padding:6px 8px}.ipo .m{font-size:11.5px}.ipo .m b{font-size:14px}.hodn{font-size:30px}}
@media(max-width:1300px){.karty{grid-template-columns:repeat(2,1fr)}.mriz{grid-template-columns:1fr 1fr}.mriz .vyvoj{grid-column:1/-1}}
@media(max-width:900px){.app{grid-template-columns:1fr}.side{position:fixed;left:-290px;width:280px;z-index:50;transition:left .2s}.side.open{left:0;box-shadow:0 0 40px rgba(0,0,0,.35)}
 .burger{display:flex}.top{padding:12px 16px}.top .t2{display:none}.usr b,.usr small{display:none}.usr summary{padding-left:12px}
 .obsah{padding:18px 14px 30px}.hero{margin:-18px -14px 18px}.hero .foto{position:relative;width:100%;height:150px;order:-1}.hero{flex-direction:column;align-items:stretch}.hero .foto:before{background:linear-gradient(0deg,#fff 0%,rgba(255,255,255,0) 55%)}.hero .foto:after{display:none}.hero .tx{padding:4px 18px 22px}
 .karty{grid-template-columns:1fr 1fr;gap:12px}.k{padding:14px;gap:10px;flex-direction:column}.k .ic{width:30px;height:30px}.k .v{font-size:21px}
 .mriz,.mriz2{grid-template-columns:1fr}.pole{grid-template-columns:1fr;gap:2px 0}.pole dd{margin-bottom:10px}
 table.t{font-size:13.5px}table.t th,table.t td{padding:9px 6px}.dok .m{display:none}}
@media(max-width:420px){.karty{grid-template-columns:1fr}}
`;

const MENU = [['', 'home', 'Přehled'], ['investice', 'trend', 'Investiční příležitost'], ['akcie', 'akcie', 'Moje akcie'], ['dividendy', 'div', 'Dividendy'], ['emise', 'emise', 'Emise akcií'], ['valne-hromady', 'vh', 'Valné hromady'], ['dokumenty', 'dok', 'Dokumenty'], ['trh', 'trh', 'Sekundární trh']];
const MENU2 = [['profil', 'prof', 'Můj profil'], ['bezpecnost', 'bezp', 'Bezpečnost']];

function layout(d, sekce, titulek, telo) {
  const a = d.akcionar || {}, sp = d.spolecnost || {}, pod = d.podpora || {};
  const nav = (m) => m.map(([k, i, n]) => `<a href="/akcionar${k ? '/' + k : ''}"${k === sekce ? ' class="on"' : ''}>${ic(i)}${n}</a>`).join('');
  const nove = (d.oznameni || []).filter((x) => x.pro === 'akcionari' && x.datum && (Date.now() - new Date(x.datum)) < 30 * 864e5).length;
  return `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(titulek)} — Akcionářský účet ${esc(sp.nazev || 'Elvios Corp a.s.')}</title><meta name="theme-color" content="#003D29">
<link rel="icon" href="/img/favicon.png" type="image/png"><link rel="stylesheet" href="/img/fonty/fonty.css"><style>${CSS}</style></head><body>
<div class="app"><aside class="side" id="side">
<a class="logo" href="/"><span class="mk"><i>E</i><b></b><em>C</em></span><span class="wm">ELVIOS CORP</span></a>
<nav class="nav">${nav(MENU)}<hr>${nav(MENU2)}</nav>
<div class="pod">${ic('sluch')}<div><b>Podpora pro akcionáře</b>${pod.email ? `<a href="mailto:${esc(pod.email)}">${esc(pod.email)}</a><br>` : ''}${pod.telefon ? `<a href="tel:${esc(pod.telefon.replace(/\s/g, ''))}">${esc(pod.telefon)}</a>` : ''}</div></div>
</aside>
<div class="main"><header class="top"><button class="burger" type="button" aria-label="Menu" onclick="document.getElementById('side').classList.toggle('open')">${ic('menu')}</button>
${ic('zamek', 'z')}<div><div class="t1">Akcionářský účet</div><div class="t2">${esc((sp.nazev || 'Elvios Corp a.s.').toUpperCase().replace('A.S.', 'a.s.'))}</div></div>
<div class="r"><a class="bell" href="/akcionar/oznameni" title="Oznámení pro akcionáře">${ic('zvon')}${nove ? `<span class="n">${nove}</span>` : ''}</a>
<details class="usr"><summary><span class="av">${ic('prof')}</span><span><b>${esc(a.jmeno || '')}</b><small>Akcionář</small></span>${ic('dolu')}</summary>
<div class="menu"><a href="/akcionar/profil">${ic('prof')}Můj profil</a><a href="/akcionar/oznameni">${ic('zvon')}Oznámení</a><a href="/akcionar/odhlasit">${ic('odhl')}Odhlásit se</a></div></details></div></header>
<main class="obsah">${telo}
<p class="pozn"><a href="/zasady">Ochrana osobních údajů a cookies</a> · Údaje mají informativní charakter. Hodnota podílu je orientační podle posledního ocenění akcie stanoveného společností a nejde o nabídku ani o investiční doporučení. Rozhodující je evidence vedená společností.</p></main></div></div>
</body></html>`;
}

const hlavaBox = (ikona, nadpis, odkaz, zl) => `<div class="h">${ic(ikona)}<h2>${nadpis}</h2>${odkaz ? `<a class="more${zl ? ' zl' : ''}" href="${odkaz}">${zl ? 'Zobrazit vše' : ''}${ic('sipka')}</a>` : ''}</div>`;
const stavVH = { pripravovana: ['Připravována', 'z'], svolana: ['Svolána', ''], probehla: ['Proběhla', 's'] };
const stavEm = { pripravovana: ['Připravována', 'z'], probiha: ['Probíhá', ''], ukoncena: ['Ukončena', 's'] };
const seradDok = (l) => l.slice().sort((x, y) => String(y.datum).localeCompare(String(x.datum)));
const dokRadek = (x) => `<a class="dok" href="/soubor/${encodeURIComponent(x.id)}" target="_blank" rel="noopener"><span class="pdf">${esc(((x.soubor && x.soubor.jmeno) || '').split('.').pop().slice(0, 4).toUpperCase() || 'DOC')}</span><span class="n">${esc(x.nazev)}</span><span class="m">${esc(((x.soubor && x.soubor.jmeno) || '').split('.').pop().toUpperCase())}${x.soubor && x.soubor.velikost ? ' · ' + kb(x.soubor.velikost) : ''}</span><span class="m">${datum(x.datum)}</span>${ic('stah')}</a>`;

function tabulkaAkcii(d, c) {
  const ak = c.ak, radky = [];
  if (c.A) radky.push(['Akcie A (zakladatelské)', c.A, ak.jmenovita_a, c.podilA]);
  if (c.B) radky.push(['Akcie B (investorské)', c.B, ak.jmenovita_b, c.podilB]);
  if (!radky.length) return '<p class="prazdne">Na vašem účtu zatím nejsou evidované žádné akcie.</p>';
  return `<table class="t"><thead><tr><th>Druh akcie</th><th class="r">Počet</th><th class="r">Jmenovitá hodnota</th><th class="r">Podíl na zisku</th></tr></thead><tbody>
${radky.map((r) => `<tr><td>${r[0]}</td><td class="r">${ks(r[1])}</td><td class="r">${kcPresne(r[2])}</td><td class="r">${r[3] == null ? '—' : proc(r[3])}</td></tr>`).join('')}
<tr class="sum"><td>Celkem</td><td class="r">${ks(c.A + c.B)}</td><td></td><td class="r">${proc(c.podil)}</td></tr></tbody></table>`;
}

function prehled(d) {
  const c = spocti(d), a = d.akcionar || {}, sp = d.spolecnost || {};
  const zm = c.zmena == null ? 'Podle aktuálního ocenění' : `${c.zmena >= 0 ? '▲ +' : '▼ '}${proc(c.zmena, 1)} od vstupu`;
  const posl = c.vyplacene[0], dalsi = c.divs.find((x) => x.stav === 'planovano');
  const vh = (d.valne_hromady || []).slice().sort((x, y) => String(x.datum).localeCompare(String(y.datum)));
  const vhNej = vh.find((x) => x.stav !== 'probehla' && (!x.datum || x.datum >= dnes())) || vh[vh.length - 1];
  const rok = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10), roky3 = new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10);
  const ok = (od) => { const b = c.body.filter((p) => p.datum >= od); return b.length >= 2 ? b : c.body; };
  const dok = seradDok((d.dokumenty || []).filter((x) => x.pro === 'akcionari')).slice(0, 4);
  const telo = `<section class="hero"><div class="foto"></div><div class="tx"><h1>Vítejte ve svém účtu akcionáře<span>${esc((sp.nazev || 'Elvios Corp a.s.').toUpperCase().replace('A.S.', 'a.s.'))}</span></h1><p>Přehled o vašich akciích, dividendách a dění ve společnosti.</p></div></section>
<div class="karty">
<div class="k">${ic('vrstvy')}<div><div class="l">Hodnota mého podílu</div><div class="v">${kc(c.hodnota)}</div><div class="s ${c.zmena == null ? '' : c.zmena >= 0 ? 'up' : 'dn'}">${zm}</div></div></div>
<div class="k">${ic('kufr')}<div><div class="l">Počet akcií</div><div class="v">${ks(c.A + c.B)}</div><div class="s">${c.B && !c.A ? 'Akcie B (investorské)' : c.A && !c.B ? 'Akcie A (zakladatelské)' : 'Akcie A a B'}</div></div></div>
<div class="k">${ic('kolac')}<div><div class="l">Můj podíl na zisku</div><div class="v">${proc(c.podil)}</div><div class="s">Podle aktuálního počtu akcií</div></div></div>
<div class="k">${ic('div')}<div><div class="l">Vyplacené dividendy</div><div class="v">${kc(c.dividendyCelkem)}</div><div class="s">Celkem od vstupu</div></div></div>
</div>
<div class="mriz">
<div class="box vyvoj"><div class="h"><h2>Vývoj hodnoty investice</h2><div class="rozs" role="tablist"><button type="button" class="on" data-r="vse">Celkem</button><button type="button" data-r="r1">1 rok</button><button type="button" data-r="r3">3 roky</button></div></div>
${graf(c.body, 'vse')}${graf(ok(rok), 'r1').replace('<svg ', '<svg style="display:none" ').replace('class="g-prazdny"', 'style="display:none" class="g-prazdny"')}${graf(ok(roky3), 'r3').replace('<svg ', '<svg style="display:none" ').replace('class="g-prazdny"', 'style="display:none" class="g-prazdny"')}</div>
<div class="box">${hlavaBox('div', 'Dividendy', '/akcionar/dividendy')}
${posl ? `<div class="rad"><div><b>Poslední výplata</b><div class="l2">${datum(posl.datum) || esc(posl.obdobi)}</div></div><div class="zel">${kc((+posl.na_akcii || 0) * c.B)}</div></div>` : '<p class="prazdne">Zatím nebyla vyplacena žádná dividenda.</p>'}
${dalsi ? `<div class="rad"><div><b>Následující výplata (předpoklad)</b><div class="l2">${esc(dalsi.obdobi) || datum(dalsi.datum)}</div></div>${dalsi.na_akcii ? `<div><b>${kc(dalsi.na_akcii * c.B)}</b></div>` : ''}</div>` : ''}
<a class="btn" href="/akcionar/dividendy">Historie dividend ${ic('sipka')}</a></div>
<div class="box">${hlavaBox('vh', 'Valné hromady', '/akcionar/valne-hromady')}
${vhNej ? `<div class="rad"><div><b>${esc(vhNej.nazev)}</b><div class="l2">${datum(vhNej.datum)}${vhNej.misto ? ' | ' + esc(vhNej.misto) : ''}</div></div><div><span class="stit ${stavVH[vhNej.stav][1]}">${stavVH[vhNej.stav][0]}</span></div></div>` : '<p class="prazdne">Zatím není naplánovaná žádná valná hromada.</p>'}
<a class="btn" href="/akcionar/valne-hromady">Detail a hlasování ${ic('sipka')}</a></div>
</div>
<div class="mriz2">
<div class="box">${hlavaBox('kufr', 'Moje akcie', '/akcionar/akcie')}${tabulkaAkcii(d, c)}</div>
<div class="box">${hlavaBox('dok', 'Dokumenty pro akcionáře', '/akcionar/dokumenty', true)}${dok.length ? dok.map(dokRadek).join('') : '<p class="prazdne">Zatím žádné dokumenty.</p>'}</div>
</div>
<script>document.querySelectorAll('.rozs button').forEach(function(b){b.onclick=function(){document.querySelectorAll('.rozs button').forEach(function(x){x.classList.toggle('on',x===b)});document.querySelectorAll('[data-g]').forEach(function(g){g.style.display=g.getAttribute('data-g')===b.dataset.r?'':'none'})}})</script>`;
  return layout(d, '', 'Přehled', telo);
}

function akcie(d) {
  const c = spocti(d), a = d.akcionar || {}, ak = c.ak;
  const telo = `<div class="box">${hlavaBox('kufr', 'Moje akcie')}${tabulkaAkcii(d, c)}</div>
<div class="mriz2" style="margin-top:18px"><div class="box">${hlavaBox('vrstvy', 'Ocenění')}
<dl class="pole"><dt>Aktuální cena akcie B</dt><dd>${kcPresne(ak.cena_b)}</dd>${c.A ? `<dt>Aktuální cena akcie A</dt><dd>${kcPresne(ak.cena_a)}</dd>` : ''}<dt>Hodnota mého podílu</dt><dd>${kc(c.hodnota)}</dd>
${c.vstup ? `<dt>Investováno</dt><dd>${kc(c.vstup)}</dd><dt>Změna od vstupu</dt><dd class="${c.zmena >= 0 ? 'zel' : ''}">${c.zmena >= 0 ? '+' : ''}${proc(c.zmena, 1)}</dd>` : ''}${a.vstup_datum ? `<dt>Datum vstupu</dt><dd>${datum(a.vstup_datum)}</dd>` : ''}</dl></div>
<div class="box">${hlavaBox('kolac', 'Podíl ve společnosti')}<dl class="pole"><dt>Akcií B celkem vydáno</dt><dd>${ks(ak.celkem_b)}</dd><dt>Můj podíl na zisku</dt><dd>${proc(c.podil)}</dd>${c.A && ak.celkem_a ? `<dt>Akcií A celkem vydáno</dt><dd>${ks(ak.celkem_a)}</dd>` : ''}</dl>
<p class="pozn">${c.A ? 'Akcie A jsou zakladatelské s hlasovacím právem, akcie B investorské s podílem na zisku.' : 'Investorské akcie B nesou podíl na zisku určeném k výplatě.'}</p></div></div>
<div class="box" style="margin-top:18px"><div class="h"><h2>Vývoj hodnoty investice</h2></div>${graf(c.body, 'vse')}</div>`;
  return layout(d, 'akcie', 'Moje akcie', telo);
}

function dividendy(d) {
  const c = spocti(d);
  const telo = `<div class="karty" style="grid-template-columns:repeat(3,1fr)"><div class="k">${ic('div')}<div><div class="l">Vyplaceno celkem</div><div class="v">${kc(c.dividendyCelkem)}</div><div class="s">Od vstupu</div></div></div>
<div class="k">${ic('kolac')}<div><div class="l">Můj podíl na zisku</div><div class="v">${proc(c.podil)}</div></div></div>
<div class="k">${ic('kufr')}<div><div class="l">Akcie s nárokem na dividendu</div><div class="v">${ks(c.B)}</div><div class="s">Akcie B</div></div></div></div>
<div class="box">${hlavaBox('div', 'Historie dividend')}${c.divs.length ? `<table class="t"><thead><tr><th>Období</th><th>Datum výplaty</th><th class="r">Na akcii</th><th class="r">Pro mě</th><th>Stav</th></tr></thead><tbody>
${c.divs.map((x) => `<tr><td>${esc(x.obdobi) || '—'}${x.popis ? `<div class="l2" style="color:var(--ink2);font-size:13px">${esc(x.popis)}</div>` : ''}</td><td>${datum(x.datum) || '—'}</td><td class="r">${x.na_akcii ? kcPresne(x.na_akcii) : '—'}</td><td class="r"><b>${x.na_akcii ? kc(x.na_akcii * c.B) : '—'}</b></td><td><span class="stit ${x.stav === 'planovano' ? 'z' : ''}">${x.stav === 'planovano' ? 'Předpoklad' : 'Vyplaceno'}</span></td></tr>`).join('')}</tbody></table>` : '<p class="prazdne">Zatím nebyla vyplacena žádná dividenda.</p>'}</div>`;
  return layout(d, 'dividendy', 'Dividendy', telo);
}

function emise(d) {
  const l = (d.emise || []).slice().sort((x, y) => String(y.od).localeCompare(String(x.od)));
  const telo = `<div class="box">${hlavaBox('emise', 'Emise akcií')}${l.length ? l.map((x) => `<div class="ozn"><div class="d">${x.od ? datum(x.od) : ''}${x.do ? ' – ' + datum(x.do) : ''} <span class="stit ${stavEm[x.stav][1]}">${stavEm[x.stav][0]}</span></div><h3>${esc(x.nazev)}</h3>
${x.cena || x.pocet ? `<p style="margin:0 0 6px">${x.pocet ? ks(x.pocet) : ''}${x.cena && x.pocet ? ' · ' : ''}${x.cena ? 'emisní kurz ' + kcPresne(x.cena) + ' za akcii' : ''}</p>` : ''}${odst(x.popis)}</div>`).join('') : '<p class="prazdne">Zatím nejsou vyhlášené žádné emise.</p>'}</div>`;
  return layout(d, 'emise', 'Emise akcií', telo);
}

function valneHromady(d) {
  const l = (d.valne_hromady || []).slice().sort((x, y) => String(y.datum).localeCompare(String(x.datum)));
  const telo = `<div class="box">${hlavaBox('vh', 'Valné hromady')}${l.length ? l.map((x) => `<div class="ozn"><div class="d">${datum(x.datum)}${x.misto ? ' · ' + esc(x.misto) : ''} <span class="stit ${stavVH[x.stav][1]}">${stavVH[x.stav][0]}</span></div><h3>${esc(x.nazev)}</h3>${odst(x.popis)}</div>`).join('') : '<p class="prazdne">Zatím není naplánovaná žádná valná hromada.</p>'}
<p class="pozn">Pozvánky, návrhy usnesení a zápisy najdete v sekci <a href="/akcionar/dokumenty">Dokumenty</a>. Hlasování probíhá podle stanov a pozvánky na valnou hromadu.</p></div>`;
  return layout(d, 'valne-hromady', 'Valné hromady', telo);
}

function dokumenty(d) {
  const l = seradDok((d.dokumenty || []));
  const skup = {}; l.forEach((x) => { const k = x.kategorie || 'Ostatní'; (skup[k] = skup[k] || []).push(x); });
  const telo = Object.keys(skup).length ? Object.keys(skup).map((k) => `<div class="box" style="margin-bottom:18px">${hlavaBox('dok', esc(k))}${skup[k].map(dokRadek).join('')}</div>`).join('') : `<div class="box"><p class="prazdne">Zatím žádné dokumenty.</p></div>`;
  return layout(d, 'dokumenty', 'Dokumenty', telo);
}

function oznameni(d) {
  const l = (d.oznameni || []).slice().sort((x, y) => String(y.datum).localeCompare(String(x.datum)));
  const telo = `<div class="box">${hlavaBox('zvon', 'Oznámení')}${l.length ? l.map((x) => `<div class="ozn"><div class="d">${datum(x.datum)}${x.pro === 'akcionari' ? ' <span class="stit z">Pro akcionáře</span>' : ''}</div><h3>${esc(x.nazev || x.nadpis)}</h3>${odst(x.text)}</div>`).join('') : '<p class="prazdne">Zatím žádná oznámení.</p>'}</div>`;
  return layout(d, 'oznameni', 'Oznámení', telo);
}

function profil(d) {
  const a = d.akcionar || {}, pod = d.podpora || {};
  const telo = `<div class="box">${hlavaBox('prof', 'Můj profil')}<dl class="pole"><dt>Jméno / firma</dt><dd>${esc(a.jmeno)}</dd><dt>E-mail pro přihlášení</dt><dd>${esc(a.email)}</dd><dt>Telefon</dt><dd>${esc(a.telefon) || '—'}</dd>${a.vstup_datum ? `<dt>Akcionářem od</dt><dd>${datum(a.vstup_datum)}</dd>` : ''}</dl>
<p class="pozn">Změnu kontaktních údajů nebo e-mailu pro přihlášení nám prosím pošlete na <a href="mailto:${esc(pod.email)}">${esc(pod.email)}</a>.</p></div>`;
  return layout(d, 'profil', 'Můj profil', telo);
}

function bezpecnost(d) {
  const a = d.akcionar || {};
  const telo = `<div class="box">${hlavaBox('bezp', 'Bezpečnost')}<dl class="pole"><dt>Způsob přihlášení</dt><dd>Jednorázový odkaz na e-mail (bez hesla)</dd><dt>Platnost odkazu</dt><dd>30 minut, lze použít jednou</dd><dt>Přihlášení v tomto zařízení</dt><dd>30 dní, pak je potřeba nový odkaz</dd>${a.posledni_prihlaseni ? `<dt>Poslední přihlášení</dt><dd>${esc(new Date(a.posledni_prihlaseni).toLocaleString('cs-CZ'))}</dd>` : ''}</dl>
<a class="btn p" style="max-width:260px" href="/akcionar/odhlasit">${ic('odhl')}Odhlásit se z tohoto zařízení</a>
<p class="pozn">Odkaz pro přihlášení nikomu nepřeposílejte. Pokud vám přišel e-mail s odkazem, o který jste nežádali, ignorujte ho a dejte nám vědět.</p></div>`;
  return layout(d, 'bezpecnost', 'Bezpečnost', telo);
}

function donut(pct) {
  const r = 58, c = 2 * Math.PI * r, p = Math.max(0, Math.min(100, pct));
  return `<svg viewBox="0 0 150 150" width="150" height="150" aria-label="${Math.round(p)} % získáno"><circle cx="75" cy="75" r="${r}" fill="none" stroke="#e9c766" stroke-width="16"/>
<circle cx="75" cy="75" r="${r}" fill="none" stroke="#003D29" stroke-width="16" stroke-dasharray="${(c * p / 100).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 75 75)" stroke-linecap="butt"/>
<text x="75" y="86" text-anchor="middle" font-family="Montserrat,sans-serif" font-weight="800" font-size="32" fill="#10241c">${Math.round(p)}&nbsp;%</text></svg>`;
}
function sparkline(body) {
  if (body.length < 2) return '';
  const W = 420, H = 80, v = body.map((x) => x.cena_b), v0 = Math.min(...v), v1 = Math.max(...v) || 1;
  const pts = v.map((val, i) => [i / (v.length - 1) * W, H - 6 - ((val - v0) / ((v1 - v0) || 1)) * (H - 14)]);
  const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="width:100%;height:80px;display:block;margin-top:10px"><defs><linearGradient id="sp" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2fae6b" stop-opacity=".35"/><stop offset="1" stop-color="#2fae6b" stop-opacity="0"/></linearGradient></defs>
<path d="${line} L${W} ${H} L0 ${H} Z" fill="url(#sp)"/><path d="${line}" fill="none" stroke="#2fae6b" stroke-width="2.5"/></svg>`;
}
const IKONY_STAT = ['pracka', 'globus', 'div', 'trend', 'akcie'];
const IKONY_DIV = ['stanek', 'pracka', 'pin'];

function investice(d) {
  const c0 = spocti(d);
  const iv = d.investice || {}, pr = iv.projekt || {}, ak = d.akcie || {}, pod = d.podpora || {};
  const em = (d.emise || []), akt = em.find((x) => x.stav === 'probiha') || em.find((x) => x.stav === 'pripravovana') || em[0];
  const objem = (x) => (+x.pocet || 0) * (+x.cena || 0);
  const pctPr = pr.cil ? pr.ziskano / pr.cil * 100 : 0;
  const pctEm = akt && objem(akt) ? Math.min(100, (+akt.upsano || 0) / objem(akt) * 100) : 0;
  const prvni = em.find((x) => +x.cena > 0), cena = +ak.cena_b || 0;
  const zmena = prvni && cena ? (cena - prvni.cena) / prvni.cena * 100 : null;
  const mil = (n) => (n >= 1e6 ? (n / 1e6).toLocaleString('cs-CZ', { maximumFractionDigits: 1 }) + '\u00a0mil.\u00a0Kč' : kc(n));
  const zajem = pod.email ? `mailto:${esc(pod.email)}?subject=${encodeURIComponent('Zájem o úpis akcií' + (akt ? ' – ' + akt.nazev : ''))}` : '/akcionar/profil';
  const ipoAkt = (iv.ipo || []).findIndex((x) => !x.hotovo);
  const telo = `<section class="inv-hero"><div class="tx"><h1>${esc(iv.nadpis)}</h1><div class="cara"></div><ul>${(iv.body || []).map((b) => `<li>${ic('check')}${esc(b)}</li>`).join('')}</ul></div>
${pr.nazev ? `<div class="proj"><h2>${esc(pr.nazev)}</h2>${pr.misto ? `<div class="mist">${ic('mapa')}${esc(pr.misto)}</div>` : ''}<div class="in">${donut(pctPr)}<div>
<div class="rr"><span>Cílová částka</span><b>${kc(pr.cil)}</b></div><div class="rr"><span>Získáno</span><b>${kc(pr.ziskano)}</b></div><div class="rr zb"><span>Zbývá vybrat</span><b>${kc(Math.max(0, pr.cil - pr.ziskano))}</b></div></div></div>
${pr.otevreni ? `<div class="ot">${ic('kal')}Plánované otevření: <b>${datum(pr.otevreni)}</b></div>` : ''}</div>` : ''}</section>
${(iv.divize || []).length ? `<div class="divize">${iv.divize.map((x, i) => `<a class="div" ${x.odkaz ? `href="${esc(x.odkaz)}" target="_blank" rel="noopener"` : ''}>${ic(IKONY_DIV[i % 3])}<div><b>${esc(x.nazev)}</b><span>${esc(x.popis)}</span></div>${x.odkaz ? `<span class="sip">${ic('sipka')}</span>` : ''}</a>`).join('')}</div>` : ''}
<div class="inv3">
<div class="box"><div class="h"><h2>Emise akcií</h2>${akt ? `<span class="stit z" style="margin-left:auto">${esc(akt.nazev)} – ${stavEm[akt.stav][0].toLowerCase()}</span>` : ''}</div>
${akt ? `<div class="l2" style="color:var(--ink2)">Aktuální emise${akt.stav === 'probiha' ? ' – možnost úpisu' : ''}</div><div class="pruh"><i style="width:${pctEm.toFixed(1)}%">${Math.round(pctEm)}&nbsp;%</i></div>
<div class="par"><div>Cílový objem<b>${kc(objem(akt))}</b></div><div>Cena akcie<b>${kc(akt.cena)}</b></div><div>Počet akcií<b>${ks(akt.pocet)}</b></div><div>Zbývá<b>${kc(Math.max(0, objem(akt) - (+akt.upsano || 0)))}</b></div></div>
<div class="tl2">${akt.stav === 'probiha' ? `<a class="btn zl" href="${zajem}">Mám zájem o úpis ${ic('sipka')}</a>` : ''}<a class="btn" href="/akcionar/emise">Detail emise</a></div>` : '<p class="prazdne">Zatím není vyhlášená žádná emise.</p>'}</div>
<div class="box"><div class="h"><h2>Plán emisí</h2></div>${em.length ? `<table class="pl">${em.map((x) => `<tr class="${x === akt && x.stav === 'probiha' ? 'on' : ''}"><td><span class="tec"></span></td><td><span class="em">${esc(x.nazev)}</span></td><td>${(+x.pocet || 0).toLocaleString('cs-CZ')}&nbsp;ks × ${kc(x.cena)}</td><td class="r"><b>${mil(objem(x))}</b></td><td>${x.stav === 'probiha' ? '<span class="stit z">Probíhá</span>' : x.stav === 'ukoncena' ? '<span class="stit s">Ukončena</span>' : ''}</td></tr>`).join('')}
<tr class="sum"><td></td><td>Celkem</td><td>${em.reduce((s2, x) => s2 + (+x.pocet || 0), 0).toLocaleString('cs-CZ')}&nbsp;ks</td><td class="r">${mil(em.reduce((s2, x) => s2 + objem(x), 0))}</td><td></td></tr></table>` : '<p class="prazdne">Plán emisí zatím není zveřejněný.</p>'}</div>
<div class="box"><div class="h">${ic('div')}<h2>Dividenda</h2></div><div class="dv"><div><small>Rozdělení zisku k výplatě</small><div class="vv">${esc(String(c0.pB))}&nbsp;%</div><div>investorské akcie B</div>${c0.A ? `<div style="margin-top:6px;font-size:14px;color:var(--ink2)">${esc(String(c0.pA))}&nbsp;% zakladatelské akcie A</div>` : ''}${iv.vyplatni_politika ? `<div style="margin-top:6px;font-size:13px;color:var(--ink2)">výplatní politika ${esc(iv.vyplatni_politika)} ${esc(iv.vyplatni_popis)}</div>` : ''}</div>
${iv.vynos ? `<div><small>${esc(iv.vynos_popis)}</small><div class="vy">${esc(iv.vynos)}</div></div>` : ''}</div><p class="pozn" style="margin-top:12px">Výplata dividendy závisí na hospodářském výsledku a rozhodnutí valné hromady. Orientační výnos není zaručený.</p></div>
</div>
<div class="inv2">
<div class="box"><div class="h">${ic('banka')}<h2>Cesta na burzu (IPO)</h2></div><div class="ipo">${(iv.ipo || []).map((x, i) => `<div class="m ${x.hotovo ? 'hot' : i === ipoAkt ? 'a' : ''}"><div class="t">${x.hotovo ? '✓' : ''}</div><b>${esc(x.rok)}</b>${esc(x.nazev)}</div>`).join('')}</div></div>
<div class="box"><div class="h">${ic('trend')}<h2>Aktuální hodnota <span style="font-weight:400;color:var(--ink2)">(indikativní)</span></h2></div>
<div><span class="hodn">${kc(cena)}</span>${zmena != null && zmena !== 0 ? `<span class="zm">${zmena > 0 ? '+' : ''}${proc(zmena, 1)}<br><small style="font-weight:400">od zahájení emise</small></span>` : ''}</div>${sparkline(d.vyvoj_ceny || [])}</div>
</div>
${(iv.statistiky || []).length ? `<div class="stat">${iv.statistiky.map((x, i) => `<div>${ic(IKONY_STAT[i % 5])}<div><b>${esc(x.hodnota)}</b><span>${esc(x.popis)}</span></div></div>`).join('')}</div>` : ''}
<p class="pozn">Informace na této stránce jsou určeny akcionářům společnosti a nejsou veřejnou nabídkou cenných papírů. Investice do akcií je spojena s rizikem, hodnota investice může klesat i stoupat a minulé ani plánované výsledky nezaručují výnos v budoucnu. Úpis akcií probíhá výhradně na základě dokumentace k příslušné emisi.</p>`;
  return layout(d, 'investice', 'Investiční příležitost', telo);
}

function trh(d) {
  const c = spocti(d), pod = d.podpora || {}, t0 = d.trh || { nabidky: [], moje: [] };
  // Zakladatelské akcie A vidí jen ten, kdo je sám má
  const t = c.A ? t0 : Object.assign({}, t0, { nabidky: (t0.nabidky || []).filter((x) => x.druh !== 'A') });
  const m = String(d.zprava || ''), msg = m ? `<div class="box" style="margin-bottom:16px;border-color:${m.startsWith('ok:') ? '#9fd3b5' : '#e8b4a8'};background:${m.startsWith('ok:') ? '#eef8f2' : '#fdf0ec'}">${esc(m.replace(/^(ok|err):/, ''))}</div>` : '';
  const typ = (x) => x.typ === 'prodej' ? '<span class="stit">Prodám</span>' : '<span class="stit z">Koupím</span>';
  const stavy = { aktivni: ['Zveřejněná', ''], stazena: ['Stažená', 's'], vyprsela: ['Vypršela', 's'], uzavrena: ['Uzavřená', 's'], skryta: ['Skrytá', 's'] };
  const radek = (x) => `<tr><td>${typ(x)}</td><td>Akcie ${esc(x.druh)}</td><td class="r">${ks(x.pocet)}</td><td class="r"><b>${kcPresne(x.cena)}</b></td><td class="r">${kc(x.pocet * x.cena)}</td><td>${esc(x.autor)}</td><td>${datum(x.plati_do)}</td>
<td>${x.mam_zajem ? '<span class="stit s">Kontakt odeslán</span>' : `<details class="zaj"><summary class="btn" style="margin:0;padding:7px 12px;display:inline-flex">Mám zájem</summary><form method="post" action="/akcionar/trh/${encodeURIComponent(x.id)}/zajem"><textarea name="zprava" maxlength="1000" rows="3" placeholder="Zpráva pro autora (nepovinné)"></textarea><label class="souhl" style="margin-top:6px"><input type="checkbox" required> Beru na vědomí, že jde o obchod pouze mezi akcionáři a platforma do něj nijak nezasahuje.</label><button class="btn p" type="submit" style="margin-top:8px">Poslat můj kontakt</button></form></details>`}</td></tr>
${x.poznamka ? `<tr class="pozn-r"><td colspan="8">${esc(x.poznamka)}</td></tr>` : ''}`;
  const telo = `${msg}<div class="box" style="margin-bottom:18px">${hlavaBox('trh', 'Sekundární trh')}
<p style="margin:0 0 6px">Nástěnka, kde si akcionáři mezi sebou nabízejí akcie k prodeji nebo hledají akcie ke koupi. Když vás nabídka zaujme, klikněte na <b>Mám zájem</b> — autorovi pošleme e-mailem váš kontakt a dál se domluvíte přímo spolu.</p>
<div class="upoz"><b>Důležité upozornění</b>Obchody na sekundárním trhu probíhají <b style="display:inline">výhradně mezi akcionáři navzájem</b>. Platforma ani společnost Elvios Corp a.s. do nich nijak nezasahuje: není stranou obchodu, nezprostředkovává jej, nedoporučuje ani neověřuje cenu, nepřijímá ani nevyplácí žádné platby a neodpovídá za splnění dohody. Nástěnka slouží jen k tomu, aby se akcionáři mohli navzájem kontaktovat. Podmínky, cenu i způsob platby si dohodnete sami a na vlastní odpovědnost.</div>
<p class="pozn" style="margin-top:10px">Převod akcií se řídí stanovami společnosti. Po dohodě nám pošlete smlouvu o převodu akcií na ${pod.email ? `<a href="mailto:${esc(pod.email)}">${esc(pod.email)}</a>` : 'e-mail podpory'}, abychom upravili seznam akcionářů. Nabídka platí ${t.platnost_dni || 60} dní.</p></div>
<div class="box" style="margin-bottom:18px">${hlavaBox('trh', 'Aktuální nabídky')}${t.nabidky.length ? `<div style="overflow-x:auto"><table class="t trh"><thead><tr><th>Typ</th><th>Akcie</th><th class="r">Počet</th><th class="r">Cena / ks</th><th class="r">Celkem</th><th>Akcionář</th><th>Platí do</th><th></th></tr></thead><tbody>${t.nabidky.map(radek).join('')}</tbody></table></div>` : '<p class="prazdne">Zatím tu není žádná nabídka. Můžete vložit první.</p>'}</div>
<div class="mriz2">
<div class="box">${hlavaBox('kufr', 'Nová nabídka')}<form method="post" action="/akcionar/trh" class="trh-form">
<label>Chci<select name="typ"><option value="prodej">prodat akcie</option><option value="nakup">koupit akcie</option></select></label>
<label>Druh akcií<select name="druh"><option value="B">Akcie B (investorské)</option>${c.A ? `<option value="A"${!c.B ? ' selected' : ''}>Akcie A (zakladatelské)</option>` : ''}</select></label>
<label>Počet akcií<input name="pocet" type="number" min="1" step="1" required></label>
<label>Cena za 1 akcii (Kč)<input name="cena" type="number" min="1" step="0.01" required></label>
<label class="cel">Poznámka (nepovinné)<textarea name="poznamka" maxlength="500" rows="2" placeholder="např. lze i po částech, preferuji převod do konce měsíce…"></textarea></label>
<p class="pozn cel" style="margin:0">Prodávat můžete jen akcie, které máte v evidenci: A ${ks(c.A)}, B ${ks(c.B)}. Aktuální indikativní cena akcie B: ${kcPresne(c.ak.cena_b)}.</p>
<label class="cel souhl"><input type="checkbox" required> Beru na vědomí, že jde o obchod pouze mezi akcionáři a platforma do něj nijak nezasahuje.</label>
<button class="btn p cel" type="submit" style="margin-top:4px">Zveřejnit nabídku</button></form></div>
<div class="box">${hlavaBox('prof', 'Moje nabídky')}${t.moje.length ? `<div style="overflow-x:auto"><table class="t"><thead><tr><th>Typ</th><th>Akcie</th><th class="r">Počet</th><th class="r">Cena / ks</th><th>Stav</th><th class="r">Zájemci</th><th></th></tr></thead><tbody>${t.moje.map((x) => `<tr><td>${typ(x)}</td><td>${esc(x.druh)}</td><td class="r">${ks(x.pocet)}</td><td class="r">${kcPresne(x.cena)}</td><td><span class="stit ${(stavy[x.stav] || stavy.aktivni)[1]}">${(stavy[x.stav] || stavy.aktivni)[0]}</span>${x.stav === 'aktivni' ? `<div style="font-size:12px;color:var(--ink2)">do ${datum(x.plati_do)}</div>` : ''}</td><td class="r">${x.zajem || 0}</td><td>${x.stav === 'aktivni' ? `<form method="post" action="/akcionar/trh/${encodeURIComponent(x.id)}/stahnout" onsubmit="return confirm('Stáhnout nabídku?')"><button class="btn" type="submit" style="margin:0;padding:6px 10px">Stáhnout</button></form>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="prazdne">Zatím nemáte žádnou nabídku.</p>'}</div>
</div>`;
  return layout(d, 'trh', 'Sekundární trh', telo);
}

const SEKCE = { '': prehled, investice, trh, akcie, dividendy, emise, 'valne-hromady': valneHromady, dokumenty, oznameni, profil, bezpecnost };
module.exports = { SEKCE, spocti };
