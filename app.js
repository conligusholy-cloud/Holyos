// =============================================================================
// HolyOS — Express aplikace (hlavní soubor)
// =============================================================================

// `override: true` zaručuje, že hodnoty z .env přepíší shell-level env variables
// (typicky Win User-level Environment, kde někdy zbývají placeholder hodnoty).
// Na Railway/produkci .env soubor neexistuje, takže dotenv neudělá nic — env z
// platformy zůstane respektované. Viz holyos_env_powershell_shadow memory.
require('dotenv').config({ override: true });

// Global safety net — nechceme, aby osamocený unhandled error (např. síťový
// ECONNRESET z IMAP socketu) zabil celý HolyOS server. Logujeme, ale žijeme dál.
process.on('uncaughtException', (err, origin) => {
  console.error(`[app] uncaughtException (${origin}):`, err.message || err, err.stack);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('[app] unhandledRejection:', reason);
});

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const path = require('path');

const { errorHandler } = require('./middleware/error-handler');
const { prisma } = require('./config/database');

// ─── Import routes ─────────────────────────────────────────────────────────

const authRoutes = require('./routes/auth.routes');
const hrRoutes = require('./routes/hr.routes');
const applicantsRoutes = require('./routes/applicants.routes');
const warehouseRoutes = require('./routes/warehouse.routes');
const purchasePricelistRoutes = require('./routes/purchase-pricelist.routes');
const warehouseV2Routes = require('./routes/warehouse-v2.routes');
const mindmapRoutes = require('./routes/mindmap.routes');
const adminTasksRoutes = require('./routes/admin-tasks.routes');
const auditRoutes = require('./routes/audit.routes');
const aiRoutes = require('./routes/ai.routes');
const storageRoutes = require('./routes/storage.routes');
const voiceRoutes = require('./routes/voice.routes');
const chatRoutes = require('./routes/chat.routes');
const productionRoutes = require('./routes/production.routes');
const planningRoutes = require('./routes/planning.routes');
const slotsRoutes = require('./routes/slots.routes');
const slotSchemesRoutes = require('./routes/slot-schemes.routes');
const devRoutes = require('./routes/dev.routes');
const notificationsRoutes = require('./routes/notifications.routes');
const messagesRoutes = require('./routes/messages.routes');
const fleetRoutes = require('./routes/fleet.routes');
const cadRoutes = require('./routes/cad.routes');
const printRoutes = require('./routes/print.routes');
const accountingRoutes = require('./routes/accounting.routes');
const docTemplatesRoutes = require('./routes/doc-templates.routes');
const bankingRoutes = require('./routes/banking.routes');
const cashRegisterRoutes = require('./routes/cash-register.routes');
const reportsRoutes = require('./routes/reports.routes');
const normovaniRoutes = require('./routes/normovani.routes');
const directivesRoutes = require('./routes/directives.routes');
const agentRoutes = require('./routes/agent.routes');
const businessToolsRoutes = require('./routes/business-tools.routes');
const siteDevelopmentRoutes = require('./routes/site-development.routes');
const salesRoutes = require('./routes/sales.routes');
const serviceRoutes = require('./routes/service.routes');
const hugoRoutes = require('./routes/hugo.routes');
const velinRoutes = require('./routes/velin.routes');
const eshopAdminRoutes = require('./routes/eshop-admin.routes');
const shopRoutes = require('./routes/shop.routes');
const shippingRoutes = require('./routes/shipping.routes');
const compounderRoutes = require('./routes/compounder.routes');

// ─── Inicializace aplikace ────────────────────────────────────────────────

const app = express();
app.set('trust proxy', 1); // Railway proxy → req.ip je skutečná IP klienta (rate limit přihlášení)

// ─── Middleware ─────────────────────────────────────────────────────────────

// Bezpečnost
// CSP je zatím jen v režimu REPORT-ONLY: nic neblokuje, prohlížeč jen hlásí porušení na /api/csp-report (viz log „[csp]").
// Inline skripty zůstávají povolené (stávající frontend je na nich postavený); sleduje se hlavně načítání z cizích domén.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    reportOnly: true,
    directives: {
      'default-src': ["'self'"],
      'script-src': ["'self'", "'unsafe-inline'", 'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net'],
      'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com'],
      'font-src': ["'self'", 'data:', 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com'],
      'img-src': ["'self'", 'data:', 'blob:', 'https:'],
      'media-src': ["'self'", 'data:', 'blob:', 'https:'],
      'connect-src': ["'self'", 'https:', 'wss:'],
      'frame-src': ["'self'", 'https:'],
      'object-src': ["'none'"],
      'base-uri': ["'self'"],
      'form-action': ["'self'", 'https:'],
      'report-uri': ['/api/csp-report'],
    },
  },
}));

// Příjem CSP hlášení (bez přihlášení, jen log; deduplikace a limit, aby hlášení nezahltila log)
const _cspSeen = new Map();
app.post('/api/csp-report', express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '16kb' }), (req, res) => {
  try {
    const raw = req.body || {};
    const r = raw['csp-report'] || (Array.isArray(raw) && raw[0] && raw[0].body) || raw;
    const dir = String(r['effective-directive'] || r['violated-directive'] || r.effectiveDirective || '?').slice(0, 40);
    const blocked = String(r['blocked-uri'] || r.blockedURL || '').replace(/[?#].*$/, '').slice(0, 120);
    const page = String(r['document-uri'] || r.documentURL || '').replace(/[?#].*$/, '').slice(0, 120);
    const key = dir + '|' + blocked + '|' + page;
    if (!_cspSeen.has(key) && _cspSeen.size < 500) { _cspSeen.set(key, 1); console.warn('[csp] ' + dir + ' blocked=' + (blocked || '-') + ' page=' + page); }
  } catch (e) { /* hlášení jsou jen informativní */ }
  res.status(204).end();
});

// Výslovně povol geolokaci/kameru/mikrofon pro stejný origin (servisák bere GPS,
// mobilní formuláře fotí). Bez toho může prohlížeč v některých kontextech (webview,
// PWA) polohu tiše blokovat bez dotazu na povolení.
app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=(self)');
  next();
});

// CORS
// Povolené původy: naše domény (+ subdomény), localhost mimo produkci a volitelně CORS_ORIGIN (čárkou oddělený seznam).
// Požadavky bez hlavičky Origin (stejný origin, mobilní Velín, server-to-server) procházejí. Cizí původ nedostane CORS hlavičky.
const CORS_DOMAINS = ['holyos.cz', 'bestseries.cz', 'bestseries2.cz', 'bestseries.cash', 'bestseries.global', 'pradlomaty.info', 'compounder.world', 'laundromats.eu'];
const CORS_EXTRA = String(process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
function corsOriginAllowed(origin) {
  if (!origin) return true;
  if (CORS_EXTRA.includes(origin)) return true;
  let u; try { u = new URL(origin); } catch (e) { return false; }
  if (process.env.NODE_ENV !== 'production' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
  if (u.protocol !== 'https:') return false;
  return CORS_DOMAINS.some((d) => u.hostname === d || u.hostname.endsWith('.' + d));
}
app.use(cors({
  origin: (origin, cb) => cb(null, corsOriginAllowed(origin)),
  credentials: true,
}));

// Parsování
const _jsonParsers = { big: express.json({ limit: '50mb' }), mid: express.json({ limit: '25mb' }),
  // Hra (Laundromat Tycoon) posílá celý rozehraný stav v jednom těle: každý
  // postavený prádlomat, každý stroj na cestě a všechna prozkoumaná města
  // i s nalezenými místy. U hráče se stovkami prádlomatů to přeroste 2 MB —
  // a pak se mu hra PŘESTANE UKLÁDAT. Není to drobnost: s uložením se ve
  // stejné transakci potvrzují doručenky, takže hráči zamrzne i fronta
  // doručenek a přestanou se mu odečítat peníze (vklad do fondu, akcie),
  // zatímco v žebříčku svítí zisk z posledního povedeného uložení.
  hra: express.json({ limit: '16mb' }),
  small: express.json({ limit: '2mb' }) };
function jsonParserFor(req) {
  const h = req.headers || {};
  const ck = String(h.cookie || '');
  if (h.authorization || h['x-api-key'] || /(?:^|;\s*)(token|hugo_token)=/.test(ck)) return _jsonParsers.big;
  const p = req.path || '';
  if (p.startsWith('/api/public/po/') || p.startsWith('/api/hr/applicants')) return _jsonParsers.mid;
  // Hráč se prokazuje jen cookie lm_game, takže by jinak spadl do veřejných
  // 2 MB. Strop zůstává — jen takový, do kterého se velká síť vejde.
  if (p.startsWith('/api/game/') && /(?:^|;\s*)lm_game=/.test(ck)) return _jsonParsers.hra;
  return _jsonParsers.small;
}
app.use((req, res, next) => {
  // Přeskočit JSON parsing pro /api/ai/transcribe (potřebuje raw multipart body)
  if (req.path === '/api/ai/transcribe') return next();
  // Stripe webhook (/misto) potřebuje raw body kvůli ověření podpisu.
  if (req.path === '/api/compounder/misto/stripe-webhook') return next();
  // Totéž pro webhook herních karet (Laundromat Tycoon).
  if (req.path === '/api/game/stripe/webhook') return next();
  // SNS (Amazon SES události) posílá text/plain – čteme surový stream ve vlastním handleru
  if (req.path === '/webhooks/ses') return next();
  // Limit těla podle důvěryhodnosti: s přihlášením/klíčem až 50 MB (nahrávání souborů), veřejně jen malé (2 MB),
  // výjimka: dodavatelské nabídky s přílohou a webhook uchazečů (CV) 25 MB.
  return jsonParserFor(req)(req, res, next);
});

// ── Amazon SES → SNS → webhook: potvrzení odběru + události (open/click/delivery/bounce/complaint). Veřejné, bez auth. ──
app.post('/webhooks/ses', (req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
  req.on('end', async () => {
    let p; try { p = JSON.parse(body || '{}'); } catch (e) { return res.status(200).end(); }
    if ((p.Type || p.type) === 'SubscriptionConfirmation' && p.SubscribeURL) {
      // potvrzovací URL jen z domény SNS (ochrana proti podvrženému odkazu)
      try { const u = new URL(p.SubscribeURL); if (u.protocol === 'https:' && /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(u.hostname)) require('https').get(p.SubscribeURL, () => {}).on('error', () => {}); else console.warn('[ses] odmítnuta potvrzovací URL mimo SNS:', u.hostname); } catch (e) { /* ignoruj */ }
      console.log('[ses] potvrzuji SNS odběr');
      return res.json({ ok: true });                 // appka sama potvrdí odběr
    }
    if ((p.Type || p.type) === 'Notification') {
      try { await require('./services/ses/email-log').applySesEvent(JSON.parse(p.Message || '{}')); } catch (e) { console.warn('[ses]', e.message); }
      return res.json({ ok: true });
    }
    res.json({ ok: true });
  });
  req.on('error', () => res.status(200).end());
});
// Odhlášení z e-mailů (odkaz v patičce): token = HMAC e-mailu → black list
app.get('/u/:token', async (req, res) => {
  const EL = require('./services/ses/email-log'); const em = EL.parseUnsubscribeToken(req.params.token);
  if (!em) return res.status(400).send('<!doctype html><meta charset="utf-8"><p style="font-family:sans-serif;padding:40px">Neplatný odkaz.</p>');
  await EL.autoUnsubscribe(em, 'odhlášení odkazem');
  res.send('<!doctype html><meta charset="utf-8"><title>Odhlášeno</title><div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:60px auto;padding:28px;border:1px solid #e3e9f5;border-radius:12px;color:#0b1220"><h2 style="margin:0 0 8px">Odhlášeno</h2><p>Adresa <b>' + em.replace(/[<>&]/g, '') + '</b> už od nás nedostane žádné další e-maily.</p><p style="color:#58698a;font-size:13px">Best Series s.r.o.</p></div>');
});
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// ─── Sales gate ────────────────────────────────────────────────────────────
// "Sales-only" uživatel (obchodník/vedoucí bez HolyOS práv) se dostane JEN na svou
// obrazovku + /api/auth a /api/compounder. Admin/super-admin NIKDY dotčen.
// Nouzový vypínač: env SALES_GATE_OFF=1.
const { peekToken, requireAuth, requireAdmin } = require('./middleware/auth');
const { requireModule, auditModuleAccess } = require('./middleware/module-access');
function salesGateAllowed(pathname) {
  if (pathname === '/api/health' || pathname === '/favicon.ico') return true;
  if (pathname.startsWith('/api/auth') || pathname.startsWith('/api/compounder') || pathname.startsWith('/api/sales') || pathname.startsWith('/api/lokality')) return true;
  // Obchodník — nabídky lokalit: jen vlastní (/api/sites/my) a konkrétní lokalita
  // podle id (detail, změna stavu/poznámky, aktivity). NE celý seznam /api/sites.
  if (pathname === '/api/sites/my') return true;
  if (/^\/api\/sites\/\d+(\/communications)?$/.test(pathname)) return true;
  if (pathname.startsWith('/modules/obchodnik') || pathname.startsWith('/modules/vedouci-obchodu') || pathname.startsWith('/modules/podpis-smlouvy')) return true;
  if (pathname === '/login.html' || pathname.startsWith('/login') || pathname === '/security.html') return true;
  if (pathname.startsWith('/css/') || pathname.startsWith('/js/') || pathname.startsWith('/dist/')) return true;
  if (/\.(css|js|mjs|png|jpe?g|gif|svg|ico|webp|webmanifest|woff2?|ttf|map)$/i.test(pathname)) return true;
  return false;
}
app.use((req, res, next) => {
  if (process.env.SALES_GATE_OFF === '1') return next();
  const p = peekToken(req);
  if (!p || !p.sales_only) return next();
  if (salesGateAllowed(req.path)) return next();
  if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Přístup jen pro obchodní obrazovku.' });
  return res.redirect(302, p.sales_home || '/modules/obchodnik/index.html');
});

// Logování requestů (development)
if (process.env.NODE_ENV !== 'production') {
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - start;
      if (req.path.startsWith('/api/')) {
        console.log(`${req.method} ${req.path} → ${res.statusCode} (${duration}ms)`);
      }
    });
    next();
  });
}

