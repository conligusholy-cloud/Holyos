// Stránky webu elvios-corp.com — verze 2 (předlohy 12/2026): ELVIOS CORP jako investiční společnost
// v prádelenském odvětví. Veřejně bez výnosů a cílových zhodnocení — ta jsou jen v investorské zóně.
'use strict';
const S = require('./stranky');
const { layout, ic, esc, odst, datum, F, CASTKY, socialni } = S;
const hero = S.hero, btn = S.btn;

const sekH = (t, velky) => `<div class="sek-h${velky ? ' velky' : ''}"><span>${t}</span></div>`;
const ikony = (l) => `<div class="ik" style="--n:${l.length}">${l.map(([i, b, s]) => `<div>${ic(i)}<b>${b}</b>${s ? `<span>${s}</span>` : ''}</div>`).join('')}</div>`;
const zlataKarta = (radek1, radek2) => `<div class="zk"><span class="mk"><i>E</i><b></b><em>C</em></span><span class="wm">ELVIOS CORP</span><i class="s">${radek1}<br>${radek2}</i></div>`;
const ambice = ({ nad, h2, p, foto, akce }) => `<div class="pas2 sir"><div class="tx"><div class="nad">${nad}</div><h2>${h2}</h2><p>${p}</p>${akce ? `<div class="akce" style="margin-top:20px">${akce}</div>` : ''}</div><div class="f" style="background-image:url(${F(foto)})"></div></div>`;
// Spodek stránky: vlevo obsah, vpravo zlatý roh s logem a sloganem (přesah do zeleného pásu)
const dno = (vlevo, r1, r2) => `<div class="dno sir"><div class="ob">${vlevo || ''}</div><div class="zk2"><span class="mk"><i>E</i><b></b><em>C</em></span><span class="wm">ELVIOS CORP</span><i class="s">${r1}<br>${r2}</i></div></div>`;
// Fotka přes celou polovinu stránky (k okraji), text ve druhé polovině
const bleed = (foto, html, vpravo, id) => `<div class="bleed sir${vpravo ? ' r' : ''}"${id ? ` id="${id}"` : ''}><div class="f" style="background-image:url(${F(foto)})"></div><div class="t">${html}</div></div>`;
const sek = (obsah, styl) => `<section${styl ? ` style="${styl}"` : ''}><div class="wrap">${obsah}</div></section>`;

// ── O společnosti ───────────────────────────────────────────────────────────
function oSpolecnosti(o, pr) {
  const org = o.organy || [], sp = o.spolecnost || {};
  const telo = hero({ foto: 'v2-hero-spol', nad: 'O společnosti', h1: 'Investujeme do budoucnosti prádelenského odvětví.',
    lead: 'Propojujeme kapitál, technologie a obchodní příležitosti s cílem vytvářet dlouhodobou hodnotu v odvětví služeb, které má stabilní a rostoucí význam.',
    akce: btn('/vize', 'Naše vize', '', 'arrow') + btn('/investori', 'Pro investory', 'o') })
  + sek(bleed('v2-technik', `<div class="nad zl">Kdo jsme</div><h2>ELVIOS CORP a.s.</h2>
<p class="lead2">Je společnost zaměřená na investice a dlouhodobý rozvoj podnikatelských aktivit v prádelenském odvětví.</p>
<p>Naší strategií je identifikovat perspektivní příležitosti, investovat do reálných aktiv a rozvíjet efektivní modely s potenciálem udržitelného růstu.</p>`), 'padding-top:20px')
  + sek(`${sekH('Investujeme do toho, co lidé potřebují každý den.', true)}
${bleed('v2-rucniky', `<h3 style="font-size:24px">Čisté prádlo je jednou ze základních lidských potřeb moderního života.</h3>
<p>Potřeba praní provází jednotlivce, domácnosti i podniky napříč generacemi, ekonomikami a geografickými hranicemi.</p><p>Právě v této každodenní potřebě vidíme dlouhodobou podnikatelskou příležitost.</p>`, true)}
<div style="margin-top:40px">${ikony([['shirt', 'Základní lidská potřeba', 'Čisté prádlo jako součást každodenního života.'], ['cycle', 'Opakující se poptávka', 'Potřeba praní se pravidelně vrací.'], ['globe', 'Globální využití', 'Napříč zeměmi, kulturami a generacemi.'], ['chartup', 'Dlouhodobý potenciál', 'Prostor pro modernizaci a technologický rozvoj.']])}</div>`, 'padding-top:10px')
  + sek(ambice({ nad: 'Naše ambice', h2: 'Růst bez geografických hranic.', p: 'Naší vizí je vybudovat mezinárodně působící společnost s diverzifikovaným portfoliem aktiv a podnikatelských aktivit v prádelenském odvětví.', foto: 'v2-pracky-ambice' })
    + dno(`<div class="g2" style="gap:30px"><div class="pol" style="display:flex;gap:16px">${ic('leaf')}<div><b>Odpovědnost a transparentnost</b><span>Zakládáme si na odpovědném řízení společnosti, transparentním přístupu k akcionářům a efektivním využívání kapitálu.</span></div></div>
<div class="pol" style="display:flex;gap:16px">${ic('users')}<div><b>Společná budoucnost</b><span>Vytváříme základy pro dlouhodobý rozvoj prádelenského odvětví a otevíráme prostor pro nové podnikatelské a investiční příležitosti.</span></div></div></div>`, 'Investing in everyday needs.', 'Building value for generations.'), 'padding-top:10px;padding-bottom:0')
  + (org.length ? sek(`<div class="ka"><div class="nad zl">Orgány společnosti</div><h2>Vedení</h2><div class="cara"></div><div class="g3">${org.map((x) => `<div><b style="font-size:17px">${esc(x.jmeno)}</b><br><span style="color:var(--ink2)">${esc(x.funkce)}${x.od ? ' · od ' + esc(x.od) : ''}</span></div>`).join('')}</div>
<p style="margin:18px 0 0;color:var(--ink2);font-size:14.5px">${esc(sp.nazev || 'Elvios Corp a.s.')}${sp.ico ? ' · IČO ' + esc(sp.ico) : ''}${sp.sidlo ? ' · ' + esc(sp.sidlo) : ''}${sp.spisova_znacka ? ' · ' + esc(sp.spisova_znacka) : ''}</p></div>`, 'padding-top:0') : '');
  return layout({ o, cesta: '/o-spolecnosti', titulek: 'O společnosti', popis: 'ELVIOS CORP a.s. investuje do budoucnosti prádelenského odvětví — kapitál, technologie a reálná aktiva.', telo, prihlasen: pr, obrazek: 'v2-hero-spol' });
}

