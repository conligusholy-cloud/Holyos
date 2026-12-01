// Laundromats — Spolupráce Orlen. Data žijí v HolyOS (/api/auth/lm/orlen, AppSetting
// lm_orlen_partneri). Administrace: /admin/meetings → záložka 🛢 Orlen.
//
// K čemu to je: hledá se partner, který prádlomaty koupí a zainvestuje. Best Series
// je vyrobí a dodá, Orlen poskytne místa. Tahle záložka drží seznam těch partnerů
// a stav jednání s každým z nich. Zatím jen evidence — nic se odsud nerozesílá.
'use strict';
const express = require('express');
const jwt = require('jsonwebtoken');

module.exports = function (app, ctx) {
  const { HOLYOS_URL, LM_SECRET, requireAdmin } = ctx;
  const BASE = '/api/auth/lm/orlen';
  const tok = () => jwt.sign({ aud: 'holyos-api', iss: 'laundromats' }, LM_SECRET, { expiresIn: '1m' });
  async function hos(method, p, body) {
    if (!LM_SECRET) { const e = new Error('Chybí LM_SSO_SECRET'); e.status = 500; throw e; }
    const r = await fetch(HOLYOS_URL + BASE + p, { method,
      headers: Object.assign({ Authorization: 'Bearer ' + tok() }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || ('Orlen ' + r.status)); e.status = r.status >= 500 ? 502 : r.status; throw e; }
    return j;
  }
  const J = (fn) => (req, res) => Promise.resolve(fn(req, res))
    .then((j) => res.set('Cache-Control', 'no-store').json(j))
    .catch((e) => res.status(e.status || 502).json({ error: e.message || 'Seznam partnerů je dočasně nedostupný' }));
  const js = express.json({ limit: '256kb' });

  app.get('/admin/api/orlen', requireAdmin, J(() => hos('GET', '/')));
  app.post('/admin/api/orlen', requireAdmin, js, J((req) => hos('POST', '/', req.body || {})));
  app.post('/admin/api/orlen/:id(\\d+)/kontakt', requireAdmin, J((req) => hos('POST', '/' + req.params.id + '/kontakt')));
  app.post('/admin/api/orlen/:id(\\d+)/krok-hotovo', requireAdmin, J((req) => hos('POST', '/' + req.params.id + '/krok-hotovo')));
  app.post('/admin/api/orlen/:id(\\d+)/delete', requireAdmin, J((req) => hos('DELETE', '/' + req.params.id)));
};

module.exports.PANEL = `<div class="mt-orl" style="display:none">
  <div class="mt-bar"><h2>🛢 Spolupráce Orlen</h2><span style="flex:1"></span><button class="btn sm orl-new">+ Nový partner</button></div>
  <p class="muted small" style="margin:-6px 0 14px">Partneři, kteří by prádlomaty koupili a zainvestovali. Best Series je vyrobí a dodá, Orlen poskytne místa. Seznam je jen pro vás — nic se odsud zákazníkovi neposílá.</p>
  <div class="orl-sum"></div>
  <div class="orl-edit card" style="display:none"></div>
  <div class="orl-list card"></div>
</div>`;

module.exports.CSS = `.orl-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.orl-grid .w2{grid-column:span 2}.orl-grid .w4{grid-column:span 4}@media(max-width:900px){.orl-grid{grid-template-columns:1fr 1fr}.orl-grid .w4{grid-column:span 2}}
.orl-edit label{display:block;font-size:12.5px;color:var(--text2);margin-bottom:3px}.orl-edit input,.orl-edit select,.orl-edit textarea{width:100%;box-sizing:border-box;background:var(--bg2,#0b1220);color:var(--text);border:1px solid var(--border2);border-radius:8px;padding:7px 9px;font:inherit}
.orl-tbl{width:100%;border-collapse:collapse}.orl-tbl th,.orl-tbl td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--border);font-size:13.5px;vertical-align:top}.orl-tbl td.a{white-space:nowrap}.orl-tbl td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.orl-st{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;font-weight:700;border:1px solid var(--border2);white-space:nowrap}
.orl-st.oslovit{color:#94a3b8}.orl-st.osloven{color:#60a5fa;border-color:#60a5fa66}.orl-st.schuzka{color:#a78bfa;border-color:#a78bfa66}.orl-st.jedna{color:#fbbf24;border-color:#fbbf2466}.orl-st.dohodnuto{color:#22c55e;border-color:#22c55e66}.orl-st.odmitl{color:#f87171;border-color:#f8717166}
.orl-tbl tr.pryc td{opacity:.55}
.orl-kpi{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px}.orl-kpi div{flex:1;min-width:150px;border:1px solid var(--border);border-radius:10px;padding:9px 12px}
.orl-kpi b{display:block;font-size:19px;font-variant-numeric:tabular-nums}.orl-kpi span{font-size:12px;color:var(--text2)}
.orl-stale{color:#fbbf24}
.orl-krok b{font-weight:600}.orl-krok .t{font-size:12px;color:var(--text2);white-space:nowrap}.orl-krok.dnes .t{color:#fbbf24;font-weight:700}.orl-krok.po .t{color:#f87171;font-weight:700}.orl-krok button{margin-top:4px}`;

module.exports.JS = `(function(){
var root=document.getElementById('mt'),P=root.querySelector('.mt-orl');if(!P)return;
var list=null,cur=null;
var ST={oslovit:'oslovit',osloven:'osloven',schuzka:'schůzka',jedna:'jedná se',dohodnuto:'dohodnuto',odmitl:'odmítl'};
var PORADI=['oslovit','osloven','schuzka','jedna','dohodnuto','odmitl'];
function req(u,b){return fetch(u,{method:b===undefined?'GET':'POST',headers:b===undefined?{}:{'Content-Type':'application/json'},body:b===undefined?undefined:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||('Chyba '+r.status));return j;});});}
function e(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function cis(n){return (n==null||n==='')?'—':Number(n).toLocaleString('cs-CZ');}
function den(s){return s?new Date(s+'T00:00:00').toLocaleDateString('cs-CZ',{day:'numeric',month:'numeric',year:'numeric'}):'—';}
// Kolik dní je od posledního kontaktu. Nad třicet dní jednání usnulo a svítí.
function dnu(s){if(!s)return null;return Math.floor((Date.now()-new Date(s+'T00:00:00').getTime())/86400000);}
// Termín dalšího kroku: „út 3. 12. 14:30“ + stav (dnes / po termínu)
function krokCell(p){
 if(!p.krok&&!p.krok_at)return '<td class="small muted">—</td>';
 var t=p.krok_at?new Date(p.krok_at.length===10?p.krok_at+'T00:00:00':p.krok_at):null,cls='',txt='';
 if(t&&!isNaN(t)){var dnes=new Date();dnes.setHours(0,0,0,0);var den0=new Date(t);den0.setHours(0,0,0,0);
  cls=den0<dnes?' po':(den0.getTime()===dnes.getTime()?' dnes':'');
  txt=t.toLocaleDateString('cs-CZ',{weekday:'short',day:'numeric',month:'numeric',year:'numeric'})+(p.krok_at.length>10?' '+t.toLocaleTimeString('cs-CZ',{hour:'2-digit',minute:'2-digit'}):'')+(cls===' po'?' · po termínu':cls===' dnes'?' · dnes':'');}
 return '<td class="small orl-krok'+cls+'"><b>'+e(p.krok||'—')+'</b>'+(txt?'<div class="t">'+txt+'</div>':'')+'<div><button class="btn sec sm" data-orl-krok="'+p.id+'" title="Krok je splněný — zapíše se do historie a pole se vyprázdní">✓ Hotovo</button></div></td>';}
function souhrn(){
 var w=P.querySelector('.orl-sum');if(!list){w.innerHTML='';return;}
 var zive=list.filter(function(p){return p.stav!=='odmitl';});
 var dohodnuti=list.filter(function(p){return p.stav==='dohodnuto';});
 var kusuD=dohodnuti.reduce(function(a,p){return a+(p.kusu||0);},0);
 var kusuZ=zive.reduce(function(a,p){return a+(p.kusu||0);},0);
 var invD=dohodnuti.reduce(function(a,p){return a+(p.investice||0);},0);
 w.innerHTML='<div class="orl-kpi">'
  +'<div><b>'+cis(zive.length)+'</b><span>partnerů v jednání</span></div>'
  +'<div><b>'+cis(dohodnuti.length)+'</b><span>dohodnuto</span></div>'
  +'<div><b>'+cis(kusuD)+' <span style="font-size:13px;color:var(--text2)">z '+cis(kusuZ)+'</span></b><span>prádlomatů dohodnuto / v jednání</span></div>'
  +'<div><b>'+cis(invD)+' Kč</b><span>dohodnutá investice</span></div></div>';}
function renderList(){
 var w=P.querySelector('.orl-list');
 if(!list){w.innerHTML='<div class="muted">Načítám…</div>';return;}
 if(!list.length){w.innerHTML='<div class="muted">Zatím žádný partner. Klikněte na „+ Nový partner“.</div>';return;}
 w.innerHTML='<table class="orl-tbl"><thead><tr><th>Firma / osoba</th><th>Kontakt</th><th>Region</th><th class="num">Prádlomatů</th><th class="num">Investice</th><th>Stav</th><th>Další krok</th><th>Poslední kontakt</th><th></th></tr></thead><tbody>'
 +list.map(function(p){
   var d=dnu(p.kontakt_at),spi=(d!=null&&d>30&&p.stav!=='dohodnuto'&&p.stav!=='odmitl');
   return '<tr'+(p.stav==='odmitl'?' class="pryc"':'')+'>'
    +'<td><b>'+e(p.firma||p.osoba)+'</b>'+(p.firma&&p.osoba?'<div class="muted small">'+e(p.osoba)+'</div>':'')
      +(p.poznamka?'<div class="muted small">'+e(p.poznamka.length>120?p.poznamka.slice(0,120)+'…':p.poznamka)+'</div>':'')+'</td>'
    +'<td class="small">'+(p.email?'<a href="mailto:'+e(p.email)+'">'+e(p.email)+'</a>':'—')+(p.telefon?'<div class="muted">'+e(p.telefon)+'</div>':'')+'</td>'
    +'<td class="small">'+e(p.region||'—')+'</td>'
    +'<td class="num">'+cis(p.kusu)+'</td>'
    +'<td class="num">'+(p.investice?cis(p.investice)+' Kč':'—')+'</td>'
    +'<td><span class="orl-st '+e(p.stav)+'">'+e(ST[p.stav]||p.stav)+'</span></td>'
    +krokCell(p)
    +'<td class="small'+(spi?' orl-stale':'')+'">'+den(p.kontakt_at)+(d!=null?'<div class="muted">před '+d+' dny</div>':'')+'</td>'
    +'<td class="a"><button class="btn sec sm" data-orl-kont="'+p.id+'" title="Zapsat, že jsem se dnes ozval">✓ Ozval jsem se</button> '
      +'<button class="btn sec sm" data-orl-edit="'+p.id+'">Upravit</button> '
      +'<button class="btn sec sm" data-orl-del="'+p.id+'" title="Smazat" style="color:#f87171">🗑</button></td></tr>';
 }).join('')+'</tbody></table>';}
function form(p){
 cur=p||{stav:'oslovit'};
 var b=P.querySelector('.orl-edit');b.style.display='';
 b.innerHTML='<div class="mt-bar"><h3 style="margin:0">'+(cur.id?'Upravit partnera':'Nový partner')+'</h3><span style="flex:1"></span><button class="btn sec sm orl-close">Zavřít</button></div>'
  +'<div class="orl-grid" style="margin-top:10px">'
  +'<div class="w2"><label>Firma</label><input data-f="firma" maxlength="160" value="'+e(cur.firma||'')+'"></div>'
  +'<div class="w2"><label>Kontaktní osoba</label><input data-f="osoba" maxlength="160" value="'+e(cur.osoba||'')+'"></div>'
  +'<div class="w2"><label>E-mail</label><input data-f="email" maxlength="160" value="'+e(cur.email||'')+'"></div>'
  +'<div class="w2"><label>Telefon</label><input data-f="telefon" maxlength="60" value="'+e(cur.telefon||'')+'"></div>'
  +'<div class="w2"><label>Region / lokality, kde by investoval</label><input data-f="region" maxlength="200" placeholder="např. Morava, Olomoucký a Zlínský kraj" value="'+e(cur.region||'')+'"></div>'
  +'<div><label>Prádlomatů (ks)</label><input data-f="kusu" type="number" min="1" value="'+e(cur.kusu||'')+'"></div>'
  +'<div><label>Investice (Kč)</label><input data-f="investice" type="number" min="1" value="'+e(cur.investice||'')+'"></div>'
  +'<div class="w2"><label>Stav jednání</label><select data-f="stav">'+PORADI.map(function(k){return '<option value="'+k+'"'+(cur.stav===k?' selected':'')+'>'+ST[k]+'</option>';}).join('')+'</select></div>'
  +'<div class="w2"><label>Poslední kontakt</label><input data-f="kontakt_at" type="date" value="'+e(cur.kontakt_at||'')+'"></div>'
  +'<div class="w2"><label>Další krok — na čem jsme se domluvili</label><input data-f="krok" maxlength="300" placeholder="např. poslat nabídku na 10 ks, schůzka v Praze, zavolat po poradě" value="'+e(cur.krok||'')+'"></div>'
  +'<div class="w2"><label>Termín dalšího kroku (datum a čas)</label><input data-f="krok_at" type="datetime-local" value="'+e(cur.krok_at||'')+'" style="color-scheme:dark"></div>'
  +'<div class="w4"><label>Poznámka</label><textarea data-f="poznamka" rows="4" maxlength="4000" placeholder="Co kdo řekl, co se slíbilo, na čem to stojí…">'+e(cur.poznamka||'')+'</textarea></div>'
  +'</div>'
  +(cur.historie&&cur.historie.length?'<p class="muted small" style="margin:10px 0 0">Historie: '+cur.historie.slice(-6).map(function(h){return (h.krok?'✓ '+e(h.krok):(ST[h.z]||h.z)+' → '+(ST[h.na]||h.na))+' ('+new Date(h.at).toLocaleDateString('cs-CZ')+')';}).join(', ')+'</p>':'')
  +'<div style="margin-top:12px"><button class="btn orl-save">Uložit</button></div>';
 b.scrollIntoView({behavior:'smooth',block:'nearest'});}
function sber(){var o=cur.id?{id:cur.id}:{};P.querySelectorAll('.orl-edit [data-f]').forEach(function(i){o[i.getAttribute('data-f')]=i.value;});return o;}
function load(){return req('/admin/api/orlen').then(function(j){list=j.partneri||[];souhrn();renderList();}).catch(function(er){P.querySelector('.orl-list').innerHTML='<div class="muted" style="color:#f87171">'+e(er.message)+'</div>';});}
P.querySelector('.orl-new').onclick=function(){form(null);};
P.addEventListener('click',function(ev){
 var t=ev.target;
 if(t.closest('.orl-close')){P.querySelector('.orl-edit').style.display='none';cur=null;return;}
 if(t.closest('.orl-save')){var btn=t.closest('.orl-save');btn.disabled=true;
   req('/admin/api/orlen',sber()).then(function(){P.querySelector('.orl-edit').style.display='none';cur=null;return load();})
    .catch(function(er){alert(er.message);}).then(function(){btn.disabled=false;});return;}
 var ed=t.closest('[data-orl-edit]');if(ed){var id=+ed.getAttribute('data-orl-edit');form(list.filter(function(x){return x.id===id;})[0]);return;}
 var kr=t.closest('[data-orl-krok]');if(kr){kr.disabled=true;req('/admin/api/orlen/'+kr.getAttribute('data-orl-krok')+'/krok-hotovo',{}).then(load).catch(function(er){alert(er.message);kr.disabled=false;});return;}
 var ko=t.closest('[data-orl-kont]');if(ko){ko.disabled=true;req('/admin/api/orlen/'+ko.getAttribute('data-orl-kont')+'/kontakt',{}).then(load).catch(function(er){alert(er.message);});return;}
 var de=t.closest('[data-orl-del]');if(de){var p=list.filter(function(x){return x.id===+de.getAttribute('data-orl-del');})[0]||{};
   if(!confirm('Smazat partnera '+(p.firma||p.osoba||'')+'? Zpět to nevrátíte.'))return;
   req('/admin/api/orlen/'+de.getAttribute('data-orl-del')+'/delete',{}).then(load).catch(function(er){alert(er.message);});return;}
});
window.__lmOrlenLoad=function(){if(list===null)load();};
if(P.style.display!=='none')load(); // obnovení stránky (F5) na záložce Orlen
})();`;