// ─── Public Routes (bez autentizace) ───────────────────────────────────────

// Helper — public odkaz je aktivní jen když je objednávka v "new".
// Ve všech ostatních stavech vracíme 410 Gone se srozumitelným textem
// pro konfigurátor (order-view.html zobrazí hezkou chybovou stránku).
function orderLinkLocked(order) {
  // Aktivní odkaz: 'new' (starý konfigurátor) nebo 'awaiting_customer' (čeká na potvrzení).
  return !order || (order.status !== 'new' && order.status !== 'awaiting_customer');
}
// Poznámka pro zákazníka — odstraní interní bloky (konfigurace z průvodce, fakturační
// údaje, IČO, odkaz na Compounder lead). Vrátí jen případnou skutečnou poznámku obchodníka.
function publicSafeNote(note) {
  if (!note) return null;
  let s = String(note);
  const cut = s.search(/—\s*(KONFIGURACE|FAKTURAČNÍ|FAKTURACNI)/i);
  if (cut >= 0) s = s.slice(0, cut);
  s = s.replace(/Z Compounder leadu.*$/gim, '').trim();
  return s || null;
}
function sendOrderLocked(res, order) {
  const statusLabel = {
    new: 'Nový', quoted: 'Poptáno', ordered: 'Objednáno', awaiting_customer: 'Čeká na potvrzení',
    signed: 'Podepsáno — čeká na autorizaci', confirmed: 'Potvrzeno', delivered: 'Doručeno', cancelled: 'Zrušeno',
    expired: 'Vypršelo — sloty uvolněny',
  }[order?.status] || order?.status || 'neznámý';
  return res.status(410).json({
    error: `Tento odkaz už není aktivní. Objednávka je ve stavu "${statusLabel}" — konfiguraci už nelze měnit.`,
    locked: true,
    status: order?.status || null,
  });
}

// Veřejný náhled objednávky pro zákazníka (bez autentizace)
app.get('/api/public/order/:token', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { share_token: req.params.token },
      include: {
        company: true,
        items: {
          include: {
            configs: {
              include: {
                option: {
                  include: { group: true },
                },
              },
            },
          },
        },
      },
    });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    // První zobrazení dokladu zákazníkem (best-effort, jen jednou).
    if (order.status === 'awaiting_customer' || order.status === 'new') {
      require('./services/order-events').logOrderEventOnce(order.id, { type: 'customer_viewed', label: 'Zákazník zobrazil objednávku', actor: 'zákazník' });
    }
    // Náhled dokladu je čitelný v jakémkoli stavu (zákazník i majitel při autorizaci).
    // Zápisové akce (configure/confirm/select-slot) si zamčení hlídají samy přes orderLinkLocked.

    // Dodavatel (naše firma) + obchodník (kdo objednávku vyřizuje) — bezpečná data pro doklad.
    let supplier = null;
    try {
      const oc = await require('./services/settings').getOurCompany();
      if (oc) supplier = {
        name: oc.name, address: oc.address, city: oc.city, zip: oc.zip,
        ico: oc.ico, dic: oc.dic,
      };
    } catch (e) {}
    let owner = null;
    try {
      if (order.created_by) {
        const p = await prisma.person.findUnique({
          where: { id: order.created_by },
          select: { first_name: true, last_name: true, email: true, phone: true },
        });
        if (p) owner = {
          name: [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || null,
          email: p.email || null, phone: p.phone || null,
        };
      }
    } catch (e) {}

    // Pro každou položku s product_id načti konfigurační skupiny a volby
    const itemsWithConfig = await Promise.all(order.items.map(async (it) => {
      let config_groups = [];
      if (it.product_id) {
        try {
          config_groups = await prisma.productConfigGroup.findMany({
            where: { product_id: it.product_id },
            orderBy: { sort_order: 'asc' },
            include: {
              options: {
                orderBy: { sort_order: 'asc' },
                select: {
                  id: true,
                  name: true,
                  code: true,
                  price_modifier: true,
                  is_default: true,
                  sort_order: true,
                },
              },
            },
          });
        } catch (e) {
          console.error('Chyba načítání konfigurace produktu:', e);
        }
      }
      const typeCode = (it.note && (it.note.match(/TYP:([A-Za-z0-9]+)/i) || [])[1]) || null;
      return {
        id: it.id,
        name: it.name,
        product_id: it.product_id,
        quantity: it.quantity,
        unit: it.unit,
        unit_price: it.unit_price,
        total_price: it.total_price,
        expected_delivery: it.expected_delivery,
        type_code: typeCode,
        configs: it.configs.map(c => ({
          group_name: c.option?.group?.name || '',
          option_name: c.option?.name || '',
          option_id: c.option_id,
          custom_value: c.custom_value,
        })),
        config_groups: config_groups.map(g => ({
          id: g.id,
          name: g.name,
          code: g.code,
          type: g.type,
          required: g.required,
          options: g.options.map(o => ({
            id: o.id,
            name: o.name,
            code: o.code,
            price_modifier: o.price_modifier,
            is_default: o.is_default,
          })),
        })),
      };
    }));

    // Termíny z rezervovaných výrobních slotů (1 slot = 1 stroj), seřazené vzestupně.
    let slotDates = [];
    try {
      const asg = await prisma.slotAssignment.findMany({
        where: { order_id: order.id },
        include: { slot: { select: { start_date: true, end_date: true } } },
      });
      slotDates = asg
        .map((a) => a.slot && (a.slot.end_date || a.slot.start_date))
        .filter(Boolean)
        .sort((x, y) => new Date(x) - new Date(y));
    } catch (e) {}

    const c = order.company || {};
    const base = Number(order.total_amount) || 0;
    const vatRate = 21;
    const vatAmount = Math.round(base * vatRate) / 100;
    const grand = Math.round((base + vatAmount) * 100) / 100;
    // Rozpad platby (záloha / doplatek) včetně DPH.
    let deposit = null, rest = null;
    if (order.payment_split) {
      const pct = order.deposit_percent || (order.deposit_amount ? Math.round((Number(order.deposit_amount) / base) * 100) : 75);
      const depBase = order.deposit_amount != null ? Number(order.deposit_amount) : Math.round(base * pct) / 100;
      const depGrand = Math.round(depBase * (1 + vatRate / 100) * 100) / 100;
      const restGrand = Math.round((grand - depGrand) * 100) / 100;
      deposit = { percent: pct, amount_incl_vat: depGrand };
      rest = { percent: 100 - pct, amount_incl_vat: restGrand };
    }

    // Vrať bezpečná data + konfiguraci pro zákaznický konfigurátor
    res.json({
      id: order.id,
      order_number: order.order_number,
      company_name: c.name || '—',
      status: order.status,
      signature_data: order.signature_data || null,
      signature_place: order.signature_place || null,
      signed_at: order.signed_at || null,
      currency: order.currency,
      total_amount: order.total_amount,
      vat_rate: vatRate,
      vat_amount: vatAmount,
      grand_total: grand,
      expected_delivery: order.expected_delivery,
      slot_dates: slotDates,
      note: publicSafeNote(order.note),
      created_at: order.created_at,
      supplier,
      owner,
      customer: {
        name: c.name || '—', address: c.address || null, city: c.city || null,
        zip: c.zip || null, ico: c.ico || null,
        contact_person: c.contact_person || null, email: c.email || null, phone: c.phone || null,
      },
      payment: order.payment_split
        ? { split: true, deposit, rest }
        : { split: false },
      items: itemsWithConfig,
    });
  } catch (err) {
    console.error('Chyba veřejného náhledu:', err);
    res.status(500).json({ error: 'Interní chyba serveru' });
  }
});

// Zákazník potvrdí svoji konfiguraci (veřejné, bez auth)
app.post('/api/public/order/:token/configure', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { share_token: req.params.token },
      include: { items: true },
    });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    if (orderLinkLocked(order)) return sendOrderLocked(res, order);

    // Přijímáme: { items: [ { item_id: 1, selections: [ { group_id: 5, option_id: 12, custom_value: null }, ... ] }, ... ], customer_note: "..." }
    const { items: itemConfigs, customer_note } = req.body;

    if (!itemConfigs || !Array.isArray(itemConfigs)) {
      return res.status(400).json({ error: 'Chybí konfigurace položek' });
    }

    // Validuj, že všechny item_id patří k této objednávce
    const orderItemIds = new Set(order.items.map(i => i.id));
    for (const ic of itemConfigs) {
      if (!orderItemIds.has(ic.item_id)) {
        return res.status(400).json({ error: `Položka ${ic.item_id} nepatří k této objednávce` });
      }
    }

    // Ulož konfigurace v transakci
    await prisma.$transaction(async (tx) => {
      for (const ic of itemConfigs) {
        // Smaž staré konfigurace pro tuto položku
        await tx.orderItemConfig.deleteMany({
          where: { order_item_id: ic.item_id },
        });

        // Vlož nové
        if (ic.selections && ic.selections.length > 0) {
          await tx.orderItemConfig.createMany({
            data: ic.selections.map(s => ({
              order_item_id: ic.item_id,
              option_id: s.option_id || null,
              custom_value: s.custom_value || null,
            })),
          });
        }
      }

      // Aktualizuj poznámku zákazníka a stav na "ordered" (zákazník potvrdil konfiguraci)
      const updateData = {};
      if (customer_note) updateData.note = customer_note;
      if (order.status === 'new' || order.status === 'quoted') updateData.status = 'ordered';

      if (Object.keys(updateData).length > 0) {
        await tx.order.update({
          where: { id: order.id },
          data: updateData,
        });
      }
    });

    res.json({ ok: true, message: 'Konfigurace uložena. Děkujeme!' });
  } catch (err) {
    console.error('Chyba ukládání konfigurace:', err);
    res.status(500).json({ error: 'Interní chyba serveru' });
  }
});

