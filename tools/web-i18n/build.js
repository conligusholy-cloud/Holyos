// Best Series — generátor jazykových verzí webu (zdroj: web-vyroba/index.html, česky)
// Použití:  npm install   (jednou)
//           node build.js --extract   → vytvoří/aktualizuje catalog.json (seznam českých textů)
//           node build.js             → vygeneruje web-vyroba/{en,de,es,pl,sq,pt}/index.html
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cheerio = require('cheerio');

const ROOT = path.resolve(__dirname, '..', '..', 'web-vyroba');
const SRC = path.join(ROOT, 'index.html');
const CAT = path.join(__dirname, 'catalog.json');
const TR = path.join(__dirname, 'translations');
const SITE = 'https://www.bestseries.cz';
const LANGS = {
  en: { name: 'English', code: 'EN', locale: 'en-GB' },
  de: { name: 'Deutsch', code: 'DE', locale: 'de-DE' },
  es: { name: 'Español', code: 'ES', locale: 'es-ES' },
  pl: { name: 'Polski', code: 'PL', locale: 'pl-PL' },
  sq: { name: 'Shqip', code: 'SQ', locale: 'sq-AL' },
  pt: { name: 'Português', code: 'PT', locale: 'pt-PT' }
};

// Řetězce uvnitř JavaScriptu (musí přesně odpovídat zdroji)
const JS_STRINGS = [
  'Odesílám…', 'Odeslat poptávku',
  'Poptávku se nepodařilo odeslat, zkuste to prosím znovu.',
  'Chyba připojení, zkuste to prosím znovu.',
  'Děkujeme, poptávku máme',
  'Ozveme se vám s nabídkou, obvykle do jednoho pracovního dne.',
  'Česká republika', 'Polsko', 'Slovensko', 'Irsko', 'Anglie', 'Portugalsko', 'Albánie'
];
// Texty, které se nepřekládají (názvy, značky)
const KEEP = new Set(['MINI', 'FLEX', 'MAX', 'Facebook', 'Instagram', 'LinkedIn', 'YouTube', 'Orlen', 'BUBLE', 'The Clothes Wash', 'Best Series s.r.o.', 'BS Laundromats Industries']);
const INLINE = new Set(['b', 'em', 'strong', 'i', 'span', 'small', 'br', 'sup', 'sub', 'u', 'mark', 'abbr', 'wbr']);
const SKIP_TAGS = new Set(['script', 'style', 'svg', 'canvas', 'noscript', 'video', 'source', 'path', 'defs', 'symbol', 'use', 'title']);
const ATTRS = ['alt', 'title', 'placeholder', 'aria-label', 'data-n'];

const norm = (s) => s.trim().replace(/\s+/g, ' ');
const hasText = (s) => /[A-Za-zÀ-ž]/.test(s.replace(/<[^>]+>/g, ''));
const idOf = (s) => 't' + crypto.createHash('sha1').update(s).digest('hex').slice(0, 8);

function skipEl($, n) {
  const c = $(n).attr('class') || '';
  return SKIP_TAGS.has(n.name) || /\b(lang|mlang|lang-m)\b/.test(c);
}
function isLeaf($, el, top) {
  return $(el).contents().toArray().every((n) =>
    n.type === 'text' || n.type === 'comment' ||
    (n.type === 'tag' && INLINE.has(n.name) && isLeaf($, n, false)));
}

// Projde dokument a pro každý překládatelný text zavolá cb(klíč, nastavit)
function visit($, cb) {
  function walk(el) {
    $(el).contents().toArray().forEach((n) => {
      if (n.type !== 'tag' || skipEl($, n)) return;
      if (!$(n).text().trim()) return;
      if (isLeaf($, n)) {
        const inner = norm($(n).html());
        if (hasText(inner) && !KEEP.has(inner)) cb(inner, (t) => $(n).html(t));
      } else {
        $(n).contents().toArray().forEach((c) => {
          if (c.type !== 'text') return;
          const t = norm(c.data);
          if (t && hasText(t) && !KEEP.has(t)) {
            const lead = /^\s/.test(c.data) ? ' ' : '', trail = /\s$/.test(c.data) ? ' ' : '';
            cb(t, (x) => { c.data = lead + x + trail; });
          }
        });
        walk(n);
      }
    });
  }
  walk($('body').get(0));
  $('body *').each((i, e) => {
    if (skipEl($, e)) return;
    ATTRS.forEach((a) => {
      const v = $(e).attr(a);
      if (v && hasText(v) && !KEEP.has(norm(v))) cb(norm(v), (t) => $(e).attr(a, t));
    });
  });
  const d = $('meta[name="description"]');
  if (d.length) cb(norm(d.attr('content')), (t) => d.attr('content', t));
  const ti = $('title');
  if (ti.length) cb(norm(ti.text()), (t) => ti.text(t));
}

