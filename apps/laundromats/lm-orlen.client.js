(function(){
var root=document.getElementById('mt'),P=root&&root.querySelector('.mt-orl');if(!P)return;
var list=null,cur=null,T=null,OPEN={},SP=[],ME='';
function loadSp(){return req('/admin/api/orlen/spravci').then(function(j){SP=j.spravci||[];ME=j.me||'';}).catch(function(){});}
function spName(em){var m=SP.filter(function(x){return x.email&&x.email.toLowerCase()===String(em||'').toLowerCase();})[0];return m?m.jmeno:'';}
var ST={oslovit:'oslovit',nedovolano:'nedovoláno',osloven:'osloven',schuzka:'schůzka',jedna:'jedná se',dohodnuto:'dohodnuto',odmitl:'odmítl'};
var PORADI=['oslovit','nedovolano','osloven','schuzka','jedna','dohodnuto','odmitl'];
var TYP={hovor:'📞 Hovor',email:'✉️ E-mail',schuzka:'🤝 Schůzka',zprava:'💬 Zpráva',jine:'📝 Jiné'};
var SMER={ven:'my → oni',dovnitr:'oni → nám'};
function req(u,b){return fetch(u,{method:b===undefined?'GET':'POST',headers:b===undefined?{}:{'Content-Type':'application/json'},body:b===undefined?undefined:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||('Chyba '+r.status));return j;});});}
function e(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function cis(n){return (n==null||n==='')?'—':Number(n).toLocaleString('cs-CZ');}
function den(s){return s?new Date(s+'T00:00:00').toLocaleDateString('cs-CZ',{day:'numeric',month:'numeric',year:'numeric'}):'—';}
function dnu(s){if(!s)return null;return Math.floor((Date.now()-new Date(s+'T00:00:00').getTime())/86400000);}
function dt(s){if(!s)return '—';var d=new Date(s.length===10?s+'T00:00:00':s);if(isNaN(d))return e(s);return d.toLocaleDateString('cs-CZ',{day:'numeric',month:'numeric',year:'numeric'})+(s.length>10?' '+d.toLocaleTimeString('cs-CZ',{hour:'2-digit',minute:'2-digit'}):'');}
function nowLocal(){var d=new Date();d.setMinutes(d.getMinutes()-d.getTimezoneOffset());return d.toISOString().slice(0,16);}
function byId(id){return (list||[]).filter(function(x){return x.id===id;})[0];}
function spShow(p){return p.spravce_jmeno||spName(p.spravce_email)||p.spravce_email||'';}
function spCell(p){
 var vol=SP.filter(function(x){return /Holý/i.test(x.jmeno);});if(!vol.length)vol=SP;
 var cur=String(p.spravce_email||'').toLowerCase(),has=!cur||vol.some(function(x){return x.email.toLowerCase()===cur;});
 return '<select class="orl-sp" data-orl-sp="'+p.id+'" title="Kdo má kontakt na starost (z jeho jména odcházejí e-maily)"><option value="">—</option>'
  +(has?'':'<option value="'+e(p.spravce_email)+'" selected>'+e(spShow(p))+'</option>')
  +vol.map(function(x){return '<option value="'+e(x.email)+'"'+(x.email.toLowerCase()===cur?' selected':'')+'>'+e(x.jmeno)+'</option>';}).join('')+'</select>';}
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
  +'<div><b>'+cis(invD)+' Kč</b><span>dohodnutá investice</span></div></div>';
 feedback();}

// ── Zpětná vazba: kdo dostal e-mail, kdo ho otevřel a kdo se podíval na web ──
var FB={f:'all',open:true};
function maxAt(arr){return (arr||[]).reduce(function(a,x){return x&&x.at&&x.at>a?x.at:a;},'');}
function fbData(p){
 var sent=(p.komunikace||[]).filter(function(k){return k.typ==='email'&&k.smer==='ven';});
 var pr=p.precteno||[],ms={};pr.forEach(function(x){ms[x.m||x.at]=1;});
 var vis=(p.navstevy||[]).filter(function(v){return !v.bot&&!v.test;});
 var d={p:p,sent:sent.length,lastSent:maxAt(sent),opened:Object.keys(ms).length,real:pr.some(function(x){return !x.proxy;}),lastOpen:maxAt(pr),
  visits:vis.length,lastVis:maxAt(vis),device:vis.length?vis[vis.length-1].device:''};
 d.last=[d.lastSent,d.lastOpen,d.lastVis].sort().pop();
 d.cat=d.visits>0?'click':(d.opened>0?'open':(d.sent>0?'wait':'none'));
 return d;}