// Veřejné API — volné výrobní sloty pro zákazníka
app.get('/api/public/order/:token/slots', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({ where: { share_token: req.params.token } });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    if (orderLinkLocked(order)) return sendOrderLocked(res, order);

    // Načti všechny existující sloty
    const slots = await prisma.productionSlot.findMany({
      include: { assignments: { select: { id: true, order_item_id: true, order_id: true } } },
      orderBy: { start_date: 'asc' },
    });

    // Vrať DB sloty + info pro matchování s generovanými okny
    res.json({
      config: { startDay: 1, endDay: 5 }, // Po–Pá (globální default)
      db_slots: slots.map(s => ({
        id: s.id,
        start_date: s.start_date,
        end_date: s.end_date,
        status: s.status,
        has_assignments: s.assignments && s.assignments.length > 0,
        is_blocked: s.status === 'blocked',
        my_assignment: s.assignments.find(a => a.order_id === order.id) || null,
      })),
      order_id: order.id,
    });
  } catch (err) {
    console.error('Chyba načítání slotů:', err);
    res.status(500).json({ error: 'Interní chyba serveru' });
  }
});

// Veřejné API — zákazník si vybere slot pro položku
app.post('/api/public/order/:token/select-slot', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { share_token: req.params.token },
      include: { items: true, company: { select: { name: true } } },
    });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    if (orderLinkLocked(order)) return sendOrderLocked(res, order);

    const { item_id, slot_id, start_date, end_date } = req.body;
    if (!item_id) return res.status(400).json({ error: 'Chybí item_id' });

    // Ověř že položka patří k objednávce
    const item = order.items.find(i => i.id === item_id);
    if (!item) return res.status(400).json({ error: 'Položka nepatří k této objednávce' });

    let actualSlotId = slot_id;

    if (slot_id) {
      // Slot existuje v DB — ověř že je volný
      const slot = await prisma.productionSlot.findUnique({
        where: { id: slot_id },
        include: { assignments: true },
      });
      if (!slot || slot.status === 'blocked' || (slot.assignments && slot.assignments.length > 0)) {
        return res.status(400).json({ error: 'Tento termín již není dostupný' });
      }
    } else if (start_date && end_date) {
      // Slot neexistuje v DB — vytvoř ho automaticky (generované okno)
      const sd = new Date(start_date), ed = new Date(end_date);
      const newSlot = await prisma.productionSlot.create({
        data: {
          name: 'Slot ' + sd.getDate() + '.' + (sd.getMonth()+1) + '.–' + ed.getDate() + '.' + (ed.getMonth()+1) + '.',
          start_date: sd,
          end_date: ed,
          capacity_hours: 8,
          status: 'open',
          color: '#3b82f6',
        },
      });
      actualSlotId = newSlot.id;
    } else {
      return res.status(400).json({ error: 'Chybí slot_id nebo start_date/end_date' });
    }

    // Vytvoř přiřazení
    await prisma.slotAssignment.create({
      data: {
        slot_id: actualSlotId,
        order_item_id: item_id,
        order_id: order.id,
        product_name: item.name || 'Položka',
        customer_name: order.company?.name || '',
        quantity: parseFloat(item.quantity) || 1,
        estimated_hours: 0,
        priority: 0,
        status: 'planned',
      },
    });

    // Označ slot jako full
    await prisma.productionSlot.update({ where: { id: actualSlotId }, data: { status: 'full' } });

    // Aktualizuj expected_delivery na objednávce (nejpozdější slot)
    const allAssignments = await prisma.slotAssignment.findMany({
      where: { order_id: order.id },
      include: { slot: { select: { end_date: true } } },
    });
    let latest = null;
    allAssignments.forEach(a => {
      if (a.slot && a.slot.end_date) {
        const d = new Date(a.slot.end_date);
        if (!latest || d > latest) latest = d;
      }
    });
    if (latest) {
      await prisma.order.update({ where: { id: order.id }, data: { expected_delivery: latest } });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('Chyba výběru slotu:', err);
    res.status(500).json({ error: 'Interní chyba serveru' });
  }
});

// Veřejné API — zákazník odstraní slot z položky
app.post('/api/public/order/:token/remove-slot', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { share_token: req.params.token },
      include: { items: true },
    });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    if (orderLinkLocked(order)) return sendOrderLocked(res, order);

    const { item_id } = req.body;
    if (!item_id) return res.status(400).json({ error: 'Chybí item_id' });

    // Najdi přiřazení pro tuto položku
    const assignment = await prisma.slotAssignment.findFirst({
      where: { order_item_id: item_id, order_id: order.id },
    });
    if (!assignment) return res.status(404).json({ error: 'Přiřazení nenalezeno' });

    // Smaž přiřazení a vrať slot na open (pokud nemá další přiřazení)
    const slotId = assignment.slot_id;
    await prisma.slotAssignment.delete({ where: { id: assignment.id } });
    const remaining = await prisma.slotAssignment.count({ where: { slot_id: slotId } });
    if (remaining === 0) {
      await prisma.productionSlot.update({ where: { id: slotId }, data: { status: 'open' } });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('Chyba odstraňování slotu:', err);
    res.status(500).json({ error: 'Interní chyba serveru' });
  }
});

// Zákazník podepíše objednávku (veřejné) → stav 'signed' + uložení podpisu +
// notifikace Tomášovi/Janovi (Velín + e-mail) k autorizaci. Doklady se pošlou
// zákazníkovi až PO autorizaci (viz /api/wh/orders/:id/authorize).
app.post('/api/public/order/:token/confirm', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({ where: { share_token: req.params.token } });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    if (order.status === 'signed' || order.status === 'confirmed') return res.json({ ok: true, already: true });
    if (order.status !== 'awaiting_customer' && order.status !== 'new') return sendOrderLocked(res, order);
    const b = req.body || {};
    const sig = (typeof b.signature === 'string' && b.signature.indexOf('data:image') === 0) ? b.signature.slice(0, 600000) : null;
    const place = b.place ? String(b.place).trim().slice(0, 120) : null;
    await prisma.order.update({ where: { id: order.id }, data: {
      status: 'signed', signed_at: new Date(), customer_confirmed_at: new Date(),
      signature_data: sig, signature_place: place,
    } });
    require('./services/order-events').logOrderEvent(order.id, { type: 'customer_signed', label: 'Zákazník podepsal objednávku', detail: place ? ('místo: ' + place) : null, actor: 'zákazník' });
    notifyOrderSigned(order.id).catch((e) => console.error('[order-signed] notifikace selhala:', e && e.message));
    res.json({ ok: true });
  } catch (err) {
    console.error('Chyba podpisu objednávky:', err);
    res.status(500).json({ error: 'Interní chyba serveru' });
  }
});

// Notifikace Tomášovi/Janovi po podpisu — Velín (push + zvonek) + e-mail s odkazem na autorizaci.
async function notifyOrderSigned(orderId) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { company: true } });
  if (!order) return;
  try {
    const notify = require('./services/compounder/notify');
    await notify.notifyOrderSigned(prisma, { order });
  } catch (e) { console.error('[order-signed] Velín notifikace:', e && e.message); }
  try {
    const { sendMail } = require('./services/email');
    const emails = (process.env.COMPOUNDER_OWNER_EMAILS || 'jan.holy@bestseries.cz,tomas.holy@bestseries.cz').split(',').map((s) => s.trim()).filter(Boolean);
    const base = process.env.HOLYOS_BASE_URL || 'https://app.holyos.cz';
    const link = base + '/modules/prodejni-objednavky/index.html';
    const who = (order.company && order.company.name) || ('objednávka ' + order.order_number);
    const body = 'Zákazník ' + who + ' podepsal objednávku ' + order.order_number
      + ' (' + Number(order.total_amount || 0).toLocaleString('cs-CZ') + ' ' + (order.currency || 'CZK') + ').'
      + (order.signature_place ? (' Podepsáno v ' + order.signature_place + '.') : '')
      + '\n\nObjednávka čeká na Vaši autorizaci v HolyOS → Prodejní objednávky.';
    for (const to of emails) {
      await sendMail({ to, subject: '✍️ K autorizaci: objednávka ' + order.order_number, body, link, linkLabel: 'Otevřít Prodejní objednávky', brand: 'compounder' }).catch(() => {});
    }
  } catch (e) { console.error('[order-signed] e-mail majitelům:', e && e.message); }
}

// Veřejná stránka pro prohlížení objednávky
app.get('/order/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'order-view.html'));
});

// Poptávkový list pro dodavatele (odkaz z e-mailu) + jeho veřejné API — bez přihlášení, jen token
const purchaseInquiriesRoutes = require('./routes/purchase-inquiries.routes');
app.use('/api/public/inquiry', purchaseInquiriesRoutes.publicRouter);
// Poptávky z webu výroby bestseries.cz (formulář → veřejné API) + jejich správa v HolyOS
const bsWebRoutes = require('./routes/bs-web.routes');
app.use('/api/public/bs-web', bsWebRoutes.publicRouter);
app.use('/api/bs-web', bsWebRoutes.adminRouter);
app.use('/api/akciovka', require('./routes/akciovka.routes')); // Akciovka — AI stratég dividendové politiky (Soukromé)
app.use('/api/pravnik', require('./routes/pravnik-ai.routes')); // Právník AI — hlavní právní agent + tým expertů (Soukromé)
// Kde pereme (kdepereme.cz) — obsah veřejného webu pro zákazníky; web si ho bere přes /api/auth/kp
app.use('/api/kdepereme', require('./routes/kdepereme.routes').adminRouter);
// Elvios Corp a.s. (elvios-corp.com) — obsah webu, dokumenty a evidence akcionářů; web si bere data přes /api/auth/elvios
app.use('/api/elvios', require('./routes/elvios.routes').adminRouter);
app.get('/poptavka/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'inquiry.html'));
});
// Zaplacení přijatého dokladu přes QR (odkaz z e-mailu pro Tomáše/Jana) — bez přihlášení, jen podepsaný token
app.use('/api/public/invoice-qr', require('./routes/invoice-qr-public.routes').router);
app.get('/platba-qr/:token', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'invoice-qr.html'));
});
// Potvrzení nákupní objednávky dodavatelem (ceny + termíny) — bez přihlášení, jen token
app.use('/api/public/po', purchaseInquiriesRoutes.poPublicRouter);
// IT požadavky — checklist pro zákazníka (veřejný formulář přes token)
const itRequestsRoutes = require('./routes/it-requests.routes');
app.use('/api/public/it-requests', itRequestsRoutes.publicRouter);
const washComplaintsRoutes = require('./routes/wash-complaints.routes');
app.use('/api/public/wash', washComplaintsRoutes.publicRouter); // Reklamace praní — veřejný formulář pradlomaty.info/podpora
app.get('/it-pozadavky/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'it-pozadavky.html'));
});
app.get('/potvrzeni-objednavky/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'po-confirm.html'));
});

// Veřejná stránka pro sdílené obchodní pomůcky (token-based, bez auth)
app.get('/share/tools/:tool/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'tool-share.html'));
});

// Veřejná stránka pro vyplnění hlavičky smlouvy protistranou (token-based, bez auth)
app.get('/smlouva/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'contract-fill.html'));
});

// Veřejná stránka pro doplnění identifikačních údajů k rezervaci (token-based, bez auth)
app.get('/rezervace-udaje/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'reservation-details.html'));
});

// Veřejná zásady ochrany osobních údajů (vyžaduje Apple App Store / TestFlight review)
app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});

