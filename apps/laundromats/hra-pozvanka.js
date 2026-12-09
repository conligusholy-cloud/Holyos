// Laundromats — pozvánka do hry Laundromat Tycoon jako proužek na cizí weby.
//
// Hra běží na pradlomaty.info a drží si účet hráče v cookie, takže se na ni
// odkazuje, ne vkládá do rámečku — v cizím rámečku by cookie většina prohlížečů
// zahodila a návštěvník by si účet nezaložil.
//
// Parametr ?zdroj= si hra uloží do účtu a v administraci hry (Statistiky →
// Odkud hráči přišli) je pak vidět, ze které stránky hráč začal hrát. Každé
// místo, kam se proužek vloží, dostane vlastní hodnotu.
//
// Úryvek je schválně samostatný: inline styly, žádné písmo ani skript zvenčí,
// takže funguje i na webu, který s laundromats.eu nemá nic společného.
'use strict';

const ZAKLAD = process.env.HRA_URL || 'https://pradlomaty.info/game';
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Zdroj se čistí na to, co hra i statistiky snesou: písmena, číslice, pomlčka.
const zdrojOk = (z) => String(z || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

const odkaz = (zdroj) => ZAKLAD + (zdroj ? '?zdroj=' + encodeURIComponent(zdrojOk(zdroj)) : '');
// Obrázek si servíruje laundromats.eu (nákres mapy ze hry), ne hra: je to
// nákres dělaný pro proužek, kdežto /game/pozvanka.png je kartička pro náhled
// odkazu na sociálních sítích a má v sobě text, který se v proužku ořízne.
const obrazek = (process.env.LM_URL || 'https://laundromats.eu') + '/media/hra-mapa.svg';

const TEXT = {
  nadpis: 'Postavte si síť prádlomatů ve hře.',
  popis: 'Vybíráte místa na skutečné mapě, počítáte nájem, energie a servis a sledujete, jestli se provozovna vyplatí. Zdarma, bez instalace.',
  cta: 'Spustit hru',
  alt: 'Laundromat Tycoon — hra o budování sítě prádlomatů',
};

// Hotový úryvek k vložení na libovolnou stránku.
function snippet(zdroj, t) {
  const x = Object.assign({}, TEXT, t || {});
  const url = esc(odkaz(zdroj));
  return '<a href="' + url + '" target="_blank" rel="noopener"'
    + ' style="display:flex;gap:20px;align-items:center;max-width:720px;padding:18px;border-radius:20px;'
    + 'background:linear-gradient(135deg,#0d1a33,#0a1222 60%,#120f2b);border:1px solid rgba(255,255,255,.12);'
    + 'text-decoration:none;color:#e8eefc;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif">'
    + '<img src="' + esc(obrazek) + '" alt="' + esc(x.alt) + '" width="200" height="105" loading="lazy"'
    + ' onerror="this.style.display=\'none\'"'
    + ' style="width:200px;height:105px;object-fit:cover;border-radius:12px;flex:none;background:#070b14">'
    + '<span style="display:block">'
    + '<b style="display:block;font-size:17px;line-height:1.3;margin-bottom:6px">' + esc(x.nadpis) + '</b>'
    + '<span style="display:block;font-size:13.5px;line-height:1.5;color:#9fb0cc">' + esc(x.popis) + '</span>'
    + '<span style="display:inline-block;margin-top:12px;padding:9px 16px;border-radius:10px;'
    + 'background:linear-gradient(90deg,#1e86e0,#3a6cf5 55%,#7c5cff);color:#fff;font-size:14px;font-weight:700">'
    + esc(x.cta) + ' →</span></span></a>';
}

// Administrace: vyrob si odkaz a úryvek pro konkrétní místo.
function stranka(admin) {
  const nm = esc((admin && admin.name) || '');
  const { LAYOUT_CSS } = require('./lm-layout');
  return `<!DOCTYPE html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Pozvánka do hry · Laundromats</title><style>${LAYOUT_CSS}
.hp-wrap{max-width:860px}.hp-row{display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin:14px 0 18px}
.hp-row label{display:block;font-size:12.5px;color:var(--text2);margin-bottom:4px}
.hp-row input{background:var(--bg2,#0b1220);color:var(--text);border:1px solid var(--border2);border-radius:8px;padding:8px 10px;font:inherit;min-width:260px}
.hp-out{margin-top:14px}.hp-out h3{font-size:13px;margin:16px 0 6px;color:var(--text2)}
.hp-out textarea{width:100%;box-sizing:border-box;min-height:120px;background:var(--bg2,#0b1220);color:var(--text);border:1px solid var(--border2);border-radius:10px;padding:10px;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
.hp-link{display:block;word-break:break-all;padding:10px;border:1px solid var(--border2);border-radius:10px;background:var(--bg2,#0b1220);font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
.hp-prev{margin-top:10px;padding:16px;border:1px dashed var(--border2);border-radius:12px}</style></head><body>
<div class="top"><b>Laundromats<span>.eu</span></b><span class="muted">Pozvánka do hry</span><span class="sp"></span><span class="who">${nm}</span><a href="/admin/meetings" class="small">← Administrace</a></div>
<div class="wrap hp-wrap">
  <h2>🎮 Pozvánka do hry na cizí web</h2>
  <p class="muted small">Napište, kam proužek dáte. Hra si tu hodnotu uloží a v administraci hry (Statistiky → Odkud hráči přišli) pak uvidíte, ze které stránky hráč začal hrát. Pro každé místo použijte jinou hodnotu.</p>
  <div class="hp-row"><div><label>Kam proužek dáte</label><input id="hp-z" value="laundromats-uvod" maxlength="40" placeholder="např. compounder-home"></div>
    <button class="btn sm" id="hp-go">Vyrobit</button></div>
  <div class="hp-out">
    <h3>Odkaz (samotný, třeba do e-mailu nebo na tlačítko)</h3><div class="hp-link" id="hp-url"></div>
    <h3>Úryvek k vložení do stránky</h3><textarea id="hp-code" readonly></textarea>
    <button class="btn sec sm" id="hp-copy">Zkopírovat úryvek</button>
    <h3>Jak to bude vypadat</h3><div class="hp-prev" id="hp-prev"></div>
  </div>
</div>
<script>
var ZAKLAD=${JSON.stringify(ZAKLAD)};
function cist(z){return String(z||'').normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+\$/g,'').slice(0,40);}
function vyrob(){
  var z=cist(document.getElementById('hp-z').value);
  document.getElementById('hp-z').value=z;
  fetch('/admin/api/hra-snippet?zdroj='+encodeURIComponent(z)).then(function(r){return r.json();}).then(function(j){
    document.getElementById('hp-url').textContent=j.odkaz;
    document.getElementById('hp-code').value=j.snippet;
    document.getElementById('hp-prev').innerHTML=j.snippet;
  });
}
document.getElementById('hp-go').onclick=vyrob;
document.getElementById('hp-z').addEventListener('keydown',function(e){if(e.key==='Enter')vyrob();});
document.getElementById('hp-copy').onclick=function(){
  var t=document.getElementById('hp-code');t.select();
  navigator.clipboard.writeText(t.value).then(function(){var b=document.getElementById('hp-copy');b.textContent='Zkopírováno';setTimeout(function(){b.textContent='Zkopírovat úryvek';},1500);});
};
vyrob();
</script></body></html>`;
}

module.exports = function (app, ctx) {
  const { requireAdmin } = ctx;
  app.get('/admin/hra', requireAdmin, (req, res) => res.set('Cache-Control', 'no-store').type('html').send(stranka(req.admin)));
  app.get('/admin/api/hra-snippet', requireAdmin, (req, res) => {
    const z = zdrojOk((req.query || {}).zdroj);
    res.set('Cache-Control', 'no-store').json({ zdroj: z, odkaz: odkaz(z), snippet: snippet(z) });
  });
};
module.exports.odkaz = odkaz;
module.exports.snippet = snippet;
module.exports.zdrojOk = zdrojOk;
module.exports.ZAKLAD = ZAKLAD;