function feedback(){
 var w=P.querySelector('.orl-fb');if(!w)return;if(!list){w.innerHTML='';return;}
 var D=list.map(fbData).filter(function(d){return d.cat!=='none';});
 if(!D.length){w.innerHTML='';return;}
 var sentP=D.filter(function(d){return d.sent>0;}).length||D.length;
 var otev=D.filter(function(d){return d.opened>0||d.visits>0;}).length,klik=D.filter(function(d){return d.visits>0;}).length,wait=D.filter(function(d){return d.cat==='wait';}).length;
 var mails=D.reduce(function(a,d){return a+d.sent;},0),pct=function(n){return sentP?Math.round(n/sentP*100):0;};
 var h='<div class="orl-fbh"><h3>📈 Zpětná vazba — přehled</h3><span class="muted small">kdo dostal e-mail, kdo ho otevřel a kdo se podíval na web</span><span style="flex:1"></span><button class="btn sec sm" data-orl-fbtoggle="1">'+(FB.open?'Skrýt':'Zobrazit')+'</button></div>';
 if(FB.open){
  h+='<div class="orl-fbk">'
   +'<div><b>'+cis(sentP)+'</b><span>partnerů, kterým odešel e-mail ('+cis(mails)+' e-mailů celkem)</span></div>'
   +'<div><b>'+cis(otev)+' <span class="pct">'+pct(otev)+' %</span></b><span>otevřelo e-mail nebo web</span><div class="bar"><i style="width:'+pct(otev)+'%"></i></div></div>'
   +'<div><b>'+cis(klik)+' <span class="pct">'+pct(klik)+' %</span></b><span>proklikalo na web</span><div class="bar"><i style="width:'+pct(klik)+'%"></i></div></div>'
   +'<div><b style="color:#fbbf24">'+cis(wait)+'</b><span>bez reakce — vhodné připomenout</span></div></div>';
  var F=[['all','Všichni ('+D.length+')'],['click','Prokliknuli web ('+klik+')'],['open','Jen otevřeli e-mail ('+D.filter(function(d){return d.cat==='open';}).length+')'],['wait','Bez reakce ('+wait+')']];
  h+='<div class="orl-fbf">'+F.map(function(x){return '<button class="btn sec sm'+(FB.f===x[0]?' on':'')+'" data-orl-fbf="'+x[0]+'">'+x[1]+'</button>';}).join('')+'</div>';
  var rows=D.filter(function(d){return FB.f==='all'||d.cat===FB.f;});
  var ord={click:0,open:1,wait:2};
  rows.sort(function(a,b){return ord[a.cat]-ord[b.cat]||String(b.last).localeCompare(String(a.last));});
  h+='<table class="orl-fbt"><thead><tr><th>Firma / osoba</th><th>Stav</th><th>E-mail odeslán</th><th>E-mail otevřen</th><th>Web otevřen</th></tr></thead><tbody>'
   +(rows.length?rows.map(function(d){var p=d.p;
    return '<tr data-orl-fbgo="'+p.id+'" title="Klikněte pro otevření detailu partnera"><td><b>'+e(p.firma||p.osoba)+'</b>'+(p.firma&&p.osoba?'<div class="muted small">'+e(p.osoba)+'</div>':'')+'</td>'
     +'<td><span class="orl-st '+e(p.stav)+'">'+e(ST[p.stav]||p.stav)+'</span></td>'
     +'<td>'+(d.sent?'<span class="y">✓ '+d.sent+'×</span><div class="muted small">'+dt(d.lastSent)+'</div>':'<span class="n">—</span>')+'</td>'
     +'<td>'+(d.opened?'<span class="y">✓ '+d.opened+'×</span><div class="muted small">'+dt(d.lastOpen)+(d.real?'':' · mohlo se načíst předem')+'</div>':(d.sent?'<span class="w">zatím ne</span>':'<span class="n">—</span>'))+'</td>'
     +'<td>'+(d.visits?'<span class="y">✓ '+d.visits+'×</span><div class="muted small">'+dt(d.lastVis)+(d.device?' · '+e(d.device):'')+'</div>':(d.sent?'<span class="w">zatím ne</span>':'<span class="n">—</span>'))+'</td></tr>';}).join('')
    :'<tr><td colspan="5" class="muted" style="padding:12px">Nikdo v této skupině.</td></tr>')
   +'</tbody></table><div class="muted small" style="margin-top:6px">„Otevřen“ = načetl se neviditelný obrázek v e-mailu (některé poštovní programy ho načtou předem, takže jde o pravděpodobné přečtení). „Web“ = klik na odkaz z e-mailu, boti a testovací otevření se nepočítají.</div>';}
 w.innerHTML=h;}

// ── Rozkliknutý detail společnosti: osoby + historie komunikace ──
function osobaHtml(p,o){
 return '<div class="orl-os" data-oid="'+e(o.id)+'"><div><b>'+e(o.jmeno)+'</b>'+(o.role?' <span class="muted">· '+e(o.role)+'</span>':'')+'</div>'
  +'<div class="small">'+(o.email?'<a href="mailto:'+e(o.email)+'">'+e(o.email)+'</a>':'')+(o.email&&o.telefon?' · ':'')+(o.telefon?e(o.telefon):'')+(!o.email&&!o.telefon?'<span class="muted">bez kontaktu</span>':'')+'</div>'
  +(o.poznamka?'<div class="muted small">'+e(o.poznamka)+'</div>':'')
  +'<div class="orl-os-a"><button class="btn sec sm" data-orl-oedit="'+p.id+':'+e(o.id)+'">Upravit</button> <button class="btn sec sm" data-orl-odel="'+p.id+':'+e(o.id)+'" style="color:#f87171">🗑</button></div></div>';}
function osobaForm(p,o){
 o=o||{};
 return '<div class="orl-osf card" data-pid="'+p.id+'" data-oid="'+e(o.id||'')+'"><div class="orl-grid">'
  +'<div class="w2"><label>Jméno *</label><input data-of="jmeno" maxlength="160" value="'+e(o.jmeno||'')+'"></div>'
  +'<div class="w2"><label>Pozice / role</label><input data-of="role" maxlength="120" placeholder="např. investiční ředitel, asistentka" value="'+e(o.role||'')+'"></div>'
  +'<div class="w2"><label>E-mail</label><input data-of="email" maxlength="160" value="'+e(o.email||'')+'"></div>'
  +'<div class="w2"><label>Telefon</label><input data-of="telefon" maxlength="60" value="'+e(o.telefon||'')+'"></div>'
  +'<div class="w4"><label>Poznámka</label><input data-of="poznamka" maxlength="1000" placeholder="např. doporučil ji recepční, je to ta správná osoba pro investice" value="'+e(o.poznamka||'')+'"></div></div>'
  +'<div style="margin-top:8px"><button class="btn sm" data-orl-osave="'+p.id+'">Uložit osobu</button> <button class="btn sec sm" data-orl-ocancel="1">Zrušit</button></div></div>';}
function timeline(p){
 var it=[];
 (p.komunikace||[]).forEach(function(k){it.push({at:k.at,k:k});});
 (p.historie||[]).forEach(function(h){it.push({at:h.at,h:h});});
 (p.navstevy||[]).filter(function(v){return !v.bot;}).forEach(function(v){it.push({at:v.at,v:v});});
 (p.precteno||[]).forEach(function(v){it.push({at:v.at,r:v});});
 it.sort(function(a,b){return String(b.at||'').localeCompare(String(a.at||''));});
 if(!it.length)return '<div class="muted small">Zatím žádná zapsaná komunikace.</div>';
 return it.map(function(x){
  if(x.k){var k=x.k;return '<div class="orl-tl"><div class="orl-tl-h"><b>'+(TYP[k.typ]||TYP.jine)+'</b> <span class="muted">· '+(SMER[k.smer]||'')+'</span>'+(k.osoba?' · <b>'+e(k.osoba)+'</b>':'')+'<span class="muted" style="margin-left:auto">'+dt(k.at)+(k.kdo?' · '+e(k.kdo):'')+'</span><button class="btn sec sm" data-orl-kdel="'+p.id+':'+e(k.id)+'" title="Smazat záznam" style="color:#f87171;padding:0 6px">🗑</button></div><div class="orl-tl-t">'+e(k.text)+'</div></div>';}
  if(x.r)return '<div class="orl-tl sys"><div class="orl-tl-h"><span>📬 E-mail se načetl v poštovním klientu <span class="muted">· '+(x.r.proxy?'přes proxy (mohlo se načíst předem)':'pravděpodobně přečten')+'</span></span><span class="muted" style="margin-left:auto">'+dt(x.r.at)+'</span></div></div>';
  if(x.v)return '<div class="orl-tl sys"><div class="orl-tl-h"><span>'+(x.v.test?'🧪 Test (vaše otevření odkazu)':'👀 Otevřel(a) odkaz na stránky Laundromats')+' <span class="muted">· '+e(x.v.device||'')+'</span></span><span class="muted" style="margin-left:auto">'+dt(x.v.at)+'</span><button class="btn sec sm" data-orl-nsdel="'+p.id+':'+e(x.v.at)+'" title="Odebrat tento záznam" style="color:#f87171;padding:0 6px">🗑</button></div></div>';
  var h=x.h;return '<div class="orl-tl sys"><div class="orl-tl-h"><span class="muted">⚙ '+(h.krok?'Krok splněn: '+e(h.krok):'Stav: '+e(ST[h.z]||h.z)+' → '+e(ST[h.na]||h.na))+'</span><span class="muted" style="margin-left:auto">'+dt(h.at)+'</span></div></div>';
 }).join('');}