// Hugo — AI servisák pro partnery (mountnuté na bestseries.cash/hugo).
// Stránka má vlastní mobile-first UI, žádný HolyOS sidebar/topbar.
// SPA-like routing: /hugo, /hugo/login, /hugo/chat → vždy index.html, klient pak řeší tab.
// HTML servírujeme s no-cache, ať browser vždy vidí aktuální ?v= cache-bust query
// na script tagy. JS soubory si pak cachovat může — query string je sám invaliduje.
function serveHugoHtml(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'hugo', 'index.html'));
}
app.get('/hugo', serveHugoHtml);
app.get('/hugo/', serveHugoHtml);

// Spare Parts Shop — partner-facing eshop náhradních dílů na bestseries.cash/spare-parts.
// Stejný princip jako Hugo: SPA HTML pro libovolnou cestu pod /spare-parts/*.
function serveSparePartsHtml(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'spare-parts', 'index.html'));
}
app.get('/spare-parts', serveSparePartsHtml);
app.get('/spare-parts/', serveSparePartsHtml);
app.get('/spare-parts/app.js', (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.sendFile(path.join(__dirname, 'public', 'spare-parts', 'app.js'));
});
app.get(/^\/spare-parts\/(?!app\.js).*$/, serveSparePartsHtml);

// Portál externího obchodníka — přihlášení vlastním tokenem (external-reps/login).
function serveObchodnikExt(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'obchodnik-ext', 'index.html'));
}
app.get('/obchodnik-ext', serveObchodnikExt);
app.get('/obchodnik-ext/', serveObchodnikExt);

// Výběry — veřejná stránka zákazníka (bestseries.cash/vybery) + admin správa.
// Výběry jsou VYPNUTÉ (rušená agenda). Znovu zapnout lze proměnnou VYBERY_ENABLED=1 (kód, stránky i data zůstávají beze změny).
const VYBERY_ENABLED = process.env.VYBERY_ENABLED === '1';
function serveVybery(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'vybery', 'index.html'));
}
function serveVyberyAdmin(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'vybery-admin', 'index.html'));
}
if (VYBERY_ENABLED) {
  app.get('/vybery', serveVybery);
  app.get('/vybery/', serveVybery);
  app.get('/vybery-admin', serveVyberyAdmin);
  app.get('/vybery-admin/', serveVyberyAdmin);
} else {
  // 410 Gone pro stránky i API (včetně statických souborů z public/, které by jinak zůstaly dostupné)
  app.use(['/vybery', '/vybery-admin'], (req, res) => {
    res.status(410).set('Cache-Control', 'no-store').type('html').send('<!DOCTYPE html><html lang="cs"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Služba ukončena</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;color:#222"><h1>Služba byla ukončena</h1><p>Tato stránka už není dostupná.</p></body></html>');
  });
  app.use('/api/vybery', (req, res) => res.status(410).json({ ok: false, error: 'Služba byla ukončena.' }));
}

// ─── API Routes ────────────────────────────────────────────────────────────

app.use('/api/auth', authRoutes);
// Audit přístupu (NEBLOKUJE): zaloguje „[access-audit] DENY …", koho by serverová kontrola modulu odmítla.
// Po týdnu provozu se podle logu seznamy vyladí a přepnou na vynucování (requireModule).
app.use('/api/wh', auditModuleAccess('wh', ['nakup-sklad', 'sklady', 'doklady', 'davky', 'tiskarny', 'prodejni-objednavky', 'obchod', 'programovani-vyroby', 'pracovni-postup', 'nastaveni-vyroby', 'pracoviste', 'vyrobni-sloty', 'normovani-fy', 'normovani-prehled', 'servis', 'spare-parts', 'doprava', 'ucetni-doklady', 'kiosky', 'simulace-vyroby', 'velin']));
app.use('/api/production', auditModuleAccess('production', ['programovani-vyroby', 'pracovni-postup', 'nastaveni-vyroby', 'pracoviste', 'planovani-vyroby', 'simulace-vyroby', 'vytvoreni-arealu', 'kiosky', 'davky', 'normovani-fy', 'normovani-prehled', 'vyrobni-sloty', 'nakup-sklad', 'sklady', 'velin', 'prodejni-objednavky']));
app.use('/api/slots', auditModuleAccess('slots', ['vyrobni-sloty', 'prodejni-objednavky', 'obchod', 'programovani-vyroby', 'planovani-vyroby', 'simulace-vyroby']));
app.use('/api/cad', auditModuleAccess('cad', ['cad-vykresy', 'nakup-sklad', 'sklady', 'davky', 'pracovni-postup', 'nastaveni-vyroby', 'programovani-vyroby']));
app.use('/api/sales', auditModuleAccess('sales', ['obchod', 'prodejni-objednavky'], { roles: ['Obchodník', 'Vedoucí obchodu'] }));
app.use('/api/hr', auditModuleAccess('hr', ['lide-hr', 'kiosky', 'velin', 'chat', 'obchod']));
app.use('/api/hr/applicants', applicantsRoutes); // musí být PŘED /api/hr (pevný podcesta)
app.use('/api/hr', hrRoutes);
app.use('/api/wh/purchase-pricelist', purchasePricelistRoutes); // Nákupní ceník — vlastní cesta (/api/wh/pricelist = prodejní ceník strojů ve warehouse.routes)
app.use('/api/it-requests', itRequestsRoutes);
app.use('/api/wash-complaints', washComplaintsRoutes); // Reklamace praní (Servis) — interní // IT požadavky (interní: šablona, odeslání, stav)
app.use('/api/wh/inquiries', purchaseInquiriesRoutes); // Poptávky u dodavatelů (před /api/wh, ať je nepohltí :id routy)
app.use('/api/wh', warehouseRoutes);
app.use('/api/wh', warehouseV2Routes); // Sklad 2.0 — moves, lookup, sync (mountnuté za legacy)
app.use('/api/mindmap', mindmapRoutes);
app.use('/api/admin-tasks', adminTasksRoutes);
// Kontrola platnosti klíčů externích služeb (po rotaci secretů) — jen super admin, jen čtecí volání
// Zálohy databáze (jen super admin): stav a ruční spuštění
app.get('/api/admin/backup/status', require('./middleware/auth').requireAuth, require('./middleware/auth').requireSuperAdmin, async (req, res, next) => {
  try { res.json(await require('./services/backup/db-backup').status()); } catch (e) { next(e); }
});
app.post('/api/admin/backup/run', require('./middleware/auth').requireAuth, require('./middleware/auth').requireSuperAdmin, (req, res) => {
  const B = require('./services/backup/db-backup');
  if (!B.configured()) return res.status(503).json({ error: 'Zálohy nejsou nakonfigurované (BACKUP_ENC_KEY, R2_BACKUP_BUCKET, R2_*).' });
  B.runBackup('manual').catch(() => {}); // běží na pozadí, výsledek je ve /status
  res.status(202).json({ ok: true, message: 'Záloha spuštěna na pozadí. Výsledek zjistíš na /api/admin/backup/status.' });
});
// Stažení zašifrované zálohy (jen super admin) — /api/admin/backup/download[?key=db-backups/...]; bez ?key nejnovější
app.get('/api/admin/backup/download', require('./middleware/auth').requireAuth, require('./middleware/auth').requireSuperAdmin, async (req, res, next) => {
  try {
    const d = await require('./services/backup/db-backup').openDownload(req.query.key ? String(req.query.key) : null);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', d.size);
    res.setHeader('Content-Disposition', 'attachment; filename="' + d.name.replace(/[^\w.\-]/g, '_') + '"');
    d.stream.on('error', next);
    d.stream.pipe(res);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    next(e);
  }
});
app.get('/api/admin/secrets-health', require('./middleware/auth').requireAuth, require('./middleware/auth').requireSuperAdmin, async (req, res, next) => {
  try { res.json(await require('./services/secrets-health').runAll()); } catch (err) { next(err); }
});
app.use('/api/audit', requireAuth, requireAdmin, auditRoutes); // audit log obsahuje snapshoty citlivých dat → jen admin
app.use('/api/ai', voiceRoutes);  // stt-check, transcribe, voice (bez auth)
app.use('/api/ai', chatRoutes);   // chat endpoint (bez auth — pro panel)
app.use('/api/ai', aiRoutes);     // asistenti, konverzace (s auth)
app.use('/api/storage', storageRoutes);
// API výroby: jen přihlášení. Kiosk pracoviště na hale (kiosky/pracoviště, bez přihlášení
// uživatele) smí s klíčem zařízení jen: seznam pracovišť, zásobník a práci pracoviště, start/hotovo operace.
const PROD_KIOSK_PATH = (req) => (req.method === 'GET' && /^\/workstations(\/\d+\/(buffer|available-work))?\/?$/.test(req.path))
  || (req.method === 'POST' && /^\/batch-operations\/\d+\/(start|done)\/?$/.test(req.path));
