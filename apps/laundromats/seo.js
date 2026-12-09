// Laundromats — co web říká vyhledávačům a jazykovým modelům.
//
// Tři věci, které tu dosud chyběly:
//   • sitemap.xml — seznam stránek, které mají být v indexu, s jazykovými verzemi
//   • canonical — která adresa je ta pravá, když se tatáž stránka dá otevřít víc způsoby
//   • JSON-LD Organization — kdo je Best Series, strojově čitelně
//
// Údaje o firmě se neopisují: berou se ze stejného místa jako stránka o ochraně
// osobních údajů (gdpr-page.js). Dvě kopie by se dřív nebo později rozešly a
// nesoulad údajů napříč internetem je přesně to, co vyhledávačům vadí.
'use strict';

const I18N = require('./i18n');
const { SPRAVCE } = require('./gdpr-page');

// Stránky, které mají být v indexu. Taxativně: co tu není, do sitemapy nepatří.
// Stránky za přihlášením (účet, nástroje, marketplace) tu schválně nejsou —
// robot by na nich stejně skončil na přihlášení.
// priorita je relativní v rámci webu, zmena říká, jak často se text mění.
const STRANKY = [
  { cesta: '/', priorita: '1.0', zmena: 'weekly' },
  { cesta: '/cesta', priorita: '0.9', zmena: 'weekly' },
  { cesta: '/cesta/info', priorita: '0.8', zmena: 'monthly' },
  { cesta: '/cesta/ekonomika', priorita: '0.8', zmena: 'monthly' },
  { cesta: '/cesta/ekonomika/podrobne', priorita: '0.6', zmena: 'monthly' },
  { cesta: '/cesta/vlastni-kapital', priorita: '0.6', zmena: 'monthly' },
  { cesta: '/cesta/financovani', priorita: '0.6', zmena: 'monthly' },
  { cesta: '/cesta/schuzka', priorita: '0.7', zmena: 'monthly' },
  { cesta: '/gdpr', priorita: '0.2', zmena: 'yearly' },
];

// Adresy, které do indexu nepatří, a robot si je nemá ani zkoušet.
const ZAKAZANE = ['/api/', '/admin/', '/sso', '/r/', '/cesta/ucet', '/cesta/prihlaseni',
  '/cesta/registrace', '/cesta/overit', '/cesta/zapomenute-heslo', '/cesta/nove-heslo',
  '/cesta/aktivace', '/cesta/odhlasit', '/videocall'];

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const bezLomitka = (u) => String(u || '').replace(/\/+$/, '');
// Adresa jazykové verze: čeština bez předpony, ostatní s /en, /pl…
const adresa = (zaklad, cesta, lang) =>
  bezLomitka(zaklad) + (lang && lang !== 'cs' ? '/' + lang : '') + (cesta === '/' ? '/' : cesta);

// ─── sitemap.xml ─────────────────────────────────────────────────────────────
// Každá stránka je v sitemapě jednou za každý jazyk a u každé jsou odkazy na
// všechny ostatní jazyky (xhtml:link). Tak to Google chce u vícejazyčných webů:
// sama hreflang značka v hlavičce stránky nestačí, pokud se na překlad nikdo
// neproklikne.
function sitemap(verejnaAdresa, ted) {
  const jazyky = I18N.available();
  const datum = (ted ? new Date(ted) : new Date()).toISOString().slice(0, 10);
  const radky = [];
  STRANKY.forEach((s) => {
    jazyky.forEach((lang) => {
      const alt = jazyky.map((l) => '    <xhtml:link rel="alternate" hreflang="' + esc(l)
        + '" href="' + esc(adresa(verejnaAdresa, s.cesta, l)) + '"/>').join('\n');
      radky.push('  <url>\n'
        + '    <loc>' + esc(adresa(verejnaAdresa, s.cesta, lang)) + '</loc>\n'
        + alt + '\n'
        + '    <xhtml:link rel="alternate" hreflang="x-default" href="' + esc(adresa(verejnaAdresa, s.cesta, 'cs')) + '"/>\n'
        + '    <lastmod>' + datum + '</lastmod>\n'
        + '    <changefreq>' + s.zmena + '</changefreq>\n'
        + '    <priority>' + s.priorita + '</priority>\n'
        + '  </url>');
    });
  });
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n'
    + radky.join('\n') + '\n</urlset>\n';
}

// ─── robots.txt ──────────────────────────────────────────────────────────────
function robots(verejnaAdresa) {
  return 'User-agent: *\n'
    + ZAKAZANE.map((c) => 'Disallow: ' + c).join('\n') + '\n\n'
    + 'Sitemap: ' + bezLomitka(verejnaAdresa) + '/sitemap.xml\n';
}

// ─── canonical ───────────────────────────────────────────────────────────────
// Bez něj bere vyhledávač každou podobu adresy jako jinou stránku: s parametrem
// z reklamy, s www i bez, s lomítkem i bez. Síla odkazů se tím tříští mezi
// kopie téhož. Canonical říká, která z nich je ta pravá.
// Jazyková předpona je součástí adresy — /en/cesta je vlastní stránka, ne kopie.
function canonical(cestaBezPredpony, verejnaAdresa, lang) {
  return '<link rel="canonical" href="' + esc(adresa(verejnaAdresa, cestaBezPredpony || '/', lang)) + '">';
}

// Patří tahle adresa do indexu? Co není v seznamu stránek, dostane noindex —
// ať se do vyhledávání nedostanou přihlašovací a účtové stránky.
const vIndexu = (cesta) => STRANKY.some((s) => s.cesta === (cesta || '/'));

// ─── JSON-LD ─────────────────────────────────────────────────────────────────
// Kdo je Best Series, strojově. Tohle si čtou vyhledávače i jazykové modely,
// když mají říct, kdo prádlomaty vyrábí. Údaje jsou z gdpr-page.js, ne opsané.
function organizationJsonLd(verejnaAdresa) {
  const [ulice, ctvrt, psc] = String(SPRAVCE.adresa).split(',').map((x) => x.trim());
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: SPRAVCE.nazev,
    url: bezLomitka(verejnaAdresa) + '/',
    email: SPRAVCE.email,
    identifier: [{ '@type': 'PropertyValue', propertyID: 'ICO', value: SPRAVCE.ico }],
    vatID: 'CZ' + SPRAVCE.ico,
    address: {
      '@type': 'PostalAddress',
      streetAddress: ulice + (ctvrt ? ', ' + ctvrt : ''),
      postalCode: (psc || '').replace(/\s+/g, ' ').trim(),
      addressLocality: 'Ostrava',
      addressCountry: 'CZ',
    },
    logo: bezLomitka(verejnaAdresa) + '/favicon.svg',
  };
  return '<script type="application/ld+json">' + JSON.stringify(data) + '</script>';
}

module.exports = { STRANKY, ZAKAZANE, sitemap, robots, canonical, vIndexu, organizationJsonLd, adresa };