var PRESETS={
 prvni:{l:'První kontakt',t:'První kontakt: představ nás, pošli odkaz na stránky Laundromats a úvodní informace o spolupráci s Orlenem. Hledáme strategického kapitálového partnera, který by nám pomohl projekt realizovat. Navrhni krátký hovor nebo schůzku.'},
 po_hovoru:{l:'Po telefonátu',t:'Navazuji na telefonát — zavolal jsem na obecný kontakt firmy a přepojili mě na tuto osobu. Stručně představ projekt prádlomatů a spolupráci s Orlenem (hledáme strategického kapitálového partnera), pošli odkaz na stránky a navrhni hovor.'},
 pripomenuti:{l:'Připomenutí',t:'Zdvořilé připomenutí po našem předchozím e-mailu o spolupráci s Orlenem a hledání strategického kapitálového partnera. Bez nátlaku, krátce, nabídni hovor nebo schůzku.'},
 schuzka:{l:'Pozvání na schůzku',t:'Pozvi na osobní nebo online schůzku, kde představíme projekt prádlomatů, model spolupráce s Orlenem a roli kapitálového partnera. Navrhni, ať odpoví s termíny, které mu vyhovují.'}};
// ── Koncept e-mailu: ukládá se na server (přežije obnovení stránky i přepnutí zařízení) ──
var KT={};
function mfGet(mb){var m={};mb.querySelectorAll('[data-mf]').forEach(function(i){var k=i.getAttribute('data-mf');if(k!=='test_na')m[k]=i.value;});return m;}
function applyDraft(root,p){
 var mb=root&&root.querySelector('.orl-mail');if(!mb||!p||!p.koncept)return;
 Object.keys(p.koncept).forEach(function(k){var i=mb.querySelector('[data-mf='+k+']');if(i&&p.koncept[k]!=null&&k!=='at')i.value=p.koncept[k];});
 var st=mb.querySelector('.orl-kon');if(st)st.textContent='💾 Rozepsaný koncept z '+dt(p.koncept.at);}
function saveDraft(mb,silent){
 var pid=+mb.getAttribute('data-pid'),m=mfGet(mb),st=mb.querySelector('.orl-kon');
 return req('/admin/api/orlen/'+pid+'/koncept',m).then(function(j){var p=byId(pid);if(p)p.koncept=j.koncept;if(st){st.style.color='';st.textContent='💾 Koncept uložen '+dt(j.koncept&&j.koncept.at);}})
  .catch(function(er){if(st){st.style.color='#f87171';st.textContent='Koncept se neuložil: '+er.message;}});}
// ── Pohyb partnera po webu (události z track.js po otevření jedinečného odkazu) ──
var WEB={};
function tm(a){var d=new Date(a);return isNaN(d)?'':d.toLocaleTimeString('cs-CZ',{hour:'2-digit',minute:'2-digit',second:'2-digit'});}
function durMs(ms){var s=Math.round((ms||0)/1000);return s>=60?Math.floor(s/60)+' min '+(s%60)+' s':s+' s';}
var WK={vstup:'🚪',stranka:'📄',klik:'👆',sekce:'👁',konec:'⏹',jine:'•'};
function webBody(ss,pid){
 if(ss===undefined)return '<div class="muted small">Načítám…</div>';
 if(!ss.length)return '<div class="muted small">Partner zatím na webu nebyl (odkaz z e-mailu ještě nikdo neotevřel).</div>';
 return ss.map(function(v,i){
  var rows=v.timeline.map(function(x){
   var t='<span class="muted">'+tm(x.at)+'</span> '+WK[x.k]+' ';
   if(x.k==='konec')return '<div class="orl-wr">'+t+'Opustil(a) stránku · aktivní '+durMs(x.ms)+' · odscrollováno '+x.depth+' %</div>';
   if(x.k==='klik')return '<div class="orl-wr">'+t+'Klik: <b>'+e(x.txt)+'</b>'+(x.sec?' <span class="muted">· sekce '+e(x.sec)+'</span>':'')+(x.cta?' <span class="orl-chip">tlačítko</span>':'')+'</div>';
   if(x.k==='stranka')return '<div class="orl-wr">'+t+'Stránka: <b>'+e(x.txt||x.path)+'</b> <span class="muted">'+e(x.path||'')+'</span></div>';
   if(x.k==='sekce')return '<div class="orl-wr">'+t+'Prohlédl(a) sekci: '+e(x.txt)+'</div>';
   return '<div class="orl-wr">'+t+e(x.txt||'')+'</div>';}).join('');
  var zz=(v.zaznamy||[]).map(function(z){return '<button class="btn sec sm" data-orl-replay="'+pid+'|'+e(z.view)+'" title="Přehrát pohyb myši / prstu na této stránce">▶ Přehrát '+e(z.path||'stránku')+'</button>';}).join(' ');
  return '<details class="orl-ws'+(v.test?' tst':'')+'"'+(i===0?' open':'')+'><summary>'+(v.test?'🧪 Test · ':'')+'<b>'+dt(v.start)+'</b> · '+(v.device==='mobil'?'📱':'💻')+' '+v.device+' · '+(v.ms?durMs(v.ms):'—')+' · '+v.pages+' stránek · '+v.clicks+' kliků'+(v.depth?' · scroll '+v.depth+' %':'')+(v.ip?' <span class="muted">· IP '+e(v.ip)+'</span>':'')+'</summary>'
   +'<div style="margin:8px 0;display:flex;gap:6px;flex-wrap:wrap">'+zz+'<button class="btn sec sm" data-orl-skryt="'+pid+'|'+e(v.sid)+'" title="Odebere tuto návštěvu z přehledu (např. když jste to byli vy)" style="margin-left:auto">🚫 Nebyl to partner</button></div>'
   +'<div class="orl-wl">'+rows+'</div></details>';}).join('');}