// ── Vize a strategie ────────────────────────────────────────────────────────
function vize(o, pr) {
  const telo = hero({ foto: 'v2-hero-vize', nad: 'Vize a strategie', h1: 'Naší vizí je měnit budoucnost prádelenského odvětví.',
    lead: 'Investujeme do základních lidských potřeb s ambicí vytvářet dlouhodobou hodnotu napříč generacemi.',
    akce: btn('#vize', 'Naše vize', '', 'arrow') + btn('/investori', 'Pro investory', 'o') })
  + sek(bleed('v2-rucniky2', `<div class="nad zl">Naše vize</div><h2>ELVIOS CORP</h2>
<p class="lead2">Vybudovat mezinárodně působící společnost, která se prostřednictvím kapitálu, moderních technologií a odpovědného podnikání podílí na rozvoji prádelenského odvětví.</p>
<p>Věříme, že i tradiční odvětví s každodenním významem nabízí prostor pro inovace, modernizaci a dlouhodobý růst.</p>`, false, 'vize'), 'padding-top:20px')
  + sek(`${sekH('Naše strategické pilíře')}${ikony([['layers', 'Investice do reálných aktiv', 'Budujeme hodnotu prostřednictvím hmotného majetku s dlouhodobým využitím.'], ['cog', 'Technologie a inovace', 'Podporujeme modernizaci prádelenského odvětví, automatizaci a provozní efektivitu.'], ['globe', 'Mezinárodní rozvoj', 'Vyhledáváme perspektivní obchodní příležitosti na evropských i světových trzích.'], ['chartup', 'Odpovědná práce s kapitálem', 'Důraz na ekonomickou udržitelnost, řízení rizik a dlouhodobou tvorbu hodnoty.']])}`, 'padding-top:10px')
  + sek(bleed('v2-hala', `<div class="nad zl">Strategie dlouhodobého růstu</div><h2>Systematický rozvoj s dlouhodobou perspektivou.</h2>
<ul class="fajf">${['Budování pevných základů společnosti.', 'Rozšiřování portfolia prádelenských aktiv.', 'Diverzifikace podnikatelských aktivit.', 'Mezinárodní expanze.', 'Dlouhodobá tvorba hodnoty pro akcionáře.'].map((x) => `<li>${ic('check')}${x}</li>`).join('')}</ul>`, true), 'padding-top:10px')
  + sek(ambice({ nad: 'Naše ambice', h2: 'Více než růst.<br>Dlouhodobá hodnota.', p: 'Naším cílem není pouze růst. Chceme budovat respektovanou mezinárodní společnost, která přispívá k modernizaci prádelenského odvětví a vytváří hodnotu pro současné i budoucí generace.', foto: 'v2-mapa' })
    + dno(ikony([['users', 'Stabilní odvětví'], ['leaf', 'Reálná aktiva'], ['cycle', 'Dlouhodobý růst'], ['shield', 'Hodnota pro generace']]), 'Building the future.', 'Creating lasting value.'), 'padding-top:10px;padding-bottom:0');
  return layout({ o, cesta: '/vize', titulek: 'Vize a strategie', popis: 'Vize a strategické pilíře ELVIOS CORP: reálná aktiva, technologie, mezinárodní rozvoj a odpovědná práce s kapitálem.', telo, prihlasen: pr, obrazek: 'v2-hero-vize' });
}