app.use('/api/production', require('./middleware/auth').requireAuthOrKiosk(PROD_KIOSK_PATH), productionRoutes);
app.use('/api/planning', planningRoutes);
app.use('/api/slots', slotsRoutes);
app.use('/api/slot-schemes', slotSchemesRoutes);
app.use('/api/dev', devRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/messages', messagesRoutes);
app.use('/api/fleet', requireAuth, requireModule(['vozovy-park']), fleetRoutes);
app.use('/api/cad', cadRoutes);
app.use('/api/print', requireAuth, requireModule(['tiskarny', 'nakup-sklad']), printRoutes);
app.use('/api/accounting', requireAuth, requireModule(['ucetni-doklady', 'naklady', 'pokladna', 'prodejni-objednavky', 'obchod', 'banky']), accountingRoutes);
app.use('/api/doc-templates', requireAuth, requireModule(['sablony-dokumentu', 'ucetni-doklady']), docTemplatesRoutes); // Šablony dokumentů — náhledy
app.use('/api/banking', requireAuth, requireModule(['banky', 'banka-pravidla', 'ucetni-doklady']), bankingRoutes);
app.use('/api/cash', requireAuth, requireModule(['pokladna']), cashRegisterRoutes);
app.use('/api/reports', requireAuth, requireModule(['naklady', 'reporty']), reportsRoutes);
app.use('/api/normovani', requireAuth, requireModule(['normovani-fy', 'normovani-prehled']), normovaniRoutes);
app.use('/api/directives', requireAuth, requireModule(['metodicke-pokyny']), directivesRoutes);
app.use('/api/agent', agentRoutes); // AI Vývojář (modul #13) — super-admin only
app.use('/api/tools', businessToolsRoutes); // Obchodní pomůcky (sales-aid)
app.use('/api/sales', salesRoutes); // Obchod — CRM (SalesContact, pipeline, kalendář, webhooky FB/IG/LinkedIn)
app.use('/api/sites', siteDevelopmentRoutes); // Site Development — řízení expanze (vyhledávání lokalit, pozemků, smluv)
app.use('/api/service', requireAuth, requireModule(['servis']), serviceRoutes); // Servis — interní admin (znalostní báze pro servisáky)
app.use('/api/hugo', hugoRoutes);        // Hugo AI servisák — partner login + chat (bestseries.cash)
app.use('/api/velin', velinRoutes); // Velín — mobilní aplikace pro řízení dne kolegů
app.use('/api/eshop-admin', requireAuth, requireModule(['spare-parts', 'doprava']), eshopAdminRoutes); // Spare Parts Shop — admin CRUD (interní login)
app.use('/api/shop', shopRoutes); // Spare Parts Shop — partner-facing API (bestseries.cash)
app.use('/api/shipping', requireAuth, requireModule(['doprava']), shippingRoutes); // Doprava — agenda požadavků na dopravu (interní login)
app.use('/api/compounder', compounderRoutes); // Compounder — veřejný web compounder.world (registrace leadů, analytika, push)
app.use('/api/lokality', require('./routes/lokality-public.routes')); // Lokality — veřejný web bestseries.global (nabídka místa pro prádlomat)
app.use('/api/pradlomat-spots', require('./routes/pradlomat-spots.routes'));
// Statistiky e-mailové brány SES (dle zadání: /api/stats?range=today|7d|30d|90d) – vyžaduje přihlášení
app.get('/api/stats', require('./middleware/auth').requireAuth, async (req, res, next) => { try { res.json(await require('./services/ses/email-log').stats(String(req.query.range || '30d'))); } catch (err) { next(err); } });
app.use('/api/ads-center', require('./routes/ads-center.routes')); // Centrum reklamy (Soukromé) — přehled záchytných stránek a jejich výsledků // Předjednaná místa — veřejný přehled pradlomaty.info/location + interní správa
app.use('/api/game', require('./routes/game.routes')); // Laundromat Tycoon — veřejná hra na pradlomaty.info/game (bez auth, viz hlavička routeru)
// Webhook musí být dřív než router, aby dostal raw body (viz výjimka v parsování výš).
app.post('/api/game/stripe/webhook', require('./routes/game-stripe.routes')._webhook);
app.use('/api/game', require('./routes/game-account.routes')); // účty hráčů, uložený stav a karty
app.use('/api/game', require('./routes/game-stripe.routes'));  // nákup karet přes Stripe
app.use('/api/game', require('./routes/game-trade.routes'));   // burza — obchody mezi hráči
app.use('/api/game', require('./routes/game-zlocin.routes'));  // noviny o zločinu, hlasování poroty, odvolání
app.use('/api/game', require('./routes/game-unie.routes'));    // Unie prádlomatů — území, licence, servisní tok
app.use('/api/game-admin/mailing', require('./routes/game-mailing.routes')); // e-mailing hry (kontakty + kampaně) — musí být před game-admin
app.use('/api/game-admin', require('./routes/game-admin.routes')); // administrace hry (sekce Soukromé)
app.use('/api/leasing', require('./routes/leasing.routes')); // Leasing/financující společnosti (financování prádlomatu)
if (VYBERY_ENABLED) app.use('/api/vybery', require('./routes/vybery.routes')); // Výběry (vypnuto, zapíná VYBERY_ENABLED=1) — veřejná stránka bestseries.cash/vybery (ověření black list + magic link + admin)
app.use('/api/bank-plan', require('./routes/bank-plan.routes')); // Bankovní Business Plan — track record, unit economics, DSCR, crossover (data ze SIS snapshotu)
app.use('/api/voice', require('./routes/voice-agent.routes')); // Hlasový AI agent — Twilio ConversationRelay webhooky (příchozí hovory)
app.use('/api/translator', require('./routes/translator.routes')); // Překladač — živý chatovací překladač na mobilu (Web Speech + AI překlad)
app.use('/api/search', require('./routes/search.routes')); // Globální vyhledávání — okno CTRL+PAUSE nad zbožím, výrobky a činnostmi

// ─── Legacy storage proxy (kompatibilita s persistent-storage.js) ──────────

const fs = require('fs');
const LEGACY_STORAGE_DIR = path.join(__dirname, 'data', 'storage');
if (!fs.existsSync(LEGACY_STORAGE_DIR)) {
  fs.mkdirSync(LEGACY_STORAGE_DIR, { recursive: true });
}

app.get('/storage/:key', (req, res) => {
  const key = req.params.key.replace(/[^a-zA-Z0-9_-]/g, '');
  const filePath = path.join(LEGACY_STORAGE_DIR, key + '.json');
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf-8');
      res.type('json').send(data);
    } else {
      res.type('json').send('[]');
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/storage/:key', (req, res) => {
  const key = req.params.key.replace(/[^a-zA-Z0-9_-]/g, '');
  const filePath = path.join(LEGACY_STORAGE_DIR, key + '.json');
  try {
    const body = JSON.stringify(req.body);
    fs.writeFileSync(filePath, body, 'utf-8');
    res.json({ ok: true, key, size: body.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Health check ──────────────────────────────────────────────────────────

// Identifikátor nasazené verze — mění se každým deployem (Railway commit SHA),
// stabilní napříč replikami téhož deploye. Fallback = čas startu procesu.
// Frontend (js/sidebar.js) ho pravidelně kontroluje a při změně nabídne obnovení.
const BUILD_ID = String(
  process.env.RAILWAY_GIT_COMMIT_SHA
  || process.env.RAILWAY_DEPLOYMENT_ID
  || process.env.npm_package_version
  || Date.now()
);

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: process.env.npm_package_version || '0.3.0',
    build: BUILD_ID,
    timestamp: new Date().toISOString(),
  });
});

// ─── Statické soubory (stávající frontend) ─────────────────────────────────

// Blokuj citlivé soubory
app.use((req, res, next) => {
  const blocked = ['.env', 'users.json', 'hr.json', 'audit-log.json'];
  if (blocked.some(f => req.path.includes(f))) {
    return res.status(403).json({ error: 'Přístup odepřen' });
  }
  next();
});

// Servíruj frontend — v development režimu bez cache pro snadnější vývoj
const isDev = process.env.NODE_ENV !== 'production';
function staticNoCacheAssets(res, filePath) {
  // HTML/JS/CSS/manifest: no-cache = prohlížeč musí revalidovat (304 když se nic nezměnilo,
  // jinak čerstvá verze). Zabraňuje tomu, aby po deployi zůstala hodinu stará (rozbitá) verze.
  if (/\.(html?|js|css|webmanifest)$/i.test(filePath)) {
    res.setHeader('Cache-Control', 'no-cache');
  }
}
const staticOpts = isDev
  ? { maxAge: 0, etag: false, lastModified: false }
  : { maxAge: '1h', etag: true, lastModified: true, setHeaders: staticNoCacheAssets };

// Compounder — brandový PWA web (public/compounder). Web používá relativní cesty,
// takže funguje dvěma způsoby:
//   (1) na vlastní doméně compounder.world — servírováno z ROOTu domény (host routing),
//   (2) na app.holyos.cz/compounder/ — servírováno z podcesty.
// sw.js a manifest jdou s no-cache, ať se nainstalovaná PWA aktualizuje.
const COMPOUNDER_DIR = path.join(__dirname, 'public', 'compounder');
const COMPOUNDER_HOSTS = (process.env.COMPOUNDER_HOSTS || 'compounder.world,www.compounder.world,pradlomaty.info,www.pradlomaty.info')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
function reqHostname(req) {
  // za Railway proxy je původní doména v X-Forwarded-Host
  const h = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return h.split(':')[0].toLowerCase();
}
const compounderStatic = express.static(COMPOUNDER_DIR, {
  ...staticOpts,
  index: false, // index.html servírujeme ručně (no-cache), ne přes directory index
  setHeaders: staticNoCacheAssets,
});
function serveCompounderHtml(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(COMPOUNDER_DIR, 'index.html'));
}
function serveCompounderPortal(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(COMPOUNDER_DIR, 'portal', 'index.html'));
}
function serveCompounderHome(req, res) {
  // Veřejná teaser stránka s odpočtem do startu (10. 10. 2026).
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(COMPOUNDER_DIR, 'home.html'));
}
// Prádlomat — modrá „cesta k rozhodnutí" (kvalifikační časová osa, přijde z SMS).
const PRADLOMATY_HOSTS = new Set(['pradlomaty.info', 'www.pradlomaty.info']);
function serveCompounderPradlomaty(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(COMPOUNDER_DIR, 'pradlomaty-home.html'));
}
function serveAiSpecialist(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(COMPOUNDER_DIR, 'ai', 'index.html'));
}
// Prádlomat — stránka s klíčovými informacemi (+ rezervace schůzky), z /home.
function serveCompounderInfo(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(COMPOUNDER_DIR, 'info.html'));
}
// Prádlomat — dvě cesty pořízení (z /info): vlastní kapitál / financování.
function serveCompounderPage(file) {
  return (req, res) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(COMPOUNDER_DIR, file));
  };
}
// Laundromat Tycoon — hra se mění často a WebView ve Velínu si soubory drží
// v mezipaměti. Do adresy skriptu a stylu proto vkládáme verzi podle času jejich
// poslední změny: po každém nasazení je adresa jiná a nikdo nekouká na starou hru.
function serveGamePage(req, res) {
  const dir = path.join(COMPOUNDER_DIR, 'game');
  let v = '1';
  try {
    const js = fs.statSync(path.join(dir, 'game.js')).mtimeMs;
    const css = fs.statSync(path.join(dir, 'game.css')).mtimeMs;
    // Do verze patří i katalog textů — jinak telefon vezme nový game.js se starým
    // katalogem z mezipaměti a místo textů ukáže klíče (fond.nabidnout_podil…).
    let tx = 0; try { tx = fs.statSync(path.join(__dirname, 'services', 'game', 'texty', 'cs.json')).mtimeMs; } catch (e) { /* nevadí */ }
    v = String(Math.round(Math.max(js, css, tx)));
  } catch (e) { /* když se čas nepovede zjistit, stránku pošleme beze změny */ }
  fs.readFile(path.join(dir, 'index.html'), 'utf8', async (err, html) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    if (err) return res.sendFile(path.join(dir, 'index.html'));
    // Náhled sdíleného odkazu (Facebook, WhatsApp…): personalizovaná pozvánka od hráče z ?ref=
    let og = '';
    // Jazyk z odkazu: pozvánku čte ten, komu se poslala. Když ho posílající
    // vybral, musí být v téhle řeči náhled, obrázek i hra, která se otevře.
    try { og = await require('./services/game/pozvanka').metaZnacky(req.query.ref, 'https://' + reqHostname(req), req.query.j); } catch (e) { og = ''; }
    let out = html.replace('/game/game.css', '/game/game.css?v=' + v).replace('/game/game.js', '/game/game.js?v=' + v)
      .replace('/game/texty.js"', '/game/texty.js?v=' + v + '"').replace('/game/texty-cs.js"', '/game/texty-cs.js?v=' + v + '"');
    // Katalog se tahá zvlášť a o adrese stránky nic neví. Jazyk z odkazu mu
    // proto podstrčíme do jeho vlastní adresy — jinak by pozvaný dostal
    // anglickou pozvánku a českou hru.
    const T0 = require('./services/game/texty');
    const jOdkaz = T0.JAZYKY.indexOf(String(req.query.j || '')) >= 0 ? String(req.query.j) : null;
    if (jOdkaz) {
      out = out.replace('/game/texty-hrac.js', '/game/texty-hrac.js?j=' + encodeURIComponent(jOdkaz));
    }
    if (og) out = out.replace(/<meta property="og:title"[^>]*>\s*/, '').replace('</head>', og + '\n</head>');
    res.type('html').send(out);
  });
}
// Obrázek pozvánky 1200×630 pro náhled odkazu (/game/pozvanka.png?ref=…)
async function serveGameInvite(req, res) {
  try {
    const png = await require('./services/game/pozvanka').obrazek(req.query.ref, req.query.j);
    res.set('Cache-Control', 'public, max-age=21600').type('png').send(png);
  } catch (e) {
    console.warn('[game] pozvánka:', e.message);
    res.redirect(302, '/game/flex.webp');
  }
}
const serveVlastniKapital = serveCompounderPage('vlastni-kapital.html');
const serveFinancovani = serveCompounderPage('financovani.html');
const serveSchuzka = serveCompounderPage('schuzka.html');
// První prádlomat: prověř místo — prodejní stránka produktu (pradlomaty.info/misto).
const serveMisto = serveCompounderPage('misto.html');
// Předjednaná místa — veřejný přehled (pradlomaty.info/location).
function serveLocationOverview(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(COMPOUNDER_DIR, 'location.html'));
}