function webHtml(p){return '<div class="orl-web card" data-pid="'+p.id+'" style="margin-top:14px"><div class="orl-dh"><b>🌐 Návštěva na webu</b><button class="btn sec sm" data-orl-webref="'+p.id+'">↻ Obnovit</button></div><div class="orl-webbody">'+webBody(WEB[p.id],p.id)+'</div></div>';}
function loadWeb(id){return req('/admin/api/orlen/'+id+'/aktivita').then(function(j){WEB[id]=j.sessions||[];var b=P.querySelector('.orl-web[data-pid="'+id+'"] .orl-webbody');if(b)b.innerHTML=webBody(WEB[id],id);}).catch(function(er){var b=P.querySelector('.orl-web[data-pid="'+id+'"] .orl-webbody');if(b)b.innerHTML='<div class="muted small" style="color:#f87171">'+e(er.message)+'</div>';});}

// ── Přehrání pohybu myši / prstu partnera na stránce (iframe stránky + kurzor) ──
function replay(pid,view){req('/admin/api/orlen/'+pid+'/zaznam/'+encodeURIComponent(view)).then(function(j){
 var mv=j.mv||[];if(!mv.length){alert('Záznam pohybu není k dispozici.');return;}
 var vw=j.vw||1200,vh=j.vh||800;mv.forEach(function(m){if(m[1]===3&&m[0]===0){vw=m[2]||vw;vh=m[3]||vh;}});
 var src=(j.path||'/cesta')+((j.path||'').indexOf('?')<0?'?':'&')+'nt=1';
 var ov=document.createElement('div');ov.style.cssText='position:fixed;inset:0;z-index:3000;background:rgba(0,0,0,.82);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:10px;gap:8px';
 var sc=Math.min(1,(innerWidth-30)/vw,(innerHeight-120)/vh);
 ov.innerHTML='<div style="display:flex;gap:10px;align-items:center;color:#fff;font-size:13px;flex-wrap:wrap;justify-content:center"><b>Záznam pohybu — '+e(j.path||'')+'</b><button class="btn sm rp-play" type="button">⏸</button><select class="rp-sp"><option value="1">1×</option><option value="2" selected>2×</option><option value="4">4×</option><option value="8">8×</option></select><input class="rp-rng" type="range" min="0" max="1000" value="0" style="width:min(380px,50vw)"><span class="rp-t">0:00</span><button class="btn sec sm rp-x" type="button">✕ Zavřít</button></div>'
 +'<div style="position:relative;overflow:hidden;background:#fff;width:'+Math.round(vw*sc)+'px;height:'+Math.round(vh*sc)+'px;border-radius:6px"><div style="position:absolute;left:0;top:0;width:'+vw+'px;height:'+vh+'px;transform:scale('+sc+');transform-origin:0 0"><iframe class="rp-fr" src="'+e(src)+'" style="width:'+vw+'px;height:'+vh+'px;border:0;pointer-events:none"></iframe><div class="rp-cur" style="position:absolute;left:0;top:0;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(239,68,68,.75);border:2px solid #fff;box-shadow:0 0 6px rgba(0,0,0,.5);pointer-events:none;display:none"></div></div></div>';
 document.body.appendChild(ov);var fr=ov.querySelector('.rp-fr'),cu=ov.querySelector('.rp-cur'),pl=ov.querySelector('.rp-play'),rg=ov.querySelector('.rp-rng'),tl=ov.querySelector('.rp-t'),sp=ov.querySelector('.rp-sp');
 var total=mv[mv.length-1][0]+500,t=0,idx=0,run=true,ready=false,sy=0,cx=0,cy=0,lt=0,raf=0;
 function fmt(ms){var s=Math.round(ms/1000);return Math.floor(s/60)+':'+('0'+(s%60)).slice(-2);}
 function show(){cu.style.display='';cu.style.left=cx+'px';cu.style.top=(cy-sy)+'px';}
 function apply(m){if(m[1]===0){cx=m[2];cy=m[3];show();}else if(m[1]===1){sy=m[2];try{fr.contentWindow.scrollTo(0,sy);}catch(x){}show();}else if(m[1]===2){cx=m[2];cy=m[3];show();cu.style.background='rgba(34,197,94,.9)';setTimeout(function(){cu.style.background='rgba(239,68,68,.75)';},250);}}
 function seek(to){t=to;idx=0;sy=0;cx=0;cy=0;try{fr.contentWindow.scrollTo(0,0);}catch(x){}while(idx<mv.length&&mv[idx][0]<=t){apply(mv[idx]);idx++;}}
 function frame(n){raf=requestAnimationFrame(frame);var d=n-lt;lt=n;if(!run||!ready)return;if(d>200)d=16;t+=d*Number(sp.value);if(idx<mv.length&&mv[idx][0]-t>2500)t=mv[idx][0]-400;while(idx<mv.length&&mv[idx][0]<=t){apply(mv[idx]);idx++;}
  if(t>=total){t=total;run=false;pl.textContent='▶';}rg.value=Math.round(t/total*1000);tl.textContent=fmt(t)+' / '+fmt(total);}
 fr.addEventListener('load',function(){setTimeout(function(){ready=true;},600);});
 pl.onclick=function(){if(t>=total)seek(0);run=!run;pl.textContent=run?'⏸':'▶';};
 rg.oninput=function(){seek(Number(rg.value)/1000*total);};
 function close(){cancelAnimationFrame(raf);ov.remove();}
 ov.querySelector('.rp-x').onclick=close;ov.addEventListener('click',function(ev){if(ev.target===ov)close();});
 raf=requestAnimationFrame(frame);
}).catch(function(er){alert(er.message);});}
function mailBox(p){
 var prij=[];if(p.email)prij.push({e:p.email,n:p.osoba||p.firma||'obecný kontakt'});
 (p.osoby||[]).forEach(function(o){if(o.email)prij.push({e:o.email,n:o.jmeno+(o.role?' ('+o.role+')':'')});});
 var lpf=function(em){return String(em||'').split('@')[0].toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9._-]/g,'');};
 var od=p.spravce_email?((p.spravce_jmeno||spName(p.spravce_email)||'')+' <'+lpf(p.spravce_email)+'@laundromats.eu> · odpovědi půjdou na '+p.spravce_email):'<span class="muted">není nastaven správce — odejde z vaší schránky ('+e(ME||'výchozí')+')</span>';
 var nav=(p.navstevy||[]).filter(function(v){return !v.bot&&!v.test;}),sent=(p.komunikace||[]).filter(function(k){return k.typ==='email'&&k.smer==='ven';}).length;
 var rd=(p.precteno||[]).length,st=(nav.length?'👀 Odkaz otevřen '+nav.length+'×, naposledy '+dt(nav[nav.length-1].at):(sent?'Odkaz zatím nikdo neotevřel':''))+(rd?(nav.length?' · ':'')+'📬 e-mail načten '+rd+'×':'');
 var jm=p.osoba||'',kd=p.koncept||{};
 var tpl='Dobrý den'+(jm?', '+jm:'')+',\n\n\n\nS pozdravem\n'+(spName(p.spravce_email)||p.spravce_jmeno||'');
 return '<div class="orl-mail card" data-pid="'+p.id+'" style="margin-top:14px"><div class="orl-dh"><b>✉️ Napsat e-mail</b><span class="muted small" style="margin-left:auto">'+st+'</span></div>'
  +'<div class="small" style="margin-bottom:8px">Od: '+(p.spravce_email?e(od):od)+'</div>'
  +'<div class="orl-ai"><div class="small" style="margin-bottom:6px"><b>✨ Rychlý návrh e-mailu</b> <span class="muted">— vyberte typ nebo napište krátké zadání a AI sestaví předmět i text</span></div>'
  +'<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">'+Object.keys(PRESETS).map(function(k){return '<button class="btn sec sm" data-orl-preset="'+k+'">'+PRESETS[k].l+'</button>';}).join('')+'</div>'
  +'<div style="display:flex;gap:8px"><input data-mf="zadani" maxlength="1000" value="'+e(kd.zadani||'')+'" placeholder="např. první kontakt, pošli odkaz na stránky a úvodní informace o spolupráci s Orlenem" style="flex:1"><button class="btn sm" data-orl-gen="'+p.id+'">✨ Vygenerovat</button></div></div>'
  +'<div class="orl-grid" style="margin-top:10px"><div class="w2"><label>Komu</label><select data-mf="komu">'+(prij.length?prij.map(function(x){return '<option value="'+e(x.e)+'"'+(kd.komu===x.e?' selected':'')+'>'+e(x.n)+' — '+e(x.e)+'</option>';}).join(''):'<option value="">(partner nemá e-mail)</option>')+'</select></div>'
  +'<div><label>Jazyk</label><select data-mf="jazyk"><option value="cs">Čeština</option><option value="en"'+(kd.jazyk==='en'?' selected':'')+'>English</option><option value="pl"'+(kd.jazyk==='pl'?' selected':'')+'>Polski</option></select></div>'
  +'<div><label>Odkaz na stránky</label><select data-mf="odkaz"><option value="true">Vložit jedinečný odkaz</option><option value="false"'+(kd.odkaz==='false'?' selected':'')+'>Bez odkazu</option></select></div>'
  +'<div class="w4"><label>Předmět</label><input data-mf="predmet" maxlength="200" value="'+e(kd.predmet||'')+'" placeholder="např. Spolupráce na prádlomatech u stanic Orlen"></div>'
  +'<div class="w4"><label>Text e-mailu (pod ním se zobrazí tlačítko s jedinečným odkazem)</label><textarea data-mf="text" rows="8" maxlength="8000">'+e(kd.text!=null&&kd.text!==''?kd.text:tpl)+'</textarea></div></div>'
  +'<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;align-items:center"><button class="btn sm" data-orl-mailsend="'+p.id+'">Odeslat partnerovi</button>'
  +'<span class="muted small" style="margin-left:12px">Nejdřív test na:</span><input data-mf="test_na" value="'+e(ME)+'" placeholder="váš e-mail" style="width:240px"><button class="btn sec sm" data-orl-mailtest="'+p.id+'">Poslat test</button>'
  +'<button class="btn sec sm" data-orl-kon="'+p.id+'" title="Uloží rozepsaný e-mail (ukládá se i samo)">💾 Uložit koncept</button>'
  +'<span class="orl-mres small"></span></div><div class="orl-kon muted small" style="margin-top:6px">'+(kd.at?'💾 Rozepsaný koncept z '+dt(kd.at):'')+'</div></div>';}