// ── Proč prádelenské odvětví ────────────────────────────────────────────────
const graf = (ikona, nadpis, a, b, pct) => `<div><div style="display:flex;gap:14px;align-items:flex-start">${ic(ikona).replace('class="ico"', 'class="ico" style="width:40px;height:40px;color:var(--gold);stroke-width:1.4"')}<div><b style="font-family:Montserrat,sans-serif;font-size:17px;color:var(--g);line-height:1.25;display:block">${nadpis}</b><span style="font-size:13.5px;color:var(--ink2)">Velikost trhu (mld. USD)</span></div></div>
<div class="gr"><span class="pct">${pct}</span><div class="a" style="height:${Math.round(a[0] / b[0] * 100)}%">${a[0].toLocaleString('cs-CZ', { minimumFractionDigits: 2 }).replace(/0$/, '')}<small>mld. USD</small></div><div class="b" style="height:100%">${b[0].toLocaleString('cs-CZ', { minimumFractionDigits: 2 }).replace(/0$/, '')}<small>mld. USD</small></div></div>
<div class="gr-osa"><span>${a[1]}<br><small>${a[2]}</small></span><span>${b[1]}<br><small>${b[2]}</small></span></div></div>`;
function procPradelny(o, pr) {
  const telo = hero({ foto: 'v2-hero-proc', nad: 'Proč prádelenské odvětví', h1: 'Svět se mění. <em>Potřeba čistého prádla zůstává.</em>',
    lead: 'Investujeme do odvětví, které stojí na základní lidské potřebě – praní a péči o textil. Je stabilní, dlouhodobě rostoucí a nabízí atraktivní příležitosti pro další rozvoj.',
    akce: btn('/oblasti', 'Oblasti působení', '', 'arrow') + btn('/investori', 'Pro investory', 'o') })
  + sek(`${sekH('Proč je prádelenské odvětví atraktivní')}${ikony([['shirt', 'Základní lidská potřeba', 'Čisté prádlo je součástí každodenního života.'], ['cycle', 'Opakující se poptávka', 'Potřeba praní se pravidelně vrací a není závislá na sezóně.'], ['globe', 'Globální odvětví', 'Využití v domácnostech, hotelech, zdravotnictví, průmyslu i službách.'], ['cog', 'Technologická transformace', 'Automatizace, digitalizace a vyšší energetická efektivita.'], ['layers', 'Reálná aktiva', 'Investice do hmotného majetku s dlouhodobým ekonomickým využitím.'], ['chartup', 'Dlouhodobý potenciál', 'Modernizace tradičního odvětví a rostoucí poptávka po odborných službách.']])}`, 'padding-top:10px')
  + sek(`<div class="grafy"><div><h2>Tradiční odvětví. <em>Rostoucí příležitosti.</em></h2><p>Prádelenské odvětví dlouhodobě roste na globální i evropské úrovni. Rostoucí poptávka po pohodlných, rychlých a profesionálních prádelenských službách spolu s technologickým pokrokem vytváří stabilní a perspektivní trh s významným růstovým potenciálem.</p></div>
${graf('globe', 'Globální trh prádelenských služeb a čistíren', [89.0, '2026', '(odhad)'], [150.9, '2033', '(prognóza)'], '+69,6 %')}
${graf('sparkle', 'Evropský trh samoobslužných prádelen', [5.21, '2024', ''], [9.08, '2030', '(prognóza)'], '+74,3 %')}</div>
<p class="pozn" style="text-align:right">Zdroj: Grand View Research (Laundry Services Market, Self-Service Laundry Market), 2024–2033. Odhady trhu, nejde o údaje o výsledcích společnosti.</p>`, 'padding-top:0')
  + sek(`${sekH('Široké využití napříč odvětvími')}<div class="vyuz">${[['v2-vy-pradelny', 'washer', 'Samoobslužné prádelny'], ['v2-vy-domacnosti', 'house', 'Domácnosti'], ['v2-vy-hotely', 'cloche', 'Hotely a ubytování'], ['v2-vy-zdrav', 'cross', 'Zdravotnictví a sociální služby'], ['v2-vy-prumysl', 'factory', 'Průmysl a služby']].map(([f, i, n]) => `<div><div class="f" style="background-image:url(${F(f)})"></div><div class="t">${ic(i)}<span>${n}</span></div></div>`).join('')}</div>`, 'padding-top:10px')
  + sek(ambice({ nad: 'Naše přesvědčení', h2: 'Stabilní odvětví s budoucností.', p: 'Prádelenské odvětví spojuje každodenní potřebu, moderní technologie a dlouhodobý ekonomický potenciál. Proto v něm vidíme atraktivní příležitost pro investice a udržitelný rozvoj.', foto: 'v2-rucnik-list' })
    + dno('', 'Building the future.', 'Creating lasting value.'), 'padding-top:10px;padding-bottom:0');
  return layout({ o, cesta: '/proc-pradelny', titulek: 'Proč prádelenské odvětví', popis: 'Prádelenské odvětví stojí na základní lidské potřebě. Trh roste globálně i v Evropě.', telo, prihlasen: pr, obrazek: 'v2-hero-proc' });
}

// ── Oblasti našeho působení ─────────────────────────────────────────────────
function oblasti(o, pr) {
  const K = [['v2-ob-samo', 'washer', 'Samoobslužné prádelny', 'Investice do moderních, dostupných a pohodlných prádelenských služeb pro každodenní život.', '/reseni'],
    ['v2-ob-prumysl', 'layers', 'Komerční a průmyslové prádelny', 'Rozvoj profesionálních prádelenských služeb pro hotely, zdravotnictví, firmy a další instituce.', '/kontakt'],
    ['v2-ob-nemovitosti', 'building', 'Komerční nemovitosti a pozemky', 'Investice do pozemků a komerčních nemovitostí s potenciálem pro maloobchod a služby.', '/kontakt#lokalita'],
    ['v2-ob-tech', 'cog', 'Technologie a infrastruktura', 'Modernizace, automatizace a rozvoj provozního zázemí s důrazem na efektivitu, spolehlivost a udržitelnost.', '/reseni']];
  const telo = hero({ foto: 'v2-hero-oblasti', nad: 'Oblasti našeho působení', h1: 'Jedno odvětví. <em>Mnoho příležitostí.</em>',
    lead: 'Vyhledáváme investiční příležitosti napříč prádelenským odvětvím – od moderních služeb pro veřejnost až po profesionální řešení, technologie a komerční nemovitosti.',
    akce: btn('/vize', 'Naše vize', '', 'arrow') + btn('/investori', 'Pro investory', 'o') })
  + sek(`${sekH('Naše investiční oblasti')}<div class="g2">${K.map(([f, i, n, t, h]) => `<a class="karta-ob" href="${h}"><div class="f" style="background-image:url(${F(f)})"></div><div class="t">${ic(i)}<div><h3>${n}</h3><p>${t}</p></div><span class="sip">${ic('arrow')}</span></div></a>`).join('')}</div>
<div style="margin-top:40px">${ikony([['leaf', 'Reálná aktiva'], ['users', 'Široké využití'], ['cycle', 'Diverzifikace'], ['chartup', 'Dlouhodobá hodnota']])}</div>`, 'padding-top:10px')
  + sek(ambice({ nad: 'Naše ambice', h2: 'Dlouhodobý růst a stabilní hodnota.', p: 'Propojujeme prádelenské služby, moderní technologie a nemovitostní aktiva do vyváženého investičního portfolia s cílem vytvářet stabilní a udržitelnou hodnotu pro naše akcionáře.', foto: 'v2-rucniky-bavlna' })
    + dno('', 'Building the future.', 'Creating lasting value.'), 'padding-top:10px;padding-bottom:0');
  return layout({ o, cesta: '/oblasti', titulek: 'Oblasti našeho působení', popis: 'Samoobslužné prádelny, komerční a průmyslové prádelny, nemovitosti a technologie — investiční oblasti ELVIOS CORP.', telo, prihlasen: pr, obrazek: 'v2-hero-oblasti' });
}

