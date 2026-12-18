/* Cookie lišta (souhlas s nezbytnými / statistickými / marketingovými cookies) — společná pro veřejné weby.
 * Zdroj: shared/cookie-consent.js. Kopie žijí v jednotlivých webech (samostatné Railway služby) — po úpravě
 * zkopírovat do: apps/laundry-unlimited/public, apps/laundromats/public, web-vyroba.
 *
 * Vložení: <script src="/cookie-consent.js" data-policy="/zasady" data-accent="#4fd1ff" defer></script>
 * API:     cc.po('stat', fn)  — spustí fn hned, pokud je souhlas, jinak až po udělení souhlasu
 *          cc.ma('stat')      — true/false
 *          cc.nastaveni()     — otevře nastavení (také prvky s atributem data-cc-nastaveni)
 * Souhlas: localStorage + cookie cc_v1 (aby ho viděl i server), platnost 180 dní, „Odmítnout" je stejně výrazné
 * jako „Přijmout" (požadavek ÚOOÚ). Kategorie: nezbytne (vždy), stat (statistika, záznam návštěvy), mkt (marketing).
 */
(function () {
  'use strict';
  if (window.cc) return;
  var K = 'cc_v1', DNY = 180, VERZE = 1;
  var me = document.currentScript || document.querySelector('script[src*="cookie-consent"]');
  var POLICY = (me && me.getAttribute('data-policy')) || '';
  var ACCENT = (me && me.getAttribute('data-accent')) || '#2563eb';
  var MKT = !(me && me.getAttribute('data-bez-marketingu') !== null);
  var T = {
    cs: { h: 'Cookies na tomto webu', p: 'Nezbytné cookies potřebujeme, aby web fungoval. Se statistickými a marketingovými nám pomůžete web zlepšovat — použijeme je jen s vaším souhlasem, který můžete kdykoli změnit.', ok: 'Přijmout vše', no: 'Odmítnout', set: 'Nastavení', save: 'Uložit výběr', nez: 'Nezbytné', nez_p: 'Fungování webu, přihlášení, volba jazyka. Nelze vypnout.', stat: 'Statistické', stat_p: 'Měření návštěvnosti a pohybu po webu, včetně záznamu průchodu stránkou, abychom věděli, co zlepšit.', mkt: 'Marketingové', mkt_p: 'Měření reklamních kampaní a zobrazení relevantní reklamy.', vzdy: 'Vždy zapnuto', vice: 'Více informací', zmenit: 'Nastavení cookies' },
    en: { h: 'Cookies on this website', p: 'Necessary cookies keep the website working. Statistics and marketing cookies help us improve it — we only use them with your consent, which you can change at any time.', ok: 'Accept all', no: 'Reject', set: 'Settings', save: 'Save choice', nez: 'Necessary', nez_p: 'Website operation, login, language choice. Cannot be switched off.', stat: 'Statistics', stat_p: 'Measuring visits and navigation, including a recording of how the page is used, so we know what to improve.', mkt: 'Marketing', mkt_p: 'Measuring ad campaigns and showing relevant ads.', vzdy: 'Always on', vice: 'More information', zmenit: 'Cookie settings' },
    sk: { h: 'Cookies na tomto webe', p: 'Nevyhnutné cookies potrebujeme, aby web fungoval. So štatistickými a marketingovými nám pomôžete web zlepšovať — použijeme ich len s vaším súhlasom, ktorý môžete kedykoľvek zmeniť.', ok: 'Prijať všetko', no: 'Odmietnuť', set: 'Nastavenia', save: 'Uložiť výber', nez: 'Nevyhnutné', nez_p: 'Fungovanie webu, prihlásenie, voľba jazyka. Nedajú sa vypnúť.', stat: 'Štatistické', stat_p: 'Meranie návštevnosti a pohybu po webe vrátane záznamu prechodu stránkou.', mkt: 'Marketingové', mkt_p: 'Meranie reklamných kampaní a zobrazenie relevantnej reklamy.', vzdy: 'Vždy zapnuté', vice: 'Viac informácií', zmenit: 'Nastavenia cookies' },
    pl: { h: 'Pliki cookie na tej stronie', p: 'Niezbędne pliki cookie zapewniają działanie strony. Statystyczne i marketingowe pomagają nam ją ulepszać — używamy ich tylko za Twoją zgodą, którą możesz w każdej chwili zmienić.', ok: 'Akceptuj wszystkie', no: 'Odrzuć', set: 'Ustawienia', save: 'Zapisz wybór', nez: 'Niezbędne', nez_p: 'Działanie strony, logowanie, wybór języka. Nie można ich wyłączyć.', stat: 'Statystyczne', stat_p: 'Pomiar odwiedzin i poruszania się po stronie, w tym zapis przebiegu wizyty.', mkt: 'Marketingowe', mkt_p: 'Pomiar kampanii reklamowych i wyświetlanie trafnych reklam.', vzdy: 'Zawsze włączone', vice: 'Więcej informacji', zmenit: 'Ustawienia cookie' },
    de: { h: 'Cookies auf dieser Website', p: 'Notwendige Cookies halten die Website funktionsfähig. Statistik- und Marketing-Cookies helfen uns, sie zu verbessern — wir verwenden sie nur mit Ihrer Einwilligung, die Sie jederzeit ändern können.', ok: 'Alle akzeptieren', no: 'Ablehnen', set: 'Einstellungen', save: 'Auswahl speichern', nez: 'Notwendig', nez_p: 'Betrieb der Website, Anmeldung, Sprachwahl. Nicht abschaltbar.', stat: 'Statistik', stat_p: 'Messung von Besuchen und Navigation, einschließlich einer Aufzeichnung der Seitennutzung.', mkt: 'Marketing', mkt_p: 'Messung von Werbekampagnen und Anzeige relevanter Werbung.', vzdy: 'Immer aktiv', vice: 'Mehr Informationen', zmenit: 'Cookie-Einstellungen' },
    es: { h: 'Cookies en este sitio', p: 'Las cookies necesarias hacen que el sitio funcione. Las estadísticas y de marketing nos ayudan a mejorarlo; solo las usamos con su consentimiento, que puede cambiar en cualquier momento.', ok: 'Aceptar todo', no: 'Rechazar', set: 'Configuración', save: 'Guardar selección', nez: 'Necesarias', nez_p: 'Funcionamiento del sitio, inicio de sesión, idioma. No se pueden desactivar.', stat: 'Estadísticas', stat_p: 'Medición de visitas y navegación, incluida una grabación del uso de la página.', mkt: 'Marketing', mkt_p: 'Medición de campañas publicitarias y anuncios relevantes.', vzdy: 'Siempre activas', vice: 'Más información', zmenit: 'Configuración de cookies' },
    pt: { h: 'Cookies neste site', p: 'Os cookies necessários mantêm o site a funcionar. Os de estatística e marketing ajudam-nos a melhorá-lo — só os usamos com o seu consentimento, que pode alterar a qualquer momento.', ok: 'Aceitar tudo', no: 'Recusar', set: 'Definições', save: 'Guardar escolha', nez: 'Necessários', nez_p: 'Funcionamento do site, início de sessão, idioma. Não podem ser desativados.', stat: 'Estatística', stat_p: 'Medição de visitas e navegação, incluindo uma gravação da utilização da página.', mkt: 'Marketing', mkt_p: 'Medição de campanhas publicitárias e anúncios relevantes.', vzdy: 'Sempre ativos', vice: 'Mais informações', zmenit: 'Definições de cookies' },
    sq: { h: 'Cookies në këtë faqe', p: 'Cookies e nevojshme e mbajnë faqen në punë. Ato statistikore dhe të marketingut na ndihmojnë ta përmirësojmë — i përdorim vetëm me pëlqimin tuaj, të cilin mund ta ndryshoni në çdo kohë.', ok: 'Prano të gjitha', no: 'Refuzo', set: 'Cilësimet', save: 'Ruaj zgjedhjen', nez: 'Të nevojshme', nez_p: 'Funksionimi i faqes, hyrja, gjuha. Nuk mund të çaktivizohen.', stat: 'Statistikore', stat_p: 'Matja e vizitave dhe lëvizjes në faqe, përfshirë regjistrimin e përdorimit të faqes.', mkt: 'Marketing', mkt_p: 'Matja e fushatave reklamuese dhe reklama relevante.', vzdy: 'Gjithmonë aktive', vice: 'Më shumë informacion', zmenit: 'Cilësimet e cookies' }
  };
  var lang = String((me && me.getAttribute('data-lang')) || document.documentElement.lang || 'en').slice(0, 2).toLowerCase();
  var t = T[lang] || T.en;

  function nacti() {
    var v = null;
    try { v = localStorage.getItem(K); } catch (e) { /* nic */ }
    if (!v) { var m = document.cookie.match(/(?:^|; )cc_v1=([^;]+)/); if (m) v = decodeURIComponent(m[1]); }
    var m2 = /^v(\d+)\.s([01])\.m([01])\.(\d+)$/.exec(v || '');
    if (!m2 || +m2[1] !== VERZE || Date.now() - +m2[4] > DNY * 864e5) return null;
    return { stat: m2[2] === '1', mkt: m2[3] === '1' };
  }
  var stav = nacti();
  var fronta = [];
  function uloz(s) {
    stav = { stat: !!s.stat, mkt: MKT && !!s.mkt };
    var v = 'v' + VERZE + '.s' + (stav.stat ? 1 : 0) + '.m' + (stav.mkt ? 1 : 0) + '.' + Date.now();
    try { localStorage.setItem(K, v); } catch (e) { /* nic */ }
    var dom = location.hostname.replace(/^www\./, '');
    var attrs = '; Path=/; Max-Age=' + DNY * 86400 + '; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
    document.cookie = K + '=' + encodeURIComponent(v) + attrs;
    if (/\./.test(dom) && !/^\d+\.\d+/.test(dom)) document.cookie = K + '=' + encodeURIComponent(v) + attrs + '; Domain=.' + dom;
    fronta = fronta.filter(function (q) { if (stav[q.k]) { try { q.fn(); } catch (e) { /* nic */ } return false; } return true; });
    try { window.dispatchEvent(new CustomEvent('cc:zmena', { detail: stav })); } catch (e) { /* nic */ }
    zavri();
  }
  window.cc = {
    ma: function (k) { return !!(stav && stav[k]); },
    po: function (k, fn) { if (stav && stav[k]) { try { fn(); } catch (e) { /* nic */ } } else fronta.push({ k: k, fn: fn }); },
    nastaveni: function () { ukaz(true); },
    stav: function () { return stav; }
  };

  var el = null;
  function css() {
    if (document.getElementById('cc-css')) return;
    var s = document.createElement('style'); s.id = 'cc-css';
    s.textContent = '#cc{position:fixed;z-index:2147483000;left:16px;right:16px;bottom:16px;max-width:560px;margin:0 auto;background:#fff;color:#1b2430;border-radius:16px;box-shadow:0 18px 50px rgba(0,0,0,.28);font:14.5px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;padding:20px 22px;text-align:left}'
      + '#cc h2{font-size:17px;margin:0 0 6px;color:#0f172a;font-weight:700;letter-spacing:0;font-family:inherit}#cc p{margin:0 0 14px;color:#334155}#cc a{color:' + ACCENT + '}'
      + '#cc .r{display:flex;gap:8px;flex-wrap:wrap}#cc button{flex:1 1 140px;font:600 14.5px/1 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;padding:12px 14px;border-radius:10px;cursor:pointer;border:1.5px solid ' + ACCENT + ';background:#fff;color:#0f172a}'
      + '#cc button.p{background:' + ACCENT + ';color:#fff}#cc button:focus-visible{outline:3px solid ' + ACCENT + ';outline-offset:2px}'
      + '#cc .k{border-top:1px solid #e5e7eb;padding:10px 0;display:flex;gap:12px;align-items:flex-start}#cc .k b{display:block;color:#0f172a}#cc .k small{color:#64748b;font-size:13px}'
      + '#cc .k label{margin-left:auto;flex:0 0 auto;font-size:12.5px;color:#64748b;display:flex;gap:6px;align-items:center;white-space:nowrap}#cc .k input{width:20px;height:20px;accent-color:' + ACCENT + '}#cc .vol{display:none}#cc.n .vol{display:block}#cc.n .zakl{display:none}'
      + '.cc-odkaz{cursor:pointer}@media(max-width:520px){#cc{left:8px;right:8px;bottom:8px;padding:16px}#cc button{flex-basis:100%}}';
    document.head.appendChild(s);
  }
  function zavri() { if (el) { el.remove(); el = null; } }
  function ukaz(nast) {
    css(); zavri();
    el = document.createElement('div'); el.id = 'cc'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'false'); el.setAttribute('aria-labelledby', 'cc-h');
    if (nast) el.className = 'n';
    var s = stav || { stat: false, mkt: false };
    el.innerHTML = '<h2 id="cc-h">' + t.h + '</h2><p>' + t.p + (POLICY ? ' <a href="' + POLICY + '">' + t.vice + '</a>' : '') + '</p>'
      + '<div class="vol"><div class="k"><div><b>' + t.nez + '</b><small>' + t.nez_p + '</small></div><label>' + t.vzdy + '</label></div>'
      + '<div class="k"><div><b>' + t.stat + '</b><small>' + t.stat_p + '</small></div><label><input type="checkbox" id="cc-stat"' + (s.stat ? ' checked' : '') + '></label></div>'
      + (MKT ? '<div class="k"><div><b>' + t.mkt + '</b><small>' + t.mkt_p + '</small></div><label><input type="checkbox" id="cc-mkt"' + (s.mkt ? ' checked' : '') + '></label></div>' : '')
      + '<div class="r" style="margin-top:8px"><button type="button" data-a="no">' + t.no + '</button><button type="button" data-a="save">' + t.save + '</button><button type="button" class="p" data-a="ok">' + t.ok + '</button></div></div>'
      + '<div class="r zakl"><button type="button" data-a="no">' + t.no + '</button><button type="button" data-a="set">' + t.set + '</button><button type="button" class="p" data-a="ok">' + t.ok + '</button></div>';
    el.addEventListener('click', function (e) {
      var a = e.target && e.target.getAttribute && e.target.getAttribute('data-a'); if (!a) return;
      if (a === 'ok') uloz({ stat: true, mkt: true });
      else if (a === 'no') uloz({ stat: false, mkt: false });
      else if (a === 'set') el.className = 'n';
      else if (a === 'save') uloz({ stat: !!(el.querySelector('#cc-stat') || {}).checked, mkt: !!(el.querySelector('#cc-mkt') || {}).checked });
    });
    (document.body || document.documentElement).appendChild(el);
  }
  // odkazy „Nastavení cookies" kdekoli na stránce
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('[data-cc-nastaveni]');
    if (a) { e.preventDefault(); ukaz(true); }
  });
  function start() {
    document.querySelectorAll('[data-cc-nastaveni]').forEach(function (a) { if (!a.textContent.trim()) a.textContent = t.zmenit; a.classList.add('cc-odkaz'); });
    if (!stav && !/[?&]nt=1(&|$)/.test(location.search)) ukaz(false);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