function detail(p){
 var os=(p.osoby||[]).map(function(o){return osobaHtml(p,o);}).join('')||'<div class="muted small">Zatím žádná kontaktní osoba. Když vás obecný kontakt přepojí na konkrétního člověka, založte ho zde.</div>';
 var opts='<option value="">Obecný kontakt firmy</option>'+(p.osoby||[]).map(function(o){return '<option value="'+e(o.jmeno)+'">'+e(o.jmeno)+(o.role?' ('+e(o.role)+')':'')+'</option>';}).join('');
 return '<div class="orl-d" data-pid="'+p.id+'"><div class="orl-d2">'
  +'<div><div class="orl-dh"><b>Kontaktní osoby</b><button class="btn sec sm" data-orl-onew="'+p.id+'">＋ Přidat osobu</button></div><div class="orl-osbox">'+os+'</div><div class="orl-osslot"></div></div>'
  +'<div><div class="orl-dh"><b>Zapsat komunikaci</b></div><div class="orl-kf" data-pid="'+p.id+'"><div class="orl-grid">'
  +'<div><label>Druh</label><select data-kf="typ">'+Object.keys(TYP).map(function(k){return '<option value="'+k+'">'+TYP[k]+'</option>';}).join('')+'</select></div>'
  +'<div><label>Směr</label><select data-kf="smer"><option value="ven">my → oni</option><option value="dovnitr">oni → nám</option></select></div>'
  +'<div class="w2"><label>S kým</label><select data-kf="osoba">'+opts+'</select></div>'
  +'<div class="w2"><label>Kdy</label><input data-kf="at" type="datetime-local" value="'+nowLocal()+'" style="color-scheme:dark"></div>'
  +'<div class="w4"><label>Co se řešilo / na čem jsme se domluvili *</label><textarea data-kf="text" rows="3" maxlength="4000" placeholder="např. volal jsem na obecný kontakt, přepojili mě na e-mail pana … (toho založte vlevo jako osobu)"></textarea></div></div>'
  +'<div style="margin-top:8px"><button class="btn sm" data-orl-ksave="'+p.id+'">Zapsat</button></div></div></div></div>'
  +mailBox(p)
  +webHtml(p)
  +'<div class="orl-dh" style="margin-top:14px"><b>Historie komunikace</b></div><div class="orl-tlbox">'+timeline(p)+'</div></div>';}