// ── Pro investory (bez výnosů — ty jsou v investorské zóně) ─────────────────
function investori(o, pr) {
  const telo = hero({ foto: 'v2-hero-inv', nad: 'Pro investory', h1: 'Staňte se spolumajitelem růstové společnosti s <em>reálnými aktivy.</em>',
    lead: 'Investujeme do každodenních lidských potřeb, reálných aktiv a dlouhodobého růstu hodnoty. Poznejte naši vizi a možnosti spoluvlastnictví ELVIOS CORP a.s.',
    akce: btn('/registrace', 'Projevte investiční zájem', '', 'arrow') + btn('/investor', 'Investorský portál', 'o') })
  + sek(`${sekH('Proč investovat do ELVIOS CORP?')}${ikony([['layers', 'Reálná aktiva', 'Hmotný majetek s dlouhodobou hodnotou.'], ['cycle', 'Stabilní a opakující se poptávka', 'Praní prádla je základní a dlouhodobá potřeba.'], ['chartup', 'Růstový potenciál', 'Škálovatelné řešení s příležitostmi na evropském i globálním trhu.'], ['leaf', 'Diverzifikace', 'Kombinace provozních aktivit, technologií a nemovitostních investic.'], ['users', 'Odpovědné řízení kapitálu', 'Efektivní rozvoj a řízení rizik.'], ['shield', 'Transparentnost', 'Otevřená komunikace, pravidelné informace a jasná pravidla.']])}`, 'padding-top:10px')
  + sek(`<div class="zel2"><div><div class="f" style="background-image:url(${F('v2-rucnik-inv')})"></div><div class="t">${ic('coins').replace('class="ico"', 'class="ico" style="width:38px;height:38px;color:var(--gold2)"')}<h3>Dividendová politika</h3><div class="box-z">Podíl akcionářů na zisku</div><p>Pravidelné sdílení hospodářských výsledků formou dividend. Konkrétní parametry najdete po registraci v investorské zóně.</p></div></div>
<div><div class="t"><h3>Růst hodnoty</h3><div class="box-z">Dlouhodobý investiční horizont</div><p>Strategické cíle zhodnocení a jejich rizika najdete po registraci v investorské zóně.</p>${btn('/registrace', 'Registrovat se', 'zl sm', 'arrow').replace('class="btn', 'style="margin-top:16px" class="btn')}</div><div style="padding:26px 22px 0 0;display:flex;align-items:flex-end"><div class="sloupky" style="width:100%">${[25, 38, 50, 64, 80, 100].map((h) => `<i style="height:${h}%"></i>`).join('')}</div></div></div></div>`, 'padding-top:0')
  + sek(`${sekH('Jak se stát spoluvlastníkem?')}<div class="kroky4">${[['user', 'Registrace', 'Vytvořte si bezplatný investorský účet.', '/registrace'], ['doc', 'Seznámení se společností', 'Poznejte naši strategii, obchodní model a související rizika.', '/vize'], ['chartup', 'Investiční příležitosti', 'Získejte informace o připravovaných emisích akcií a jejich podmínkách.', '/investor'], ['hand', 'Spoluvlastnictví', 'Po řádném nabytí akcií se staňte akcionářem ELVIOS CORP.', '']].map(([i, b, t], k) => `<div><span class="n">${String(k + 1).padStart(2, '0')}</span>${ic(i)}<b>${b}</b><span>${t}</span></div>`).join('')}</div>`, 'padding-top:10px')
  + sek(ambice({ nad: 'Váš další krok', h2: 'Budoucnost tvoříme společně.', p: 'Registrujte se a získejte informace o připravovaných investičních příležitostech.', foto: 'v2-laptop', akce: btn('/registrace', 'Registrace spolumajitele', 'bila', 'arrow') })
    + `<p class="pozn" style="margin-top:18px">Informace na této stránce nejsou nabídkou ani výzvou k úpisu cenných papírů. Investování do akcií je spojeno s rizikem ztráty investovaného kapitálu. Podmínky případné emise budou zveřejněny v souladu s právními předpisy.</p>`, 'padding-top:10px');
  return layout({ o, cesta: '/investori', titulek: 'Pro investory', popis: 'Staňte se spolumajitelem ELVIOS CORP — reálná aktiva, stabilní poptávka a dlouhodobý růst.', telo, prihlasen: pr, obrazek: 'v2-hero-inv' });
}