// (1) Vlastní doména compounder.world → web na rootu domény (+ /portal gated stránka).
app.use((req, res, next) => {
  if (!COMPOUNDER_HOSTS.includes(reqHostname(req))) return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/storage/')) return next();
  // Sdílené appové assety + share stránka nástrojů (Compounder Portal odkazuje na
  // /share/tools/...) musí projít na reálné routy, ne do compounder catch-all.
  if (req.path.startsWith('/share/') || req.path.startsWith('/modules/') ||
      req.path.startsWith('/css/') || req.path.startsWith('/js/') ||
      req.path.startsWith('/dist/')) return next();
  if (req.path === '/cesta' || req.path === '/cesta/') return serveCompounderPradlomaty(req, res);
  if (req.path === '/home' || req.path === '/home/') {
    // Na doménách prádlomatů je /home modrá „cesta k rozhodnutí"; jinde teaser Compounderu.
    if (PRADLOMATY_HOSTS.has(reqHostname(req))) return serveCompounderPradlomaty(req, res);
    return serveCompounderHome(req, res);
  }
  if (req.path === '/info' || req.path === '/info/') return serveCompounderInfo(req, res);
  if (req.path === '/vlastni-kapital' || req.path === '/vlastni-kapital/') return serveVlastniKapital(req, res);
  if (req.path === '/financovani' || req.path === '/financovani/') return serveFinancovani(req, res);
  if (req.path === '/schuzka' || req.path === '/schuzka/') return serveSchuzka(req, res);
  if (req.path === '/portal' || req.path === '/portal/') return serveCompounderPortal(req, res);
  if (req.path === '/location' || req.path === '/location/') return serveLocationOverview(req, res);
  if (req.path === '/misto' || req.path === '/misto/') return serveMisto(req, res);
  // Reklamace praní — žádost o vrácení platby / o doklad (jen domény prádlomatů)
  if ((req.path === '/podpora' || req.path === '/podpora/') && PRADLOMATY_HOSTS.has(reqHostname(req))) { res.set('Cache-Control', 'no-cache, no-store, must-revalidate'); return res.sendFile(path.join(COMPOUNDER_DIR, 'podpora.html')); }
  // Veřejné obrázky hry smí ukázat i cizí web (pozvánka do hry na laundromats.eu
  // a dalších stránkách). Helmet jinak posílá Cross-Origin-Resource-Policy:
  // same-origin, se kterou prohlížeč obrázek stáhne, ale v <img> ho nevykreslí —
  // a na cizí stránce zůstane prázdné místo s popiskem. Týká se jen obrázků hry;
  // jsou veřejné a nejde k nim žádná cookie, takže se tím nic neodkrývá.
  if (/^\/game\/[^/]+\.(png|jpe?g|webp|svg|gif|ico)$/i.test(req.path)) {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  }
  // Laundromat Tycoon — hra o budování sítě prádlomatů (zatím jen na doménách prádlomatů).
  if (req.path === '/game' || req.path === '/game/') return serveGamePage(req, res);
  // Jádro překladů si hra tahá ze stejného souboru, jaký používá server —
  // dvě kopie by se do měsíce rozešly a hráč by viděl jinou větu, než jaká
  // mu přijde ze serveru.
  // Český katalog jde do stránky jako obyčejný skript, ne přes fetch.
  // Důvod je zásadní: ve sloučených šablonách je i HTML včetně id prvků,
  // takže kdyby katalog nebyl po ruce hned, nevykreslil by se jen text —
  // zmizela by celá stavba okna a hra by si sáhla na neexistující prvek.
  // Takhle je čeština ve hře vždycky a angličtina ji jen přebije.
  if (req.path === '/game/texty-cs.js') {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=120');
    const T = require('./services/game/texty');
    return res.send('window.__TEXTY_CS = ' + JSON.stringify(T.katalogPro('cs')) + ';');
  }
  // Katalog hráčova jazyka jde do stránky taky, a to je to podstatné:
  // v game.js jsou datové tabulky, které se počítají při načtení — jména
  // volajících, názvy zemí, měsíce, otázky pohovoru. Kdyby angličtina
  // dorazila až po drátě, tyhle tabulky by zůstaly navždycky české.
  // Proto je jazyk ve stránce dřív než hra a přepnutí jazyka stránku
  // načte znovu.
  if (req.path === '/game/texty-hrac.js') {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    // Podle hráče, takže se to nesmí ukládat do sdílené mezipaměti.
    res.set('Cache-Control', 'private, no-store');
    const T = require('./services/game/texty');
    const ucty = require('./routes/game-account.routes');
    const posli = (jazyk) => {
      // Seznam řečí jde do stránky s katalogem: přepínač v hráčově panelu se
      // z něj poskládá sám, takže přibytí další řeči neznamená sáhnout do hry.
      // A s ním i značka měny, kterou ten jazyk platí. Dřív si ji klient bral
      // z překladu, což znamenalo, že o měně rozhodoval překladatel: Němec
      // i Španěl měli v katalogu „Kč", Angličan „CZK", a všichni tři přitom
      // platí v eurech. Je to jen na okamžik, než doběhne ceník, ale lhát
      // nemá ani ten okamžik.
      const MENY = require('./services/game/meny-jadro');
      const mena = MENY.MENY[MENY.menaZMapy(jazyk, null)] || MENY.MENY.czk;
      const telo = jazyk === 'cs'
        ? { jazyk: jazyk, jazyky: T.jazykyHotove(), mena_znak: mena.znak, mena_des: mena.des, mena_pred: mena.pred }
        : { jazyk: jazyk, jazyky: T.jazykyHotove(), mena_znak: mena.znak, mena_des: mena.des,
            mena_pred: mena.pred, texty: T.katalogPro(jazyk) };
      res.send('window.__TEXTY_HRAC = ' + JSON.stringify(telo) + ';');
    };
    let pid = null;
    try { pid = ucty._pidZCookie(req); } catch (e) { /* bez cookie */ }
    // Nepřihlášený návštěvník: rozhoduje jazyk z pozvánky. Bez něj čeština —
    // ta tu byla vždycky a nikoho nepřekvapí.
    if (!pid) {
      const zOdkazu = T.JAZYKY.indexOf(String(req.query.j || '')) >= 0 ? String(req.query.j) : 'cs';
      return posli(zOdkazu);
    }
    return prisma.gamePlayer.findUnique({ where: { id: pid } })
      .then((p) => posli(T.jazykHrace(p)))
      .catch(() => posli('cs'));
  }
  if (req.path === '/game/texty.js') {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    return res.sendFile(path.join(__dirname, 'services', 'game', 'texty', 'jadro.js'));
  }
  if (req.path === '/game/pozvanka.png') return serveGameInvite(req, res);
  if (req.path === '/ai' || req.path === '/ai/') return serveAiSpecialist(req, res);
  // Zkrácený odkaz na AI specialistu: /s/<kód> → 302 na /ai?t=<token>.
  if (req.path.startsWith('/s/')) {
    const url = compounderRoutes.shortCodeToAiUrl(decodeURIComponent(req.path.slice(3)), req.query && req.query.c);
    if (url) return res.redirect(302, url);
    return res.status(404).send('Odkaz je neplatný nebo expirovaný.');
  }
  // Sledovaný odkaz na záchytnou stránku z funelu: /r/<kód>/<varianta> → zaloguje otevření leadem a přesměruje.
  if (req.path.startsWith('/r/')) {
    const parts = req.path.slice(3).split('/'); const code = decodeURIComponent(parts[0] || ''), variant = parts[1] || 'specialist';
    return compounderRoutes.trackedLandingRedirect(code, variant, req.query && req.query.c, req).then((url) => { if (url) return res.redirect(302, url); return res.status(404).send('Odkaz je neplatný nebo expirovaný.'); }).catch(() => res.status(404).send('Odkaz je neplatný.'));
  }
  // Zkrácený odkaz na „cestu k rozhodnutí" (rezervace termínu): /c/<kód> → /home?t=<token>.
  if (req.path.startsWith('/c/')) {
    const url = compounderRoutes.shortCodeToCestaUrl(decodeURIComponent(req.path.slice(3)), req.query && req.query.c);
    if (url) return res.redirect(302, url);
    return res.status(404).send('Odkaz je neplatný nebo expirovaný.');
  }
  compounderStatic(req, res, () => serveCompounderHtml(req, res));
});

// Zkrácený odkaz i na app.holyos.cz (fallback, kdyby ho někdo otevřel tam).
app.get('/s/:code', (req, res) => {
  const url = compounderRoutes.shortCodeToAiUrl(String(req.params.code || ''), req.query && req.query.c);
  if (url) return res.redirect(302, url);
  return res.status(404).send('Odkaz je neplatný nebo expirovaný.');
});
app.get('/r/:code/:variant?', (req, res) => {
  compounderRoutes.trackedLandingRedirect(String(req.params.code || ''), req.params.variant || 'specialist', req.query && req.query.c, req).then((url) => { if (url) return res.redirect(302, url); return res.status(404).send('Odkaz je neplatný nebo expirovaný.'); }).catch(() => res.status(404).send('Odkaz je neplatný.'));
});
app.get('/c/:code', (req, res) => {
  const url = compounderRoutes.shortCodeToCestaUrl(String(req.params.code || ''), req.query && req.query.c);
  if (url) return res.redirect(302, url);
  return res.status(404).send('Odkaz je neplatný nebo expirovaný.');
});

// (2) app.holyos.cz/compounder/ → tentýž web na podcestě (trailing slash kvůli relativním cestám).
// Pozn: Express má strict routing vypnuté, takže '/compounder' matchuje i '/compounder/'.
// Redirect proto pustíme jen když lomítko opravdu chybí, jinak by vznikla smyčka.
app.get('/compounder', (req, res, next) => {
  if (req.path === '/compounder') return res.redirect(301, '/compounder/');
  next();
});
app.get('/compounder/', serveCompounderHtml);
app.get('/compounder/home', serveCompounderHome);
app.get('/compounder/home/', serveCompounderHome);
app.get('/compounder/cesta', serveCompounderPradlomaty);
app.get('/compounder/cesta/', serveCompounderPradlomaty);
app.get('/compounder/portal', serveCompounderPortal);
app.get('/compounder/portal/', serveCompounderPortal);
app.get('/compounder/ai', serveAiSpecialist);
app.get('/compounder/ai/', serveAiSpecialist);
app.get('/compounder/info', serveCompounderInfo);
app.get('/compounder/info/', serveCompounderInfo);
app.get(['/compounder/vlastni-kapital', '/compounder/vlastni-kapital/'], serveVlastniKapital);
app.get(['/compounder/financovani', '/compounder/financovani/'], serveFinancovani);
app.get(['/compounder/schuzka', '/compounder/schuzka/'], serveSchuzka);
app.get('/compounder/location', serveLocationOverview);
app.get('/compounder/location/', serveLocationOverview);
app.use('/compounder', compounderStatic);

// ─── Lokality — veřejný web bestseries.global (nabídka místa pro prádlomat) ──
// Stejný princip jako Compounder: web v public/lokality používá relativní cesty,
//   (1) na vlastní doméně bestseries.global — servírováno z ROOTu domény,
//   (2) na app.holyos.cz/lokality/ — tentýž web na podcestě.
const LOKALITY_DIR = path.join(__dirname, 'public', 'lokality');
const LOKALITY_HOSTS = (process.env.LOKALITY_HOSTS || 'bestseries.global,www.bestseries.global')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const lokalityStatic = express.static(LOKALITY_DIR, {
  ...staticOpts,
  index: false,
  setHeaders: staticNoCacheAssets,
});
function serveLokalityHtml(req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(LOKALITY_DIR, 'index.html'));
}

// (1) Vlastní doména bestseries.global → web na rootu domény.
app.use((req, res, next) => {
  if (!LOKALITY_HOSTS.includes(reqHostname(req))) return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/storage/')) return next();
  if (req.path.startsWith('/share/') || req.path.startsWith('/modules/') ||
      req.path.startsWith('/css/') || req.path.startsWith('/js/') ||
      req.path.startsWith('/dist/')) return next();
  lokalityStatic(req, res, () => serveLokalityHtml(req, res));
});

