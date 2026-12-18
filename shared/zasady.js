// Zásady ochrany osobních údajů a cookies — společný generátor obsahu pro veřejné weby.
// Zdroj: shared/zasady.js. Kopie žijí v jednotlivých webech (samostatné Railway služby, nevidí na shared/):
// apps/laundry-unlimited, apps/kdepereme, apps/elvios, web-vyroba. Po úpravě zkopírovat.
//
// POZOR: poctivě sepsaný podklad podle toho, co weby opravdu dělají — ne právní posudek. Před ostrým
// nasazením ať ho projde právník; doby uchování jsou návrh.
'use strict';

const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const BEST_SERIES = { nazev: 'Best Series s.r.o.', ico: '05643724', adresa: 'Zámostní 27, Slezská Ostrava, 710 00', email: 'info@bestseries.cz' };

const T = {
  cs: {
    h: 'Ochrana osobních údajů a cookies', ucinnost: 'Účinné od', spravce_h: 'Kdo je správce', spravce_p: 'Správcem osobních údajů zpracovávaných na webu {web} je:',
    ico: 'IČO', kontakt: 'Kontakt pro otázky ochrany údajů',
    zprac_h: 'Jaké údaje zpracováváme a proč', ucel: 'Účel', udaje: 'Údaje', zaklad: 'Právní základ', doba: 'Doba uchování',
    cookies_h: 'Cookies a podobné technologie',
    cookies_p: 'Nezbytné cookies používáme vždy — bez nich web nefunguje. Statistické a marketingové cookies a podobné technologie (localStorage, záznam návštěvy) použijeme jen s vaším souhlasem. Souhlas můžete kdykoli změnit nebo odvolat:',
    nazev: 'Název', kat: 'Kategorie', kat_nez: 'Nezbytná', kat_stat: 'Statistická', kat_mkt: 'Marketingová', zmenit: 'Změnit nastavení cookies',
    zadne_cookies: 'Tento web nepoužívá žádné statistické ani marketingové cookies, proto se vás na souhlas neptá.',
    tretistrany_h: 'Služby třetích stran', prijemci_h: 'Komu údaje předáváme',
    prijemci_p: 'Údaje nikomu neprodáváme a nepředáváme je k cizímu marketingu. Zpracovávají je naši pracovníci a dodavatelé, kteří pro nás zajišťují provoz, a to jen podle našich pokynů a na základě smlouvy:',
    prijemci_p2: 'Část dodavatelů může sídlit mimo Evropskou unii. Předání je v takovém případě kryto standardními smluvními doložkami schválenými Evropskou komisí nebo rozhodnutím o odpovídající ochraně. Údaje předáme i státním orgánům, pokud nám to uloží zákon.',
    prava_h: 'Vaše práva',
    prava: ['přístup ke svým údajům a jejich kopii', 'oprava nepřesných údajů', 'výmaz („právo být zapomenut“)', 'omezení zpracování', 'přenositelnost údajů', 'námitka proti zpracování založenému na oprávněném zájmu', 'odvolání souhlasu kdykoli, bez vlivu na zpracování před odvoláním'],
    prava_p: 'Práva uplatníte e-mailem na {email}. Odpovíme nejpozději do jednoho měsíce. Máte také právo podat stížnost u Úřadu pro ochranu osobních údajů (www.uoou.cz).',
    zmeny_h: 'Změny', zmeny_p: 'Když se zpracování změní, upravíme i tuto stránku. Datum účinnosti je uvedeno nahoře.',
    zaklady: { smlouva: 'jednání o smlouvě a plnění smlouvy', zajem: 'oprávněný zájem', souhlas: 'souhlas', zakon: 'právní povinnost' }
  },
  en: {
    h: 'Privacy and cookies', ucinnost: 'Effective from', spravce_h: 'Data controller', spravce_p: 'The controller of personal data processed on {web} is:',
    ico: 'Company ID', kontakt: 'Contact for data protection questions',
    zprac_h: 'What we process and why', ucel: 'Purpose', udaje: 'Data', zaklad: 'Legal basis', doba: 'Retention',
    cookies_h: 'Cookies and similar technologies',
    cookies_p: 'We always use necessary cookies — the website does not work without them. Statistics and marketing cookies and similar technologies (localStorage, visit recording) are used only with your consent. You can change or withdraw your consent at any time:',
    nazev: 'Name', kat: 'Category', kat_nez: 'Necessary', kat_stat: 'Statistics', kat_mkt: 'Marketing', zmenit: 'Change cookie settings',
    zadne_cookies: 'This website uses no statistics or marketing cookies, so it does not ask for consent.',
    tretistrany_h: 'Third-party services', prijemci_h: 'Who receives the data',
    prijemci_p: 'We do not sell your data or pass it on for third-party marketing. It is processed by our staff and by suppliers who run the service for us, only on our instructions and under a contract:',
    prijemci_p2: 'Some suppliers may be based outside the European Union. Such transfers are covered by standard contractual clauses approved by the European Commission or by an adequacy decision. We will also disclose data to public authorities where required by law.',
    prava_h: 'Your rights',
    prava: ['access to your data and a copy of it', 'rectification of inaccurate data', 'erasure (“right to be forgotten”)', 'restriction of processing', 'data portability', 'objection to processing based on legitimate interest', 'withdrawal of consent at any time, without affecting processing before withdrawal'],
    prava_p: 'You can exercise your rights by e-mail at {email}. We will reply within one month. You also have the right to lodge a complaint with the data protection authority (in the Czech Republic: www.uoou.cz).',
    zmeny_h: 'Changes', zmeny_p: 'If the processing changes, we will update this page. The effective date is shown at the top.',
    zaklady: { smlouva: 'pre-contractual steps and performance of a contract', zajem: 'legitimate interest', souhlas: 'consent', zakon: 'legal obligation' }
  }
};