// ── Udržitelnost ────────────────────────────────────────────────────────────
function udrzitelnost(o, pr) {
  const telo = hero({ foto: 'v2-hero-udrz', nad: 'Udržitelnost', h1: 'Odpovědné investice. <em>Udržitelná budoucnost.</em>',
    lead: 'Rozvíjíme prádelenské odvětví moderně, efektivně a s ohledem na lidi, zdroje i dlouhodobou hodnotu.',
    akce: btn('#esg', 'Náš přístup', '', 'arrow') + btn('/investori', 'Pro investory', 'o') })
  + sek(`${sekH('Naše priority v oblasti udržitelnosti')}<div class="pri6">${[['drop', 'Efektivní využívání vody', 'Moderní technologie minimalizují spotřebu vody při zachování špičkových výsledků praní.'], ['bolt', 'Energetická účinnost', 'Úsporná zařízení a chytré řízení provozu snižují energetickou náročnost.'], ['cycle', 'Dlouhá životnost', 'Spolehlivá a odolná technologie s důrazem na servis, modernizaci a dlouhodobé využití.'], ['layers', 'Odpovědná péče o textil', 'Šetrné prací programy prodlužují životnost oděvů a textilií.'], ['users', 'Dostupnost služeb', 'Moderní a pohodlné praní pro širokou veřejnost, firmy i instituce.'], ['chartup', 'Dlouhodobá ekonomická udržitelnost', 'Stabilní podnikání, efektivní provoz a budování hodnoty pro investory i budoucí generace.']].map(([i, b, t], k) => `<div>${ic(i)}<div><b>${b}</b><span>${t}</span></div></div>`).join('')}</div>`, 'padding-top:10px')
  + sek(`<div id="esg" class="split" style="grid-template-columns:auto 1fr;gap:30px;margin-bottom:24px"><h2 style="margin:0;padding-right:30px;border-right:1.5px solid var(--gold2)">Náš přístup ESG</h2><p style="margin:0;font-size:17px">Udržitelnost vnímáme komplexně – propojujeme environmentální odpovědnost, společenský přínos a dlouhodobě stabilní ekonomický rozvoj.</p></div>
<div class="esg3">${[['leaf', 'E – Environmentální', ['Úsporné technologie a efektivní provoz', 'Šetrné využívání vody a energie', 'Snižování environmentální stopy']], ['users', 'S – Společenský', ['Dostupné služby pro každodenní život', 'Podpora lokálních komunit', 'Moderní a bezpečné prostředí']], ['shield', 'G – Řízení společnosti', ['Odpovědné řízení a transparentnost', 'Dlouhodobá tvorba hodnoty', 'Stabilita a řízený růst']]].map(([i, h, l]) => `<div><h3>${ic(i)}${h}</h3><ul class="fajf">${l.map((x) => `<li>${ic('check')}${x}</li>`).join('')}</ul></div>`).join('')}</div>`, 'padding-top:0')
  + sek(ambice({ nad: 'Naše ambice', h2: 'Udržitelný růst s reálným dopadem.', p: 'Investujeme do moderní infrastruktury a technologií, které přinášejí užitek lidem, životnímu prostředí i našim akcionářům.', foto: 'v2-udrz-budova', akce: btn('/vize', 'Více o naší vizi', 'bila', 'arrow') })
    + dno('', 'Building the future.', 'Creating lasting value.'), 'padding-top:10px;padding-bottom:0');
  return layout({ o, cesta: '/udrzitelnost', titulek: 'Udržitelnost', popis: 'Odpovědné investice a udržitelná budoucnost prádelenského odvětví — přístup ESG společnosti ELVIOS CORP.', telo, prihlasen: pr, obrazek: 'v2-hero-udrz' });
}