function load() { return cheerio.load(fs.readFileSync(SRC, 'utf8'), { decodeEntities: false }); }

function extract() {
  const $ = load(), set = new Map();
  visit($, (k) => set.set(k, idOf(k)));
  JS_STRINGS.forEach((k) => set.set(k, idOf(k)));
  const cat = [...set.entries()].map(([cs, id]) => ({ id, cs }));
  fs.writeFileSync(CAT, JSON.stringify(cat, null, 1));
  console.log('Katalog: ' + cat.length + ' textů → catalog.json');
}

const esc = (s, q) => s.replace(/\\/g, '\\\\').replace(new RegExp(q, 'g'), '\\' + q);

function build() {
  const cat = JSON.parse(fs.readFileSync(CAT, 'utf8'));
  const byCs = new Map(cat.map((c) => [c.cs, c.id]));
  const srcHtml = fs.readFileSync(SRC, 'utf8');
  let problems = 0;
  for (const [lang, L] of Object.entries(LANGS)) {
    const tf = path.join(TR, lang + '.json');
    if (!fs.existsSync(tf)) { console.log('Chybí překlad ' + lang); problems++; continue; }
    const dict = JSON.parse(fs.readFileSync(tf, 'utf8'));
    const tr = (cs) => { const id = byCs.get(cs); const t = id && dict[id]; if (!t) { console.warn('[' + lang + '] chybí překlad: ' + cs.slice(0, 70)); problems++; return null; } return t; };
    const $ = cheerio.load(srcHtml, { decodeEntities: false });
    visit($, (k, set) => { const t = tr(k); if (t) set(t); });
    // hlavička: jazyk, canonical, odkazy
    $('html').attr('lang', lang);
    $('link[rel="canonical"]').attr('href', SITE + '/' + lang + '/');
    $('.lang .lc').text(L.code);
    $('.lang-m a, .mlang a').each((i, a) => $(a).toggleClass('cur', $(a).attr('data-l') === lang));
    // absolutní cesty k obrázkům a videím (stránka leží v podsložce)
    $('[src],[poster]').each((i, e) => ['src', 'poster'].forEach((a) => { const v = $(e).attr(a); if (v && /^(img|video)\//.test(v)) $(e).attr(a, '/' + v); }));
    let out = $.html();
    // řetězce v JavaScriptu
    JS_STRINGS.forEach((cs) => {
      const t = tr(cs); if (!t) return;
      out = out.split("'" + cs + "'").join("'" + esc(t, "'") + "'");
      out = out.split('"' + cs + '"').join('"' + esc(t, '"') + '"');
      // tyto dva texty jsou uvnitř JS řetězce v apostrofech → apostrof v překladu (např. albánské „t'ju“) se musí escapovat
      out = out.split('>' + cs + '</h3>').join('>' + esc(t, "'") + '</h3>');
      out = out.split('>' + cs + '</p>').join('>' + esc(t, "'") + '</p>');
    });
    out = out.split("toLocaleString('cs-CZ')").join("toLocaleString('" + L.locale + "')");
    // odkaz do hry: každá jazyková verze má vlastní zdroj ve statistikách hry
    out = out.split('zdroj=bestseries-cz"').join('zdroj=bestseries-cz-' + lang + '"');
    out = out.split('(x.j&&x.j.error)||').join('');
    // zásady ochrany údajů a cookies: každá jazyková verze má vlastní /xx/zasady
    out = out.split('"/zasady"').join('"/' + lang + '/zasady"');
    // Kontrola: každý inline skript musí jít přeložit (jinak by na stránce přestaly fungovat grafy, mapa, formulář…)
    const vm = require('vm');
    (out.match(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/g) || []).forEach((blk, i) => {
      const code = blk.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
      try { new vm.Script(code); } catch (e) { console.error('[' + lang + '] CHYBA v JavaScriptu (skript ' + i + '): ' + e.message); problems++; }
    });
    const dir = path.join(ROOT, lang);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), out);
    console.log(lang + ' → ' + path.relative(ROOT, path.join(dir, 'index.html')) + ' (' + Math.round(out.length / 1024) + ' kB)');
  }
  if (problems) { console.log('Upozornění: ' + problems); process.exitCode = 1; }
}

process.argv.includes('--extract') ? extract() : build();