// (2) app.holyos.cz/lokality/ → tentýž web na podcestě.
app.get('/lokality', (req, res, next) => {
  if (req.path === '/lokality') return res.redirect(301, '/lokality/');
  next();
});
app.get('/lokality/', serveLokalityHtml);
app.use('/lokality', lokalityStatic);

// ─── bestseries.cash — neznámé cesty přesměruj na e-shop (/spare-parts; při zapnutých Výběrech na /vybery) ─
// Na doméně bestseries.cash nemá kořen ani libovolná „naťukaná" cesta samostatný
// obsah; posíláme návštěvníka rovnou na veřejnou stránku Výběry (ne na login HolyOS).
// Necháme projít reálné stránky (/vybery, /hugo, /spare-parts, /share…), assety
// (soubory s příponou) a ne-HTML požadavky. Podmíněno hostem, aby to netrefilo app.holyos.cz.
const CASH_HOSTS = (process.env.CASH_HOSTS || 'bestseries.cash,www.bestseries.cash')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
app.use((req, res, next) => {
  if (!CASH_HOSTS.includes(reqHostname(req))) return next();
  if (req.method !== 'GET') return next();
  const p = req.path;
  // reálné cesty a assetové adresáře na této doméně nechat projít
  if (/^\/(vybery|hugo|spare-parts|share|api|storage|css|js|dist|modules|pwa|\.well-known)(\/|$)/.test(p)) return next();
  // konkrétní soubor s příponou (obrázek, ikona, .js, .css…) neredirectuj
  if (/\.[a-z0-9]+$/i.test(p)) return next();
  // neredirectuj ne-navigační (ne-HTML) požadavky
  if (!req.accepts('html')) return next();
  return res.redirect(302, VYBERY_ENABLED ? '/vybery' : '/spare-parts/'); // Výběry jsou vypnuté → e-shop náhradních dílů
});

app.use(express.static(path.join(__dirname, 'public'), staticOpts));

// ─── Brána stránek: interní HTML jen pro přihlášené (server-side) ──────────────
// Dřív hlídal přihlášení jen JavaScript v prohlížeči (sidebar.js → přesměrování na login).
// Kdo to přesměrování zastavil, viděl stránku a mohl volat API, která nechtějí roli.
// Teď server stránku bez platného tokenu vůbec nepošle a rovnou přesměruje na login.
// Hlídají se jen stránky, které samy počítají s přihlášením (obsahují sidebar.js nebo
// odkaz na login.html) — kioskové stránky na hale (čipový login) a veřejné reporty dál běží.
// Nouzový vypínač: env PAGE_GATE_OFF=1.
const _pageGateCache = new Map(); // soubor → { mtime, chraneno }
function _pageNeedsLogin(file) {
  try {
    const st = fs.statSync(file);
    const c = _pageGateCache.get(file);
    if (c && c.mtime === st.mtimeMs) return c.chraneno;
    const chraneno = /sidebar\.js|login\.html/.test(fs.readFileSync(file, 'utf8'));
    _pageGateCache.set(file, { mtime: st.mtimeMs, chraneno });
    return chraneno;
  } catch (_) { return false; } // neexistuje → ať to vyřeší static / 404
}
function pageGate(req, res, next) {
  if (process.env.PAGE_GATE_OFF === '1') return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (peekToken(req)) return next();
  let rel;
  try { rel = decodeURIComponent(req.path).replace(/^\/+/, ''); } catch (_) { return next(); }
  if (rel.indexOf('..') >= 0) return next();
  if (rel === '' || rel === 'index.html') rel = 'index.html';
  else if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(__dirname, rel);
  if (!file.startsWith(__dirname)) return next();
  if (!_pageNeedsLogin(file)) return next();
  res.set('Cache-Control', 'no-store');
  return res.redirect(302, '/login.html?redirect=' + encodeURIComponent(req.originalUrl || req.url));
}
app.get(/^\/modules\/.*(\.html|\/)$/, pageGate);
app.get(['/', '/index.html'], pageGate);

// Automatická injekce hlídače nové verze do VŠECH interních stránek pod /modules/
// (i budoucích). Zákaznické stránky v public/ se nedotýkají. Zcela defenzivní:
// při jakékoli chybě propadne na běžné statické servírování (nic nerozbije).
app.get(/^\/modules\/.*(\.html|\/)$/, (req, res, next) => {
  try {
    let rel = decodeURIComponent(req.path).replace(/^\/+/, '');
    if (rel.indexOf('..') >= 0) return next();
    if (rel.endsWith('/')) rel += 'index.html';
    if (!rel.endsWith('.html')) return next();
    const file = path.join(__dirname, rel);
    if (!file.startsWith(path.join(__dirname, 'modules'))) return next();
    fs.readFile(file, 'utf8', (err, html) => {
      if (err || !html || !/<\/body>/i.test(html)) return next();
      if (html.indexOf('/js/version-watcher.js') >= 0) { res.type('html'); return res.send(html); }
      // Vložit před POSLEDNÍ </body> – text „</body>" se může vyskytnout i uvnitř řetězce ve skriptu stránky (např. tiskové okno)
      const bi = html.toLowerCase().lastIndexOf('</body>');
      const out = html.slice(0, bi) + '  <script src="/js/version-watcher.js"></script>\n' + html.slice(bi);
      res.type('html'); res.send(out);
    });
  } catch (_) { next(); }
});

app.use('/modules', express.static(path.join(__dirname, 'modules'), staticOpts));
app.use('/css', express.static(path.join(__dirname, 'css'), staticOpts));
app.use('/js', express.static(path.join(__dirname, 'js'), staticOpts));
app.use('/dist', express.static(path.join(__dirname, 'dist'), staticOpts));

// Digital Asset Links — TWA (Trusted Web Activity) verification pro Android.
// APK vygenerovaný přes PWA Builder má uložený SHA256 fingerprint signing keystore;
// Android stáhne tenhle JSON z naší domény a ověří, že APK patří k téhle webové
// aplikaci. Bez tohoto souboru TWA běží s URL lištou (fallback na Custom Tabs).
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.type('application/json');
  res.sendFile(path.join(__dirname, 'public', 'well-known', 'assetlinks.json'));
});