// ── Média ───────────────────────────────────────────────────────────────────
function media(o, pr) {
  const sp = o.spolecnost || {}, ozn = S.seradit(o.oznameni || []), dok = S.seradit(o.dokumenty || []);
  const fotky = ['v2-news-pracky', 'v2-news-list', 'v2-news-graf'];
  const prvni = ozn[0], dalsi = ozn.slice(1, 4);
  const text = (x, n) => { const t = String(x.text || '').replace(/\s+/g, ' ').trim(); return esc(t.length > n ? t.slice(0, n).replace(/\s\S*$/, '') + '…' : t); };
  const telo = hero({ foto: 'v2-hero-media', nad: 'Média a aktuality', h1: 'Informace. Události. <em>Vývoj.</em>',
    lead: 'Oficiální zdroj novinek, tiskových zpráv a aktuálních informací ze společnosti ELVIOS CORP a prádelenského odvětví.',
    akce: btn('/registrace', 'Odebírat aktuality', '', 'arrow') + btn('#kontakt-media', 'Kontakt pro média', 'o') })
  + sek(`<div class="kat4">${[['mega', 'Aktuality společnosti', 'Důležité události a milníky ELVIOS CORP.', '#aktuality'], ['news', 'Tiskové zprávy', 'Oficiální oznámení a vyjádření společnosti.', '#aktuality'], ['bars', 'Prádelenské odvětví', 'Vývoj trhu, trendy a technologie.', '/proc-pradelny'], ['users', 'Informace pro akcionáře', 'Veřejná oznámení, dokumenty a hospodářské výsledky.', '/investor']].map(([i, b, t, h]) => `<a href="${h}">${ic(i)}<b>${b}</b><span>${t}</span><span class="sip">${ic('arrow')}</span></a>`).join('')}</div>`, 'padding-top:10px')
  + sek(`<div id="aktuality">${sekH('Nejnovější aktuality')}</div>${prvni ? `<div class="news-hl"><div class="f" style="background-image:url(${F('v2-news-budova')})"><span class="tag2">Aktualita společnosti</span></div><div class="t"><p style="margin:0;color:var(--ink2)">${datum(prvni.datum)}</p><h2 style="font-size:28px;margin-top:6px">${esc(prvni.nadpis)}</h2>${odst(prvni.text)}</div></div>
${dalsi.length ? `<div class="news3">${dalsi.map((x, i) => `<div><div class="f" style="background-image:url(${F(fotky[i % 3])})"></div><div class="t"><p style="margin:0;font-size:13.5px;color:var(--ink2)">${datum(x.datum)}</p><h3>${esc(x.nadpis)}</h3><p style="font-size:14.5px;margin:0">${text(x, 160)}</p></div></div>`).join('')}</div>` : ''}`
    : `<div class="ka" style="text-align:center"><p style="margin:0">Zatím jsme nezveřejnili žádné aktuality. Chcete je dostávat jako první? <a href="/registrace"><b>Zaregistrujte se</b></a>.</p></div>`}
<div class="g2" style="margin-top:24px"><a class="karta-ob" href="#dokumenty"><div class="t">${ic('doc')}<div><h3>Dokumenty ke stažení</h3><p>Výroční zprávy, účetní závěrky a další veřejné dokumenty.</p></div><span class="sip">${ic('arrow')}</span></div></a>
<a class="karta-ob" href="mailto:${esc(sp.email || 'info@elvios-corp.com')}?subject=${encodeURIComponent('Mediální materiály')}"><div class="t">${ic('image')}<div><h3>Mediální materiály</h3><p>Logo, profil společnosti, fotografie a tiskové podklady na vyžádání.</p></div><span class="sip">${ic('arrow')}</span></div></a></div>
<div class="ka" id="dokumenty" style="margin-top:24px"><h2 style="display:flex;gap:12px;align-items:center;font-size:24px">${ic('doc')}Dokumenty</h2><div class="cara"></div>${S.dokumentyHtml(dok)}</div>`, 'padding-top:10px')
  + sek(`<div id="kontakt-media">${ambice({ nad: 'Kontakt pro média', h2: 'Máte dotaz nebo zájem o rozhovor?', p: 'Kontaktujte nás e-mailem, rádi vám odpovíme.', foto: 'v2-mikrofon', akce: `<a class="btn bila" href="mailto:${esc(sp.email || 'info@elvios-corp.com')}">${ic('mail')}${esc(sp.email || 'info@elvios-corp.com')}${ic('arrow')}</a>` })}</div>
` + dno('', 'Building the future.', 'Creating lasting value.'), 'padding-top:10px;padding-bottom:0');
  return layout({ o, cesta: '/media', titulek: 'Média a aktuality', popis: 'Aktuality, tiskové zprávy a dokumenty společnosti ELVIOS CORP a.s.', telo, prihlasen: pr, obrazek: 'v2-hero-media' });
}