// ── Tabulka se standardním filtrem (ColFilters) ──
var COLS=[
 {key:'firma',label:'Firma / osoba',type:'text',ph:'Firma, osoba…',enum:false,get:function(p){return [p.firma,p.osoba,p.poznamka].concat((p.osoby||[]).map(function(o){return o.jmeno;})).filter(Boolean).join(' ');},sortGet:function(p){return (p.firma||p.osoba||'').toLowerCase();}},
 {key:'kontakt',label:'Kontakt',type:'text',ph:'E-mail, telefon…',enum:false,get:function(p){return [p.email,p.telefon].concat((p.osoby||[]).map(function(o){return (o.email||'')+' '+(o.telefon||'');})).filter(Boolean).join(' ');}},
 {key:'spravce',label:'Správce',type:'text',enum:true,get:function(p){return spShow(p)||'—';}},
 {key:'region',label:'Region',type:'text',ph:'Region…',get:function(p){return p.region||'';}},
 {key:'kusu',label:'Prádlomatů',type:'num',ph:'…',get:function(p){return p.kusu;}},
 {key:'investice',label:'Investice',type:'num',ph:'…',get:function(p){return p.investice;}},
 {key:'stav',label:'Stav',type:'text',enum:true,get:function(p){return ST[p.stav]||p.stav;}},
 {key:'krok',label:'Další krok',type:'text',ph:'Krok…',enum:false,get:function(p){return p.krok||'';}},
 {key:'kontakt_at',label:'Poslední kontakt',type:'date',ph:'dd.mm.rrrr',get:function(p){return p.kontakt_at||'';}},
 null];
function rowHtml(p){
 var d=dnu(p.kontakt_at),spi=(d!=null&&d>30&&p.stav!=='dohodnuto'&&p.stav!=='odmitl'),open=!!OPEN[p.id],n=(p.osoby||[]).length,k=(p.komunikace||[]).length;
 return '<tr class="orl-lr'+(p.stav==='odmitl'?' pryc':'')+(open?' open':'')+'" data-pid="'+p.id+'" title="Klikněte pro detail — osoby a historie komunikace">'
  +'<td><span class="orl-ar">'+(open?'▾':'▸')+'</span> <b>'+e(p.firma||p.osoba)+'</b>'+(p.firma&&p.osoba?'<div class="muted small">'+e(p.osoba)+'</div>':'')
    +(p.poznamka?'<div class="muted small">'+e(p.poznamka.length>120?p.poznamka.slice(0,120)+'…':p.poznamka)+'</div>':'')
    +((n||k)?'<div class="small" style="margin-top:3px"><span class="orl-chip">👤 '+n+'</span> <span class="orl-chip">💬 '+k+'</span></div>':'')+'</td>'
  +'<td class="small">'+(p.email?'<a href="mailto:'+e(p.email)+'">'+e(p.email)+'</a>':'—')+(p.telefon?'<div class="muted">'+e(p.telefon)+'</div>':'')+'</td>'
  +'<td class="small">'+spCell(p)+'</td>'
  +'<td class="small">'+e(p.region||'—')+'</td>'
  +'<td class="num">'+cis(p.kusu)+'</td>'
  +'<td class="num">'+(p.investice?cis(p.investice)+' Kč':'—')+'</td>'
  +'<td><select class="orl-st orl-stsel '+e(p.stav)+'" data-orl-stav="'+p.id+'" title="Ručně změnit stav jednání">'+PORADI.map(function(k){return '<option value="'+k+'"'+(p.stav===k?' selected':'')+'>'+ST[k]+'</option>';}).join('')+'</select></td>'
  +krokCell(p)
  +'<td class="small'+(spi?' orl-stale':'')+'">'+den(p.kontakt_at)+(d!=null?'<div class="muted">před '+d+' dny</div>':'')+'</td>'
  +'<td class="a"><button class="btn sec sm" data-orl-kont="'+p.id+'" title="Zapsat, že jsem se dnes ozval">✓ Ozval jsem se</button> '
    +'<button class="btn sec sm" data-orl-edit="'+p.id+'">Upravit</button> '
    +'<button class="btn sec sm" data-orl-del="'+p.id+'" title="Smazat" style="color:#f87171">🗑</button></td></tr>'
  +'<tr class="orl-det" data-for="'+p.id+'"'+(open?'':' hidden')+'><td colspan="10">'+(open?detail(p):'')+'</td></tr>';}
function renderList(){
 var w=P.querySelector('.orl-list');
 if(!list){w.innerHTML='<div class="muted">Načítám…</div>';return;}
 if(!list.length){w.innerHTML='<div class="muted">Zatím žádný partner. Klikněte na „+ Nový partner“.</div>';T=null;return;}
 if(!P.querySelector('.orl-tbl')){
  w.innerHTML='<table class="orl-tbl"><thead><tr><th>Firma / osoba</th><th>Kontakt</th><th>Správce</th><th>Region</th><th class="num">Prádlomatů</th><th class="num">Investice</th><th>Stav</th><th>Další krok</th><th>Poslední kontakt</th><th></th></tr></thead><tbody></tbody></table>';
  T=null;}
 if(window.ColFilters&&!T){T=window.ColFilters.table({table:function(){return P.querySelector('.orl-tbl');},columns:COLS,renderRow:rowHtml,progressive:true,noun:'partnerů',emptyText:'Žádný partner neodpovídá filtru.'});}
 if(T)T.setRows(list);else P.querySelector('.orl-tbl tbody').innerHTML=list.map(rowHtml).join('');}
function toggle(id){
 OPEN[id]=!OPEN[id];var tr=P.querySelector('tr.orl-lr[data-pid="'+id+'"]'),dr=P.querySelector('tr.orl-det[data-for="'+id+'"]');
 if(tr){tr.classList.toggle('open',!!OPEN[id]);var ar=tr.querySelector('.orl-ar');if(ar)ar.textContent=OPEN[id]?'▾':'▸';}
 if(dr){dr.hidden=!OPEN[id];dr.firstElementChild.innerHTML=OPEN[id]?detail(byId(id)):'';if(OPEN[id]){applyDraft(dr,byId(id));loadWeb(id);}}}