// PWA Sklad — vite build výstup, base '/pwa/'
const PWA_DIST = path.join(__dirname, 'clients', 'pwa-sklad', 'dist');
app.use('/pwa', express.static(PWA_DIST, {
  ...staticOpts,
  // sw.js a manifest nesmí cachovat klient, jinak se neaktualizuje
  setHeaders(res, filePath) {
    if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

// Redirect /admin/users → modul správy uživatelů
app.get('/admin/users*', (req, res) => {
  res.redirect('/modules/sprava-uzivatelu/index.html');
});

// SPA fallback pro PWA (react-router) — musí být PŘED generickým /* fallbackem
app.get('/pwa/*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  // Chybějící soubor (assets/*.js, *.css, obrázky…) = 404, NE index.html. Jinak si service worker
  // čtečky uloží HTML místo JavaScriptu a aplikace zůstane natrvalo na prázdné (modré) obrazovce.
  if (/^\/pwa\/assets\//.test(req.path) || /\.[a-z0-9]{2,6}$/i.test(req.path)) return res.status(404).type('text').send('Not found');
  const indexPath = path.join(PWA_DIST, 'index.html');
  res.sendFile(indexPath, (err) => {
    if (err) {
      // Build PWA není přítomen (dev / první deploy) — pošli návod místo 500
      res.status(503).type('text').send(
        'PWA dist není přítomný. Spusť `npm run build` v clients/pwa-sklad/ (nebo nech Railway build).'
      );
    }
  });
});

// SPA fallback — pro stávající frontend (jen root a modules)
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  // dashboard (index.html) jen pro přihlášené — viz pageGate výš
  if (process.env.PAGE_GATE_OFF !== '1' && !peekToken(req)) { res.set('Cache-Control', 'no-store'); return res.redirect(302, '/login.html?redirect=' + encodeURIComponent(req.originalUrl || req.url)); }
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ─── Error handler (musí být poslední) ─────────────────────────────────────

app.use(errorHandler);

// ─── Spuštění serveru ──────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

// ─── Ensure admin user exists on startup ──────────────────────────────────
async function ensureAdminUser() {
  try {
    const bcrypt = require('bcryptjs');
    // Bezpečnost: žádné výchozí heslo a heslo existujícího správce se při startu NEPŘEPISUJE.
    // Heslo se nastaví jen při prvním vytvoření správce, nebo když je výslovně zapnuto ADMIN_PASSWORD_RESET=1 (nouzová obnova).
    const adminPassword = process.env.ADMIN_PASSWORD || '';
    const adminUsername = process.env.ADMIN_USERNAME || 'tomas.holy';
    const adminDisplayName = process.env.ADMIN_DISPLAY_NAME || 'Tomáš Holý';

    // Check if the user exists
    const existing = await prisma.user.findUnique({ where: { username: adminUsername } });

    if (existing) {
      const data = { role: 'admin', is_super_admin: true };
      let msg = 'heslo beze změny';
      if (process.env.ADMIN_PASSWORD_RESET === '1') {
        if (adminPassword.length < 10) { console.warn("  ⚠ ADMIN_PASSWORD_RESET=1, ale ADMIN_PASSWORD má méně než 10 znaků — heslo NEBYLO změněno"); }
        else { data.password_hash = await bcrypt.hash(adminPassword, 12); data.token_version = { increment: 1 }; msg = 'heslo obnoveno (ADMIN_PASSWORD_RESET=1 — po použití tuto proměnnou smaž!)'; }
      }
      await prisma.user.update({ where: { username: adminUsername }, data });
      console.log(`  ✅ Admin user '${adminUsername}' — ${msg}`);
    } else if (adminPassword.length < 10) {
      console.warn(`  ⚠ Admin user '${adminUsername}' neexistuje a ADMIN_PASSWORD chybí / je kratší než 10 znaků — správce nevytvořen`);
    } else {
      // Create new admin
      const hash = await bcrypt.hash(adminPassword, 12);
      await prisma.user.create({
        data: {
          username: adminUsername,
          password_hash: hash,
          display_name: adminDisplayName,
          role: 'admin',
          is_super_admin: true,
        },
      });
      console.log(`  ✅ Admin user '${adminUsername}' — created`);
    }
  } catch (err) {
    console.error('  ⚠ Failed to ensure admin user:', err.message);
  }
}

// ─── Auto-expire šarží — denní sweep -------------------------------------
// Při startu backendu + každých 24 h zkoukne MaterialLot s expires_at<now
// a statusem in_stock a markne je jako expired. Žádná externí dependency,
// setInterval stačí. Lze ručně spustit přes POST /api/wh/lots/sweep-expired.
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 h
async function runExpiredLotsSweep() {
  try {
    const { sweepExpiredLots } = require('./services/warehouse/lots.service');
    const res = await sweepExpiredLots();
    if (res.marked > 0) {
      console.log(`  🧹 Sweep expired lots: ${res.marked} šarží -> status 'expired' (${res.at})`);
    }
  } catch (err) {
    console.error('  ⚠ Auto-expire lots sweep failed:', err.message);
  }
}

// HTTP server + WebSocket pro hlasového agenta (Twilio ConversationRelay).
// Dřív app.listen(); teď potřebujeme sdílený http.Server, aby na něj šel
// navěsit WebSocketServer (path /api/voice/relay).
const http = require('http');
const server = http.createServer(app);
try {
  require('./services/voice/relay-ws').attach(server);
} catch (err) {
  console.error('[app] voice relay WS nelze navěsit:', err.message);
}

server.listen(PORT, async () => {
  await ensureAdminUser();
  // Pojistka: idempotentně dožene schéma fakturace (DPPP + čítače řad), kdyby
  // se migrace nestihla spustit proti DB (nedostupný veřejný proxy apod.).
  try {
    const { ensureInvoiceSchema } = require('./services/accountant/ensure-invoice-schema');
    await ensureInvoiceSchema();
  } catch (err) {
    console.error('[app] ensureInvoiceSchema selhal:', err.message);
  }
  // Hra: dorovná startovní hotovost hráčům, kteří začali před tutoriálem.
  // Idempotentní — každý to dostane nejvýš jednou.
  try {
    await require('./services/game/vyrovnani').vyrovnejStartovniHotovost();
  } catch (err) {
    console.error('[app] vyrovnani startovni hotovosti selhalo:', err.message);
  }
  // Účetnictví: do poznámek „za co platím" doplní město z položek (HM Jirkov → „… Jirkov"). Idempotentní, na pozadí.
  setTimeout(() => require('./services/accounting/payment-note').backfillLocations()
    .catch((err) => console.error('[app] doplnění měst do poznámek selhalo:', err.message)), 20000);
  // Hra: k městům, která se prozkoumala dřív, než se ukládala země, ji doplníme.
  // Běží na pozadí — geokodér je pomalý a start serveru na něj nemá čekat.
  require('./services/game/zeme').doplnZemeMest()
    .catch((err) => console.error('[app] doplnění zemí měst selhalo:', err.message));
  // Hra: doplatí provize, které nevznikly kvůli špatně zapsané vazbě pozvání.
  // Idempotentní — každá provize má svůj klíč, opakovaný běh nic nepřiplatí.
  try {
    await require('./services/game/provize').dorovnejVsem();
  } catch (err) {
    console.error('[app] dorovnani provizi selhalo:', err.message);
  }
  // Šifrování citlivých polí osob: po startu zašifruje stávající záznamy (jen s FIELD_ENC_KEY, idempotentní)
  try {
    const fc = require('./services/field-crypto');
    if (fc.enabled()) {
      const { prisma: extPrisma, basePrisma } = require('./config/database');
      const r = await fc.encryptExistingPeople(basePrisma, extPrisma);
      console.log('[field-crypto] šifrování osob:', JSON.stringify(r));
    } else {
      console.warn('[field-crypto] FIELD_ENC_KEY není nastaven — rodná čísla, OP a účty osob se v databázi neukládají šifrovaně');
    }
  } catch (err) {
    console.error('[field-crypto] šifrování stávajících záznamů selhalo:', err.message);
  }
  runExpiredLotsSweep();
  setInterval(runExpiredLotsSweep, SWEEP_INTERVAL_MS);
  // Návštěvnost kiosků (BS2): průběžná obnova praní ze SIS každých 15 minut.
  try { require('./services/compounder/kiosk-visits').start(); } catch (e) { console.warn('[kiosk-visits] start:', e.message); }
  // Kde pereme: provozovny z Compoundingu + souřadnice, každých 15 minut
  try { require('./routes/kdepereme.routes').start(); } catch (e) { console.warn('[kdepereme] start:', e.message); }
  try {
    // Splátky půjček mezi hráči a výplaty podílů ve firmách.
    require('./services/game/finance').start();
    // Kontroly, soud a odvolání u podvodů s účty (zapíná se v administraci hry → Zločin).
    require('./services/game/zlocin-rizeni').start();
    // Povodně, festivaly a zdražení energií — jeden svět pro všechny hráče.
    require('./services/game/udalosti').start();
    // Doběhlou dražbu musí někdo vypořádat, i když se zrovna nikdo nedívá.
    require('./services/game/drazby').start();
    // Jednorázová oprava: města bez latinky (Москва, Львів) sdílela předponu
    // id míst, takže jeden prádlomat svítil ve dvou městech. Drží to pojistka
    // v nastavení, takže při dalším nasazení se jen přečte příznak.
    require('./nastroje/opravit-id-mest').priStartu();
    // Denní přehled pojistek do logu: strop hotovosti a povinný sklad.
    // Čeká se u nich na rozhodnutí, jestli už smí odmítat, a to rozhodnutí
    // potřebuje čísla — do administrace se kvůli nim nikdo nepřihlásí.
    require('./services/game/dohled').start();
    // Kurzy měn z ČNB, jednou denně. Ručně je nikdo neaktualizuje, protože
    // na to nikdo nemyslí — a účtuje se podle nich doopravdy.
    require('./services/game/kurzy').start();
    // Měny ceníku: ať se nestane, že jazyk ukazuje na měnu, kterou Stripe
    // neumí nebo pro kterou není kurz. Jen hlásí, nic nezastavuje.
    require('./services/game/meny').zkontroluj().catch(() => {});
  } catch (err) {
    console.error('[app] game-finance nelze spustit:', err.message);
  }
  try {
    const emailIngestWorker = require('./services/email-ingest-worker');
    emailIngestWorker.start();
  } catch (err) {
    console.error('[app] email-ingest-worker nelze spustit:', err.message);
  }
  try {
    // Bankovní výpisy z e-mailu (složka VYPISY) → Účetní doklady / Banka + párování s fakturami
    require('./services/banking/statement-email-worker').start();
  } catch (err) {
    console.error('[app] bank-statement-email worker nelze spustit:', err.message);
  }
  try {
    const digestWorker = require('./services/digest-worker');
    digestWorker.start();
  } catch (err) {
    console.error('[app] digest-worker nelze spustit:', err.message);
  }
  try {
    const dunningWorker = require('./services/dunning-worker');
    dunningWorker.start();
  } catch (err) {
    console.error('[app] dunning-worker nelze spustit:', err.message);
  }
  try {
    const reservationSweep = require('./services/compounder/reservation-sweep');
    reservationSweep.start();
  } catch (err) {
    console.error('[app] reservation-sweep nelze spustit:', err.message);
  }
  try {
    const aiDevWorker = require('./services/ai-developer/worker');
    aiDevWorker.start();
  } catch (err) {
    console.error('[app] ai-developer worker nelze spustit:', err.message);
  }
  try {
    const finalInvoiceWorker = require('./services/orders/final-invoice-worker');
    finalInvoiceWorker.start();
  } catch (err) {
    console.error('[app] final-invoice-worker nelze spustit:', err.message);
  }
  try {
    // Hromadný přepočet nároku na dovolenou k nastavenému datu (požadavek #139)
    require('./services/hr/leave-rollover-worker').start();
  } catch (err) {
    console.error('[app] leave-rollover worker nelze spustit:', err.message);
  }
  try {
    const slotReservationWorker = require('./services/slot-reservation-worker');
    slotReservationWorker.start();
  } catch (err) {
    console.error('[app] slot-reservation-worker nelze spustit:', err.message);
  }
  try {
    require('./services/it-request-worker').start();
  } catch (err) {
    console.error('[app] it-request-worker nelze spustit:', err.message);
  }
  try {
    const metaLeadsSync = require('./services/ads/meta-leads-sync');
    metaLeadsSync.start();
  } catch (err) {
    console.error('[app] meta-leads-sync nelze spustit:', err.message);
  }
  try {
    require('./services/ads/lead-quality').start();
  } catch (err) {
    console.error('[app] lead-quality nelze spustit:', err.message);
  }
  try {
    // Hlídač verzí záchytných stránek (Centrum reklamy): loguje každou změnu textu / obrázků / vzhledu
    require('./services/ads/page-watch').start(() => require('./routes/ads-center.routes').PAGES || []);
  } catch (err) {
    console.error('[app] page-watch nelze spustit:', err.message);
  }
  try {
    const velinScheduler = require('./services/workers/velin-scheduler');
    velinScheduler.start();
  } catch (err) {
    console.error('[app] velin-scheduler nelze spustit:', err.message);
  }
  try {
    const eshopReleaseWorker = require('./services/eshop/auto-release-worker');
    eshopReleaseWorker.start();
  } catch (err) {
    console.error('[app] eshop-release-worker nelze spustit:', err.message);
  }
  try {
    const eshopLowStockWorker = require('./services/eshop/low-stock-worker');
    eshopLowStockWorker.start();
  } catch (err) {
    console.error('[app] eshop-low-stock-worker nelze spustit:', err.message);
  }
  try {
    const compounderDigest = require('./services/compounder/daily-digest-worker');
    compounderDigest.start();
  } catch (err) {
    console.error('[app] compounder-digest nelze spustit:', err.message);
  }
  try {
    require('./services/meeting/reminder-worker').start(); // SMS připomínka schůzky 15 min předem
  } catch (err) {
    console.error('[app] meeting-reminder-worker nelze spustit:', err.message);
  }
  try {
    require('./services/meeting/owner-daily-report').start(); // denní vyhodnocení schůzek domluvených obchodníky (Velín)
  } catch (err) {
    console.error('[app] owner-daily-report nelze spustit:', err.message);
  }
  try {
    const salesManagerWorker = require('./services/sales/sales-manager-worker');
    salesManagerWorker.start();
  } catch (err) {
    console.error('[app] sales-manager-worker nelze spustit:', err.message);
  }
  try {
    const lossEmailWorker = require('./services/compounder/loss-email-worker');
    lossEmailWorker.start();
  } catch (err) {
    console.error('[app] loss-email-worker nelze spustit:', err.message);
  }
  try {
    require('./services/game/mailing').start(); // e-mailing Laundromat Tycoon: naplánované, pravidelné a sekvenční kampaně
  } catch (err) {
    console.error('[app] game-mailing worker nelze spustit:', err.message);
  }
  try {
    const replyIngestWorker = require('./services/compounder/reply-ingest-worker');
    replyIngestWorker.start();
  } catch (err) {
    console.error('[app] compounder-reply-ingest-worker nelze spustit:', err.message);
  }
  try {
    require('./services/leasing/delivery-worker').start(); // doručenky/NDR e-mailů s poptávkou leasingovkám
  } catch (err) {
    console.error('[app] leasing-delivery-worker nelze spustit:', err.message);
  }
  try {
    require('./services/orders/payment-milestone-worker').start(); // milníky splátek → Velín notifikace
  } catch (err) {
    console.error('[app] payment-milestone-worker nelze spustit:', err.message);
  }
  try {
    require('./services/accountant/export-service').start(); // 📦 automatický export dokladů účetním (období + e-mail)
  } catch (err) {
    console.error('[app] acc-export worker nelze spustit:', err.message);
  }
  try {
    require('./services/backup/db-backup').start(); // noční šifrované zálohy databáze do R2
    require('./services/voice/recordings-cleanup-worker').start(); // hlídač úložiště: archiv nahrávek do R2 + upozornění na plný volume/DB
  } catch (err) {
    console.error('[app] recordings-cleanup-worker nelze spustit:', err.message);
  }
  try {
    const voiceOutboundWorker = require('./services/voice/outbound-worker');
    voiceOutboundWorker.start();
  } catch (err) {
    console.error('[app] voice-outbound-worker nelze spustit:', err.message);
  }
  try {
    const serviceBillingWorker = require('./services/compounder/service-billing-worker');
    serviceBillingWorker.start();
  } catch (err) {
    console.error('[app] service-billing-worker nelze spustit:', err.message);
  }
  try {
    require('./services/compounder/rent-billing-worker').start();
  } catch (err) {
    console.error('[app] rent-billing-worker nelze spustit:', err.message);
  }
  try {
    const softwareBillingWorker = require('./services/compounder/software-billing-worker');
    softwareBillingWorker.start();
  } catch (err) {
    console.error('[app] software-billing-worker nelze spustit:', err.message);
  }
  try {
    const unsignedOrderWorker = require('./services/orders/unsigned-order-worker');
    unsignedOrderWorker.start();
  } catch (err) {
    console.error('[app] unsigned-order-worker nelze spustit:', err.message);
  }
  console.log('=========================================');
  console.log('  HolyOS v0.5.0');
  console.log('  Listening on port ' + PORT);
  console.log('  Mode: ' + (process.env.NODE_ENV || 'development'));
  console.log('  Health: /api/health');
  console.log('=========================================');
});