// ── Kontakt ─────────────────────────────────────────────────────────────────
function kontakt(o, pr, zprava) {
  const sp = o.spolecnost || {};
  const telo = hero({ foto: 'v2-hero-kontakt', nad: 'Kontakt', h1: 'Společně vytváříme <em>nové příležitosti.</em>',
    lead: 'Máte zájem o investici, obchodní spolupráci, chcete nabídnout vhodnou lokalitu nebo se na nás obrátit s dotazem? Rádi s vámi navážeme kontakt.',
    akce: btn('#formulare', 'Napsat nám', '', 'arrow') + btn('#faq', 'Časté dotazy', 'o') })
  + sek(`${sekH('S čím vám můžeme pomoci?')}<div class="kat4">${[['chartup', 'Investoři a budoucí akcionáři', 'Informace o investičních příležitostech a připravovaných emisích akcií.', '#investovat'], ['hand', 'Obchodní spolupráce', 'Partnerství, distribuce, provozní spolupráce a další formy spolupráce.', `mailto:${esc(sp.email || 'info@elvios-corp.com')}?subject=${encodeURIComponent('Obchodní spolupráce')}`], ['building', 'Nemovitosti a pozemky', 'Nabídka vhodných pozemků, komerčních objektů nebo prostor.', '#lokalita'], ['mega', 'Média a veřejnost', 'Tiskové dotazy, mediální spolupráce a obecné informace.', '/media#kontakt-media']].map(([i, b, t, h]) => `<a href="${h}">${ic(i)}<b>${b}</b><span>${t}</span><span class="sip">${ic('arrow')}</span></a>`).join('')}</div>`, 'padding-top:10px')
  + sek(`<div class="g2" id="formulare" style="align-items:start">
<div class="ka" style="padding:0" id="investovat"><div style="background:var(--g);color:#fff;padding:20px 24px;display:flex;gap:16px;align-items:center">${ic('bars').replace('class="ico"', 'class="ico" style="width:42px;height:42px;color:var(--gold2)"')}<div><b style="font-family:Montserrat,sans-serif;font-size:24px">Mám zájem investovat</b><br><span style="color:rgba(255,255,255,.85)">Registrujte svůj zájem a získejte informace o připravovaných investičních příležitostech.</span></div></div>
<form method="get" action="/registrace" style="padding:10px 24px 24px"><label class="f">Jméno a příjmení *</label><input class="in" name="jmeno" required maxlength="120" placeholder="Zadejte své jméno a příjmení" autocomplete="name">
<label class="f">E-mail *</label><input class="in" type="email" name="email" required maxlength="160" placeholder="Zadejte svůj e-mail" autocomplete="email">
<label class="f">Předpokládaná výše investice <small>(nepovinné)</small></label><select class="in" name="castka"><option value="">Vyberte orientační rozmezí</option>${CASTKY.map((c) => `<option>${c}</option>`).join('')}</select>
<button class="btn" type="submit" style="width:100%;margin-top:22px">Vytvořit účet zdarma${ic('arrow')}</button>
<p style="text-align:center;font-size:14px;color:var(--ink2);margin:14px 0 0;display:flex;gap:8px;justify-content:center;align-items:center">${ic('shield').replace('class="ico"', 'class="ico" style="width:18px;height:18px;color:var(--gold)"')}Registrace je nezávazná a nezakládá povinnost investovat.</p></form></div>
<div class="ka" style="padding:0" id="lokalita"><div style="background:var(--g);color:#fff;padding:20px 24px;display:flex;gap:16px;align-items:center">${ic('pin').replace('class="ico"', 'class="ico" style="width:42px;height:42px;color:var(--gold2)"')}<div><b style="font-family:Montserrat,sans-serif;font-size:24px">Nabízím nemovitost nebo lokalitu</b><br><span style="color:rgba(255,255,255,.85)">Máte k dispozici pozemek, komerční objekt nebo vhodný prostor? Zašlete nám podrobnosti a my vás budeme kontaktovat.</span></div></div>
<div style="padding:4px 24px 24px">${zprava ? `<div class="msg ${zprava.ok ? 'ok' : 'err'}" style="margin-top:16px">${esc(zprava.text)}</div>` : ''}
<form id="flok" method="post" action="/kontakt/lokalita" novalidate>
<label class="f">Typ nabídky *</label><div class="vol">${[['pozemek', 'Pozemek'], ['objekt', 'Komerční objekt'], ['prostor', 'Prostor v objektu']].map(([v, n]) => `<label><input type="checkbox" name="typy" value="${v}">${n}</label>`).join('')}</div>
<label class="f">Forma nabídky *</label><div class="vol">${[['prodej', 'Prodej'], ['pronajem', 'Pronájem']].map(([v, n], k) => `<label><input type="radio" name="typ_nabidky" value="${v}"${k ? '' : ' checked'}>${n}</label>`).join('')}</div>
<div class="g2" style="gap:14px"><div><label class="f">Adresa / lokalita *</label><input class="in" name="adresa" required maxlength="300" placeholder="Zadejte adresu nebo lokalitu"></div><div><label class="f">Cena <small>(pokud je známa)</small></label><input class="in" name="cena" maxlength="120" placeholder="Uveďte cenu"></div></div>
<div class="g3" style="gap:14px;grid-template-columns:1fr 1fr 1fr"><div><label class="f">Kontaktní osoba *</label><input class="in" name="jmeno" required maxlength="120" placeholder="Jméno a příjmení" autocomplete="name"></div><div><label class="f">E-mail *</label><input class="in" type="email" name="email" required maxlength="160" placeholder="Zadejte e-mail" autocomplete="email"></div><div><label class="f">Telefon <small>(nepovinné)</small></label><input class="in" name="telefon" maxlength="40" placeholder="Zadejte telefon" autocomplete="tel"></div></div>
<label class="f">Fotografie / dokumenty <small>(nepovinné)</small></label><div class="drop" id="drop">${ic('upload')}<span>Přetáhněte soubory sem nebo klikněte pro výběr<br><small style="color:var(--ink2)">(JPG, PNG, PDF, max. 10 MB, nejvýše 6 souborů)</small></span></div><input type="file" id="foto" accept="image/jpeg,image/png,image/webp,application/pdf" multiple hidden><div class="nahl" id="nahl"></div>
<label class="chk"><input type="checkbox" name="souhlas" value="1" required><span>Souhlasím se zpracováním údajů pro vyřízení nabídky podle <a href="/zasady" target="_blank">zásad ochrany osobních údajů</a>. *</span></label>
<input type="text" name="web" tabindex="-1" autocomplete="off" style="position:absolute;left:-5000px" aria-hidden="true">
<div class="msg err" id="ferr" hidden></div><button class="btn" type="submit" style="width:100%">Odeslat nabídku${ic('arrow')}</button></form></div></div></div>`, 'padding-top:10px')
  + sek(`<div class="ka"><div class="g3" style="align-items:center">
<div style="display:flex;gap:16px;align-items:center">${ic('mail').replace('class="ico"', 'class="ico" style="width:46px;height:46px;color:var(--gold);stroke-width:1.4"')}<div><b style="font-family:Montserrat,sans-serif;color:var(--g);font-size:18px">Obecný kontakt</b><br><a href="mailto:${esc(sp.email || 'info@elvios-corp.com')}" style="font-size:18px;color:var(--ink);text-decoration:none">${esc(sp.email || 'info@elvios-corp.com')}</a>${sp.telefon ? '<br>' + esc(sp.telefon) : ''}</div></div>
<div style="display:flex;gap:16px;align-items:center">${ic('idcard').replace('class="ico"', 'class="ico" style="width:46px;height:46px;color:var(--gold);stroke-width:1.4"')}<div><b style="font-family:Montserrat,sans-serif;color:var(--g);font-size:18px">${esc(sp.nazev || 'ELVIOS CORP a.s.')}</b><br>${sp.ico ? 'IČO: ' + esc(sp.ico) : ''}${sp.sidlo ? '<br>' + esc(sp.sidlo) : ''}</div></div>
<div><b style="font-family:Montserrat,sans-serif;color:var(--g);font-size:18px">Sledujte nás</b>${socialni(sp, true)}</div></div></div>
<div class="ka" id="faq" style="margin-top:24px"><h2 style="font-size:24px">Časté dotazy</h2><div class="cara"></div>${[['Zavazuje mě registrace k investici?', 'Ne. Registrace v investorské zóně je zdarma a nezávazná. Slouží k tomu, abyste dostávali informace o připravovaných emisích.'], ['Kde najdu informace o emisi akcií?', 'Po registraci v investorské zóně. Tam zveřejňujeme podmínky, plán emisí a související rizika.'], ['Jaké lokality hledáte?', 'Pozemky, komerční objekty i prostory v objektech s dobrou dostupností a návštěvností — u retailových parků, čerpacích stanic, obchodních center a parkovišť.'], ['Jak rychle se ozvete?', 'Na nabídky a dotazy odpovídáme zpravidla do několika pracovních dnů.']].map(([q, a]) => `<details class="faq" style="border-bottom:1px solid var(--line);padding:12px 0"><summary style="font-weight:700;cursor:pointer">${q}</summary><p style="margin:8px 0 0">${a}</p></details>`).join('')}</div>`, 'padding-top:0')
  + sek(ambice({ nad: 'ELVIOS CORP', h2: 'Building the future.<br>Creating lasting value.', p: 'Investujeme do každodenních lidských potřeb a budujeme hodnotu pro další generace.', foto: 'v2-kont-rucniky' }), 'padding-top:10px;padding-bottom:0')
  + `<script>${KONTAKT_JS}</script>`;
  return layout({ o, cesta: '/kontakt', titulek: 'Kontakt', popis: 'Kontaktujte ELVIOS CORP — investice, obchodní spolupráce, nabídka nemovitosti nebo lokality, média.', telo, prihlasen: pr, obrazek: 'v2-hero-kontakt' });
}
// Obrázky se v prohlížeči zmenší (max 1600 px, JPEG); PDF se pošle beze změny (max 8 MB).
const KONTAKT_JS = `(function(){var f=document.getElementById('flok');if(!f)return;var soubory=[],d=document.getElementById('drop'),inp=document.getElementById('foto'),nahl=document.getElementById('nahl'),err=document.getElementById('ferr');
function kresli(){nahl.innerHTML='';soubory.forEach(function(x,i){var e=document.createElement('div');if(/^data:image/.test(x.data))e.style.backgroundImage='url('+x.data+')';else{e.style.background='#f5ecd6';e.style.display='grid';e.style.placeItems='center';e.style.fontSize='12px';e.style.fontWeight='800';e.textContent='PDF'}e.title=x.jmeno;var b=document.createElement('button');b.type='button';b.textContent='×';b.onclick=function(){soubory.splice(i,1);kresli()};e.appendChild(b);nahl.appendChild(e)})}
function chyba(t){err.textContent=t;err.hidden=false}
function pridej(files){err.hidden=true;Array.prototype.slice.call(files).forEach(function(file){if(soubory.length>=6)return chyba('Nejvýše 6 souborů.');if(file.size>10*1024*1024)return chyba('Soubor '+file.name+' je větší než 10 MB.');var r=new FileReader();
if(file.type==='application/pdf'){if(file.size>8*1024*1024)return chyba('PDF může mít nejvýše 8 MB.');r.onload=function(){soubory.push({jmeno:file.name,data:r.result});kresli()};r.readAsDataURL(file);return}
if(!/^image\\//.test(file.type))return chyba('Podporujeme JPG, PNG a PDF.');
r.onload=function(){var im=new Image();im.onload=function(){var m=1600,w=im.width,h=im.height,s=Math.min(1,m/Math.max(w,h));var c=document.createElement('canvas');c.width=Math.round(w*s);c.height=Math.round(h*s);c.getContext('2d').drawImage(im,0,0,c.width,c.height);if(soubory.length<6){soubory.push({jmeno:file.name,data:c.toDataURL('image/jpeg',.82)});kresli()}};im.src=r.result};r.readAsDataURL(file)})}
d.onclick=function(){inp.click()};inp.onchange=function(){pridej(inp.files);inp.value=''};
['dragenter','dragover'].forEach(function(t){d.addEventListener(t,function(e){e.preventDefault();d.classList.add('over')})});['dragleave','drop'].forEach(function(t){d.addEventListener(t,function(e){e.preventDefault();d.classList.remove('over')})});d.addEventListener('drop',function(e){pridej(e.dataTransfer.files)});
f.addEventListener('submit',function(e){e.preventDefault();err.hidden=true;if(!f.checkValidity()){f.reportValidity();return}
var o={typy:[]};new FormData(f).forEach(function(v,k){if(k==='typy')o.typy.push(v);else o[k]=v});if(!o.typy.length)return chyba('Vyberte prosím typ nabídky.');o.fotky=soubory;var b=f.querySelector('button[type=submit]');b.disabled=true;b.style.opacity=.6;
fetch('/kontakt/lokalita',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)}).then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})}).then(function(x){if(x.ok){location.href='/kontakt?ok=1#lokalita'}else{throw new Error(x.j.error||'Odeslání se nepodařilo.')}}).catch(function(e){chyba(e.message);b.disabled=false;b.style.opacity=1})})})();`;

module.exports = { oSpolecnosti, vize, procPradelny, oblasti, investori, udrzitelnost, media, kontakt };