function upd(partner){
 var i=list.findIndex(function(x){return x.id===partner.id;});if(i>=0)list[i]=partner;souhrn();
 var tr=P.querySelector('tr.orl-lr[data-pid="'+partner.id+'"]');if(!tr){renderList();return;}
 // přerenderovat jen tohoto partnera (řádek + detail), filtr a pozice v tabulce zůstanou
 var tmp=document.createElement('tbody');tmp.innerHTML=rowHtml(partner);var dr=P.querySelector('tr.orl-det[data-for="'+partner.id+'"]');
 tr.replaceWith(tmp.children[0]);if(dr)dr.replaceWith(tmp.children[0]);
 if(OPEN[partner.id])applyDraft(P.querySelector('tr.orl-det[data-for="'+partner.id+'"]'),partner);}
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
  +'<div class="w2"><label>Správce kontaktu u nás (z jeho schránky odcházejí e-maily)</label><select data-f="spravce_email"><option value="">— nikdo (odejde z vaší schránky) —</option>'
    +(function(){var sel=cur.id?cur.spravce_email:(cur.spravce_email||ME),has=SP.some(function(x){return x.email.toLowerCase()===String(sel||'').toLowerCase();}),o='';
      if(sel&&!has)o+='<option value="'+e(sel)+'" selected>'+e(sel)+'</option>';
      return o+SP.map(function(x){return '<option value="'+e(x.email)+'"'+(String(sel||'').toLowerCase()===x.email.toLowerCase()?' selected':'')+'>'+e(x.jmeno)+' — '+e(x.email)+'</option>';}).join('');})()
    +'</select></div>'
  +'<div class="w4"><label>Poznámka</label><textarea data-f="poznamka" rows="4" maxlength="4000" placeholder="Co kdo řekl, co se slíbilo, na čem to stojí…">'+e(cur.poznamka||'')+'</textarea></div>'
  +'</div>'
  +'<div style="margin-top:12px"><button class="btn orl-save">Uložit</button></div>';
 b.scrollIntoView({behavior:'smooth',block:'nearest'});}