// cfg: { lang, web, spravce, ucinnost, zpracovani: [{ucel:{cs,en}, udaje:{cs,en}, zaklad:'smlouva'|'zajem'|'souhlas'|'zakon', doba:{cs,en}}],
//        cookies: [{nazev, kat:'nez'|'stat'|'mkt', ucel:{cs,en}, doba:{cs,en}}], tretistrany: [{cs,en}], prijemci: [{cs,en}], lista: bool }
function zasadyHtml(cfg) {
  const L = cfg.lang === 'cs' || cfg.lang === 'sk' ? 'cs' : 'en', t = T[L], sp = cfg.spravce || BEST_SERIES;
  const tx = (o) => (o && typeof o === 'object' ? (o[L] || o.en || o.cs || '') : o || '');
  const kat = { nez: t.kat_nez, stat: t.kat_stat, mkt: t.kat_mkt };
  const zpr = (cfg.zpracovani || []).map((z) => `<tr><td><b>${esc(tx(z.ucel))}</b></td><td>${esc(tx(z.udaje))}</td><td>${esc(t.zaklady[z.zaklad] || z.zaklad)}</td><td>${esc(tx(z.doba))}</td></tr>`).join('');
  const ck = (cfg.cookies || []).map((c) => `<tr><td><code>${esc(c.nazev)}</code></td><td>${esc(kat[c.kat] || c.kat)}</td><td>${esc(tx(c.ucel))}</td><td>${esc(tx(c.doba))}</td></tr>`).join('');
  const maVolitelne = (cfg.cookies || []).some((c) => c.kat !== 'nez');
  return `<div class="zasady">
<h1>${esc(t.h)}</h1><p class="zas-ucinnost">${esc(t.ucinnost)} ${esc(cfg.ucinnost || '18. 12. 2026')}</p>
<h2>${esc(t.spravce_h)}</h2><p>${esc(t.spravce_p.replace('{web}', cfg.web))}</p>
<p><b>${esc(sp.nazev)}</b><br>${esc(t.ico)} ${esc(sp.ico)}<br>${esc(sp.adresa)}<br>${esc(t.kontakt)}: <a href="mailto:${esc(sp.email)}">${esc(sp.email)}</a></p>
${zpr ? `<h2>${esc(t.zprac_h)}</h2><div class="zas-tab"><table><thead><tr><th>${esc(t.ucel)}</th><th>${esc(t.udaje)}</th><th>${esc(t.zaklad)}</th><th>${esc(t.doba)}</th></tr></thead><tbody>${zpr}</tbody></table></div>` : ''}
<h2>${esc(t.cookies_h)}</h2>${maVolitelne ? `<p>${esc(t.cookies_p)} <a href="#" data-cc-nastaveni>${esc(t.zmenit)}</a></p>` : `<p>${esc(t.zadne_cookies)}</p>`}
${ck ? `<div class="zas-tab"><table><thead><tr><th>${esc(t.nazev)}</th><th>${esc(t.kat)}</th><th>${esc(t.ucel)}</th><th>${esc(t.doba)}</th></tr></thead><tbody>${ck}</tbody></table></div>` : ''}
${(cfg.tretistrany || []).length ? `<h2>${esc(t.tretistrany_h)}</h2><ul>${cfg.tretistrany.map((x) => `<li>${esc(tx(x))}</li>`).join('')}</ul>` : ''}
${(cfg.prijemci || []).length ? `<h2>${esc(t.prijemci_h)}</h2><p>${esc(t.prijemci_p)}</p><ul>${cfg.prijemci.map((x) => `<li>${esc(tx(x))}</li>`).join('')}</ul><p>${esc(t.prijemci_p2)}</p>` : ''}
<h2>${esc(t.prava_h)}</h2><ul>${t.prava.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><p>${esc(t.prava_p.replace('{email}', sp.email))}</p>
<h2>${esc(t.zmeny_h)}</h2><p>${esc(t.zmeny_p)}</p></div>`;
}
const ZASADY_CSS = '.zasady{max-width:860px;margin:0 auto;line-height:1.65}.zasady h1{margin:0 0 4px}.zasady h2{margin:30px 0 10px;font-size:1.25em}.zas-ucinnost{opacity:.7;margin:0 0 20px}.zas-tab{overflow-x:auto}.zasady table{width:100%;border-collapse:collapse;font-size:.92em;margin:0 0 14px}.zasady th,.zasady td{text-align:left;vertical-align:top;padding:8px 10px;border-bottom:1px solid rgba(127,127,127,.3)}.zasady th{font-weight:700}.zasady code{font-size:.92em}.zasady ul{padding-left:20px}';

// Společné položky
const PRIJEMCI = {
  railway: { cs: 'poskytovatel serverů a cloudových služeb, na kterých web a náš systém běží', en: 'the provider of servers and cloud services on which the website and our system run' },
  ses: { cs: 'poskytovatel služby pro odesílání e-mailů', en: 'the provider of the e-mail sending service' },
  ms: { cs: 'poskytovatel firemního e-mailu a kancelářských služeb', en: 'the provider of company e-mail and office services' },
  holyos: { cs: 'náš interní systém pro správu zákazníků a provozu', en: 'our internal system for managing customers and operations' },
};
const COOKIE_SOUHLAS = { nazev: 'cc_v1', kat: 'nez', ucel: { cs: 'Uloží vaši volbu souhlasu s cookies.', en: 'Stores your cookie consent choice.' }, doba: { cs: '180 dní', en: '180 days' } };

module.exports = { zasadyHtml, ZASADY_CSS, BEST_SERIES, PRIJEMCI, COOKIE_SOUHLAS };