function sber(){var o=cur.id?{id:cur.id}:{};P.querySelectorAll('.orl-edit [data-f]').forEach(function(i){o[i.getAttribute('data-f')]=i.value;});o.spravce_jmeno=spName(o.spravce_email);return o;}
function load(){return loadSp().then(function(){return req('/admin/api/orlen');}).then(function(j){list=j.partneri||[];souhrn();renderList();}).catch(function(er){P.querySelector('.orl-list').innerHTML='<div class="muted" style="color:#f87171">'+e(er.message)+'</div>';});}
P.querySelector('.orl-new').onclick=function(){form(null);};
function pair(v){var a=String(v).split(':');return {id:+a[0],oid:a.slice(1).join(':')};}
P.addEventListener('click',function(ev){
 var t=ev.target;
 var fbf=t.closest('[data-orl-fbf]');if(fbf){FB.f=fbf.getAttribute('data-orl-fbf');feedback();return;}
 if(t.closest('[data-orl-fbtoggle]')){FB.open=!FB.open;feedback();return;}
 var fbg=t.closest('[data-orl-fbgo]');if(fbg){var gid=+fbg.getAttribute('data-orl-fbgo');OPEN[gid]=false;toggle(gid);var gtr=P.querySelector('tr.orl-lr[data-pid="'+gid+'"]');if(gtr)gtr.scrollIntoView({behavior:'smooth',block:'center'});return;}
 if(t.closest('.orl-close')){P.querySelector('.orl-edit').style.display='none';cur=null;return;}
 if(t.closest('.orl-save')){var btn=t.closest('.orl-save');btn.disabled=true;
   req('/admin/api/orlen',sber()).then(function(){P.querySelector('.orl-edit').style.display='none';cur=null;return load();})
    .catch(function(er){alert(er.message);}).then(function(){btn.disabled=false;});return;}
 var ed=t.closest('[data-orl-edit]');if(ed){form(byId(+ed.getAttribute('data-orl-edit')));return;}
 var kr=t.closest('[data-orl-krok]');if(kr){kr.disabled=true;req('/admin/api/orlen/'+kr.getAttribute('data-orl-krok')+'/krok-hotovo',{}).then(function(j){upd(j.partner);}).catch(function(er){alert(er.message);kr.disabled=false;});return;}
 var ko=t.closest('[data-orl-kont]');if(ko){ko.disabled=true;req('/admin/api/orlen/'+ko.getAttribute('data-orl-kont')+'/kontakt',{}).then(function(j){upd(j.partner);}).catch(function(er){alert(er.message);});return;}
 var de=t.closest('[data-orl-del]');if(de){var p=byId(+de.getAttribute('data-orl-del'))||{};
   if(!confirm('Smazat partnera '+(p.firma||p.osoba||'')+'? Zpět to nevrátíte.'))return;
   req('/admin/api/orlen/'+de.getAttribute('data-orl-del')+'/delete',{}).then(load).catch(function(er){alert(er.message);});return;}
 // — detail: osoby —
 var on=t.closest('[data-orl-onew]');if(on){var p1=byId(+on.getAttribute('data-orl-onew'));var d1=on.closest('.orl-d');d1.querySelector('.orl-osslot').innerHTML=osobaForm(p1);d1.querySelector('.orl-osslot input').focus();return;}
 var oe=t.closest('[data-orl-oedit]');if(oe){var q=pair(oe.getAttribute('data-orl-oedit')),p2=byId(q.id),o2=(p2.osoby||[]).filter(function(x){return x.id===q.oid;})[0];var d2=oe.closest('.orl-d');d2.querySelector('.orl-osslot').innerHTML=osobaForm(p2,o2);return;}
 if(t.closest('[data-orl-ocancel]')){t.closest('.orl-osslot').innerHTML='';return;}
 var os=t.closest('[data-orl-osave]');if(os){var f=os.closest('.orl-osf'),b={oid:f.getAttribute('data-oid')||undefined};f.querySelectorAll('[data-of]').forEach(function(i){b[i.getAttribute('data-of')]=i.value;});
   os.disabled=true;req('/admin/api/orlen/'+f.getAttribute('data-pid')+'/osoba',b).then(function(j){upd(j.partner);}).catch(function(er){alert(er.message);os.disabled=false;});return;}
 var od=t.closest('[data-orl-odel]');if(od){var q2=pair(od.getAttribute('data-orl-odel'));if(!confirm('Smazat kontaktní osobu? Zapsaná komunikace zůstane.'))return;
   req('/admin/api/orlen/'+q2.id+'/osoba/'+encodeURIComponent(q2.oid)+'/delete',{}).then(function(j){upd(j.partner);}).catch(function(er){alert(er.message);});return;}
 // — detail: komunikace —
 var ks=t.closest('[data-orl-ksave]');if(ks){var kf=ks.closest('.orl-kf'),kb={};kf.querySelectorAll('[data-kf]').forEach(function(i){kb[i.getAttribute('data-kf')]=i.value;});
   if(!String(kb.text||'').trim()){alert('Napište, co se řešilo.');return;}
   ks.disabled=true;req('/admin/api/orlen/'+kf.getAttribute('data-pid')+'/komunikace',kb).then(function(j){upd(j.partner);}).catch(function(er){alert(er.message);ks.disabled=false;});return;}
 var kd=t.closest('[data-orl-kdel]');if(kd){var q3=pair(kd.getAttribute('data-orl-kdel'));if(!confirm('Smazat tento záznam komunikace?'))return;
   req('/admin/api/orlen/'+q3.id+'/komunikace/'+encodeURIComponent(q3.oid)+'/delete',{}).then(function(j){upd(j.partner);}).catch(function(er){alert(er.message);});return;}
 // — detail: AI návrh e-mailu —
 var pr=t.closest('[data-orl-preset]'),gn=t.closest('[data-orl-gen]');
 if(pr||gn){var mb2=t.closest('.orl-mail'),zi=mb2.querySelector('[data-mf=zadani]'),rs=mb2.querySelector('.orl-mres');
   if(pr)zi.value=PRESETS[pr.getAttribute('data-orl-preset')].t;
   if(!zi.value.trim()){alert('Napište krátké zadání nebo vyberte typ e-mailu.');return;}
   var pt=mb2.querySelector('[data-mf=text]');
   if(pt.value.replace(/Dobrý den[^\n]*|S pozdravem|\s/g,'').length>0&&!confirm('Přepsat aktuální text e-mailu návrhem od AI?'))return;
   var gb=mb2.querySelector('[data-orl-gen]');gb.disabled=true;gb.textContent='Píšu…';rs.style.color='';rs.textContent='';
   req('/admin/api/orlen/'+mb2.getAttribute('data-pid')+'/email-navrh',{zadani:zi.value,jazyk:mb2.querySelector('[data-mf=jazyk]').value,komu:mb2.querySelector('[data-mf=komu]').value,odkaz:mb2.querySelector('[data-mf=odkaz]').value!=='false'})
    .then(function(j){mb2.querySelector('[data-mf=predmet]').value=j.predmet;pt.value=j.text;rs.style.color='#22c55e';rs.textContent='Návrh vložen — zkontrolujte, upravte a nejdřív pošlete test.';})
    .catch(function(er){rs.style.color='#f87171';rs.textContent=er.message;}).then(function(){gb.disabled=false;gb.textContent='✨ Vygenerovat';});return;}

 var sk=t.closest('[data-orl-skryt]');if(sk){var a=sk.getAttribute('data-orl-skryt').split('|');if(!confirm('Odebrat tuto návštěvu z přehledu? (použijte, když to nebyl partner)'))return;
   req('/admin/api/orlen/'+a[0]+'/skryt-relaci',{sid:a[1]}).then(function(j){upd(j.partner);return loadWeb(+a[0]);}).catch(function(er){alert(er.message);});return;}
 var nd=t.closest('[data-orl-nsdel]');if(nd){var q4=pair(nd.getAttribute('data-orl-nsdel'));if(!confirm('Odebrat tento záznam otevření odkazu?'))return;
   req('/admin/api/orlen/'+q4.id+'/smazat-navstevu',{at:q4.oid}).then(function(j){upd(j.partner);}).catch(function(er){alert(er.message);});return;}
 var rp=t.closest('[data-orl-replay]');if(rp){var b2=rp.getAttribute('data-orl-replay').split('|');replay(+b2[0],b2[1]);return;}
 var wr=t.closest('[data-orl-webref]');if(wr){loadWeb(+wr.getAttribute('data-orl-webref'));return;}
 var kn=t.closest('[data-orl-kon]');if(kn){var kb2=kn.closest('.orl-mail');clearTimeout(KT[kb2.getAttribute('data-pid')]);kn.disabled=true;saveDraft(kb2).then(function(){kn.disabled=false;});return;}
 // — detail: e-mail —
 var ms=t.closest('[data-orl-mailsend],[data-orl-mailtest]');if(ms){var test=ms.hasAttribute('data-orl-mailtest'),mb=ms.closest('.orl-mail'),m={test:test},res=mb.querySelector('.orl-mres');
   mb.querySelectorAll('[data-mf]').forEach(function(i){m[i.getAttribute('data-mf')]=i.value;});m.odkaz=m.odkaz!=='false';
   if(!m.predmet.trim()){alert('Vyplňte předmět.');return;}
   if(!test&&!confirm('Odeslat e-mail partnerovi na '+m.komu+'?'))return;
   ms.disabled=true;res.style.color='';res.textContent='Odesílám…';
   req('/admin/api/orlen/'+mb.getAttribute('data-pid')+'/email',m).then(function(j){ms.disabled=false;
     if(test){res.style.color='#22c55e';res.textContent='✓ Test odeslán na '+j.komu+' (od '+(j.od||'?')+')';}else upd(j.partner);})
    .catch(function(er){ms.disabled=false;res.style.color='#f87171';res.textContent=er.message;});return;}
 // — rozkliknutí řádku —
 var tr=t.closest('tr.orl-lr');if(tr&&!t.closest('button,a,input,select,textarea'))toggle(+tr.getAttribute('data-pid'));
});
// Automatické ukládání rozepsaného e-mailu (1,5 s po poslední změně)
function autoKon(ev){var i=ev.target;if(!i.matches||!i.matches('[data-mf]')||i.getAttribute('data-mf')==='test_na')return;var mb=i.closest('.orl-mail');if(!mb)return;
 var pid=mb.getAttribute('data-pid');clearTimeout(KT[pid]);var st=mb.querySelector('.orl-kon');if(st){st.style.color='';st.textContent='Rozepsáno…';}
 KT[pid]=setTimeout(function(){if(document.body.contains(mb))saveDraft(mb,true);},1500);}
P.addEventListener('input',autoKon);P.addEventListener('change',autoKon);
P.addEventListener('change',function(ev){var st=ev.target.closest&&ev.target.closest('[data-orl-stav]');
 if(st){st.disabled=true;req('/admin/api/orlen/'+st.getAttribute('data-orl-stav')+'/stav',{stav:st.value}).then(function(j){upd(j.partner);}).catch(function(er){alert(er.message);load();});return;}
 var sel=ev.target.closest&&ev.target.closest('[data-orl-sp]');if(!sel)return;
 sel.disabled=true;req('/admin/api/orlen/'+sel.getAttribute('data-orl-sp')+'/spravce',{spravce_email:sel.value,spravce_jmeno:spName(sel.value)}).then(function(j){upd(j.partner);}).catch(function(er){alert(er.message);sel.disabled=false;});});
window.__lmOrlenLoad=function(){if(list===null)load();};
if(P.style.display!=='none')load(); // obnovení stránky (F5) na záložce Orlen
})();
