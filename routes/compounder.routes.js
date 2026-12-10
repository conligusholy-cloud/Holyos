// =============================================================================
// HolyOS — Compounder (brandový web compounder.world) routes
// Veřejné API pro registraci leadů z webu + příjem analytiky a push reakcí.
// Mountováno pod /api/compounder.
//
// POZOR: /register, /track a /push-reaction jsou VEŘEJNÉ (bez auth) — volá je
// anonymní návštěvník webu. Admin endpointy (/leads) vyžadují requireAuth.
// =============================================================================

const express = require('express');
const router = express.Router();
const { z } = require('zod');
const { prisma } = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const { createNotification } = require('./notifications.routes');
const { sendMail } = require('../services/email');
const { inviteEmail, loginEmail } = require('../services/compounder-emails');
const { getSetting, setSetting, getOurCompany } = require('../services/settings');
const contracts = require('../services/pdf/contracts');
const compounderNotify = require('../services/compounder/notify');
const digestWorker = require('../services/compounder/daily-digest-worker');
const salesMgr = require('../services/ai/sales-manager');
const multer = require('multer');
const { putObject: r2Put } = require('../services/storage/r2');
const kioskPhotoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 3 } });
const crypto = require('crypto');
const { buildShareUrl, getAppUrl } = require('../services/share-url');
const bcrypt = require('bcryptjs');

// ─── Pomocné ─────────────────────────────────────────────────────────────

function clientIp(req) {
  const xff = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (xff || req.ip || '').slice(0, 64) || null;
}

// ─── VEŘEJNÉ: registrace leadu ─────────────────────────────────────────────

const registerSchema = z.object({
  name: z.string().trim().min(1).max(255),
  email: z.string().trim().email().max(255),
  role: z.enum(['compounder', 'distributor']).default('compounder'),
  lang: z.string().trim().max(10).optional().nullable(),
  ref: z.string().trim().max(500).optional().nullable(),
});

// POST /api/compounder/register
router.post('/register', async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Neplatná data', detail: parsed.error.flatten() });
    }
    const d = parsed.data;
    if (await _isBlocked(d.email, null)) { console.log('[compounder] Registrace blokována (blocklist): ' + d.email); return res.json({ ok: true }); }
    // Dedup: e-mail smí být zaregistrovaný jen jednou. Při opakované registraci
    // nezakládáme duplicitu, ale pošleme přihlašovací odkaz v jazyce stránky.
    const existing = await prisma.compounderLead.findFirst({
      where: { email: { equals: d.email, mode: 'insensitive' } },
      orderBy: { created_at: 'desc' },
      select: { id: true, name: true, email: true, lang: true, source: true, access_approved_at: true },
    });
    if (existing) {
      // Nezvaný čekající na schválení: odkaz neposíláme, jen potvrdíme příjem.
      if (!leadAccessAllowed(existing)) {
        console.log(`[compounder] Duplicitní registrace ${d.email} → čeká na schválení přístupu (lead #${existing.id})`);
        return res.json({ ok: true, existing: true, pending: true });
      }
      const loginUrl = `${portalBase()}/portal?t=${makeLoginToken(existing.id)}`;
      sendPortalLogin({ name: existing.name || d.name, email: existing.email, lang: d.lang || existing.lang }, loginUrl)
        .catch((e) => console.error('[compounder] login e-mail (duplicitní registrace):', e.message));
      console.log(`[compounder] Duplicitní registrace ${d.email} → poslán přihlašovací odkaz (lead #${existing.id})`);
      return res.json({ ok: true, existing: true });
    }
    const lead = await prisma.compounderLead.create({
      data: {
        name: d.name,
        email: d.email,
        role: d.role,
        lang: d.lang || null,
        ref: d.ref || null,
        source: 'web',
        ip: clientIp(req),
        user_agent: (req.headers['user-agent'] || '').slice(0, 1000) || null,
      },
      select: { id: true, role: true, created_at: true },
    });
    console.log(`[compounder] Nový lead #${lead.id} (${d.role}): ${d.email}`);
    const portalUrl = `${portalBase()}/portal?t=${makePortalToken(lead.id)}`;
    // Notifikace kompetentní osobě (in-app zvonek) — fire-and-forget, ať chyba neshodí registraci.
    notifyNewLead(lead.id, d).catch((e) => console.error('[compounder] notifikace selhala:', e.message));
    // Magic-link e-mail do Portalu — fire-and-forget.
    sendPortalInvite(d, portalUrl).catch((e) => console.error('[compounder] e-mail Portalu selhal:', e.message));
    return res.status(201).json({ ok: true, id: lead.id, portalUrl });
  } catch (err) {
    next(err);
  }
});

// ─── VEŘEJNÉ: analytika chování ─────────────────────────────────────────────
// Frontend posílá beacon s eventy (page_view, section_view, cta_click, portal_view…).
// register_success nese v props lead_id → spojení session ↔ lead. Nikdy nesmí shodit web.
// ─── VEŘEJNÉ: poptávka z úvodní stránky laundromats.eu ──────────────────────
// POST /api/compounder/lm-inquiry { name, email, phone, interest, place, note, lang?, sid?, t?, l? }
// Spáruje existující kontakt (t/l z odkazu → e-mail → telefon), jinak založí nový (source laundromats_web).
// Nový kontakt dostane Jan Holý (jako po domluvené schůzce); upozornění do Velína + zvonek Janovi a Tomášovi.
const LM_INTEREST = { own: 'Chci vlastnit prádlomat', partner: 'Chci provozovat nebo rozvíjet síť', site: 'Mám vhodné místo', distributor: 'Chci se stát distributorem', visit: 'Chci vidět prádlomat v provozu', apps: 'Žádost o přístup k aplikacím Najít / Zhodnotit místo' };
const _lmInqHits = new Map();
router.post('/lm-inquiry', express.json({ limit: '20kb' }), async (req, res) => {
  try {
    const ip = clientIp(req) || 'x'; const now = Date.now();
    const hits = (_lmInqHits.get(ip) || []).filter((t) => now - t < 3600e3); hits.push(now); _lmInqHits.set(ip, hits);
    if (hits.length > 10) return res.status(429).json({ ok: false, error: 'Příliš mnoho odeslání' });
    if (_lmInqHits.size > 5000) _lmInqHits.clear();
    const b = req.body || {}; const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const name = s(b.name, 120), email = s(b.email, 160).toLowerCase(), phone = s(b.phone, 30), place = s(b.place, 160), note = s(b.note, 2000);
    const interest = LM_INTEREST[b.interest] ? b.interest : null;
    if (name.length < 2 || !/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email) || phone.replace(/\D/g, '').length < 9 || !interest || place.length < 2) return res.status(400).json({ ok: false, error: 'Vyplňte prosím všechna povinná pole' });
    let leadId = _leadFromTL(b.t, b.l);
    if (leadId && !(await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { id: true } }).catch(() => null))) leadId = null;
    if (!leadId) { const ex = await prisma.compounderLead.findFirst({ where: { OR: [{ email: { equals: email, mode: 'insensitive' } }, { phone }] }, select: { id: true }, orderBy: { created_at: 'asc' } }).catch(() => null); if (ex) leadId = ex.id; }
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
    const line = stamp + ' · Poptávka z laundromats.eu: ' + LM_INTEREST[interest] + ' · ' + place + (note ? ' · „' + note.replace(/\s+/g, ' ').slice(0, 600) + '“' : '');
    const ownerId = await _blacklistOwnerId();
    let created = false;
    if (leadId) {
      const l = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { activity_log: true, phone: true, email: true, city: true } });
      await prisma.compounderLead.update({ where: { id: leadId }, data: { activity_log: line + (l && l.activity_log ? '\n' + l.activity_log : ''), phone: (l && l.phone) || phone, email: (l && l.email) || email, city: (l && l.city) || place } });
    } else {
      const parts = name.split(/\s+/);
      const c = await prisma.compounderLead.create({ data: { name, first_name: parts[0] || null, last_name: parts.slice(1).join(' ') || null, email, phone, city: place, source: 'laundromats_web', status: 'new', role: 'compounder', lang: /^[a-z]{2}$/.test(String(b.lang || '')) ? b.lang : 'cs', owner_person_id: ownerId || null, activity_log: line }, select: { id: true } });
      leadId = c.id; created = true;
    }
    if (b.sid && /^lm-[a-z0-9]{4,60}$/.test(String(b.sid))) _linkSidToLead(String(b.sid), leadId).catch(() => {});
    prisma.compounderEvent.create({ data: { sid: String(b.sid || ('server:inquiry:' + leadId)).slice(0, 64), event: 'inquiry_submitted', path: '/', props: { lead_id: leadId, interest, place, site: 'laundromats', created } } }).catch(() => {});
    // Upozornění Jan + Tomáš (Velín push + zvonek)
    try {
      const { notifyPerson } = require('../services/push/expo-push');
      const { createNotification } = require('./notifications.routes');
      const title = '📩 Nová poptávka z laundromats.eu — ' + LM_INTEREST[interest];
      const body = name + ' · ' + place + ' · ' + phone + (created ? '' : ' (existující kontakt)');
      const ps = await prisma.person.findMany({ where: { active: true, last_name: { equals: 'Holý', mode: 'insensitive' }, first_name: { in: ['Jan', 'Tomáš'], mode: 'insensitive' } }, select: { id: true, user_id: true } });
      for (const p of ps) {
        notifyPerson(prisma, p.id, { title, body, data: { type: 'lm_inquiry', lead_id: leadId }, sound: 'default' }).catch(() => {});
        if (p.user_id) createNotification({ userId: p.user_id, type: 'system', title, body, link: '/modules/prodejni-objednavky/index.html?lead=' + leadId, meta: { lead_id: leadId } }).catch(() => {});
      }
    } catch (e) { console.warn('[lm-inquiry] upozornění:', e.message); }
    console.log('[lm-inquiry] lead', leadId, created ? '(nový)' : '(existující)', interest);
    res.json({ ok: true });
  } catch (err) { console.warn('[lm-inquiry]', err.message); res.status(500).json({ ok: false, error: 'Odeslání se nepodařilo' }); }
});


// ─────────────────────────────────────────────────────────────────────────────
// POST /api/compounder/lm-pradlomat-zajem { account_id, product, sid? }
// „Mám zájem" u karty prádlomatu na laundromats.eu. Stránka je za přihlášením,
// takže zákazníka známe z jeho účtu — nic nevyplňuje, jen potvrdí zájem a my mu
// voláme. Proto NALÉHAVÁ notifikace do Velína.
//
// Volá server laundromats.eu se servisním tokenem (stejný jako /api/auth/lm/*);
// kontakt se dohledá z účtu, z těla requestu se nic o osobě nepřebírá.
// ─────────────────────────────────────────────────────────────────────────────
function _lmServiceAuth(req, res) {
  const secret = process.env.LM_SSO_SECRET;
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!secret || !m) { res.status(401).json({ ok: false, error: 'Neautorizováno' }); return false; }
  try {
    require('jsonwebtoken').verify(m[1], secret, { audience: 'holyos-api', issuer: 'laundromats' });
    return true;
  } catch (e) { res.status(401).json({ ok: false, error: 'Neplatný token' }); return false; }
}

router.post('/lm-pradlomat-zajem', express.json({ limit: '10kb' }), async (req, res) => {
  try {
    if (!_lmServiceAuth(req, res)) return;
    const b = req.body || {};
    const product = String(b.product == null ? '' : b.product).trim().slice(0, 120);
    const accountId = parseInt(b.account_id, 10);
    if (product.length < 2) return res.status(400).json({ ok: false, error: 'Chybí prádlomat.' });
    if (!accountId) return res.status(400).json({ ok: false, error: 'Chybí účet.' });

    const acc = await prisma.lmAccount.findUnique({
      where: { id: accountId },
      select: { id: true, name: true, email: true, phone: true, company: true, compounder_lead_id: true },
    });
    if (!acc) return res.status(404).json({ ok: false, error: 'Účet nenalezen.' });

    // Kontakt k účtu: primárně navázaný lead, jinak dohledáme podle e-mailu/telefonu.
    let leadId = acc.compounder_lead_id || null;
    if (leadId && !(await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { id: true } }).catch(() => null))) leadId = null;
    if (!leadId) {
      const or = [];
      if (acc.email) or.push({ email: { equals: acc.email, mode: 'insensitive' } });
      if (acc.phone) or.push({ phone: acc.phone });
      if (or.length) {
        const ex = await prisma.compounderLead.findFirst({ where: { OR: or }, select: { id: true }, orderBy: { created_at: 'asc' } }).catch(() => null);
        if (ex) leadId = ex.id;
      }
    }

    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
    const line = stamp + ' · CHCE KOUPIT PRÁDLOMAT — ' + product + ' (laundromats.eu, žádá o zavolání)';

    let created = false, lead = null;
    if (leadId) {
      const l = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { id: true, name: true, email: true, phone: true, status: true, activity_log: true } });
      await prisma.compounderLead.update({
        where: { id: leadId },
        data: {
          activity_log: line + (l && l.activity_log ? '\n' + l.activity_log : ''),
          phone: (l && l.phone) || acc.phone || undefined,
          email: (l && l.email) || acc.email || undefined,
          // Zájem o koupi posouvá kontakt dál, ale uzavřené stavy nepřepisujeme.
          status: (l && (l.status === 'new' || !l.status)) ? 'qualified' : undefined,
        },
      });
      lead = Object.assign({}, l, { phone: (l && l.phone) || acc.phone });
    } else {
      const parts = String(acc.name || '').split(/\s+/).filter(Boolean);
      const ownerId = await _blacklistOwnerId();
      const c = await prisma.compounderLead.create({
        data: {
          name: acc.name || acc.email || ('Účet #' + acc.id), first_name: parts[0] || null, last_name: parts.slice(1).join(' ') || null,
          email: acc.email || null, phone: acc.phone || null, company: acc.company || null,
          source: 'laundromats_pradlomat', status: 'qualified', role: 'compounder', lang: 'cs',
          owner_person_id: ownerId || null, activity_log: line,
        },
        select: { id: true, name: true, email: true, phone: true },
      });
      leadId = c.id; created = true; lead = c;
      await prisma.lmAccount.update({ where: { id: acc.id }, data: { compounder_lead_id: leadId } }).catch(() => {});
    }

    if (b.sid && /^lm-[a-z0-9]{4,60}$/.test(String(b.sid))) _linkSidToLead(String(b.sid), leadId).catch(() => {});
    prisma.compounderEvent.create({ data: {
      sid: String(b.sid || ('server:zajem:' + leadId)).slice(0, 64),
      event: 'pradlomat_zajem', path: '/cesta/pradlomaty',
      props: { lead_id: leadId, account_id: acc.id, product, created, site: 'laundromats' }, ip: clientIp(req),
    } }).catch(() => {});

    // NALÉHAVÁ notifikace — tohle je horký zájemce, volat hned.
    try {
      const { notifyPerson } = require('../services/push/expo-push');
      const { createNotification } = require('./notifications.routes');
      const who = (lead && lead.name) || acc.name || acc.email || ('kontakt #' + leadId);
      const tel = (lead && lead.phone) || acc.phone || '(telefon neuveden)';
      const title = '‼️🔴 VOLAT HNED — zájem o ' + product;
      const body = who + ' chce koupit ' + product + '. Telefon: ' + tel
        + '. Čeká, že se mu do pár minut ozveme.' + (created ? '' : ' (existující kontakt)');
      const ps = await prisma.person.findMany({
        where: { active: true, last_name: { equals: 'Holý', mode: 'insensitive' }, first_name: { in: ['Jan', 'Tomáš'], mode: 'insensitive' } },
        select: { id: true, user_id: true },
      });
      for (const p of ps) {
        notifyPerson(prisma, p.id, { title, body, data: { type: 'lm_pradlomat_zajem', lead_id: leadId, urgent: true }, sound: 'default' }).catch(() => {});
        if (p.user_id) createNotification({ userId: p.user_id, type: 'system', title, body, link: '/modules/prodejni-objednavky/index.html?lead=' + leadId, meta: { lead_id: leadId, urgent: true, product } }).catch(() => {});
      }
    } catch (e) { console.warn('[lm-zajem] upozornění:', e.message); }

    console.log('[lm-zajem] účet', acc.id, '→ lead', leadId, created ? '(nový)' : '(existující)', '—', product);
    res.json({ ok: true });
  } catch (err) { console.warn('[lm-zajem]', err.message); res.status(500).json({ ok: false, error: 'Odeslání se nepodařilo' }); }
});

const _sidLinked = new Set(); // cache „sid:lead" už napojených (ať se nedotazujeme při každém eventu)
async function _linkSidToLead(sid, leadId) {
  const k = sid + ':' + leadId; if (_sidLinked.has(k)) return;
  const ex = await prisma.compounderEvent.findFirst({ where: { sid, event: 'lead_linked', props: { path: ['lead_id'], equals: leadId } }, select: { id: true } });
  if (!ex) await prisma.compounderEvent.create({ data: { sid, event: 'lead_linked', props: { lead_id: leadId, via: 'link', site: 'laundromats' }, path: '/cesta' } });
  _sidLinked.add(k); if (_sidLinked.size > 20000) _sidLinked.clear();
}
router.post('/track', async (req, res) => {
  try {
    const b = req.body || {};
    if (b && b.event && b.sid) {
      // laundromats.eu posílá t/l z odkazu (SMS / e-mail) → ověř podpis a převeď na lead_id (t/l se neukládají)
      if (b.props && typeof b.props === 'object' && (b.props.t || b.props.l)) {
        const lid = !b.props.lead_id ? _leadFromTL(b.props.t, b.props.l) : null;
        delete b.props.t; delete b.props.l;
        if (lid) b.props.lead_id = lid;
        // Prohlížeč (sid) se jednou poznal přes odkaz → napoj ho na kontakt natrvalo: k leadovi se tím připíšou
        // i dřívější anonymní návštěvy a pozdější návrat bez odkazu (stejný sid). Jednou na dvojici sid+lead.
        if (lid && /^lm-[a-z0-9]{4,60}$/.test(String(b.sid))) _linkSidToLead(String(b.sid), lid).catch(() => {});
      }
      await prisma.compounderEvent.create({
        data: {
          sid: String(b.sid).slice(0, 64),
          event: String(b.event).slice(0, 60),
          props: (b.props && typeof b.props === 'object') ? b.props : undefined,
          path: b.path ? String(b.path).slice(0, 300) : null,
          lang: b.lang ? String(b.lang).slice(0, 10) : null,
          ua: req.headers['user-agent'] ? String(req.headers['user-agent']).slice(0, 1000) : null,
          ip: clientIp(req),
        },
      });
      // Vstup na portál → spusť dosledování (stav) a slevu (discount_until), jednorázově.
      if (b.event === 'portal_view' && b.props && b.props.lead_id) {
        _startFollowUp(Number(b.props.lead_id)).catch(() => {});
      }
    }
  } catch (e) {
    // analytika je best-effort
  }
  res.status(204).end();
});

// ─── VEŘEJNÉ: termíny schůzek + rezervace (pradlomaty.info „cesta k rozhodnutí") ──
// Nejbližší rezervovatelný termín = 2 hodiny od aktuálního času.
const MEETING_MIN_LEAD_MS = 2 * 3600000;
const MEETING_MODE_LABEL = { online: 'Online video hovor', osobne: 'Osobní schůzka', hala: 'Schůzka na hale', hala_cont: 'Schůzka na hale (pokračování)' };
const FINANCING_PATH_LABEL = { vlastni: 'Vlastní kapitál', financovani: 'Financování' };

// GET /api/compounder/meeting-slots — volné budoucí termíny (kapacita > počet rezervací).
router.get('/meeting-slots', async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 45, 1), 120);
    const now = new Date();
    const minStart = new Date(now.getTime() + MEETING_MIN_LEAD_MS);
    const until = new Date(now.getTime() + days * 86400000);
    if (req.query.empty === '1') {
      // Pro schůzku na hale: termín je volný, když v něm nikdo není (zrušené rezervace se nepočítají) — i online termíny
      const sl = await prisma.meetingSlot.findMany({ where: { active: true, starts_at: { gte: minStart, lte: until } }, orderBy: { starts_at: 'asc' }, include: { reservations: { where: { status: { not: 'canceled' } }, select: { id: true } } } });
      return res.json(sl.filter((s) => !s.reservations.length).map((s) => ({ id: s.id, starts_at: s.starts_at, duration_min: s.duration_min, mode: s.mode, remaining: s.capacity })));
    }
    const slots = await prisma.meetingSlot.findMany({
      where: { active: true, starts_at: { gte: minStart, lte: until } },
      orderBy: { starts_at: 'asc' },
      include: { _count: { select: { reservations: true } } },
    });
    const free = slots
      .filter((s) => (s._count.reservations || 0) < s.capacity)
      .map((s) => ({ id: s.id, starts_at: s.starts_at, duration_min: s.duration_min, mode: s.mode,
        remaining: s.capacity - (s._count.reservations || 0) }));
    res.json(free);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/compounder/meeting-reservation?t=<token> — aktivní rezervace leada (aby stránka
// ukázala „máte rezervováno" a nedovolila druhý termín bez vědomé změny).
router.get('/meeting-reservation', async (req, res) => {
  try {
    const leadId = _leadFromTL(req.query.t, req.query.l);
    if (!leadId) return res.json({ ok: true, reservation: null });
    const r = await prisma.meetingReservation.findFirst({
      where: { compounder_lead_id: leadId, status: 'booked', slot: { starts_at: { gte: new Date() } } },
      orderBy: { created_at: 'desc' },
      include: { slot: { select: { starts_at: true, duration_min: true } } },
    });
    if (!r) return res.json({ ok: true, reservation: null });
    res.json({ ok: true, reservation: { id: r.id, starts_at: r.slot.starts_at, duration_min: r.slot.duration_min, mode: r.mode, financing_path: r.financing_path } });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/compounder/meeting-contact?t=<portalToken> — kontakt leada pro předvyplnění rezervace (osobní odkaz ze SMS / e-mailu):
// člověk nemusí zadávat jméno, e-mail ani telefon. Token je podepsaný a patří jen tomuto leadovi.
// Odkaz z funelu (SMS / e-mail přes sledovaný /r/<kód>/schuzka) nese krátký kód `l`, odkaz z portálu token `t`.
const _leadFromTL = (t, l) => (t ? verifyPortalToken(String(t)) : null) || (l ? verifyShortCode(String(l)) : null) || null;
router.get('/meeting-contact', async (req, res) => {
  try {
    const leadId = _leadFromTL(req.query.t, req.query.l);
    if (!leadId) return res.json({ ok: true, contact: null });
    const l = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { name: true, first_name: true, last_name: true, email: true, phone: true } }).catch(() => null);
    if (!l) return res.json({ ok: true, contact: null });
    let first = (l.first_name || '').trim(), last = (l.last_name || '').trim();
    if (!first && !last && l.name) { const p = String(l.name).trim().split(/\s+/); first = p.shift() || ''; last = p.join(' '); }
    res.json({ ok: true, contact: { first_name: first, last_name: last, email: l.email || '', phone: l.phone || '' } });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// Podepsaný odkaz „změna termínu" (z potvrzovacího e-mailu): <id rezervace>.<HMAC>. Nová rezervace s tímto tokenem zruší původní.
const _chgSecret = () => process.env.BS2_SSO_SECRET || require('../config/secrets').jwtSecret();
const meetingChangeToken = (id) => id + '.' + crypto.createHmac('sha256', _chgSecret()).update('mchg:' + id).digest('hex').slice(0, 24);
function verifyMeetingChangeToken(t) {
  const m = /^(\d+)\.([a-f0-9]{24})$/.exec(String(t || '')); if (!m) return null;
  return meetingChangeToken(m[1]) === t ? parseInt(m[1], 10) : null;
}

// Najde kontakt (CompounderLead) podle e-mailu / telefonu, jinak ho založí. Vrací { id, created }.
async function _findOrCreateLeadForMeeting({ name, email, phone, mode, source, createIfMissing = true }) {
  const em = email ? String(email).trim().toLowerCase() : null;
  const ph = phone ? String(phone).trim() : null;
  const or = [];
  if (em) or.push({ email: { equals: em, mode: 'insensitive' } });
  if (ph) or.push({ phone: ph });
  let lead = or.length ? await prisma.compounderLead.findFirst({ where: { OR: or }, select: { id: true }, orderBy: { created_at: 'asc' } }) : null;
  if (lead) return { id: lead.id, created: false };
  if (!createIfMissing) return null;
  lead = await prisma.compounderLead.create({
    data: { name: (name || em || ph || 'Kontakt ze schůzky').slice(0, 255), email: em, phone: ph, source: source || 'meeting_bs2', status: mode === 'online' ? 'schuzka_online' : 'schuzka', role: 'compounder' },
    select: { id: true },
  });
  return { id: lead.id, created: true };
}
// Jednorázové dohnání: dosavadní aktivní rezervace bez kontaktu → založit/spárovat kontakt (idempotentní, best-effort).
setTimeout(async () => {
  try {
    const orphans = await prisma.meetingReservation.findMany({ where: { compounder_lead_id: null, status: 'booked' }, select: { id: true, name: true, email: true, phone: true, mode: true } });
    for (const r of orphans) {
      if (!r.email && !r.phone) continue;
      // Dohánění jen páruje na už existující kontakty — HolyOS neví, kdo je existující podporovatel BS2 (ti se zakládat nemají).
      const f = await _findOrCreateLeadForMeeting({ ...r, source: 'meeting_bs2', createIfMissing: false }).catch(() => null);
      if (f) await prisma.meetingReservation.update({ where: { id: r.id }, data: { compounder_lead_id: f.id } }).catch(() => {});
    }
    if (orphans.length) console.log('[meeting] dohnáno kontaktů k rezervacím:', orphans.length);
  } catch (e) { console.warn('[meeting] backfill:', e.message); }
}, 20000);

// POST /api/compounder/meeting-reservation — rezervace termínu.
// { t?: portalToken (z SMS), slot_id, mode?: online|osobne, path?: vlastni|financovani, name?, email?, phone? }.
// Token spáruje leada. Jeden lead = jeden aktivní termín (nová rezervace nahradí starou).
router.post('/meeting-reservation', async (req, res) => {
  try {
    const b = req.body || {};
    const slotId = parseInt(b.slot_id, 10);
    if (!Number.isInteger(slotId)) return res.status(400).json({ ok: false, error: 'Chybí termín' });
    let leadId = _leadFromTL(b.t, b.l);

    const slot = await prisma.meetingSlot.findUnique({
      where: { id: slotId },
      include: { _count: { select: { reservations: true } } },
    });
    if (!slot || !slot.active) return res.status(404).json({ ok: false, error: 'Termín není dostupný' });
    if (slot.starts_at < new Date()) return res.status(400).json({ ok: false, error: 'Termín už proběhl' });
    if (slot.starts_at.getTime() < Date.now() + MEETING_MIN_LEAD_MS) return res.status(400).json({ ok: false, error: 'Termín je příliš brzy — vyberte prosím čas alespoň 2 hodiny od teď' });
    if ((slot._count.reservations || 0) >= slot.capacity) return res.status(409).json({ ok: false, error: 'Termín je již obsazený' });

    // Údaje: přednostně z leada (znáš ho z reklamy), jinak z formuláře.
    let name = (b.name || '').trim() || null;
    let email = (b.email || '').trim() || null;
    let phone = (b.phone || '').trim() || null;
    if (leadId) {
      const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { name: true, email: true, phone: true } }).catch(() => null);
      if (lead) { name = name || lead.name; email = email || lead.email; phone = phone || lead.phone; }
      // Jeden lead = jedna aktivní rezervace: starší zrušíme (a zapamatujeme, že jde o přesun).
      const canceled = await prisma.meetingReservation.updateMany({ where: { compounder_lead_id: leadId, status: 'booked', OR: [{ mode: null }, { mode: { notIn: ['hala', 'hala_cont'] } }] }, data: { status: 'canceled' } }).catch(() => ({ count: 0 }));
      req._meetingRebooked = !!(canceled && canceled.count);
    }
    if (!leadId && !email && !phone) return res.status(400).json({ ok: false, error: 'Zadejte prosím kontakt (e-mail nebo telefon)' });
    // Forma schůzky (online / osobně) + zvolená cesta pořízení (vlastní kapitál / financování) — musí být před použitím níže.
    const mode = ['online', 'osobne'].includes(String(b.mode || '').trim()) ? String(b.mode).trim() : null; // schůzku na hale domlouvá jen obchodník
    const path = FINANCING_PATH_LABEL[String(b.path || '').trim()] ? String(b.path).trim() : null;
    // Rezervace bez portálového tokenu (např. z Bestseries2 / pradlomaty.info): spáruj s existujícím kontaktem
    // podle e-mailu / telefonu, jinak založ nový — ať se člověk objeví v seznamu kontaktů Compounderu.
    if (!leadId) {
      // Existující podporovatel BS2 (existing_account) → nový kontakt nezakládat; do Compounderu jen noví zájemci z kalendáře.
      const found = await _findOrCreateLeadForMeeting({ name, email, phone, mode, source: String(b.source || 'meeting_bs2').slice(0, 50), createIfMissing: b.existing_account !== true }).catch((e) => { console.warn('[meeting] lead:', e.message); return null; });
      if (found) {
        leadId = found.id;
        const canceled = await prisma.meetingReservation.updateMany({ where: { compounder_lead_id: leadId, status: 'booked', OR: [{ mode: null }, { mode: { notIn: ['hala', 'hala_cont'] } }] }, data: { status: 'canceled' } }).catch(() => ({ count: 0 }));
        req._meetingRebooked = !!(canceled && canceled.count);
      }
    }

    // Anonymní návštěva laundromats.eu (sid) → napoj na kontakt, ať je v jeho aktivitě celá cesta před rezervací
    if (leadId && b.sid && /^lm-[a-z0-9]{4,60}$/.test(String(b.sid))) prisma.compounderEvent.create({ data: { sid: String(b.sid), event: 'lead_linked', props: { lead_id: leadId, via: 'meeting_reservation', site: 'laundromats' }, path: '/cesta/schuzka' } }).catch(() => {});
    // Rezervace z polské stránky: kontakt si zapamatuje jazyk PL (zrušení schůzky, SMS a e-maily pak odejdou polsky)
    if (leadId && /^pl/i.test(String(b.lang || ''))) await prisma.compounderLead.updateMany({ where: { id: leadId, lang: null }, data: { lang: 'pl' } }).catch(() => {});
    // (mode a path jsou deklarované výš — před vyhledáním / založením kontaktu)
    const note = [mode && MEETING_MODE_LABEL[mode], path && FINANCING_PATH_LABEL[path]].filter(Boolean).join(' · ') || null;

    const resv = await prisma.meetingReservation.create({
      data: { slot_id: slotId, compounder_lead_id: leadId || null, name, email, phone, status: 'booked', note, mode, financing_path: path },
      select: { id: true },
    });
    if (leadId) {
      // Stav leada dle formy (existující stavy v HolyOS: schuzka / schuzka_online) + zmapovaná cesta.
      const data = { status: mode === 'online' ? 'schuzka_online' : 'schuzka' };
      if (mode) data.schuzka_mode = mode;
      if (path) data.financing_path = path;
      await prisma.compounderLead.update({ where: { id: leadId }, data }).catch(() => {});
      // Domluvená schůzka přebíjí starší otevřené hovory a dosledování — jinak
      // plánovač dál nutí obchodníka volat někomu, s kým už je schůzka domluvená.
      await _superseduj(leadId);
      // Záchytná stránka funelu může mít nastaveno: po domluvení schůzky přiřadit leada (např. Janu Holému) a odebrat ho obchodníkovi.
      await _applyMeetingOwner(leadId).catch((e) => console.warn('[meeting] přiřazení po schůzce:', e.message));
      // Zaznamenat do cesty zákazníka (timeline u leada).
      try {
        await prisma.compounderEvent.create({ data: { sid: 'server:meeting:' + leadId, event: 'meeting_booked', path: '/schuzka',
          props: { lead_id: leadId, reservation_id: resv.id, starts_at: slot.starts_at, mode, financing_path: path } } });
      } catch (e) { /* timeline je bonus, rezervaci neblokuje */ }
    }
    // Změna termínu z e-mailu: původní rezervaci zrušíme (uvolní se slot) a označíme jako přesun.
    const oldId = verifyMeetingChangeToken(b.change);
    if (oldId && oldId !== resv.id) {
      const c = await prisma.meetingReservation.updateMany({ where: { id: oldId, status: 'booked' }, data: { status: 'canceled' } }).catch(() => ({ count: 0 }));
      if (c && c.count) req._meetingRebooked = true;
    }
    // Potvrzovací SMS zákazníkovi (fire-and-forget) — ať ví, že schůzku bereme vážně.
    if (phone) {
      try {
        // Jazyk SMS: z rezervace (b.lang z polské stránky) nebo z jazyka leada
        let smsPl = /^pl/i.test(String(b.lang || ''));
        if (!smsPl && leadId) { const ll = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { lang: true } }).catch(() => null); smsPl = !!(ll && /^pl/i.test(String(ll.lang || ''))); }
        let smsText;
        if (smsPl) {
          const PLM = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'];
          const PLD = { Sunday: 'niedziela', Monday: 'poniedziałek', Tuesday: 'wtorek', Wednesday: 'środa', Thursday: 'czwartek', Friday: 'piątek', Saturday: 'sobota' };
          const pp = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Prague', weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(slot.starts_at).reduce((a, x) => (a[x.type] = x.value, a), {});
          const whenPl = PLD[pp.weekday] + ' ' + pp.day + ' ' + PLM[(+pp.month) - 1] + ' o ' + pp.hour + ':' + pp.minute;
          smsText = 'Spotkanie potwierdzone: ' + whenPl + '. Będziemy się cieszyć na rozmowę i dobrze się przygotujemy. Rozmowa przez ' + chName + (teamsUrl ? ': ' + teamsUrl : '') + '. Potwierdzenie znajdziesz też w e-mailu. Gdyby coś się zmieniło, odpowiedz na ten e-mail.';
        } else {
          const fmt = new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).formatToParts(slot.starts_at).reduce((a, x) => (a[x.type] = x.value, a), {});
          const when = fmt.weekday + ' ' + fmt.day + '.' + fmt.month + '. v ' + fmt.hour + ':' + fmt.minute;
          const first = require('../services/vocative').vocativeFirstName(name);
          smsText = (first ? first + ', schůzku' : 'Schůzku') + ' máme potvrzenou na ' + when + '. Budeme se na Vás těšit a připravíme se. Potvrzení máte i v e-mailu. Kdyby se cokoli změnilo, odpovězte na něj.';
        }
        require('../services/voice/sms').sendSms(phone, smsText, { context: 'schuzka_potvrzeni', leadId: leadId || undefined })
          .catch((e) => console.warn('[meeting] potvrzovací SMS:', e.message));
      } catch (e) { console.warn('[meeting] potvrzovací SMS init:', e.message); }
    }
    // Velín push + zvonek: vždy Jan a Tomáš Holý + přidělený obchodník (fire-and-forget).
    try {
      require('../services/meeting/notify').notifyMeetingBooked(prisma, {
        leadId: leadId || null, reservationId: resv.id, startsAt: slot.starts_at, mode, financingPath: path, rebooked: !!req._meetingRebooked,
      });
    } catch (e) { console.warn('[meeting-notify] init:', e.message); }
    res.status(201).json({ ok: true, id: resv.id, change_token: meetingChangeToken(resv.id), starts_at: slot.starts_at, duration_min: slot.duration_min, mode, financing_path: path });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/compounder/leads/:id/hall-meeting { slot_id, count: 2|3 } — obchodník domluví zákazníkovi osobní SCHŮZKU NA HALE
// (sraz u Tesca v Rychnově nad Kněžnou, odtud na halu). Je delší než online schůzka → obsadí 2–3 navazující termíny z kalendáře schůzek
// od zvoleného začátku. Hlavní rezervace má mode='hala', navazující termíny mode='hala_cont' (jen blokují kalendář,
// do statistik se nepočítají). Zákazník dostane potvrzení (SMS + e-mail s pozvánkou .ics), kontakt zůstává obchodníkovi.
// Místo setkání (schůzka na hale začíná u Tesca v Rychnově, odtud se jede na halu)
const HALL_ADDRESS = process.env.HALL_ADDRESS || 'Tesco, Štemberkova 1698, 516 01 Rychnov nad Kněžnou';
router.post('/leads/:id/hall-meeting', requireAuth, async (req, res) => {
  try {
    const leadId = parseInt(req.params.id, 10); const slotId = parseInt((req.body || {}).slot_id, 10);
    const count = Math.min(3, Math.max(2, parseInt((req.body || {}).count, 10) || 2));
    if (!Number.isInteger(leadId) || !Number.isInteger(slotId)) return res.status(400).json({ ok: false, error: 'Chybí kontakt nebo termín' });
    const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { id: true, name: true, first_name: true, last_name: true, email: true, phone: true, lang: true, activity_log: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Kontakt nenalezen' });
    if (!lead.email && !lead.phone) return res.status(400).json({ ok: false, error: 'Kontakt nemá e-mail ani telefon — nemáme kam poslat potvrzení.' });
    const first = await prisma.meetingSlot.findUnique({ where: { id: slotId } });
    if (!first || !first.active) return res.status(404).json({ ok: false, error: 'Termín není dostupný' });
    if (first.starts_at.getTime() < Date.now() + MEETING_MIN_LEAD_MS) return res.status(400).json({ ok: false, error: 'Termín je příliš brzy — vyberte čas alespoň 2 hodiny od teď' });
    // Navazující termíny: každý další začíná tam, kde předchozí končí (tolerance 2 min)
    // Navazující = další termín v rozpisu (začíná nejvýš 15 min po konci předchozího); volný = nikdo v něm není (i online termín)
    const cand = await prisma.meetingSlot.findMany({ where: { active: true, starts_at: { gte: first.starts_at, lt: new Date(first.starts_at.getTime() + count * 120 * 60000) } }, orderBy: { starts_at: 'asc' }, include: { reservations: { where: { status: { not: 'canceled' } }, select: { id: true } } } });
    const chain = [];
    for (const sl of cand) {
      if (!chain.length) { if (sl.id !== first.id) continue; }
      else { const prev = chain[chain.length - 1]; const prevEnd = prev.starts_at.getTime() + (prev.duration_min || 17) * 60000; if (sl.starts_at.getTime() < prevEnd - 60000) continue; if (sl.starts_at.getTime() - prevEnd > 15 * 60000) break; }
      if (sl.reservations.length) break;
      chain.push(sl); if (chain.length === count) break;
    }
    if (chain.length < count) return res.status(409).json({ ok: false, error: 'Od tohoto začátku není ' + count + ' volných termínů za sebou. Vyberte jiný začátek nebo kratší délku.' });
    // Předchozí aktivní schůzka na hale tohoto kontaktu = přesun → zrušit (online schůzky se netýká)
    const canceled = await prisma.meetingReservation.updateMany({ where: { compounder_lead_id: leadId, status: 'booked', mode: { in: ['hala', 'hala_cont'] } }, data: { status: 'canceled' } }).catch(() => ({ count: 0 }));
    const who = (req.user && (req.user.display_name || req.user.displayName || req.user.username)) || 'obchodník';
    const bookerId = salesMyPersonId(req);
    const name = String(lead.name || [lead.first_name, lead.last_name].filter(Boolean).join(' ') || lead.email || lead.phone).slice(0, 255);
    const startAt = chain[0].starts_at; const last = chain[chain.length - 1]; const endAt = new Date(last.starts_at.getTime() + (last.duration_min || 17) * 60000);
    const durMin = Math.round((endAt - startAt) / 60000);
    const resv = await prisma.meetingReservation.create({ data: { slot_id: chain[0].id, compounder_lead_id: leadId, name, email: lead.email || null, phone: lead.phone || null, status: 'booked', mode: 'hala',
      note: ('Schůzka na hale (' + durMin + ' min, ' + count + ' termíny) · ' + HALL_ADDRESS + ' · domluvil ' + who).slice(0, 255), booked_by_person_id: bookerId || null }, select: { id: true } });
    for (const sl of chain.slice(1)) {
      await prisma.meetingReservation.create({ data: { slot_id: sl.id, compounder_lead_id: leadId, name, email: lead.email || null, phone: lead.phone || null, status: 'booked', mode: 'hala_cont', note: ('Schůzka na hale — pokračování (rezervace #' + resv.id + ')').slice(0, 255), booked_by_person_id: bookerId || null } });
    }
    const fmtP = (d) => new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
    const hm = (d) => new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit' }).format(d);
    const when = fmtP(startAt) + '–' + hm(endAt);
    try {
      const line = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' · 🏭 Schůzka na hale domluvena (' + who + '): ' + when + ' · ' + HALL_ADDRESS;
      await prisma.compounderLead.update({ where: { id: leadId }, data: { status: 'schuzka', schuzka_mode: 'osobne', activity_log: line + (lead.activity_log ? '\n' + lead.activity_log : '') } });
      await _superseduj(leadId);
    } catch (e) { console.warn('[hall-meeting] lead:', e.message); }
    try { await prisma.compounderEvent.create({ data: { sid: 'server:meeting:' + leadId, event: 'meeting_booked', path: '/schuzka-hala', props: { lead_id: leadId, reservation_id: resv.id, starts_at: startAt, ends_at: endAt, mode: 'hala', slots: count, by: who, by_person_id: bookerId || null } } }); } catch (e) { /* best-effort */ }
    try { require('../services/meeting/notify').notifyMeetingBooked(prisma, { leadId, reservationId: resv.id, startsAt: startAt, mode: 'hala', financingPath: null, rebooked: !!(canceled && canceled.count) }); } catch (e) { console.warn('[hall-meeting] notify:', e.message); }
    // Potvrzení zákazníkovi
    const out = { sms: null, email: null };
    let firstName = ''; try { firstName = require('../services/vocative').vocativeFirstName(name) || ''; } catch (e) { firstName = ''; }
    if (lead.phone) {
      try {
        const smsText = (firstName ? firstName + ', schůzku' : 'Schůzku') + ' u nás na hale máme potvrzenou na ' + when + '. Sraz: ' + HALL_ADDRESS + '. Potvrzení s pozvánkou máte i v e-mailu. Těšíme se na vás.';
        await require('../services/voice/sms').sendSms(lead.phone, smsText, { context: 'schuzka_hala_potvrzeni', leadId });
        out.sms = true;
      } catch (e) { out.sms = false; console.warn('[hall-meeting] SMS:', e.message); }
    }
    if (lead.email) {
      try {
        const icsDt = (x) => x.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
        const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Laundromats//SchuzkaHala//CS', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT', 'UID:schuzka-hala-' + resv.id + '@laundromats.eu', 'DTSTAMP:' + icsDt(new Date()), 'DTSTART:' + icsDt(startAt), 'DTEND:' + icsDt(endAt),
          'SUMMARY:Schůzka na hale – Laundromats', 'LOCATION:' + HALL_ADDRESS.replace(/,/g, '\\,'), 'STATUS:CONFIRMED', 'BEGIN:VALARM', 'TRIGGER:-PT2H', 'ACTION:DISPLAY', 'DESCRIPTION:Schůzka na hale za 2 hodiny', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
        const body = 'Dobrý den' + (firstName ? ' ' + firstName : '') + ',\n\npotvrzujeme vaši schůzku u nás na hale: ' + when + ' (zhruba ' + durMin + ' minut).\n\nMísto setkání: ' + HALL_ADDRESS + ' — sejdeme se u Tesca a odtud pojedeme společně na halu.\n\nUkážeme vám prádlomaty naživo, výrobu a projdeme spolu váš záměr. Pozvánku do kalendáře najdete v příloze.\n\nKdyby se cokoli změnilo, odpovězte prosím na tento e-mail.\n\nS pozdravem';
        const from = (await funnelMailFrom('schuzka').catch(() => null)) || process.env.COMPOUNDER_MAIL_FROM || undefined;
        const r = await require('../services/email').sendMail({ to: lead.email, from, brand: 'pradlomaty', fromName: '💧 PRÁDLOMATY 💧', subject: 'Potvrzení schůzky na hale ' + when, body,
          link: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(HALL_ADDRESS), linkLabel: 'Navigovat na místo setkání',
          attachments: [{ filename: 'schuzka-hala.ics', content: ics, contentType: 'text/calendar; charset=utf-8; method=PUBLISH' }] });
        out.email = !!(r && r.sent);
      } catch (e) { out.email = false; console.warn('[hall-meeting] e-mail:', e.message); }
    }
    res.status(201).json({ ok: true, id: resv.id, starts_at: startAt, ends_at: endAt, when, slots: count, address: HALL_ADDRESS, sms: out.sms, email: out.email, rebooked: !!(canceled && canceled.count) });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/compounder/leads/:id/owner-meeting — obchodník rezervuje zákazníkovi online schůzku s majitelem (aplikace obchodníka).
// { slot_id }. Založí rezervaci (vidět v kalendáři schůzek), nastaví stav leada a pošle zákazníkovi potvrzení (SMS + e-mail s pozvánkou).
router.post('/leads/:id/owner-meeting', requireAuth, async (req, res) => {
  try {
    const leadId = parseInt(req.params.id, 10); const slotId = parseInt((req.body || {}).slot_id, 10);
    const channel = String((req.body || {}).channel || '').toLowerCase();
    if (!Number.isInteger(leadId) || !Number.isInteger(slotId)) return res.status(400).json({ ok: false, error: 'Chybí kontakt nebo termín' });
    if (channel !== 'whatsapp' && channel !== 'teams') return res.status(400).json({ ok: false, error: 'Vyberte, zda schůzka proběhne přes WhatsApp nebo Teams' });
    const chName = channel === 'whatsapp' ? 'WhatsApp' : 'Teams';
    const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { id: true, name: true, first_name: true, last_name: true, email: true, phone: true, lang: true, owner_person_id: true, external_rep_id: true, activity_log: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Kontakt nenalezen' });
    if (!lead.email && !lead.phone) return res.status(400).json({ ok: false, error: 'Kontakt nemá e-mail ani telefon — nemáme kam poslat potvrzení.' });
    const slot = await prisma.meetingSlot.findUnique({ where: { id: slotId }, include: { _count: { select: { reservations: true } } } });
    if (!slot || !slot.active) return res.status(404).json({ ok: false, error: 'Termín není dostupný' });
    if (slot.starts_at.getTime() < Date.now() + MEETING_MIN_LEAD_MS) return res.status(400).json({ ok: false, error: 'Termín je příliš brzy — vyberte čas alespoň 2 hodiny od teď' });
    if ((slot._count.reservations || 0) >= slot.capacity) return res.status(409).json({ ok: false, error: 'Termín je již obsazený' });
    // Jeden kontakt = jedna aktivní rezervace (starší se zruší = přesun)
    const canceled = await prisma.meetingReservation.updateMany({ where: { compounder_lead_id: leadId, status: 'booked', OR: [{ mode: null }, { mode: { notIn: ['hala', 'hala_cont'] } }] }, data: { status: 'canceled' } }).catch(() => ({ count: 0 }));
    const who = (req.user && (req.user.display_name || req.user.displayName || req.user.username)) || 'obchodník';
    const name = String(lead.name || [lead.first_name, lead.last_name].filter(Boolean).join(' ') || lead.email || lead.phone).slice(0, 255);
    const bookerId = salesMyPersonId(req);
    const resv = await prisma.meetingReservation.create({
      data: { slot_id: slotId, compounder_lead_id: leadId, name, email: lead.email || null, phone: lead.phone || null, status: 'booked', note: ('Online video hovor (' + chName + ') · rezervoval obchodník ' + who).slice(0, 255), mode: 'online',
        booked_by_person_id: bookerId || null, previous_owner_person_id: lead.owner_person_id || null },
      select: { id: true },
    });
    await prisma.compounderLead.update({ where: { id: leadId }, data: { status: 'schuzka_online', schuzka_mode: 'online' } }).catch(() => {});
    await _superseduj(leadId);
    // Kontakt přechází k majiteli (Jan Holý) a odebírá se obchodníkovi; vazba „kdo schůzku domluvil" zůstává na rezervaci (booked_by_person_id) + v záznamu aktivit.
    let movedTo = null;
    try {
      const ownerId = await _blacklistOwnerId();
      if (ownerId && !(lead.owner_person_id === ownerId && !lead.external_rep_id)) {
        const nm = async (id) => { if (!id) return 'nikdo'; const p = await prisma.person.findUnique({ where: { id }, select: { first_name: true, last_name: true } }).catch(() => null); return p ? ((p.first_name || '') + ' ' + (p.last_name || '')).trim() : ('#' + id); };
        movedTo = await nm(ownerId);
        const prev = lead.external_rep_id ? 'externí zástupce #' + lead.external_rep_id : await nm(lead.owner_person_id);
        const line = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' · Schůzka s majitelem domluvena (' + who + ') → kontakt přiřazen: ' + movedTo + ' (odebráno: ' + prev + ')';
        await prisma.compounderLead.update({ where: { id: leadId }, data: { owner_person_id: ownerId, external_rep_id: null, activity_log: line + (lead.activity_log ? '\n' + lead.activity_log : '') } });
        console.log('[owner-meeting] lead', leadId, '→ osoba', ownerId, '(domluvil', who + ', dříve', prev + ')');
      }
    } catch (e) { console.warn('[owner-meeting] přesun kontaktu:', e.message); }
    try { await prisma.compounderEvent.create({ data: { sid: 'server:meeting:' + leadId, event: 'meeting_booked', path: '/schuzka', props: { lead_id: leadId, reservation_id: resv.id, starts_at: slot.starts_at, mode: 'online', channel, by: who, by_person_id: bookerId || null, previous_owner_person_id: lead.owner_person_id || null } } }); } catch (e) { /* bonus */ }
    try { require('../services/meeting/notify').notifyMeetingBooked(prisma, { leadId, reservationId: resv.id, startsAt: slot.starts_at, mode: 'online', financingPath: null, rebooked: !!(canceled && canceled.count) }); } catch (e) { console.warn('[meeting-notify] init:', e.message); }

    // Teams: událost v kalendáři majitele (Jan Holý) s Teams odkazem; pozvánka jde zákazníkovi i obchodníkovi, co schůzku domluvil
    let teamsUrl = null; let teamsErr = null; let teamsOrganizer = null;
    if (channel === 'teams') {
      try {
        const graph = require('../services/ms-graph-client');
        if (!(graph.isConfigured && graph.isConfigured())) throw new Error('M365 není nakonfigurováno');
        const ownId = await _blacklistOwnerId();
        const own = ownId ? await prisma.person.findUnique({ where: { id: ownId }, select: { email: true } }) : null;
        if (!own || !own.email) throw new Error('Majitel nemá e-mail (M365 schránku)');
        const booker = bookerId ? await prisma.person.findUnique({ where: { id: bookerId }, select: { email: true } }).catch(() => null) : null;
        const att = [lead.email, booker && booker.email].filter((x) => x && String(x).toLowerCase() !== String(own.email).toLowerCase());
        const endAt = new Date(slot.starts_at.getTime() + (slot.duration_min || 17) * 60000);
        const ev = await graph.createCalendarEvent(own.email, {
          subject: 'Online schůzka – ' + name + ' (Laundromats)',
          body: '<p>Online schůzka s majitelem přes Microsoft Teams.</p><p>Zákazník: ' + String(name).replace(/[<>&]/g, '') + (lead.phone ? ' · ' + lead.phone : '') + (lead.email ? ' · ' + lead.email : '') + '<br>Domluvil: ' + String(who).replace(/[<>&]/g, '') + '</p>',
          start: slot.starts_at, end: endAt, attendees: att, teams: true,
        });
        teamsUrl = (ev && ev.onlineMeeting && ev.onlineMeeting.joinUrl) || null; teamsOrganizer = own.email;
        if (teamsUrl) await prisma.meetingReservation.update({ where: { id: resv.id }, data: { note: ('Online video hovor (Teams) · rezervoval obchodník ' + who + ' · ' + teamsUrl).slice(0, 255) } }).catch(() => {});
      } catch (e) { teamsErr = String((e && e.message) || e).slice(0, 300); console.warn('[owner-meeting] Teams událost:', teamsErr); }
    }

    // Potvrzení zákazníkovi (jazyk dle leada)
    const pl = /^pl/i.test(String(lead.lang || '')); const dt = slot.starts_at; const durMin = slot.duration_min || 17;
    const PLM = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'];
    const PLD = { Sunday: 'niedziela', Monday: 'poniedziałek', Tuesday: 'wtorek', Wednesday: 'środa', Thursday: 'czwartek', Friday: 'piątek', Saturday: 'sobota' };
    const CSM = ['ledna', 'února', 'března', 'dubna', 'května', 'června', 'července', 'srpna', 'září', 'října', 'listopadu', 'prosince'];
    let when;
    if (pl) { const pp = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Prague', weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(dt).reduce((a, x) => (a[x.type] = x.value, a), {}); when = PLD[pp.weekday] + ' ' + pp.day + ' ' + PLM[(+pp.month) - 1] + ' o ' + pp.hour + ':' + pp.minute; }
    else { const p = new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).formatToParts(dt).reduce((a, x) => (a[x.type] = x.value, a), {}); when = p.weekday + ' ' + p.day + '. ' + CSM[(+p.month) - 1] + ' v ' + p.hour + ':' + p.minute; }
    const out = { sms: null, email: null };
    if (lead.phone) {
      try {
        const first = require('../services/vocative').vocativeFirstName(name);
        const smsText = pl ? 'Spotkanie online z właścicielem potwierdzone: ' + when + '. Potwierdzenie znajdziesz też w e-mailu. Gdyby coś się zmieniło, odpowiedz na ten e-mail.'
          : (first ? first + ', online' : 'Online') + ' schůzku s majitelem (' + chName + ') máme potvrzenou na ' + when + (teamsUrl ? '. Odkaz: ' + teamsUrl : '') + '. Potvrzení máte i v e-mailu. Kdyby se cokoli změnilo, odpovězte na něj.';
        await require('../services/voice/sms').sendSms(lead.phone, smsText, { context: 'schuzka_potvrzeni', leadId });
        out.sms = true;
      } catch (e) { out.sms = false; console.warn('[owner-meeting] SMS:', e.message); }
    }
    if (lead.email) {
      try {
        const icsDt = (x) => x.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
        const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Laundromats//Schuzka//CS', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT', 'UID:schuzka-' + resv.id + '@laundromats.eu', 'DTSTAMP:' + icsDt(new Date()), 'DTSTART:' + icsDt(dt), 'DTEND:' + icsDt(new Date(dt.getTime() + durMin * 60000)),
          'SUMMARY:' + (pl ? 'Spotkanie online z właścicielem – Laundromats' : 'Online schůzka s majitelem – Laundromats'), 'STATUS:CONFIRMED', 'BEGIN:VALARM', 'TRIGGER:-PT1H', 'ACTION:DISPLAY', 'DESCRIPTION:' + (pl ? 'Spotkanie za godzinę' : 'Schůzka za hodinu'), 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
        const base = String(process.env.LM_URL || 'https://www.laundromats.eu').replace(/\/$/, '');
        const body = pl
          ? 'Dzień dobry,\n\npotwierdzamy Twoje spotkanie online z właścicielem: ' + when + '. Potrwa około ' + durMin + ' minut. ' + (channel === 'whatsapp' ? 'Zadzwonimy do Ciebie przez WhatsApp (wideorozmowa) na ten numer telefonu.' : (teamsUrl ? 'Dołącz do spotkania w Microsoft Teams: ' + teamsUrl : 'Link do spotkania w Microsoft Teams wyślemy przed spotkaniem.')) + '\n\nZaproszenie do kalendarza znajdziesz w załączniku. Gdyby termin Ci nie odpowiadał, możesz go zmienić jednym kliknięciem za pomocą przycisku poniżej.\n\nLaundromats.eu'
          : 'Dobrý den,\n\npotvrzujeme vaši online schůzku s majitelem: ' + when + '. Potrvá zhruba ' + durMin + ' minut. ' + (channel === 'whatsapp' ? 'Zavoláme vám přes WhatsApp (videohovor) na vaše telefonní číslo.' : (teamsUrl ? 'Připojit se můžete přes Microsoft Teams: ' + teamsUrl : 'Odkaz na schůzku v Microsoft Teams vám pošleme před schůzkou.')) + '\n\nPozvánku do kalendáře najdete v příloze tohoto e-mailu. Kdyby vám termín nevyhovoval, můžete ho jedním kliknutím změnit tlačítkem níže.\n\nLaundromats.eu';
        const from = (await funnelMailFrom('schuzka', pl ? 'pl' : undefined).catch(() => null)) || process.env.COMPOUNDER_MAIL_FROM || undefined;
        const r = await require('../services/email').sendMail({ to: lead.email, from, brand: 'pradlomaty', fromName: '💧 PRÁDLOMATY 💧', subject: (pl ? 'Potwierdzenie spotkania ' : 'Potvrzení schůzky ') + when, body,
          link: base + (pl ? '/cesta/pl/schuzka' : '/cesta/schuzka') + '?zmena=' + encodeURIComponent(meetingChangeToken(resv.id)), linkLabel: pl ? 'Zmień termin' : 'Změnit termín',
          attachments: teamsUrl ? undefined : [{ filename: 'schuzka.ics', content: ics, contentType: 'text/calendar; charset=utf-8; method=PUBLISH' }] });
        out.email = !!(r && r.sent);
      } catch (e) { out.email = false; console.warn('[owner-meeting] e-mail:', e.message); }
    }
    res.status(201).json({ ok: true, id: resv.id, channel, teams_url: teamsUrl, teams_error: teamsErr, starts_at: slot.starts_at, when, sms: out.sms, email: out.email, moved_to: movedTo, rebooked: !!(canceled && canceled.count) });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// ── Nastavení aplikace obchodníka: které bloky / tlačítka u kontaktu jsou ve výchozím stavu vidět ──
// key = hodnota data-obk v modules/obchodnik/index.html; hidden = výchozí schováno.
const OB_UI_BUTTONS = [
  { key: 'call_main', group: 'Rychlé akce', label: '📞 Volat (velké zelené tlačítko nahoře)' },
  { key: 'owner_meeting', group: 'Rychlé akce', label: '👔 Online schůzka s majitelem (velké tlačítko, druhé v pořadí)' },
  { key: 'only_polish', group: 'Rychlé akce', label: '🇵🇱 Umí jen polsky (příznak kontaktu)' },
  { key: 'contact_actions', group: 'Rychlé akce', label: '💬 WhatsApp · 📩 SMS · ✉️ E-mail (řádek ikon)' },
  { key: 'economy_link', group: 'Rychlé akce', label: '📊 Odeslat odkaz na Ekonomiku (WhatsApp · SMS · E-mail) — vidí jen Jan a Tomáš Holý' },
  { key: 'aispec', group: 'Rychlé akce', label: '💬 Odeslat SMS s odkazem na specialistu + 🧠 Vyhodnotit chat', hidden: true },
  { key: 'hot', group: 'Rychlé akce', label: '⭐ Označit jako zajímavý kontakt' },
  { key: 'meeting', group: 'Schůzky a hovory', label: '📅 Naplánovat schůzku' },
  { key: 'call_plan', group: 'Schůzky a hovory', label: '📞 Naplánovat hovor' },
  { key: 'promise', group: 'Schůzky a hovory', label: '✅ Slíbený krok (co jsi slíbil + termín)' },
  { key: 'called', group: 'Schůzky a hovory', label: '📵 Box „Ještě jsi nevolal / Mluvil jsi s ním" (Zavolat teď, Už jsem mluvil)' },
  { key: 'order', group: 'Obchod', label: '🧾 Nová objednávka (průvodce)' },
  { key: 'leasing', group: 'Obchod', label: '🏦 Poslat kontakt leasingové společnosti' },
  { key: 'discount', group: 'Obchod', label: '🏷️ Sleva (stav + tlačítka)' },
  { key: 'offer', group: 'Obchod', label: '👁️ Nabídka lokalit (zobrazit / přidat individuální)' },
  { key: 'save_contact', group: 'Kontakt', label: '💾 Uložit kontakt do telefonu' },
  { key: 'status', group: 'Kontakt', label: '🏷️ Stav kontaktu (výběr)' },
  { key: 'portal_access', group: 'Portál', label: '✉️ Odeslat přístup e-mailem · 🟢 WhatsApp · 📩 SMS · 🔗 Kopírovat odkaz' },
  { key: 'portal_sections', group: 'Portál', label: '⚙️ Verze portálu, viditelné sekce a vzory smluv' },
  { key: 'activity', group: 'Záznamy', label: '📝 Zaznamenat aktivitu (diktování, hovor, historie)' },
  { key: 'notes', group: 'Záznamy', label: '🗒️ Poznámky' },
  { key: 'journey', group: 'Záznamy', label: '🧭 Cesta zákazníka / analytika' },
  { key: 'reservations', group: 'Záznamy', label: '📋 Rezervace lokalit' },
  { key: 'ai_eval', group: 'Záznamy', label: '🤖 AI vyhodnocení kontaktu' },
];
const OB_UI_KEY = 'obchodnik.ui_hidden';
async function _obUiHidden() {
  const v = await getSetting(OB_UI_KEY, { type: 'json', defaultValue: null }).catch(() => null);
  return Array.isArray(v) ? v.map(String) : OB_UI_BUTTONS.filter((b) => b.hidden).map((b) => b.key);
}
// GET /api/compounder/obchodnik-ui — seznam bloků + které jsou schované (čte aplikace obchodníka i nastavení)
router.get('/obchodnik-ui', requireAuth, async (req, res) => {
  try { res.json({ ok: true, buttons: OB_UI_BUTTONS.map((b) => ({ key: b.key, group: b.group, label: b.label, default_hidden: !!b.hidden })), hidden: await _obUiHidden() }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
// PUT /api/compounder/obchodnik-ui { hidden: [klíče] } — jen admin
router.put('/obchodnik-ui', requireAuth, async (req, res) => {
  try {
    const u = req.user || {}; if (!(u.isSuperAdmin || u.role === 'admin')) return res.status(403).json({ ok: false, error: 'Jen administrátor.' });
    const valid = new Set(OB_UI_BUTTONS.map((b) => b.key));
    const hidden = (Array.isArray((req.body || {}).hidden) ? req.body.hidden : []).map(String).filter((k) => valid.has(k));
    await setSetting(OB_UI_KEY, hidden, { type: 'json', description: 'Aplikace obchodníka – schované bloky u kontaktu', scope: 'compounder', userId: u.id });
    res.json({ ok: true, hidden });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ── Denní vyhodnocení schůzek domluvených obchodníky (tabulka den × obchodník, úspěšnost, cíl) ──
router.get('/owner-meetings/daily', requireAuth, async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 14, 1), 90);
    const report_hour = Number(await getSetting('obchodnik.report_hour', { type: 'number', defaultValue: 18 }).catch(() => 18)) || 18;
    res.json(Object.assign({ ok: true, report_hour }, await require('../services/meeting/owner-stats').compute(prisma, days)));
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
// PUT { target?, report_hour? } — jen admin
router.put('/owner-meetings/settings', requireAuth, async (req, res) => {
  try {
    const u = req.user || {}; if (!(u.isSuperAdmin || u.role === 'admin')) return res.status(403).json({ ok: false, error: 'Jen administrátor.' });
    const b = req.body || {};
    if (b.target !== undefined) await require('../services/meeting/owner-stats').setTarget(b.target);
    if (b.report_hour !== undefined) { const h = Math.max(0, Math.min(23, parseInt(b.report_hour, 10) || 18)); await setSetting('obchodnik.report_hour', h, { type: 'number', description: 'Hodina denního reportu schůzek obchodníků (Europe/Prague)', scope: 'compounder', userId: u.id }); }
    const hour = Number(await getSetting('obchodnik.report_hour', { type: 'number', defaultValue: 18 }).catch(() => 18)) || 18;
    res.json({ ok: true, target: await require('../services/meeting/owner-stats').getTarget(), report_hour: hour });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
// POST — okamžitě pošle dnešní report do Velína (test, jen admin)
router.post('/owner-meetings/report-now', requireAuth, async (req, res) => {
  try {
    const u = req.user || {}; if (!(u.isSuperAdmin || u.role === 'admin')) return res.status(403).json({ ok: false, error: 'Jen administrátor.' });
    const r = await require('../services/meeting/owner-daily-report').sendReport();
    res.json({ ok: true, title: r.title, body: r.body });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/compounder/owner-meetings/stats?days=90 — vyhodnocení: kolik schůzek s majitelem který obchodník domluvil
// (z rezervací s booked_by_person_id; nezrušené / proběhlé). Vrací i seznam rezervací s kontaktem.
router.get('/owner-meetings/stats', requireAuth, async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 90, 1), 730);
    const since = new Date(Date.now() - days * 86400000);
    const rows = await prisma.meetingReservation.findMany({
      where: { booked_by_person_id: { not: null }, created_at: { gte: since }, OR: [{ mode: null }, { mode: { notIn: ['hala', 'hala_cont'] } }] },
      orderBy: { created_at: 'desc' },
      select: { id: true, name: true, compounder_lead_id: true, status: true, created_at: true, booked_by_person_id: true, previous_owner_person_id: true, slot: { select: { starts_at: true } } },
    });
    const ids = Array.from(new Set(rows.map((r) => r.booked_by_person_id)));
    const ppl = ids.length ? await prisma.person.findMany({ where: { id: { in: ids } }, select: { id: true, first_name: true, last_name: true } }) : [];
    const pn = {}; ppl.forEach((p) => { pn[p.id] = ((p.first_name || '') + ' ' + (p.last_name || '')).trim(); });
    const by = {};
    rows.forEach((r) => { const k = r.booked_by_person_id; const o = by[k] || (by[k] = { person_id: k, name: pn[k] || ('#' + k), booked: 0, canceled: 0, done: 0 }); if (r.status === 'canceled') o.canceled++; else { o.booked++; if (r.status === 'done') o.done++; } });
    res.json({ ok: true, days, per_person: Object.values(by).sort((a, b) => b.booked - a.booked),
      reservations: rows.map((r) => ({ id: r.id, name: r.name, lead_id: r.compounder_lead_id, status: r.status, booked_at: r.created_at, meeting_at: r.slot && r.slot.starts_at, booked_by: pn[r.booked_by_person_id] || null, previous_owner_person_id: r.previous_owner_person_id })) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ─── ADMIN: správa termínů (Prodejní objednávky) ────────────────────────────
router.get('/admin/meeting-slots', requireAuth, async (req, res) => {
  try {
    const slots = await prisma.meetingSlot.findMany({
      orderBy: { starts_at: 'asc' },
      include: { reservations: { orderBy: { created_at: 'asc' }, select: { id: true, name: true, email: true, phone: true, status: true, compounder_lead_id: true, created_at: true, note: true, mode: true, financing_path: true } } },
    });
    res.json(slots.map((s) => ({ ...s, booked: s.reservations.filter((r) => r.status === 'booked').length })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/admin/meeting-slots', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    // Hromadné zakládání: přijmi buď jeden termín, nebo pole `slots`.
    const items = Array.isArray(b.slots) ? b.slots : [b];
    const personId = (req.user && req.user.person_id) || (req.user && req.user.id) || null;
    const created = [];
    for (const it of items) {
      if (!it || !it.starts_at) continue;
      const d = new Date(it.starts_at);
      if (isNaN(d)) continue;
      const s = await prisma.meetingSlot.create({
        data: {
          starts_at: d,
          duration_min: parseInt(it.duration_min, 10) || 17,
          capacity: parseInt(it.capacity, 10) || 1,
          mode: it.mode ? String(it.mode).slice(0, 20) : null,
          note: it.note ? String(it.note) : null,
          active: it.active === false ? false : true,
          created_by_person_id: personId,
        },
        select: { id: true },
      });
      created.push(s.id);
    }
    res.status(201).json({ ok: true, created });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

router.patch('/admin/meeting-slots/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const b = req.body || {};
    const data = {};
    if (b.starts_at) { const d = new Date(b.starts_at); if (!isNaN(d)) data.starts_at = d; }
    if (b.duration_min != null) data.duration_min = parseInt(b.duration_min, 10) || 17;
    if (b.capacity != null) data.capacity = parseInt(b.capacity, 10) || 1;
    if (b.mode !== undefined) data.mode = b.mode ? String(b.mode).slice(0, 20) : null;
    if (b.note !== undefined) data.note = b.note ? String(b.note) : null;
    if (b.active !== undefined) data.active = !!b.active;
    await prisma.meetingSlot.update({ where: { id }, data });
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

router.delete('/admin/meeting-slots/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await prisma.meetingSlot.delete({ where: { id } });
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// Zrušit konkrétní rezervaci (admin).
// GET /api/compounder/leads/:id/meeting — domluvená schůzka leada (forma + cesta) pro detail v HolyOS.
router.get('/leads/:id/meeting', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const list = await prisma.meetingReservation.findMany({
      where: { compounder_lead_id: id },
      orderBy: { created_at: 'desc' },
      take: 5,
      include: { slot: { select: { starts_at: true, duration_min: true } } },
    });
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { schuzka_mode: true, financing_path: true, schuzka_sms_sent_at: true, schuzka_opened_at: true } }).catch(() => null);
    res.json({
      lead: lead || null,
      reservations: list.map((r) => ({ id: r.id, status: r.status, starts_at: r.slot.starts_at, duration_min: r.slot.duration_min,
        mode: r.mode, mode_label: MEETING_MODE_LABEL[r.mode] || null,
        financing_path: r.financing_path, financing_label: FINANCING_PATH_LABEL[r.financing_path] || null,
        note: r.note, created_at: r.created_at })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/admin/meeting-reservations/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const status = (req.body && req.body.status) ? String(req.body.status).slice(0, 20) : 'canceled';
    const prevRes = await prisma.meetingReservation.findUnique({ where: { id }, select: { status: true } }).catch(() => null);
    await prisma.meetingReservation.update({ where: { id }, data: { status } });
    if (status === 'canceled' && prevRes && prevRes.status !== 'canceled') require('../services/meeting/notify').notifyMeetingCanceled(prisma, id, { by: req.user && (req.user.display_name || req.user.displayName || req.user.username) }).catch(() => {});
    // „Nedorazil" → za 20 min odejde e-mail s odkazem na nový termín (pokud se stav mezitím nezmění); jiný stav čekající e-mail zruší
    try {
      const w = require('../services/meeting/reminder-worker');
      if (status === 'no_show') await w.markNoShow(id); else await w.clearNoShow(id);
    } catch (e) { console.warn('[meeting-noshow] plánování:', e.message); }
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// Vstup leada na portál spustí „dosledování": přepne stav (jen z rané fáze) a nastaví konec
// slevy (discount_until = teď + validDays z Compounding nastavení), pokud ještě není nastaven.
async function _startFollowUp(leadId) {
  if (!Number.isInteger(leadId)) return;
  const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { id: true, status: true, discount_until: true } }).catch(() => null);
  if (!lead) return;
  const data = {};
  if (!lead.discount_until) {
    const cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT }).catch(() => null)) || {};
    const validDays = (cs.discount && Number.isFinite(cs.discount.validDays)) ? cs.discount.validDays : 7;
    data.discount_until = new Date(Date.now() + validDays * 86400000);
  }
  const EARLY = ['new', 'nedovolano', 'volat_pristi', 'contacted', 'access_sent', 'qualified'];
  if (EARLY.indexOf(lead.status) >= 0) data.status = 'dosledovani';
  if (Object.keys(data).length) {
    await prisma.compounderLead.update({ where: { id: leadId }, data }).catch(() => {});
  }
}

// GET /api/compounder/lokality-analytics?days=30 — návštěvnost webu Lokality (events lok_*).
router.get('/lokality-analytics', requireAuth, async (req, res, next) => {
  try {
    const raw = String(req.query.days || '30');
    let days, since;
    if (raw === 'today') {
      const t = new Date(); t.setHours(0, 0, 0, 0);
      since = t; days = 1;
    } else {
      days = Math.min(Math.max(parseInt(raw, 10) || 30, 1), 365);
      since = new Date(Date.now() - days * 86400000);
    }
    const evs = await prisma.compounderEvent.findMany({
      where: { event: { startsWith: 'lok_' }, created_at: { gte: since } },
      select: { sid: true, event: true, props: true, created_at: true },
      take: 50000,
    });
    const viewSids = new Set(), onlineSids = new Set();
    let views = 0, clicks = 0, submits = 0;
    const bySource = {}, byLabel = {}, byDay = {}, byRegion = {};
    const REGION = { Europe: 'Evropa', America: 'Amerika', Asia: 'Asie', Africa: 'Afrika', Australia: 'Austrálie', Pacific: 'Pacifik', Atlantic: 'Atlantik', Indian: 'Indický oceán', Antarctica: 'Antarktida' };
    // Časové pásmo → země (Czech). Město bereme z části za '/'. Neúplné, ale bez externí geolokace.
    const TZ_COUNTRY = { 'Europe/Prague': 'Česko', 'Europe/Bratislava': 'Slovensko', 'Europe/Berlin': 'Německo', 'Europe/Vienna': 'Rakousko', 'Europe/Warsaw': 'Polsko', 'Europe/Budapest': 'Maďarsko', 'Europe/Paris': 'Francie', 'Europe/Madrid': 'Španělsko', 'Europe/Rome': 'Itálie', 'Europe/Amsterdam': 'Nizozemsko', 'Europe/Brussels': 'Belgie', 'Europe/Zurich': 'Švýcarsko', 'Europe/London': 'Velká Británie', 'Europe/Dublin': 'Irsko', 'Europe/Lisbon': 'Portugalsko', 'Europe/Copenhagen': 'Dánsko', 'Europe/Stockholm': 'Švédsko', 'Europe/Oslo': 'Norsko', 'Europe/Helsinki': 'Finsko', 'Europe/Athens': 'Řecko', 'Europe/Bucharest': 'Rumunsko', 'Europe/Sofia': 'Bulharsko', 'Europe/Zagreb': 'Chorvatsko', 'Europe/Ljubljana': 'Slovinsko', 'Europe/Kiev': 'Ukrajina', 'Europe/Kyiv': 'Ukrajina', 'Europe/Moscow': 'Rusko', 'Europe/Istanbul': 'Turecko', 'America/New_York': 'USA', 'America/Chicago': 'USA', 'America/Denver': 'USA', 'America/Los_Angeles': 'USA', 'America/Toronto': 'Kanada', 'America/Sao_Paulo': 'Brazílie', 'Asia/Dubai': 'SAE', 'Asia/Tokyo': 'Japonsko', 'Asia/Shanghai': 'Čína', 'Australia/Sydney': 'Austrálie' };
    const nowMs = Date.now();
    evs.forEach((e) => {
      const p = e.props || {};
      if (nowMs - e.created_at.getTime() <= 90000) onlineSids.add(e.sid); // aktivní za posledních 90 s
      if (e.event === 'lok_view') {
        views++; viewSids.add(e.sid);
        const s = (p.utm_source ? String(p.utm_source) : (p.ref ? 'referral' : 'přímý')).slice(0, 40);
        bySource[s] = (bySource[s] || 0) + 1;
        const d = e.created_at.toISOString().slice(0, 10); byDay[d] = (byDay[d] || 0) + 1;
        const tz = p.tz ? String(p.tz) : '';
        let geo = 'Neznámé';
        if (tz) {
          const parts = tz.split('/');
          const city = (parts[parts.length - 1] || '').replace(/_/g, ' ');
          const country = TZ_COUNTRY[tz] || REGION[parts[0]] || parts[0];
          geo = city ? (country + ' · ' + city) : country;
        }
        byRegion[geo] = (byRegion[geo] || 0) + 1;
      } else if (e.event === 'lok_click') {
        clicks++; const l = (p.label ? String(p.label) : '').slice(0, 40); if (l) byLabel[l] = (byLabel[l] || 0) + 1;
      }
    });
    // Odeslané nabídky = REÁLNĚ uložené nabídky z veřejného webu (Site.public_source), ne klik-eventy.
    // Vyloučíme vlastní/testovací e-maily (@bestseries.cz/.cash/.global).
    try {
      const sub = await prisma.site.findMany({
        where: { public_source: { not: null }, created_at: { gte: since } },
        select: { owner_email: true },
      });
      submits = sub.filter((s) => !/@bestseries\.(cz|cash|global)/i.test(String(s.owner_email || ''))).length;
    } catch (e) { submits = 0; }
    const uniqueVisitors = viewSids.size;
    const topSources = Object.entries(bySource).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => ({ source: k, count: v }));
    const topClicks = Object.entries(byLabel).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => ({ label: k, count: v }));
    const daily = [];
    for (let i = days - 1; i >= 0; i--) { const dt = new Date(Date.now() - i * 86400000); const d = dt.toISOString().slice(0, 10); daily.push({ date: d, label: dt.getDate() + '.' + (dt.getMonth() + 1) + '.', count: byDay[d] || 0 }); }
    const conversionPct = uniqueVisitors > 0 ? Math.round((submits / uniqueVisitors) * 1000) / 10 : 0;
    const topRegions = Object.entries(byRegion).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => ({ region: k, count: v }));
    res.json({ days, views, uniqueVisitors, clicks, submits, conversionPct, onlineNow: onlineSids.size, topSources, topClicks, topRegions, daily });
  } catch (err) { next(err); }
});

// POST /api/compounder/lokality-ai — AI vyhodnocení návštěvnosti + návrhy na vyšší konverzi.
router.post('/lokality-ai', requireAuth, async (req, res, next) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'AI není nakonfigurováno (chybí ANTHROPIC_API_KEY).' });
    const stats = (req.body && req.body.analytics) || {};
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const model = process.env.COMPOUNDER_LOCATION_MODEL || 'claude-sonnet-4-6';
    const sys = 'Jsi konverzní analytik landing page. Web bestseries.global láká majitele míst/pozemků, aby nabídli místo pro samoobslužný prádlomat (platíme nájem nebo místo odkoupíme, o provoz/servis se staráme my). Cíl konverze = odeslání formuláře „Nabídnout místo". Dostaneš statistiky návštěvnosti (views, uniqueVisitors, clicks, submits, conversionPct, topSources = zdroje/UTM, topClicks = na co lidé klikají, denní řada) a strukturu stránky. Vyhodnoť, co brání vyšší konverzi, a navrhni KONKRÉTNÍ úpravy (nadpisy, CTA, formulář, důvěra/sociální důkaz, rychlost, cílení návštěvnosti). Odpověz POUZE platným JSON bez markdownu: {"summary":"<2-4 věty>","conversionRating":"<slovně: slabá/průměrná/dobrá>","insights":[{"label":"<krátce>","detail":"<1-2 věty>"}],"actions":["<konkrétní úprava od nejvíc dopadové>", "..."]}. Piš česky.';
    const pageInfo = 'Stránka: nadpis „Máte volných pár metrů? Nabídněte místo pro prádlomat." · CTA „Nabídnout místo na mapě" a „Jak to funguje" · formulář (adresa na mapě, telefon/e-mail, vlastnictví místa, přípojky: elektřina/voda/kanalizace/parkoviště) · nabízíme nájem nebo odkup, provoz řešíme my. Prádlomat = samoobslužná prádelna 6,4 m².';
    const usr = 'Statistiky (JSON):\n' + JSON.stringify(stats) + '\n\nStruktura stránky:\n' + pageInfo;
    const msg = await client.messages.create({ model, max_tokens: 1000, system: sys, messages: [{ role: 'user', content: usr }] });
    let text = (msg && msg.content && msg.content[0] && msg.content[0].text) || '';
    text = text.replace(/^```(json)?/i, '').replace(/```\s*$/, '').trim();
    let j; try { j = JSON.parse(text); } catch (e) { return res.json({ ok: true, summary: text.slice(0, 1200), insights: [], actions: [] }); }
    res.json({
      ok: true,
      summary: String(j.summary || '').slice(0, 1200),
      conversionRating: String(j.conversionRating || '').slice(0, 40),
      insights: Array.isArray(j.insights) ? j.insights.slice(0, 8).map((x) => ({ label: String(x.label || '').slice(0, 80), detail: String(x.detail || '').slice(0, 300) })) : [],
      actions: Array.isArray(j.actions) ? j.actions.slice(0, 10).map((a) => String(a).slice(0, 300)) : [],
    });
  } catch (err) { next(err); }
});

// POST /api/compounder/lokality-persona — AI vytvoří obraz ideálního zákazníka z nabídek + návštěvnosti.
router.post('/lokality-persona', requireAuth, async (req, res, next) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'AI není nakonfigurováno (chybí ANTHROPIC_API_KEY).' });
    const analytics = (req.body && req.body.analytics) || {};
    let sites = [];
    try {
      sites = await prisma.site.findMany({
        orderBy: { id: 'desc' }, take: 150,
        select: { site_type: true, status: true, city: true, country: true, area_m2: true, water_supply: true, sewage: true, parking: true, score: true, rent_monthly: true, purchase_price: true },
      });
    } catch (e) { sites = []; }
    const n = sites.length;
    const by = (f) => { const m = {}; sites.forEach((s) => { const k = (s[f] != null && s[f] !== '') ? String(s[f]) : '—'; m[k] = (m[k] || 0) + 1; }); return m; };
    const pct = (pred) => n ? Math.round(sites.filter(pred).length / n * 100) : 0;
    const facts = {
      offers_total: n,
      by_type: by('site_type'), by_country: by('country'), by_status: by('status'),
      pct_parking: pct((s) => s.parking === true), pct_water: pct((s) => s.water_supply === true), pct_sewage: pct((s) => s.sewage === true),
      avg_area_m2: n ? Math.round(sites.reduce((a, s) => a + (Number(s.area_m2) || 0), 0) / n) : null,
      analytics: { views: analytics.views, unique: analytics.uniqueVisitors, submits: analytics.submits, conversionPct: analytics.conversionPct, topSources: analytics.topSources, topRegions: analytics.topRegions, topClicks: analytics.topClicks },
    };
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const model = process.env.COMPOUNDER_LOCATION_MODEL || 'claude-sonnet-4-6';
    const sys = 'Jsi marketingový stratég. Best Series shání přes web bestseries.global majitele míst/pozemků, kteří nabídnou místo pro samoobslužný prádlomat (6,4 m²) — Best Series platí nájem nebo místo odkoupí a o provoz se stará. Cíl: definuj OBRAZ IDEÁLNÍHO ZÁKAZNÍKA (persona toho, kdo nabídne dobré místo a snadno konvertuje), aby na něj šla cílit reklama. Vyjdi z dat: reálné nabídky (typy nájem/odkup, země, přípojky, plocha, stavy) a návštěvnost (zdroje, regiony, prokliky). Když je dat málo, dopň odborným odhadem podle byznysu a označ to. Odpověz POUZE platným JSON bez markdownu: {"persona_name":"<výstižný název, např. Majitel parkoviště u supermarketu>","summary":"<2-4 věty kdo to je>","demographics":["<bod>"],"motivations":["<co ho motivuje>"],"ideal_place":["<jaké místo nabízí>"],"where_to_reach":["<kde ho hledat / kanály / cílení reklamy>"],"messaging":["<jak ho oslovit, jaké argumenty>"],"red_flags":["<koho spíš nechceme / co nefunguje>"]}. Buď konkrétní a použitelné pro nastavení reklamy. Piš česky.';
    const usr = 'Data (JSON):\n' + JSON.stringify(facts);
    const msg = await client.messages.create({ model, max_tokens: 1100, system: sys, messages: [{ role: 'user', content: usr }] });
    let text = (msg && msg.content && msg.content[0] && msg.content[0].text) || '';
    text = text.replace(/^```(json)?/i, '').replace(/```\s*$/, '').trim();
    let j; try { j = JSON.parse(text); } catch (e) { return res.json({ ok: true, persona_name: '', summary: text.slice(0, 1200) }); }
    const arr = (x) => Array.isArray(x) ? x.slice(0, 8).map((v) => String(v).slice(0, 200)) : [];
    res.json({ ok: true, persona_name: String(j.persona_name || '').slice(0, 120), summary: String(j.summary || '').slice(0, 1200), demographics: arr(j.demographics), motivations: arr(j.motivations), ideal_place: arr(j.ideal_place), where_to_reach: arr(j.where_to_reach), messaging: arr(j.messaging), red_flags: arr(j.red_flags) });
  } catch (err) { next(err); }
});

// ─── VEŘEJNÉ: aktuální kurzy (ČNB) pro přepočet měny v modelech ──────────────
// GET /api/compounder/fx-rates → { rates: { EUR, USD, GBP } } (CZK za 1 jednotku)
router.get('/fx-rates', async (req, res) => {
  try {
    const rates = await fxRatesCzk();
    res.json({ ok: true, rates });
  } catch (e) {
    res.json({ ok: false, rates: { EUR: 25, USD: 23, GBP: 29 } });
  }
});

// ─── VEŘEJNÉ: reakce na push notifikaci ─────────────────────────────────────
// Service worker hlásí open/dismiss/akci. id = "<lead_id>.<nonce>" → svážeme s leadem.
router.post('/push-reaction', async (req, res) => {
  try {
    const b = req.body || {};
    const id = String(b.id || '');
    const leadId = Number(id.split('.')[0]) || null;
    await prisma.compounderEvent.create({
      data: {
        sid: 'push' + (leadId ? ':' + leadId : ''),
        event: 'push_reaction',
        props: { action: b.action || 'open', push_id: id, lead_id: leadId || undefined },
        ip: clientIp(req),
      },
    });
  } catch (e) { /* best-effort */ }
  res.status(204).end();
});

// ─── PUSH: VAPID public key (veřejné) ───────────────────────────────────────
router.get('/push/key', (req, res) => {
  res.json({ key: process.env.VAPID_PUBLIC_KEY || null });
});

// ─── PUSH: uložení odběru (veřejné). t = portal token → svázání s leadem ─────
router.post('/push/subscribe', async (req, res, next) => {
  try {
    const b = req.body || {};
    const sub = b.subscription || {};
    if (!sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
      return res.status(400).json({ error: 'Neplatná subscription' });
    }
    const leadId = b.t ? verifyPortalToken(String(b.t)) : null;
    const endpoint = String(sub.endpoint).slice(0, 500);
    const data = {
      p256dh: String(sub.keys.p256dh).slice(0, 255),
      auth: String(sub.keys.auth).slice(0, 255),
      lead_id: leadId || null,
      sid: b.sid ? String(b.sid).slice(0, 64) : null,
      lang: b.lang ? String(b.lang).slice(0, 10) : null,
      ua: req.headers['user-agent'] ? String(req.headers['user-agent']).slice(0, 1000) : null,
    };
    await prisma.compounderPushSub.upsert({
      where: { endpoint },
      update: data,
      create: Object.assign({ endpoint }, data),
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ─── PUSH: odeslání (admin). { leadId? | broadcast:true, title, body, url? } ──
router.post('/push/send', requireAuth, async (req, res, next) => {
  try {
    const { leadId, broadcast, title, body, url } = req.body || {};
    if (!title) return res.status(400).json({ error: 'Chybí titulek' });
    if (!leadId && !broadcast) return res.status(400).json({ error: 'Zadej leadId nebo broadcast=true' });
    const r = await sendCompounderPush({ leadId: leadId ? Number(leadId) : null, title, body, url });
    res.json(r);
  } catch (err) { next(err); }
});

// ─── VEŘEJNÉ: Compounder Portal — validace magic-link tokenu ─────────────────
// Odemykatelné skupiny sekcí portálu. Úvodní "filozofie" je vždy viditelná (mimo tento seznam).
// null/prázdné = nic odemčeno → lead vidí jen úvodní stránku s filozofií.
const SECTION_GROUPS = ['ekonomika', 'nabidka', 'distributor'];

// Aktuální lidské názvy sekcí webu compounder.world + Portalu (klíč eventu → název).
// Používá se pro AI vyhodnocení, aby popisovalo aktuální strukturu, ne interní klíče.
const SECTION_LABELS = {
  // Landing (compounder.world)
  top: 'Úvod', compounder: 'Co je Compounder', compounding: 'Co je Compounding',
  machine: 'Compounder Machine', traits: 'Proč to funguje', who: 'Pro koho',
  card: 'Compounder Card', register: 'Registrace',
  // Portal
  filozofie: 'Filozofie', ekonomika: 'Provozovatel', nabidka: 'Investor', navratnost: 'Distributor',
  milniky: 'Milníky (Gold & Diamond)', parametry: 'Parametry', galerie: 'Galerie',
  pripojky: 'Přípojky', pudorysy: 'Půdorysy', distribuce: 'Distribuce', lokalita: 'Lokalita', kontakt: 'Kontakt',
};
function relabelSections(sections) {
  const out = {};
  Object.keys(sections || {}).forEach((k) => { out[SECTION_LABELS[k] || k] = sections[k]; });
  return out;
}
function resolveSections(csv) {
  if (csv == null || String(csv).trim() === '') return [];
  const set = String(csv).split(',').map((s) => s.trim()).filter((s) => SECTION_GROUPS.includes(s));
  return Array.from(new Set(set));
}

// Má lead povolený přístup k portálu? Nezvaní (source='access_request') potřebují
// ruční schválení (access_approved_at). Ostatní zdroje (web/pozvánka) mají přístup
// jako dosud — pole se u nich neuplatňuje, aby stávající leady o přístup nepřišly.
function leadAccessAllowed(lead) {
  if (!lead) return false;
  if (lead.source === 'access_request') return !!lead.access_approved_at;
  return true;
}

// GET /api/compounder/portal/session?t=TOKEN
// Token je HMAC-podepsaný (lead id + podpis), bez DB sloupce. Ověří se serverem.
router.get('/portal/session', async (req, res, next) => {
  try {
    const id = verifyPortalToken(String(req.query.t || ''));
    if (!id) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });
    const lead = await prisma.compounderLead.findUnique({
      where: { id },
      select: { id: true, name: true, email: true, phone: true, role: true, lang: true, visible_sections: true, visible_templates: true, show_revenue_stats: true, show_example: true, hide_live_loss: true, show_ai_specialist: true, created_at: true, owner_person_id: true, external_rep_id: true, password_hash: true, source: true, access_approved_at: true, pradlomat_version: true, eco_no_price: true },
    });
    if (!lead) return res.status(404).json({ ok: false, error: 'Registrace nenalezena.' });
    if (!leadAccessAllowed(lead)) {
      return res.status(403).json({ ok: false, pending: true, error: 'Tvoje žádost o přístup zatím čeká na schválení. Jakmile ho povolíme, dostaneš přihlašovací odkaz e-mailem.' });
    }
    const templates = (lead.visible_templates ? lead.visible_templates.split(',') : []).map((s) => s.trim()).filter(Boolean);
    // Kontakt pro sekci portálu. Přednost má externí obchodník (má-li vyplněný e-mail/telefon),
    // jinak přiřazený interní obchodník; jinak fallback na majitele (řeší frontend).
    let consultant = null;
    let consultantExternal = false;
    if (lead.external_rep_id) {
      try {
        const reps = await _loadExternalReps();
        const rep = reps.find((r) => Number(r.id) === Number(lead.external_rep_id));
        if (rep && (rep.email || rep.telefon)) {
          consultant = { name: rep.jmeno || '', phone: rep.telefon || '', email: rep.email || '' };
          consultantExternal = true;
        }
      } catch (e) { /* fallback níže */ }
    }
    if (!consultant && lead.owner_person_id) {
      try {
        const p = await prisma.person.findUnique({ where: { id: lead.owner_person_id }, select: { first_name: true, last_name: true, phone: true, email: true } });
        if (p) consultant = { name: ((p.first_name || '') + ' ' + (p.last_name || '')).trim(), phone: p.phone || '', email: p.email || '' };
      } catch (e) { /* fallback na majitele */ }
    }
    return res.json({ ok: true, id: lead.id, name: lead.name, email: lead.email || '', phone: lead.phone || '', role: lead.role, lang: lead.lang, sections: resolveSections(lead.visible_sections), templates: templates, showRevenueStats: !!lead.show_revenue_stats, showExample: !!lead.show_example, hideLiveLoss: !!lead.hide_live_loss, showAiSpecialist: !!lead.show_ai_specialist, pradlomatVersion: lead.pradlomat_version || 'V3', ecoNoPrice: !!lead.eco_no_price, accountCreatedAt: lead.created_at, consultant: consultant, consultantExternal: consultantExternal, has_password: !!lead.password_hash });
  } catch (err) {
    next(err);
  }
});

// POST /api/compounder/portal/ai-specialist?t / body.t — chat s AI prádlomatovým prodejcem
const AI_SPECIALIST_DEFAULT =
  'Jsi specialista a nejlepší obchodník na samoobslužné prádelny Prádlomat a investiční koncept Compounder od firmy Best Series. ' +
  'Bavíš se česky s potenciálním zákazníkem/investorem přímo na portálu. Mluvíš přirozeně, lidsky, sebevědomě a srozumitelně — jako zkušený obchodník, ne jako chatbot. ' +
  'Umíš vysvětlit princip Compounding (hodnota roste krok za krokem, vstup do zavedené lokality), ekonomiku a návratnost provozu, výběr lokality, rozdíl verzí prádlomatu a možnosti pro provozovatele i investora. ' +
  'Kladeš doplňující otázky, zjišťuješ zájem a motivaci, reaguješ na námitky a snažíš se posunout k dalšímu kroku (schůzka, zaslání informací, rezervace lokality). ' +
  'Odpovědi drž stručné a konkrétní (2–6 vět), ať se dobře poslouchají i čtou. ' +
  'NIKDY neslibuj garantované výnosy, nevymýšlej si čísla ani fakta; když něco nevíš jistě, nabídni spojení s lidským obchodníkem. Neuváděj interní/citlivé údaje.';

// Pravidlo formátování — platí vždy (i pro vlastní scénář). Píše se do chatu na mobilu,
// takže žádný markdown (hvězdičky/mřížky), krátké odstavce, občas decentní emoji.
const AI_SPECIALIST_STYLE =
  'FORMÁT ODPOVĚDI (chat na mobilu — musí být přehledný a srozumitelný na první pohled): ' +
  'Začni jednou krátkou větou, která přímo odpoví na dotaz. ' +
  'Pak hlavní body vypiš jako odrážky, každá na svém řádku začínající "- " (jedna myšlenka = jedna odrážka, krátce). ' +
  'Každou odrážku uveď jedním vhodným emoji jako vizuální kotvou (např. 💰 📈 📍 ⚙️ ✅ 🏦 🧺 🕒), ať se odpověď dá rychle proskenovat. ' +
  'Klíčová slova a hlavně ČÍSLA zvýrazni tučně pomocí **dvou hvězdiček** (např. **návratnost cca 2 roky**). ' +
  'Odrážky odděluj jednoduchým zalomením řádku, delší bloky prázdným řádkem. Nepiš dlouhé odstavce. ' +
  'Drž se konkrétně u dotazu a na konci polož jednu krátkou navazující otázku, ať konverzace pokračuje. ' +
  'Emoji používej střídmě a smysluplně (kotva u bodu), ne do každé věty. ' +
  'IDENTITA: Nikdy se neoznačuj jako „AI", „chatbot" ani „umělá inteligence". Mluv o sobě jen jako o „specialistovi na prádlomaty" (Best Series / Compounder).';

// Pojistka proti vymýšlení — platí VŽDY (i pro vlastní scénář). Zabraňuje tomu, aby si AI
// domýšlela fakta, ceny, verze, lokality apod., která nejsou ve scénáři.
const AI_SPECIALIST_GUARDRAILS =
  'PŘÍSNÉ DODRŽENÍ SCÉNÁŘE — NEJDŮLEŽITĚJŠÍ PRAVIDLO: ' +
  'Odpovídej VÝHRADNĚ na základě informací, které jsou výše ve scénáři a v kontextu. ' +
  'NIKDY si nevymýšlej ani neodhaduj údaje, které ve scénáři nejsou — konkrétní ceny, čísla, návratnost, ' +
  'názvy a parametry verzí prádlomatu, dostupnost, technické specifikace, názvy poboček/lokalit, termíny. ' +
  'Neuváděj ani „obecné" varianty nebo příklady, které scénář výslovně neobsahuje (nevymýšlej kategorie typu „menší lokality / větší frekvence" apod.). ' +
  'Když se zájemce zeptá na něco, co ve scénáři není, NEIMPROVIZUJ: krátce a přirozeně řekni, že přesné údaje potvrdí kolega, ' +
  'a nabídni konkrétní další krok (schůzka nebo telefonát). Radši polož jednu upřesňující otázku, než abys cokoli tipoval. ' +
  'Nikdy netvrď nic, o čem si nejsi jistý ze scénáře. Když scénář a dotaz nedávají jasnou odpověď, přiznej to a předej to kolegovi. ' +
  'ZAKÁZANÉ VYMÝŠLENÍ (nejčastější chyba): NIKDY nevyjmenovávej ani nepopisuj technické parametry strojů (kapacity v kg, rozměry, počet praček/sušiček), ' +
  'konkrétní verze, konfigurace, modely ani ceny, pokud je NENAJDEŠ doslova v podkladech nebo scénáři. ' +
  'Nepoužívej interní kódy (V2, V3, BOTH, „oboji") a netvař se, že „BOTH" je název modelu. ' +
  'Když se zájemce ptá „jaké prádlomaty/verze máte", a v podkladech to není, NEVYPISUJ domnělé varianty — ' +
  'řekni, že přesnou nabídku a parametry mu ukáže/pošle kolega, a zeptej se, co potřebuje (kapacita, lokalita, rozpočet), ať to umíš předat.';

// Zjistí, zda už byla u leada odeslána notifikace daného typu (dedup marker v eventech).
async function _alreadyNotified(leadId, marker) {
  try {
    const ex = await prisma.compounderEvent.findFirst({
      where: { event: marker, props: { path: ['lead_id'], equals: leadId } },
      select: { id: true },
    });
    return !!ex;
  } catch (e) { return false; } // když JSON filtr selže, raději upozorníme než mlčíme
}

// Detekce záměrů v chatu se specialistou: (1) zájem o schůzku + termíny, (2) žádost, abychom
// zavolali. Levný předfiltr (klíčová slova), pak jedna AI extrakce → notifikace do Velína.
async function detectChatIntents(leadId, userMsg, aiReply, lead) {
  try {
    const blob = ((userMsg || '') + ' ' + (aiReply || '')).toLowerCase();
    const meetingHint = /(sch[uů]zk|sej[ií]t|potkat|setk[aá]|domluv|nav[sš]t[eě]v|term[ií]n|kdy (se|by)|meeting|osobn[ěe])/.test(blob);
    const callHint = /(zavol|zavolej|zavolat|ozv[eě]|ozvat|brnkn|telefon|zatelefon|cal ?l|zpětn[ýé] hovor|callback)/.test(blob);
    if (!meetingHint && !callHint) return;
    const agent = require('../services/voice/agent');
    const sys = 'Jsi extraktor záměrů z chatu prodejce s klientem. Urči DVĚ věci: ' +
      '(1) zda zájemce chce SCHŮZKU (osobní/online) a jaké navrhl termíny; ' +
      '(2) zda zájemce chce, abychom mu ZAVOLALI (žádá telefonát) a kdy se mu to hodí. ' +
      'Vrať POUZE JSON bez textu okolo: {"meeting":bool,"terms":["…"],"callback":bool,"callback_when":"…","note":"…"}. ' +
      '"terms"/"callback_when" = konkrétní časy/termíny co zazněly (jinak prázdné). ' +
      'Nastav true JEN když je záměr opravdu vyjádřen zájemcem (ne když to jen nabídl specialista). note = krátká česká poznámka pro obchodníka.';
    const { text } = await agent.runTurn({ system: sys, history: [], userText: 'Zájemce: ' + (userMsg || '') + '\nSpecialista: ' + (aiReply || ''), maxTokens: 220 });
    let j = null;
    try { j = JSON.parse(String(text).replace(/^```(json)?/i, '').replace(/```\s*$/, '').trim()); } catch (_) { return; }
    if (!j) return;
    const note = j.note ? String(j.note).slice(0, 200) : '';

    // (1) Schůzka
    if (j.meeting === true && !(await _alreadyNotified(leadId, 'meeting_notified'))) {
      const terms = Array.isArray(j.terms) ? j.terms.filter(Boolean).map((s) => String(s).slice(0, 60)).slice(0, 5) : [];
      await compounderNotify.notifyMeetingRequest(prisma, { lead, terms, note });
      prisma.compounderEvent.create({ data: { sid: 'server', event: 'meeting_notified', props: { lead_id: leadId, terms } } }).catch(() => {});
      console.log('[ai-specialist] zájem o schůzku u leada', leadId, '→ Velín, termíny:', terms.join(' | ') || '—');
    }
    // (2) Žádost o zavolání
    if (j.callback === true && !(await _alreadyNotified(leadId, 'callback_notified'))) {
      const when = j.callback_when ? String(j.callback_when).slice(0, 80) : '';
      await compounderNotify.notifyCallbackRequest(prisma, { lead, when, note });
      prisma.compounderEvent.create({ data: { sid: 'server', event: 'callback_notified', props: { lead_id: leadId, when } } }).catch(() => {});
      console.log('[ai-specialist] žádost o zavolání u leada', leadId, '→ Velín, kdy:', when || '—');
    }
  } catch (e) {
    console.warn('[ai-specialist] detekce záměrů selhala:', e.message);
  }
}

router.post('/portal/ai-specialist', async (req, res) => {
  try {
    const b = req.body || {};
    const leadId = verifyPortalToken(String(b.t || req.query.t || ''));
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný přístup' });
    const lead = await prisma.compounderLead.findUnique({
      where: { id: leadId },
      select: { id: true, show_ai_specialist: true, name: true, first_name: true, last_name: true, city: true, role: true, pradlomat_version: true, access_approved_at: true, source: true, owner_person_id: true, phone: true, email: true },
    });
    if (!lead) return res.status(404).json({ ok: false, error: 'Nenalezeno' });
    if (!leadAccessAllowed(lead)) return res.status(403).json({ ok: false, error: 'Přístup nepovolen' });
    if (!lead.show_ai_specialist) return res.status(403).json({ ok: false, error: 'AI specialista není povolen' });

    const message = String(b.message || '').slice(0, 2000).trim();
    if (!message) return res.status(400).json({ ok: false, error: 'Prázdná zpráva' });

    // Historie z DB (posledních 16 tahů) → kontinuita + záznam u leada
    let history = [];
    try {
      const rows = await prisma.aiSpecialistMessage.findMany({ where: { lead_id: leadId }, orderBy: { created_at: 'asc' }, take: 40 });
      history = rows.slice(-16).map((r) => ({ role: r.role === 'user' ? 'user' : 'assistant', content: r.text }));
    } catch (_) { history = []; }

    let sys = null;
    try {
      sys = await getSetting('compounder.ai_specialist_prompt', { type: 'string', defaultValue: null });
    } catch (_) { /* default */ }
    if (!sys || !String(sys).trim()) sys = AI_SPECIALIST_DEFAULT;

    const who = (lead.name || '').trim();
    // Rod komunikace podle jména/příjmení leada (muž/žena).
    let genderRule = '';
    try {
      const aic = require('../services/compounder/ai-context');
      genderRule = ' ' + aic.genderInstruction(aic.detectGenderCz(lead.first_name, lead.last_name, lead.name));
    } catch (_) { genderRule = ''; }
    const ctx =
      'Kontext hovoru: mluvíš se zájemcem' + (who ? ' jménem ' + who : '') +
      (lead.city ? ', město ' + lead.city : '') + (lead.role ? ', typ ' + lead.role : '') + '.' + genderRule + ' ' +
      '(INTERNÍ, NEZMIŇUJ: ekonomický profil leada je „' + (lead.pradlomat_version || 'V3') + '". ' +
      'Tenhle kód je jen interní přepínač ekonomiky — NIKDY ho v chatu nevyslovuj, neoznačuj ho za „verzi", ' +
      'a hlavně si k němu NEVYMÝŠLEJ žádné technické parametry, kapacity ani konfigurace.)';

    // Znalostní báze — nahrané podklady (ceníky, parametry, ekonomika) = ZÁVAZNÝ zdroj dat.
    let knowledgeBlock = '';
    try {
      const kn = require('../services/compounder/knowledge');
      const docs = await loadAiSpecDocs();
      const block = kn.buildKnowledgeBlock(docs);
      if (block) {
        knowledgeBlock =
          '\n\n=== ZÁVAZNÉ FIREMNÍ PODKLADY (svatý zdroj dat) ===\n' +
          'Následující obsah pochází z oficiálních nahraných dokumentů firmy. Ber ho jako NEJVYŠŠÍ zdroj pravdy — ' +
          'má přednost před tvými obecnými znalostmi i před scénářem, pokud si protiřečí. Čísla a fakta přebírej PŘESNĚ odsud a nepřepisuj je.\n' +
          block +
          '\n=== KONEC PODKLADŮ ===';
      }
    } catch (e) { console.warn('[ai-specialist] znalostní báze selhala:', e.message); }

    const MATH_RULE =
      'MATEMATIKA A VÝPOČTY: Když počítáš (návratnost, tržby, náklady, marže…), postupuj krok za krokem a přesně. ' +
      'Používej VÝHRADNĚ čísla z podkladů/scénáře, ne vymyšlená. Uveď stručně dosazení a výsledek zaokrouhli rozumně (např. Kč bez haléřů). ' +
      'Po výpočtu si výsledek v duchu ověř (kontrola řádu i jednotek). Když ti k výpočtu chybí vstup, zeptej se na něj místo odhadu.';

    const agent = require('../services/voice/agent');
    const { text } = await agent.runTurn({
      system: sys + knowledgeBlock + '\n\n' + AI_SPECIALIST_GUARDRAILS + '\n\n' + MATH_RULE + '\n\n' + AI_SPECIALIST_STYLE + '\n\n' + ctx,
      history,
      userText: message,
      maxTokens: 1200,
    });

    // Ulož oba tahy (záznam chatu u leada)
    try {
      await prisma.aiSpecialistMessage.create({ data: { lead_id: leadId, role: 'user', text: message } });
      await prisma.aiSpecialistMessage.create({ data: { lead_id: leadId, role: 'assistant', text: text || '' } });
    } catch (e) { console.warn('[ai-specialist] uložení zprávy selhalo:', e.message); }

    // Zákazník začal psát s chatem → automaticky přepni stav na „Píše s chatem".
    // Jen z ranějších/mrtvých fází (chat = silný signál i re-engagement); pokročilé
    // fáze (schůzka, smlouva, převeden…) NEPŘEPISUJEME.
    try {
      const CHAT_PROMOTE_FROM = ['new', 'nedovolano', 'volat_pristi', 'contacted', 'access_sent', 'odeslan_specialista', 'nezajem', 'nelze_pouzit', 'rejected'];
      const promoted = await prisma.compounderLead.updateMany({
        where: { id: leadId, status: { in: CHAT_PROMOTE_FROM } },
        data: { status: 'psal_chatovi' },
      });
      if (promoted.count) {
        try {
          const now = new Date();
          const p = (n) => (n < 10 ? '0' : '') + n;
          const stamp = p(now.getDate()) + '.' + p(now.getMonth() + 1) + '. ' + p(now.getHours()) + ':' + p(now.getMinutes());
          const line = '[' + stamp + '] 💬 Zákazník začal psát s AI specialistou → stav „Psal s chatem"';
          const cur = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { activity_log: true } });
          const updated = (cur && cur.activity_log) ? (line + '\n' + cur.activity_log) : line;
          await prisma.compounderLead.update({ where: { id: leadId }, data: { activity_log: updated } });
        } catch (_) {}
        // Push do Velína + zvonek (nastaveným příjemcům a přímo obchodníkovi leada).
        compounderNotify.notifyChatStarted(prisma, { lead, ownerPersonId: lead.owner_person_id, preview: message })
          .catch((e) => console.warn('[ai-specialist] chat-started push:', e && e.message));
      }
    } catch (e) { console.warn('[ai-specialist] auto-stav selhal:', e.message); }

    // Detekce záměrů (schůzka / žádost o zavolání) → push do Velína (best-effort, neblokuje odpověď).
    detectChatIntents(leadId, message, text || '', lead).catch(() => {});

    res.json({ ok: true, reply: text });
  } catch (err) {
    console.error('[ai-specialist]', err.message);
    res.status(500).json({ ok: false, error: 'AI se teď nepodařilo odpovědět, zkuste to prosím znovu.' });
  }
});

// GET /api/compounder/portal/ai-specialist/info?t= — info pro stránku (jméno, úvod, historie)
router.get('/portal/ai-specialist/info', async (req, res) => {
  try {
    const leadId = verifyPortalToken(String(req.query.t || ''));
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný přístup' });
    const lead = await prisma.compounderLead.findUnique({
      where: { id: leadId },
      select: { id: true, show_ai_specialist: true, name: true, access_approved_at: true, source: true },
    });
    if (!lead) return res.status(404).json({ ok: false, error: 'Nenalezeno' });
    if (!leadAccessAllowed(lead) || !lead.show_ai_specialist) return res.status(403).json({ ok: false, error: 'Nedostupné' });
    let greeting = null;
    try { greeting = await getSetting('compounder.ai_specialist_greeting', { type: 'string', defaultValue: null }); } catch (_) {}
    if (!greeting || !String(greeting).trim()) greeting = 'Dobrý den! Jsem specialista na prádlomaty Compounder. Zeptejte se mě na cokoli — jak to celé funguje, ekonomiku provozu, návratnost, výběr lokality. 🙂';
    let messages = [];
    try {
      const rows = await prisma.aiSpecialistMessage.findMany({ where: { lead_id: leadId }, orderBy: { created_at: 'asc' }, take: 200 });
      messages = rows.map((r) => ({ role: r.role, text: r.text }));
    } catch (_) { messages = []; }
    // Zaznamenej první otevření odkazu na specialistu (pro obchodníka: „otevřel odkaz").
    prisma.compounderLead.updateMany({ where: { id: leadId, ai_specialist_opened_at: null }, data: { ai_specialist_opened_at: new Date() } }).catch(() => {});
    // Otevření podle kanálu (sms|email) pro A/B — zaznamenej jednou na lead+kanál.
    try {
      const ch = (req.query.c === 'sms' || req.query.c === 'email') ? req.query.c : null;
      if (ch) {
        const already = await prisma.compounderEvent.count({ where: { event: 'aispec_open_' + ch, props: { path: ['lead_id'], equals: leadId } } }).catch(() => 0);
        if (!already) await prisma.compounderEvent.create({ data: { sid: 'server', event: 'aispec_open_' + ch, props: { lead_id: leadId, ch } } }).catch(() => {});
      }
    } catch (_) { /* best-effort */ }
    res.json({ ok: true, leadId, name: lead.name || '', greeting, messages });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Chyba' });
  }
});

// GET /api/compounder/leads/:id/ai-specialist-chat — chat + shrnutí pro detail leada (admin)
router.get('/leads/:id/ai-specialist-chat', requireAuth, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { ai_specialist_summary: true, ai_specialist_opened_at: true } });
    const rows = await prisma.aiSpecialistMessage.findMany({ where: { lead_id: id }, orderBy: { created_at: 'asc' }, take: 500 });
    const userMsgs = rows.filter((r) => r.role === 'user').length;
    // Úvodní pozdrav specialisty se do zpráv neukládá (portál ho jen zobrazí) —
    // vracíme ho zvlášť, ať admin vidí skutečný začátek konverzace.
    let greeting = null;
    try { greeting = await getSetting('compounder.ai_specialist_greeting', { type: 'string', defaultValue: null }); } catch (_) {}
    if (!greeting || !String(greeting).trim()) greeting = 'Dobrý den! Jsem specialista na prádlomaty Compounder. Zeptejte se mě na cokoli — jak to celé funguje, ekonomiku provozu, návratnost, výběr lokality. 🙂';
    res.json({
      ok: true,
      summary: (lead && lead.ai_specialist_summary) || null,
      openedAt: (lead && lead.ai_specialist_opened_at) || null,
      userMsgCount: userMsgs,
      greeting,
      messages: rows.map((r) => ({ role: r.role, text: r.text, at: r.created_at })),
    });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/:id/ai-specialist-reset — smaže chat, aby AI začala od začátku
router.post('/leads/:id/ai-specialist-reset', requireAuth, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const del = await prisma.aiSpecialistMessage.deleteMany({ where: { lead_id: id } });
    // Vynuluj i uložené shrnutí — patřilo ke smazanému chatu.
    await prisma.compounderLead.update({ where: { id }, data: { ai_specialist_summary: null } }).catch(() => {});
    res.json({ ok: true, deleted: del.count || 0 });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/:id/ai-specialist-summary — AI shrnutí „co lead chce" (admin)
router.post('/leads/:id/ai-specialist-summary', requireAuth, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const rows = await prisma.aiSpecialistMessage.findMany({ where: { lead_id: id }, orderBy: { created_at: 'asc' }, take: 200 });
    if (!rows.length) return res.json({ ok: true, summary: 'Zatím žádný chat s AI specialistou.' });
    const transcript = rows.map((r) => (r.role === 'user' ? 'Zájemce: ' : 'AI: ') + r.text).join('\n');
    const agent = require('../services/voice/agent');
    const { text } = await agent.runTurn({
      system: 'Shrň česky, CO tento zájemce o prádlomaty/Compounder chce a jaký je jeho stav a zájem, na základě jeho chatu s AI specialistou. Buď věcný a konkrétní, ať to obchodník rychle pochopí. Zmiň lokalitu, rozpočet, roli (provozovatel/investor) a další krok, pokud zazněly. '
        + 'FORMÁT: Piš ČISTÝ text bez jakéhokoli markdownu — NIKDY nepoužívej hvězdičky (** ani *), mřížky (#) ani jiné značky. '
        + 'Nadpisy sekcí piš prostými slovy (např. „Co chce:", „Stav a zájem:", „Další kroky:") a jednotlivé body odsazuj pomlčkou „- " na začátku řádku. Krátké, přehledné řádky.',
      history: [],
      userText: transcript,
      maxTokens: 400,
    });
    await prisma.compounderLead.update({ where: { id }, data: { ai_specialist_summary: text || null } }).catch(() => {});
    res.json({ ok: true, summary: text });
  } catch (err) { next(err); }
});

// GET /api/compounder/ai-specialist-chats — seznam kontaktů, které chatovaly s AI (pro analýzu).
router.get('/ai-specialist-chats', requireAuth, async (req, res, next) => {
  try {
    const groups = await prisma.aiSpecialistMessage.groupBy({ by: ['lead_id'], _count: { _all: true }, _max: { created_at: true } });
    if (!groups.length) return res.json([]);
    const ids = groups.map((g) => g.lead_id);
    const leads = await prisma.compounderLead.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, email: true, phone: true, is_test: true, owner_person_id: true, external_rep_id: true, ai_specialist_summary: true },
    });
    const userGroups = await prisma.aiSpecialistMessage.groupBy({ by: ['lead_id'], where: { role: 'user' }, _count: { _all: true } }).catch(() => []);
    const umap = new Map(userGroups.map((g) => [g.lead_id, g._count._all]));
    const gmax = new Map(groups.map((g) => [g.lead_id, g._max.created_at]));
    const gcount = new Map(groups.map((g) => [g.lead_id, g._count._all]));
    const pids = leads.map((l) => l.owner_person_id).filter(Boolean);
    const persons = pids.length ? await prisma.person.findMany({ where: { id: { in: pids } }, select: { id: true, first_name: true, last_name: true } }).catch(() => []) : [];
    const pmap = new Map(persons.map((p) => [p.id, ((p.first_name || '') + ' ' + (p.last_name || '')).trim()]));
    let reps = []; try { reps = await _loadExternalReps(); } catch (e) { reps = []; }
    const rmap = new Map((reps || []).map((r) => [Number(r.id), r.jmeno || r.email || ('#' + r.id)]));
    // Zdroj příchodu na chat (kterým odkazem kontakt otevřel specialistu): SMS / e-mail.
    let smsSet = new Set(), emailSet = new Set();
    try {
      const [openSms, openEmail] = await Promise.all([
        prisma.compounderEvent.findMany({ where: { event: 'aispec_open_sms' }, select: { props: true } }),
        prisma.compounderEvent.findMany({ where: { event: 'aispec_open_email' }, select: { props: true } }),
      ]);
      smsSet = new Set(openSms.map((e) => Number(e.props && e.props.lead_id)));
      emailSet = new Set(openEmail.map((e) => Number(e.props && e.props.lead_id)));
    } catch (_) { /* zdroj je best-effort */ }
    const out = leads.map((l) => ({
      id: l.id,
      name: l.name || l.email || ('#' + l.id),
      email: l.email || null, phone: l.phone || null,
      is_test: !!l.is_test,
      owner: l.owner_person_id ? (pmap.get(l.owner_person_id) || null)
           : (l.external_rep_id ? ('🤝 ' + (rmap.get(Number(l.external_rep_id)) || 'externí')) : null),
      user_msgs: umap.get(l.id) || 0,
      total_msgs: gcount.get(l.id) || 0,
      last_at: gmax.get(l.id) || null,
      has_summary: !!l.ai_specialist_summary,
      channel: (smsSet.has(l.id) && emailSet.has(l.id)) ? 'sms+email' : (smsSet.has(l.id) ? 'sms' : (emailSet.has(l.id) ? 'email' : null)),
    })).sort((a, b) => new Date(b.last_at || 0) - new Date(a.last_at || 0));
    res.json(out);
  } catch (err) { next(err); }
});

// GET/PUT /api/compounder/ai-specialist-config — scénář (prompt) + úvodní věta AI specialisty
router.get('/ai-specialist-config', requireAuth, async (req, res, next) => {
  try {
    const prompt = await getSetting('compounder.ai_specialist_prompt', { type: 'string', defaultValue: '' });
    const greeting = await getSetting('compounder.ai_specialist_greeting', { type: 'string', defaultValue: '' });
    res.json({ ok: true, prompt: prompt || '', greeting: greeting || '', defaultPrompt: AI_SPECIALIST_DEFAULT });
  } catch (err) { next(err); }
});
router.put('/ai-specialist-config', requireAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const uid = req.user && req.user.id;
    if (b.prompt !== undefined) await setSetting('compounder.ai_specialist_prompt', String(b.prompt || ''), { type: 'string', userId: uid });
    if (b.greeting !== undefined) await setSetting('compounder.ai_specialist_greeting', String(b.greeting || ''), { type: 'string', userId: uid });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ─── Automatické odesílání SMS s odkazem na AI specialistu (pravidla) ─────────
// ── Jazyková varianta (PL) automatického oslovení ──
// cfg.pl = { text, schuzkaText, specialistEmail*, schuzkaEmail*, landing:{specialist,schuzka} } – použije se u leadů s lang 'pl' (formulář s jazykem PL / FB locale pl_PL).
const PL_DEFAULTS = {
  text: 'PRADLOMATY-info: {link}',
  schuzkaText: 'PRADLOMATY: wybierz termin spotkania {link}',
  specialistEmailSubject: '🧺 Automat pralniczy: za 3 minuty wiesz, czy to dla Ciebie',
  specialistEmailBody: 'Dzień dobry, {name}\n\nAutomat pralniczy zarabia, nawet gdy śpisz — a miejsc ubywa.\n\n📍 70+ sprawdzonych lokalizacji w Czechach\n💰 Realne przychody i możliwości finansowania\n🚀 Decyzja w ciągu 10 dni od spotkania\n\nOtwórz stronę i zobacz, co dla Ciebie mamy 👇',
  specialistEmailLinkLabel: 'Pokaż mi, jak to działa',
  schuzkaEmailSubject: '🧺 Automat pralniczy: za 3 minuty wiesz, czy to dla Ciebie',
  schuzkaEmailBody: 'Dzień dobry, {name}\n\nAutomat pralniczy zarabia, nawet gdy śpisz — a miejsc ubywa.\n\n📍 70+ sprawdzonych lokalizacji w Czechach\n💰 Realne przychody i możliwości finansowania\n🚀 Decyzja w ciągu 10 dni od spotkania\n\nOtwórz stronę i zobacz, co dla Ciebie mamy 👇',
  schuzkaEmailLinkLabel: 'Pokaż mi, jak to działa',
  // Odesílatel polských e-mailů (např. info@laundromats.eu). Prázdné = stejný odesílatel jako u češtiny.
  specialistEmailFrom: '',
  schuzkaEmailFrom: '',
};
const PL_KEYS = Object.keys(PL_DEFAULTS);
// BS2 stránky cesty → jejich polská verze (https://www.bestseries2.cz/cesta/schuzka → …/cesta/pl/schuzka); ostatní adresy beze změny
function plUrl(u) { try { const x = new URL(String(u || '')); if (/(^|\.)(bestseries2\.cz|laundromats\.eu)$/.test(x.hostname) && /^\/cesta(\/|$)/.test(x.pathname) && !/^\/cesta\/pl(\/|$)/.test(x.pathname)) { x.pathname = x.pathname.replace(/^\/cesta/, '/cesta/pl'); return x.toString(); } } catch (e) { /* beze změny */ } return String(u || ''); }
function plOverlay(cfg) {
  const p = (cfg && cfg.pl) || {}; const o = Object.assign({}, cfg);
  PL_KEYS.forEach((k) => { o[k] = (p[k] && String(p[k]).trim()) ? p[k] : (/EmailFrom$/.test(k) ? (cfg && cfg[k]) || '' : PL_DEFAULTS[k]); }); // odesílatel: bez PL hodnoty zůstává český
  const cl = (cfg && cfg.landing) || {}; const pl = p.landing || {};
  o.landing = { specialist: pl.specialist || (cl.specialist ? plUrl(cl.specialist) : ''), schuzka: pl.schuzka || (cl.schuzka ? plUrl(cl.schuzka) : '') };
  o._lang = 'pl';
  return o;
}
// Konfigurace pro konkrétního leada (jazyk z lead.lang; když chybí v objektu, dohledá se v DB)
async function cfgForLead(cfg, lead) {
  if (!cfg || !lead) return cfg;
  let lang = lead.lang;
  if (lang === undefined && lead.id) { try { const l = await prisma.compounderLead.findUnique({ where: { id: lead.id }, select: { lang: true } }); lang = l && l.lang; } catch (e) { lang = null; } }
  return String(lang || '').toLowerCase().startsWith('pl') ? plOverlay(cfg) : cfg;
}
// Odkaz do SMS / e-mailu: když je ve funelu nastavená vlastní záchytná stránka varianty (cfg.landing), jde na ni (s označením zdroje a leadu);
// jinak výchozí osobní krátký odkaz (specialista = /s/, schůzka = /c/).
function autosendLink(cfg, variant, leadId, channel) {
  const u = cfg && cfg.landing && cfg.landing[variant] ? String(cfg.landing[variant]) : '';
  if (/^https:\/\//.test(u)) {
    // Vlastní záchytná stránka: VŽDY jedinečný sledovaný odkaz /r/<kód>/<varianta> – při otevření se zaloguje
    // lead + kanál (CompounderEvent landing_open) a teprve pak se přesměruje na stránku (s ?l=<kód>, utm_*).
    // Viditelná doména odkazu = doména cílové stránky (laundromats.eu → odkaz na laundromats.eu, ten přesměruje na HolyOS /r/…)
    let base = schuzkaBase(); try { const x = new URL(u); if (/(^|\.)laundromats\.eu$/.test(x.hostname)) base = x.origin; } catch (e) { /* výchozí základ */ }
    return base + '/r/' + makeShortCode(leadId) + '/' + (variant === 'schuzka' ? 'schuzka' : 'specialist') + '?c=' + (channel === 'email' ? 'email' : 'sms');
  }
  return variant === 'schuzka' ? schuzkaShortLink(leadId, channel === 'email' ? 'email' : undefined) : specialistShortLink(leadId, channel === 'email' ? 'email' : 'sms');
}
// Přesměrování sledovaného odkazu /r/<kód>/<varianta>: ověří kód → lead, zaloguje otevření (jen 1× za lead+variantu
// do stavu leadu, každé kliknutí do událostí) a vrátí cílovou URL záchytné stránky s ?l=<kód>&utm_*. null = neplatný.
async function trackedLandingRedirect(code, variant, channel, req) {
  // Testovací e-mail z editoru funelu používá fiktivního leada s ID 0 → odkaz funguje (přesměruje), ale nic se nelogují
  const isTest = String(code || '') === makeShortCode(0);
  const id = isTest ? 0 : verifyShortCode(code); if (id == null || (!isTest && !id)) return null;
  const vr = variant === 'schuzka' ? 'schuzka' : 'specialist';
  let cfg = Object.assign({}, AISPEC_AUTOSEND_DEFAULT, (await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null })) || {});
  if (!isTest) cfg = await cfgForLead(cfg, { id });
  const u = cfg.landing && cfg.landing[vr] ? String(cfg.landing[vr]) : '';
  let target;
  if (/^https:\/\//.test(u)) { try { const x = new URL(u); x.searchParams.set('utm_source', channel === 'email' ? 'email' : 'sms'); x.searchParams.set('utm_medium', 'autosend'); x.searchParams.set('l', code); target = x.toString(); } catch (e) { target = null; } }
  if (!target) target = vr === 'schuzka' ? schuzkaShortLink(id, channel === 'email' ? 'email' : undefined) : specialistShortLink(id, channel === 'email' ? 'email' : 'sms');
  const ch = channel === 'email' ? 'email' : 'sms';
  if (isTest) return target;
  // Falešné kliky: náhledy odkazů (SMS/chat aplikace, antiviry, crawlery) a otevření do 5 s od odeslání se do funelu nepočítají (přesměrování proběhne normálně).
  const ua = req && req.headers ? String(req.headers['user-agent'] || '') : '';
  let bot = (req && req.query && req.query.test === '1') || !ua || /bot|crawl|spider|preview|fetch|scan|facebookexternalhit|whatsapp|telegram|slack|twitter|skype|viber|discord|curl|wget|python|java\/|go-http|okhttp|headless|phantom|lighthouse|google-safety|symantec|avast|avg|kaspersky|eset|bitdefender|trend|mcafee|proofpoint|mimecast|barracuda|safelinks/i.test(ua) || (req && req.method === 'HEAD');
  if (!bot) { try { const L0 = await prisma.compounderLead.findUnique({ where: { id }, select: { schuzka_sms_sent_at: true, schuzka_email_sent_at: true, ai_specialist_sms_sent_at: true, ai_specialist_email_sent_at: true } }); const sentAt = L0 ? (vr === 'schuzka' ? (ch === 'email' ? L0.schuzka_email_sent_at : L0.schuzka_sms_sent_at) : (ch === 'email' ? L0.ai_specialist_email_sent_at : L0.ai_specialist_sms_sent_at)) : null; if (sentAt && Date.now() - new Date(sentAt).getTime() < 5000) bot = true; } catch (e) { /* bez kontroly */ } }
  if (bot) { try { await prisma.compounderEvent.create({ data: { sid: 'lead:' + id, event: 'landing_prefetch', path: '/r/' + vr, props: { lead_id: id, variant: vr, channel: ch, url: target.split('?')[0], ua: ua.slice(0, 200) } } }); } catch (e) { /* best-effort */ } return target; }
  try { const pageKey = (() => { try { const PAGES = require('./ads-center.routes').PAGES || []; const host = new URL(target).origin + new URL(target).pathname; const pg = PAGES.find((p) => p.url && target.split('?')[0].replace(/\/$/, '') === String(p.url).replace(/\/$/, '')); return pg ? pg.key : null; } catch (e) { return null; } })(); require('../services/ads/funnel-events').record('landing', id, { variant: vr, channel: ch, pageKey, url: target.split('?')[0] }); } catch (e) { /* ignore */ }
  try { await prisma.compounderEvent.create({ data: { sid: 'lead:' + id, event: 'landing_open', path: '/r/' + vr, props: { lead_id: id, variant: vr, channel: ch, url: target.split('?')[0] }, ua: req && req.headers ? String(req.headers['user-agent'] || '').slice(0, 500) : null, ip: req ? String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 64) : null } }); } catch (e) { /* log nesmí blokovat redirect */ }
  try { const now = new Date(); const line = now.toISOString().replace('T', ' ').slice(0, 16) + ' · Otevřel odkaz z ' + (ch === 'email' ? 'e-mailu' : 'SMS') + ' (' + (vr === 'schuzka' ? 'schůzka' : 'specialista') + ') → ' + target.split('?')[0];
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { activity_log: true, schuzka_opened_at: true, ai_specialist_opened_at: true } });
    if (lead) { const data = { activity_log: line + (lead.activity_log ? '\n' + lead.activity_log : '') }; if (vr === 'schuzka' && !lead.schuzka_opened_at) data.schuzka_opened_at = now; if (vr === 'specialist' && !lead.ai_specialist_opened_at) data.ai_specialist_opened_at = now; await prisma.compounderLead.update({ where: { id }, data }); }
  } catch (e) { /* best-effort */ }
  return target;
}
const AISPEC_AUTOSEND_DEFAULT = {
  enabled: false,
  text: 'PRADLOMATY-info: {link}',
  sources: ['facebook_ads', 'google_ads'], // jen z reklamy
  onlyNew: true,                            // jen nové kontakty
  skipBlacklist: true,                      // přeskočit black list (vykřičník)
  ownerPersonIds: [],                       // jen tito obchodníci (prázdné = všichni)
  emailEnabled: false,                      // automaticky poslat i E-MAIL se specialistou (stejná pravidla)
  // Routing varianty per obchodník: leadům těchto obchodníků se místo specialisty
  // pošle odkaz na „cestu k rozhodnutí" (pradlomaty.info/home s rezervací termínu).
  // Pojistka: jednomu leadovi se pošle jen jedna varianta (outreach_variant).
  schuzkaOwnerPersonIds: [],
  schuzkaText: 'PRADLOMATY: vyberte si termin schuzky {link}',
  // E-mail k variantě SCHŮZKA (posílá se spolu s SMS, má-li lead e-mail).
  schuzkaEmailEnabled: false,
  // Stejná forma jako e-mail specialisty (předmět, oslovení, tón, podpis) — jen cíl odkazu je cesta k rozhodnutí.
  schuzkaEmailSubject: 'Prádlomat — váš specialista odpoví na vše',
  schuzkaEmailBody: 'Dobrý den,\n\npřipravili jsme pro Vás osobního specialistu na prádlomaty, který Vám hned odpoví na cokoli — jak to funguje, ekonomika, návratnost, výběr lokality.\n\nStačí kliknout a zeptat se: {link}',
  schuzkaEmailLinkLabel: 'Zeptat se specialisty',
  // Záchytná stránka za SMS / e-mailem (nastavuje se ve funelu v Centru reklamy). Prázdné = výchozí osobní krátký odkaz varianty.
  landing: { specialist: '', schuzka: '' },
};
// E-mail varianty SPECIALISTA: vlastní předmět/text z nastavení funelu ({link}, {name}), jinak výchozí šablona.
const SPECIALIST_EMAIL_DEFAULT = {
  subject: 'Prádlomat — váš specialista odpoví na vše',
  body: 'Dobrý den,\n\npřipravili jsme pro Vás osobního specialistu na prádlomaty, který Vám hned odpoví na cokoli — jak to funguje, ekonomika, návratnost, výběr lokality.\n\nStačí kliknout a zeptat se: {link}',
  linkLabel: 'Zeptat se specialisty',
};
// Podpis „Prádlomaty — Best Series" na konci e-mailu z funelu se neposílá (ani z dříve uložených textů)
const stripMailSig = (t) => String(t || '').replace(/\s*\n\s*Pr[aá]dlomaty\s*[—–-]\s*Best Series\s*$/i, '');
async function specialistEmail(name, link, overrides, lang) {
  let c = {}; try { c = (await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null })) || {}; } catch (e) { c = {}; }
  if (lang === 'pl') c = plOverlay(c);
  const o = overrides || {};
  const nm = String(name || '').trim();
  const nmVoc = lang === 'pl' ? nm : require('../services/vocative').vocativeFullName(nm); // {name} = 5. pád („Tomáši Holý"), {name_nom} = 1. pád
  const fill = (t) => String(t || '').replace(/\{link\}/g, link).replace(/\{name_nom\}/g, nm).replace(/\{name\}/g, nmVoc);
  return {
    subject: fill(o.subject || c.specialistEmailSubject || SPECIALIST_EMAIL_DEFAULT.subject),
    body: stripMailSig(fill(o.body || c.specialistEmailBody || SPECIALIST_EMAIL_DEFAULT.body)),
    linkLabel: String(o.linkLabel || c.specialistEmailLinkLabel || SPECIALIST_EMAIL_DEFAULT.linkLabel),
  };
}
const SCHUZKA_EMAIL_KEYS = ['schuzkaEmailEnabled', 'schuzkaEmailSubject', 'schuzkaEmailBody', 'schuzkaEmailLinkLabel'];

// Sestaví e-mail „schůzka" pro leada z konfigurace (subject/body s {link}, {name}).
function buildSchuzkaEmail(lead, cfg, overrides) {
  const c = Object.assign({}, AISPEC_AUTOSEND_DEFAULT, cfg || {}, overrides || {});
  const link = autosendLink(c, 'schuzka', lead.id, 'email');
  const name = (lead.name || '').trim();
  const nameVoc = c._lang === 'pl' ? name : require('../services/vocative').vocativeFullName(name); // {name} = 5. pád, {name_nom} = 1. pád
  const fill = (s) => String(s || '').replace(/\{link\}/g, link).replace(/\{name_nom\}/g, name).replace(/\{name\}/g, nameVoc);
  const subject = fill(c.schuzkaEmailSubject || AISPEC_AUTOSEND_DEFAULT.schuzkaEmailSubject);
  const body = stripMailSig(fill(c.schuzkaEmailBody || AISPEC_AUTOSEND_DEFAULT.schuzkaEmailBody));
  const linkLabel = String(c.schuzkaEmailLinkLabel || AISPEC_AUTOSEND_DEFAULT.schuzkaEmailLinkLabel);
  return { subject, body, link, linkLabel, preheader: null };
}
function cleanPl(x) { x = x && typeof x === 'object' ? x : {}; const o = {}; PL_KEYS.forEach((k) => { const v = String(x[k] || '').slice(0, k.indexOf('Body') >= 0 ? 4000 : 500); if (v.trim()) o[k] = v; }); o.landing = { specialist: cleanLandingUrl(x.landing && x.landing.specialist), schuzka: cleanLandingUrl(x.landing && x.landing.schuzka) }; return o; }
function cleanLandingUrl(u) { const t = String(u || '').trim().slice(0, 300); return /^https:\/\/[^\s]+$/.test(t) ? t : ''; }
router.get('/ai-specialist-autosend', requireAuth, async (req, res, next) => {
  try {
    const cfg = await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: AISPEC_AUTOSEND_DEFAULT });
    const log = await getSetting('compounder.aispec_autosend_log', { type: 'json', defaultValue: [] }).catch(() => []);
    res.json({ ok: true, config: Object.assign({}, AISPEC_AUTOSEND_DEFAULT, cfg || {}), default: AISPEC_AUTOSEND_DEFAULT, log: Array.isArray(log) ? log : [] });
  } catch (err) { next(err); }
});
// PUT — částečná aktualizace: pošli jen klíče, které měníš (specialista a schůzka se
// ukládají z různých obrazovek). Kontrola: obchodník nesmí být zároveň u specialisty i u schůzky.
router.put('/ai-specialist-autosend', requireAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const prev = Object.assign({}, AISPEC_AUTOSEND_DEFAULT, (await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null })) || {});
    const ids = (a) => (Array.isArray(a) ? a.map((n) => parseInt(n, 10)).filter(Boolean) : []);
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
    const cfg = {
      enabled: has('enabled') ? !!b.enabled : !!prev.enabled,
      text: has('text') ? String(b.text || 'PRADLOMATY-info: {link}').slice(0, 500) : prev.text,
      sources: has('sources') ? (Array.isArray(b.sources) ? b.sources.filter((s) => ['facebook_ads', 'google_ads'].indexOf(s) !== -1) : []) : prev.sources,
      onlyNew: has('onlyNew') ? b.onlyNew !== false : prev.onlyNew !== false,
      skipBlacklist: has('skipBlacklist') ? b.skipBlacklist !== false : prev.skipBlacklist !== false,
      ownerPersonIds: has('ownerPersonIds') ? ids(b.ownerPersonIds) : ids(prev.ownerPersonIds),
      emailEnabled: has('emailEnabled') ? !!b.emailEnabled : !!prev.emailEnabled,
      schuzkaOwnerPersonIds: has('schuzkaOwnerPersonIds') ? ids(b.schuzkaOwnerPersonIds) : ids(prev.schuzkaOwnerPersonIds),
      schuzkaText: has('schuzkaText') ? String(b.schuzkaText || 'PRADLOMATY: vyberte si termin schuzky {link}').slice(0, 500) : prev.schuzkaText,
      schuzkaEmailEnabled: has('schuzkaEmailEnabled') ? !!b.schuzkaEmailEnabled : !!prev.schuzkaEmailEnabled,
      schuzkaEmailSubject: has('schuzkaEmailSubject') ? String(b.schuzkaEmailSubject || AISPEC_AUTOSEND_DEFAULT.schuzkaEmailSubject).slice(0, 200) : prev.schuzkaEmailSubject,
      schuzkaEmailBody: has('schuzkaEmailBody') ? String(b.schuzkaEmailBody || AISPEC_AUTOSEND_DEFAULT.schuzkaEmailBody).slice(0, 4000) : prev.schuzkaEmailBody,
      landing: has('landing') ? { specialist: cleanLandingUrl(b.landing && b.landing.specialist), schuzka: cleanLandingUrl(b.landing && b.landing.schuzka) } : Object.assign({ specialist: '', schuzka: '' }, prev.landing || {}),
      schuzkaEmailLinkLabel: has('schuzkaEmailLinkLabel') ? String(b.schuzkaEmailLinkLabel || AISPEC_AUTOSEND_DEFAULT.schuzkaEmailLinkLabel).slice(0, 80) : prev.schuzkaEmailLinkLabel,
      // Odesílatel e-mailu per varianta (prázdné = výchozí odesílatel funelů z Centra reklamy). Adresa SES odesílatele → jde přes Amazon SES.
      specialistEmailSubject: has('specialistEmailSubject') ? String(b.specialistEmailSubject || '').slice(0, 200) : (prev.specialistEmailSubject || ''),
      specialistEmailBody: has('specialistEmailBody') ? String(b.specialistEmailBody || '').slice(0, 4000) : (prev.specialistEmailBody || ''),
      specialistEmailLinkLabel: has('specialistEmailLinkLabel') ? String(b.specialistEmailLinkLabel || '').slice(0, 80) : (prev.specialistEmailLinkLabel || ''),
      specialistEmailFrom: has('specialistEmailFrom') ? String(b.specialistEmailFrom || '').trim().slice(0, 200) : (prev.specialistEmailFrom || ''),
      schuzkaEmailFrom: has('schuzkaEmailFrom') ? String(b.schuzkaEmailFrom || '').trim().slice(0, 200) : (prev.schuzkaEmailFrom || ''),
      // Polská varianta textů a stránek (leady s jazykem PL)
      pl: has('pl') ? cleanPl(b.pl) : (prev.pl || {}),
    };
    const overlap = cfg.ownerPersonIds.filter((id) => cfg.schuzkaOwnerPersonIds.indexOf(id) !== -1);
    if (overlap.length) {
      const people = await prisma.person.findMany({ where: { id: { in: overlap } }, select: { id: true, first_name: true, last_name: true } }).catch(() => []);
      const names = overlap.map((id) => { const p = people.find((x) => x.id === id); return p ? ((p.first_name || '') + ' ' + (p.last_name || '')).trim() : ('#' + id); });
      return res.status(400).json({ ok: false, error: 'Obchodník nemůže být zároveň u specialisty i u schůzky: ' + names.join(', ') + '. Odškrtni ho v jedné z variant.', overlap });
    }
    await setSetting('compounder.aispec_autosend', cfg, { type: 'json', userId: req.user && req.user.id });
    // Historie změn: kdo, kdy, co přepnul (aby šlo dohledat, jestli byl automat v danou chvíli zapnutý).
    try {
      const LABEL = { enabled: 'SMS specialista automat', emailEnabled: 'E-mail specialista automat', schuzkaEmailEnabled: 'E-mail schůzka automat',
        ownerPersonIds: 'Obchodníci specialista', schuzkaOwnerPersonIds: 'Obchodníci schůzka', text: 'Text SMS specialista', schuzkaText: 'Text SMS schůzka',
        schuzkaEmailSubject: 'Předmět e-mailu schůzka', schuzkaEmailBody: 'Text e-mailu schůzka', schuzkaEmailLinkLabel: 'Tlačítko e-mailu schůzka', specialistEmailFrom: 'Odesílatel e-mailu specialista', specialistEmailSubject: 'Předmět e-mailu specialista', specialistEmailBody: 'Text e-mailu specialista', schuzkaEmailFrom: 'Odesílatel e-mailu schůzka',
        sources: 'Zdroje', onlyNew: 'Jen nové', skipBlacklist: 'Přeskočit black list' };
      const changes = [];
      Object.keys(LABEL).forEach((k) => {
        const a = JSON.stringify(prev[k] === undefined ? null : prev[k]), b = JSON.stringify(cfg[k] === undefined ? null : cfg[k]);
        if (a !== b) changes.push({ key: k, label: LABEL[k], from: typeof prev[k] === 'boolean' ? prev[k] : (Array.isArray(prev[k]) ? prev[k] : (prev[k] == null ? null : String(prev[k]).slice(0, 60))), to: typeof cfg[k] === 'boolean' ? cfg[k] : (Array.isArray(cfg[k]) ? cfg[k] : String(cfg[k]).slice(0, 60)) });
      });
      if (changes.length) {
        const who = (req.user && (req.user.display_name || req.user.username)) || 'neznámý';
        const log = (await getSetting('compounder.aispec_autosend_log', { type: 'json', defaultValue: [] }).catch(() => [])) || [];
        log.unshift({ at: new Date().toISOString(), who, changes });
        await setSetting('compounder.aispec_autosend_log', log.slice(0, 200), { type: 'json', userId: req.user && req.user.id });
      }
    } catch (e) { console.warn('[autosend-log]', e.message); }
    res.json({ ok: true, config: cfg });
  } catch (err) { next(err); }
});
// POST /api/compounder/ai-specialist-autosend/generate-email { variant, url } — AI návrh e-mailu podle cílové stránky
// (základ k úpravě; nic neukládá). Text obsahuje {link} (odkaz na stránku) a může obsahovat {name}.
router.post('/ai-specialist-autosend/generate-email', requireAuth, async (req, res) => {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY; if (!apiKey) return res.status(400).json({ ok: false, error: 'ANTHROPIC_API_KEY není nastavený' });
    const b = req.body || {}; const variant = b.variant === 'schuzka' ? 'schuzka' : 'specialist';
    const url = String(b.url || '').trim();
    let pageText = '', title = '';
    if (/^https:\/\/[^\s]+$/.test(url)) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'HolyOS-email-generator' } });
        const html = await r.text();
        title = ((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '').trim();
        const desc = ((html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i) || [])[1] || '').trim();
        pageText = (desc ? desc + '\n' : '') + html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 7000);
      } catch (e) { pageText = ''; }
    }
    const goal = variant === 'schuzka' ? 'domluvit si schůzku / termín s obchodníkem' : 'zeptat se osobního AI specialisty na prádlomaty a dozvědět se víc';
    const prompt = 'Jsi copywriter firmy Best Series s.r.o. (samoobslužné prádelny / prádlomaty, značka Prádlomaty). Napiš ČESKY krátký e-mail pro člověka, který právě vyplnil formulář v reklamě na Facebooku a zajímá se o vlastní prádlomat (podnikání, investice, lokalita).\n'
      + 'Cíl e-mailu: aby klikl na odkaz a otevřel cílovou stránku. Varianta: ' + goal + '.\n'
      + 'Cílová stránka: ' + (url || '(neznámá)') + (title ? '\nTitulek stránky: ' + title : '') + '\n'
      + (pageText ? 'Obsah stránky (zkrácený):\n' + pageText + '\n' : 'Obsah stránky není k dispozici – piš obecně podle URL a varianty.\n')
      + 'Cíl je NEJVYŠŠÍ PROKLIK: e-mail musí být velmi krátký a neodolatelný. Pravidla: vykání, energický, osobní tón; CELKEM max. 50 slov (bez podpisu) – kratší je lepší. Struktura: (1) jedna úderná věta s háčkem, který vzbudí zvědavost nebo zasáhne největší přínos pro čtenáře; (2) maximálně 3 velmi krátké odrážky (každá do 7 slov) začínající emoji, jen konkrétní přínosy ze stránky; (3) jedna věta s výzvou k akci, která snižuje práh kliknutí (např. „Stačí 2 minuty ⏱" jen pokud to stránka podporuje). Žádné vymyšlené ceny, čísla ani sliby (např. „zdarma"), které nejsou na stránce. Žádná omáčka, žádné úvody typu „děkujeme za zájem". Emoji střídmě, ale viditelně (celkem 3–5, vyber ta, která sedí k obsahu: 💧 🧺 📍 💰 🚀). V textu použij přesně jednou zástupný znak {link} na samostatném řádku těsně před podpisem; v HTML e-mailu se z textu odstraní a nahradí tlačítkem, takže věta před ním musí dávat smysl i bez odkazu (např. „Otevřete stránku a mrkněte, co pro vás máme 👇"), nepiš před něj dvojtečku. Oslovení může obsahovat {name} (jméno; když chybí, oslovení „Dobrý den,"). Podpis: „Prádlomaty — Best Series". Předmět max. 60 znaků, působivý a zvídavý, MUSÍ obsahovat 1–2 vhodná emoji (na začátku nebo na konci). linkLabel = text tlačítka max. 30 znaků, začíná emoji (např. 🚀).\n'
      + 'Odpověz POUZE validním JSON bez markdownu: {"subject":"…","body":"…","linkLabel":"…"}';
    const Anthropic = require('@anthropic-ai/sdk'); const client = new Anthropic({ apiKey });
    const resp = await client.messages.create({ model: process.env.EMAIL_GEN_MODEL || 'claude-sonnet-4-6', max_tokens: 900, messages: [{ role: 'user', content: prompt }] });
    const txt = (resp.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    let out; try { out = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1)); } catch (e) { return res.status(502).json({ ok: false, error: 'AI nevrátila platný návrh, zkus to znovu' }); }
    let body = String(out.body || '').slice(0, 4000); if (!/\{link\}/.test(body)) body += '\n\n{link}';
    res.json({ ok: true, subject: String(out.subject || '').slice(0, 200), body, linkLabel: String(out.linkLabel || '').slice(0, 80), page_title: title, page_read: !!pageText });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});
// POST /api/compounder/ai-specialist-autosend/check-link { variant } — ověří odkaz, který půjde do e-mailu/SMS:
// sledovaný odkaz (testovací kód, nic se nelogují) → přesměrování → cílová stránka (HTTP stav, doba odezvy).
router.post('/ai-specialist-autosend/check-link', requireAuth, async (req, res) => {
  try {
    const variant = (req.body || {}).variant === 'schuzka' ? 'schuzka' : 'specialist';
    const cfg = Object.assign({}, AISPEC_AUTOSEND_DEFAULT, (await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null })) || {});
    const link = autosendLink(cfg, variant, 0, 'email');
    const out = { link, steps: [], ok: false };
    const t0 = Date.now();
    let r1; try { r1 = await fetch(link, { redirect: 'manual', signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'HolyOS-link-check' } }); } catch (e) { out.error = 'Odkaz se nepodařilo otevřít: ' + e.message; return res.json(out); }
    const loc = r1.headers.get('location') || '';
    out.steps.push({ url: link, status: r1.status, location: loc });
    if (r1.status >= 300 && r1.status < 400 && loc) {
      const target = new URL(loc, link).toString(); out.target = target;
      let r2; try { r2 = await fetch(target, { redirect: 'follow', signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'HolyOS-link-check' } }); } catch (e) { out.error = 'Cílová stránka nejde otevřít: ' + e.message; return res.json(out); }
      out.steps.push({ url: target.split('?')[0], status: r2.status }); out.final_status = r2.status; out.ok = r2.status >= 200 && r2.status < 300;
      if (!out.ok) out.error = 'Cílová stránka vrací HTTP ' + r2.status;
    } else if (r1.status >= 200 && r1.status < 300) { out.target = link; out.final_status = r1.status; out.ok = true; }
    else out.error = 'Odkaz vrací HTTP ' + r1.status + (r1.status === 404 ? ' (neplatný nebo expirovaný odkaz)' : '');
    out.ms = Date.now() - t0;
    res.json(out);
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});
// POST /api/compounder/ai-specialist-autosend/test-email { variant, to, from?, subject?, body? }
// Testovací e-mail varianty (specialista / schůzka) tak, jak ho dostane lead – i s neuloženým textem a zvoleným odesílatelem.
router.post('/ai-specialist-autosend/test-email', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const to = String(b.to || (req.user && req.user.email) || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ ok: false, error: 'Zadej platnou adresu pro test' });
    const variant = b.variant === 'schuzka' ? 'schuzka' : 'specialist';
    const cfg = Object.assign({}, AISPEC_AUTOSEND_DEFAULT, (await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null })) || {});
    const from = String(b.from || '').trim() || await funnelMailFrom(variant);
    if (!from) return res.status(400).json({ ok: false, error: 'Není nastavený odesílatel' });
    const lead = { id: 0, name: String(b.name || 'Jan Novák') };
    let subject, body, link, linkLabel, preheader = null;
    if (variant === 'schuzka') {
      const ov = {}; if (b.subject) ov.schuzkaEmailSubject = String(b.subject); if (b.body) ov.schuzkaEmailBody = String(b.body); if (b.linkLabel) ov.schuzkaEmailLinkLabel = String(b.linkLabel);
      const m = buildSchuzkaEmail(lead, cfg, ov); subject = m.subject; body = m.body; link = m.link; linkLabel = m.linkLabel; preheader = m.preheader;
    } else {
      link = autosendLink(cfg, 'specialist', 0, 'email'); linkLabel = 'Zeptat se specialisty';
      { const se = await specialistEmail(lead.name, link, { subject: b.subject, body: b.body, linkLabel: b.linkLabel }); subject = se.subject; body = se.body; linkLabel = se.linkLabel; }
    }
    const r = await sendMail({ to, subject: '[TEST] ' + subject, body, from, fromName: '💧 PRÁDLOMATY 💧', link, linkLabel, preheader, brand: 'pradlomaty', campaignId: 'test-' + variant });
    if (!r || r.sent === false) return res.status(400).json({ ok: false, error: (r && (r.error || r.skipped)) || 'neodesláno' });
    res.json({ ok: true, to, from, via: r.via || null });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/compounder/schuzka-sms-stats — odeslané SMS „schůzka" + otevření + rezervace.
router.get('/schuzka-sms-stats', requireAuth, async (req, res, next) => {
  try {
    const rows = await prisma.compounderLead.findMany({
      where: { OR: [{ schuzka_sms_sent_at: { not: null } }, { schuzka_email_sent_at: { not: null } }] },
      select: { id: true, name: true, phone: true, email: true, source: true, owner_person_id: true, is_test: true, status: true,
        schuzka_sms_sent_at: true, schuzka_sms_status: true, schuzka_email_sent_at: true, schuzka_email_status: true,
        schuzka_opened_at: true, schuzka_mode: true, financing_path: true },
      orderBy: [{ schuzka_sms_sent_at: { sort: 'desc', nulls: 'last' } }, { schuzka_email_sent_at: { sort: 'desc', nulls: 'last' } }],
      take: 500,
    });
    const leadIds = rows.map((r) => r.id);
    const resv = leadIds.length ? await prisma.meetingReservation.findMany({
      where: { compounder_lead_id: { in: leadIds }, status: 'booked' },
      select: { compounder_lead_id: true, slot: { select: { starts_at: true } } },
    }).catch(() => []) : [];
    const resvBy = {}; resv.forEach((r) => { resvBy[r.compounder_lead_id] = r.slot.starts_at; });
    // Odkud lead přišel (sms / email) — z eventů schuzka_open; starší otevření bez kanálu = „?".
    const openVia = {};
    try {
      const evs = await prisma.compounderEvent.findMany({ where: { event: 'schuzka_open' }, select: { props: true }, orderBy: { created_at: 'asc' }, take: 20000 });
      evs.forEach((e) => { const lid = e.props && Number(e.props.lead_id); if (!lid) return; const ch = (e.props && e.props.ch) || '?'; (openVia[lid] = openVia[lid] || new Set()).add(ch); });
    } catch (e) { /* bez eventů */ }
    const real = rows.filter((r) => !r.is_test);
    // Neodeslané / přeskočené (posledních 14 dní) — aby bylo vidět, PROČ někomu SMS/e-mail nešel.
    let skipped = [];
    try {
      const since = new Date(Date.now() - 14 * 86400000);
      const evs = await prisma.compounderEvent.findMany({ where: { event: { in: ['outreach_skip', 'outreach_error'] }, created_at: { gte: since } }, orderBy: { created_at: 'desc' }, take: 300 });
      const ids = Array.from(new Set(evs.map((e) => Number(e.props && e.props.lead_id)).filter(Boolean)));
      const leads = ids.length ? await prisma.compounderLead.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, phone: true, email: true, is_test: true, owner_person_id: true, schuzka_sms_sent_at: true, schuzka_email_sent_at: true, ai_specialist_sms_sent_at: true } }) : [];
      const byId = {}; leads.forEach((l) => { byId[l.id] = l; });
      skipped = evs.map((e) => { const p = e.props || {}; const l = byId[Number(p.lead_id)] || {}; return { at: e.created_at, kind: e.event === 'outreach_error' ? 'chyba' : 'přeskočeno', variant: p.variant, reason: p.reason, lead_id: Number(p.lead_id), name: l.name, phone: l.phone, email: l.email, is_test: l.is_test, sentLater: !!(l.schuzka_sms_sent_at || l.schuzka_email_sent_at || l.ai_specialist_sms_sent_at) }; });
    } catch (e) { skipped = []; }
    res.json({
      ok: true,
      skipped,
      total: real.length,
      opened: real.filter((r) => r.schuzka_opened_at).length,
      booked: real.filter((r) => resvBy[r.id]).length,
      emailed: real.filter((r) => r.schuzka_email_sent_at).length,
      list: rows.map((r) => ({ id: r.id, name: r.name, phone: r.phone, email: r.email, source: r.source, is_test: r.is_test, status: r.status,
        sentAt: r.schuzka_sms_sent_at || r.schuzka_email_sent_at, smsStatus: r.schuzka_sms_sent_at ? (r.schuzka_sms_status || 'odesláno') : null,
        emailSentAt: r.schuzka_email_sent_at, emailStatus: r.schuzka_email_status, opened: !!r.schuzka_opened_at,
        openedVia: openVia[r.id] ? Array.from(openVia[r.id]) : [],
        bookedAt: resvBy[r.id] || null, mode: r.schuzka_mode, financing_path: r.financing_path })),
    });
  } catch (err) { next(err); }
});

// Rychlá AI analýza kontaktů, kteří chatovali s AI specialistou (jen leady přihlášeného obchodníka).
//   ?scope=all → VŠICHNI, kdo kdy chatovali; jinak jen DNEŠNÍ.
router.get('/ai-specialist-today-analysis', requireAuth, async (req, res, next) => {
  try {
    const meId = req.user && req.user.person ? req.user.person.id : null;
    const all = req.query.scope === 'all';
    const tz = process.env.VELIN_TZ || 'Europe/Prague';
    const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const since = new Date(dayKey + 'T00:00:00Z');
    const msgWhere = all ? { role: 'user' } : { role: 'user', created_at: { gte: since } };
    const userMsgs = await prisma.aiSpecialistMessage.findMany({ where: msgWhere, select: { lead_id: true } });
    const chatIds = [...new Set(userMsgs.map((m) => m.lead_id))];
    const noneMsg = all ? 'Zatím s chatem nikdo nepsal.' : 'Dnes zatím nikdo nechatoval.';
    if (!chatIds.length) return res.json({ ok: true, analysis: noneMsg, count: 0 });
    const where = { id: { in: chatIds }, is_test: false };
    if (meId) where.owner_person_id = meId; // jen moje kontakty (když nemám person, vezmu všechny)
    const leads = await prisma.compounderLead.findMany({ where, select: { id: true, name: true, email: true, phone: true } });
    if (!leads.length) return res.json({ ok: true, analysis: all ? 'U tvých kontaktů zatím nikdo nechatoval.' : 'Dnes u tvých kontaktů nikdo nechatoval.', count: 0 });
    // Sesbírej krátké přepisy chatů (max ~24 zpráv na leada).
    const maxLeads = all ? 25 : 15;
    const truncated = leads.length > maxLeads;
    const blocks = [];
    for (const l of leads.slice(0, maxLeads)) {
      const rows = await prisma.aiSpecialistMessage.findMany({ where: { lead_id: l.id }, orderBy: { created_at: 'asc' }, take: 60 });
      const t = rows.slice(-24).map((r) => (r.role === 'user' ? 'Zákazník: ' : 'AI: ') + r.text).join('\n');
      blocks.push('### ' + (l.name || l.email || ('lead #' + l.id)) + (l.phone ? ' (' + l.phone + ')' : '') + '\n' + t);
    }
    const transcript = blocks.join('\n\n').slice(0, 14000);
    const agent = require('../services/voice/agent');
    const keyLabel = all ? '🎯 KLÍČOVÝ ZÁKAZNÍK:' : '🎯 KLÍČOVÝ ZÁKAZNÍK DNE:';
    const introLabel = all ? 'přepisy chatů zákazníků s AI specialistou (všichni, kdo kdy psali)' : 'přepisy dnešních chatů zákazníků s AI specialistou';
    const stepLabel = all ? 'KONKRÉTNÍ další krok (zavolat/schůzka/poslat co)' : 'KONKRÉTNÍ další krok na zítřejší ráno (zavolat/schůzka/poslat co)';
    const { text } = await agent.runTurn({
      system: 'Jsi obchodní kouč pro prodejce prádlomatů. Dostaneš ' + introLabel + '. '
        + 'ZAČNI blokem „' + keyLabel + '" — vyber JEDEN nejperspektivnější kontakt (nejvíc zahřátý / nejblíž k rozhodnutí / největší potenciál), napiš jméno a ve 2–3 větách proč je klíčový a co s ním udělat jako první. '
        + 'Pak nadpis „Ostatní kontakty:" a pro KAŽDÝ další kontakt stručně (1–3 řádky): co chce, jak je zahřátý, a ' + stepLabel + '. '
        + 'Seřaď kontakty od nejnadějnějšího po nejméně nadějný. '
        + 'Piš čistý text bez markdownu (žádné hvězdičky ani mřížky), přehledně, každý kontakt vlastní blok.',
      history: [],
      userText: transcript,
      maxTokens: all ? 1400 : 900,
    });
    let analysis = String(text || '').replace(/\*\*/g, '').replace(/(^|\n)#{1,6}\s*/g, '$1');
    if (truncated) analysis += '\n\n(Analyzováno prvních ' + maxLeads + ' z ' + leads.length + ' kontaktů.)';
    res.json({ ok: true, analysis, count: leads.length });
  } catch (err) {
    // Srozumitelná hláška místo syrové chyby (např. došlý kredit AI).
    try {
      const { humanizeAiError } = require('../services/anthropic-retry');
      return res.json({ ok: true, analysis: '⚠️ ' + humanizeAiError(err), count: 0, ai_error: true });
    } catch (_) { next(err); }
  }
});

// Kompletní statistika AI specialisty: odeslané odkazy → otevření → chat → schůzky/zavolání.
router.get('/ai-specialist-stats', requireAuth, async (req, res, next) => {
  try {
    // Testovací kontakty (is_test) do statistik nepočítáme.
    const testRows = await prisma.compounderLead.findMany({ where: { is_test: true }, select: { id: true } });
    const testIds = new Set(testRows.map((l) => l.id));
    const notTest = { notIn: [...testIds] };
    const sentLeads = await prisma.compounderLead.findMany({
      where: { ai_specialist_sms_sent_at: { not: null }, is_test: false },
      select: { ai_specialist_sms_status: true, ai_specialist_opened_at: true, source: true, ai_specialist_sms_channel: true },
    });
    const sent = sentLeads.length;
    const sentStatus = {};
    let openedOfSent = 0;
    const sentBySource = {};
    let sentPhone = 0, sentGateway = 0;
    sentLeads.forEach((r) => {
      const s = r.ai_specialist_sms_status || 'odesláno';
      sentStatus[s] = (sentStatus[s] || 0) + 1;
      if (r.ai_specialist_opened_at) openedOfSent += 1;
      const src = r.source || 'jiný';
      sentBySource[src] = (sentBySource[src] || 0) + 1;
      if (r.ai_specialist_sms_channel === 'phone') sentPhone += 1;
      else sentGateway += 1; // 'gateway' i starší bez příznaku
    });

    const [showCount, openedTotal, summaries, totalMessages, emailSent, meetEv, callEv, openSmsEv, openEmailEv] = await Promise.all([
      prisma.compounderLead.count({ where: { show_ai_specialist: true, is_test: false } }),
      prisma.compounderLead.count({ where: { ai_specialist_opened_at: { not: null }, is_test: false } }),
      prisma.compounderLead.count({ where: { ai_specialist_summary: { not: null }, is_test: false } }),
      prisma.aiSpecialistMessage.count({ where: { lead_id: notTest } }),
      prisma.compounderLead.count({ where: { ai_specialist_email_sent_at: { not: null }, is_test: false } }),
      prisma.compounderEvent.findMany({ where: { event: 'meeting_notified' }, select: { props: true } }),
      prisma.compounderEvent.findMany({ where: { event: 'callback_notified' }, select: { props: true } }),
      prisma.compounderEvent.findMany({ where: { event: 'aispec_open_sms' }, select: { props: true } }),
      prisma.compounderEvent.findMany({ where: { event: 'aispec_open_email' }, select: { props: true } }),
    ]);
    const notTestEvent = (e) => e.props && !testIds.has(Number(e.props.lead_id));
    const meetingSet = new Set(meetEv.filter(notTestEvent).map((e) => Number(e.props.lead_id)));
    const callbackSet = new Set(callEv.filter(notTestEvent).map((e) => Number(e.props.lead_id)));
    const meeting = meetingSet.size;
    const callback = callbackSet.size;
    const smsOpenSet = new Set(openSmsEv.filter(notTestEvent).map((e) => Number(e.props.lead_id)));
    const emailOpenSet = new Set(openEmailEv.filter(notTestEvent).map((e) => Number(e.props.lead_id)));
    const openedSms = smsOpenSet.size;
    const openedEmail = emailOpenSet.size;

    let chattedLeads = 0, userMessages = 0;
    let chattedSet = new Set();
    try {
      const groups = await prisma.aiSpecialistMessage.groupBy({ by: ['lead_id'], where: { role: 'user' }, _count: { _all: true } });
      const real = groups.filter((g) => !testIds.has(g.lead_id));
      chattedLeads = real.length;
      userMessages = real.reduce((s, g) => s + (g._count._all || 0), 0);
      chattedSet = new Set(real.map((g) => g.lead_id));
    } catch (_) { /* groupBy fallback */ }

    // Rozpad kanálů (SMS vs e-mail) — zapojení se přiřadí podle toho, kterým
    // odkazem lead otevřel specialistu (?c=sms / ?c=email).
    const inter = (setA, setB) => { let n = 0; setA.forEach((x) => { if (setB.has(x)) n++; }); return n; };
    const channels = {
      sms: {
        sent,
        opened: openedSms,
        chatted: inter(smsOpenSet, chattedSet),
        meeting: inter(smsOpenSet, meetingSet),
        callback: inter(smsOpenSet, callbackSet),
      },
      email: {
        sent: emailSent,
        opened: openedEmail,
        chatted: inter(emailOpenSet, chattedSet),
        meeting: inter(emailOpenSet, meetingSet),
        callback: inter(emailOpenSet, callbackSet),
      },
    };
    const chpct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
    channels.sms.rates = { openOfSent: chpct(channels.sms.opened, channels.sms.sent), chatOfOpened: chpct(channels.sms.chatted, channels.sms.opened) };
    channels.email.rates = { openOfSent: chpct(channels.email.opened, channels.email.sent), chatOfOpened: chpct(channels.email.chatted, channels.email.opened) };

    const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
    res.json({
      ok: true,
      sent,                       // kolika lidem odešel odkaz (SMS) celkem
      sentPhone,                  // z toho z telefonu obchodníka
      sentGateway,                // z toho přes bránu (GoSMS/Twilio)
      emailSent,                  // kolika lidem odešel odkaz E-MAILEM
      openedSms,                  // otevřeli přes SMS link
      openedEmail,                // otevřeli přes e-mail link
      sentStatus,                 // rozpad doručení
      sentBySource,               // podle zdroje (reklama/…)
      showCount,                  // kolik leadů má specialistu zpřístupněného
      opened: openedTotal,        // kolik lidí otevřelo odkaz
      openedOfSent,               // z odeslaných kolik otevřelo
      chattedLeads,               // kolik lidí reálně chatovalo
      userMessages,               // počet zpráv od zákazníků
      totalMessages,              // celkem zpráv v chatech
      summaries,                  // kolik má AI shrnutí
      meetingRequests: meeting,   // zájem o schůzku
      callbackRequests: callback, // žádost o zavolání
      channels,                   // samostatné vyhodnocení SMS vs e-mail (trychtýř)
      rates: {
        openOfSent: pct(openedOfSent, sent),
        chatOfOpened: pct(chattedLeads, openedTotal),
        chatOfSent: pct(chattedLeads, sent),
        meetingOfChat: pct(meeting, chattedLeads),
      },
    });
  } catch (err) { next(err); }
});

// Statistika odeslaných SMS s odkazem na AI specialistu (kolik a komu).
router.get('/ai-specialist-sms-stats', requireAuth, async (req, res, next) => {
  try {
    const rows = await prisma.compounderLead.findMany({
      where: { ai_specialist_sms_sent_at: { not: null }, is_test: false },
      select: { id: true, name: true, phone: true, source: true, owner_person_id: true, ai_specialist_sms_sent_at: true, ai_specialist_sms_status: true, ai_specialist_opened_at: true },
      orderBy: { ai_specialist_sms_sent_at: 'desc' },
      take: 1000,
    });
    // „Otevřel" počítáme JEN z kliknutí na odkaz z SMS (event aispec_open_sms, odkaz má ?c=sms).
    // Obecné ai_specialist_opened_at se zapisuje i při otevření z e-mailu / portálu / HolyOS,
    // a tím dřív nafukovalo konverzi SMS.
    const smsOpen = new Set();
    try {
      const evs = await prisma.compounderEvent.findMany({ where: { event: 'aispec_open_sms' }, select: { props: true }, take: 20000 });
      evs.forEach((e) => { const lid = e.props && e.props.lead_id; if (lid) smsOpen.add(Number(lid)); });
    } catch (e) { /* bez eventů = 0 otevření z SMS */ }
    const byStatus = {};
    let opened = 0, openedAny = 0;
    rows.forEach((r) => {
      const s = r.ai_specialist_sms_status || 'odesláno';
      byStatus[s] = (byStatus[s] || 0) + 1;
      if (smsOpen.has(r.id)) opened += 1;
      if (r.ai_specialist_opened_at) openedAny += 1;
    });
    res.json({
      ok: true,
      total: rows.length,
      opened,          // otevřeno z SMS (srovnatelné se schůzkou)
      openedAny,       // otevřeno jakkoli (e-mail, portál, HolyOS…) — jen pro informaci
      byStatus,
      list: rows.map((r) => ({
        id: r.id, name: r.name, phone: r.phone, source: r.source,
        sentAt: r.ai_specialist_sms_sent_at, status: r.ai_specialist_sms_status || 'odesláno',
        opened: smsOpen.has(r.id),
        openedAny: !!r.ai_specialist_opened_at,
      })),
    });
  } catch (err) { next(err); }
});

// Evidence NEodeslání (přeskočeno pravidly / chyba brány) — event u leada, aby to bylo vidět v HolyOS.
function logOutreach(leadId, variant, kind, reason) {
  try {
    console.log('[' + variant + '-autosend] lead', leadId, '—', kind + ':', reason);
    prisma.compounderEvent.create({ data: { sid: 'server', event: 'outreach_' + kind, path: '/autosend', props: { lead_id: leadId, variant, reason: String(reason || '').slice(0, 300) } } }).catch(() => {});
  } catch (e) { /* best-effort */ }
}

// Automatické odeslání SMS specialisty na nový lead dle pravidel (volá se po vzniku leada z reklamy).
async function autosendAiSpecialistSms(lead, opts) {
  try {
    opts = opts || {}; if (!lead || !lead.id) return;
    let cfg = await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null });
    if (!cfg || !cfg.enabled) return logOutreach(lead.id, 'specialist', 'skip', 'automat je vypnutý');
    cfg = await cfgForLead(cfg, lead); // jazyková varianta (PL texty a stránka)
    const skip = (why) => logOutreach(lead.id, 'specialist', 'skip', why);
    // Pojistka: jednomu leadovi se pošle jen JEDNA varianta (specialista NEBO schůzka).
    if (lead.outreach_variant || lead.schuzka_sms_sent_at || lead.schuzka_email_sent_at) return skip('už osloveno variantou „' + (lead.outreach_variant || 'schuzka') + '"');
    if (Array.isArray(cfg.sources) && cfg.sources.length && cfg.sources.indexOf(lead.source || '') === -1) return skip('zdroj „' + (lead.source || '?') + '" není v pravidlech');
    if (cfg.onlyNew && (lead.status || 'new') !== 'new') return skip('stav není Nový');
    // Routing per obchodník: leadům vybraných obchodníků jde varianta „schůzka" (SMS + e-mail).
    // Kontroluje se PŘED telefonem, aby e-mail odešel i leadovi bez čísla.
    if (Array.isArray(cfg.schuzkaOwnerPersonIds) && cfg.schuzkaOwnerPersonIds.indexOf(lead.owner_person_id) !== -1) {
      if (opts.only !== 'email') await sendSchuzkaSmsAuto(lead, cfg);
      if (opts.only !== 'sms') await sendSchuzkaEmailAuto(lead, cfg);
      return;
    }
    if (opts.only === 'email') return;
    if (!lead.phone) return skip('chybí telefon');
    if (Array.isArray(cfg.ownerPersonIds) && cfg.ownerPersonIds.length && cfg.ownerPersonIds.indexOf(lead.owner_person_id) === -1) return skip('obchodník není ve výběru');
    if (lead.ai_specialist_sms_sent_at) return skip('SMS už odeslána');
    if (cfg.skipBlacklist && !String(lead.meta_lead_id || '').startsWith('test-')) { const blocked = await _isBlocked(lead.email, lead.phone).catch(() => false); if (blocked) return skip('black list'); }
    await prisma.compounderLead.update({ where: { id: lead.id }, data: { show_ai_specialist: true } }).catch(() => {});
    const link = autosendLink(cfg, 'specialist', lead.id, 'sms');
    const tpl = String(cfg.text || 'PRADLOMATY-info: {link}');
    const text = tpl.indexOf('{link}') !== -1 ? tpl.replace('{link}', link) : (tpl + ' ' + link);
    const sms = require('../services/voice/sms');
    const sid = await sms.sendSms(lead.phone, text, { context: 'specialist', leadId: lead.id });
    await prisma.compounderLead.update({
      where: { id: lead.id },
      data: {
        ai_specialist_sms_sent_at: new Date(),
        ai_specialist_sms_id: String(sid || ''),
        ai_specialist_sms_status: 'odesláno',
        ai_specialist_sms_channel: 'gateway',
        outreach_variant: 'specialist',
        marketing_status: 'osloven_specialista', // marketingový stav; CRM `status` se nemění
      },
    }).catch(() => {});
    console.log('[aispec-autosend] SMS specialisty odeslána na lead', lead.id, '→ marketing_status osloven_specialista');
    require('../services/ads/funnel-events').record('sms', lead.id, { variant: 'specialist', channel: 'sms', to: lead.phone, text: String(text || '').slice(0, 600), msg_id: String(sid || ''), link });
  } catch (e) { logOutreach(lead && lead.id, 'specialist', 'error', 'SMS brána: ' + e.message); }
}

// Automatické odeslání SMS s odkazem na „cestu k rozhodnutí" (rezervace termínu) —
// varianta pro obchodníky v cfg.schuzkaOwnerPersonIds. Pojistka + black list stejně jako specialista.
async function sendSchuzkaSmsAuto(lead, cfg) {
  try {
    if (!lead || !lead.id) return;
    if (!lead.phone) return logOutreach(lead.id, 'schuzka', 'skip', 'chybí telefon (SMS)');
    if (lead.outreach_variant || lead.schuzka_sms_sent_at) return logOutreach(lead.id, 'schuzka', 'skip', 'už osloveno (' + (lead.outreach_variant || 'schuzka') + ')');
    if (cfg && cfg.skipBlacklist && !String(lead.meta_lead_id || '').startsWith('test-')) { const blocked = await _isBlocked(lead.email, lead.phone).catch(() => false); if (blocked) return logOutreach(lead.id, 'schuzka', 'skip', 'black list'); }
    const link = autosendLink(cfg, 'schuzka', lead.id, 'sms');
    const tpl = String((cfg && cfg.schuzkaText) || 'PRADLOMATY: vyberte si termin schuzky {link}');
    const text = tpl.indexOf('{link}') !== -1 ? tpl.replace('{link}', link) : (tpl + ' ' + link);
    const sms = require('../services/voice/sms');
    const sid = await sms.sendSms(lead.phone, text, { context: 'schuzka', leadId: lead.id });
    await prisma.compounderLead.update({
      where: { id: lead.id },
      data: {
        schuzka_sms_sent_at: new Date(),
        schuzka_sms_id: String(sid || ''),
        schuzka_sms_status: 'odesláno',
        schuzka_sms_channel: 'gateway',
        outreach_variant: 'schuzka',
        marketing_status: 'osloven_schuzka',
      },
    }).catch(() => {});
    console.log('[schuzka-autosend] SMS „cesta k rozhodnutí" odeslána na lead', lead.id);
    require('../services/ads/funnel-events').record('sms', lead.id, { variant: 'schuzka', channel: 'sms', to: lead.phone, text: String(text || '').slice(0, 600), msg_id: String(sid || ''), link });
  } catch (e) { logOutreach(lead && lead.id, 'schuzka', 'error', 'SMS brána: ' + e.message); }
}

// Automatický E-MAIL k variantě „schůzka" (spolu s SMS; má-li lead e-mail a je-li zapnuto).
async function sendSchuzkaEmailAuto(lead, cfg) {
  try {
    if (!lead || !lead.id) return;
    if (!cfg || !cfg.schuzkaEmailEnabled) return;
    if (!lead.email) return logOutreach(lead.id, 'schuzka', 'skip', 'chybí e-mail (e-mail)');
    if (lead.outreach_variant === 'specialist' || lead.schuzka_email_sent_at) return logOutreach(lead.id, 'schuzka', 'skip', 'e-mail už odeslán / osloven specialistou');
    if (cfg.skipBlacklist && !String(lead.meta_lead_id || '').startsWith('test-')) { const blocked = await _isBlocked(lead.email, lead.phone).catch(() => false); if (blocked) return logOutreach(lead.id, 'schuzka', 'skip', 'black list (e-mail)'); }
    const from = await funnelMailFrom('schuzka', cfg); // cfg je u PL leadů přeložená (plOverlay) → polský odesílatel
    if (!from) return logOutreach(lead.id, 'schuzka', 'error', 'není nastavený odesílatel e-mailu');
    const m = buildSchuzkaEmail(lead, cfg);
    const r = await sendMail({ to: lead.email, subject: m.subject, body: m.body, from, fromName: '💧 PRÁDLOMATY 💧', link: m.link, linkLabel: m.linkLabel, trackingPixel: mailOpenPixel(lead.id, 'schuzka'), preheader: m.preheader, brand: 'pradlomaty', leadId: lead.id, campaignId: 'funnel-schuzka' });
    await prisma.compounderLead.update({
      where: { id: lead.id },
      data: { schuzka_email_sent_at: new Date(), schuzka_email_status: (r && r.sent) ? 'odesláno' : ('neodesláno: ' + ((r && r.error) || r.skipped || '?')).slice(0, 40), outreach_variant: 'schuzka', marketing_status: 'osloven_schuzka' },
    }).catch(() => {});
    if (!r || !r.sent) logOutreach(lead.id, 'schuzka', 'error', 'e-mail: ' + ((r && (r.error || r.skipped)) || '?'));
    else { console.log('[schuzka-autosend-email] e-mail „cesta k rozhodnutí" odeslán na lead', lead.id); require('../services/ads/funnel-events').record('email', lead.id, { variant: 'schuzka', channel: 'email', to: lead.email, subject: String(m.subject || '').slice(0, 200), text: String(m.body || '').slice(0, 1500), from, link: m.link }); }
  } catch (e) { logOutreach(lead && lead.id, 'schuzka', 'error', 'e-mail: ' + e.message); }
}

// Automatické odeslání E-MAILU se specialistou novému reklamnímu leadovi
// (stejná pravidla jako SMS: zdroj z reklamy, vybraní obchodníci, jen nové).
// opts.manual = ruční / kampaňové odeslání z funelu (tlačítko Spustit kampaň): pravidla automatu (zdroj, jen nové, obchodníci, vypínač) se neuplatní,
// platí jen pojistky (e-mail existuje, už neodesláno, black list). Důvod přeskočení se zapíše jako událost outreach_skip.
async function autosendAiSpecialistEmail(lead, opts) {
  try {
    if (!lead || !lead.id) return;
    const manual = !!(opts && opts.manual);
    let cfg = (await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null })) || (manual ? {} : null);
    // Dřív tichý návrat → lead pak ve funelu visel jako „Zatím nezpracováno". Teď se důvod zapíše (outreach_skip).
    if (!cfg || (!cfg.emailEnabled && !manual)) { if (lead.email) prisma.compounderEvent.create({ data: { sid: 'lead:' + lead.id, event: 'outreach_skip', path: '/autosend', props: { lead_id: lead.id, reason: 'automatický e-mail je vypnutý (Rozdělení/E-mail není zapnutý v pravidlech)', channel: 'email' } } }).catch(() => {}); return; }
    cfg = await cfgForLead(cfg, lead); // jazyková varianta (PL texty a stránka)
    const skip = (why) => { console.log('[aispec-autosend-email] lead', lead.id, '— přeskočeno:', why); prisma.compounderEvent.create({ data: { sid: 'lead:' + lead.id, event: 'outreach_skip', path: '/autosend', props: { lead_id: lead.id, reason: why, channel: 'email' } } }).catch(() => {}); };
    if (!lead.email) return skip('chybí e-mail');
    // Pojistka: lead obchodníka s variantou „schůzka" nedostane specialistu (ani e-mailem).
    // Skryté filtry podle obchodníka (z doby před funelem) se u e-mailu už NEuplatňují – o tom, kdo e-mail dostane, rozhoduje cesta ve funelu
    // (Rozdělení leadů → Seznam → E-mail). Dřív právě ony tiše zastavovaly nové leady (zejména Tomáše a Jana).
    if (lead.outreach_variant === 'schuzka' || lead.schuzka_sms_sent_at || lead.schuzka_email_sent_at) return skip('už osloveno variantou schůzka');
    if (!manual && Array.isArray(cfg.sources) && cfg.sources.length && cfg.sources.indexOf(lead.source || '') === -1) return skip('zdroj „' + (lead.source || '?') + '" není v pravidlech');
    if (!manual && cfg.onlyNew && (lead.status || 'new') !== 'new' && lead.status !== 'odeslan_specialista') return skip('CRM stav není Nový');
    if (lead.ai_specialist_email_sent_at) return skip('e-mail už odeslán');
    if (cfg.skipBlacklist && !String(lead.meta_lead_id || '').startsWith('test-')) { const blocked = await _isBlocked(lead.email, lead.phone).catch(() => false); if (blocked) return skip('black list'); }
    await prisma.compounderLead.update({ where: { id: lead.id }, data: { show_ai_specialist: true } }).catch(() => {});
    const from = await funnelMailFrom('specialist', cfg);
    if (!from) return skip('není nastavený odesílatel');
    const link = autosendLink(cfg, 'specialist', lead.id, 'email');
    const { subject, body, linkLabel: spLabel } = await specialistEmail(lead && lead.name, link, undefined, cfg._lang);
    await sendMail({ to: lead.email, subject, body, from, fromName: '💧 PRÁDLOMATY 💧', link, linkLabel: spLabel, brand: 'pradlomaty', trackingPixel: mailOpenPixel(lead.id, 'specialist'), leadId: lead.id, campaignId: 'funnel-specialist' });
    await prisma.compounderLead.update({
      where: { id: lead.id },
      data: { ai_specialist_email_sent_at: new Date(), ai_specialist_email_status: 'odesláno', marketing_status: 'osloven_specialista' },
    }).catch(() => {});
    console.log('[aispec-autosend-email] e-mail specialisty odeslán na lead', lead.id);
    require('../services/ads/funnel-events').record('email', lead.id, { variant: 'specialist', channel: 'email', to: lead.email, subject: String(subject || '').slice(0, 200), text: String(body || '').slice(0, 1500), from, link });
  } catch (e) {
    console.warn('[aispec-autosend-email] selhalo:', e.message);
    try { prisma.compounderEvent.create({ data: { sid: 'lead:' + (lead && lead.id), event: 'outreach_skip', path: '/autosend', props: { lead_id: lead && lead.id, reason: 'chyba e-mailu: ' + String(e.message).slice(0, 200), channel: 'email' } } }).catch(() => {}); } catch (_) { /* best-effort */ }
  }
}

// ─── Znalostní báze AI specialisty (nahrané podklady = závazný zdroj dat) ──────
const knowledgeUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 8 } });

// Oddělené znalostní báze podle kontextu: 'specialist' (chat) | 'inbound' | 'outbound'.
function knScope(req) {
  const s = String((req.query && req.query.scope) || (req.body && req.body.scope) || 'specialist');
  if (['inbound', 'outbound', 'specialist'].indexOf(s) !== -1) return s;
  if (/^inbound:[A-Za-z0-9_-]{1,60}$/.test(s)) return s; // per-linka příchozí podklady (infolinka)
  if (/^outbound:[A-Za-z0-9_-]{1,60}$/.test(s)) return s; // per-kampaň podklady (UUID kampaně)
  return 'specialist';
}
function knKey(scope) { return require('../services/compounder/ai-context').docsSettingKey(scope); }
// Složka pro originály nahraných podkladů (persistentní volume data/). Umožní stažení do PC.
function aiDocsDir(scope) {
  const path = require('path');
  const safe = String(scope || 'specialist').replace(/[^a-z0-9._-]/gi, '_');
  return path.join(__dirname, '..', 'data', 'ai-docs', safe);
}
function safeDocName(name) {
  return String(name || 'soubor').replace(/[\\/\x00-\x1f]/g, '_').slice(0, 150) || 'soubor';
}
async function loadAiSpecDocs(scope) {
  try {
    const raw = await getSetting(knKey(scope), { type: 'json', defaultValue: [] });
    return Array.isArray(raw) ? raw : [];
  } catch (_) { return []; }
}
async function saveAiSpecDocs(docs, uid, scope) {
  await setSetting(knKey(scope), docs, { type: 'json', userId: uid });
}
function docsMeta(docs) {
  return (docs || []).map((d) => ({
    name: d.name,
    chars: (d.text || '').length,
    at: d.at || null,
    truncated: (d.text || '').includes('…[zkráceno]'),
    hasFile: !!d.hasFile,
  }));
}

// GET — seznam nahraných podkladů
router.get('/ai-specialist-knowledge', requireAuth, async (req, res, next) => {
  try {
    const kn = require('../services/compounder/knowledge');
    const scope = knScope(req);
    const docs = await loadAiSpecDocs(scope);
    const total = docs.reduce((s, d) => s + (d.text || '').length, 0);
    res.json({ ok: true, scope, files: docsMeta(docs), totalChars: total, perDocMax: kn.PER_DOC_MAX, totalMax: kn.TOTAL_MAX });
  } catch (err) { next(err); }
});

// GET /file — stažení originálu podkladu do PC (fallback: vytažený text jako .txt)
router.get('/ai-specialist-knowledge/file', requireAuth, async (req, res, next) => {
  try {
    const scope = knScope(req);
    const name = String(req.query.name || '');
    if (!name) return res.status(400).json({ ok: false, error: 'Chybí název' });
    const fs = require('fs'); const path = require('path');
    const p = path.join(aiDocsDir(scope), safeDocName(name));
    if (fs.existsSync(p)) return res.download(p, name);
    // Fallback: originál nemáme (starší nahrání) → pošli vytažený text jako .txt.
    const docs = await loadAiSpecDocs(scope);
    const d = docs.find((x) => x.name === name);
    if (!d) return res.status(404).json({ ok: false, error: 'Soubor nenalezen' });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(name) + '.txt"');
    return res.send(d.text || '');
  } catch (err) { next(err); }
});

// POST — nahrání jednoho či více podkladů (extrahuje text a přidá do báze)
router.post('/ai-specialist-knowledge', requireAuth, knowledgeUpload.array('files'), async (req, res) => {
  try {
    const kn = require('../services/compounder/knowledge');
    const uid = req.user && req.user.id;
    const scope = knScope(req);
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ ok: false, error: 'Žádný soubor' });
    let docs = await loadAiSpecDocs(scope);
    const added = [];
    const errors = [];
    for (const f of files) {
      try {
        const text = kn.clean(await kn.extractText(f.buffer, f.originalname), kn.PER_DOC_MAX);
        if (!text.trim()) { errors.push(f.originalname + ': nepodařilo se přečíst text'); continue; }
        // Ulož originál na disk (pro stažení do PC) — best effort.
        let hasFile = false;
        try {
          const fs = require('fs'); const path = require('path');
          const dir = aiDocsDir(scope); fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, safeDocName(f.originalname)), f.buffer);
          hasFile = true;
        } catch (e) { /* originál se neuloží, text zůstává */ }
        // stejný název přepíše starší verzi
        docs = docs.filter((d) => d.name !== f.originalname);
        docs.push({ name: f.originalname, at: new Date().toISOString(), text, hasFile });
        added.push(f.originalname);
      } catch (e) {
        errors.push((f.originalname || 'soubor') + ': ' + e.message);
      }
    }
    await saveAiSpecDocs(docs, uid, scope);
    res.json({ ok: true, scope, added, errors, files: docsMeta(docs) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// POST /delete — smaže jeden podklad podle názvu
router.post('/ai-specialist-knowledge/delete', requireAuth, async (req, res, next) => {
  try {
    const scope = knScope(req);
    const name = String((req.body && req.body.name) || '');
    let docs = await loadAiSpecDocs(scope);
    docs = docs.filter((d) => d.name !== name);
    await saveAiSpecDocs(docs, req.user && req.user.id, scope);
    try { const fs = require('fs'); const path = require('path'); fs.unlinkSync(path.join(aiDocsDir(scope), safeDocName(name))); } catch (e) { /* soubor nemusí existovat */ }
    res.json({ ok: true, files: docsMeta(docs) });
  } catch (err) { next(err); }
});

// POST /clear — smaže všechny podklady
router.post('/ai-specialist-knowledge/clear', requireAuth, async (req, res, next) => {
  try {
    await saveAiSpecDocs([], req.user && req.user.id, knScope(req));
    res.json({ ok: true, files: [] });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/:id/send-ai-specialist-sms — pošle leadovi SMS s odkazem na AI specialistu
router.post('/leads/:id/send-ai-specialist-sms', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, phone: true, name: true, show_ai_specialist: true, outreach_variant: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
    if (!lead.phone) return res.status(400).json({ ok: false, error: 'Lead nemá telefonní číslo' });
    if (lead.outreach_variant === 'schuzka') return res.status(409).json({ ok: false, error: 'Tomuto leadovi už byla odeslána varianta „schůzka" — nelze poslat i specialistu (pojistka).' });
    if (!lead.show_ai_specialist) {
      await prisma.compounderLead.update({ where: { id }, data: { show_ai_specialist: true } }).catch(() => {});
    }
    // Odkaz bez „www." → kratší SMS. Text bez diakritiky, aby se vešel do 1 SMS
    // (s diakritikou je limit 70 znaků/SMS; bez diakritiky 160 znaků GSM-7).
    // Použij plnou doménu z portalBase (má platný TLS certifikát). Apex bez „www" cert nemá → ERR_CERT_COMMON_NAME_INVALID.
    const link = specialistShortLink(id, 'sms');
    const custom = (req.body && req.body.text) ? String(req.body.text) : '';
    const body = (custom && custom.indexOf('{link}') !== -1)
      ? custom.replace('{link}', link)
      : ('PRADLOMATY-info: ' + link);
    const sms = require('../services/voice/sms');
    const sid = await sms.sendSms(lead.phone, body, { context: 'specialist', leadId: lead.id });
    const sentAt = new Date();
    await prisma.compounderLead.update({
      where: { id },
      data: { ai_specialist_sms_sent_at: sentAt, ai_specialist_sms_id: String(sid || ''), ai_specialist_sms_status: 'odesláno', ai_specialist_sms_channel: 'gateway', outreach_variant: 'specialist' },
    }).catch(() => {});
    res.json({ ok: true, sid, link, sentAt, status: 'odesláno' });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// POST /api/compounder/leads/:id/send-schuzka-sms — pošle leadovi SMS s odkazem na „cestu k rozhodnutí" (rezervace termínu).
router.post('/leads/:id/send-schuzka-sms', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, phone: true, name: true, outreach_variant: true, schuzka_sms_sent_at: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
    if (!lead.phone) return res.status(400).json({ ok: false, error: 'Lead nemá telefonní číslo' });
    // Pojistka: specialista NEBO schůzka. `force` = testovací odeslání (vědomě ji obejít).
    const force = !!(req.body && req.body.force);
    if (!force && lead.outreach_variant === 'specialist') return res.status(409).json({ ok: false, error: 'Tomuto leadovi už byl odeslán specialista — nelze poslat i schůzku (pojistka). Pro test zaškrtni „Ignorovat pojistku".' });
    if (!force && lead.schuzka_sms_sent_at) return res.status(409).json({ ok: false, error: 'SMS se schůzkou už byla tomuto leadovi odeslána ' + new Date(lead.schuzka_sms_sent_at).toLocaleString('cs-CZ') + '. Pro opakované odeslání zaškrtni „Ignorovat pojistku".' });
    const link = schuzkaShortLink(id);
    const cfg = await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null }).catch(() => null);
    const custom = (req.body && req.body.text) ? String(req.body.text) : String((cfg && cfg.schuzkaText) || '');
    const body = (custom && custom.indexOf('{link}') !== -1) ? custom.replace('{link}', link) : ((custom ? custom + ' ' : 'PRADLOMATY: vyberte si termin schuzky ') + link);
    const sms = require('../services/voice/sms');
    const sid = await sms.sendSms(lead.phone, body, { context: 'schuzka', leadId: lead.id });
    const sentAt = new Date();
    await prisma.compounderLead.update({
      where: { id },
      data: { schuzka_sms_sent_at: sentAt, schuzka_sms_id: String(sid || ''), schuzka_sms_status: 'odesláno', schuzka_sms_channel: 'gateway', outreach_variant: 'schuzka', marketing_status: 'osloven_schuzka' },
    }).catch(() => {});
    res.json({ ok: true, sid, link, sentAt, status: 'odesláno' });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/compounder/schuzka-email-preview?lead_id=&subject=&body=&linkLabel= — HTML náhled e-mailu „schůzka".
router.get('/schuzka-email-preview', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.query.lead_id, 10);
    let lead = Number.isInteger(id) ? await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, name: true, email: true } }) : null;
    if (!lead) lead = { id: 0, name: 'Jan Novák', email: 'jan.novak@example.cz' };
    const cfg = await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null }).catch(() => null);
    const ov = {};
    if (req.query.subject) ov.schuzkaEmailSubject = String(req.query.subject);
    if (req.query.body) ov.schuzkaEmailBody = String(req.query.body);
    if (req.query.linkLabel) ov.schuzkaEmailLinkLabel = String(req.query.linkLabel);
    const m = buildSchuzkaEmail(lead, cfg, ov);
    const { renderEmailHtml } = require('../services/email');
    const html = renderEmailHtml({ title: m.subject, body: m.body, link: m.link, linkLabel: m.linkLabel, preheader: m.preheader, brand: 'pradlomaty' });
    res.set('Content-Type', 'text/html; charset=utf-8').send(html);
  } catch (err) { res.status(500).send('Chyba náhledu: ' + err.message); }
});

// POST /api/compounder/leads/:id/send-schuzka-email — pošle leadovi E-MAIL s odkazem na cestu k rozhodnutí.
// { force?, subject?, body?, linkLabel? } — override textu jen pro toto odeslání (test).
router.post('/leads/:id/send-schuzka-email', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, email: true, name: true, outreach_variant: true, schuzka_email_sent_at: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
    if (!lead.email) return res.status(400).json({ ok: false, error: 'Lead nemá e-mail' });
    const force = !!(req.body && req.body.force);
    if (!force && lead.outreach_variant === 'specialist') return res.status(409).json({ ok: false, error: 'Tomuto leadovi už byl odeslán specialista — nelze poslat i schůzku (pojistka). Pro test zaškrtni „Ignorovat pojistku".' });
    if (!force && lead.schuzka_email_sent_at) return res.status(409).json({ ok: false, error: 'E-mail se schůzkou už byl odeslán ' + new Date(lead.schuzka_email_sent_at).toLocaleString('cs-CZ') + '. Pro opakování zaškrtni „Ignorovat pojistku".' });
    const from = await funnelMailFrom('schuzka');
    if (!from) return res.status(400).json({ ok: false, error: 'Není nastavený odesílatel (COMPOUNDER_SPECIALIST_MAIL_FROM / COMPOUNDER_MAIL_FROM)' });
    const cfg = await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null }).catch(() => null);
    const b = req.body || {};
    const ov = {};
    if (b.subject) ov.schuzkaEmailSubject = String(b.subject);
    if (b.body) ov.schuzkaEmailBody = String(b.body);
    if (b.linkLabel) ov.schuzkaEmailLinkLabel = String(b.linkLabel);
    const m = buildSchuzkaEmail(lead, cfg, ov);
    const r = await sendMail({ to: lead.email, subject: m.subject, body: m.body, from, fromName: '💧 PRÁDLOMATY 💧', link: m.link, linkLabel: m.linkLabel, trackingPixel: mailOpenPixel(lead.id, 'schuzka'), preheader: m.preheader, brand: 'pradlomaty', leadId: lead.id, campaignId: 'funnel-schuzka' });
    if (!r || !r.sent) return res.status(400).json({ ok: false, error: 'E-mail se neodeslal: ' + ((r && (r.error || r.skipped)) || 'neznámá chyba') });
    const sentAt = new Date();
    await prisma.compounderLead.update({
      where: { id },
      data: { schuzka_email_sent_at: sentAt, schuzka_email_status: 'odesláno', outreach_variant: 'schuzka', marketing_status: 'osloven_schuzka' },
    }).catch(() => {});
    res.json({ ok: true, link: m.link, subject: m.subject, sentAt, via: r.via || null, from });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/compounder/ai-specialist-email-preview?lead_id= — HTML náhled e-mailu specialisty (pro srovnání se schůzkou).
router.get('/ai-specialist-email-preview', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.query.lead_id, 10);
    const leadId = Number.isInteger(id) && id > 0 ? id : 0;
    const link = specialistShortLink(leadId, 'email');
    const { subject, body, linkLabel: spLabel } = await specialistEmail('', link);
    const { renderEmailHtml } = require('../services/email');
    res.set('Content-Type', 'text/html; charset=utf-8').send(renderEmailHtml({ title: subject, body, link, linkLabel: spLabel, brand: 'pradlomaty' }));
  } catch (err) { res.status(500).send('Chyba náhledu: ' + err.message); }
});

// POST /api/compounder/leads/:id/send-ai-specialist-email — pošle odkaz na specialistu E-MAILEM.
router.post('/leads/:id/send-ai-specialist-email', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, email: true, name: true, show_ai_specialist: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
    if (!lead.email) return res.status(400).json({ ok: false, error: 'Lead nemá e-mail' });
    const from = await funnelMailFrom('specialist');
    if (!from) return res.status(400).json({ ok: false, error: 'Není nastavený odesílatel (COMPOUNDER_SPECIALIST_MAIL_FROM / COMPOUNDER_MAIL_FROM)' });
    if (!lead.show_ai_specialist) await prisma.compounderLead.update({ where: { id }, data: { show_ai_specialist: true } }).catch(() => {});
    const link = specialistShortLink(id, 'email');
    const { subject, body, linkLabel: spLabel } = await specialistEmail(lead && lead.name, link);
    await sendMail({ to: lead.email, subject, body, from, fromName: '💧 PRÁDLOMATY 💧', link, linkLabel: spLabel, brand: 'pradlomaty', trackingPixel: mailOpenPixel(lead.id, 'specialist'), leadId: lead.id, campaignId: 'funnel-specialist' });
    const sentAt = new Date();
    await prisma.compounderLead.update({ where: { id }, data: { ai_specialist_email_sent_at: sentAt, ai_specialist_email_status: 'odesláno', marketing_status: 'osloven_specialista' } }).catch(() => {});
    res.json({ ok: true, sentAt, link });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/compounder/leads/:id/ai-specialist-mark-phone-sent — obchodník odeslal SMS z TELEFONU.
// Zaeviduje odeslání (kanál 'phone') + přepne stav — aby to bylo ve statistice.
router.post('/leads/:id/ai-specialist-mark-phone-sent', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await prisma.compounderLead.update({
      where: { id },
      data: {
        ai_specialist_sms_sent_at: new Date(),
        ai_specialist_sms_channel: 'phone',
        ai_specialist_sms_status: 'odesláno',
        marketing_status: 'osloven_specialista', // odeslání je jen systémová evidence – CRM stav (status) mění výhradně obchodník
        show_ai_specialist: true,
      },
    }).catch(() => {});
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/compounder/leads/:id/ai-specialist-link — vrátí odkaz na AI specialistu (ke zkopírování)
router.get('/leads/:id/ai-specialist-link', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, show_ai_specialist: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
    // Vygenerování odkazu rovnou zpřístupní AI specialistu (jinak by stránka hlásila „Nedostupné").
    if (!lead.show_ai_specialist) {
      await prisma.compounderLead.update({ where: { id }, data: { show_ai_specialist: true } }).catch(() => {});
    }
    // Použij plnou doménu z portalBase (má platný TLS certifikát). Apex bez „www" cert nemá → ERR_CERT_COMMON_NAME_INVALID.
    const link = specialistShortLink(id, 'sms');
    res.json({ ok: true, link });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// GET /api/compounder/leads/:id/ai-specialist-sms-status — zjistí stav doručení SMS (GoSMS)
router.get('/leads/:id/ai-specialist-sms-status', requireAuth, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const lead = await prisma.compounderLead.findUnique({
      where: { id },
      select: { ai_specialist_sms_id: true, ai_specialist_sms_sent_at: true, ai_specialist_sms_status: true },
    });
    if (!lead || !lead.ai_specialist_sms_id) {
      return res.json({ ok: true, status: (lead && lead.ai_specialist_sms_status) || null, sentAt: (lead && lead.ai_specialist_sms_sent_at) || null });
    }
    let label = lead.ai_specialist_sms_status || 'odesláno';
    let detail = null;
    // Starší zpráva bez sledovatelného GoSMS id (fallback „gosms") → nehlásit 404, jen info.
    if (!lead.ai_specialist_sms_id || lead.ai_specialist_sms_id === 'gosms') {
      return res.json({ ok: true, status: label, sentAt: lead.ai_specialist_sms_sent_at, detail: 'Tato zpráva byla odeslána starší verzí bez sledovatelného ID. Doručení nové SMS už půjde ověřit.' });
    }
    try {
      const sms = require('../services/voice/sms');
      const st = await sms.getGoSmsStatus(lead.ai_specialist_sms_id);
      label = st.label;
      try { detail = JSON.stringify(st.raw).slice(0, 300); } catch (_) {}
      await prisma.compounderLead.update({ where: { id }, data: { ai_specialist_sms_status: label } }).catch(() => {});
    } catch (e) { detail = 'Nelze zjistit u GoSMS: ' + e.message; }
    res.json({ ok: true, status: label, sentAt: lead.ai_specialist_sms_sent_at, detail });
  } catch (err) { next(err); }
});

// GET /api/compounder/portal/template/:type?t=TOKEN — VZOR (mustr) smlouvy ke čtení.
// Vrací PDF inline (otevře se v prohlížeči, nestahuje). Jen typy zpřístupněné obchodníkem.
router.get('/portal/template/:type(kupni|servisni|rezervacni)', async (req, res, next) => {
  try {
    const type = req.params.type;
    const leadId = verifyPortalToken(String(req.query.t || ''));
    if (!leadId) return res.status(401).send('Neplatný nebo chybějící přístupový odkaz.');
    const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { visible_templates: true } });
    const allowed = (lead && lead.visible_templates ? lead.visible_templates.split(',') : []).map((s) => s.trim());
    if (allowed.indexOf(type) === -1) return res.status(403).send('Tento vzor není zpřístupněn.');
    let pdf;
    try { pdf = await contracts.generateContractPdf(type, {}); }
    catch (e) { return res.status(500).send('Vzor se nepodařilo vygenerovat.'); }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="vzor-' + type + '.pdf"');
    res.send(pdf);
  } catch (err) { next(err); }
});

// GET /api/compounder/ares?ico=XXXXXXXX — doplnění firemních údajů z ARES rejstříku.
router.get('/ares', async (req, res, next) => {
  try {
    const ico = String(req.query.ico || '').replace(/\D/g, '');
    if (!/^\d{8}$/.test(ico)) return res.status(400).json({ ok: false, error: 'Neplatné IČO (8 číslic).' });
    let r;
    try {
      r = await fetch('https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/' + ico, { headers: { Accept: 'application/json' } });
    } catch (e) { return res.status(502).json({ ok: false, error: 'ARES je nedostupný.' }); }
    if (r.status === 404) return res.status(404).json({ ok: false, error: 'IČO nenalezeno v ARESu.' });
    if (!r.ok) return res.status(502).json({ ok: false, error: 'ARES vrátil chybu.' });
    const d = await r.json();
    res.json({
      ok: true,
      ico,
      name: d.obchodniJmeno || '',
      address: (d.sidlo && (d.sidlo.textovaAdresa || '')) || '',
      dic: d.dic || '',
    });
  } catch (err) { next(err); }
});

// GET /api/compounder/portal/contracts?t=TOKEN — smlouvy leada u jeho rezervovaných
// lokalit, které mu obchodník zpřístupnil (mají share_token). K přečtení a podpisu.
router.get('/portal/contracts', async (req, res, next) => {
  try {
    const id = verifyPortalToken(String(req.query.t || ''));
    if (!id) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });
    let resv = [];
    try {
      resv = await prisma.locationReservation.findMany({
        where: { lead_id: id }, select: { kiosk_code: true },
      });
    } catch (e) { resv = []; }
    const codes = Array.from(new Set(resv.map((r) => r.kiosk_code).filter(Boolean)));
    if (!codes.length) return res.json({ ok: true, contracts: [] });
    let rows = await prisma.compoundingContract.findMany({
      where: { kiosk_code: { in: codes }, share_token: { not: null } },
      orderBy: { created_at: 'desc' },
      select: { type: true, status: true, kiosk_code: true, kiosk_label: true, share_token: true, signed_at: true, fields: true },
    });
    rows = rows.filter((r) => !(r.fields && r.fields._archived)); // archivované zákazníkovi skryté
    const out = rows.map((r) => ({
      type: r.type,
      typeLabel: contracts.TYPE_LABEL[r.type] || 'Smlouva',
      status: r.status,
      kiosk_code: r.kiosk_code,
      kiosk_label: r.kiosk_label,
      url: '/smlouva/' + r.share_token,
      pdf_url: '/api/compounder/contracts/public/' + r.share_token + '/pdf',
      signed_at: r.signed_at,
    }));
    res.json({ ok: true, contracts: out });
  } catch (err) { next(err); }
});

// GET /api/compounder/portal/status?t=<token>
// Stav dokumentů (rezervace + 3 smlouvy + platba) přihlášeného leada a z toho
// automaticky vygenerovaná časová osa zpráv ("na tom se pracuje"). Bez ruční práce.
function fmtCz(d) {
  if (!d) return '';
  const x = new Date(d);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return `${x.getDate()}.${x.getMonth() + 1}.${x.getFullYear()} ${p(x.getHours())}:${p(x.getMinutes())}`;
}
const CT_STATUS_MSG = { koncept: 'je připravena', odeslano: 'vám byla zpřístupněna', vyplneno: 'čeká na váš podpis', k_autorizaci: 'se připravuje k podpisu', k_podpisu: 'čeká na dokončení', k_podpisu_zakaznik: 'čeká na váš podpis', podepsano: 'je podepsaná' };
const RES_STATUS_LABEL = { hold: 'Blokace lokality (1 h)', reserved: 'Rezervováno — čeká na podpis rezervační smlouvy', active: 'Rezervováno — poplatek přijat', completed: 'Rezervace dokončena', cancelled: 'Rezervace zrušena', expired: 'Rezervace vypršela' };
router.get('/portal/status', async (req, res, next) => {
  try {
    const id = verifyPortalToken(String(req.query.t || ''));
    if (!id) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });
    // Dohledáme leada kvůli e-mailu/telefonu — rezervace mohla vzniknout pod jiným
    // lead záznamem nebo bez lead_id (starší data), ale se stejným kontaktem.
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { email: true, phone: true } });
    const or = [{ lead_id: id }];
    if (lead && lead.email) or.push({ buyer_email: { equals: lead.email, mode: 'insensitive' } });
    if (lead && lead.phone) or.push({ buyer_phone: lead.phone });
    let reservations = [];
    try {
      reservations = await prisma.locationReservation.findMany({
        where: { OR: or, status: { notIn: ['cancelled', 'expired'] } },
        orderBy: { created_at: 'desc' }, take: 20,
      });
    } catch (e) { reservations = []; }
    const codes = Array.from(new Set(reservations.map((r) => r.kiosk_code).filter(Boolean)));
    let contractRows = [];
    if (codes.length) {
      contractRows = await prisma.compoundingContract.findMany({
        where: { kiosk_code: { in: codes } },
        orderBy: { created_at: 'desc' },
        select: { type: true, status: true, kiosk_code: true, kiosk_label: true, share_token: true, signed_at: true, created_at: true, updated_at: true, fields: true },
      });
      // Archivované smlouvy zákazníkovi neukazujeme.
      contractRows = contractRows.filter((c) => !(c.fields && c.fields._archived));
    }
    const msgs = []; // { ts, icon, text }
    const push = (ts, icon, text) => { if (ts && text) msgs.push({ ts: new Date(ts).toISOString(), icon, text }); };
    let actionable = 0;
    const docs = [];
    reservations.forEach((r) => {
      const lbl = r.kiosk_code || 'lokalita';
      docs.push({ kind: 'reservation', label: lbl, status: r.status, statusLabel: RES_STATUS_LABEL[r.status] || r.status, reserved_until: r.reserved_until, sign_until: r.sign_until, fee_until: r.fee_until, fee_paid: !!r.fee_paid_at, purchase_paid: !!r.purchase_paid_at, pay_url: (['reserved', 'active'].indexOf(r.status) !== -1) ? ('/api/compounder/reservations/pay/' + makePayToken(r.id) + '/pdf') : null });
      push(r.created_at, '📥', `Rezervace lokality ${lbl} přijata.`);
      if (r.status === 'reserved') { push(r.updated_at, '✅', `Rezervace ${lbl} potvrzena — čeká na podpis rezervační smlouvy${r.sign_until ? ' do ' + fmtCz(r.sign_until) : ''}.`); }
      if (r.status === 'active') { push(r.fee_paid_at || r.updated_at, '💰', `Rezervační poplatek přijat — lokalita ${lbl} držena${r.reserved_until ? ' do ' + fmtCz(r.reserved_until) : ''}.`); }
      if (r.status === 'completed') { push(r.updated_at, '🎉', `Rezervace ${lbl} dokončena — vítejte mezi provozovateli Compounderu.`); }
      if (r.fee_paid_at) push(r.fee_paid_at, '💰', `Rezervační poplatek za ${lbl} zaplacen.`);
      if (r.purchase_paid_at) push(r.purchase_paid_at, '💰', `Kupní cena za ${lbl} zaplacena.`);
      if ((r.status === 'reserved' || r.status === 'active') && !r.fee_paid_at) actionable++;
    });
    // Stavy, kde je na řadě ZÁKAZNÍK (má podepsat).
    const CUST_ACTION = ['odeslano', 'vyplneno', 'k_podpisu_zakaznik'];
    contractRows.forEach((c) => {
      const tl = (contracts.TYPE_LABEL && contracts.TYPE_LABEL[c.type]) || 'Smlouva';
      const signed = c.status === 'podepsano';
      const custAct = CUST_ACTION.indexOf(c.status) !== -1;
      // Odkaz k podpisu zpřístupníme jen když je na řadě zákazník (ne během naší autorizace).
      const url = (c.share_token && custAct) ? ('/smlouva/' + c.share_token) : null;
      docs.push({ kind: 'contract', type: c.type, typeLabel: tl, status: c.status, url: url, signed_at: c.signed_at });
      if (signed) { push(c.signed_at || c.updated_at, '✅', `${tl} je podepsaná.`); }
      else if (c.status === 'k_autorizaci') { push(c.updated_at || c.created_at, '⏳', `${tl} se připravuje k podpisu.`); }
      else {
        push(c.updated_at || c.created_at, custAct ? '✍️' : '📄', `${tl} ${CT_STATUS_MSG[c.status] || 'byla aktualizována'}.`);
        if (custAct && c.share_token) actionable++;
      }
    });
    msgs.sort((a, b) => (a.ts < b.ts ? 1 : -1));
    res.json({ ok: true, docs, messages: msgs.slice(0, 40), actionable, count: msgs.length });
  } catch (err) { next(err); }
});

// GET /api/compounder/portal/economy-link?t=<token>
// Vrátí (a při prvním přístupu vytvoří) OSOBNÍ share odkaz na detailní model
// "Ekonomika prádlomatu" pro daného leada. Každý účet z Portalu má vlastní
// token, takže prohlížení detailní ekonomiky lze sledovat per účet.
router.get('/portal/economy-link', async (req, res, next) => {
  try {
    const id = verifyPortalToken(String(req.query.t || ''));
    if (!id) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });
    const lead = await prisma.compounderLead.findUnique({
      where: { id },
      select: { id: true, name: true, email: true, lang: true },
    });
    if (!lead) return res.status(404).json({ ok: false, error: 'Registrace nenalezena.' });

    const TOOL = 'pradlomat-economy';
    // Jazyky shodné s compounder webem (model je přeložený do všech); první kód
    // = výchozí jazyk odkazu, nastavený podle jazyka leada z registrace.
    const ALL_LANGS = ['cs', 'en', 'de', 'fr', 'bg', 'da', 'el', 'es', 'et', 'fi', 'ga', 'hr', 'hu', 'it', 'lt', 'lv', 'mt', 'nl', 'pl', 'pt', 'ro', 'sk', 'sl', 'sv'];
    const code = String(lead.lang || '').toLowerCase().split(/[-_]/)[0];
    const pref = ALL_LANGS.includes(code) ? code : 'en';
    const languages = [pref, ...ALL_LANGS.filter((l) => l !== pref)];

    // Najdi existující osobní odkaz tohoto leada, jinak ho vytvoř.
    let recipient = await prisma.businessToolRecipient.findFirst({
      where: { tool: TOOL, compounder_lead_id: lead.id },
      select: { id: true, share_token: true },
    });
    if (!recipient) {
      recipient = await prisma.businessToolRecipient.create({
        data: {
          tool: TOOL,
          name: lead.name,
          email: lead.email,
          company: 'Compounder Portal',
          note: 'Auto: lead z compounder.world (per-účet sledování ekonomiky)',
          share_token: crypto.randomBytes(24).toString('hex'),
          languages,
          compounder_lead_id: lead.id,
          created_by: null,
        },
        select: { id: true, share_token: true },
      });
    } else {
      // Udrž jazykovou paritu i pro dříve vytvořené odkazy (default = jazyk leada).
      await prisma.businessToolRecipient.update({
        where: { id: recipient.id },
        data: { languages },
      }).catch(() => {});
    }
    // Odkaz vede na compounder.world (ne bestseries.cash) — share stránka se
    // tam zobrazí v Compounder brandu. Routa /share/tools/* je host-agnostická.
    const url = portalBase() + '/share/tools/' + TOOL + '/' + recipient.share_token;
    return res.json({ ok: true, url });
  } catch (err) {
    next(err);
  }
});

// ─── VEŘEJNÉ: AI zhodnocení místa (Compounder Portal, pro přihlášené leady) ──
// POST /api/compounder/portal/location-assess  { t, address, perDay }
// Geokóduje adresu (OSM Nominatim), zjistí parkoviště a populaci v okruhu 15 km
// (OSM Overpass) a nechá Claude napsat krátkou statistickou zprávu + odhad úspěchu.
const locAssessSchema = z.object({
  t: z.string().min(1),
  address: z.string().trim().min(3).max(200),
  perDay: z.coerce.number().min(0).max(100000).optional(),
  lang: z.string().trim().max(10).optional(),
});
router.post('/portal/location-assess', async (req, res, next) => {
  try {
    const parsed = locAssessSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'Neplatný vstup.' });
    const leadId = verifyPortalToken(parsed.data.t);
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný přístup.' });

    // jednoduchý rate limit proti zneužití (každé zhodnocení je placené AI volání)
    if (!locRateOk(clientIp(req), leadId)) {
      return res.status(429).json({ ok: false, error: 'Příliš mnoho dotazů. Zkus to prosím za chvíli.' });
    }

    const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { lang: true } });
    // Jazyk zprávy = aktuálně zvolený jazyk stránky (z požadavku), jinak jazyk leada, jinak EN.
    const reqLang = parsed.data.lang ? String(parsed.data.lang).toLowerCase().split(/[-_]/)[0] : '';
    const leadLang = (lead && lead.lang) ? String(lead.lang).toLowerCase().split(/[-_]/)[0] : '';
    const lang = /^[a-z]{2}$/.test(reqLang) ? reqLang : (/^[a-z]{2}$/.test(leadLang) ? leadLang : 'en');
    const perDay = Number(parsed.data.perDay) > 0 ? Number(parsed.data.perDay) : 8;

    // 1) geokódování adresy
    const geo = await geocodeAddress(parsed.data.address);
    if (!geo) return res.status(422).json({ ok: false, error: 'Adresu se nepodařilo najít.' });

    // 2) parkoviště + okolní podniky + populace v okruhu 15 km (OSM Overpass)
    const [near, pop] = await Promise.all([
      osmNearby(geo.lat, geo.lon),
      populationLookup(geo.lat, geo.lon, 15),
    ]);
    const parking = near.parking, anchors = near.anchors;

    const monthlyCustomers = Math.round(perDay * 30.4);
    const requiredPct = (pop.population > 0) ? (monthlyCustomers / pop.population * 100) : null;
    // U velkého obchodu (do 150 m) nebo s parkovištěm do 30 m je parkování bezprostřední.
    const parkingImmediate = (parking.nearest_m != null && parking.nearest_m <= 30) || (anchors.nearest_retail_m != null && anchors.nearest_retail_m <= 150);
    const reg = regionBenchmark(geo.country_code);

    const facts = {
      address: geo.display_name, lat: geo.lat, lon: geo.lon,
      country: geo.country, country_code: geo.country_code,
      region: reg.region, region_perday_norm: reg.perday,
      parking_count: parking.count, nearest_parking_m: parking.nearest_m, parking_immediate: parkingImmediate,
      population_15km: pop.population, population_source: pop.source || 'OpenStreetMap', places: pop.places.slice(0, 12),
      anchors: anchors.list, anchor_count: anchors.count, nearest_retail_m: anchors.nearest_retail_m,
      per_day: perDay, monthly_customers: monthlyCustomers,
      required_pct: requiredPct == null ? null : Number(requiredPct.toFixed(2)),
    };

    // 3) AI zpráva (s fallbackem, kdyby AI selhala)
    let report = await locationReportAI(facts, lang);
    if (!report) report = locationReportFallback(facts, lang);

    // log do analytiky (best-effort)
    try {
      await prisma.compounderEvent.create({ data: {
        sid: 'loc:' + leadId, event: 'location_assess',
        props: { lead_id: leadId, address: geo.display_name, pop: pop.population, req_pct: facts.required_pct, score: report.scorePct },
        path: '/portal', ip: clientIp(req),
      }});
    } catch (e) { /* best-effort */ }

    return res.json({ ok: true, facts, report });
  } catch (err) {
    next(err);
  }
});

// ─── VEŘEJNÉ: žádost o kontakt (Compounder Portal) ──────────────────────────
// POST /api/compounder/portal/contact-request  { t, phone }
// Uloží telefon k profilu leada a pošle notifikaci majitelům Best Series.
const contactSchema = z.object({
  t: z.string().min(1),
  phone: z.string().trim().min(5).max(40),
  intent: z.enum(['contact', 'distributor']).optional(),
});
router.post('/portal/contact-request', async (req, res, next) => {
  try {
    const parsed = contactSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'Zadej platné telefonní číslo.' });
    const leadId = verifyPortalToken(parsed.data.t);
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný přístup.' });
    if (!locRateOk(clientIp(req), leadId)) return res.status(429).json({ ok: false, error: 'Příliš mnoho požadavků. Zkus to prosím za chvíli.' });

    const phone = parsed.data.phone.replace(/[^\d+ ()\/-]/g, '').slice(0, 40);
    const lead = await prisma.compounderLead.findUnique({
      where: { id: leadId },
      select: { id: true, name: true, email: true, role: true, notes: true },
    });
    if (!lead) return res.status(404).json({ ok: false, error: 'Účet nenalezen.' });

    const isDist = parsed.data.intent === 'distributor';
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const note = '[' + stamp + '] ' + (isDist ? 'Zájem o DISTRIBUCI — kontakt: ' : 'Požádal o telefonický kontakt: ') + phone;
    await prisma.compounderLead.update({
      where: { id: leadId },
      data: { phone: phone, status: 'qualified', notes: lead.notes ? (lead.notes + '\n' + note) : note },
    });

    prisma.compounderEvent.create({ data: {
      sid: 'contact:' + leadId, event: 'contact_request',
      props: { lead_id: leadId, phone: phone, intent: isDist ? 'distributor' : 'contact' }, path: '/portal', ip: clientIp(req),
    } }).catch(() => {});
    notifyOwnersContact(lead, phone, isDist).catch((e) => console.error('[compounder] contact mail:', e && e.message));
    // Velín push + zvonek Janovi & Tomášovi (stejný kanál jako rezervace, nastavitelní příjemci).
    compounderNotify.notifyContactRequest(prisma, { lead, phone, isDist }).catch((e) => console.error('[compounder] contact velín:', e && e.message));
    notifyContactTask(lead, phone, isDist).catch((e) => console.error('[compounder] velín task:', e && e.message));
    console.log('[compounder] Žádost o kontakt: lead #' + leadId);
    return res.json({ ok: true });
  } catch (err) { next(err); }
});

// ─── VEŘEJNÉ: přihlášení vracejícího se leada (magic link na e-mail) ─────────
// POST /api/compounder/login  { email, lang? }
// Najde lead dle e-mailu a pošle přihlašovací odkaz (platí 24 h). Odpověď je
// VŽDY neutrální ({ ok: true }) — neprozrazuje, zda e-mail známe.
const loginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(200).optional().nullable(),
  lang: z.string().trim().max(10).optional().nullable(),
});
const _cmpLoginIpLimiter = require('../middleware/rate-limit').createLimiter({ windowMs: 15 * 60e3, max: 40, message: 'Příliš mnoho pokusů. Zkuste to za 15 minut.' });
const _cmpLoginMailLimiter = require('../middleware/rate-limit').createLimiter({ windowMs: 15 * 60e3, max: 10, keyFn: (req) => 'cmp:' + String((req.body && req.body.email) || '').toLowerCase().slice(0, 120), message: 'Příliš mnoho pokusů. Zkuste to za 15 minut.' });
router.post('/login', _cmpLoginIpLimiter, _cmpLoginMailLimiter, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'Neplatný e-mail.' });
    const email = parsed.data.email;
    const password = parsed.data.password;
    const lead = await prisma.compounderLead.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      orderBy: { created_at: 'desc' },
      select: { id: true, name: true, email: true, role: true, lang: true, password_hash: true, source: true, access_approved_at: true },
    });

    // ── Přihlášení HESLEM ──────────────────────────────────────────────────
    if (password) {
      const ok = lead && lead.password_hash && leadAccessAllowed(lead) && await bcrypt.compare(password, lead.password_hash);
      if (!ok) {
        // generická hláška (neprozrazuje, zda chyba je e-mail nebo heslo)
        return res.status(401).json({ ok: false, error: 'Neplatný e-mail nebo heslo.' });
      }
      console.log(`[compounder] Přihlášení heslem: lead #${lead.id}`);
      return res.json({
        ok: true, token: makeSessionToken(lead.id),
        id: lead.id, name: lead.name, role: lead.role, lang: lead.lang,
      });
    }

    // ── Přihlášení ODKAZEM (magic link) ────────────────────────────────────
    if (lead && leadAccessAllowed(lead)) {
      const url = `${portalBase()}/portal?t=${makeLoginToken(lead.id)}`;
      sendPortalLogin({ name: lead.name, email: lead.email, lang: lead.lang }, url)
        .catch((e) => console.error('[compounder] login e-mail selhal:', e.message));
      console.log(`[compounder] Přihlašovací odkaz odeslán pro lead #${lead.id}`);
    } else if (lead) {
      console.log(`[compounder] Přihlášení blokováno (nepovolený přístup): lead #${lead.id}`);
    } else {
      console.log(`[compounder] Přihlášení – neznámý e-mail: ${email}`);
    }
    // Vždy stejná odpověď (anti-enumeration).
    return res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /portal/login-check — zjistí, zda e-mail patří pozvanému; pokud ano, pošle odkaz.
router.post('/portal/login-check', async (req, res, next) => {
  try {
    const email = String((req.body || {}).email || '').trim().toLowerCase();
    if (!email || email.indexOf('@') === -1) return res.status(400).json({ ok: false, error: 'Neplatný e-mail.' });
    const lead = await prisma.compounderLead.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      orderBy: { created_at: 'desc' },
      select: { id: true, name: true, email: true, lang: true, source: true, access_approved_at: true },
    });
    if (!lead) return res.json({ ok: true, exists: false });
    // Nezvaný bez schválení = tváříme se jako neexistující (nedostane odkaz).
    if (!leadAccessAllowed(lead)) return res.json({ ok: true, exists: false, pending: true });
    const url = `${portalBase()}/portal?t=${makeLoginToken(lead.id)}`;
    sendPortalLogin({ name: lead.name, email: lead.email, lang: lead.lang }, url)
      .catch((e) => console.error('[compounder] login e-mail selhal:', e.message));
    return res.json({ ok: true, exists: true });
  } catch (err) { next(err); }
});

// POST /portal/access-request — nepozvaný žádá o přístup (telefon + zpráva povinné) → lead „nezvaný".
router.post('/portal/access-request', async (req, res, next) => {
  // Samoregistrace je VYPNUTÁ — přístup jen na pozvání od obchodníka.
  // (Tomáš 2026-07-29: nikdo cizí se nesmí přidat sám.) Neutrální odpověď.
  if (process.env.COMPOUNDER_ALLOW_ACCESS_REQUEST !== '1') {
    console.log('[compounder] access-request odmítnut (samoregistrace vypnuta).');
    return res.json({ ok: true });
  }
  try {
    const b = req.body || {};
    const email = String(b.email || '').trim().toLowerCase();
    const phone = String(b.phone || '').trim().slice(0, 40);
    const message = String(b.message || '').trim().slice(0, 2000);
    const name = String(b.name || '').trim().slice(0, 255);
    if (!email || email.indexOf('@') === -1) return res.status(400).json({ ok: false, error: 'Neplatný e-mail.' });
    if (!phone) return res.status(400).json({ ok: false, error: 'Zadejte telefon.' });
    if (!message) return res.status(400).json({ ok: false, error: 'Napište důvod žádosti.' });
    if (await _isBlocked(email, phone)) { console.log('[compounder] Žádost o přístup blokována (blocklist): ' + email); return res.json({ ok: true }); }

    const noteText = 'ŽÁDOST O PŘÍSTUP (nezvaný) — ' + new Date().toLocaleString('cs-CZ') + '\nDůvod: ' + message;
    const existing = await prisma.compounderLead.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      orderBy: { created_at: 'desc' }, select: { id: true, notes: true },
    });
    let leadId;
    if (existing) {
      leadId = existing.id;
      await prisma.compounderLead.update({
        where: { id: existing.id },
        data: { phone: phone || undefined, notes: (existing.notes ? (existing.notes + '\n\n') : '') + noteText },
      });
    } else {
      const lead = await prisma.compounderLead.create({
        data: {
          name: name || '(žádost o přístup)',
          email, phone,
          role: 'compounder',
          source: 'access_request',
          status: 'new',
          notes: noteText,
          ip: clientIp(req),
          user_agent: (req.headers['user-agent'] || '').slice(0, 1000) || null,
        },
        select: { id: true },
      });
      leadId = lead.id;
    }
    try {
      const ids = await resolveOwnerUserIds();
      const link = (getAppUrl() || '') + '/modules/prodejni-objednavky/index.html';
      const title = 'Žádost o přístup (nezvaný): ' + email;
      const body = 'E-mail: ' + email + ' • Tel: ' + phone + '\nDůvod: ' + message;
      for (const uid of ids) {
        await createNotification({ userId: uid, type: 'compounder_access_request', title, body, link, forceEmail: true }).catch(() => {});
      }
    } catch (e) { console.error('[access-request notify]', e); }
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ─── VEŘEJNÉ: poptávka nákupu Compounderu (rezervace volného výrobního slotu) ─
// POST /api/compounder/portal/purchase-inquiry
// Zákazník z portálu pošle poptávku (hlavička + počet kiosků + umístění). Uloží se
// jako poznámka + event k leadovi a odejde upozornění majitelům (Velín push+zvonek).
// GET /api/compounder/portal/machines — ceník verzí (V2/V3/V4) pro zákaznický portál
router.get('/portal/machines', async (req, res, next) => {
  try {
    const cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT })) || {};
    const fx = await fxRatesCzk().catch(() => ({ EUR: 25 }));
    const eur = fx.EUR || 25;
    const pl = cs.pricelist || {};
    const vp = (cs.versionPhotos && typeof cs.versionPhotos === 'object') ? cs.versionPhotos : {};
    // Volitelný token leada → efektivní sleva. Zadaná cena je PO slevě:
    //  sleva NEAKTIVNÍ → ukážeme cenu PŘED slevou (dopočet ↑), AKTIVNÍ → promo (zadaná).
    let disc = null;
    const tok = String(req.query.t || '');
    if (tok) {
      let leadId = verifyPortalToken(tok);
      if (!leadId) {
        // Share token nástroje (pradlomat-economy) → compounder_lead_id.
        try {
          const st = tok.toLowerCase().replace(/[^a-f0-9]/g, '');
          if (st.length >= 16) {
            const rcp = await prisma.businessToolRecipient.findUnique({ where: { share_token: st }, select: { compounder_lead_id: true } });
            if (rcp && rcp.compounder_lead_id) leadId = rcp.compounder_lead_id;
          }
        } catch (e) { /* share token nemusí existovat */ }
      }
      if (leadId) {
        const lead = await prisma.compounderLead.findUnique({
          where: { id: leadId },
          select: { discount_until: true, discount_permanent: true, discount_disabled: true, access_last_sent_at: true, created_at: true },
        }).catch(() => null);
        if (lead) disc = effectiveDiscount(lead, cs);
      }
    }
    const dPct = (disc && disc.machinePct) || {};
    const active = !!(disc && disc.active);
    const machines = ['v2', 'v3', 'v4'].map((v) => {
      const eurP = (pl[v] && pl[v].eur != null && isFinite(Number(pl[v].eur))) ? Number(pl[v].eur) : null;
      if (eurP == null) return null;
      const entered = Math.round(eurP * eur);       // cena PO slevě (zadaná v nastavení)
      const mp = Number(dPct[v]) || 0;
      const before = (mp > 0 && mp < 100) ? Math.round(entered / (1 - mp / 100)) : entered; // cena PŘED slevou
      const beforeEur = (mp > 0 && mp < 100) ? Math.round(eurP / (1 - mp / 100)) : Math.round(eurP);
      const priceCzk = active ? entered : before;   // aktivní sleva → promo, jinak před slevou
      const priceEur = active ? Math.round(eurP) : beforeEur;
      return { ver: v.toUpperCase(), priceCzk, priceEur, priceBeforeCzk: before, pricePromoCzk: entered, discountActive: active, discountPct: (mp > 0 ? Math.round(mp) : 0), photo: vp[v] || null };
    }).filter(Boolean);
    res.json({ machines, discount: disc ? { active: disc.active, endsAt: disc.endsAt ? disc.endsAt.toISOString() : null } : null });
  } catch (err) { next(err); }
});

const purchaseSchema = z.object({
  t: z.string().min(3),
  name: z.string().max(255).optional().nullable(),
  ico: z.string().max(20).optional().nullable(),
  address: z.string().max(500).optional().nullable(),
  email: z.string().max(255).optional().nullable(),
  phone: z.string().max(40).optional().nullable(),
  count: z.coerce.number().int().min(1).max(999),
  locations: z.string().trim().min(1).max(2000),
  note: z.string().max(2000).optional().nullable(),
  version: z.string().max(10).optional().nullable(),
});
router.post('/portal/purchase-inquiry', async (req, res, next) => {
  try {
    const parsed = purchaseSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'Vyplňte prosím počet kiosků a jejich umístění.' });
    const leadId = verifyPortalToken(parsed.data.t);
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný přístup.' });
    if (!locRateOk(clientIp(req), leadId)) return res.status(429).json({ ok: false, error: 'Příliš mnoho požadavků. Zkus to prosím za chvíli.' });

    const d = parsed.data;
    const phone = d.phone ? d.phone.replace(/[^\d+ ()\/-]/g, '').slice(0, 40) : null;
    const lead = await prisma.compounderLead.findUnique({
      where: { id: leadId },
      select: { id: true, name: true, email: true, role: true, notes: true },
    });
    if (!lead) return res.status(404).json({ ok: false, error: 'Účet nenalezen.' });

    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const noteText = '[' + stamp + '] POPTÁVKA NÁKUPU — ' + d.count + '× Compounder' + (d.version ? (' ' + d.version) : '')
      + '\nUmístění: ' + d.locations
      + (d.name ? ('\nHlavička: ' + d.name + (d.ico ? (' · IČO ' + d.ico) : '')) : '')
      + (d.address ? ('\nAdresa: ' + d.address) : '')
      + (phone ? ('\nTel: ' + phone) : '')
      + (d.email ? ('\nE-mail: ' + d.email) : '')
      + (d.note ? ('\nPoznámka: ' + d.note) : '');
    await prisma.compounderLead.update({
      where: { id: leadId },
      data: { phone: phone || undefined, status: 'qualified', notes: lead.notes ? (lead.notes + '\n\n' + noteText) : noteText },
    });

    prisma.compounderEvent.create({ data: {
      sid: 'buy:' + leadId, event: 'purchase_inquiry',
      props: { lead_id: leadId, count: d.count, version: d.version || null, locations: String(d.locations).slice(0, 300), ico: d.ico || null, address: (d.address || '').slice(0, 200) || null, phone: phone, note: (d.note || '').slice(0, 300) || null },
      path: '/portal', ip: clientIp(req),
    } }).catch(() => {});
    compounderNotify.notifyPurchaseInquiry(prisma, { lead, count: d.count, locations: d.locations, phone: phone, version: d.version || null })
      .catch((e) => console.error('[compounder] purchase velín:', e && e.message));
    console.log('[compounder] Poptávka nákupu: lead #' + leadId + ' (' + d.count + ' ks)');
    return res.json({ ok: true });
  } catch (err) { next(err); }
});

// ─── VEŘEJNÉ: „První prádlomat: prověř místo" (pradlomaty.info/misto) ────────
// POST /api/compounder/misto/interest — předobjednávka / zájem o prověření místa.
// Založí lead (source 'misto') nebo k existujícímu (stejný e-mail) připíše poznámku
// + event, a upozorní majitele (zvonek). Bez tokenu — veřejný formulář, rate-limit po IP.
const mistoSchema = z.object({
  name: z.string().trim().min(2).max(255),
  email: z.string().trim().email().max(255),
  phone: z.string().trim().max(40).optional().nullable(),
  address: z.string().trim().max(500).optional().nullable(),
  company: z.string().trim().max(255).optional().nullable(),
  variant: z.enum(['basic', 'plus', 'premium']).default('basic'),
  marketing: z.coerce.boolean().optional().default(false),
  note: z.string().trim().max(2000).optional().nullable(),
  sid: z.string().trim().max(64).optional().nullable(),
  consent: z.coerce.boolean(),
});
router.post('/misto/interest', async (req, res, next) => {
  try {
    const parsed = mistoSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'Vyplňte prosím jméno a e-mail.' });
    const d = parsed.data;
    if (!d.consent) return res.status(400).json({ ok: false, error: 'Bez souhlasu se zpracováním údajů nemůžeme žádost vyřídit.' });
    if (!locRateOk(clientIp(req), 'misto')) return res.status(429).json({ ok: false, error: 'Příliš mnoho požadavků. Zkuste to prosím za chvíli.' });
    if (await _isBlocked(d.email, d.phone)) return res.json({ ok: true });
    const phone = d.phone ? d.phone.replace(/[^\d+ ()\/-]/g, '').slice(0, 40) : null;
    const variantLabel = d.variant === 'premium' ? 'PREMIUM 15 900 Kč (10 lokalit + místní šetření)' : d.variant === 'plus' ? 'PLUS 9 900 Kč (10 lokalit)' : 'ZÁKLAD 4 900 Kč (3 lokality)';
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const noteText = '[' + stamp + '] ŽÁDOST O OBJEDNÁVKU — Prověření lokality (pradlomaty.info/misto) — balíček ' + variantLabel
      + (d.address ? ('\nMísto: ' + d.address) : '')
      + (d.company ? ('\nFirma/IČO: ' + d.company) : '')
      + (phone ? ('\nTel: ' + phone) : '')
      + '\nMarketingový souhlas: ' + (d.marketing ? 'ANO' : 'ne')
      + (d.note ? ('\nPoznámka: ' + d.note) : '');
    const existing = await prisma.compounderLead.findFirst({
      where: { email: { equals: d.email, mode: 'insensitive' } },
      orderBy: { created_at: 'desc' },
      select: { id: true, notes: true, phone: true },
    });
    let leadId;
    if (existing) {
      leadId = existing.id;
      await prisma.compounderLead.update({
        where: { id: leadId },
        data: { phone: existing.phone || phone || undefined, notes: existing.notes ? (existing.notes + '\n\n' + noteText) : noteText },
      });
    } else {
      const lead = await prisma.compounderLead.create({
        data: {
          name: d.name, email: d.email, phone, role: 'compounder', lang: 'cs',
          source: 'misto', notes: noteText,
          ip: clientIp(req), user_agent: (req.headers['user-agent'] || '').slice(0, 1000) || null,
        },
        select: { id: true },
      });
      leadId = lead.id;
    }
    prisma.compounderEvent.create({ data: {
      sid: d.sid || ('misto:' + leadId), event: 'misto_interest',
      props: { lead_id: leadId, variant: d.variant, address: (d.address || '').slice(0, 300), marketing: !!d.marketing, existing: !!existing },
      path: '/misto', lang: 'cs', ip: clientIp(req),
    } }).catch(() => {});
    try {
      const userIds = await resolveOwnerUserIds();
      for (const userId of userIds) {
        await createNotification({
          userId, type: 'compounder_lead',
          title: '📍 Žádost o objednávku /misto: ' + d.name + ' (' + variantLabel + ')',
          body: d.email + (phone ? (' · ' + phone) : '') + (d.company ? (' · ' + d.company.slice(0, 80)) : ''),
          link: '/modules/prodejni-objednavky/index.html',
          meta: { lead_id: leadId, source: 'misto', variant: d.variant },
        });
      }
    } catch (e) { console.error('[compounder] misto notifikace:', e && e.message); }
    console.log('[compounder] Prověření místa: lead #' + leadId + ' (' + variantLabel + ')' + (existing ? ' [existující]' : ''));
    return res.status(existing ? 200 : 201).json({ ok: true });
  } catch (err) { next(err); }
});

// ─── Stripe Checkout pro /misto (balíček Základ / Plus) ──────────────────────
// Bez SDK: Stripe REST API přes fetch (form-encoded). Klíče: STRIPE_SECRET_KEY,
// STRIPE_WEBHOOK_SECRET. Není-li klíč, /misto/pay-config vrátí stripe:false a stránka
// spadne do ručního režimu (žádost → platební údaje e-mailem).
const MISTO_PACKAGES = {
  basic: { name: 'Prověření lokality – Základ', desc: 'Přístup do aplikace na 12 měsíců, 3 lokality, export PDF', amount: 490000 },
  plus:  { name: 'Prověření lokality – Plus',   desc: 'Přístup do aplikace na 12 měsíců, 10 lokalit, porovnání, 30min konzultace', amount: 990000 },
  premium: { name: 'Prověření lokality – Premium', desc: 'Vše z Plus + místní šetření technikem Best Series na jedné lokalitě', amount: 1590000 },
};
function mistoBase() {
  return (process.env.PRADLOMATY_BASE_URL || 'https://pradlomaty.info').replace(/\/+$/, '');
}
function stripeForm(obj, prefix, out) {
  out = out || [];
  Object.keys(obj).forEach((k) => {
    const key = prefix ? prefix + '[' + k + ']' : k;
    const v = obj[k];
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === 'object' ? stripeForm(x, key + '[' + i + ']', out) : out.push(encodeURIComponent(key + '[' + i + ']') + '=' + encodeURIComponent(x))));
    else if (typeof v === 'object') stripeForm(v, key, out);
    else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(v));
  });
  return out.join('&');
}
async function stripePost(path, body) {
  const key = process.env.STRIPE_SECRET_KEY;
  const r = await fetch('https://api.stripe.com/v1/' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: stripeForm(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Stripe ' + r.status + ': ' + ((j.error && j.error.message) || 'chyba'));
  return j;
}
router.get('/misto/pay-config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ stripe: !!process.env.STRIPE_SECRET_KEY, packages: { basic: MISTO_PACKAGES.basic.amount / 100, plus: MISTO_PACKAGES.plus.amount / 100, premium: MISTO_PACKAGES.premium.amount / 100 } });
});

// POST /api/compounder/misto/checkout — založí/aktualizuje lead a vrátí URL Stripe Checkout.
router.post('/misto/checkout', async (req, res, next) => {
  try {
    if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ ok: false, error: 'Online platba není dostupná.' });
    const parsed = mistoSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'Vyplňte prosím jméno a e-mail.' });
    const d = parsed.data;
    if (!d.consent) return res.status(400).json({ ok: false, error: 'Bez souhlasu se zpracováním údajů nemůžeme objednávku vyřídit.' });
    if (!locRateOk(clientIp(req), 'misto-pay')) return res.status(429).json({ ok: false, error: 'Příliš mnoho požadavků. Zkuste to prosím za chvíli.' });
    // Black list u placené objednávky záměrně neuplatňujeme — kdo platí, není spam.
    const pkg = MISTO_PACKAGES[d.variant] || MISTO_PACKAGES.basic;
    const phone = d.phone ? d.phone.replace(/[^\d+ ()\/-]/g, '').slice(0, 40) : null;
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const noteText = '[' + stamp + '] OBJEDNÁVKA /misto — ' + pkg.name + ' (' + (pkg.amount / 100).toLocaleString('cs-CZ') + ' Kč s DPH) — čeká na platbu Stripe'
      + (d.company ? ('\nFirma/IČO: ' + d.company) : '') + (phone ? ('\nTel: ' + phone) : '')
      + (d.note ? ('\nPoznámka: ' + d.note) : '') + '\nMarketingový souhlas: ' + (d.marketing ? 'ANO' : 'ne');
    const existing = await prisma.compounderLead.findFirst({
      where: { email: { equals: d.email, mode: 'insensitive' } }, orderBy: { created_at: 'desc' }, select: { id: true, notes: true, phone: true },
    });
    let leadId;
    if (existing) {
      leadId = existing.id;
      await prisma.compounderLead.update({ where: { id: leadId }, data: { phone: existing.phone || phone || undefined, notes: existing.notes ? (existing.notes + '\n\n' + noteText) : noteText } });
    } else {
      const lead = await prisma.compounderLead.create({ data: {
        name: d.name, email: d.email, phone, role: 'compounder', lang: 'cs', source: 'misto', notes: noteText,
        ip: clientIp(req), user_agent: (req.headers['user-agent'] || '').slice(0, 1000) || null,
      }, select: { id: true } });
      leadId = lead.id;
    }
    const base = mistoBase();
    const session = await stripePost('checkout/sessions', {
      mode: 'payment',
      customer_email: d.email,
      locale: 'cs',
      success_url: base + '/misto?paid=1&s={CHECKOUT_SESSION_ID}#objednat',
      cancel_url: base + '/misto?canceled=1#objednat',
      line_items: [{ quantity: 1, price_data: { currency: 'czk', unit_amount: pkg.amount, product_data: { name: pkg.name, description: pkg.desc } } }],
      metadata: { lead_id: String(leadId), variant: d.variant, source: 'misto' },
      payment_intent_data: { description: pkg.name + ' – ' + d.name, metadata: { lead_id: String(leadId), variant: d.variant } },
      invoice_creation: { enabled: 'true' },
    });
    prisma.compounderEvent.create({ data: {
      sid: d.sid || ('misto:' + leadId), event: 'misto_checkout_started',
      props: { lead_id: leadId, variant: d.variant, session: session.id }, path: '/misto', lang: 'cs', ip: clientIp(req),
    } }).catch(() => {});
    console.log('[compounder] /misto checkout: lead #' + leadId + ' ' + d.variant + ' → ' + session.id);
    return res.json({ ok: true, url: session.url });
  } catch (err) { next(err); }
});

// POST /api/compounder/misto/stripe-webhook — raw body (viz app.js), ověření podpisu.
router.post('/misto/stripe-webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  try {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
    if (secret) {
      const sig = String(req.headers['stripe-signature'] || '');
      const parts = Object.fromEntries(sig.split(',').map((kv) => kv.split('=')).filter((a) => a.length === 2));
      const t = parts.t, v1 = parts.v1;
      if (!t || !v1) return res.status(400).send('Chybí podpis');
      const expected = crypto.createHmac('sha256', secret).update(t + '.' + raw).digest('hex');
      if (!safeEqStr(expected, v1) || Math.abs(Date.now() / 1000 - Number(t)) > 600) return res.status(400).send('Neplatný podpis');
    } else {
      // Bez ověření podpisu by kdokoli mohl podvrhnout „zaplaceno" → webhook odmítneme
      console.error('[compounder] STRIPE_WEBHOOK_SECRET chybí — webhook odmítnut (nelze ověřit podpis)');
      return res.status(503).send('Webhook není nakonfigurován');
    }
    const ev = JSON.parse(raw);
    if (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') {
      const sess = ev.data && ev.data.object || {};
      if (sess.payment_status && sess.payment_status !== 'paid') return res.json({ received: true });
      const leadId = Number(sess.metadata && sess.metadata.lead_id);
      const variant = (sess.metadata && sess.metadata.variant) || 'basic';
      const pkg = MISTO_PACKAGES[variant] || MISTO_PACKAGES.basic;
      const amount = (sess.amount_total != null ? sess.amount_total : pkg.amount) / 100;
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
      const noteText = '[' + stamp + '] ✅ ZAPLACENO (Stripe) — ' + pkg.name + ' — ' + amount.toLocaleString('cs-CZ') + ' Kč'
        + (sess.id ? ('\nStripe session: ' + sess.id) : '') + (sess.customer_details && sess.customer_details.email ? ('\nE-mail: ' + sess.customer_details.email) : '')
        + '\n→ Aktivovat přístup do aplikace na 12 měsíců.';
      if (leadId) {
        const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { id: true, name: true, email: true, notes: true } }).catch(() => null);
        if (lead) {
          await prisma.compounderLead.update({ where: { id: leadId }, data: { status: 'qualified', notes: lead.notes ? (lead.notes + '\n\n' + noteText) : noteText } }).catch(() => {});
          prisma.compounderEvent.create({ data: { sid: 'misto:' + leadId, event: 'misto_paid', props: { lead_id: leadId, variant, amount, session: sess.id || null }, path: '/misto', lang: 'cs' } }).catch(() => {});
          try {
            const userIds = await resolveOwnerUserIds();
            for (const userId of userIds) {
              await createNotification({ userId, type: 'compounder_lead', title: '💳 Zaplaceno /misto: ' + (lead.name || lead.email) + ' – ' + pkg.name,
                body: amount.toLocaleString('cs-CZ') + ' Kč · ' + lead.email + ' · aktivovat přístup', link: '/modules/prodejni-objednavky/index.html', meta: { lead_id: leadId, source: 'misto', variant, paid: true } });
            }
          } catch (e) { console.error('[compounder] misto paid notifikace:', e && e.message); }
          console.log('[compounder] /misto ZAPLACENO: lead #' + leadId + ' ' + variant + ' ' + amount + ' Kč');
        }
      }
    }
    res.json({ received: true });
  } catch (e) {
    console.error('[compounder] stripe webhook:', e && e.message);
    res.status(400).send('Webhook error');
  }
});

// POST /api/compounder/set-password  { t: token, password }
// Nastaví/změní heslo přihlášeného leada. Vyžaduje platný token (z odkazu nebo session).
const setPwSchema = z.object({
  t: z.string().min(3),
  password: z.string().min(6).max(200),
});
router.post('/set-password', async (req, res, next) => {
  try {
    const parsed = setPwSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'Heslo musí mít alespoň 6 znaků.' });
    const id = verifyPortalToken(parsed.data.t);
    if (!id) return res.status(401).json({ ok: false, error: 'Neplatný nebo vypršelý přístup.' });
    const hash = await bcrypt.hash(parsed.data.password, 10);
    await prisma.compounderLead.update({ where: { id }, data: { password_hash: hash } });
    console.log(`[compounder] Heslo nastaveno pro lead #${id}`);
    // vrať čerstvý dlouhý token, ať zůstane přihlášen
    return res.json({ ok: true, token: makeSessionToken(id) });
  } catch (err) {
    next(err);
  }
});

// ─── ADMIN: výpis leadů (vyžaduje přihlášení) ───────────────────────────────

// GET /api/compounder/leads?status=new&role=compounder&search=...
router.post('/leads', requireAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const firstName = String(b.first_name || '').trim().slice(0, 120);
    const lastName = String(b.last_name || '').trim().slice(0, 120);
    const company = String(b.company || '').trim().slice(0, 200);
    const city = String(b.city || '').trim().slice(0, 120);
    const country = String(b.country || '').trim().slice(0, 120);
    // Zobrazované jméno: „Jméno Příjmení" > firma > explicitně poslané name.
    const composed = [firstName, lastName].filter(Boolean).join(' ').trim() || company;
    const name = (composed || String(b.name || '').trim()).slice(0, 255);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 255);
    const role = (b.role === 'distributor') ? 'distributor' : 'compounder';
    const lang = b.lang ? String(b.lang).trim().toLowerCase().slice(0, 10) : null;
    const phone = b.phone ? String(b.phone).trim().slice(0, 40) : null;
    if (email && email.indexOf('@') === -1) return res.status(400).json({ error: 'Neplatný e-mail' });
    if (!email && !phone) return res.status(400).json({ error: 'Zadej aspoň jeden kontaktní údaj — e-mail nebo telefon.' });
    // Ověření duplicity v DB: shoda na e-mailu, telefonu nebo jménu.
    const dupOr = [];
    if (email) dupOr.push({ email: { equals: email, mode: 'insensitive' } });
    if (phone) dupOr.push({ phone: phone });
    if (name) dupOr.push({ name: { equals: name, mode: 'insensitive' } });
    const existing = dupOr.length ? await prisma.compounderLead.findFirst({
      where: { OR: dupOr },
      select: { id: true, owner_person_id: true, name: true },
    }) : null;
    if (existing) {
      // Zjisti, kdo kontakt spravuje (aby se obchodníci mohli domluvit).
      let owner = null;
      if (existing.owner_person_id) {
        owner = await prisma.person.findUnique({
          where: { id: existing.owner_person_id },
          select: { first_name: true, last_name: true, email: true },
        });
      }
      const ownerName = owner ? ((owner.first_name || '') + ' ' + (owner.last_name || '')).trim() : null;
      return res.status(409).json({
        error: ownerName
          ? ('Tento kontakt už spravuje ' + ownerName + '. Domluv se prosím s ním.')
          : 'Tento kontakt už je v systému (zatím bez přiřazeného obchodníka).',
        id: existing.id,
        owner_person_id: existing.owner_person_id || null,
        owner_name: ownerName,
        owner_email: owner ? owner.email : null,
      });
    }
    if (await _isBlocked(email, phone)) return res.status(409).json({ error: 'Tento kontakt je na seznamu „neoslovovat".' });
    const myPersonId = (req.user && req.user.person) ? req.user.person.id : null;
    const lead = await prisma.compounderLead.create({
      data: {
        name: name || email || phone, email: email || null, role, lang, phone, source: (['import', 'prospecting'].indexOf(String((req.body || {}).source)) >= 0 ? String((req.body || {}).source) : 'admin'), status: 'new',
        first_name: firstName || null, last_name: lastName || null, company: company || null,
        city: city || null, country: country || null,
        created_by_person_id: myPersonId,
        owner_person_id: myPersonId, // kdo kontakt založil, ten je i jeho obchodník (lze přepsat)
      },
      select: { id: true, name: true, email: true, role: true, lang: true },
    });
    console.log(`[compounder] Admin vytvořil lead #${lead.id} (${role}, ${lang || '—'}): ${email}`);
    if (b.sendInvite) {
      const url = `${portalBase()}/portal?t=${makeLoginToken(lead.id)}`;
      sendPortalLogin({ name: lead.name, email: lead.email, lang: lead.lang }, url)
        .catch((e) => console.error('[compounder] pozvánka e-mail selhala:', e.message));
    }
    res.status(201).json({ ok: true, lead });
  } catch (err) { next(err); }
});

// POST /api/compounder/discount/start-all — spustí akční cenu (slevu) od DNEŠKA na validDays dní
// všem leadům, kteří UŽ BYLI NA PORTÁLU (portal_view / register_success). Neshazuje delší/trvalé/vypnuté.
router.post('/discount/start-all', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    const isMgr = u.isSuperAdmin || u.role === 'admin' || (u.person && (u.person.is_sales_lead || u.person.is_salesperson));
    if (!isMgr) return res.status(403).json({ error: 'Jen obchod nebo admin' });
    const cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT }).catch(() => null)) || {};
    const validDays = (cs.discount && Number.isFinite(cs.discount.validDays)) ? cs.discount.validDays : 7;
    const until = new Date(Date.now() + validDays * 86400000);
    // Leady, které už byly na portálu.
    const evs = await prisma.compounderEvent.findMany({ where: { event: { in: ['portal_view', 'register_success'] } }, select: { props: true }, take: 100000 });
    const ids = Array.from(new Set(evs.map((e) => e.props && e.props.lead_id).filter((v) => Number.isInteger(v))));
    if (!ids.length) return res.json({ ok: true, updated: 0, until, validDays });
    const r = await prisma.compounderLead.updateMany({
      where: { id: { in: ids }, is_test: false, discount_disabled: false, discount_permanent: false, OR: [{ discount_until: null }, { discount_until: { lt: until } }] },
      data: { discount_until: until },
    });
    res.json({ ok: true, updated: r.count, until, validDays });
  } catch (err) { next(err); }
});

// POST /api/compounder/sales/coach {message, history[]} — chat s AI vedoucím (mentor/kouč).
// GET /api/compounder/sales/meeting-day — režim schůzek: dnešní cíl, statistiky, úspěšnost, obchody, AI vedoucí (+ ?person_id= pro vedení)
router.get('/sales/meeting-day', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    let personId = salesMyPersonId(req);
    if (req.query.person_id && salesIsMgr(u)) personId = Number(req.query.person_id);
    if (!personId) return res.status(400).json({ error: 'Uživatel nemá přiřazenou osobu' });
    res.json(await require('../services/sales/meeting-mode').getDay(personId));
  } catch (err) { next(err); }
});

router.post('/sales/coach', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    let personId = salesMyPersonId(req);
    if (req.body && req.body.person_id && salesIsMgr(u)) personId = Number(req.body.person_id);
    if (!personId) return res.status(400).json({ error: 'Uživatel nemá přiřazenou osobu' });
    const message = String((req.body && req.body.message) || '').trim().slice(0, 2000);
    if (!message) return res.status(400).json({ error: 'Prázdná zpráva' });
    const history = Array.isArray(req.body && req.body.history)
      ? req.body.history.slice(-10).map((h) => ({ role: (h && h.role === 'user') ? 'user' : 'assistant', text: String((h && h.text) || '').slice(0, 2000) }))
      : [];
    const out = await salesMgr.coachReply(personId, message, history);
    // Ulož konverzaci na server (pro pozdější analýzu přemýšlení obchodníka) — best-effort.
    prisma.compounderEvent.create({ data: { sid: 'sales-coach-' + personId, event: 'sales_coach', props: { person_id: personId, role: 'user', text: message }, path: '/obchodnik' } }).catch(() => {});
    prisma.compounderEvent.create({ data: { sid: 'sales-coach-' + personId, event: 'sales_coach', props: { person_id: personId, role: 'assistant', text: String(out.reply || '').slice(0, 6000), actions: out.actions || [] }, path: '/obchodnik' } }).catch(() => {});
    res.json({ ok: true, reply: out.reply, actions: out.actions || [] });
  } catch (err) { next(err); }
});

// GET /api/compounder/sales/ai-instructions — editovatelné pokyny AI vedoucího (filozofie + priority).
router.get('/sales/ai-instructions', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    const isMgr = u.isSuperAdmin || u.role === 'admin' || (u.person && (u.person.is_sales_lead || u.person.is_salesperson));
    if (!isMgr) return res.status(403).json({ error: 'Jen obchod nebo admin' });
    const cur = await getSetting(salesMgr.AI_PLAN_INSTRUCTIONS_KEY, { type: 'string', defaultValue: salesMgr.AI_PLAN_INSTRUCTIONS_DEFAULT }).catch(() => null);
    res.json({ ok: true, instructions: (cur && String(cur)) || salesMgr.AI_PLAN_INSTRUCTIONS_DEFAULT, default: salesMgr.AI_PLAN_INSTRUCTIONS_DEFAULT });
  } catch (err) { next(err); }
});

// POST /api/compounder/sales/ai-instructions {instructions} — uloží pokyny (prázdné = obnoví výchozí).
router.post('/sales/ai-instructions', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    const isMgr = u.isSuperAdmin || u.role === 'admin' || (u.person && (u.person.is_sales_lead || u.person.is_salesperson));
    if (!isMgr) return res.status(403).json({ error: 'Jen obchod nebo admin' });
    const txt = String((req.body && req.body.instructions) || '').trim().slice(0, 8000);
    await setSetting(salesMgr.AI_PLAN_INSTRUCTIONS_KEY, txt || salesMgr.AI_PLAN_INSTRUCTIONS_DEFAULT, { type: 'string', userId: (u && u.id) || null });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /api/compounder/sellers — obchodníci pro přiřazení vlastníka leadu.
//   Aktivní Person s rolí "Obchodník" nebo "Vedoucí obchodu". Dostupné přihlášenému
//   internímu uživateli (na rozdíl od /api/sales/sellers, které je jen pro vedoucí/admin).
router.get('/sellers', requireAuth, async (req, res, next) => {
  try {
    const sellers = await prisma.person.findMany({
      where: { active: true, OR: [{ is_salesperson: true }, { is_sales_lead: true }] },
      orderBy: [{ last_name: 'asc' }, { first_name: 'asc' }],
      select: { id: true, first_name: true, last_name: true },
    });
    res.json(sellers);
  } catch (err) { next(err); }
});

// GET /api/compounder/sales-overview — přehled pro vedoucího obchodu (výkon týmu).
router.get('/sales-overview', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    const isMgr = u.isSuperAdmin || u.role === 'admin' || (u.person && u.person.is_sales_lead);
    if (!isMgr) return res.status(403).json({ error: 'Jen vedoucí obchodu nebo admin' });

    const leads = await prisma.compounderLead.findMany({
      where: { is_test: false }, // testovací kontakty do statistik nepočítáme
      select: { id: true, name: true, status: true, owner_person_id: true, created_at: true, updated_at: true },
      orderBy: { updated_at: 'desc' },
      take: 5000,
    });
    const ownerIds = Array.from(new Set(leads.map((l) => l.owner_person_id).filter(Boolean)));
    const persons = ownerIds.length
      ? await prisma.person.findMany({ where: { id: { in: ownerIds } }, select: { id: true, first_name: true, last_name: true } })
      : [];
    const nameById = {};
    persons.forEach((p) => { nameById[p.id] = ((p.first_name || '') + ' ' + (p.last_name || '')).trim() || ('#' + p.id); });

    const bySeller = {};
    let unassigned = 0, converted = 0;
    leads.forEach((l) => {
      if (l.status === 'converted') converted++;
      if (!l.owner_person_id) { unassigned++; return; }
      const sid = l.owner_person_id;
      const s = bySeller[sid] || (bySeller[sid] = { id: sid, name: nameById[sid] || ('#' + sid), total: 0, byStatus: { new: 0, contacted: 0, qualified: 0, converted: 0, rejected: 0 }, converted: 0, lastActivityAt: null });
      s.total++;
      if (s.byStatus[l.status] != null) s.byStatus[l.status]++;
      if (l.status === 'converted') s.converted++;
      const t = l.updated_at ? new Date(l.updated_at).getTime() : 0;
      if (t && (!s.lastActivityAt || t > new Date(s.lastActivityAt).getTime())) s.lastActivityAt = l.updated_at;
    });
    const sellers = Object.keys(bySeller).map((k) => {
      const s = bySeller[k];
      s.conversionPct = s.total ? Math.round((s.converted / s.total) * 100) : 0;
      return s;
    }).sort((a, b) => b.total - a.total);

    let resv = [];
    try { resv = await prisma.locationReservation.findMany({ select: { lead_id: true, kiosk_code: true, status: true, reserved_until: true }, orderBy: { created_at: 'desc' }, take: 500 }); } catch (e) { resv = []; }
    const leadById = {}; leads.forEach((l) => { leadById[l.id] = l; });
    const resvByStatus = {};
    const resvItems = resv.map((r) => {
      resvByStatus[r.status] = (resvByStatus[r.status] || 0) + 1;
      const lead = leadById[r.lead_id];
      return { kiosk_code: r.kiosk_code, status: r.status, reserved_until: r.reserved_until, lead_name: lead ? lead.name : null, owner_name: (lead && lead.owner_person_id) ? (nameById[lead.owner_person_id] || null) : null };
    });

    const recent = leads.slice(0, 15).map((l) => ({ lead_id: l.id, name: l.name, status: l.status, owner_name: l.owner_person_id ? (nameById[l.owner_person_id] || null) : null, updated_at: l.updated_at }));

    // Dnes aktivní leady (bez testovacích @bestseries.cz) — stejná logika jako denní hodnocení.
    let activeToday = [];
    try { const dg = await digestWorker.computeDigest(); activeToday = (dg && dg.perLead) || []; } catch (e) { activeToday = []; }

    res.json({
      ok: true,
      totals: { leads: leads.length, converted, conversionPct: leads.length ? Math.round((converted / leads.length) * 100) : 0, unassigned },
      sellers,
      reservations: { total: resv.length, byStatus: resvByStatus, items: resvItems.slice(0, 50) },
      recent,
      activeToday,
    });
  } catch (err) { next(err); }
});

// ─── Osobní prodejní plán ────────────────────────────────────────────────
const PLAN_METRICS = [
  { key: 'new_contacts', label: 'Nové kontakty' },
  { key: 'conversions', label: 'Převedené' },
  { key: 'reservations', label: 'Rezervace' },
  { key: 'revenue', label: 'Obrat (Kč)' },
];
const PLAN_PERIODS = ['day', 'week', 'month', 'year'];

function planPeriodStart(period) {
  const n = new Date();
  const d = new Date(n.getFullYear(), n.getMonth(), n.getDate());
  if (period === 'week') { const wd = (d.getDay() + 6) % 7; return new Date(d.getFullYear(), d.getMonth(), d.getDate() - wd); }
  if (period === 'month') return new Date(n.getFullYear(), n.getMonth(), 1);
  if (period === 'year') return new Date(n.getFullYear(), 0, 1);
  return d;
}

async function computePlanActuals(personId) {
  const leads = await prisma.compounderLead.findMany({
    where: { owner_person_id: personId, is_test: false },
    select: { id: true, status: true, created_at: true, updated_at: true },
    take: 10000,
  });
  const leadIds = leads.map((l) => l.id);
  let resv = [];
  if (leadIds.length) {
    try { resv = await prisma.locationReservation.findMany({ where: { lead_id: { in: leadIds } }, select: { created_at: true, purchase_price: true } }); } catch (e) { resv = []; }
  }
  const out = { new_contacts: {}, conversions: {}, reservations: {}, revenue: {} };
  PLAN_PERIODS.forEach((p) => {
    const from = planPeriodStart(p).getTime();
    out.new_contacts[p] = leads.filter((l) => l.created_at && new Date(l.created_at).getTime() >= from).length;
    out.conversions[p] = leads.filter((l) => l.status === 'converted' && l.updated_at && new Date(l.updated_at).getTime() >= from).length;
    const rIn = resv.filter((r) => r.created_at && new Date(r.created_at).getTime() >= from);
    out.reservations[p] = rIn.length;
    out.revenue[p] = rIn.reduce((s, r) => s + (r.purchase_price || 0), 0);
  });
  return out;
}

// GET /api/compounder/my-plan?person_id= — cíle + skutečnost. person_id jen pro vedoucí/admin.
router.get('/my-plan', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    const isMgr = u.isSuperAdmin || u.role === 'admin' || (u.person && u.person.is_sales_lead);
    let personId = (u.person && u.person.id) || null;
    if (req.query.person_id && isMgr) personId = Number(req.query.person_id);
    if (!personId) return res.json({ ok: true, metrics: PLAN_METRICS, periods: PLAN_PERIODS, data: {} });
    const targetsRows = await prisma.salesTarget.findMany({ where: { person_id: personId } });
    const targets = {};
    targetsRows.forEach((t) => { (targets[t.metric] || (targets[t.metric] = {}))[t.period] = t.value; });
    const actuals = await computePlanActuals(personId);
    const data = {};
    PLAN_METRICS.forEach((m) => {
      data[m.key] = {};
      PLAN_PERIODS.forEach((p) => {
        data[m.key][p] = { actual: (actuals[m.key] && actuals[m.key][p]) || 0, target: (targets[m.key] && targets[m.key][p]) || 0 };
      });
    });
    res.json({ ok: true, person_id: personId, metrics: PLAN_METRICS, periods: PLAN_PERIODS, data });
  } catch (err) { next(err); }
});

// POST /api/compounder/sales-targets {person_id, metric, period, value} — nastaví cíl (vedoucí/admin).
router.post('/sales-targets', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    const isMgr = u.isSuperAdmin || u.role === 'admin' || (u.person && u.person.is_sales_lead);
    if (!isMgr) return res.status(403).json({ error: 'Jen vedoucí obchodu nebo admin' });
    const b = req.body || {};
    const person_id = Number(b.person_id);
    const metric = String(b.metric || '');
    const period = String(b.period || '');
    const value = Math.max(0, Math.round(Number(b.value) || 0));
    if (!Number.isInteger(person_id)) return res.status(400).json({ error: 'Neplatné person_id' });
    if (!PLAN_METRICS.some((m) => m.key === metric)) return res.status(400).json({ error: 'Neplatná metrika' });
    if (PLAN_PERIODS.indexOf(period) === -1) return res.status(400).json({ error: 'Neplatná perioda' });
    const row = await prisma.salesTarget.upsert({
      where: { person_id_metric_period: { person_id, metric, period } },
      update: { value },
      create: { person_id, metric, period, value },
    });
    res.json({ ok: true, id: row.id, value: row.value });
  } catch (err) { next(err); }
});

// ─── Notifikace obchodníka (do Velína) ──────────────────────────────────────
const NOTIFY_DEFAULTS = { new_contact: true, contact_activity: true, invite_unopened: true };
async function getNotifyPrefs(personId) {
  const v = await getSetting('sales_notify.' + personId, { type: 'json', defaultValue: null }).catch(() => null);
  return Object.assign({}, NOTIFY_DEFAULTS, v || {});
}
function notifySalesperson(personId, payload) {
  try {
    const { notifyPerson } = require('../services/push/expo-push');
    notifyPerson(prisma, personId, payload);
  } catch (e) { /* push nesmí shodit operaci */ }
}

// GET /api/compounder/my-notify-settings — notifikační předvolby přihlášeného obchodníka.
router.get('/my-notify-settings', requireAuth, async (req, res, next) => {
  try {
    const pid = req.user && req.user.person && req.user.person.id;
    res.json({ ok: true, prefs: pid ? await getNotifyPrefs(pid) : NOTIFY_DEFAULTS });
  } catch (err) { next(err); }
});
// POST /api/compounder/my-notify-settings {new_contact, contact_activity, invite_unopened}
router.post('/my-notify-settings', requireAuth, async (req, res, next) => {
  try {
    const pid = req.user && req.user.person && req.user.person.id;
    if (!pid) return res.status(400).json({ error: 'Uživatel nemá přiřazenou osobu' });
    const b = req.body || {};
    const prefs = { new_contact: !!b.new_contact, contact_activity: !!b.contact_activity, invite_unopened: !!b.invite_unopened };
    await setSetting('sales_notify.' + pid, prefs);
    res.json({ ok: true, prefs });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════════════════
// AUTONOMNÍ AI VEDOUCÍ OBCHODU — denní úkoly, hodnocení, výplatní podklad
// ═══════════════════════════════════════════════════════════════════════════
function salesIsMgr(u) {
  u = u || {};
  return !!(u.isSuperAdmin || u.role === 'admin' || (u.person && u.person.is_sales_lead));
}
function salesMyPersonId(req) { return (req.user && req.user.person && req.user.person.id) || null; }
function todayStr() { return salesMgr.tzTodayStr(); }

async function loadDayPlan(personId, dateStr) {
  const date = new Date((dateStr || todayStr()) + 'T00:00:00Z');
  const plan = await prisma.salesDayPlan.findUnique({
    where: { person_id_date: { person_id: personId, date } },
    include: { tasks: { orderBy: [{ status: 'asc' }, { priority: 'asc' }, { id: 'asc' }] } },
  });
  return plan;
}

// GET /api/compounder/my-day?date=&person_id= — dnešní plán + úkoly.
// person_id smí zadat jen vedoucí/admin. generate=1 vytvoří plán, pokud chybí.
// Živý postup kvótových úkolů podle reálné aktivity v systému (jen zobrazení,
// úkol se NEuzavírá automaticky). Počítá se za daný den a jen aktivita obchodníka:
//   prospecting = nové kontakty, které obchodník sám založil (ne přidělené firmou)
//   meeting     = schůzky domluvené (vytvořené) dnes
//   call        = hovory zaznamenané přes tlačítko (SiteCommunication channel='call')
async function attachTaskProgress(plan, personId, dateStr) {
  if (!plan || !Array.isArray(plan.tasks) || !plan.tasks.length) return;
  const start = new Date(dateStr + 'T00:00:00');
  const end = new Date(start.getTime() + 86400000);
  const [newContacts, meetings, calls] = await Promise.all([
    prisma.compounderLead.count({ where: { created_by_person_id: personId, is_test: false, created_at: { gte: start, lt: end } } }).catch(() => 0),
    prisma.salesEvent.count({ where: { organizer_id: personId, created_at: { gte: start, lt: end } } }).catch(() => 0),
    prisma.siteCommunication.count({ where: { author_id: personId, channel: 'call', occurred_at: { gte: start, lt: end } } }).catch(() => 0),
  ]);
  const actualByKind = { prospecting: newContacts, meeting: meetings, call: calls };
  plan.tasks.forEach((t) => {
    const actual = actualByKind[t.kind];
    if (actual === undefined) return;
    const m = String(t.title || '').match(/\d+/); // cílové číslo z názvu úkolu ("Oslov 12 nových…")
    const target = m ? Number(m[0]) : null;
    if (!target) return;
    t.progress = { actual, target, metric: t.kind };
  });
}

router.get('/my-day', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    let personId = salesMyPersonId(req);
    if (req.query.person_id && salesIsMgr(u)) personId = Number(req.query.person_id);
    if (!personId) return res.status(400).json({ error: 'Uživatel nemá přiřazenou osobu' });
    const dateStr = String(req.query.date || todayStr()).slice(0, 10);
    let plan = await loadDayPlan(personId, dateStr);
    if (!plan && req.query.generate === '1') {
      await salesMgr.planDay(personId, dateStr, {});
      plan = await loadDayPlan(personId, dateStr);
    }
    const dayReview = await prisma.salesReview.findUnique({ where: { person_id_kind_period_start: { person_id: personId, kind: 'day', period_start: new Date(dateStr + 'T00:00:00Z') } } }).catch(() => null);
    // Hodnocení včerejšího dne (obchodník ho chce vidět i tady).
    const prevStr = new Date(new Date(dateStr + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
    const prevDayReview = await prisma.salesReview.findUnique({ where: { person_id_kind_period_start: { person_id: personId, kind: 'day', period_start: new Date(prevStr + 'T00:00:00Z') } } }).catch(() => null);
    if (plan) await attachTaskProgress(plan, personId, dateStr).catch(() => {});
    const dayStart = new Date(dateStr + 'T00:00:00');
    const dayEnd = new Date(dateStr + 'T23:59:59.999');
    // Úkoly „zavolej a kvalifikuj / oživit" ber jako HOTOVÉ, když byl kontakt dnes volaný.
    try {
      if (plan && Array.isArray(plan.tasks)) {
        const openCalls = plan.tasks.filter((t) => t.status === 'open' && t.lead_id && (t.kind === 'call' || t.kind === 'followup'));
        if (openCalls.length) {
          const ids = Array.from(new Set(openCalls.map((t) => t.lead_id)));
          const called = await prisma.compounderLead.findMany({ where: { id: { in: ids }, last_called_at: { gte: dayStart, lte: dayEnd } }, select: { id: true, last_called_at: true } });
          const calledMap = new Map(called.map((l) => [l.id, l.last_called_at]));
          for (const t of openCalls) {
            if (!calledMap.has(t.lead_id)) continue;
            const at = calledMap.get(t.lead_id);
            const hh = at ? (('0' + new Date(at).getHours()).slice(-2) + ':' + ('0' + new Date(at).getMinutes()).slice(-2)) : '';
            const note = 'Automaticky: dnes voláno' + (hh ? ' ' + hh : '');
            await prisma.salesTask.update({ where: { id: t.id }, data: { status: 'done', done_at: new Date(), done_note: note } }).catch(() => {});
            t.status = 'done'; t.done_at = new Date(); t.done_note = note;
          }
        }
      }
    } catch (e) { /* auto-complete best-effort */ }
    // Doplň k úkolům aktuální stav kontaktu (pro zobrazení na kartě úkolu).
    try {
      if (plan && Array.isArray(plan.tasks)) {
        const lids = Array.from(new Set(plan.tasks.map((t) => t.lead_id).filter(Boolean)));
        if (lids.length) {
          const ls = await prisma.compounderLead.findMany({ where: { id: { in: lids } }, select: { id: true, status: true, notes: true, activity_log: true } });
          const smap = new Map(ls.map((l) => [l.id, l.status]));
          const nmap = new Map(ls.map((l) => [l.id, l.notes]));
          const amap = new Map(ls.map((l) => [l.id, l.activity_log]));
          plan.tasks.forEach((t) => { if (t.lead_id && smap.has(t.lead_id)) t.lead_status = smap.get(t.lead_id); if (t.lead_id && nmap.has(t.lead_id)) t.lead_notes = nmap.get(t.lead_id) || null; if (t.lead_id && amap.has(t.lead_id)) t.lead_activity = amap.get(t.lead_id) || null; });
          // Byl kontakt někdy na portálu? (portal_view event) — ať je to vidět rovnou u úkolu.
          const portalIds = new Set();
          try {
            const pv = await prisma.compounderEvent.findMany({ where: { event: 'portal_view', OR: lids.map((id) => ({ props: { path: ['lead_id'], equals: id } })) }, select: { props: true }, take: 20000 });
            pv.forEach((e) => { const lid = e.props && e.props.lead_id; if (lid != null) portalIds.add(Number(lid)); });
          } catch (e) { /* portál best-effort */ }
          plan.tasks.forEach((t) => { if (t.lead_id) t.lead_on_portal = portalIds.has(Number(t.lead_id)); });
          // Všechny kalendářní události s kontaktem (kontext přímo u úkolu).
          try {
            const evs = await prisma.salesEvent.findMany({
              where: { compounder_lead_id: { in: lids } },
              select: { compounder_lead_id: true, title: true, start_at: true, event_type: true, status: true },
              orderBy: { start_at: 'asc' },
            });
            const emap = new Map();
            evs.forEach((e) => { const a = emap.get(e.compounder_lead_id) || []; a.push({ when: e.start_at, type: e.event_type, title: e.title, status: e.status }); emap.set(e.compounder_lead_id, a); });
            plan.tasks.forEach((t) => { if (t.lead_id && emap.has(t.lead_id)) t.lead_events = emap.get(t.lead_id); });
          } catch (e) { /* události best-effort */ }
        }
      }
    } catch (e) { /* stav kontaktu best-effort */ }
    // Dnešní statistiky aktivity obchodníka (volání / odeslané přístupy / domluvené schůzky / nové kontakty).
    let stats = { calls: 0, invites: 0, meetings: 0, new_contacts: 0 };
    try {
      // Volání a Přístupy se dopočítají níže z akcí (aby seděly s grafem historie). Tady jen schůzky + nové.
      const [meetings, newContacts] = await Promise.all([
        prisma.salesEvent.count({ where: { organizer_id: personId, event_type: 'meeting', created_at: { gte: dayStart, lte: dayEnd } } }),
        prisma.compounderLead.count({ where: { owner_person_id: personId, created_at: { gte: dayStart, lte: dayEnd } } }),
      ]);
      stats = { calls: 0, invites: 0, meetings, new_contacts: newContacts };
    } catch (e) { /* statistiky best-effort */ }
    // Odpracováno dnes: reálný/odhadovaný čas napříč aktivitami (volání měřené, přístupy ~2 min,
    // proběhlé schůzky max 90 min, nové kontakty ~3 min). Nepřekročí realitu jako součet odhadů úkolů.
    stats.time_by = { calls: 0, access: 0, meetings: 0, new: 0 };
    stats.worked_min = 0;
    try {
      // Volání — měřeno z akcí: úsek hovor → další akce, strop 15 min.
      const CAP = 15 * 60 * 1000;
      const evs = await prisma.compounderEvent.findMany({
        where: { event: 'sales_action', created_at: { gte: dayStart, lte: dayEnd }, props: { path: ['person_id'], equals: personId } },
        select: { props: true, created_at: true }, orderBy: { created_at: 'asc' }, take: 5000,
      });
      let callMs = 0; const nowMs = Date.now();
      for (let i = 0; i < evs.length; i++) {
        if (!evs[i].props || evs[i].props.action !== 'call') continue;
        const start = new Date(evs[i].created_at).getTime();
        const end = evs[i + 1] ? new Date(evs[i + 1].created_at).getTime() : nowMs;
        callMs += Math.min(Math.max(0, end - start), CAP);
      }
      const callsMin = Math.round(callMs / 60000);
      // Počty pro dlaždice = počet AKCÍ dnes (shodné s grafem historie): volání a odeslané přístupy.
      stats.calls = evs.filter((e) => e.props && e.props.action === 'call').length;
      stats.invites = evs.filter((e) => e.props && (e.props.action === 'send_access' || e.props.action === 'copy_link')).length;
      const accessMin = stats.invites * 2; // ~2 min na odeslání přístupu
      let meetMin = 0; // proběhlé schůzky, každá max 90 min
      try {
        const held = await prisma.salesEvent.findMany({ where: { organizer_id: personId, event_type: 'meeting', start_at: { gte: dayStart, lte: new Date() } }, select: { start_at: true, end_at: true } });
        held.forEach((m) => { const dur = m.end_at ? Math.round((new Date(m.end_at) - new Date(m.start_at)) / 60000) : 60; meetMin += Math.max(0, Math.min(dur, 90)); });
      } catch (e) { /* meetings best-effort */ }
      // Nové kontakty — čas počítej JEN u ručně získaných; příchozí (FB reklama, web) i importované
      // leady sem nepatří (přijdou samy / řeší se hromadně v importu).
      let newManual = 0;
      try { newManual = await prisma.compounderLead.count({ where: { owner_person_id: personId, created_at: { gte: dayStart, lte: dayEnd }, NOT: { source: { in: ['facebook_ads', 'web', 'import'] } } } }); } catch (e) { /* 0 */ }
      const newMin = newManual * 3; // ~3 min na ručně získaný kontakt
      // Importy — cca 15 min na jednu importní dávku (počet dávek = počet import událostí dnes).
      let importMin = 0;
      try {
        const imp = evs.filter((e) => e.props && e.props.action === 'import').length;
        importMin = imp * 15;
      } catch (e) { /* 0 */ }
      stats.time_by = { calls: callsMin, access: accessMin, meetings: meetMin, new: newMin + importMin };
      stats.worked_min = callsMin + accessMin + meetMin + newMin + importMin;
    } catch (e) { /* čas best-effort */ }
    stats.time_spent_min = stats.worked_min;
    res.json({ ok: true, person_id: personId, date: dateStr, plan: plan || null, review: dayReview || null, prevDayReview: prevDayReview || null, prevDayDate: prevStr, stats });
  } catch (err) { next(err); }
});

// GET /api/compounder/sales/stats-history?metric=calls|access|meetings|new&period=day|week|month|year
// Historický vývoj metriky obchodníka (pro proklik z dlaždice statistik).
router.get('/sales/stats-history', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    let personId = salesMyPersonId(req);
    if (req.query.person_id && salesIsMgr(u)) personId = Number(req.query.person_id);
    if (!personId) return res.status(400).json({ error: 'Uživatel nemá přiřazenou osobu' });
    const metric = ['calls', 'access', 'meetings', 'new'].indexOf(String(req.query.metric)) >= 0 ? String(req.query.metric) : 'new';
    const period = ['day', 'week', 'month', 'year'].indexOf(String(req.query.period)) >= 0 ? String(req.query.period) : 'day';
    const CZM = ['led', 'úno', 'bře', 'dub', 'kvě', 'čvn', 'čvc', 'srp', 'zář', 'říj', 'lis', 'pro'];
    const now = new Date();
    const buckets = [];
    if (period === 'day') {
      for (let i = 13; i >= 0; i--) { const s = new Date(now); s.setHours(0, 0, 0, 0); s.setDate(s.getDate() - i); const e = new Date(s); e.setDate(e.getDate() + 1); buckets.push({ start: s, end: e, label: s.getDate() + '.' + (s.getMonth() + 1) + '.' }); }
    } else if (period === 'week') {
      for (let i = 11; i >= 0; i--) { const e = new Date(now); e.setHours(0, 0, 0, 0); e.setDate(e.getDate() - i * 7 + 1); const s = new Date(e); s.setDate(s.getDate() - 7); buckets.push({ start: s, end: e, label: s.getDate() + '.' + (s.getMonth() + 1) + '.' }); }
    } else if (period === 'month') {
      for (let i = 11; i >= 0; i--) { const s = new Date(now.getFullYear(), now.getMonth() - i, 1); const e = new Date(now.getFullYear(), now.getMonth() - i + 1, 1); buckets.push({ start: s, end: e, label: CZM[s.getMonth()] + ' ' + String(s.getFullYear()).slice(2) }); }
    } else {
      for (let i = 4; i >= 0; i--) { const s = new Date(now.getFullYear() - i, 0, 1); const e = new Date(now.getFullYear() - i + 1, 0, 1); buckets.push({ start: s, end: e, label: String(s.getFullYear()) }); }
    }
    const rangeStart = buckets[0].start;
    let times = [];
    try {
      if (metric === 'new') {
        const rows = await prisma.compounderLead.findMany({ where: { owner_person_id: personId, is_test: false, created_at: { gte: rangeStart } }, select: { created_at: true }, take: 50000 });
        times = rows.map((r) => r.created_at);
      } else if (metric === 'meetings') {
        const rows = await prisma.salesEvent.findMany({ where: { organizer_id: personId, event_type: 'meeting', created_at: { gte: rangeStart } }, select: { created_at: true }, take: 50000 });
        times = rows.map((r) => r.created_at);
      } else {
        const actions = metric === 'calls' ? ['call'] : ['send_access', 'copy_link'];
        const rows = await prisma.compounderEvent.findMany({ where: { event: 'sales_action', created_at: { gte: rangeStart }, props: { path: ['person_id'], equals: personId } }, select: { props: true, created_at: true }, take: 100000 });
        times = rows.filter((r) => r.props && actions.indexOf(r.props.action) >= 0).map((r) => r.created_at);
      }
    } catch (e) { times = []; }
    const series = buckets.map((b) => ({ label: b.label, value: 0 }));
    times.forEach((t) => { const ms = new Date(t).getTime(); for (let i = 0; i < buckets.length; i++) { if (ms >= buckets[i].start.getTime() && ms < buckets[i].end.getTime()) { series[i].value += 1; break; } } });
    const total = series.reduce((a, s) => a + s.value, 0);
    res.json({ ok: true, metric, period, series, total });
  } catch (err) { next(err); }
});

// Domluvená schůzka zavře u kontaktu starší otevřené hovory a dosledování
// (slíbené kroky zůstávají). Bez toho visí staré „Dosledovat (nedovoláno)"
// jako PROŠVIHNUTO a plánovač dne ho obchodníkovi pořád podstrkuje, přestože
// je schůzka naplánovaná. `POST /api/sales/events` tohle dělá už dávno —
// rezervace schůzky z webu / od majitele jdou ale jinudy.
async function _superseduj(leadId) {
  try {
    const { closeStepsSupersededByMeeting } = require('../services/sales/supersede');
    await closeStepsSupersededByMeeting(leadId, { prisma });
  } catch (e) { console.warn('[meeting] úklid starších kroků:', e.message); }
}

// Po splnění/přeskočení úkolu ZAVŘI podkladovou kalendářní událost, aby se prošvihnutý krok
// příští den znovu neobjevil. Zavře jak zdrojovou událost (source_event_id), tak všechny
// otevřené minulé/dnešní události daného kontaktu (staré sliby už jsou vyřízené).
async function _closeTaskEvents(task, mode) {
  try {
    const evStatus = mode === 'skip' ? 'cancelled' : 'done';
    const OPEN = { notIn: ['done', 'cancelled', 'canceled'] };
    const todayEnd = new Date(); todayEnd.setHours(23, 59, 59, 999);
    if (task.source_event_id) {
      await prisma.salesEvent.updateMany({ where: { id: task.source_event_id, status: OPEN }, data: { status: evStatus } }).catch(() => {});
    }
    if (task.lead_id) {
      await prisma.salesEvent.updateMany({
        where: { compounder_lead_id: task.lead_id, status: OPEN, start_at: { lte: todayEnd } },
        data: { status: evStatus },
      }).catch(() => {});
    }
  } catch (e) { /* best-effort */ }
}

// POST /api/compounder/tasks/:id/done {note}
router.post('/tasks/:id/done', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const task = await prisma.salesTask.findUnique({ where: { id } });
    if (!task) return res.status(404).json({ error: 'Úkol nenalezen' });
    if (task.person_id !== salesMyPersonId(req) && !salesIsMgr(req.user)) return res.status(403).json({ error: 'Není váš úkol' });
    const note = req.body && req.body.note ? String(req.body.note).slice(0, 1000) : null;
    const upd = await prisma.salesTask.update({ where: { id }, data: { status: 'done', done_at: new Date(), done_note: note } });
    await _closeTaskEvents(task, 'done');
    res.json({ ok: true, task: upd });
  } catch (err) { next(err); }
});

// POST /api/compounder/tasks/:id/skip {reason}
router.post('/tasks/:id/skip', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const task = await prisma.salesTask.findUnique({ where: { id } });
    if (!task) return res.status(404).json({ error: 'Úkol nenalezen' });
    if (task.person_id !== salesMyPersonId(req) && !salesIsMgr(req.user)) return res.status(403).json({ error: 'Není váš úkol' });
    const reason = req.body && req.body.reason ? String(req.body.reason).slice(0, 1000).trim() : '';
    if (!reason) return res.status(400).json({ error: 'Uveď důvod přeskočení.' });
    const upd = await prisma.salesTask.update({ where: { id }, data: { status: 'skipped', skipped_reason: reason } });
    await _closeTaskEvents(task, 'skip');
    // Uvolněný čas nesmí propadnout: AI dogeneruje náhradní úkol(y) na stejný čas
    // (zohlední důvod). Fond dne zkrátí jen dovolená/lékař → tehdy se nedoplňuje.
    let replacement = null;
    try { replacement = await salesMgr.replaceSkippedTask(upd); } catch (e) { replacement = null; }
    res.json({ ok: true, task: upd, replacement });
  } catch (err) { next(err); }
});

// POST /api/compounder/tasks/:id/reopen — vrátí úkol do open.
router.post('/tasks/:id/reopen', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const task = await prisma.salesTask.findUnique({ where: { id } });
    if (!task) return res.status(404).json({ error: 'Úkol nenalezen' });
    if (task.person_id !== salesMyPersonId(req) && !salesIsMgr(req.user)) return res.status(403).json({ error: 'Není váš úkol' });
    const upd = await prisma.salesTask.update({ where: { id }, data: { status: 'open', done_at: null, done_note: null, skipped_reason: null } });
    res.json({ ok: true, task: upd });
  } catch (err) { next(err); }
});

// POST /api/compounder/tasks {title, detail, kind, priority, lead_id, date} — ruční úkol (self/manager).
router.post('/tasks', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    let personId = salesMyPersonId(req);
    const b = req.body || {};
    if (b.person_id && (salesIsMgr(u) || _canSeeAllLeads(req))) personId = Number(b.person_id);
    if (!personId) return res.status(400).json({ error: 'Uživatel nemá přiřazenou osobu' });
    const title = String(b.title || '').trim().slice(0, 480);
    if (!title) return res.status(400).json({ error: 'Chybí název úkolu' });
    const dateStr = String(b.date || todayStr()).slice(0, 10);
    const date = new Date(dateStr + 'T00:00:00Z');
    const plan = await prisma.salesDayPlan.upsert({
      where: { person_id_date: { person_id: personId, date } },
      create: { person_id: personId, date, generated_by: salesIsMgr(u) && Number(b.person_id) === personId ? 'manager' : 'self', status: 'published' },
      update: {},
    });
    const kinds = ['call', 'followup', 'invite', 'close', 'reservation', 'meeting', 'admin', 'other'];
    const task = await prisma.salesTask.create({
      data: {
        day_plan_id: plan.id, person_id: personId,
        lead_id: Number.isInteger(Number(b.lead_id)) && Number(b.lead_id) > 0 ? Number(b.lead_id) : null,
        kind: kinds.indexOf(String(b.kind)) >= 0 ? String(b.kind) : 'other',
        title, detail: b.detail ? String(b.detail).slice(0, 1000) : null,
        priority: Math.max(1, Math.min(5, Math.round(Number(b.priority) || 3))),
        status: 'open',
      },
    });
    res.json({ ok: true, task });
  } catch (err) { next(err); }
});

// GET /api/compounder/my-reviews?kind=day|week|month&limit=&person_id=
router.get('/my-reviews', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    let personId = salesMyPersonId(req);
    if (req.query.person_id && salesIsMgr(u)) personId = Number(req.query.person_id);
    if (!personId) return res.status(400).json({ error: 'Uživatel nemá přiřazenou osobu' });
    const kind = ['day', 'week', 'month'].indexOf(String(req.query.kind)) >= 0 ? String(req.query.kind) : null;
    const limit = Math.min(60, Math.max(1, Number(req.query.limit) || 14));
    const where = { person_id: personId };
    if (kind) where.kind = kind;
    const rows = await prisma.salesReview.findMany({ where, orderBy: { period_start: 'desc' }, take: limit });
    res.json({ ok: true, person_id: personId, reviews: rows });
  } catch (err) { next(err); }
});

// ─── Vedoucí / admin ─────────────────────────────────────────────────────────
// POST /api/compounder/sales/generate-day {person_id?, date?, force?}
router.post('/sales/generate-day', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    const b = req.body || {};
    let personId = salesMyPersonId(req);
    if (b.person_id && salesIsMgr(u)) personId = Number(b.person_id);
    if (!personId) return res.status(400).json({ error: 'Chybí person_id' });
    if (personId !== salesMyPersonId(req) && !salesIsMgr(u)) return res.status(403).json({ error: 'Jen vedoucí/admin' });
    const dateStr = String(b.date || todayStr()).slice(0, 10);
    const r = await salesMgr.planDay(personId, dateStr, { force: !!b.force });
    if (!r) return res.status(502).json({ ok: false, error: 'AI se teď nepodařilo vygenerovat plán. Zkus to prosím za chvíli znovu.' });
    res.json({ ok: true, created: r.created, skipped: r.skipped, plan: r.plan });
  } catch (err) { next(err); }
});

// POST /api/compounder/sales/generate-team {date?, force?} — rozdá denní plán VŠEM obchodníkům (vedoucí/admin).
router.post('/sales/generate-team', requireAuth, async (req, res, next) => {
  try {
    if (!salesIsMgr(req.user)) return res.status(403).json({ error: 'Jen vedoucí/admin' });
    const b = req.body || {};
    const dateStr = String(b.date || todayStr()).slice(0, 10);
    const worker = require('../services/sales/sales-manager-worker');
    const out = await worker.runMorning(dateStr, { force: !!b.force });
    res.json({ ok: true, planned: out.planned, detail: out.detail || [] });
  } catch (err) { next(err); }
});

// POST /api/compounder/sales/review-day {person_id?, date?}
router.post('/sales/review-day', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    const b = req.body || {};
    let personId = salesMyPersonId(req);
    if (b.person_id && salesIsMgr(u)) personId = Number(b.person_id);
    if (!personId) return res.status(400).json({ error: 'Chybí person_id' });
    if (personId !== salesMyPersonId(req) && !salesIsMgr(u)) return res.status(403).json({ error: 'Jen vedoucí/admin' });
    const dateStr = String(b.date || todayStr()).slice(0, 10);
    const review = await salesMgr.reviewDay(personId, dateStr);
    res.json({ ok: true, review });
  } catch (err) { next(err); }
});

// POST /api/compounder/sales/review-period {person_id, kind, date?} — jen vedoucí/admin.
router.post('/sales/review-period', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    if (!salesIsMgr(u)) return res.status(403).json({ error: 'Jen vedoucí/admin' });
    const b = req.body || {};
    const personId = Number(b.person_id);
    const kind = ['week', 'month'].indexOf(String(b.kind)) >= 0 ? String(b.kind) : null;
    if (!Number.isInteger(personId) || !kind) return res.status(400).json({ error: 'Chybí person_id nebo kind (week|month)' });
    const dateStr = String(b.date || todayStr()).slice(0, 10);
    const review = await salesMgr.reviewPeriod(personId, kind, dateStr);
    res.json({ ok: true, review });
  } catch (err) { next(err); }
});

// GET /api/compounder/sales/team-day?date= — přehled dne za celý tým (vedoucí/admin).
router.get('/sales/team-day', requireAuth, async (req, res, next) => {
  try {
    if (!salesIsMgr(req.user)) return res.status(403).json({ error: 'Jen vedoucí/admin' });
    const dateStr = String(req.query.date || todayStr()).slice(0, 10);
    const report = await salesMgr.buildOwnerReport(dateStr);
    res.json({ ok: true, ...report });
  } catch (err) { next(err); }
});

// GET /api/compounder/sales/my-stats?date= — statistiky přihlášeného obchodníka (stejný blok jako vidí vedoucí).
router.get('/sales/my-stats', requireAuth, async (req, res, next) => {
  try {
    const pid = (req.user && req.user.person_id) || (req.user && req.user.person && req.user.person.id) || null;
    if (!pid) return res.status(400).json({ error: 'Uživatel nemá přiřazenou osobu' });
    const person = await prisma.person.findUnique({ where: { id: pid }, select: { id: true, first_name: true, last_name: true } });
    if (!person) return res.status(404).json({ error: 'Osoba nenalezena' });
    const dateStr = String(req.query.date || todayStr()).slice(0, 10);
    const stats = await salesMgr.buildPersonDayStats({ id: person.id, name: ((person.first_name || '') + ' ' + (person.last_name || '')).trim() }, dateStr);
    res.json({ ok: true, date: dateStr, person: stats });
  } catch (err) { next(err); }
});

// GET /api/compounder/sales/reviews?kind=month&period_start= — hodnocení celého týmu (vedoucí/admin).
router.get('/sales/reviews', requireAuth, async (req, res, next) => {
  try {
    if (!salesIsMgr(req.user)) return res.status(403).json({ error: 'Jen vedoucí/admin' });
    const kind = ['day', 'week', 'month'].indexOf(String(req.query.kind)) >= 0 ? String(req.query.kind) : 'month';
    const where = { kind };
    if (req.query.period_start) where.period_start = new Date(String(req.query.period_start).slice(0, 10) + 'T00:00:00Z');
    const rows = await prisma.salesReview.findMany({ where, orderBy: [{ period_start: 'desc' }, { person_id: 'asc' }], take: 200 });
    const pids = [...new Set(rows.map((r) => r.person_id))];
    const people = pids.length ? await prisma.person.findMany({ where: { id: { in: pids } }, select: { id: true, first_name: true, last_name: true } }) : [];
    const nameById = {}; people.forEach((p) => { nameById[p.id] = `${p.first_name || ''} ${p.last_name || ''}`.trim(); });
    res.json({ ok: true, kind, reviews: rows.map((r) => ({ ...r, person_name: nameById[r.person_id] || ('#' + r.person_id) })) });
  } catch (err) { next(err); }
});

// POST /api/compounder/sales/reviews/:id/approve {approved_total, approved_note} — schválení výplaty (vedoucí/admin).
router.post('/sales/reviews/:id/approve', requireAuth, async (req, res, next) => {
  try {
    const u = req.user || {};
    if (!salesIsMgr(u)) return res.status(403).json({ error: 'Jen vedoucí/admin' });
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const b = req.body || {};
    const approvedTotal = (b.approved_total == null || b.approved_total === '') ? null : Math.round(Number(b.approved_total));
    const upd = await prisma.salesReview.update({
      where: { id },
      data: { approved_at: new Date(), approved_by_person_id: salesMyPersonId(req), approved_total: approvedTotal, approved_note: b.approved_note ? String(b.approved_note).slice(0, 1200) : null },
    });
    res.json({ ok: true, review: upd });
  } catch (err) { next(err); }
});

// POST /api/compounder/sales/owner-report {date} — ruční odeslání denního reportu majitelům (vedoucí/admin).
router.post('/sales/owner-report', requireAuth, async (req, res, next) => {
  try {
    if (!salesIsMgr(req.user)) return res.status(403).json({ error: 'Jen vedoucí/admin' });
    const dateStr = String((req.body && req.body.date) || todayStr()).slice(0, 10);
    const out = await salesMgr.reportToOwners(dateStr);
    res.json({ ok: true, title: out.title, body: out.body });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/:id/send-access — pošle leadovi přihlašovací odkaz na portál.
router.post('/leads/:id/send-access', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const lead = await prisma.compounderLead.findUnique({
      where: { id }, select: { id: true, name: true, email: true, lang: true, status: true },
    });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    if (!lead.email) return res.status(400).json({ error: 'Kontakt nemá e-mail — přístup nelze odeslat.' });
    const url = `${portalBase()}/portal?t=${makeLoginToken(lead.id)}`;
    await sendPortalLogin({ name: lead.name, email: lead.email, lang: lead.lang }, url);
    const _setSent = ['new', 'nedovolano', 'volat_pristi', 'contacted'].indexOf(lead.status) >= 0;
    const updated = await prisma.compounderLead.update({
      where: { id },
      data: Object.assign({ access_sent_count: { increment: 1 }, access_last_sent_at: new Date() }, _setSent ? { status: 'access_sent' } : {}),
      select: { access_sent_count: true, access_last_sent_at: true, status: true },
    });
    console.log(`[compounder] Přístup (odkaz) odeslán: lead #${id} (${updated.access_sent_count}×)`);
    res.json({ ok: true, access_sent_count: updated.access_sent_count, access_last_sent_at: updated.access_last_sent_at });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/:id/access-link — vrátí přihlašovací odkaz + text pro WhatsApp
// (neposílá e-mail; obchodník odkaz odešle přes WhatsApp). Počítá se jako odeslání přístupu.
const WA_MSG = {
  cs: (n, u) => `Dobrý den, zde je Váš osobní přístup do Compounder Portalu: ${u}`,
  sk: (n, u) => `Dobrý deň, tu je Váš osobný prístup do Compounder Portálu: ${u}`,
  en: (n, u) => `Hello, here is your personal access to the Compounder Portal: ${u}`,
  de: (n, u) => `Hallo, hier ist Ihr persönlicher Zugang zum Compounder Portal: ${u}`,
  pl: (n, u) => `Dzień dobry, oto Twój osobisty dostęp do Compounder Portal: ${u}`,
};
// Řádek s odkazem na leták/prospekt — připojí se k SMS/WhatsApp zprávě s přístupem.
// (SMS ani wa.me odkaz neumí vložit obrázek, proto přikládáme odkaz; WhatsApp u něj
// zobrazí náhled letáku.)
const FLYER_LINE = {
  cs: (u) => `Leták: ${u}`,
  sk: (u) => `Leták: ${u}`,
  en: (u) => `Flyer: ${u}`,
  de: (u) => `Flyer: ${u}`,
  pl: (u) => `Ulotka: ${u}`,
};
router.post('/leads/:id/access-link', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const lead = await prisma.compounderLead.findUnique({
      where: { id }, select: { id: true, name: true, phone: true, lang: true, status: true },
    });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    const url = `${portalBase()}/portal?t=${makeLoginToken(lead.id)}`;
    const code = String(lead.lang || 'cs').toLowerCase().split(/[-_]/)[0];
    const msgFn = WA_MSG[code] || WA_MSG.cs;
    const flyerFn = FLYER_LINE[code] || FLYER_LINE.cs;
    const message = msgFn(lead.name || '', url) + '\n\n' + flyerFn(flyerImageUrl());
    // Telefon → jen číslice (wa.me/SMS formát), odstraň +, mezery, 00 prefix. Bez telefonu = jen odkaz ke kopírování.
    let wa = lead.phone ? String(lead.phone).replace(/[^\d]/g, '') : '';
    if (wa.startsWith('00')) wa = wa.slice(2);
    const _setSent = ['new', 'nedovolano', 'volat_pristi', 'contacted'].indexOf(lead.status) >= 0;
    const updated = await prisma.compounderLead.update({
      where: { id },
      data: Object.assign({ access_sent_count: { increment: 1 }, access_last_sent_at: new Date() }, _setSent ? { status: 'access_sent' } : {}),
      select: { access_sent_count: true, access_last_sent_at: true, status: true },
    });
    res.json({ ok: true, url, phone: wa || null, message, access_sent_count: updated.access_sent_count, access_last_sent_at: updated.access_last_sent_at });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/:id/economy-link — odeslání JEDINEČNÉHO odkazu na Ekonomiku (laundromats.eu/cesta/ekonomika)
// kontaktu přes WhatsApp (vrací text + číslo, otevře klient), SMS nebo e-mail (odešle server). Smí jen Jan Holý a Tomáš Holý.
// Odkaz nese podepsaný osobní kód ?l=<kód> → návštěvy a chování na stránkách se vážou na kontakt.
async function _isEconomyLinkSender(req) {
  const pid = salesMyPersonId(req); if (!pid) return false;
  const p = await prisma.person.findUnique({ where: { id: pid }, select: { first_name: true, last_name: true } }).catch(() => null);
  if (!p) return false;
  const nrm = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  const full = nrm(p.first_name) + ' ' + nrm(p.last_name);
  return full === 'jan holy' || full === 'tomas holy';
}
router.post('/leads/:id/economy-link', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    if (!(await _isEconomyLinkSender(req))) return res.status(403).json({ error: 'Odkaz na ekonomiku smí posílat jen Jan Holý a Tomáš Holý.' });
    const channel = String((req.body && req.body.channel) || '');
    if (['whatsapp', 'sms', 'email'].indexOf(channel) === -1) return res.status(400).json({ error: 'Neplatný kanál' });
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, name: true, first_name: true, email: true, phone: true, lang: true } });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    const pl = String(lead.lang || '').toLowerCase().startsWith('pl') || /^(\+|00)48/.test(String(lead.phone || '').replace(/[\s()-]/g, ''));
    const base = String(process.env.LM_URL || 'https://laundromats.eu').replace(/\/+$/, '');
    const ch = channel === 'whatsapp' ? 'wa' : channel; // označení zdroje v odkazu → vidíme, odkud kontakt přišel
    // Česky: zákazník dostane účet na laundromats.eu s rolí Ekonomika → odkaz vede na dokončení účtu (heslo),
    // pak rovnou na Ekonomiku v jeho účtu. Bez e-mailu (nebo polsky) zůstává veřejná stránka Ekonomiky jako dřív.
    let acc = null, accErr = null;
    if (!pl) { try { acc = await require('./lm-accounts.routes').ensureAccountForLead(Object.assign({}, lead, await prisma.compounderLead.findUnique({ where: { id: lead.id }, select: { last_name: true } }))); } catch (e) { console.warn('[economy-link] účet:', e.message); accErr = e.message; acc = null; } }
    // Stav účtu posíláme zpátky do aplikace Obchodník — ať je na první pohled vidět,
    // jestli zákazník dostal odkaz na dokončení účtu, nebo jen veřejnou stránku.
    const ucet = pl
      ? { stav: 'verejna_stranka', duvod: 'polský kontakt' }
      : (acc && acc.ok)
        ? { stav: acc.token ? (acc.created ? 'zalozen' : 'ceka_na_heslo') : 'existujici', needs_email: !!acc.needs_email, needs_phone: !!acc.needs_phone, account_id: acc.account_id }
        : { stav: 'verejna_stranka', duvod: accErr || (acc && acc.reason) || 'neznámý důvod' };
    const tl = 'l=' + makeShortCode(lead.id) + '&ch=' + ch;
    const link = acc && acc.ok
      ? (acc.token ? base + '/cesta/aktivace?t=' + acc.token + '&' + tl : base + '/cesta/ucet/ekonomika?' + tl)
      : base + (pl ? '/cesta/pl/ekonomika' : '/cesta/ekonomika') + '?' + tl;
    if (acc && acc.ok && acc.created) {
      try { const L0 = await prisma.compounderLead.findUnique({ where: { id: lead.id }, select: { activity_log: true } }); await prisma.compounderLead.update({ where: { id: lead.id }, data: { activity_log: new Date().toISOString().replace('T', ' ').slice(0, 16) + ' · Založen účet na laundromats.eu (role Ekonomika) — odkaz na dokončení účtu' + (L0 && L0.activity_log ? '\n' + L0.activity_log : '') } }); } catch (e) { /* best-effort */ }
    }
    let first = String(lead.first_name || '').trim(); if (!first && lead.name) first = String(lead.name).trim().split(/\s+/)[0];
    let hello = first;
    if (!pl && first) { try { hello = require('../services/vocative').vocativeFirstName(first) || first; } catch (e) { hello = first; } }
    const text = pl
      ? (first ? 'Dzień dobry ' + first + ', ' : 'Dzień dobry, ') + 'przesyłam ekonomikę automatu pralniczego — możesz dostosować liczby do swojej lokalizacji: ' + link
      : (acc && acc.ok && acc.token)
        ? (hello ? 'Dobrý den ' + hello + ', ' : 'Dobrý den, ') + 'založili jsme vám přístup k ekonomice prádlomatu na laundromats.eu. Stačí si nastavit heslo a hned uvidíte čísla, která si upravíte podle své lokality: ' + link
        : (hello ? 'Dobrý den ' + hello + ', ' : 'Dobrý den, ') + 'posílám vám ekonomiku prádlomatu — čísla si můžete upravit podle své lokality: ' + link;
    const by = (req.user && (req.user.display_name || req.user.username)) || null;
    const log = (extra) => prisma.compounderEvent.create({ data: { sid: 'lead:' + lead.id, event: 'economy_link_sent', path: '/obchodnik', props: Object.assign({ lead_id: lead.id, channel, link: String(link).replace(/([?&]t=)[^&]+/, '$1…'), by, lang: pl ? 'pl' : 'cs', account: acc && acc.ok ? (acc.created ? 'created' : acc.needsPassword ? 'pending_password' : 'existing') : null }, extra || {}) } }).catch(() => {});

    if (channel === 'whatsapp') {
      let wa = lead.phone ? String(lead.phone).replace(/[^\d]/g, '') : ''; if (wa.startsWith('00')) wa = wa.slice(2);
      if (!wa) return res.status(400).json({ error: 'Kontakt nemá telefon' });
      await log();
      return res.json({ ok: true, phone: wa, message: text, link, ucet });
    }
    if (channel === 'sms') {
      if (!lead.phone) return res.status(400).json({ error: 'Kontakt nemá telefon' });
      const sid = await require('../services/voice/sms').sendSms(lead.phone, text, { context: 'ekonomika_odkaz', leadId: lead.id });
      await log({ msg_id: String(sid || '') });
      try { require('../services/ads/funnel-events').record('sms', lead.id, { variant: 'ekonomika', channel: 'sms', to: lead.phone, text: String(text).slice(0, 600), msg_id: String(sid || ''), link }); } catch (e) { /* best-effort */ }
      return res.json({ ok: true, link, ucet });
    }
    if (!lead.email) return res.status(400).json({ error: 'Kontakt nemá e-mail' });
    const from = (await funnelMailFrom('schuzka', pl ? 'pl' : undefined).catch(() => null)) || process.env.COMPOUNDER_MAIL_FROM || undefined;
    const subject = pl ? 'Ekonomika automatu pralniczego' : 'Ekonomika prádlomatu';
    const body = pl
      ? (first ? 'Dzień dobry ' + first + ',' : 'Dzień dobry,') + '\n\nprzesyłam interaktywny model ekonomiki automatu pralniczego. Żółte pola możesz dostosować do swojej lokalizacji i od razu zobaczysz obrót, zysk oraz zwrot inwestycji.\n\nZ poważaniem'
      : (hello ? 'Dobrý den ' + hello + ',' : 'Dobrý den,') + '\n\nposílám vám interaktivní model ekonomiky prádlomatu. Žlutá pole si můžete upravit podle své lokality a okamžitě uvidíte obrat, zisk i návratnost.' + ((acc && acc.ok && acc.token) ? '\n\nZaložili jsme vám k tomu účet na laundromats.eu (' + lead.email + '). Po kliknutí na tlačítko si jen nastavíte heslo a ekonomika se vám rovnou otevře — kdykoli se k ní pak vrátíte.' : '') + '\n\nS pozdravem';
    await sendMail({ to: lead.email, subject, body, from, fromName: '💧 PRÁDLOMATY 💧', link, linkLabel: pl ? 'Otwórz ekonomikę' : ((acc && acc.ok && acc.token) ? 'Nastavit heslo a otevřít ekonomiku' : 'Otevřít ekonomiku'), brand: 'pradlomaty', leadId: lead.id, campaignId: 'economy-link' });
    await log({ subject });
    try { require('../services/ads/funnel-events').record('email', lead.id, { variant: 'ekonomika', channel: 'email', to: lead.email, subject, text: body.slice(0, 1500), from, link }); } catch (e) { /* best-effort */ }
    res.json({ ok: true, link, ucet });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/:id/called — zaznamená kliknutí na „Volat" (poslední pokus o hovor).
router.post('/leads/:id/called', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { activity_log: true } });
    const upd = await prisma.compounderLead.update({ where: { id }, data: { last_called_at: new Date() }, select: { last_called_at: true } });
    // Zapiš do aktivit + strukturovaná událost (začátek hovoru pro měření času u telefonu).
    const pid = salesMyPersonId(req) || null;
    await _closePrevCall(pid); // uzavři předchozí rozběhnutý hovor (další hovor ho ukončuje)
    try { await prisma.compounderLead.update({ where: { id }, data: { activity_log: _actionStamp('📞 Zavoláno') + (lead && lead.activity_log ? '\n' + lead.activity_log : '') } }); } catch (e) {}
    prisma.compounderEvent.create({ data: { sid: 'sales-action-' + id, event: 'sales_action', props: { lead_id: id, action: 'call', person_id: pid }, path: '/obchodnik' } }).catch(() => {});
    // Vytočení = splnění dnešního hovorového úkolu → auto-dokonči otevřený úkol (hovor/dosledování)
    // toho kontaktu, ať se to počítá do hodnocení i bez ručního „Hotovo".
    if (pid) {
      const since = new Date(Date.now() - 20 * 3600 * 1000);
      prisma.salesTask.updateMany({
        where: { person_id: pid, lead_id: id, status: 'open', kind: { in: ['call', 'followup'] }, created_at: { gte: since } },
        data: { status: 'done', done_at: new Date(), done_note: '📞 Zavoláno (automaticky po vytočení)' },
      }).catch(() => {});
    }
    // Zavři podkladové minulé/dnešní kalendářní hovory/dosledování tohoto kontaktu, ať se prošvihnutý
    // krok příště nevrací (budoucí domluvy zůstávají).
    try {
      const todayEnd = new Date(); todayEnd.setHours(23, 59, 59, 999);
      await prisma.salesEvent.updateMany({
        where: { compounder_lead_id: id, status: { notIn: ['done', 'cancelled', 'canceled'] }, event_type: { in: ['call', 'followup', 'task'] }, start_at: { lte: todayEnd } },
        data: { status: 'done' },
      }).catch(() => {});
    } catch (e) {}
    res.json({ ok: true, last_called_at: upd.last_called_at });
  } catch (err) { next(err); }
});

// Časové razítko akce v místním čase: "YYYY-MM-DD HH:MM · <text>".
function _actionStamp(text) {
  const d = new Date(); const p = (n) => ('0' + n).slice(-2);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ' · ' + text;
}

// Uzavře poslední rozběhnutý hovor obchodníka: spočítá jeho délku (od kliknutí na Volat
// po tuto akci, strop 15 min — žádný hovor netrvá déle), uloží ji k události a dopíše
// „⏱ Délka hovoru: X min" do aktivit leada.
const CALL_CAP_MS = 15 * 60 * 1000;
async function _closePrevCall(personId) {
  if (!personId) return;
  try {
    const prev = await prisma.compounderEvent.findFirst({
      where: { event: 'sales_action', props: { path: ['person_id'], equals: personId } },
      orderBy: { created_at: 'desc' }, select: { id: true, props: true, created_at: true },
    });
    if (!prev || !prev.props || prev.props.action !== 'call' || prev.props.dur_min != null) return;
    const durMin = Math.max(1, Math.round(Math.min(Math.max(0, Date.now() - new Date(prev.created_at).getTime()), CALL_CAP_MS) / 60000));
    await prisma.compounderEvent.update({ where: { id: prev.id }, data: { props: Object.assign({}, prev.props, { dur_min: durMin }) } }).catch(() => {});
    const leadId = prev.props.lead_id;
    if (leadId) {
      const l = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { activity_log: true } });
      if (l) await prisma.compounderLead.update({ where: { id: leadId }, data: { activity_log: _actionStamp('⏱ Délka hovoru: ' + durMin + ' min') + (l.activity_log ? '\n' + l.activity_log : '') } }).catch(() => {});
    }
  } catch (e) { /* best-effort */ }
}

// POST /api/compounder/leads/:id/action {action,label} — zaznamená kliknutí na akční tlačítko
// do aktivit leada + strukturovaně (kvůli měření času u telefonu; ukončuje běžící hovor).
const ACTION_LABELS = { call: '📞 Zavoláno', plan_call: '📅 Naplánován hovor', send_access: '✉️ Odeslán přístup do portálu', copy_link: '🔗 Zkopírován odkaz do portálu', save_contact: '📇 Uložen kontakt do telefonu', status: '🏷️ Změna stavu', activity: '📝 Aktivita' };
router.post('/leads/:id/action', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const action = String((req.body && req.body.action) || 'other').slice(0, 40);
    const label = String((req.body && req.body.label) || ACTION_LABELS[action] || action).slice(0, 200);
    const pid = salesMyPersonId(req) || null;
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { activity_log: true } });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    await _closePrevCall(pid); // tato akce ukončuje případný rozběhnutý hovor → zapíše jeho délku
    try { await prisma.compounderLead.update({ where: { id }, data: { activity_log: _actionStamp(label) + (lead.activity_log ? '\n' + lead.activity_log : '') } }); } catch (e) {}
    prisma.compounderEvent.create({ data: { sid: 'sales-action-' + id, event: 'sales_action', props: { lead_id: id, action, person_id: pid }, path: '/obchodnik' } }).catch(() => {});
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// POST /api/compounder/import-done {count} — zaznamená dokončení importní dávky (kvůli času „odpracováno").
router.post('/import-done', requireAuth, async (req, res, next) => {
  try {
    const pid = salesMyPersonId(req) || null;
    const count = Math.max(0, Math.round(Number(req.body && req.body.count) || 0));
    prisma.compounderEvent.create({ data: { sid: 'sales-import', event: 'sales_action', props: { action: 'import', person_id: pid, count }, path: '/obchodnik' } }).catch(() => {});
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/:id/activity-log — přidá řádek do append-only logu aktivit.
router.post('/leads/:id/activity-log', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const line = String((req.body && req.body.line) || '').trim().slice(0, 2000);
    if (!line) return res.status(400).json({ error: 'Prázdná aktivita' });
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { activity_log: true } });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    const updated = lead.activity_log ? (line + '\n' + lead.activity_log) : line;
    await prisma.compounderLead.update({ where: { id }, data: { activity_log: updated } });
    res.json({ ok: true, activity_log: updated });
  } catch (err) { next(err); }
});

// Pozn.: /leads/:id/reservations je definována níže (vrací {reservations, contracts}).
// Starší duplicitní verze (vracela holé pole) odstraněna — stínila správnou routu.

// GET /api/compounder/my-leads — kontakty přiřazené přihlášenému obchodníkovi.
//   Používá obrazovka obchodníka (modules/obchodnik). Vrací jen vlastní kontakty.
// „Všechny kontakty" v aplikaci Obchodník — jen Tomáš a Jan Holý
const _myNorm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
function _canSeeAllLeads(req) { const p = req.user && req.user.person; return !!p && _myNorm(p.lastName || p.last_name) === 'holy' && ['tomas', 'jan'].includes(_myNorm(p.firstName || p.first_name)); }
router.get('/my-leads/scope', requireAuth, (req, res) => res.json({ all: _canSeeAllLeads(req) }));
router.get('/my-leads', requireAuth, async (req, res, next) => {
  try {
    const meId = (req.user && req.user.person) ? req.user.person.id : null;
    if (!meId) return res.json([]);
    const allScope = req.query.scope === 'all' && _canSeeAllLeads(req);
    if (req.query.scope === 'all' && !allScope) return res.status(403).json({ error: 'Všechny kontakty vidí jen Tomáš a Jan Holý' });
    const where = allScope ? { is_test: false } : { owner_person_id: meId, is_test: false };
    if (req.query.status) where.status = String(req.query.status);
    // Online schůzky s majitelem, které jsem domluvil já (kontakt už je přiřazen majiteli)
    if (req.query.owner_meetings) {
      const rs = await prisma.meetingReservation.findMany({ where: { booked_by_person_id: meId, compounder_lead_id: { not: null }, OR: [{ mode: null }, { mode: { notIn: ['hala', 'hala_cont'] } }] }, select: { compounder_lead_id: true, status: true, slot: { select: { starts_at: true } } }, orderBy: { id: 'desc' }, take: 3000 });
      const info = {}; rs.forEach((r) => { if (!info[r.compounder_lead_id]) info[r.compounder_lead_id] = r; });
      const ids = Object.keys(info).map(Number);
      if (!ids.length) return res.json([]);
      const ls = await prisma.compounderLead.findMany({ where: { id: { in: ids }, is_test: false }, orderBy: { created_at: 'desc' } });
      await enrichWarmth(ls); await _annotateBlacklist(ls); await annotateDiscount(ls); await annotateAiChat(ls);
      ls.forEach((l) => { const r = info[l.id]; l.owner_meeting_status = r.status; l.owner_meeting_at = r.slot && r.slot.starts_at ? new Date(r.slot.starts_at).toISOString() : null; });
      await annotateMeeting(ls);
      ls.sort((a, b) => String(b.owner_meeting_at || '').localeCompare(String(a.owner_meeting_at || '')));
      return res.json(ls);
    }
    const q = req.query.search ? String(req.query.search).trim() : '';
    let leads;
    if (q && q.length >= 2) {
      // Chytré hledání: BEZ DIAKRITIKY, napříč jméno/e-mail/telefon/firma; ignoruje ostatní filtry.
      // Hledá i v kontaktech, kterým jsem domluvil online schůzku s majitelem (kontakt už patří majiteli)
      let omIds = [];
      if (!allScope) { try { omIds = (await prisma.meetingReservation.findMany({ where: { booked_by_person_id: meId, compounder_lead_id: { not: null } }, select: { compounder_lead_id: true } })).map((r) => r.compounder_lead_id); } catch (e) { omIds = []; } }
      const all = await prisma.compounderLead.findMany({ where: allScope ? { is_test: false } : { is_test: false, OR: [{ owner_person_id: meId }, ...(omIds.length ? [{ id: { in: omIds } }] : [])] }, orderBy: { created_at: 'desc' }, take: allScope ? 20000 : 5000 });
      const norm = (s) => (s == null ? '' : String(s)).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const nq = norm(q); const qd = q.replace(/\D/g, '');
      leads = all.filter((l) => {
        const hay = norm((l.name || '') + ' ' + (l.email || '') + ' ' + (l.company || '') + ' ' + (l.phone || ''));
        if (hay.indexOf(nq) !== -1) return true;
        if (qd.length >= 3 && String(l.phone || '').replace(/\D/g, '').indexOf(qd) !== -1) return true;
        // Poznámky + aktivity (dohledá kontakt i podle toho, co jsem si k němu zapsal/nadiktoval).
        const hayNotes = norm((l.notes || '') + ' ' + (l.activity_log || ''));
        if (hayNotes.indexOf(nq) !== -1) return true;
        return false;
      }).slice(0, 2000);
    } else {
      leads = await prisma.compounderLead.findMany({ where, orderBy: { created_at: 'desc' }, take: allScope ? 3000 : 2000 });
    }
    if (allScope) {
      // Komu kontakt patří (obchodník / externí zástupce) — jedním dotazem
      const oids = [...new Set(leads.map((l) => l.owner_person_id).filter(Boolean))];
      const om = new Map((oids.length ? await prisma.person.findMany({ where: { id: { in: oids } }, select: { id: true, first_name: true, last_name: true } }).catch(() => []) : []).map((p) => [p.id, [p.first_name, p.last_name].filter(Boolean).join(' ')]));
      leads.forEach((l) => { l.owner_name = l.owner_person_id ? (om.get(l.owner_person_id) || ('#' + l.owner_person_id)) : null; });
    }
    await enrichWarmth(leads);
    await _annotateBlacklist(leads);
    await annotateDiscount(leads);
    await annotateAiChat(leads);
    await annotateMeeting(leads);
    res.json(leads);
  } catch (err) { next(err); }
});

// Doplní kontaktům se stavem „Domluvena schůzka" (i online) meeting_at = kdy je schůzka:
// nejbližší budoucí (nebo právě probíhající) termín z rezervací schůzek a z kalendáře obchodníka;
// když budoucí není, poslední proběhlý. Nezrušené termíny.
async function annotateMeeting(leads) {
  try {
    const sel = (leads || []).filter((l) => ['schuzka', 'schuzka_online'].includes(l.status) || l.owner_meeting_at);
    if (!sel.length) return;
    const ids = sel.map((l) => l.id);
    const [rs, evs] = await Promise.all([
      prisma.meetingReservation.findMany({ where: { compounder_lead_id: { in: ids }, NOT: { status: { in: ['canceled', 'cancelled'] } } }, select: { compounder_lead_id: true, slot: { select: { starts_at: true } } } }).catch(() => []),
      prisma.salesEvent.findMany({ where: { compounder_lead_id: { in: ids }, event_type: 'meeting', NOT: { status: { in: ['cancelled', 'canceled'] } } }, select: { compounder_lead_id: true, start_at: true } }).catch(() => []),
    ]);
    const casy = {};
    rs.forEach((r) => { if (r.slot && r.slot.starts_at) (casy[r.compounder_lead_id] || (casy[r.compounder_lead_id] = [])).push(new Date(r.slot.starts_at).getTime()); });
    evs.forEach((e) => { if (e.start_at) (casy[e.compounder_lead_id] || (casy[e.compounder_lead_id] = [])).push(new Date(e.start_at).getTime()); });
    const hranice = Date.now() - 2 * 3600e3; // do 2 h po začátku ji bereme jako „teď"
    sel.forEach((l) => {
      const t = (casy[l.id] || []).sort((a, b) => a - b); if (!t.length) return;
      const pristi = t.find((x) => x >= hranice);
      l.meeting_at = new Date(pristi != null ? pristi : t[t.length - 1]).toISOString();
      l.meeting_past = pristi == null;
    });
  } catch (e) { /* datum schůzky je jen doplněk */ }
}

// Doplní leads o ai_last_chat_at (poslední zpráva zákazníka v chatu se specialistou).
async function annotateAiChat(leads) {
  try {
    if (!leads || !leads.length) return;
    const ids = leads.map((l) => l.id);
    const rows = await prisma.aiSpecialistMessage.findMany({
      where: { lead_id: { in: ids }, role: 'user' },
      select: { lead_id: true, created_at: true },
      orderBy: { created_at: 'desc' },
      take: 20000,
    });
    const map = {}; const cnt = {};
    for (const r of rows) { if (!map[r.lead_id]) map[r.lead_id] = r.created_at; cnt[r.lead_id] = (cnt[r.lead_id] || 0) + 1; }
    leads.forEach((l) => { l.ai_last_chat_at = map[l.id] ? new Date(map[l.id]).toISOString() : null; l.ai_chat_count = cnt[l.id] || 0; });
  } catch (e) {
    leads.forEach((l) => { l.ai_last_chat_at = l.ai_last_chat_at || null; l.ai_chat_count = l.ai_chat_count || 0; });
  }
}

// Interní (server generované) session id — NIKDY nejsou návštěva zákazníka na webu.
// Zákaznické portálové eventy chodí přes beacon s náhodným browser sid; interní
// akce (hovor, admin, push, loss e-mail, nákup, kontakt) mají prefixovaný sid.
// Díky tomu se „čas na webu" nepošpiní ani budoucími interními eventy.
function isInternalSid(sid) {
  if (!sid) return false;
  return /^(admin|buy:|contact:|loc:|loss-open-|portal-lead-|push|sales-action-|sales-|access-)/.test(String(sid));
}
// Interní eventy, které se NEpočítají jako „poslední aktivita" zákazníka.
const NON_CUSTOMER_EVENTS = new Set(['admin_model_view', 'loss_email_sent', 'loss_email_open', 'push_open', 'push_dismiss', 'push_action', 'push_sent', 'push_reaction', 'access_sent', 'sales_action']);

// Doplní leads o warmthPct, lastActivityAt, requestedContact, hasPhone (z eventů).
async function enrichWarmth(leads) {
  if (!leads.length || leads.length > 2000) return;
  const ids = leads.map((l) => l.id);
  const idsSet = new Set(ids);
  // Místo OR přes N JSON podmínek (u tisíců leadů extrémně pomalé / rozbije dotaz)
  // načteme eventy z posledních 180 dní jedním rozsahovým dotazem a odfiltrujeme v JS.
  const evsSince = new Date(Date.now() - 180 * 86400000);
  const evs = (await prisma.compounderEvent.findMany({
    where: { created_at: { gte: evsSince } },
    select: { event: true, props: true, created_at: true, sid: true },
    orderBy: { created_at: 'desc' },
    take: 60000,
  }).catch(() => [])).filter((e) => e.props && idsSet.has(Number(e.props.lead_id)));
  // Systémové/admin eventy se NEpočítají jako „poslední aktivita" zákazníka
  // (odeslání pozvánky, push, loss e-mail, náhled modelu adminem) — jinak by to
  // vypadalo, že lead byl na portálu, i když jsme mu jen něco poslali.
  const c = {}; const last = {};
  evs.forEach((e) => {
    const lid = e.props && e.props.lead_id; if (lid == null) return;
    const x = c[lid] || (c[lid] = { portal: 0, doc: 0, loc: 0, contact: 0 });
    if (e.event === 'portal_view') x.portal++;
    else if (e.event === 'doc_download') x.doc++;
    else if (e.event === 'location_assess') x.loc++;
    else if (e.event === 'contact_request') x.contact++;
    const t = e.created_at ? new Date(e.created_at).getTime() : 0;
    // Poslední aktivita = jen zákaznický event (ne interní akce jako hovor/admin/push).
    if (t && !NON_CUSTOMER_EVENTS.has(e.event) && !isInternalSid(e.sid) && (!last[lid] || t > last[lid])) last[lid] = t;
  });
  leads.forEach((l) => {
    const x = c[l.id] || { portal: 0, doc: 0, loc: 0, contact: 0 };
    l.lastActivityAt = last[l.id] ? new Date(last[l.id]).toISOString() : null;
    let s = 10;
    if (x.portal > 0) s += 15;
    if (x.doc > 0) s += 10;
    if (x.loc > 0) s += 15; if (x.loc >= 3) s += 5;
    const requested = x.contact > 0 || /Požádal o telefonický kontakt/.test(l.notes || '');
    if (requested) s += 40;
    if (l.status === 'qualified' || l.status === 'converted') s += 10;
    l.warmthPct = Math.max(0, Math.min(100, s));
    l.requestedContact = requested;
    l.hasPhone = !!l.phone;
    l.portalOpened = x.portal > 0;
  });
}

// Doplní každému leadovi l.discount = efektivní sleva (podle nastavení + per-lead override).
async function annotateDiscount(leads) {
  if (!leads || !leads.length) return;
  let cs = {};
  try { cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT })) || {}; } catch (e) { /* fallback prázdné */ }
  leads.forEach((l) => {
    try {
      var eff = effectiveDiscount(l, cs);
      l.discount = { active: eff.active, mode: eff.mode, endsAt: eff.endsAt ? eff.endsAt.toISOString() : null, machinePct: eff.machinePct, locationPct: eff.locationPct };
    } catch (e) { l.discount = null; }
  });
}

router.get('/leads', requireAuth, async (req, res, next) => {
  try {
    const { status, role, search, lang, owner } = req.query;
    const where = {};
    if (status) where.status = String(status);
    if (role) where.role = String(role);
    if (lang) where.lang = { startsWith: String(lang), mode: 'insensitive' };
    if (owner) {
      if (String(owner) === 'none') { where.owner_person_id = null; where.external_rep_id = null; }
      else if (!isNaN(Number(owner))) where.owner_person_id = Number(owner);
    }
    if (search) {
      const q = String(search).trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
      ];
      // Telefon hledáme podle číslic (ignorujeme mezery/+/závorky), aby šel najít i podle čísla.
      const digits = q.replace(/\D/g, '');
      if (digits.length >= 3) where.OR.push({ phone: { contains: digits } });
    }
    const leads = await prisma.compounderLead.findMany({
      where,
      orderBy: { created_at: 'desc' },
      // Vracíme VŠECHNY kontakty (strop 10 000 jako pojistka) — sloupcové filtry (telefon, e-mail…) v tabulce
      // pracují nad načtenou sadou, takže musí obsahovat všechny kontakty, ne jen 500 nejnovějších.
      take: 10000,
    });
    // Model zákazníka (skládačka portfolia): odvodíme „má model" + čas posledního uložení.
    // Samotný example_model do seznamu neposíláme (detail si ho načítá zvlášť) — šetří payload.
    leads.forEach((l) => {
      let m = null; try { m = l.example_model ? JSON.parse(l.example_model) : null; } catch (e) { m = null; }
      l.hasModel = !!m;
      l.modelSavedAt = (m && m.savedAt) ? m.savedAt : null;
      l.modelSeen = false; // doplní se z eventů admin_model_view níže (když jsou k dispozici)
      l.example_model = undefined;
    });
    // Poslední chat se specialistou (zpráva zákazníka) → značka „dnes chatoval" + rychlý filtr.
    await annotateAiChat(leads);
    // Levná míra zahřátí z eventů otagovaných lead_id (bez AI). Limit = strop načítaných leadů (500),
    // ať dopočet aktivity nevypadne, když leadů přibude přes 200 (import/FB reklamy).
    if (leads.length && leads.length <= 10000) {
      const ids = leads.map((l) => l.id);
      const idsSet = new Set(ids);
      // Výkon: místo ~500 OR podmínek přes JSON props.lead_id (pomalé, s růstem dat se to zasekne)
      // načteme eventy z posledních 180 dní jedním rozsahovým dotazem a odfiltrujeme v JS.
      const evsSince = new Date(Date.now() - 180 * 86400000);
      const evs = (await prisma.compounderEvent.findMany({
        where: { created_at: { gte: evsSince } },
        select: { event: true, props: true, created_at: true, sid: true },
        orderBy: { created_at: 'desc' },
        take: 40000,
      }).catch(() => [])).filter((e) => e.props && idsSet.has(Number(e.props.lead_id)));
      const c = {};
      const last = {}; // poslední aktivita (max created_at) na leada
      const mv = {};   // poslední „admin se podíval na model" (max created_at) na leada
      const todayMs = {}; // čas na webu DNES (součet ms z page_leave) na leada
      const sidToLead = {}; // session sid → lead_id (pro spárování eventů bez lead_id, např. page_leave)
      // Systémové/admin eventy — NEPOČÍTAJÍ se jako „poslední aktivita" zákazníka
      // (jinak by odeslání loss e-mailu nebo náhled modelu vypadaly jako návštěva).
      const SYSTEM_EVENTS = new Set(['admin_model_view', 'loss_email_sent', 'loss_email_open', 'push_open', 'push_dismiss', 'push_action']);
      const tzDayKey = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.VELIN_TZ || 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
      const todayKey = tzDayKey(Date.now());
      // Testovací kontakty se do „času studia dnes" NEpočítají — shodně s hlavičkou /analytics/summary.
      const testIds = new Set(leads.filter((l) => l.is_test).map((l) => l.id));
      evs.forEach((e) => {
        const lid = e.props && e.props.lead_id; if (lid == null) return;
        // Do „času na webu" mapujeme jen skutečné browser session (ne interní server sid jako hovor/admin).
        if (e.sid && !isInternalSid(e.sid) && sidToLead[e.sid] == null) sidToLead[e.sid] = lid;
        const x = c[lid] || (c[lid] = { portal: 0, doc: 0, loc: 0, contact: 0 });
        if (e.event === 'portal_view') x.portal++;
        else if (e.event === 'doc_download') x.doc++;
        else if (e.event === 'location_assess') x.loc++;
        else if (e.event === 'contact_request') x.contact++;
        const t = e.created_at ? new Date(e.created_at).getTime() : 0;
        // Poslední aktivita = jen zákaznický event (ne interní akce: hovor/admin/push/loss/access).
        if (t && !NON_CUSTOMER_EVENTS.has(e.event) && !isInternalSid(e.sid) && (!last[lid] || t > last[lid])) last[lid] = t;
        if (e.event === 'admin_model_view' && t && (!mv[lid] || t > mv[lid])) mv[lid] = t;
      });
      // Čas na webu DNES: počítáme po SESSION (sid). Pro každou session vezmeme dnešní
      // eventy a čas = přesné ms z visit_end/page_leave (když návštěva skončila), jinak
      // rozsah (poslední − první event). Tím naskočí čas i právě aktivnímu člověku,
      // kterému ještě visit_end nedorazil.
      const sidList = Object.keys(sidToLead);
      if (sidList.length) {
        const since = new Date(Date.now() - 26 * 3600 * 1000); // over-fetch, přesně filtrujeme v JS
        const sessEvents = await prisma.compounderEvent.findMany({
          where: { sid: { in: sidList }, created_at: { gte: since } },
          select: { sid: true, event: true, props: true, created_at: true }, take: 20000,
        }).catch(() => []);
        const bySid = {}; // sid → { min, max, visitMs }
        sessEvents.forEach((e) => {
          if (!e.created_at || tzDayKey(e.created_at) !== todayKey) return;
          const t2 = new Date(e.created_at).getTime();
          const rec = bySid[e.sid] || (bySid[e.sid] = { min: t2, max: t2, visitMs: 0, portal: false });
          if (t2 < rec.min) rec.min = t2;
          if (t2 > rec.max) rec.max = t2;
          if (e.event === 'portal_view') rec.portal = true;
          if ((e.event === 'visit_end' || e.event === 'page_leave') && e.props && e.props.ms) rec.visitMs = Math.max(rec.visitMs, Number(e.props.ms) || 0);
        });
        Object.keys(bySid).forEach((sid) => {
          const lid = sidToLead[sid]; if (lid == null) return;
          const rec = bySid[sid];
          if (!rec.portal) return;         // jen portálové session — shodně s „ČAS STUDIA DNES" v hlavičce
          if (testIds.has(lid)) return;    // testovací kontakty se nepočítají — shodně s hlavičkou
          // visit_end se pošle jen jednou (při prvním skrytí tabu), takže podhodnocuje.
          // Bereme delší z: nahlášený čas relace vs. rozsah eventů relace (první–poslední).
          const ms = Math.min(90 * 60000, Math.max(rec.visitMs || 0, Math.max(0, rec.max - rec.min)));
          todayMs[lid] = (todayMs[lid] || 0) + ms;
        });
      }
      leads.forEach((l) => {
        const x = c[l.id] || { portal: 0, doc: 0, loc: 0, contact: 0 };
        l.lastActivityAt = last[l.id] ? new Date(last[l.id]).toISOString() : null;
        let s = 10;
        if (x.portal > 0) s += 15;
        if (x.doc > 0) s += 10;
        if (x.loc > 0) s += 15; if (x.loc >= 3) s += 5;
        const requested = x.contact > 0 || /Požádal o telefonický kontakt/.test(l.notes || '');
        if (requested) s += 40;
        if (l.status === 'qualified' || l.status === 'converted') s += 10;
        l.warmthPct = Math.max(0, Math.min(100, s));
        l.requestedContact = requested;
        l.hasPhone = !!l.phone;
        l.todayMs = todayMs[l.id] || 0; // čas na webu dnes (ms)
        // Viděl admin aktuální model? admin_model_view musí být novější než poslední
        // uložení modelu zákazníkem (u starých modelů bez savedAt stačí jakékoli zobrazení).
        if (l.hasModel) {
          const seenT = mv[l.id] || 0;
          const savedT = l.modelSavedAt ? new Date(l.modelSavedAt).getTime() : 0;
          l.modelSeen = seenT > 0 && (savedT === 0 || seenT >= savedT);
        }
      });
    }
    // Dohledej jména přiřazených obchodníků (owner) — jedním dotazem.
    const ownerIds = Array.from(new Set(leads.map((l) => l.owner_person_id).filter(Boolean)));
    if (ownerIds.length) {
      const owners = await prisma.person.findMany({
        where: { id: { in: ownerIds } },
        select: { id: true, first_name: true, last_name: true },
      });
      const nameById = {};
      owners.forEach((p) => { nameById[p.id] = ((p.first_name || '') + ' ' + (p.last_name || '')).trim(); });
      leads.forEach((l) => { l.owner_name = l.owner_person_id ? (nameById[l.owner_person_id] || null) : null; });
    }
    // Dohledej jména externích obchodníků (kdo lead založil) — pro odznak v seznamu.
    if (leads.some((l) => l.external_rep_id)) {
      try {
        const reps = await _loadExternalReps();
        const repById = {}; reps.forEach((r) => { repById[Number(r.id)] = r.jmeno || (r.email || ('#' + r.id)); });
        leads.forEach((l) => { l.external_rep_name = l.external_rep_id ? (repById[Number(l.external_rep_id)] || null) : null; });
      } catch (e) { /* AppSetting nemusí existovat */ }
    }
    await _annotateBlacklist(leads);
    await annotateDiscount(leads);
    res.json(leads);
  } catch (err) {
    next(err);
  }
});

// PATCH /api/compounder/leads/:id — změna stavu / poznámky
const patchSchema = z.object({
  status: z.enum(['new', 'nedovolano', 'volat_pristi', 'contacted', 'access_sent', 'odeslan_specialista', 'psal_chatovi', 'schuzka', 'schuzka_online', 'qualified', 'dosledovani', 'slibeny_krok', 'smlouva_odeslat', 'smlouva_odeslana', 'poptavka_financovani', 'prodano', 'converted', 'nezajem', 'nelze_pouzit', 'rejected']).optional(),
  notes: z.string().max(5000).optional().nullable(),
  lang: z.string().trim().max(10).optional().nullable(),
  owner_person_id: z.number().int().positive().optional().nullable(),
  external_rep_id: z.number().int().positive().optional().nullable(),
  name: z.string().trim().min(1).max(255).optional(),
  first_name: z.string().trim().max(120).optional().nullable(),
  last_name: z.string().trim().max(120).optional().nullable(),
  company: z.string().trim().max(200).optional().nullable(),
  city: z.string().trim().max(120).optional().nullable(),
  country: z.string().trim().max(120).optional().nullable(),
  email: z.string().trim().max(255).optional().nullable(),
  phone: z.string().trim().max(40).optional().nullable(),
  // Viditelné sekce portálu: pole klíčů skupin nebo CSV. [] => jen úvodní filozofie.
  sections: z.union([z.array(z.string()), z.string()]).optional(),
  // Zpřístupněné vzory smluv (mustry): pole/CSV typů rezervacni,kupni,servisni.
  templates: z.union([z.array(z.string()), z.string()]).optional(),
  // Individuální nabídka lokalit navíc (pole/CSV kódů kiosků).
  extraOffers: z.union([z.array(z.string()), z.string()]).optional(),
  // Zda zákazník v portálu (Investor) vidí statistiky tržeb lokalit.
  showRevenueStats: z.boolean().optional(),
  // Testovací kontakt — vyřazuje lead ze statistik obchodníka.
  isTest: z.boolean().optional(),
  // Zpřístupnění sekce „Příklad" (skládačka portfolia) v portálu jen tomuto leadu.
  showExample: z.boolean().optional(),
  // Zpřístupnění záložky „AI Specialista" (chat s AI prodejcem) v portálu.
  showAiSpecialist: z.boolean().optional(),
  // Schovat živou ztrátu v portálu (časomíra + „přišli jste o…" + karta Cena váhání).
  hideLiveLoss: z.boolean().optional(),
  // Varianta prádlomatu pro ekonomiku Provozovatele: V2, V3, nebo BOTH (obojí → přepínač).
  pradlomatVersion: z.enum(['V2', 'V3', 'BOTH', 'PROVOZ']).optional(),
  ecoNoPrice: z.boolean().optional(),
});

// POST /leads/:id/hot — přepnout příznak „Zajímavý kontakt" (horký kontakt, není stav).
router.post('/leads/:id(\\d+)/hot', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, is_hot: true } });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    const hot = (req.body && req.body.hot !== undefined) ? !!req.body.hot : !lead.is_hot;
    const upd = await prisma.compounderLead.update({ where: { id }, data: { is_hot: hot }, select: { id: true, is_hot: true } });
    res.json({ ok: true, is_hot: upd.is_hot });
  } catch (err) { next(err); }
});

// POST /leads/:id/only-polish { value?: bool } — příznak „Umí jen polsky". Zapnutí nastaví i jazyk kontaktu na PL (SMS a e-maily pak odcházejí polsky).
router.post('/leads/:id(\\d+)/only-polish', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, only_polish: true, lang: true, activity_log: true } });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    const val = (req.body && req.body.value !== undefined) ? !!req.body.value : !lead.only_polish;
    const who = (req.user && (req.user.display_name || req.user.displayName || req.user.username)) || 'obchodník';
    const line = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' · ' + (val ? '🇵🇱 Označen: umí jen polsky' : 'Zrušen příznak „umí jen polsky"') + ' (' + who + ')';
    const data = { only_polish: val, activity_log: line + (lead.activity_log ? '\n' + lead.activity_log : '') };
    if (val) data.lang = 'pl';
    const upd = await prisma.compounderLead.update({ where: { id }, data, select: { id: true, only_polish: true, lang: true } });
    res.json({ ok: true, only_polish: upd.only_polish, lang: upd.lang });
  } catch (err) { next(err); }
});

// POST /leads/:id/create-sales-order — z leadu vytvoří prodejní objednávku (Order) a nastaví stav Prodáno.
// GET /api/compounder/pricelist — ceník strojů pro průvodce objednávkou (read-only).
// Vystaveno pod /api/compounder, aby ho mohla volat i obchodníkova doména (nemá přístup na /api/wh).
router.get('/pricelist', requireAuth, async (req, res, next) => {
  try {
    const items = await prisma.salesPricelistItem.findMany({
      where: { active: true, kind: 'machine' },
      select: {
        id: true, name_cs: true, name_en: true, machine_code: true,
        model_version: true, model_variant: true,
        price_czk: true, price_eur: true, truck_price_czk: true, truck_price_eur: true,
        truck_capacity: true, config_options: true,
      },
      orderBy: [{ model_version: 'asc' }, { model_variant: 'asc' }, { name_cs: 'asc' }],
    });
    res.json(items);
  } catch (err) { next(err); }
});

// ISO číslo týdne
function _isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - day + 3);
  const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((t - first) / 86400000 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
}
// GET /api/compounder/slots-free — nadcházející výrobní týdny (jeden slot = jeden stroj).
// Vrací nejbližší volné týdny; už založené a prázdné ProductionSloty použije, obsazené/blokované vynechá,
// zbytek nabídne jako „nový" týden (ref NEW|start|end), který se v DB vytvoří až při rezervaci.
router.get('/slots-free', requireAuth, async (req, res, next) => {
  try {
    const weeksAhead = 14;
    const persisted = await prisma.productionSlot.findMany({
      where: { status: { notIn: ['blocked', 'closed'] } },
      include: { _count: { select: { assignments: true } }, blocks: { select: { id: true } } },
    });
    const byStart = {};
    persisted.forEach(function (s) { byStart[new Date(s.start_date).toISOString().slice(0, 10)] = s; });
    const base = new Date(); base.setHours(0, 0, 0, 0);
    const dow = (base.getDay() + 6) % 7;
    const monday0 = new Date(base); monday0.setDate(base.getDate() - dow);
    const out = [];
    for (let w = 0; w < weeksAhead; w++) {
      const mon = new Date(monday0); mon.setDate(monday0.getDate() + w * 7);
      const fri = new Date(mon); fri.setDate(mon.getDate() + 4);
      if (fri < base) continue;
      const key = mon.toISOString().slice(0, 10);
      const label = 'Týden ' + _isoWeek(mon);
      const ps = byStart[key];
      if (ps) {
        if ((ps.blocks && ps.blocks.length) || (ps._count && ps._count.assignments || 0) > 0) continue; // obsazený / blokovaný
        out.push({ ref: String(ps.id), name: ps.name || label, start_date: ps.start_date, end_date: ps.end_date });
      } else {
        out.push({ ref: 'NEW|' + key + '|' + fri.toISOString().slice(0, 10), name: label, start_date: mon, end_date: fri });
      }
    }
    res.json(out);
  } catch (err) { next(err); }
});

// GET /api/compounder/pricelist-config — Společná výbava (skupiny voleb), read-only.
router.get('/pricelist-config', requireAuth, async (req, res, next) => {
  try {
    const s = await prisma.appSetting.findUnique({ where: { key: 'sales.pricelist_default_config' } });
    let arr = [];
    if (s && s.value) { try { arr = JSON.parse(s.value); } catch (_) { arr = []; } }
    res.json({ config_options: Array.isArray(arr) ? arr : [] });
  } catch (err) { next(err); }
});

// ─── SERVISNÍ SMLOUVY / opakovaná fakturace ─────────────────────────────────
router.get('/service-subscriptions', requireAuth, async (req, res, next) => {
  try {
    const subs = await prisma.serviceSubscription.findMany({ orderBy: [{ active: 'desc' }, { kiosk_code: 'asc' }] });
    res.json(subs);
  } catch (err) { next(err); }
});
const subSchema = z.object({
  kiosk_code: z.string().min(1).max(40),
  company_id: z.number().int().optional().nullable(),
  buyer_ico: z.string().max(20).optional().nullable(),
  customer_name: z.string().max(255).optional().nullable(),
  email: z.string().max(255).optional().nullable(),
  fee_pct: z.number().optional(),
  currency: z.string().max(3).optional(),
  vat_rate: z.number().optional(),
  active: z.boolean().optional(),
  auto_send: z.boolean().optional(),
  billing_day: z.number().int().optional(),
  first_invoice_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().or(z.literal('')),
  contract_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().or(z.literal('')),
  contract_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().or(z.literal('')),
  contract_id: z.number().int().optional().nullable(),
  contract_number: z.string().max(80).optional().nullable(),
  note: z.string().max(2000).optional().nullable(),
});
router.post('/service-subscriptions', requireAuth, async (req, res, next) => {
  try {
    const p = subSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Neplatná data' });
    const d = p.data;
    const data = {
      kiosk_code: d.kiosk_code.trim(), company_id: d.company_id || null, buyer_ico: d.buyer_ico || null,
      customer_name: d.customer_name || null, email: d.email || null,
      fee_pct: d.fee_pct != null ? d.fee_pct : 13, currency: (d.currency || 'CZK').toUpperCase().slice(0, 3),
      vat_rate: d.vat_rate != null ? d.vat_rate : 21, active: d.active !== false,
      auto_send: !!d.auto_send, billing_day: d.billing_day != null ? d.billing_day : 3,
      first_invoice_date: d.first_invoice_date ? new Date(d.first_invoice_date + 'T00:00:00Z') : null,
      contract_start: d.contract_start ? new Date(d.contract_start + 'T00:00:00Z') : null,
      contract_end: d.contract_end ? new Date(d.contract_end + 'T00:00:00Z') : null,
      contract_id: d.contract_id || null, contract_number: (d.contract_number || '').trim() || null, note: d.note || null,
      created_by_user_id: (req.user && req.user.id) || null,
    };
    // upsert dle kiosk_code (jeden aktivní záznam na stroj)
    const sub = await prisma.serviceSubscription.upsert({
      where: { kiosk_code: data.kiosk_code },
      update: data, create: data,
    });
    res.status(201).json(sub);
  } catch (err) { next(err); }
});
router.put('/service-subscriptions/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const p = subSchema.partial().safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Neplatná data' });
    const d = p.data; const data = {};
    ['company_id', 'buyer_ico', 'customer_name', 'email', 'currency', 'contract_id', 'contract_number', 'note'].forEach(function (k) { if (d[k] !== undefined) data[k] = d[k] || null; });
    ['fee_pct', 'vat_rate', 'billing_day'].forEach(function (k) { if (d[k] !== undefined) data[k] = d[k]; });
    ['active', 'auto_send'].forEach(function (k) { if (d[k] !== undefined) data[k] = !!d[k]; });
    ['first_invoice_date', 'contract_start', 'contract_end'].forEach(function (k) { if (d[k] !== undefined) data[k] = d[k] ? new Date(d[k] + 'T00:00:00Z') : null; });
    const sub = await prisma.serviceSubscription.update({ where: { id }, data });
    res.json(sub);
  } catch (err) { next(err); }
});
router.delete('/service-subscriptions/:id', requireAuth, async (req, res, next) => {
  try { await prisma.serviceSubscription.delete({ where: { id: Number(req.params.id) } }); res.json({ ok: true }); }
  catch (err) { next(err); }
});
// ─── Podklady pro fakturaci nájmu kiosku (čl. VI: nájemné = B − C − D − E − F) ───
// GET /rent-statements?ym=2026-09 — podklady za měsíc (nebo všechny)
// ─── Nájem kiosku: „Výpočet nesedí" — odkaz z e-mailu s podkladem (veřejné, podepsaný token) ───
// Námitky se ukládají do AppSetting rent.disputes (pole), notifikace: AppSetting rent.dispute_notify_person_ids (výchozí [1]).
const RENT_DISPUTES_KEY = 'rent.disputes';
const _rdLimit = new Map();
function _rdPage(title, inner) {
  const e = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return '<!DOCTYPE html><html lang="cs"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + e(title) + '</title><style>body{margin:0;background:#eaf2ff;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#0f2444}.w{max-width:560px;margin:28px auto;background:#fff;border:1px solid #cfe0fb;border-radius:18px;overflow:hidden}.h{padding:22px 28px;background:linear-gradient(135deg,#1d4ed8,#3b82f6);color:#fff}.h b{font-size:20px;letter-spacing:.04em}.h div{font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#dbe8ff;margin-top:5px}.c{padding:24px 28px}h1{font-size:20px;margin:0 0 10px}p{line-height:1.6;color:#334867}textarea,input{width:100%;box-sizing:border-box;border:1px solid #cfe0fb;border-radius:10px;padding:10px;font:inherit;margin:6px 0 14px}textarea{min-height:140px}button{background:#2563eb;color:#fff;border:0;border-radius:10px;padding:13px 24px;font-size:15px;font-weight:700;cursor:pointer}.k{background:#f3f7ff;border-radius:10px;padding:10px 14px;font-size:14px;color:#334867}</style></head><body><div class="w"><div class="h"><b>💧 LAUNDROMATS 💧</b><div>Samoobslužné prádelny</div></div><div class="c">' + inner + '</div></div></body></html>';
}
// Odkaz z e-mailu: ?a=ok (výpočet souhlasí) | ?a=no (nesedí). GET jen ukáže potvrzovací stránku — uloží se až POSTem
// (skenery odkazů v poštovních serverech odkazy otevírají, nesmí tím nic potvrdit). Klíč test-<contractId> = testovací e-mail, nic se neukládá.
function _rdKey(req) { const RS = require('../services/compounder/rent-statement'); const key = String(req.params.id || ''); const t = String((req.query && req.query.t) || (req.body && req.body.t) || '');
  if (!/^(\d+|test-\d+)$/.test(key) || t.length !== 32) return null; const exp = RS.disputeToken(key);
  return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(exp)) ? { key, test: key.startsWith('test-'), id: key.startsWith('test-') ? 0 : parseInt(key, 10), cid: key.startsWith('test-') ? parseInt(key.slice(5), 10) : 0 } : null; }
const _rdE = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
async function _rdLoad(k) {
  if (!k.test) return prisma.kioskRentStatement.findUnique({ where: { id: k.id } });
  const c = await prisma.kioskRentContract.findUnique({ where: { id: k.cid } }); return c ? { id: 0, kiosk_code: c.kiosk_code, period_ym: 'ukázka', doc_number: 'TEST', rent: null, currency: c.currency || 'CZK' } : null;
}
router.get('/rent-dispute/:id', async (req, res, next) => {
  try {
    const k = _rdKey(req); if (!k) return res.status(404).send(_rdPage('Odkaz neplatí', '<h1>Odkaz neplatí</h1><p>Odkaz je neúplný nebo neplatný. Odpovězte prosím přímo na e-mail s podkladem.</p>'));
    const st = await _rdLoad(k); if (!st) return res.status(404).send(_rdPage('Podklad nenalezen', '<h1>Podklad nenalezen</h1>'));
    const m = (n) => Number(n || 0).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ' + (st.currency || 'CZK');
    const head = (k.test ? '<div class="k" style="background:#fff7e6;margin-bottom:10px;">🧪 Testovací e-mail — odeslání se jen předvede, nic se neuloží.</div>' : '') + '<div class="k">Podklad ' + _rdE(st.doc_number || '') + ' · kiosk ' + _rdE(st.kiosk_code) + ' · ' + _rdE(st.period_ym) + (st.rent != null ? '<br>Nájemné bez DPH: <b>' + m(st.rent) + '</b>' : '') + '</div>';
    const hid = '<input type="hidden" name="t" value="' + _rdE(req.query.t) + '">';
    res.set('Cache-Control', 'no-store');
    if (req.query.a === 'ok') return res.send(_rdPage('Výpočet souhlasí', '<h1>Potvrzení výpočtu</h1>' + head + '<form method="post">' + hid + '<input type="hidden" name="a" value="ok"><p>Potvrzujete, že výpočet v podkladu souhlasí a fakturu vystavíte podle něj?</p><label>Vaše jméno (nepovinné)</label><input name="name" maxlength="200"><label>Poznámka (nepovinné)</label><textarea name="text" maxlength="3000" style="min-height:70px" placeholder="Např. číslo faktury, kterou vystavíme"></textarea><button type="submit" style="background:#16a34a">✓ Potvrdit — výpočet souhlasí</button></form><p style="font-size:13px;margin-top:18px">Nesouhlasí? <a href="?t=' + _rdE(req.query.t) + '&a=no">Napište nám, co je špatně</a>.</p>'));
    res.send(_rdPage('Výpočet nesedí', '<h1>Výpočet nesedí</h1>' + head
      + '<form method="post">' + hid + '<input type="hidden" name="a" value="no"><p>Napište nám prosím, co v podkladu nesedí (např. tržby, energie, nájem lokality, chybějící doklad). Ozveme se a podklad opravíme.</p>'
      + '<label>Co nesedí *</label><textarea name="text" required maxlength="3000" placeholder="Např. Energie za říjen jsme platili 3 200 Kč, ne 4 500 Kč…"></textarea>'
      + '<label>Vaše jméno / telefon (nepovinné)</label><input name="name" maxlength="200"><button type="submit" style="background:#dc2626">Odeslat</button></form>'));
  } catch (err) { next(err); }
});
router.post('/rent-dispute/:id', express.urlencoded({ extended: false, limit: '20kb' }), async (req, res, next) => {
  try {
    const k = _rdKey(req); if (!k) return res.status(404).send(_rdPage('Odkaz neplatí', '<h1>Odkaz neplatí</h1>'));
    const ok = String((req.body && req.body.a) || '') === 'ok';
    const text = String((req.body && req.body.text) || '').trim().slice(0, 3000); const name = String((req.body && req.body.name) || '').trim().slice(0, 200);
    if (!ok && !text) return res.status(400).send(_rdPage('Chybí text', '<h1>Napište prosím, co nesedí</h1><p><a href="javascript:history.back()">Zpět</a></p>'));
    const ip = String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.ip || '').trim();
    const now = Date.now(), lk = k.key + ':' + ip, recent = (_rdLimit.get(lk) || []).filter((t) => now - t < 3600e3); if (recent.length >= 5) return res.status(429).send(_rdPage('Příliš mnoho zpráv', '<h1>Děkujeme, zprávu už máme</h1><p>Zkuste to prosím později.</p>'));
    recent.push(now); _rdLimit.set(lk, recent); if (_rdLimit.size > 5000) _rdLimit.clear();
    const st = await _rdLoad(k); if (!st) return res.status(404).send(_rdPage('Podklad nenalezen', '<h1>Podklad nenalezen</h1>'));
    const thanks = ok ? _rdPage('Děkujeme', '<h1>Děkujeme za potvrzení</h1><p>Výpočet je potvrzený. Fakturu prosím vystavte podle podkladu.</p>') : _rdPage('Děkujeme', '<h1>Děkujeme, zprávu jsme přijali</h1><p>Výpočet zkontrolujeme a ozveme se vám. Do té doby prosím fakturu podle tohoto podkladu nevystavujte.</p>');
    if (k.test) return res.send(thanks.replace('</h1>', '</h1><div class="k" style="background:#fff7e6">🧪 Test — nic se neuložilo ani neodeslalo.</div>'));
    const { getSetting, setSetting } = require('../services/settings');
    let list = await getSetting(RENT_DISPUTES_KEY, { type: 'json', defaultValue: [] }).catch(() => []); if (!Array.isArray(list)) list = [];
    const did = (list.reduce((mx, d) => Math.max(mx, Number(d.id) || 0), 0)) + 1;
    list.push({ id: did, kind: ok ? 'agree' : 'dispute', statement_id: k.id, kiosk_code: st.kiosk_code, period_ym: st.period_ym, doc_number: st.doc_number || null, text: text || null, name: name || null, ip, at: new Date().toISOString(), done: false });
    if (list.length > 500) list = list.slice(-500);
    await setSetting(RENT_DISPUTES_KEY, list, { type: 'json' });
    // Notifikace do Velínu + zvonek: souhlas = zkontrolovat ručně a zaevidovat fakturu, nesouhlas = opravit podklad
    try {
      let ids = await getSetting('rent.dispute_notify_person_ids', { type: 'json', defaultValue: null }).catch(() => null); if (!Array.isArray(ids) || !ids.length) ids = [1];
      const persons = await prisma.person.findMany({ where: { id: { in: ids.map(Number) } }, select: { id: true, user_id: true } });
      const title = (ok ? '✅ Nájemce potvrdil výpočet — zkontrolovat ručně' : '⚠ Výpočet nájmu nesedí') + ' · ' + st.kiosk_code + ' ' + st.period_ym;
      const body = (st.doc_number ? st.doc_number + ' · ' : '') + (name ? name + ': ' : '') + (text ? text.slice(0, 160) : (ok ? 'Zkontroluj podklad a zaeviduj fakturu od Nájemce.' : ''));
      const link = '/modules/ucetni-doklady/index.html?tab=servicebilling';
      const { notifyPerson } = require('../services/push/expo-push');
      let createNotification = null; try { createNotification = require('./notifications.routes').createNotification; } catch (e) { /* bez zvonku */ }
      for (const p of persons) { notifyPerson(prisma, p.id, { title, body, data: { type: ok ? 'rent_agree' : 'rent_dispute', id: k.id, link }, sound: 'default' }).catch(() => {}); if (p.user_id && createNotification) createNotification({ userId: p.user_id, type: 'system', title, body, link }).catch(() => {}); }
    } catch (e) { console.warn('[rent-dispute] notifikace:', e.message); }
    res.send(thanks);
  } catch (err) { next(err); }
});
// GET /rent-disputes — námitky k podkladům (interní); PUT /rent-disputes/:did { done } — označit jako vyřízené
router.get('/rent-disputes', requireAuth, async (req, res, next) => {
  try { const list = await require('../services/settings').getSetting(RENT_DISPUTES_KEY, { type: 'json', defaultValue: [] }).catch(() => []); res.json(Array.isArray(list) ? list : []); } catch (err) { next(err); }
});
router.put('/rent-disputes/:did', requireAuth, async (req, res, next) => {
  try {
    const { getSetting, setSetting } = require('../services/settings');
    const list = await getSetting(RENT_DISPUTES_KEY, { type: 'json', defaultValue: [] }).catch(() => []); const d = (Array.isArray(list) ? list : []).find((x) => Number(x.id) === parseInt(req.params.did, 10));
    if (!d) return res.status(404).json({ error: 'Námitka nenalezena' });
    d.done = !!(req.body && req.body.done); d.done_at = d.done ? new Date().toISOString() : null;
    await setSetting(RENT_DISPUTES_KEY, list, { type: 'json' }); res.json(d);
  } catch (err) { next(err); }
});
router.get('/rent-statements', requireAuth, async (req, res, next) => {
  try {
    const where = {}; if (req.query.ym && /^\d{4}-\d{2}$/.test(req.query.ym)) where.period_ym = req.query.ym;
    res.json(await prisma.kioskRentStatement.findMany({ where, orderBy: [{ period_ym: 'desc' }, { kiosk_code: 'asc' }], take: 500 }));
  } catch (err) { next(err); }
});
// GET /rent-statements/:id/candidates?cat=D|E|F — všechny přijaté doklady od společností zadaných ve smlouvě (pro ruční výběr dokladu)
router.get('/rent-statements/:id/candidates', requireAuth, async (req, res, next) => {
  try {
    const st = await prisma.kioskRentStatement.findUnique({ where: { id: parseInt(req.params.id, 10) } });
    if (!st || !st.contract_id) return res.status(404).json({ error: 'Podklad nenalezen.' });
    const c = await prisma.kioskRentContract.findUnique({ where: { id: st.contract_id } });
    if (!c) return res.status(404).json({ error: 'Smlouva nenalezena.' });
    const cat = ['D', 'E', 'F'].includes(req.query.cat) ? req.query.cat : 'D';
    const key = { D: 'rent_rules', E: 'energy_rules', F: 'service_rules' }[cat];
    const rulesOf = (k) => (Array.isArray(c[k]) ? c[k] : []).filter((r) => r && r.company_id);
    let rules = rulesOf(key); let fallback = false;
    if (!rules.length) { rules = rulesOf('rent_rules').concat(rulesOf('energy_rules'), rulesOf('service_rules')); fallback = true; }
    const ids = Array.from(new Set(rules.map((r) => parseInt(r.company_id, 10)).filter(Boolean)));
    if (!ids.length && req.query.all !== '1') return res.json({ cat, no_rules: true, companies: [], invoices: [] });
    const ymFrom = new Date(st.period_ym + '-01T00:00:00Z'); const ymTo = new Date(Date.UTC(ymFrom.getUTCFullYear(), ymFrom.getUTCMonth() + 1, 0));
    const { kwMatch } = require('../services/compounder/rent-statement');
    const invs = await prisma.invoice.findMany({
      where: Object.assign({ type: 'received', status: { notIn: ['cancelled', 'written_off'] } }, req.query.all === '1' ? { date_taxable: { gte: ymFrom, lte: ymTo } } : { company_id: { in: ids } }),
      include: { items: { orderBy: { line_order: 'asc' } }, company: { select: { id: true, name: true } } },
      orderBy: [{ date_taxable: 'desc' }, { id: 'desc' }], take: 200,
    });
    const used = new Set((Array.isArray(st.lines) ? st.lines : []).map((l) => l && l.invoice_id).filter(Boolean));
    const kws = rules.filter((r) => r.keyword).map((r) => r.keyword);
    const out = invs.map((i) => {
      const d = i.date_taxable || i.date_issued; const inPeriod = !!d && d >= ymFrom && d <= ymTo;
      return {
        id: i.id, number: i.external_number || i.invoice_number, company: i.company && i.company.name, date_taxable: i.date_taxable, date_issued: i.date_issued, in_period: inPeriod,
        currency: i.currency, total: Number(i.total), status: i.status, used: used.has(i.id),
        items: (i.items || []).map((it) => ({ id: it.id, description: it.description, subtotal: Number(it.subtotal), vat_rate: Number(it.vat_rate), total: Number(it.total), match: kws.length ? kws.some((k) => kwMatch(it.description, k)) : false, period: require('../services/compounder/rent-period').periodVsMonth(it.description, st.period_ym) })),
      };
    });
    res.json({ cat, fallback, has_keywords: !fallback && kws.length > 0, keywords: Array.from(new Set(kws)).join(' · '), companies: Array.from(new Set(invs.map((i) => i.company && i.company.name).filter(Boolean))), period_ym: st.period_ym, invoices: out });
  } catch (err) { next(err); }
});
// ── Nájemní smlouvy kiosků (definice automatických podkladů) ──
const rentRuleSchema = z.array(z.object({ company_id: z.number().int(), keyword: z.string().max(80).optional().nullable(), share_pct: z.number().min(0).max(100).optional().nullable() })).optional().nullable();
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rentContractSchema = z.object({
  kiosk_code: z.string().min(1).max(40), customer_name: z.string().max(255).optional().nullable(), buyer_ico: z.string().max(20).optional().nullable(),
  contact_name: z.string().max(255).optional().nullable(), contact_email: z.string().max(255).optional().nullable(), cc_emails: z.string().max(500).optional().nullable(),
  effective_from: dateStr, effective_to: dateStr.optional().nullable().or(z.literal('')),
  issue_day: z.number().int().min(1).max(28).optional(), auto_mode: z.enum(['draft', 'issue', 'send']).optional(), active: z.boolean().optional(),
  currency: z.string().max(3).optional(), invoice_currency: z.enum(['CZK', 'EUR']).optional(), reverse_charge: z.boolean().optional(), buyer_vat_id: z.string().max(20).optional().nullable(), buyer_address: z.string().max(500).optional().nullable(), vat_rate: z.number().optional(), fee_pct: z.number().optional(), vat_deductible: z.boolean().optional(),
  rent_fixed_net: z.number().min(0).nullable().optional(), energy_advances: z.array(z.object({ label: z.string().max(120).optional().nullable(), amount_net: z.number().min(0), vat_rate: z.number().min(0).max(30).optional().nullable() })).max(10).optional().nullable(), rent_rules: rentRuleSchema, energy_rules: rentRuleSchema, service_rules: rentRuleSchema, ai_match: z.boolean().optional(), note: z.string().max(2000).optional().nullable(),
});
function rentContractData(d) {
  const out = {};
  ['kiosk_code', 'customer_name', 'buyer_ico', 'contact_name', 'contact_email', 'cc_emails', 'note'].forEach(function (k) { if (d[k] !== undefined) out[k] = d[k] ? String(d[k]).trim() : null; });
  if (d.effective_from) out.effective_from = new Date(d.effective_from + 'T00:00:00Z');
  if (d.effective_to !== undefined) out.effective_to = d.effective_to ? new Date(d.effective_to + 'T00:00:00Z') : null;
  ['issue_day', 'vat_rate', 'fee_pct'].forEach(function (k) { if (d[k] !== undefined) out[k] = d[k]; });
  if (d.rent_fixed_net !== undefined) out.rent_fixed_net = d.rent_fixed_net === null ? null : d.rent_fixed_net;
  if (d.energy_advances !== undefined) { const a = (d.energy_advances || []).filter(function (x) { return x && Number(x.amount_net) > 0; }).map(function (x) { return { label: (x.label || '').trim() || 'Záloha na energie', amount_net: Number(x.amount_net), vat_rate: x.vat_rate == null ? null : Number(x.vat_rate) }; }); out.energy_advances = a.length ? a : null; }
  if (d.auto_mode) out.auto_mode = d.auto_mode;
  if (d.currency) out.currency = d.currency.toUpperCase().slice(0, 3);
  if (d.invoice_currency) out.invoice_currency = d.invoice_currency;
  if (d.reverse_charge !== undefined) out.reverse_charge = !!d.reverse_charge;
  if (d.buyer_address !== undefined) out.buyer_address = d.buyer_address ? String(d.buyer_address).trim().slice(0, 500) : null;
  if (d.buyer_vat_id !== undefined) out.buyer_vat_id = d.buyer_vat_id ? String(d.buyer_vat_id).replace(/\s+/g, '').toUpperCase() : null;
  ['active', 'vat_deductible', 'ai_match'].forEach(function (k) { if (d[k] !== undefined) out[k] = !!d[k]; });
  ['rent_rules', 'energy_rules', 'service_rules'].forEach(function (k) { if (d[k] !== undefined) out[k] = (d[k] || []).map(function (r) { return { company_id: r.company_id, keyword: (r.keyword || '').trim() || null, share_pct: r.share_pct || 100 }; }); });
  return out;
}
router.get('/rent-contracts', requireAuth, async (req, res, next) => {
  try { res.json(await prisma.kioskRentContract.findMany({ orderBy: { kiosk_code: 'asc' } })); } catch (err) { next(err); }
});
router.post('/rent-contracts', requireAuth, async (req, res, next) => {
  try {
    const p = rentContractSchema.safeParse(req.body); if (!p.success) return res.status(400).json({ error: 'Neplatná data: ' + p.error.issues.map(function (i) { return i.path.join('.'); }).join(', ') });
    const data = rentContractData(p.data);
    if (data.auto_mode === 'send' && !data.contact_email) return res.status(400).json({ error: 'Pro automatické odesílání vyplň e-mail kompetentní osoby.' });
    res.status(201).json(await prisma.kioskRentContract.create({ data }));
  } catch (err) { if (err && err.code === 'P2002') { const ex = await prisma.kioskRentContract.findUnique({ where: { kiosk_code: req.body.kiosk_code } }).catch(() => null); return res.status(409).json({ error: 'Pro tento stroj už nájemní smlouva existuje' + (ex && !ex.active ? ' (je neaktivní)' : '') + '.', existing_id: ex ? ex.id : null, existing_active: ex ? ex.active : null }); } next(err); }
});
router.put('/rent-contracts/:id', requireAuth, async (req, res, next) => {
  try {
    const p = rentContractSchema.partial().safeParse(req.body); if (!p.success) return res.status(400).json({ error: 'Neplatná data' });
    const data = rentContractData(p.data);
    if (data.auto_mode === 'send' && data.contact_email === null) return res.status(400).json({ error: 'Pro automatické odesílání vyplň e-mail kompetentní osoby.' });
    const cid = parseInt(req.params.id, 10);
    const updated = await prisma.kioskRentContract.update({ where: { id: cid }, data });
    // Po změně nastavení smlouvy se přepočítají všechny nevydané podklady (koncepty), aby odpovídaly novým hodnotám
    try {
      const rs = require('../services/compounder/rent-statement');
      const drafts = await prisma.kioskRentStatement.findMany({ where: { contract_id: cid, status: { not: 'issued' } }, select: { period_ym: true } });
      for (const d of drafts) { try { await rs.generate(cid, d.period_ym); } catch (e) { console.warn('[rent-contract] přepočet konceptu ' + d.period_ym + ' selhal:', e.message); } }
    } catch (e) { console.warn('[rent-contract] přepočet konceptů:', e.message); }
    res.json(updated);
  } catch (err) { next(err); }
});
// POST /rent-contracts/:id/change-kiosk { kiosk_code, from:'YYYY-MM-DD' } — výměna stroje od data:
// stávající smlouva skončí den před změnou (podklady do té doby počítá ze starého stroje), vznikne její kopie
// s novým strojem účinná od data změny (vše ostatní stejné: subjekt, e-maily, poplatky, pravidla, automatika).
router.post('/rent-contracts/:id/change-kiosk', requireAuth, async (req, res, next) => {
  try {
    const cid = parseInt(req.params.id, 10);
    const code = String((req.body && req.body.kiosk_code) || '').trim();
    const from = String((req.body && req.body.from) || '');
    if (!code) return res.status(400).json({ error: 'Vyber nový stroj.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return res.status(400).json({ error: 'Zadej datum změny.' });
    const old = await prisma.kioskRentContract.findUnique({ where: { id: cid } });
    if (!old) return res.status(404).json({ error: 'Smlouva nenalezena' });
    if (old.kiosk_code === code) return res.status(400).json({ error: 'Nový stroj je stejný jako stávající.' });
    const fromD = new Date(from + 'T00:00:00Z');
    if (fromD <= old.effective_from) return res.status(400).json({ error: 'Datum změny musí být po začátku účinnosti smlouvy (' + old.effective_from.toISOString().slice(0, 10) + ').' });
    if (old.effective_to && fromD > old.effective_to) return res.status(400).json({ error: 'Smlouva v tomto datu už neplatí (účinnost do ' + old.effective_to.toISOString().slice(0, 10) + ').' });
    const taken = await prisma.kioskRentContract.findUnique({ where: { kiosk_code: code }, select: { id: true, customer_name: true } });
    if (taken) return res.status(409).json({ error: 'Stroj ' + code + ' už má vlastní nájemní smlouvu' + (taken.customer_name ? ' (' + taken.customer_name + ')' : '') + '.' });
    const dayBefore = new Date(fromD.getTime() - 86400000);
    const copy = Object.assign({}, old); delete copy.id; delete copy.created_at; delete copy.updated_at;
    ['rent_rules', 'energy_rules', 'service_rules', 'energy_advances'].forEach((k) => { if (copy[k] === null) delete copy[k]; });
    const note = 'Navazuje na smlouvu stroje ' + old.kiosk_code + ' (výměna stroje od ' + fromD.toLocaleDateString('cs-CZ', { timeZone: 'UTC' }) + ').';
    const [, created] = await prisma.$transaction([
      prisma.kioskRentContract.update({ where: { id: cid }, data: { effective_to: dayBefore, note: ((old.note ? old.note + '\n' : '') + 'Stroj vyměněn za ' + code + ' od ' + fromD.toLocaleDateString('cs-CZ', { timeZone: 'UTC' }) + '.').slice(0, 2000) } }),
      prisma.kioskRentContract.create({ data: Object.assign(copy, { kiosk_code: code, effective_from: fromD, effective_to: old.effective_to, note: ((old.note ? old.note + '\n' : '') + note).slice(0, 2000) }) }),
    ]);
    res.status(201).json({ ok: true, old_id: cid, new_contract: created });
  } catch (err) { next(err); }
});
router.delete('/rent-contracts/:id', requireAuth, async (req, res, next) => {
  try { await prisma.kioskRentContract.delete({ where: { id: parseInt(req.params.id, 10) } }); res.json({ ok: true }); } catch (err) { next(err); }
});
// POST /rent-contracts/:id/test-email { to } — ukázkový podklad na testovací e-mail (nic se neukládá)
router.post('/rent-contracts/:id/test-email', requireAuth, async (req, res, next) => {
  try {
    const c = await prisma.kioskRentContract.findUnique({ where: { id: parseInt(req.params.id, 10) } }); if (!c) return res.status(404).json({ error: 'Smlouva nenalezena' });
    const to = String((req.body && req.body.to) || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: 'Zadej platný e-mail, na který se má test poslat.' });
    const r = await require('../services/compounder/rent-statement').sendTest(c, to);
    if (!r.sent) return res.status(502).json({ error: 'Testovací e-mail se nepodařilo odeslat', reason: r.error || r.skipped || 'unknown' });
    res.json({ ok: true, sent_to: to, real_data: r.real_data, rent: r.rent });
  } catch (err) { next(err); }
});
// POST /rent-contracts/:id/run { ym? } — zpracuje měsíc hned podle režimu smlouvy (koncept / vystavit / vystavit a odeslat)
router.post('/rent-contracts/:id/run', requireAuth, async (req, res, next) => {
  try {
    const c = await prisma.kioskRentContract.findUnique({ where: { id: parseInt(req.params.id, 10) } }); if (!c) return res.status(404).json({ error: 'Smlouva nenalezena' });
    const r = await require('../services/compounder/rent-statement').processContract(c, (req.body && req.body.ym) || null);
    res.json({ action: r.action, missing: r.missing || [], sent: r.sent, error: r.error || null, statement_id: r.statement && r.statement.id });
  } catch (err) { if (err && err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});
// POST /rent-statements/:id/send — odeslat vydaný podklad e-mailem kompetentní osobě
router.post('/rent-statements/:id/send', requireAuth, async (req, res, next) => {
  try {
    const st = await prisma.kioskRentStatement.findUnique({ where: { id: parseInt(req.params.id, 10) } }); if (!st) return res.status(404).json({ error: 'Podklad nenalezen' });
    const c = st.contract_id ? await prisma.kioskRentContract.findUnique({ where: { id: st.contract_id } }) : null; if (!c) return res.status(400).json({ error: 'Podklad nemá nájemní smlouvu.' });
    if (st.status !== 'issued') return res.status(400).json({ error: 'Nejdřív podklad vystav.' });
    const r = await require('../services/compounder/rent-statement').deliver(st.id, c);
    if (!r.sent) return res.status(502).json({ error: 'Odeslání selhalo: ' + r.error });
    res.json({ ok: true, sent_to: r.statement.sent_to });
  } catch (err) { next(err); }
});
// POST /rent-statements/generate { contract_id, ym? } — vytvoří/obnoví koncept (tržby ze SIS jen za dny trvání smlouvy, D/E z přijatých faktur)
router.post('/rent-statements/generate', requireAuth, async (req, res, next) => {
  try {
    const cid = parseInt(req.body && req.body.contract_id, 10); if (!cid) return res.status(400).json({ error: 'Chybí smlouva.' });
    const g = await require('../services/compounder/rent-statement').generate(cid, req.body.ym || null);
    res.status(201).json(Object.assign({}, g.statement, { missing: g.missing }));
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    if (err && err.code === 'SIS_NOT_CONFIGURED') return res.status(400).json({ error: 'SIS není nakonfigurovaný (chybí SIS_KIOSK_API_KEY).' });
    next(err);
  }
});
router.put('/rent-statements/:id', requireAuth, async (req, res, next) => {
  try { res.json(await require('../services/compounder/rent-statement').update(parseInt(req.params.id, 10), req.body || {})); }
  catch (err) { if (err && err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});
router.get('/rent-statements/:id/pdf', requireAuth, async (req, res, next) => {
  try {
    const st = await prisma.kioskRentStatement.findUnique({ where: { id: parseInt(req.params.id, 10) } });
    if (!st) return res.status(404).json({ error: 'Podklad nenalezen' });
    const buf = await require('../services/compounder/rent-statement').pdf(st);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="najem-' + st.kiosk_code + '-' + st.period_ym + '.pdf"');
    res.send(buf);
  } catch (err) { next(err); }
});
router.delete('/rent-statements/:id', requireAuth, async (req, res, next) => {
  try {
    const st = await prisma.kioskRentStatement.findUnique({ where: { id: parseInt(req.params.id, 10) } });
    if (st && st.status === 'issued') return res.status(409).json({ error: 'Vydaný podklad nelze smazat.' });
    if (st) await prisma.kioskRentStatement.delete({ where: { id: st.id } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});
// GET /service-subscriptions/revenue/:code?fee_pct=13&vat_rate=21 — tržby stroje za předchozí měsíc ze SIS + vypočtený poplatek (náhled)
router.get('/service-subscriptions/revenue/:code', requireAuth, async (req, res, next) => {
  try {
    const { computePrevMonthRevenue } = require('../services/compounder/kiosk-revenue');
    const rev = await computePrevMonthRevenue(req.params.code, { from: req.query.from || null, to: req.query.to || null });
    const feePct = Number(req.query.fee_pct) || 13, vatRate = req.query.vat_rate != null && req.query.vat_rate !== '' ? Number(req.query.vat_rate) : 21;
    const subtotal = Math.round(rev.prevMonth * feePct) / 100;
    const vat = Math.round(subtotal * vatRate) / 100;
    res.json({ code: rev.code, currency: rev.currency, month: rev.periodLabel || rev.prevMonthName, partial: rev.partial, empty: rev.empty, days: rev.days, month_days: rev.month_days, month_ym: rev.prevMonthYm, revenue: rev.prevMonth, complete: rev.complete, fee_pct: feePct, vat_rate: vatRate, fee_net: subtotal, fee_vat: vat, fee_total: Math.round((subtotal + vat) * 100) / 100 });
  } catch (err) {
    if (err && err.code === 'SIS_NOT_CONFIGURED') return res.status(400).json({ error: 'SIS není nakonfigurovaný (chybí SIS_KIOSK_API_KEY).' });
    if (err && err.code === 'BAD_CODE') return res.status(400).json({ error: 'Neplatný kód stroje.' });
    next(err);
  }
});
// POST /service-subscriptions/test-email — testovací e-mail na zadanou adresu (výchozí: e-mail přihlášeného). Nic se nevystavuje.
router.post('/service-subscriptions/test-email', requireAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const to = String(b.to || (req.user && req.user.person && req.user.person.email) || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: 'Zadej platný e-mail, na který se má test poslat.' });
    const { sendTestEmail } = require('../services/compounder/service-billing-worker');
    const r = await sendTestEmail({ kiosk_code: String(b.kiosk_code || 'TEST'), customer_name: b.customer_name, buyer_ico: b.buyer_ico, contract_number: b.contract_number, fee_pct: b.fee_pct, vat_rate: b.vat_rate, currency: b.currency }, to);
    if (!r.sent) return res.status(502).json({ error: 'Testovací e-mail se nepodařilo odeslat', reason: r.error || r.skipped || 'unknown' });
    res.json({ ok: true, sent_to: r.to, sent_from: r.from, via: r.via, total: r.invoice_total, currency: r.currency });
  } catch (err) { next(err); }
});
// POST /service-subscriptions/send-invoice/:invoiceId — ruční odeslání vystavené servisní faktury odběrateli
router.post('/service-subscriptions/send-invoice/:invoiceId', requireAuth, async (req, res, next) => {
  try {
    const { sendInvoiceEmail } = require('../services/compounder/service-billing-worker');
    const to = String((req.body && req.body.to) || '').trim() || undefined;
    const r = await sendInvoiceEmail(Number(req.params.invoiceId), { to });
    if (!r.sent) return res.status(502).json({ error: 'E-mail se nepodařilo odeslat', reason: r.error || r.skipped || 'unknown' });
    res.json({ ok: true, sent_to: r.to, sent_from: r.from, via: r.via });
  } catch (err) { next(err); }
});
router.post('/service-subscriptions/:id/bill-now', requireAuth, async (req, res, next) => {
  try {
    const sub = await prisma.serviceSubscription.findUnique({ where: { id: Number(req.params.id) } });
    if (!sub) return res.status(404).json({ error: 'Nenalezeno' });
    const { billSubscription } = require('../services/compounder/service-billing-worker');
    const r = await billSubscription(sub, { force: true });
    res.json(r);
  } catch (err) {
    if (err && err.code === 'SIS_NOT_CONFIGURED') return res.status(400).json({ error: 'SIS není nakonfigurovaný (chybí SIS_KIOSK_API_KEY).' });
    next(err);
  }
});

// Softwarová podpora strojů (měsíční fakturace cs/en) — /api/compounder/software-subscriptions
router.use('/software-subscriptions', require('./software-subscriptions.routes'));

// GET /leads/:id — základní údaje leadu pro předvyplnění průvodce objednávkou.
router.get('/leads/:id(\\d+)', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, name: true, email: true, phone: true, company: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
    res.json(lead);
  } catch (err) { next(err); }
});

// ─── Vizitka (.vcf) pro uložení kontaktu do telefonu ────────────────────────
// Servírováno ze serveru (skutečná URL), protože iOS Safari neumí spolehlivě
// otevřít blob:/data: vizitku. Reálná URL s Content-Type text/vcard iOS zobrazí
// jako nativní kartu „Přidat do kontaktů".
// Z appky na ploše (standalone PWA) se odkaz otevírá v novém okně BEZ cookies →
// proto existuje i veřejná varianta /vcard/:id?t=<krátkodobý podepsaný token>.
const VCARD_SECRET = require('../config/secrets').jwtSecret();
function buildLeadVcard(lead) {
  const vesc = (s) => String(s == null ? '' : s).replace(/([,;\\])/g, '\\$1').replace(/\r?\n/g, '\\n');
  const name = lead.name || lead.email || 'Compounder lead';
  let first = lead.first_name || '', last = lead.last_name || '';
  if (!first && !last) { const p = String(name).trim().split(/\s+/); first = p[0] || ''; last = p.slice(1).join(' '); }
  const noteParts = ['Compounder lead'];
  if (lead.company) noteParts.push(lead.company);
  if (lead.email) noteParts.push(lead.email);
  const vcard = 'BEGIN:VCARD\r\nVERSION:3.0\r\n'
    + 'N:' + vesc(last) + ';' + vesc(first) + ';;;\r\n'
    + 'FN:' + vesc(name) + '\r\n'
    + 'ORG:Compounder\r\n'
    + (lead.phone ? 'TEL;TYPE=CELL:' + vesc(lead.phone) + '\r\n' : '')
    + (lead.email ? 'EMAIL;TYPE=INTERNET:' + vesc(lead.email) + '\r\n' : '')
    + 'NOTE:' + vesc(noteParts.join(' · ')) + '\r\n'
    + 'END:VCARD\r\n';
  const fname = (String(name).replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'kontakt') + '.vcf';
  return { vcard, fname };
}
async function sendLeadVcard(res, id) {
  const lead = await prisma.compounderLead.findUnique({
    where: { id },
    select: { id: true, name: true, first_name: true, last_name: true, email: true, phone: true, company: true },
  });
  if (!lead) return res.status(404).send('Lead nenalezen');
  const { vcard, fname } = buildLeadVcard(lead);
  res.setHeader('Content-Type', 'text/vcard; charset=utf-8');
  res.setHeader('Content-Disposition', 'inline; filename="' + fname + '"');
  res.setHeader('Cache-Control', 'no-store');
  res.send(vcard);
}

// GET /leads/:id/vcard — přihlášený uživatel (stejné okno s cookie).
router.get('/leads/:id(\\d+)/vcard', requireAuth, async (req, res, next) => {
  try { await sendLeadVcard(res, Number(req.params.id)); } catch (err) { next(err); }
});

// GET /leads/:id/vcard-link — vrátí krátkodobý podepsaný odkaz (15 min) na veřejnou vizitku.
router.get('/leads/:id(\\d+)/vcard-link', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const jwt = require('jsonwebtoken');
  const t = jwt.sign({ vc: id }, VCARD_SECRET, { expiresIn: '15m' });
  res.json({ ok: true, url: '/api/compounder/vcard/' + id + '?t=' + encodeURIComponent(t) });
});

// GET /vcard-token — podpisový token pro vizitky platný 12 h (appka ho má připravený
// a odkaz na vizitku pak skládá synchronně přímo při klepnutí — iOS PWA neumí
// do nově otevřeného okna poslat adresu dodatečně).
router.get('/vcard-token', requireAuth, (req, res) => {
  const jwt = require('jsonwebtoken');
  const uid = (req.user && (req.user.id || req.user.user_id)) || null;
  const t = jwt.sign({ vca: 1, uid }, VCARD_SECRET, { expiresIn: '30d' });
  res.json({ ok: true, token: t, base: '/api/compounder/vcard/' });
});

// GET /vcard/:id?t=… — veřejná vizitka ověřená tokenem (bez cookies; pro nové okno z PWA).
// Token: buď na konkrétní lead ({vc:id}), nebo obecný 12h token ({vca:1}).
router.get('/vcard/:id(\\d+)', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const jwt = require('jsonwebtoken');
    // Ověření: 1) podepsaný token v odkazu, 2) záloha = přihlášený prohlížeč (cookie).
    // Důvod odmítnutí logujeme, ať jde na dálku poznat, proč to na konkrétním telefonu nešlo.
    let ok = false, reason = '';
    const t = String(req.query.t || '');
    if (t) {
      try {
        const payload = jwt.verify(t, VCARD_SECRET);
        ok = !!(payload && (Number(payload.vc) === id || payload.vca === 1));
        if (!ok) reason = 'token pro jiný kontakt';
      } catch (e) { reason = 'token: ' + (e && e.message); }
    } else reason = 'bez tokenu';
    if (!ok) {
      try { const { peekToken } = require('../middleware/auth'); if (peekToken(req)) { ok = true; reason = ''; } } catch (e) { /* bez cookie */ }
    }
    if (!ok) {
      console.warn('[vcard] odmítnuto lead', id, '—', reason, '| UA:', String(req.headers['user-agent'] || '').slice(0, 90));
      return res.status(401).set('Content-Type', 'text/html; charset=utf-8').send(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;padding:28px 20px;text-align:center;color:#111">'
        + '<div style="font-size:40px">📇</div><h2 style="margin:10px 0 6px">Vizitku se nepodařilo ověřit</h2>'
        + '<p style="color:#555;line-height:1.5">Odkaz je neplatný nebo vypršel. Vrať se do HolyOS, obnov appku, kontakt otevři znovu a klepni na <b>Uložit kontakt</b>.</p>'
        + '<p style="color:#999;font-size:12px">(' + String(reason).replace(/</g, '&lt;') + ')</p></body>'
      );
    }
    // ?dl=1 → samotná vizitka (text/vcard). Bez dl → HTML „zastávka": otevře kartu kontaktu
    // a po uložení zůstane viditelné tlačítko „Zpět na kontakt v HolyOS" (jinak Safari zůstalo
    // na libovolné předchozí stránce, např. Překladači).
    if (String(req.query.dl || '') === '1') return sendLeadVcard(res, id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, name: true, phone: true } });
    if (!lead) return res.status(404).send('Lead nenalezen');
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const vcfUrl = '/api/compounder/vcard/' + id + '?t=' + encodeURIComponent(String(req.query.t || '')) + '&dl=1';
    const backUrl = '/modules/obchodnik/index.html?lead=' + id;
    // Tichá zastávka: hned otevře kartu kontaktu (vizitku) a sama se přepne na kontakt v HolyOS,
    // takže po uložení kontaktu je v Safari rovnou obrazovka obchodníka s tímto kontaktem.
    res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'no-store').send('<!DOCTYPE html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>' + esc(lead.name) + '</title>'
      + '<style>body{margin:0;background:#0f1320;color:#9aa3b8;font-family:-apple-system,system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center;padding:24px;box-sizing:border-box}a{color:#eab308}</style></head><body>'
      + '<div><div style="font-size:40px">📇</div><div style="color:#e6e9f2;font-weight:700;font-size:18px;margin:6px 0">' + esc(lead.name) + '</div><div style="font-size:13px">Otevírám kartu kontaktu…<br><a href="' + vcfUrl + '">Uložit kontakt</a> · <a href="' + backUrl + '">Zpět na kontakt</a></div></div>'
      + '<script>(function(){ var vcf=' + JSON.stringify(vcfUrl) + ', back=' + JSON.stringify(backUrl) + '; setTimeout(function(){ location.href = vcf; }, 150); setTimeout(function(){ location.replace(back); }, 1800); })();</script></body></html>');
  } catch (err) { next(err); }
});

router.post('/leads/:id(\\d+)/create-sales-order', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, name: true, email: true, phone: true, company: true, activity_log: true, owner_person_id: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead nenalezen' });
    const b = req.body || {};
    const buyerType = (b.buyer_type === 'osoba') ? 'osoba' : 'firma';
    const buyerName = String(b.company_name || lead.company || lead.name || '').trim();
    if (!buyerName) return res.status(400).json({ ok: false, error: 'Chybí odběratel.' });
    const items = Array.isArray(b.items) ? b.items.filter((it) => it && String(it.name || '').trim()) : [];
    if (!items.length) return res.status(400).json({ ok: false, error: 'Přidej alespoň jednu položku.' });
    const ico = (buyerType === 'firma' && b.ico) ? String(b.ico).replace(/\s/g, '').slice(0, 20) : null;
    const dic = b.dic ? String(b.dic).trim().slice(0, 20) : null;
    const address = b.address ? String(b.address).trim().slice(0, 255) : null;
    const responsible = b.responsible ? String(b.responsible).trim().slice(0, 255) : null;
    const email = b.email ? String(b.email).trim().slice(0, 255) : (lead.email || null);
    const phone = b.phone ? String(b.phone).trim().slice(0, 40) : (lead.phone || null);
    const version = b.version ? String(b.version).trim().slice(0, 20) : null;
    const currency = String(b.currency || 'CZK').toUpperCase().slice(0, 3);
    // Výrobní sloty k rezervaci (ref z /api/compounder/slots-free), jeden na kus.
    // ref je buď číslo (existující ProductionSlot), nebo 'NEW|<startISO>|<endISO>' (týden se založí).
    const slotRefs = Array.isArray(b.slots) ? b.slots.map(function (x) { return String(x || '').trim(); }).filter(Boolean) : [];

    // Najdi/založ odběratele (firma nebo fyzická osoba jako customer).
    let company = null;
    if (ico) company = await prisma.company.findFirst({ where: { ico } }).catch(() => null);
    if (!company) company = await prisma.company.findFirst({ where: { name: { equals: buyerName, mode: 'insensitive' } } }).catch(() => null);
    if (!company) {
      company = await prisma.company.create({ data: {
        name: buyerName, ico: ico || null, dic: dic || null,
        address: address || null, type: 'customer',
        contact_person: responsible || null, email: email || null, phone: phone ? String(phone).slice(0, 20) : null,
      } });
    } else {
      // Doplň chybějící fakturační a kontaktní údaje na existující firmě.
      const patch = {};
      if (dic && !company.dic) patch.dic = dic;
      if (address && !company.address) patch.address = address;
      if (responsible && !company.contact_person) patch.contact_person = responsible;
      if (email && !company.email) patch.email = email;
      if (phone && !company.phone) patch.phone = String(phone).slice(0, 20);
      if (Object.keys(patch).length) { try { await prisma.company.update({ where: { id: company.id }, data: patch }); } catch (e) {} }
    }

    // Spočti položky.
    const oItems = items.map((it) => {
      const q = Math.max(0, Number(it.quantity) || 1);
      const up = Math.max(0, Number(it.unit_price) || 0);
      // Typ stroje (kód, např. L1H2W18D18) uložíme do note ve tvaru "TYP:<kód>" — doklad ho pak zobrazí pod názvem.
      const typeCode = it.type_code ? String(it.type_code).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 40) : null;
      return { name: String(it.name).trim().slice(0, 255), quantity: q, unit: String(it.unit || 'ks').slice(0, 20), unit_price: up, total_price: Math.round(q * up * 100) / 100, note: typeCode ? ('TYP:' + typeCode) : null };
    });
    const total = oItems.reduce((s, it) => s + it.total_price, 0);
    const orderNumber = 'SO-' + Date.now().toString(36).toUpperCase();

    // Fakturační blok do poznámky objednávky (Order nemá vlastní pole na kontakt/odp. osobu).
    const inv = [];
    inv.push('— FAKTURAČNÍ ÚDAJE —');
    inv.push((buyerType === 'firma' ? 'Firma: ' : 'Fyzická osoba: ') + buyerName);
    if (ico) inv.push('IČO: ' + ico + (dic ? '  DIČ: ' + dic : ''));
    else if (dic) inv.push('DIČ: ' + dic);
    if (address) inv.push('Adresa: ' + address);
    if (responsible) inv.push('Odpovědná osoba: ' + responsible);
    if (email) inv.push('E-mail: ' + email);
    if (phone) inv.push('Telefon: ' + phone);
    if (version) inv.push('Verze: ' + version);
    inv.push('Z Compounder leadu #' + id + ' (' + (lead.name || '') + ')');
    const noteFull = (b.note ? String(b.note).slice(0, 1500) + '\n\n' : '') + inv.join('\n');

    // Platební rozvržení z průvodce (napojení na fakturaci + rozpad do výroby po záloze).
    const paymentSplit = !!b.payment_split;
    let depositPercent = null, depositAmount = null;
    if (paymentSplit && b.deposit_percent != null) {
      depositPercent = Math.max(0, Math.min(100, Math.round(Number(b.deposit_percent) || 0)));
      depositAmount = Math.round(total * depositPercent) / 100; // total * % / 100, na 2 des.
    }
    const finalLeadDays = (b.final_invoice_lead_days != null && Number.isFinite(Number(b.final_invoice_lead_days)))
      ? Math.max(0, Math.round(Number(b.final_invoice_lead_days))) : undefined;

    // Schvalovací flow: objednávka čeká na potvrzení zákazníkem přes veřejný odkaz.
    const shareToken = require('crypto').randomBytes(24).toString('hex');
    const orderData = {
      order_number: orderNumber, type: 'sales', company_id: company.id, status: 'awaiting_customer',
      share_token: shareToken, customer_email: email || null,
      currency, items_count: oItems.length, total_amount: total,
      note: noteFull.slice(0, 4000),
      expected_delivery: b.expected_delivery ? new Date(String(b.expected_delivery)) : null,
      created_by: (req.user && req.user.id) || null,
      // Odpovědný obchodník: přihlášený obchodník (kdo objednávku vytvořil), jinak vlastník leadu
      sales_person_id: (req.user && req.user.person && req.user.person.id) || lead.owner_person_id || null,
      payment_split: paymentSplit,
      deposit_percent: depositPercent,
      deposit_amount: depositAmount,
      release_on_deposit: b.release_on_deposit === false ? false : true,
      items: { create: oItems },
    };
    if (finalLeadDays !== undefined) orderData.final_invoice_lead_days = finalLeadDays;
    const order = await prisma.order.create({ data: orderData, include: { items: true } });
    const _evt = require('../services/order-events');
    const _actor = (req.user && (req.user.display_name || req.user.username)) || 'obchodník';
    _evt.logOrderEvent(order.id, { type: 'order_created', label: 'Objednávka vytvořena', detail: orderNumber + ' · ' + total.toLocaleString('cs-CZ') + ' ' + currency, actor: _actor });

    // Rezervace výrobních slotů na 3 dny (72 h) — jeden assignment na vybraný slot.
    // Po zaplacení zálohy se auto-potvrdí (warehouse payment endpoint), jinak je uvolní worker.
    if (slotRefs.length) {
      const until = new Date(Date.now() + 72 * 3600 * 1000);
      const firstItemId = (order.items && order.items[0] && order.items[0].id) || null;
      const pname = (oItems[0] && oItems[0].name) || buyerName;
      for (let si = 0; si < slotRefs.length; si++) {
        const ref = slotRefs[si];
        let slotId = null;
        try {
          if (/^\d+$/.test(ref)) {
            slotId = parseInt(ref, 10);
          } else if (ref.indexOf('NEW|') === 0) {
            const parts = ref.split('|');
            const sd = new Date(parts[1]), ed = new Date(parts[2]);
            if (!isNaN(sd.getTime()) && !isNaN(ed.getTime())) {
              const created = await prisma.productionSlot.create({ data: { name: 'Výrobní týden ' + parts[1], start_date: sd, end_date: ed, status: 'open' } }).catch(function () { return null; });
              if (created) slotId = created.id;
            }
          }
          if (!slotId) continue;
          await prisma.slotAssignment.create({ data: {
            slot_id: slotId, order_id: order.id, order_item_id: firstItemId,
            product_name: pname, customer_name: buyerName, quantity: 1, estimated_hours: 0,
            status: 'planned', reservation_status: 'reserved', reserved_until: until,
          } });
          await prisma.productionSlot.update({ where: { id: slotId }, data: { status: 'full' } }).catch(function () {});
        } catch (e) { /* slot mohl mezitím zmizet/obsadit se — přeskoč */ }
      }
    }

    // Koncept ZÁLOHOVÉ faktury (proforma_issued, role deposit) — best-effort.
    // DPH: český odběratel standard 21 %, zahraniční reverse-charge 0 %. Necháváme jako draft pro účetní.
    let depositInvoice = null;
    if (paymentSplit && depositAmount > 0) {
      try {
        const { generateInvoiceNumber } = require('../services/accountant/invoice-numbering');
        const depDueDays = (b.deposit_due_days != null && Number.isFinite(Number(b.deposit_due_days))) ? Math.max(0, Math.round(Number(b.deposit_due_days))) : 3;
        const invNo = await generateInvoiceNumber('proforma_issued', { prisma });
        const isForeign = (buyerType === 'firma' && !ico); // zahraniční = firma bez IČO (obchodník volí zvlášť)
        const vatRate = isForeign ? 0 : 21;
        const sub = Math.round(depositAmount * 100) / 100;
        const vat = Math.round(sub * vatRate) / 100;
        const tot = Math.round((sub + vat) * 100) / 100;
        const dueDate = new Date(Date.now() + depDueDays * 86400000);
        depositInvoice = await prisma.invoice.create({
          data: {
            invoice_number: invNo, type: 'proforma_issued', direction: 'ar',
            company_id: company.id, order_id: order.id,
            currency, subtotal: sub, vat_amount: vat, total: tot,
            vat_regime: isForeign ? 'reverse_charge' : 'standard',
            date_issued: new Date(), date_due: dueDate,
            variable_symbol: (invNo.match(/(\d+)$/) || [])[1] || null,
            status: 'draft', invoice_role: 'deposit', source: 'from_order',
            created_by_user_id: (req.user && req.user.id) || null,
            note: 'Zálohová faktura ' + (depositPercent || '') + ' % k objednávce ' + orderNumber,
            items: { create: [{
              line_order: 0,
              description: 'Záloha ' + (depositPercent || '') + ' % — ' + (oItems[0] ? oItems[0].name : orderNumber),
              quantity: 1, unit: 'ks', unit_price: sub,
              vat_rate: vatRate, subtotal: sub, vat_amount: vat, total: tot,
            }] },
          },
        });
        _evt.logOrderEvent(order.id, { type: 'invoice_created', label: 'Vytvořena zálohová faktura', detail: depositInvoice.invoice_number + ' · ' + Number(depositInvoice.total).toLocaleString('cs-CZ') + ' ' + currency, actor: _actor });
      } catch (e) { console.error('[compounder] záloha faktura selhala:', e.message); }
    }

    // Lead → Prodáno + zápis do aktivit.
    try {
      const line = _actionStamp('💰 Vytvořena prodejní objednávka ' + orderNumber + ' (' + total.toLocaleString('cs-CZ') + ' ' + currency + ')');
      await prisma.compounderLead.update({ where: { id }, data: { status: 'prodano', activity_log: line + (lead.activity_log ? '\n' + lead.activity_log : '') } });
    } catch (e) {}

    // Fáze B: e-mail zákazníkovi s odkazem na potvrzení objednávky.
    let approvalUrl = null;
    try {
      if (email) {
        const { buildShareUrl } = require('../services/share-url');
        approvalUrl = buildShareUrl('/order/' + shareToken);
        const body = 'Dobrý den,\n\npřipravili jsme pro Vás objednávku ' + orderNumber + ' v celkové hodnotě '
          + total.toLocaleString('cs-CZ') + ' ' + currency + ' bez DPH.\n\n'
          + 'Prosíme o kontrolu údajů a potvrzení objednávky kliknutím na tlačítko níže. '
          + 'Po potvrzení Vám obratem zašleme potvrzení objednávky a zálohovou fakturu.';
        const mr = await sendMail({
          audience: 'customer',
          to: email, subject: 'Objednávka ' + orderNumber + ' k potvrzení',
          body, from: compounderMailFrom(), fromName: compounderMailFromName(),
          link: approvalUrl, linkLabel: 'Zobrazit a potvrdit objednávku', brand: 'compounder',
        });
        _evt.logOrderEvent(order.id, {
          type: 'link_sent',
          label: (mr && mr.sent) ? 'Odkaz na potvrzení odeslán zákazníkovi' : 'Odeslání odkazu zákazníkovi selhalo',
          detail: email + ((mr && mr.sent) ? '' : ' · ' + ((mr && (mr.error || mr.skipped)) || 'chyba')),
          actor: 'systém',
        });
      }
    } catch (e) { console.error('[order] e-mail k potvrzení selhal:', e.message); }

    res.status(201).json({ ok: true, order_id: order.id, order_number: orderNumber, total, currency, approval_url: approvalUrl, deposit_invoice_number: depositInvoice ? depositInvoice.invoice_number : null });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/bulk-owner — hromadné přeřazení kontaktů obchodníkovi.
// Body: { lead_ids: number[], owner_person_id: number }. Na rozdíl od PATCH /leads/:id
// pošle obchodníkovi JEDNU souhrnnou notifikaci (ne push za každý kontakt). Stav leadu nemění.
router.post('/leads/bulk-owner', requireAuth, async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body && req.body.lead_ids) ? req.body.lead_ids.map(Number).filter(Number.isInteger) : [];
    const owner = Number(req.body && req.body.owner_person_id);
    if (!ids.length || !Number.isInteger(owner) || owner <= 0) return res.status(400).json({ error: 'Chybí lead_ids nebo owner_person_id' });
    if (ids.length > 2000) return res.status(400).json({ error: 'Max 2000 kontaktů najednou' });
    const person = await prisma.person.findUnique({ where: { id: owner }, select: { id: true, first_name: true, last_name: true, active: true } });
    if (!person || !person.active) return res.status(404).json({ error: 'Obchodník nenalezen' });
    const r = await prisma.compounderLead.updateMany({ where: { id: { in: ids } }, data: { owner_person_id: owner, external_rep_id: null } });
    try {
      const { logAudit } = require('../services/audit');
      await logAudit({ action: 'update', entity: 'compounder_lead', entity_id: null, description: `Hromadně přiřazeno ${r.count} kontaktů obchodníkovi ${person.first_name} ${person.last_name}`, changes: { lead_ids: ids }, user: req.user });
    } catch (e) { /* audit nesmí shodit operaci */ }
    const actorPid = (req.user && req.user.person) ? req.user.person.id : null;
    if (owner !== actorPid && r.count) {
      getNotifyPrefs(owner).then((pr) => {
        if (pr.new_contact) notifySalesperson(owner, { title: 'Nové přidělené kontakty', body: 'Bylo ti přiřazeno ' + r.count + ' kontaktů.', data: { type: 'lead_assigned_bulk', count: r.count } });
      }).catch(() => {});
    }
    res.json({ ok: true, updated: r.count, owner: owner });
  } catch (err) { next(err); }
});

router.patch('/leads/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Neplatná data', detail: parsed.error.flatten() });
    const data = {};
    if (parsed.data.status !== undefined) data.status = parsed.data.status;
    if (parsed.data.notes !== undefined) data.notes = parsed.data.notes;
    if (parsed.data.lang !== undefined) {
      data.lang = parsed.data.lang ? String(parsed.data.lang).toLowerCase().split(/[-_]/)[0].slice(0, 10) : null;
    }
    if (parsed.data.owner_person_id !== undefined) data.owner_person_id = parsed.data.owner_person_id;
    if (parsed.data.external_rep_id !== undefined) {
      data.external_rep_id = parsed.data.external_rep_id;
      if (parsed.data.external_rep_id) data.owner_person_id = null; // externí a interní obchodník se vylučují
    }
    if (parsed.data.owner_person_id) data.external_rep_id = null;
    if (parsed.data.name !== undefined) data.name = parsed.data.name;
    if (parsed.data.first_name !== undefined) data.first_name = parsed.data.first_name || null;
    if (parsed.data.last_name !== undefined) data.last_name = parsed.data.last_name || null;
    if (parsed.data.company !== undefined) data.company = parsed.data.company || null;
    if (parsed.data.city !== undefined) data.city = parsed.data.city || null;
    if (parsed.data.country !== undefined) data.country = parsed.data.country || null;
    if (parsed.data.email !== undefined) {
      const em = parsed.data.email ? String(parsed.data.email).trim().toLowerCase() : '';
      if (em && em.indexOf('@') === -1) return res.status(400).json({ error: 'Neplatný e-mail' });
      data.email = em || null;
    }
    if (parsed.data.phone !== undefined) data.phone = parsed.data.phone ? String(parsed.data.phone).trim() : null;
    if (parsed.data.sections !== undefined) {
      const arr = Array.isArray(parsed.data.sections)
        ? parsed.data.sections
        : String(parsed.data.sections).split(',');
      const clean = arr.map((s) => String(s).trim()).filter((s) => SECTION_GROUPS.includes(s));
      data.visible_sections = clean.length ? Array.from(new Set(clean)).join(',') : '';
      // Měkký default: když se Investor (nabidka) NOVĚ zpřístupní a showExample není
      // v požadavku explicitně, zapni i sekci „Příklad". Uplatní se jen při přechodu
      // (nemá → má), takže pozdější ruční vypnutí Příkladu zůstane zachováno.
      if (clean.includes('nabidka') && parsed.data.showExample === undefined) {
        const cur = await prisma.compounderLead.findUnique({ where: { id }, select: { visible_sections: true } });
        const hadNabidka = String((cur && cur.visible_sections) || '').split(',').map((s) => s.trim()).includes('nabidka');
        if (!hadNabidka) data.show_example = true;
      }
    }
    if (parsed.data.templates !== undefined) {
      const arr = Array.isArray(parsed.data.templates) ? parsed.data.templates : String(parsed.data.templates).split(',');
      const valid = ['rezervacni', 'kupni', 'servisni'];
      const clean = arr.map((s) => String(s).trim()).filter((s) => valid.includes(s));
      data.visible_templates = clean.length ? Array.from(new Set(clean)).join(',') : '';
    }
    if (parsed.data.extraOffers !== undefined) {
      const arr = Array.isArray(parsed.data.extraOffers) ? parsed.data.extraOffers : String(parsed.data.extraOffers).split(',');
      const clean = arr.map((s) => String(s).trim().toUpperCase()).filter(Boolean).slice(0, 50);
      data.extra_offers = clean.length ? Array.from(new Set(clean)).join(',') : '';
    }
    if (parsed.data.showRevenueStats !== undefined) data.show_revenue_stats = !!parsed.data.showRevenueStats;
    if (parsed.data.hideLiveLoss !== undefined) data.hide_live_loss = !!parsed.data.hideLiveLoss;
    if (parsed.data.isTest !== undefined) data.is_test = !!parsed.data.isTest;
    if (parsed.data.showExample !== undefined) data.show_example = !!parsed.data.showExample;
    if (parsed.data.showAiSpecialist !== undefined) data.show_ai_specialist = !!parsed.data.showAiSpecialist;
    if (parsed.data.pradlomatVersion !== undefined) data.pradlomat_version = parsed.data.pradlomatVersion;
    if (parsed.data.ecoNoPrice !== undefined) data.eco_no_price = !!parsed.data.ecoNoPrice;
    // Předchozí stav (kvůli automatice při přechodu na „Dokumentace odeslána").
    let _prevStatus = null;
    if (data.status !== undefined) { try { const pv = await prisma.compounderLead.findUnique({ where: { id }, select: { status: true } }); _prevStatus = pv && pv.status; } catch (e) {} }
    const lead = await prisma.compounderLead.update({ where: { id }, data });
    // AUTOMATIKA: stav → „Dokumentace odeslána" ⇒ druhý den zavolat na zpětnou vazbu (kalendář + úkol, vysoká priorita).
    if (data.status === 'smlouva_odeslana' && _prevStatus !== 'smlouva_odeslana' && lead.owner_person_id) {
      try {
        const tzDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.VELIN_TZ || 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
        const dateStr = tzDay(new Date(Date.now() + 24 * 3600 * 1000)); // zítřek (Praha)
        const start = new Date(dateStr + 'T07:00:00.000Z'); // ~ráno Prahy
        const end = new Date(start.getTime() + 10 * 60000);
        const title = 'Zavolat – zpětná vazba k dokumentaci – ' + (lead.name || ('lead #' + id));
        const detail = 'Ověř, že zákazník smluvní dokumentaci obdržel, zodpověz dotazy a dotáhni k podpisu.';
        await prisma.salesEvent.create({ data: { organizer_id: lead.owner_person_id, compounder_lead_id: id, event_type: 'call', title, description: detail, start_at: start, end_at: end, status: 'planned' } }).catch(() => {});
        const planDate = new Date(dateStr + 'T00:00:00Z');
        const dplan = await prisma.salesDayPlan.upsert({ where: { person_id_date: { person_id: lead.owner_person_id, date: planDate } }, create: { person_id: lead.owner_person_id, date: planDate, generated_by: 'auto', status: 'published' }, update: {} });
        await prisma.salesTask.create({ data: { day_plan_id: dplan.id, person_id: lead.owner_person_id, lead_id: id, kind: 'call', title, detail, priority: 1, status: 'open' } }).catch(() => {});
      } catch (e) { console.error('[docs-followup]', e && e.message); }
    }
    // Notifikace: nový přidělený kontakt (jinému obchodníkovi než ten, kdo přiřazuje).
    if (parsed.data.owner_person_id) {
      const actorPid = (req.user && req.user.person) ? req.user.person.id : null;
      const newOwner = parsed.data.owner_person_id;
      if (newOwner !== actorPid) {
        getNotifyPrefs(newOwner).then((pr) => {
          if (pr.new_contact) notifySalesperson(newOwner, { title: 'Nový přidělený kontakt', body: (lead.name || 'Kontakt') + ' byl přiřazen tobě.', data: { type: 'lead_assigned', lead_id: id } });
        }).catch(() => {});
      }
    }
    res.json(lead);
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Lead nenalezen' });
    next(err);
  }
});

// POST /api/compounder/leads/:id/access — povolení / odebrání přístupu k portálu.
// Při povolení (approved=true) nastaví access_approved_at a pošle leadovi uvítací
// odkaz do portálu. Při odebrání (approved=false) přístup zruší (portál i login).
router.post('/leads/:id/access', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const approved = !!(req.body && req.body.approved);
    const lead = await prisma.compounderLead.findUnique({
      where: { id },
      select: { id: true, name: true, email: true, lang: true, access_approved_at: true },
    });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });

    if (!approved) {
      await prisma.compounderLead.update({ where: { id }, data: { access_approved_at: null } });
      console.log(`[compounder] Přístup ODEBRÁN: lead #${id}`);
      return res.json({ ok: true, approved: false });
    }

    await prisma.compounderLead.update({
      where: { id },
      data: { access_approved_at: lead.access_approved_at || new Date(), status: 'qualified' },
    });
    // Uvítací odkaz do portálu (permanentní) — lead se dozví, že má přístup.
    let emailSent = false;
    try {
      const url = `${portalBase()}/portal?t=${makePortalToken(id)}`;
      await sendPortalInvite({ name: lead.name, email: lead.email, lang: lead.lang }, url);
      emailSent = true;
      console.log(`[compounder] Přístup POVOLEN + odkaz odeslán: lead #${id}`);
    } catch (e) { console.error('[compounder] access-grant e-mail selhal:', e.message); }
    return res.json({ ok: true, approved: true, emailSent });
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Lead nenalezen' });
    next(err);
  }
});

// DELETE /api/compounder/leads/:id — smazání leadu (testovací průchod procesem)
router.delete('/leads/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    await prisma.compounderLead.delete({ where: { id } });
    res.json({ ok: true });
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Lead nenalezen' });
    next(err);
  }
});

// ─── ADMIN: cesta konkrétního leadu (per-lead analytika) ────────────────────
// GET /api/compounder/leads/:id/activity — eventy svázané s leadem přes sid
// (z register_success) NEBO přímo otagované props.lead_id (portal).
// GET /api/compounder/leads/:id/example-model — uložený model zákazníka (sekce
// Příklad = skládačka portfolia) + historie všech uložení. Data jsou v
// example_model.history (snapshoty codes/investment/buyDate/at, max 50).
router.get('/leads/:id/example-model', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { example_model: true, show_example: true, created_at: true } });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    let model = null;
    try { model = lead.example_model ? JSON.parse(lead.example_model) : null; } catch (e) { model = null; }
    const history = (model && Array.isArray(model.history)) ? model.history : [];
    const invHistory = (model && Array.isArray(model.invHistory)) ? model.invHistory : [];
    const current = model ? { codes: model.codes || [], investment: model.investment || null, buyDate: model.buyDate || null, savedAt: model.savedAt || null } : null;
    // Záznam „admin se podíval na model" — jen když model existuje. Slouží k odznaku
    // viděno/neviděno v seznamu leadů (porovnává se s časem posledního uložení modelu).
    if (model) {
      const viewer = (req.user && req.user.person) ? req.user.person.id : (req.user ? req.user.id : null);
      prisma.compounderEvent.create({ data: { sid: 'admin-modelview-' + id, event: 'admin_model_view', props: { lead_id: id, by: viewer }, path: '/admin' } }).catch(() => {});
    }
    res.json({ ok: true, showExample: !!lead.show_example, accountCreatedAt: lead.created_at, hasModel: !!model, current, history, invHistory });
  } catch (err) { next(err); }
});

// AI přepíše e-mail se ztrátou do POKAŽDÉ JINÉ podoby (stejná fakta a čísla, jiný
// text + vkusné emoji). Vrací {subject, body} nebo null (pak se použije fallback).
async function lossEmailAI(facts) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const model = process.env.COMPOUNDER_LOCATION_MODEL || 'claude-sonnet-4-6';
    const LANG_NAMES = { cs: 'česky', en: 'anglicky', de: 'německy', sk: 'slovensky', pl: 'polsky', es: 'španělsky', it: 'italsky', fr: 'francouzsky', pt: 'portugalsky', hr: 'chorvatsky', nl: 'nizozemsky', hu: 'maďarsky', ro: 'rumunsky', uk: 'ukrajinsky', ru: 'rusky' };
    const lc = (facts.lang || 'cs').toLowerCase().slice(0, 2);
    const langWord = LANG_NAMES[lc] || ('v jazyce s ISO kódem ' + lc);
    const sys = 'Jsi špičkový copywriter prémiové značky Compounder (samoobslužné prádelny provozované jako investiční aktivum). Napiš KRÁTKÝ, elegantní a profesionální, ale živý a lidský e-mail vracejícímu se zájemci, který VÁHÁ s rozhodnutím a kvůli tomu mu uniká výnos. Cíl: vzbudit touhu vrátit se do Compounder portálu a jednat — vkusně, bez laciného nátlaku a bez klišé prodejních frází. Použij 2–4 vkusné emoji (ne přehnaně). Piš ' + langWord + '. DŮLEŽITÉ: použij PŘESNĚ tato čísla a neměň je — ušlá částka "' + facts.missed + '" a denní ztráta "' + facts.per_day + '"; zmíni i datum založení účtu "' + facts.account_opened + '". Oslov jménem, pokud je zadané. POKAŽDÉ napiš úplně jinak formulovaný e-mail (jiný začátek, jiná metafora, jiný spád, jiný předmět), i když je sdělení stejné — ať to nikdy nevypadá jako stejný e-mail. Do těla NEDÁVEJ žádný odkaz ani podpis — doplní se automaticky. Předmět MUSÍ obsahovat konkrétní ušlou částku "' + facts.missed + '" (ať je vidět i ve výpisu schránky, že čím déle čeká, tím víc ztrácí). Odpověz POUZE platným JSON bez markdownu: {"subject":"<poutavý předmět s ušlou částkou, klidně s 1 emoji>","body":"<tělo, 4–6 krátkých odstavců oddělených \\n\\n>"}';
    const usr = 'Fakta (JSON):\n' + JSON.stringify(facts) + '\nNáhodné semínko pro rozmanitost: ' + Math.random().toString(36).slice(2);
    const msg = await client.messages.create({ model, max_tokens: 900, temperature: 1, system: sys, messages: [{ role: 'user', content: usr }] });
    let text = (msg && msg.content && msg.content[0] && msg.content[0].text) || '';
    text = text.replace(/^```(json)?/i, '').replace(/```\s*$/, '').trim();
    const j = JSON.parse(text);
    if (!j || !j.subject || !j.body) return null;
    return { subject: String(j.subject).slice(0, 200), body: String(j.body).slice(0, 3000) };
  } catch (e) { console.error('[compounder] lossEmailAI selhal:', e.message); return null; }
}

// Sestaví a odešle e-mail se ztrátou jednomu leadovi. Sdílená logika pro ruční
// tlačítko i automatickou týdenní rozesílku. Vrací výsledek (neposílá HTTP odpověď).
// Strážci: musí být v portálu (portal_view), nesmí vlastnit lokalitu. Model NENÍ
// podmínka — bez něj se ztráta počítá z celé zpřístupněné nabídky (usedWholeOffer).
async function sendLossEmailForLead(leadId) {
  const id = Number(leadId);
  if (!Number.isInteger(id)) return { ok: false, code: 'bad_id', error: 'Neplatné ID' };
  const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, name: true, email: true, phone: true, lang: true, created_at: true, example_model: true } });
  if (!lead) return { ok: false, code: 'not_found', error: 'Lead nenalezen' };
  if (!lead.email) return { ok: false, code: 'no_email', error: 'Kontakt nemá e-mail.' };
  // TVRDÝ STRÁŽCE: kdo je na black listu, nedostane e-mail se ztrátou — ani
  // z týdenní rozesílky, ani z tlačítka. Black list respektovaly všechny ostatní
  // kampaně (SMS, oslovení „schůzka", specialista), jen tahle ne, takže komu
  // jsme slíbili, že už ho nebudeme kontaktovat, chodila upomínka dál.
  const blocked = await _isBlocked(lead.email, lead.phone).catch(() => false);
  if (blocked) return { ok: false, code: 'blacklist', error: 'Kontakt je na black listu — e-mail se ztrátou se neodesílá.' };
  // TVRDÝ STRÁŽCE: e-mail se ztrátou NIKDY nesmí jít někomu, kdo v portálu ještě
  // nikdy nebyl (platí pro tlačítko i automatické rozesílání).
  const wasOnPortal = await prisma.compounderEvent.findFirst({
    where: { event: 'portal_view', props: { path: ['lead_id'], equals: id } },
    select: { id: true },
  }).catch(() => null);
  if (!wasOnPortal) return { ok: false, code: 'not_on_portal', error: 'Zákazník ještě nikdy nebyl v portálu — e-mail se ztrátou se neodešle.' };
  // Jakmile lead vlastní lokalitu (kupní cena zaplacena / rezervace completed) → nic.
  const owned = await prisma.locationReservation.findFirst({ where: { lead_id: id, OR: [{ purchase_paid_at: { not: null } }, { status: 'completed' }] }, select: { id: true } }).catch(() => null);
  if (owned) return { ok: false, code: 'owned', error: 'Lead už vlastní lokalitu — upomínky se ztrátou se neposílají.' };
  let model = null; try { model = lead.example_model ? JSON.parse(lead.example_model) : null; } catch (e) { model = null; }
  let codes = (model && Array.isArray(model.codes)) ? model.codes.slice() : [];
  const buyDate = (model && model.buyDate) ? model.buyDate : null;
    const offered = await buildOfferedLocations(id, { includeHidden: true }).catch(() => null);
    const locs = (offered && Array.isArray(offered.locations)) ? offered.locations : [];
    const byCode = {}; locs.forEach((o) => { byCode[String(o.code).toUpperCase()] = o; });
    // Bez uloženého modelu předpokládáme, že zaklikal CELOU zpřístupněnou nabídku
    // (stejně jako portál, když ještě nezadal částku) — počítáme z ní ztrátu.
    let usedWholeOffer = false;
    if (!codes.length) { codes = locs.filter((o) => !o.noPhoto).map((o) => o.code); usedWholeOffer = true; }
    if (!codes.length) return { ok: false, code: 'no_offer', error: 'Zákazník nemá uložený model ani žádnou zpřístupněnou nabídku lokalit — není z čeho počítat ztrátu.' };
    let yr = 0, matched = 0; codes.forEach((c) => { const o = byCode[String(c).toUpperCase()]; if (o) { yr += (o.yearlyYield || 0); matched++; } });
    if (yr <= 0) return { ok: false, code: 'no_yield', error: 'Nelze spočítat roční výnos vybraných lokalit (chybí data ze SIS).' };
    const from = new Date(lead.created_at).getTime();
    let to = Date.now();
    if (buyDate) { const bd = new Date(buyDate + 'T23:59:59').getTime(); if (bd > to) to = bd; }
    const days = Math.max(0, (to - from) / 86400000);
    const missed = Math.round((yr / 365) * days);
    const perDay = Math.round(yr / 365);
    const url = `${portalBase()}/portal?t=${makeLoginToken(lead.id)}`;
    const first = (lead.name || '').split(' ')[0] || '';
    const lang2 = (lead.lang || '').toLowerCase().slice(0, 2);
    const isCs = (lang2 === 'cs' || lang2 === '');
    const isEn = !isCs; // pro volbu statického fallbacku (CS vs EN)
    // Měna dle leada (buildOfferedLocations: CZK pro cs, jinak EUR). Částky v CZK
    // převedeme kurzem eurRate (CZK za 1 EUR).
    const dispCur = (offered && offered.defaultCurrency) || (isCs ? 'CZK' : 'EUR');
    const eurRate = (offered && (offered.eurRate || (offered.rates && offered.rates.EUR))) || 25;
    const CUR_SYM = { CZK: 'Kč', EUR: '€', USD: '$', GBP: '£', PLN: 'zł' };
    const moneyStr = (czk) => {
      const v = (dispCur === 'CZK') ? czk : (eurRate > 0 ? czk / eurRate : czk);
      const sym = CUR_SYM[dispCur] || dispCur;
      return Math.round(Number(v) || 0).toLocaleString(isCs ? 'cs-CZ' : 'en-US') + ' ' + sym;
    };
    const acctStr = new Date(lead.created_at).toLocaleDateString(isCs ? 'cs-CZ' : 'en-GB');
    const missedStr = moneyStr(missed);
    const perDayStr = moneyStr(perDay);
    const linkLabel = isEn ? 'Open my portal' : 'Otevřít můj portál';
    // Statický fallback (s emoji) — použije se, když AI není dostupná.
    let subject, body;
    if (isEn) {
      subject = `⏳ ${first ? first + ', ' : ''}your hesitation has cost about ${missedStr}`;
      body = `Hello ${first || ''}, 👋\n\nCompounding means value grows on its own — every single day. 📈 The portfolio you saved in your Compounder portal shows exactly what you are missing in the meantime.\n\nSince your account was opened (${acctStr}), waiting has cost you an estimated ${missedStr} in missed return. ⏱️ Every further day costs about ${perDayStr}.\n\nThe sooner you step onto an established, already-earning location, the sooner the asset starts working for you. 🔑\n\nOpen your portfolio again below — it recalculates live.`;
    } else {
      subject = `⏳ ${first ? first + ', ' : ''}vaše váhání zatím stálo ${missedStr}`;
      body = `Dobrý den${first ? ' ' + first : ''}, 👋\n\nCompounding znamená, že hodnota roste sama — každý den. 📈 Portfolio, které jste si uložil(a) ve svém Compounder portálu, přesně ukazuje, kolik vám mezitím uniká.\n\nOd založení účtu (${acctStr}) vás odklad rozhodnutí stál přibližně ${missedStr} ušlého výnosu. ⏱️ Každý další den vás stojí zhruba ${perDayStr}.\n\nČím dřív vstoupíte na zavedenou, už vydělávající lokalitu, tím dřív začne aktivum pracovat za vás. 🔑\n\nVraťte se ke svému modelu níže — přepočítává se živě podle aktuálních tržeb.`;
    }
    // Pokaždé JINÁ varianta přes AI (stejná fakta + čísla, jiný text a vkusné emoji).
    try {
      const ai = await lossEmailAI({ name: first || null, missed: missedStr, per_day: perDayStr, account_opened: acctStr, lang: lead.lang || (isCs ? 'cs' : 'en') });
      if (ai && ai.subject && ai.body) { subject = ai.subject; body = ai.body; }
    } catch (e) { /* při chybě zůstane fallback */ }
    // Částka MUSÍ být vždy v předmětu (aby byla vidět i ve výpisu/filtru schránky).
    if (subject.indexOf(missedStr) === -1) {
      subject = subject.replace(/[\s.!?—–-]+$/u, '') + ' — ' + missedStr;
    }
    const mailFrom = compounderMailFrom();
    // POJISTKA: bez dedikované Compounder adresy NEODESÍLAT (nikdy nesmí jít z fakturační
    // ani jiné schránky). Nutno nastavit COMPOUNDER_MAIL_FROM v prostředí serveru.
    if (!mailFrom) return { ok: false, code: 'no_from', error: 'Není nastaven odesílatel COMPOUNDER_MAIL_FROM — e-mail se ztrátou se neodešle (nesmí jít z fakturační schránky).' };
    // Sledovací pixel pro měření otevření e-mailu (loss_email_open). Podepsaný, nic neuděluje.
    const _openTs = Date.now();
    const trackingPixel = `${portalBase()}/api/compounder/loss-open?l=${id}&t=${_openTs}&s=${hmacSig('loss-open:' + id + ':' + _openTs)}`;
    await sendMail({ to: lead.email, subject, body, from: mailFrom, fromName: compounderMailFromName(), link: url, linkLabel, brand: 'compounder', trackingPixel });
    try { await prisma.compounderEvent.create({ data: { sid: 'admin-loss-' + id, event: 'loss_email_sent', props: { lead_id: id, missed, yr, days: Math.round(days) }, path: '/admin' } }); } catch (e) { /* log best-effort */ }
    console.log(`[compounder] Loss e-mail odeslán lead #${id}: ${missed} Kč (${matched}/${codes.length} lokalit${usedWholeOffer ? ', celá nabídka' : ''}).`);
    return { ok: true, missed, perDay, yr, days: Math.round(days), matched, wholeOffer: usedWholeOffer };
}
router.sendLossEmailForLead = sendLossEmailForLead;

// POST /api/compounder/leads/:id/send-loss-email — ruční odeslání (tenký wrapper).
router.post('/leads/:id/send-loss-email', requireAuth, async (req, res, next) => {
  try {
    const r = await sendLossEmailForLead(Number(req.params.id));
    if (!r.ok) return res.status(r.code === 'not_found' ? 404 : 400).json(r);
    res.json(r);
  } catch (err) { next(err); }
});

// GET /api/compounder/loss-open — sledovací pixel otevření e-mailu se ztrátou.
// VEŘEJNÉ (e-mailový klient si ho stáhne). Podepsané l+t; nic neuděluje, jen loguje
// event loss_email_open. Vždy vrací 1×1 průhledný GIF.
// Sledovací pixel automatických e-mailů (specialista / schůzka) → událost funelu 'open' (Otevřel e-mail). Podepsaný, nic neuděluje.
function mailOpenPixel(leadId, variant) { const ts = Date.now(); return `${portalBase()}/api/compounder/mail-open?l=${leadId}&v=${variant}&t=${ts}&s=${hmacSig('mail-open:' + leadId + ':' + variant + ':' + ts)}`; }
router.get('/mail-open', async (req, res) => {
  try { const id = Number(req.query.l); const v = String(req.query.v || 'specialist') === 'schuzka' ? 'schuzka' : 'specialist'; const ts = String(req.query.t || ''); const sig = String(req.query.s || '');
    if (Number.isInteger(id) && id > 0 && ts && safeEqStr(sig, hmacSig('mail-open:' + id + ':' + v + ':' + ts))) { require('../services/ads/funnel-events').record('open', id, { variant: v, channel: 'email' }); prisma.compounderEvent.create({ data: { sid: 'mail-open-' + id, event: 'autosend_email_open', props: { lead_id: id, variant: v }, path: '/email' } }).catch(() => {}); }
  } catch (e) { /* i při chybě vrať pixel */ }
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'); res.set('Content-Type', 'image/gif'); res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private'); res.end(gif);
});
router.get('/loss-open', async (req, res) => {
  try {
    const id = Number(req.query.l);
    const ts = String(req.query.t || '');
    const sig = String(req.query.s || '');
    if (Number.isInteger(id) && id > 0 && ts && safeEqStr(sig, hmacSig('loss-open:' + id + ':' + ts))) {
      prisma.compounderEvent.create({ data: { sid: 'loss-open-' + id, event: 'loss_email_open', props: { lead_id: id, sent_ts: Number(ts) || null }, path: '/email', ua: String(req.headers['user-agent'] || '').slice(0, 300) } }).catch(() => {});
    }
  } catch (e) { /* i při chybě vrať pixel */ }
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  res.set('Content-Type', 'image/gif');
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.end(gif);
});

// GET /api/compounder/loss-email/stats — celková statistika kampaně „e-mail se ztrátou".
// Odesláno (loss_email_sent) + otevřeno (loss_email_open, pixel) + proklik do portálu
// (portal_view po odeslání). Vrací souhrn, rozpad po datech a rozpad po leadech.
router.get('/loss-email/stats', requireAuth, async (req, res, next) => {
  try {
    const [sentEvs, openEvs, portalEvs] = await Promise.all([
      prisma.compounderEvent.findMany({ where: { event: 'loss_email_sent' }, select: { props: true, created_at: true }, orderBy: { created_at: 'asc' }, take: 50000 }),
      prisma.compounderEvent.findMany({ where: { event: 'loss_email_open' }, select: { props: true, created_at: true }, take: 50000 }),
      prisma.compounderEvent.findMany({ where: { event: 'portal_view' }, select: { props: true, created_at: true }, take: 50000 }),
    ]);
    const tzDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.VELIN_TZ || 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));

    // Odeslání po leadech: počet, poslední odeslání, poslední ušlá částka.
    const perLead = {};
    const byDate = {};
    let totalSent = 0;
    sentEvs.forEach((e) => {
      const lid = e.props && e.props.lead_id; if (lid == null) return;
      totalSent++;
      const d = tzDay(e.created_at); byDate[d] = (byDate[d] || 0) + 1;
      const t = new Date(e.created_at).getTime();
      const r = perLead[lid] || (perLead[lid] = { lead_id: lid, sends: 0, lastSentAt: null, lastSentMs: 0, missed: null, openedAt: null, clickedAt: null });
      r.sends++;
      if (t >= r.lastSentMs) { r.lastSentMs = t; r.lastSentAt = e.created_at; r.missed = (e.props && e.props.missed != null) ? Number(e.props.missed) : r.missed; }
    });
    // Otevření: nejnovější otevření na leada (bereme jen leady, kterým jsme poslali).
    openEvs.forEach((e) => {
      const lid = e.props && e.props.lead_id; if (lid == null || !perLead[lid]) return;
      const t = new Date(e.created_at).getTime();
      if (!perLead[lid].openedAt || t > new Date(perLead[lid].openedAt).getTime()) perLead[lid].openedAt = e.created_at;
    });
    // Proklik do portálu: portal_view v čase >= poslední odeslání daného leada.
    portalEvs.forEach((e) => {
      const lid = e.props && e.props.lead_id; if (lid == null || !perLead[lid]) return;
      const t = new Date(e.created_at).getTime();
      if (t >= perLead[lid].lastSentMs && (!perLead[lid].clickedAt || t > new Date(perLead[lid].clickedAt).getTime())) perLead[lid].clickedAt = e.created_at;
    });

    // Proklik do portálu jednoznačně znamená otevření e-mailu. Pixel otevření často
    // neprojde (příjemci mají blokované obrázky), takže klik počítáme i jako otevření
    // (k času prokliku), aby „otevřeno" nebylo nesmyslně nižší než „proklik".
    Object.values(perLead).forEach((r) => {
      if (!r.openedAt && r.clickedAt) { r.openedAt = r.clickedAt; r.openImplied = true; }
    });
    const rows = Object.values(perLead);
    const ids = rows.map((r) => r.lead_id);
    const leadsInfo = ids.length ? await prisma.compounderLead.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } }) : [];
    const infoById = {}; leadsInfo.forEach((l) => { infoById[l.id] = l; });
    rows.forEach((r) => { const li = infoById[r.lead_id] || {}; r.name = li.name || ('#' + r.lead_id); r.email = li.email || null; delete r.lastSentMs; });
    rows.sort((a, b) => new Date(b.lastSentAt || 0) - new Date(a.lastSentAt || 0));

    const recipients = rows.length;
    const opened = rows.filter((r) => r.openedAt).length;
    const clicked = rows.filter((r) => r.clickedAt).length;
    const dates = Object.keys(byDate).sort().map((d) => ({ date: d, count: byDate[d] }));

    res.json({
      totalSent, recipients,
      opened, openRate: recipients ? Math.round(opened / recipients * 1000) / 10 : 0,
      clicked, clickRate: recipients ? Math.round(clicked / recipients * 1000) / 10 : 0,
      byDate: dates, leads: rows,
    });
  } catch (err) { next(err); }
});

// GET /api/compounder/leads/:id/loss-email-status — kdy byl naposledy odeslán
// e-mail se ztrátou a s jakou ušlou částkou (z eventů loss_email_sent) + počet.
router.get('/leads/:id/loss-email-status', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const where = { event: 'loss_email_sent', props: { path: ['lead_id'], equals: id } };
    const [last, count] = await Promise.all([
      prisma.compounderEvent.findFirst({ where, orderBy: { created_at: 'desc' }, select: { created_at: true, props: true } }),
      prisma.compounderEvent.count({ where }),
    ]);
    const missed = last && last.props && last.props.missed != null ? Number(last.props.missed) : null;
    res.json({ count, lastSentAt: last ? last.created_at : null, missed });
  } catch (err) { next(err); }
});

// ─── Komunikace s leadem (historie oslovení + AI generátor) ──────────────────
function parseLeadFacts(lead) {
  const notes = String(lead.notes || '');
  const pick = (label) => { const m = notes.match(new RegExp('^' + label + ':\\s*(.+)$', 'mi')); return m ? m[1].trim() : null; };
  return {
    name: lead.name, lang: lead.lang, status: lead.status, notes: lead.notes,
    firma: pick('Firma'), funkce: pick('Funkce'), city: pick('Kraj') || pick('Město'), web: pick('Web'),
  };
}

// GET /leads/:id/messages — historie komunikace.
router.get('/leads/:id/messages', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const rows = await prisma.leadMessage.findMany({ where: { lead_id: id }, orderBy: { created_at: 'desc' }, take: 200 });
    const pids = Array.from(new Set(rows.map((r) => r.created_by_person_id).filter(Boolean)));
    const people = pids.length ? await prisma.person.findMany({ where: { id: { in: pids } }, select: { id: true, first_name: true, last_name: true } }) : [];
    const nameById = {}; people.forEach((p) => { nameById[p.id] = ((p.first_name || '') + ' ' + (p.last_name || '')).trim(); });
    res.json(rows.map((r) => Object.assign({}, r, { author_name: r.created_by_person_id ? (nameById[r.created_by_person_id] || null) : null })));
  } catch (err) { next(err); }
});

// POST /leads/:id/messages/generate — AI návrh oslovení (neukládá).
router.post('/leads/:id/messages/generate', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, name: true, lang: true, status: true, notes: true } });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    const b = req.body || {};
    const channel = ['linkedin', 'email', 'whatsapp', 'sms'].includes(b.channel) ? b.channel : 'email';
    const { generateOutreach } = require('../services/ai/outreach');
    const out = await generateOutreach(parseLeadFacts(lead), { channel, goal: b.goal, tone: b.tone });
    if (!out || !out.body) return res.status(503).json({ error: (out && out.error) ? ('AI: ' + out.error) : 'AI generátor není dostupný nebo selhal.' });
    res.json({ ok: true, channel, subject: out.subject, body: out.body });
  } catch (err) { next(err); }
});

// POST /leads/:id/messages — uložit zprávu do historie (draft/copied/sent/in).
const leadMessageSchema = z.object({
  channel: z.enum(['linkedin', 'email', 'whatsapp', 'sms', 'note']),
  direction: z.enum(['out', 'in']).optional(),
  subject: z.string().max(300).optional().nullable(),
  body: z.string().min(1).max(4000),
  status: z.enum(['draft', 'sent', 'copied', 'failed']).optional(),
  generatedByAi: z.boolean().optional(),
});
router.post('/leads/:id/messages', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const parsed = leadMessageSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Neplatná data', detail: parsed.error.flatten() });
    const d = parsed.data;
    const pid = (req.user && req.user.person) ? req.user.person.id : null;
    const status = d.status || (d.direction === 'in' ? 'sent' : 'draft');
    const msg = await prisma.leadMessage.create({ data: {
      lead_id: id, channel: d.channel, direction: d.direction || 'out',
      subject: d.subject || null, body: d.body, status,
      generated_by_ai: !!d.generatedByAi, created_by_person_id: pid,
      sent_at: (status === 'sent' || status === 'copied') ? new Date() : null,
    } });
    res.status(201).json({ ok: true, message: msg });
  } catch (err) {
    if (err.code === 'P2003') return res.status(404).json({ error: 'Lead nenalezen' });
    next(err);
  }
});

// POST /leads/:id/messages/send-email — odešle e-mail leadovi (z COMPOUNDER_MAIL_FROM) a zaloguje.
router.post('/leads/:id/messages/send-email', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const b = req.body || {};
    const subject = String(b.subject || '').trim().slice(0, 300);
    const body = String(b.body || '').trim();
    if (!body) return res.status(400).json({ error: 'Prázdné tělo zprávy.' });
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, email: true } });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    if (!lead.email) return res.status(400).json({ error: 'Kontakt nemá e-mail.' });
    const mailFrom = compounderMailFrom();
    if (!mailFrom) return res.status(400).json({ error: 'Není nastaven COMPOUNDER_MAIL_FROM — e-mail se neodešle.' });
    const pid = (req.user && req.user.person) ? req.user.person.id : null;
    let status = 'sent', errText = null;
    try {
      await sendMail({ to: lead.email, subject: subject || 'Compounder', body, from: mailFrom, fromName: compounderMailFromName(), brand: 'compounder' });
    } catch (e) { status = 'failed'; errText = e.message; }
    const msg = await prisma.leadMessage.create({ data: {
      lead_id: id, channel: 'email', direction: 'out', subject: subject || null, body,
      status, generated_by_ai: !!b.generatedByAi, created_by_person_id: pid,
      sent_at: status === 'sent' ? new Date() : null,
    } });
    if (status === 'failed') return res.status(502).json({ ok: false, error: 'Odeslání selhalo: ' + (errText || ''), message: msg });
    res.status(201).json({ ok: true, message: msg });
  } catch (err) { next(err); }
});

router.get('/leads/:id/activity', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const reg = await prisma.compounderEvent.findFirst({
      where: { event: 'register_success', props: { path: ['lead_id'], equals: id } },
      orderBy: { created_at: 'asc' },
      select: { sid: true },
    });
    const or = [{ props: { path: ['lead_id'], equals: id } }];
    if (reg && reg.sid) or.push({ sid: reg.sid });
    // Anonymní návštěvy laundromats.eu, které se napojily na kontakt až při rezervaci (event lead_linked)
    const linked = await prisma.compounderEvent.findMany({ where: { event: 'lead_linked', props: { path: ['lead_id'], equals: id } }, select: { sid: true }, distinct: ['sid'], take: 20 });
    linked.forEach((x) => { if (x.sid) or.push({ sid: x.sid }); });
    // Bereme NEJNOVĚJŠÍCH 500 eventů (desc) a otočíme do chronologie — jinak by se
    // u leada s >500 eventy nikdy nenačetla nedávná aktivita (např. ekonomika).
    const events = (await prisma.compounderEvent.findMany({
      where: { OR: or },
      orderBy: { created_at: 'desc' },
      take: 500,
    })).reverse();
    const sections = {};
    let portalOpened = false;
    let totalMs = 0;
    events.forEach((e) => {
      const p = e.props || {};
      if (e.event === 'section_view' && p.section) sections[p.section] = (sections[p.section] || 0) + 1;
      if (e.event === 'portal_view') portalOpened = true;
      if ((e.event === 'page_leave' || e.event === 'visit_end') && p.ms) totalMs += Number(p.ms) || 0;
    });
    res.json({
      count: events.length,
      first: events[0] ? events[0].created_at : null,
      last: events.length ? events[events.length - 1].created_at : null,
      portalOpened,
      totalMs,
      sections,
      events: events.map((e) => ({ event: e.event, props: e.props, path: e.path, at: e.created_at })),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/compounder/leads/:id/ai-eval — AI vyhodnocení leada (warmth, byznys, signály)
router.get('/leads/:id/ai-eval', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const lead = await prisma.compounderLead.findUnique({
      where: { id },
      select: { id: true, name: true, email: true, role: true, lang: true, status: true, notes: true, phone: true, created_at: true },
    });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });

    const reg = await prisma.compounderEvent.findFirst({
      where: { event: 'register_success', props: { path: ['lead_id'], equals: id } },
      orderBy: { created_at: 'asc' }, select: { sid: true },
    });
    const or = [{ props: { path: ['lead_id'], equals: id } }];
    if (reg && reg.sid) or.push({ sid: reg.sid });
    const events = (await prisma.compounderEvent.findMany({ where: { OR: or }, orderBy: { created_at: 'desc' }, take: 500 })).reverse();

    const sections = {}; const evCounts = {}; const locChecks = []; let portalOpened = false; let totalMs = 0;
    events.forEach((e) => {
      const p = e.props || {}; evCounts[e.event] = (evCounts[e.event] || 0) + 1;
      if (e.event === 'section_view' && p.section) sections[p.section] = (sections[p.section] || 0) + 1;
      if (e.event === 'portal_view') portalOpened = true;
      if ((e.event === 'page_leave' || e.event === 'visit_end') && p.ms) totalMs += Number(p.ms) || 0;
      if (e.event === 'location_assess') locChecks.push({ address: p.address, pop: p.pop, req_pct: p.req_pct, score: p.score });
    });
    const facts = {
      name: lead.name, role: lead.role, lang: lead.lang, status: lead.status,
      has_phone: !!lead.phone,
      requested_contact: (evCounts['contact_request'] > 0) || /Požádal o telefonický kontakt/.test(lead.notes || ''),
      notes: (lead.notes || '').slice(0, 1500), created_at: lead.created_at,
      total_events: events.length, portal_opened: portalOpened, minutes: totalMs > 0 ? Math.round(totalMs / 60000) : null,
      sections: relabelSections(sections), event_counts: evCounts, location_checks: locChecks.slice(0, 6),
      site_sections: Object.values(SECTION_LABELS),
    };
    let out = await leadEvalAI(facts);
    if (!out) out = leadEvalFallback(facts);
    res.json(out);
  } catch (err) { next(err); }
});

// GET /api/compounder/analytics/summary?days=30 — souhrnné metriky webu
router.get('/analytics/summary', requireAuth, async (req, res, next) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const since = new Date(Date.now() - days * 24 * 3600 * 1000);
    const [events, sessions, registrations, secEvents, todayEvents] = await Promise.all([
      prisma.compounderEvent.count({ where: { created_at: { gte: since } } }),
      prisma.compounderEvent.findMany({ where: { created_at: { gte: since } }, select: { sid: true }, distinct: ['sid'] }),
      prisma.compounderLead.count({ where: { created_at: { gte: since }, is_test: false } }),
      prisma.compounderEvent.findMany({ where: { created_at: { gte: since }, event: 'section_view' }, select: { props: true }, take: 5000 }),
      // Dnešní eventy (přesně filtrujeme na dnešek v JS níže) — pro počet lidí na portálu
      // i čas studia po sessions.
      prisma.compounderEvent.findMany({ where: { created_at: { gte: new Date(Date.now() - 26 * 3600 * 1000) } }, select: { sid: true, event: true, props: true, created_at: true }, take: 30000 }),
    ]);
    const sessionCount = sessions.length;
    const sec = {};
    secEvents.forEach((e) => { const s = e.props && e.props.section; if (s) sec[s] = (sec[s] || 0) + 1; });
    const topSections = Object.keys(sec).map((k) => ({ section: k, count: sec[k] })).sort((a, b) => b.count - a.count).slice(0, 8);
    // Dnes na portálu: kolik unikátních leadů + kolik času celkem strávili studiem (visit_end ms).
    const tzDayKeyS = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.VELIN_TZ || 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
    const todayKeyS = tzDayKeyS(Date.now());
    // Testovací kontakty se do statistik NEpočítají.
    const testLeadIds = new Set((await prisma.compounderLead.findMany({ where: { is_test: true }, select: { id: true } }).catch(() => [])).map((l) => l.id));
    const todayPortalLeads = new Set();
    const bySidS = {}; // sid → { min, max, visitMs, portal, leadId } — čas po sessions
    todayEvents.forEach((e) => {
      if (tzDayKeyS(e.created_at) !== todayKeyS) return;
      const lid = (e.props && e.props.lead_id != null) ? Number(e.props.lead_id) : null;
      if (e.event === 'portal_view' && lid != null && !testLeadIds.has(lid)) todayPortalLeads.add(lid);
      if (!e.sid) return;
      const t3 = new Date(e.created_at).getTime();
      const rec = bySidS[e.sid] || (bySidS[e.sid] = { min: t3, max: t3, visitMs: 0, portal: false, leadId: null });
      if (lid != null && rec.leadId == null) rec.leadId = lid;
      if (t3 < rec.min) rec.min = t3;
      if (t3 > rec.max) rec.max = t3;
      if ((e.event === 'visit_end' || e.event === 'page_leave') && e.props && e.props.ms) rec.visitMs = Math.max(rec.visitMs, Number(e.props.ms) || 0);
      if (e.event === 'portal_view') rec.portal = true;
    });
    // Čas studia = součet přes portálové sessions (přesné ms z visit_end/page_leave, jinak rozsah).
    let todayStudyMs = 0;
    const SESS_CAP_MS = 90 * 60000; // strop na jednu session — nechaná otevřená karta jinak nafoukne rozsah (max−min) na hodiny
    Object.keys(bySidS).forEach((sid) => { const rec = bySidS[sid]; if (!rec.portal) return; if (rec.leadId != null && testLeadIds.has(rec.leadId)) return; const val = Math.max(rec.visitMs || 0, Math.max(0, rec.max - rec.min)); todayStudyMs += Math.min(SESS_CAP_MS, val); });
    res.json({
      days,
      sessions: sessionCount,
      events,
      registrations,
      conversionPct: sessionCount ? Math.round((registrations / sessionCount) * 1000) / 10 : 0,
      topSections,
      todayPortalVisitors: todayPortalLeads.size,
      todayStudyMs,
      // Celkový počet kontaktů v databázi (bez testovacích) + počet testovacích zvlášť
      totalLeads: await prisma.compounderLead.count({ where: { is_test: false } }).catch(() => null),
      testLeads: testLeadIds.size,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/compounder/study-time-series?days=120 — čas studia (min) po dnech, bez testovacích kontaktů.
router.get('/study-time-series', requireAuth, async (req, res, next) => {
  try {
    const days = Math.min(1100, Math.max(7, Number(req.query.days) || 120));
    const since = new Date(Date.now() - days * 86400000);
    const testLeadIds = new Set((await prisma.compounderLead.findMany({ where: { is_test: true }, select: { id: true } }).catch(() => [])).map((l) => l.id));
    const evs = await prisma.compounderEvent.findMany({
      where: { created_at: { gte: since } },
      select: { sid: true, event: true, props: true, created_at: true },
      orderBy: { created_at: 'asc' },
      take: 400000,
    });
    const tzKey = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.VELIN_TZ || 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
    const bySid = {}; // sid|den → { day, min, max, visitMs, portal, leadId }
    evs.forEach((e) => {
      if (!e.sid) return;
      const day = tzKey(e.created_at);
      const key = e.sid + '|' + day;
      const t = new Date(e.created_at).getTime();
      const lid = e.props && e.props.lead_id;
      const rec = bySid[key] || (bySid[key] = { day, min: t, max: t, visitMs: 0, portal: false, leadId: null });
      if (lid != null && rec.leadId == null) rec.leadId = Number(lid);
      if (t < rec.min) rec.min = t;
      if (t > rec.max) rec.max = t;
      if ((e.event === 'visit_end' || e.event === 'page_leave') && e.props && e.props.ms) rec.visitMs = Math.max(rec.visitMs, Number(e.props.ms) || 0);
      if (e.event === 'portal_view') rec.portal = true;
    });
    const byDay = {};
    Object.keys(bySid).forEach((k) => {
      const rec = bySid[k];
      if (!rec.portal) return;
      if (rec.leadId != null && testLeadIds.has(rec.leadId)) return;
      const ms = Math.min(90 * 60000, Math.max(rec.visitMs || 0, Math.max(0, rec.max - rec.min)));
      byDay[rec.day] = (byDay[rec.day] || 0) + ms;
    });
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const key = tzKey(new Date(Date.now() - i * 86400000));
      series.push({ date: key, minutes: Math.round((byDay[key] || 0) / 60000) });
    }
    res.json({ ok: true, days, series });
  } catch (err) {
    next(err);
  }
});

// GET /api/compounder/ads-stats — trychtýř kontaktů z reklamy (FB + Google).
// Celkem → odeslán přístup → byli na portále → aktivní zájem → obchod, + časové odhady.
router.get('/ads-stats', requireAuth, async (req, res, next) => {
  try {
    const AD = ['facebook_ads', 'google_ads'];
    // Volitelný filtr období dle data příchodu leada (created_at). from/to = YYYY-MM-DD (včetně).
    const from = req.query.from ? new Date(String(req.query.from) + 'T00:00:00') : null;
    const to = req.query.to ? new Date(String(req.query.to) + 'T23:59:59.999') : null;
    const where = { source: { in: AD } };
    if ((from && !isNaN(from)) || (to && !isNaN(to))) {
      where.created_at = {};
      if (from && !isNaN(from)) where.created_at.gte = from;
      if (to && !isNaN(to)) where.created_at.lte = to;
    }
    const leadsAll = await prisma.compounderLead.findMany({
      where,
      select: { id: true, source: true, status: true, created_at: true, access_last_sent_at: true, access_sent_count: true, is_test: true },
    });
    const leads = leadsAll.filter((l) => !l.is_test);
    const ids = new Set(leads.map((l) => l.id));
    // První návštěva portálu na leada (z portal_view eventů).
    const firstPortal = {};
    if (ids.size) {
      const pv = await prisma.compounderEvent.findMany({ where: { event: 'portal_view' }, select: { props: true, created_at: true }, take: 300000 }).catch(() => []);
      pv.forEach((e) => {
        const lid = (e.props && e.props.lead_id != null) ? Number(e.props.lead_id) : null;
        if (lid == null || !ids.has(lid)) return;
        const t = new Date(e.created_at).getTime();
        if (!firstPortal[lid] || t < firstPortal[lid]) firstPortal[lid] = t;
      });
    }
    const SENT_STATUSES = ['access_sent', 'schuzka', 'schuzka_online', 'qualified', 'dosledovani', 'converted'];
    const ENGAGED = ['dosledovani', 'qualified', 'schuzka', 'schuzka_online'];
    const LOST = ['nelze_pouzit', 'rejected', 'nezajem'];
    const total = leads.length;
    const bySource = { facebook_ads: 0, google_ads: 0 };
    leads.forEach((l) => { if (bySource[l.source] != null) bySource[l.source]++; });
    const accessSent = leads.filter((l) => l.access_last_sent_at != null || (l.access_sent_count || 0) > 0 || SENT_STATUSES.includes(l.status)).length;
    const onPortal = leads.filter((l) => firstPortal[l.id] != null).length;
    const engaged = leads.filter((l) => ENGAGED.includes(l.status)).length;
    const converted = leads.filter((l) => l.status === 'converted').length;
    const lost = leads.filter((l) => LOST.includes(l.status)).length;
    // Časové odhady: latence vytvoření → první návštěva portálu; konverze portál → obchod.
    const lat = leads.filter((l) => firstPortal[l.id] != null).map((l) => (firstPortal[l.id] - new Date(l.created_at).getTime()) / 86400000).filter((d) => d >= 0).sort((a, b) => a - b);
    const avgDaysToPortal = lat.length ? Math.round((lat.reduce((a, b) => a + b, 0) / lat.length) * 10) / 10 : null;
    const medDaysToPortal = lat.length ? Math.round(lat[Math.floor(lat.length / 2)] * 10) / 10 : null;
    const convRatePortal = onPortal ? converted / onPortal : 0;
    const openOnPortal = leads.filter((l) => firstPortal[l.id] != null && l.status !== 'converted' && !LOST.includes(l.status)).length;
    const estDeals = Math.round(openOnPortal * convRatePortal);
    res.json({
      total, bySource, accessSent, onPortal, engaged, converted, lost,
      openOnPortal, estDeals,
      avgDaysToPortal, medDaysToPortal,
      convRatePortalPct: Math.round(convRatePortal * 1000) / 10,
      sentToPortalPct: accessSent ? Math.round(onPortal / accessSent * 1000) / 10 : 0,
      period: { from: req.query.from || null, to: req.query.to || null },
    });
  } catch (err) { next(err); }
});

// GET /api/compounder/my-funnel — stejný trychtýř, ale nad kontakty přiřazenými
// přihlášenému obchodníkovi (všechny zdroje, bez testovacích).
router.get('/my-funnel', requireAuth, async (req, res, next) => {
  try {
    const meId = (req.user && req.user.person) ? req.user.person.id : null;
    if (!meId) return res.json({ total: 0 });
    const leads = await prisma.compounderLead.findMany({
      where: { owner_person_id: meId, is_test: false },
      select: { id: true, source: true, status: true, created_at: true, access_last_sent_at: true, access_sent_count: true },
    });
    const ids = new Set(leads.map((l) => l.id));
    const firstPortal = {};
    if (ids.size) {
      const pv = await prisma.compounderEvent.findMany({ where: { event: 'portal_view' }, select: { props: true, created_at: true }, take: 300000 }).catch(() => []);
      pv.forEach((e) => {
        const lid = (e.props && e.props.lead_id != null) ? Number(e.props.lead_id) : null;
        if (lid == null || !ids.has(lid)) return;
        const t = new Date(e.created_at).getTime();
        if (!firstPortal[lid] || t < firstPortal[lid]) firstPortal[lid] = t;
      });
    }
    const SENT_STATUSES = ['access_sent', 'schuzka', 'schuzka_online', 'qualified', 'dosledovani', 'converted'];
    const ENGAGED = ['dosledovani', 'qualified', 'schuzka', 'schuzka_online'];
    const LOST = ['nelze_pouzit', 'rejected', 'nezajem'];
    const total = leads.length;
    const bySource = { facebook_ads: 0, google_ads: 0, other: 0 };
    leads.forEach((l) => { if (l.source === 'facebook_ads') bySource.facebook_ads++; else if (l.source === 'google_ads') bySource.google_ads++; else bySource.other++; });
    const accessSent = leads.filter((l) => l.access_last_sent_at != null || (l.access_sent_count || 0) > 0 || SENT_STATUSES.includes(l.status)).length;
    const onPortal = leads.filter((l) => firstPortal[l.id] != null).length;
    const engaged = leads.filter((l) => ENGAGED.includes(l.status)).length;
    const converted = leads.filter((l) => l.status === 'converted').length;
    const lost = leads.filter((l) => LOST.includes(l.status)).length;
    const lat = leads.filter((l) => firstPortal[l.id] != null).map((l) => (firstPortal[l.id] - new Date(l.created_at).getTime()) / 86400000).filter((d) => d >= 0).sort((a, b) => a - b);
    const avgDaysToPortal = lat.length ? Math.round((lat.reduce((a, b) => a + b, 0) / lat.length) * 10) / 10 : null;
    const medDaysToPortal = lat.length ? Math.round(lat[Math.floor(lat.length / 2)] * 10) / 10 : null;
    const convRatePortal = onPortal ? converted / onPortal : 0;
    const openOnPortal = leads.filter((l) => firstPortal[l.id] != null && l.status !== 'converted' && !LOST.includes(l.status)).length;
    const estDeals = Math.round(openOnPortal * convRatePortal);
    res.json({
      total, bySource, accessSent, onPortal, engaged, converted, lost, openOnPortal, estDeals,
      avgDaysToPortal, medDaysToPortal,
      convRatePortalPct: Math.round(convRatePortal * 1000) / 10,
      sentToPortalPct: accessSent ? Math.round(onPortal / accessSent * 1000) / 10 : 0,
    });
  } catch (err) { next(err); }
});

// POST /api/compounder/ads-analysis — AI analytik nad trychtýřem reklamních kontaktů.
// Vezme funnel + týdenní řadu + ceník a vrátí analýzu: tempo, kdy 1. obchod, predikci.
router.post('/ads-analysis', requireAuth, async (req, res, next) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'AI není nakonfigurováno (chybí ANTHROPIC_API_KEY).' });
    const AD = ['facebook_ads', 'google_ads'];
    const leads = await prisma.compounderLead.findMany({
      where: { source: { in: AD }, is_test: false },
      select: { id: true, source: true, status: true, created_at: true, access_last_sent_at: true, access_sent_count: true },
    });
    const ids = new Set(leads.map((l) => l.id));
    const firstPortal = {};
    if (ids.size) {
      const pv = await prisma.compounderEvent.findMany({ where: { event: 'portal_view' }, select: { props: true, created_at: true }, take: 300000 }).catch(() => []);
      pv.forEach((e) => { const lid = (e.props && e.props.lead_id != null) ? Number(e.props.lead_id) : null; if (lid == null || !ids.has(lid)) return; const t = new Date(e.created_at).getTime(); if (!firstPortal[lid] || t < firstPortal[lid]) firstPortal[lid] = t; });
    }
    const SENT = ['access_sent', 'schuzka', 'schuzka_online', 'qualified', 'dosledovani', 'converted'];
    const ENG = ['dosledovani', 'qualified', 'schuzka', 'schuzka_online']; const LOST = ['nelze_pouzit', 'rejected', 'nezajem'];
    const total = leads.length;
    const accessSent = leads.filter((l) => l.access_last_sent_at != null || (l.access_sent_count || 0) > 0 || SENT.includes(l.status)).length;
    const onPortal = leads.filter((l) => firstPortal[l.id] != null).length;
    const engaged = leads.filter((l) => ENG.includes(l.status)).length;
    const converted = leads.filter((l) => l.status === 'converted').length;
    const lost = leads.filter((l) => LOST.includes(l.status)).length;
    const lat = leads.filter((l) => firstPortal[l.id] != null).map((l) => (firstPortal[l.id] - new Date(l.created_at).getTime()) / 86400000).filter((d) => d >= 0);
    const avgDaysToPortal = lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length * 10) / 10 : null;
    const startTs = leads.reduce((m, l) => Math.min(m, new Date(l.created_at).getTime()), Infinity);
    const hasStart = isFinite(startTs);
    const durationDays = hasStart ? Math.round((Date.now() - startTs) / 86400000) : 0;
    // Týdenní řada (posledních 16 týdnů): nové leady, odeslané přístupy, návštěvy portálu.
    const WEEKS = 16; const now = Date.now();
    const weekKey = (ts) => { const d = new Date(ts); const day = (d.getUTCDay() + 6) % 7; const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)); return mon.toISOString().slice(0, 10); };
    const wk = []; const buckets = {};
    for (let i = WEEKS - 1; i >= 0; i--) { const k = weekKey(now - i * 7 * 86400000); buckets[k] = { week: k, leads: 0, access: 0, portal: 0 }; wk.push(k); }
    leads.forEach((l) => {
      const k = weekKey(new Date(l.created_at).getTime()); if (buckets[k]) buckets[k].leads++;
      if (l.access_last_sent_at) { const ka = weekKey(new Date(l.access_last_sent_at).getTime()); if (buckets[ka]) buckets[ka].access++; }
      if (firstPortal[l.id]) { const kp = weekKey(firstPortal[l.id]); if (buckets[kp]) buckets[kp].portal++; }
    });
    const series = wk.map((k) => buckets[k]);
    const recent = series.slice(-4);
    const avgWeeklyLeads = recent.length ? Math.round(recent.reduce((a, b) => a + b.leads, 0) / recent.length * 10) / 10 : 0;
    const funnel = {
      total, accessSent, onPortal, engaged, converted, lost, avgDaysToPortal,
      startDate: hasStart ? new Date(startTs).toISOString().slice(0, 10) : null, durationDays, avgWeeklyLeads,
      convSentToPortalPct: accessSent ? Math.round(onPortal / accessSent * 1000) / 10 : 0,
      convPortalToDealPct: onPortal ? Math.round(converted / onPortal * 1000) / 10 : 0,
    };
    // Ceník / ekonomika pro AI.
    let pricing = null;
    try {
      const cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT })) || {};
      pricing = { pricelist_eur: cs.pricelist || null, discount: cs.discount || null, locationMonths: cs.locationMonths, locationPriceMode: cs.locationPriceMode, locationRoiPct: cs.locationRoiPct };
    } catch (e) { /* ceník volitelný */ }

    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const model = process.env.COMPOUNDER_LOCATION_MODEL || 'claude-sonnet-4-6';
    const sys = 'Jsi zkušený obchodní analytik. Analyzuješ prodej samoobslužných prádlomatů (Compounder) generovaný z reklamních kontaktů (FB/Google). Dostaneš: trychtýř (celkem kontaktů → odeslán přístup do portálu → byli na portále → aktivní zájem → obchod), časové metriky (od kdy kampaň běží = startDate/durationDays, průměrné tempo přílivu kontaktů za týden), týdenní řadu (leads/access/portal) a ceník strojů (EUR) + slevy. Vyhodnoť konkrétně a realisticky: (1) jak dlouho to běží a jaké je tempo, (2) kde v trychtýři se to nejvíc ztrácí, (3) KDY se dá očekávat první obchod — i když je zatím 0 obchodů, odhadni z počtu lidí na portále, doby kontakt→portál a běžné konverze v tomto byznysu (typicky jednotky % z portálu k podpisu), (4) jaké tempo je potřeba držet (kontaktů/týden, přístupů, návštěv portálu), aby vznikaly obchody, (5) predikci do budoucna (3–6 měsíců) v číslech. Odpověz POUZE platným JSON bez markdownu: {"summary":"<3-5 vět>","first_deal":"<kdy a proč, konkrétně>","required_pace":"<konkrétní tempo v číslech>","prediction":"<3-6 měsíční výhled s čísly>","risks":[{"label":"<krátce>","detail":"<1-2 věty>"}],"actions":["<konkrétní krok>","..."]}. Piš česky, konkrétně, s čísly.';
    const usr = 'Trychtýř + časová osa (JSON):\n' + JSON.stringify(funnel) + '\n\nTýdenní řada (posledních 16 týdnů, leads/access/portal):\n' + JSON.stringify(series) + (pricing ? ('\n\nCeník strojů (EUR) + slevy:\n' + JSON.stringify(pricing)) : '');
    const msg = await client.messages.create({ model, max_tokens: 1500, system: sys, messages: [{ role: 'user', content: usr }] });
    let text = (msg && msg.content && msg.content[0] && msg.content[0].text) || '';
    text = text.replace(/^```(json)?/i, '').replace(/```\s*$/, '').trim();
    let j; try { j = JSON.parse(text); } catch (e) { j = { summary: text.slice(0, 1500), first_deal: '', required_pace: '', prediction: '', risks: [], actions: [] }; }
    res.json({
      ok: true, funnel, series,
      analysis: {
        summary: String(j.summary || '').slice(0, 1500),
        first_deal: String(j.first_deal || '').slice(0, 700),
        required_pace: String(j.required_pace || '').slice(0, 700),
        prediction: String(j.prediction || '').slice(0, 1000),
        risks: Array.isArray(j.risks) ? j.risks.slice(0, 6).map((x) => ({ label: String(x.label || '').slice(0, 80), detail: String(x.detail || '').slice(0, 300) })) : [],
        actions: Array.isArray(j.actions) ? j.actions.slice(0, 8).map((a) => String(a).slice(0, 300)) : [],
      },
    });
  } catch (err) { next(err); }
});

// POST /api/compounder/my-funnel-analysis — AI analýza trychtýře přihlášeného obchodníka.
router.post('/my-funnel-analysis', requireAuth, async (req, res, next) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'AI není nakonfigurováno (chybí ANTHROPIC_API_KEY).' });
    const meId = (req.user && req.user.person) ? req.user.person.id : null;
    if (!meId) return res.status(400).json({ error: 'Chybí obchodník.' });
    const leads = await prisma.compounderLead.findMany({
      where: { owner_person_id: meId, is_test: false },
      select: { id: true, source: true, status: true, created_at: true, access_last_sent_at: true, access_sent_count: true },
    });
    const ids = new Set(leads.map((l) => l.id));
    const firstPortal = {};
    if (ids.size) {
      const pv = await prisma.compounderEvent.findMany({ where: { event: 'portal_view' }, select: { props: true, created_at: true }, take: 300000 }).catch(() => []);
      pv.forEach((e) => { const lid = (e.props && e.props.lead_id != null) ? Number(e.props.lead_id) : null; if (lid == null || !ids.has(lid)) return; const t = new Date(e.created_at).getTime(); if (!firstPortal[lid] || t < firstPortal[lid]) firstPortal[lid] = t; });
    }
    const SENT = ['access_sent', 'schuzka', 'schuzka_online', 'qualified', 'dosledovani', 'converted'];
    const ENG = ['dosledovani', 'qualified', 'schuzka', 'schuzka_online']; const LOST = ['nelze_pouzit', 'rejected', 'nezajem'];
    const total = leads.length;
    const accessSent = leads.filter((l) => l.access_last_sent_at != null || (l.access_sent_count || 0) > 0 || SENT.includes(l.status)).length;
    const onPortal = leads.filter((l) => firstPortal[l.id] != null).length;
    const engaged = leads.filter((l) => ENG.includes(l.status)).length;
    const converted = leads.filter((l) => l.status === 'converted').length;
    const lost = leads.filter((l) => LOST.includes(l.status)).length;
    const lat = leads.filter((l) => firstPortal[l.id] != null).map((l) => (firstPortal[l.id] - new Date(l.created_at).getTime()) / 86400000).filter((d) => d >= 0);
    const avgDaysToPortal = lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length * 10) / 10 : null;
    const startTs = leads.reduce((m, l) => Math.min(m, new Date(l.created_at).getTime()), Infinity);
    const hasStart = isFinite(startTs);
    const durationDays = hasStart ? Math.round((Date.now() - startTs) / 86400000) : 0;
    const WEEKS = 16; const now = Date.now();
    const weekKey = (ts) => { const d = new Date(ts); const day = (d.getUTCDay() + 6) % 7; const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)); return mon.toISOString().slice(0, 10); };
    const wk = []; const buckets = {};
    for (let i = WEEKS - 1; i >= 0; i--) { const k = weekKey(now - i * 7 * 86400000); buckets[k] = { week: k, leads: 0, access: 0, portal: 0 }; wk.push(k); }
    leads.forEach((l) => {
      const k = weekKey(new Date(l.created_at).getTime()); if (buckets[k]) buckets[k].leads++;
      if (l.access_last_sent_at) { const ka = weekKey(new Date(l.access_last_sent_at).getTime()); if (buckets[ka]) buckets[ka].access++; }
      if (firstPortal[l.id]) { const kp = weekKey(firstPortal[l.id]); if (buckets[kp]) buckets[kp].portal++; }
    });
    const series = wk.map((k) => buckets[k]);
    const recent = series.slice(-4);
    const avgWeeklyLeads = recent.length ? Math.round(recent.reduce((a, b) => a + b.leads, 0) / recent.length * 10) / 10 : 0;
    const funnel = {
      total, accessSent, onPortal, engaged, converted, lost, avgDaysToPortal,
      startDate: hasStart ? new Date(startTs).toISOString().slice(0, 10) : null, durationDays, avgWeeklyLeads,
      convSentToPortalPct: accessSent ? Math.round(onPortal / accessSent * 1000) / 10 : 0,
      convPortalToDealPct: onPortal ? Math.round(converted / onPortal * 1000) / 10 : 0,
    };
    let pricing = null;
    try { const cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT })) || {}; pricing = { pricelist_eur: cs.pricelist || null, discount: cs.discount || null }; } catch (e) { /* volitelné */ }

    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const model = process.env.COMPOUNDER_LOCATION_MODEL || 'claude-sonnet-4-6';
    const sys = 'Jsi obchodní kouč jednoho obchodníka, který prodává samoobslužné prádlomaty (Compounder) z přiřazených kontaktů. Dostaneš JEHO trychtýř (celkem kontaktů → odeslán přístup do portálu → byli na portále → aktivní zájem → obchod), časové metriky (od kdy má kontakty, tempo za týden), týdenní řadu a ceník strojů. Vyhodnoť konkrétně a povzbudivě, ale realisticky: jak si vede, kde ztrácí nejvíc kontaktů, KDY se dá čekat jeho první obchod (i při 0 obchodech odhadni z počtu na portále a běžné konverze), jaké tempo má držet (kolik kontaktovat, kolik přístupů poslat týdně) a krátkou predikci na 1–3 měsíce. Odpověz POUZE platným JSON bez markdownu: {"summary":"<2-4 věty>","first_deal":"<kdy a proč>","required_pace":"<konkrétní tempo>","prediction":"<1-3 měs výhled>","actions":["<konkrétní krok>","..."]}. Piš česky, přímo obchodníkovi (tykej), konkrétně.';
    const usr = 'Můj trychtýř + časová osa (JSON):\n' + JSON.stringify(funnel) + '\n\nTýdenní řada (leads/access/portal):\n' + JSON.stringify(series) + (pricing ? ('\n\nCeník strojů (EUR):\n' + JSON.stringify(pricing)) : '');
    const msg = await client.messages.create({ model, max_tokens: 1200, system: sys, messages: [{ role: 'user', content: usr }] });
    let text = (msg && msg.content && msg.content[0] && msg.content[0].text) || '';
    text = text.replace(/^```(json)?/i, '').replace(/```\s*$/, '').trim();
    let j; try { j = JSON.parse(text); } catch (e) { j = { summary: text.slice(0, 1200), first_deal: '', required_pace: '', prediction: '', actions: [] }; }
    res.json({
      ok: true, funnel, series,
      analysis: {
        summary: String(j.summary || '').slice(0, 1200),
        first_deal: String(j.first_deal || '').slice(0, 600),
        required_pace: String(j.required_pace || '').slice(0, 600),
        prediction: String(j.prediction || '').slice(0, 800),
        actions: Array.isArray(j.actions) ? j.actions.slice(0, 8).map((a) => String(a).slice(0, 300)) : [],
      },
    });
  } catch (err) {
    try { const { humanizeAiError, isCreditError } = require('../services/anthropic-retry'); return res.status(isCreditError(err) ? 402 : 502).json({ error: humanizeAiError(err), ai_error: true }); }
    catch (_) { next(err); }
  }
});

// ─── SIS API proxy: hodnota lokalit prádlomatů (kiosk-values) ──────────────
// Modul Compounding (tab v Prodejních objednávkách) potřebuje obraty a hodnoty
// lokalit z externího SIS API. Klíč DRŽÍME NA SERVERU (X-API-Key) — do frontendu
// posíláme jen data, nikdy klíč. Krátká in-memory cache šetří volání SIS.
//
// GET /api/compounder/kiosk-values
//   → { generatedAt, period, yearFrom, valueCurrency, kiosks:[...], summary:{...} }
let _kioskCache = { at: 0, data: null };
const KIOSK_CACHE_MS = 60 * 1000; // 60 s

router.get('/kiosk-values', requireAuth, async (req, res, next) => {
  try {
    const apiKey = process.env.SIS_KIOSK_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        error: 'SIS API není nakonfigurováno',
        detail: 'Chybí SIS_KIOSK_API_KEY v prostředí serveru.',
      });
    }
    const apiUrl = process.env.SIS_KIOSK_API_URL
      || 'https://sis-test.infinitygrid.cloud/api/public/kiosk-values';

    // Cache (obejít přes ?fresh=1)
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    if (!fresh && _kioskCache.data && (Date.now() - _kioskCache.at) < KIOSK_CACHE_MS) {
      return res.json({ ..._kioskCache.data, cached: true });
    }

    // Volání SIS s timeoutem, ať nám nevisí request donekonečna.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    let sisRes;
    try {
      sisRes = await fetch(apiUrl, {
        headers: { 'X-API-Key': apiKey, 'Accept': 'application/json' },
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timeout);
      const aborted = e && e.name === 'AbortError';
      return res.status(502).json({
        error: aborted ? 'SIS API neodpovědělo včas' : 'Nepodařilo se spojit se SIS API',
        detail: String(e && e.message || e),
      });
    }
    clearTimeout(timeout);

    if (sisRes.status === 401) {
      return res.status(502).json({ error: 'SIS API: chybí nebo neplatný klíč (401)' });
    }
    if (sisRes.status === 403) {
      return res.status(502).json({ error: 'SIS API: špatný klíč (403)' });
    }
    if (!sisRes.ok) {
      return res.status(502).json({ error: 'SIS API vrátilo chybu ' + sisRes.status });
    }

    let payload;
    try {
      payload = await sisRes.json();
    } catch (e) {
      return res.status(502).json({ error: 'SIS API: neplatná JSON odpověď', detail: String(e.message || e) });
    }

    const kiosks = Array.isArray(payload.kiosks) ? payload.kiosks : [];
    // SIS vrací jen stroje, které už mají lokalitu/transakce. Doplníme všechny další stroje, které HolyOS zná
    // (ručně přidané, nájemní smlouvy, nastavení lokalit) — označené `manual`, s nulovými hodnotami.
    try { (await _extraKiosks(kiosks)).forEach((k) => kiosks.push(k)); } catch (e) { console.warn('[kiosk-values] doplnění strojů mimo SIS:', e.message); }
    // Souhrn: hodnota lokalit (kioskValue) je vždy v CZK (viz valueCurrency).
    // Obraty jsou v měně kiosku, takže je do jednoho čísla neslučujeme.
    const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : 0;
    const summary = {
      kioskCount: kiosks.length,
      inIncubator: kiosks.filter((k) => k.inIncubator).length,
      totalKioskValue: kiosks.reduce((s, k) => s + num(k.kioskValue), 0), // CZK
      totalTransactions: kiosks.reduce((s, k) => s + num(k.transactions), 0),
      valueCurrency: payload.valueCurrency || 'CZK',
    };

    const out = {
      generatedAt: payload.generatedAt || null,
      period: payload.period || null,
      yearFrom: payload.yearFrom || null,
      valueCurrency: payload.valueCurrency || 'CZK',
      kiosks,
      summary,
      cached: false,
    };
    _kioskCache = { at: Date.now(), data: out };
    _kioskSnapshotSave(kiosks); // best-effort trvalý fallback pro výpadky SIS
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// ─── Stroje mimo výstup SIS (nové, bez transakcí) ─────────────────────────
const MANUAL_KIOSKS_KEY = 'compounding.manual_kiosks'; // [{ code, label, companyName, currency }]
async function _manualKiosks() { const v = await getSetting(MANUAL_KIOSKS_KEY, { type: 'json', defaultValue: [] }).catch(() => []); return Array.isArray(v) ? v : []; }
async function _extraKiosks(sisKiosks) {
  const have = new Set((sisKiosks || []).map((k) => String(k.code || '').toUpperCase()));
  const map = {};
  const add = (code, o) => { const c = String(code || '').trim().toUpperCase(); if (!c || have.has(c)) return; map[c] = Object.assign(map[c] || { code: c, label: '', companyName: '', currency: /PL$/.test(c) ? 'PLN' : /IE$/.test(c) ? 'EUR' : 'CZK' }, Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v))); };
  const rc = await prisma.kioskRentContract.findMany({ select: { kiosk_code: true, customer_name: true, currency: true } }).catch(() => []);
  rc.forEach((c) => add(c.kiosk_code, { currency: c.currency }));
  const cfg = await getSetting('compounding.kiosks', { type: 'json', defaultValue: {} }).catch(() => ({}));
  Object.keys(cfg || {}).forEach((c) => add(c, { label: cfg[c] && cfg[c].label }));
  (await _manualKiosks()).forEach((m) => add(m.code, { label: m.label, companyName: m.companyName, currency: m.currency }));
  return Object.values(map).map((k) => Object.assign({ avgTop3: 0, transactions: 0, kioskValue: 0, inIncubator: true, manual: true }, k, { label: k.label || k.code }));
}
// GET /compounding-manual-kiosks — ručně přidané stroje · POST { code, label, companyName, currency } · DELETE /:code
router.get('/compounding-manual-kiosks', requireAuth, async (req, res, next) => { try { res.json(await _manualKiosks()); } catch (e) { next(e); } });
router.post('/compounding-manual-kiosks', requireAuth, async (req, res, next) => {
  try {
    const b = req.body || {}; const code = String(b.code || '').trim().toUpperCase().slice(0, 40);
    if (!/^[A-Z0-9_-]{2,40}$/.test(code)) return res.status(400).json({ error: 'Zadej kód stroje (např. 00026CZ).' });
    const cur = String(b.currency || 'CZK').toUpperCase().slice(0, 3);
    const list = (await _manualKiosks()).filter((m) => String(m.code).toUpperCase() !== code);
    list.push({ code, label: String(b.label || '').trim().slice(0, 200), companyName: String(b.companyName || '').trim().slice(0, 200), currency: /^[A-Z]{3}$/.test(cur) ? cur : 'CZK' });
    await setSetting(MANUAL_KIOSKS_KEY, list, { type: 'json', description: 'Compounding — stroje doplněné ručně (SIS je zatím nevrací)', scope: 'compounding', userId: req.user && req.user.id });
    _kioskCache = { at: 0, data: null };
    res.status(201).json(list);
  } catch (e) { next(e); }
});
router.delete('/compounding-manual-kiosks/:code', requireAuth, async (req, res, next) => {
  try {
    const code = String(req.params.code || '').toUpperCase();
    const list = (await _manualKiosks()).filter((m) => String(m.code).toUpperCase() !== code);
    await setSetting(MANUAL_KIOSKS_KEY, list, { type: 'json', description: 'Compounding — stroje doplněné ručně (SIS je zatím nevrací)', scope: 'compounding', userId: req.user && req.user.id });
    _kioskCache = { at: 0, data: null };
    res.json(list);
  } catch (e) { next(e); }
});

// ─── SIS API proxy: transakce lokality (kiosk-transactions) ────────────────
// Detail stroje v tabu Compounding: poslední transakce kiosku (pračky/sušičky,
// částky, platby). Klíč opět DRŽÍME NA SERVERU, frontend dostává jen data.
//
// GET /api/compounder/kiosk-transactions/:code?limit=20&offset=0
//   → { generatedAt, code, total, limit, offset, transactions:[...] }
router.get('/kiosk-transactions/:code', requireAuth, async (req, res, next) => {
  try {
    const apiKey = process.env.SIS_KIOSK_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        error: 'SIS API není nakonfigurováno',
        detail: 'Chybí SIS_KIOSK_API_KEY v prostředí serveru.',
      });
    }
    const code = String(req.params.code || '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(code)) {
      return res.status(400).json({ error: 'Neplatný kód kiosku' });
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    // URL odvodíme z SIS_KIOSK_API_URL (…/kiosk-values → …/kiosk-transactions),
    // případně jde přenastavit vlastní proměnnou SIS_KIOSK_TX_API_URL.
    const baseUrl = process.env.SIS_KIOSK_TX_API_URL
      || (process.env.SIS_KIOSK_API_URL
        ? process.env.SIS_KIOSK_API_URL.replace(/kiosk-values\/?$/, 'kiosk-transactions')
        : 'https://sis-test.infinitygrid.cloud/api/public/kiosk-transactions');
    const apiUrl = baseUrl.replace(/\/$/, '') + '/' + encodeURIComponent(code)
      + '?limit=' + limit + '&offset=' + offset;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    let sisRes;
    try {
      sisRes = await fetch(apiUrl, {
        headers: { 'X-API-Key': apiKey, 'Accept': 'application/json' },
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timeout);
      const aborted = e && e.name === 'AbortError';
      return res.status(502).json({
        error: aborted ? 'SIS API neodpovědělo včas' : 'Nepodařilo se spojit se SIS API',
        detail: String(e && e.message || e),
      });
    }
    clearTimeout(timeout);

    if (sisRes.status === 401 || sisRes.status === 403) {
      return res.status(502).json({ error: 'SIS API: chybí nebo neplatný klíč (' + sisRes.status + ')' });
    }
    if (sisRes.status === 404) {
      return res.status(404).json({ error: 'Kiosek "' + code + '" nebyl v SIS nalezen' });
    }
    if (!sisRes.ok) {
      return res.status(502).json({ error: 'SIS API vrátilo chybu ' + sisRes.status });
    }

    let payload;
    try {
      payload = await sisRes.json();
    } catch (e) {
      return res.status(502).json({ error: 'SIS API: neplatná JSON odpověď', detail: String(e.message || e) });
    }
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

// ─── SIS: tržby lokality po obdobích (den/týden/měsíc/rok) ──────────────────
// Sečte částky transakcí ze SIS do košů podle data. Transakce bereme stránkovaně
// (řazené od nejnovějších); končíme, když je celá stránka starší než rok, nebo
// při stropu stránek. Krátká cache per kód.
let _revCache = {};
const REV_CACHE_MS = 5 * 60 * 1000;

// Sdílený výpočet tržeb kiosku (interní i portálový endpoint). Vrací data objekt.
// Vyhodí Error('SIS_NOT_CONFIGURED') / Error('BAD_CODE') když je vstup špatný.
async function _computeKioskRevenue(code, fresh) {
  const apiKey = process.env.SIS_KIOSK_API_KEY;
  if (!apiKey) { const e = new Error('SIS_NOT_CONFIGURED'); e.code = 'SIS_NOT_CONFIGURED'; throw e; }
  code = String(code || '').trim();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(code)) { const e = new Error('BAD_CODE'); e.code = 'BAD_CODE'; throw e; }
  const cc = _revCache[code];
  if (cc && (Date.now() - cc.at) < REV_CACHE_MS && !fresh) return { ...cc.data, cached: true };
  const baseUrl = (process.env.SIS_KIOSK_TX_API_URL
    || (process.env.SIS_KIOSK_API_URL ? process.env.SIS_KIOSK_API_URL.replace(/kiosk-values\/?$/, 'kiosk-transactions') : 'https://sis-test.infinitygrid.cloud/api/public/kiosk-transactions')).replace(/\/$/, '');
  const now = Date.now();
  const nowD = new Date(now);
  const CZ_MONTHS = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];
  const startToday = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate()).getTime();
  const dow = (nowD.getDay() + 6) % 7;
  const startThisWeek = startToday - dow * 86400000;
  const startPrevWeek = startThisWeek - 7 * 86400000;
  const startThisMonth = new Date(nowD.getFullYear(), nowD.getMonth(), 1).getTime();
  const startPrevMonth = new Date(nowD.getFullYear(), nowD.getMonth() - 1, 1).getTime();
  const yearRoll = now - 365 * 86400000;
  const year2Roll = now - 730 * 86400000;
  const chartCut = new Date(nowD.getFullYear(), nowD.getMonth() - 23, 1).getTime();
  const day30 = now - 30 * 86400000;
  const sums = { day: 0, thisWeek: 0, prevWeek: 0, thisMonth: 0, prevMonth: 0, year: 0, year2: 0 };
  const daily = {}, monthly = {};
  let currency = null, count = 0, offset = 0, pages = 0, complete = false, total = 0;
  while (pages < 200) {
    if (Date.now() - now > 18000) break; // časový rozpočet — ať request neběží donekonečna
    const url = baseUrl + '/' + encodeURIComponent(code) + '?limit=200&offset=' + offset;
    const controller = new AbortController();
    const to = setTimeout(() => controller.abort(), 12000);
    let sisRes;
    try { sisRes = await fetch(url, { headers: { 'X-API-Key': apiKey, 'Accept': 'application/json' }, signal: controller.signal }); }
    catch (e) { clearTimeout(to); break; }
    clearTimeout(to);
    if (!sisRes.ok) break;
    const payload = await sisRes.json().catch(() => ({}));
    const txs = Array.isArray(payload.transactions) ? payload.transactions : [];
    if (typeof payload.total === 'number') total = payload.total;
    if (!txs.length) { complete = true; break; }
    let allOlder = true;
    for (const t of txs) {
      const ts = t.datetime ? new Date(t.datetime).getTime() : 0;
      const inRange = ts && ts >= chartCut;
      if (inRange) allOlder = false;
      if (String(t.status) !== 'Successful') continue;
      const amt = Number(t.amount) || 0;
      if (!currency && t.currency) currency = t.currency;
      if (!ts) continue;
      if (ts >= startToday) sums.day += amt;
      if (ts >= startThisWeek) sums.thisWeek += amt;
      if (ts >= startPrevWeek && ts < startThisWeek) sums.prevWeek += amt;
      if (ts >= startThisMonth) sums.thisMonth += amt;
      if (ts >= startPrevMonth && ts < startThisMonth) sums.prevMonth += amt;
      if (ts >= yearRoll) { sums.year += amt; count++; }
      if (ts >= year2Roll) sums.year2 += amt;
      if (inRange) {
        const dO = new Date(ts);
        const ym = dO.getFullYear() + '-' + String(dO.getMonth() + 1).padStart(2, '0');
        monthly[ym] = (monthly[ym] || 0) + amt;
        if (ts >= day30) { const dk = ym + '-' + String(dO.getDate()).padStart(2, '0'); daily[dk] = (daily[dk] || 0) + amt; }
      }
    }
    offset += txs.length; pages++;
    if (allOlder) { complete = true; break; }
    if (total && offset >= total) { complete = true; break; }
  }
  const monthsArr = [];
  for (let i = 11; i >= 0; i--) { const dt = new Date(now); dt.setDate(1); dt.setMonth(dt.getMonth() - i); const ym = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0'); monthsArr.push({ label: (dt.getMonth() + 1) + '/' + String(dt.getFullYear()).slice(2), amount: Math.round(monthly[ym] || 0) }); }
  const monthsArr24 = [];
  for (let i = 23; i >= 0; i--) { const dt = new Date(now); dt.setDate(1); dt.setMonth(dt.getMonth() - i); const ym = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0'); monthsArr24.push({ label: (dt.getMonth() + 1) + '/' + String(dt.getFullYear()).slice(2), amount: Math.round(monthly[ym] || 0) }); }
  const daysArr = [];
  for (let i = 29; i >= 0; i--) { const dt = new Date(now - i * 86400000); const dk = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0'); daysArr.push({ label: dt.getDate() + '.' + (dt.getMonth() + 1) + '.', amount: Math.round(daily[dk] || 0) }); }
  const data = { code, currency: currency || 'CZK', day: sums.day, thisWeek: sums.thisWeek, prevWeek: sums.prevWeek, thisMonth: sums.thisMonth, prevMonth: sums.prevMonth, year: sums.year, year2: sums.year2, thisMonthName: CZ_MONTHS[nowD.getMonth()], prevMonthName: CZ_MONTHS[new Date(startPrevMonth).getMonth()], txCount: count, complete, monthly: monthsArr, monthly24: monthsArr24, daily: daysArr, generatedAt: new Date().toISOString() };
  _revCache[code] = { at: Date.now(), data };
  return data;
}

router.get('/kiosk-revenue/:code', requireAuth, async (req, res, next) => {
  try {
    const data = await _computeKioskRevenue(req.params.code, req.query.fresh === '1');
    return res.json(data);
  } catch (err) {
    if (err.code === 'SIS_NOT_CONFIGURED') return res.status(503).json({ error: 'SIS API není nakonfigurováno' });
    if (err.code === 'BAD_CODE') return res.status(400).json({ error: 'Neplatný kód kiosku' });
    return next(err);
  }
});


// ─── SIS: jednotlivé transakce daného období (drill-down z karty tržeb) ──────
// GET /api/compounder/kiosk-revenue/:code/transactions?period=day|thisWeek|prevWeek|thisMonth|prevMonth|year
//   → { code, period, currency, start, end, count, successfulSum, complete, transactions:[...] }
// Sdílený výpočet transakcí daného období (interní i portálový endpoint).
async function _computeKioskPeriodTx(code, period) {
  const apiKey = process.env.SIS_KIOSK_API_KEY;
  if (!apiKey) { const e = new Error('SIS_NOT_CONFIGURED'); e.code = 'SIS_NOT_CONFIGURED'; throw e; }
  code = String(code || '').trim();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(code)) { const e = new Error('BAD_CODE'); e.code = 'BAD_CODE'; throw e; }
  period = String(period || 'thisWeek');
  const now = Date.now();
  const nowD = new Date(now);
  const startToday = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate()).getTime();
  const dow = (nowD.getDay() + 6) % 7;
  const startThisWeek = startToday - dow * 86400000;
  const startPrevWeek = startThisWeek - 7 * 86400000;
  const startThisMonth = new Date(nowD.getFullYear(), nowD.getMonth(), 1).getTime();
  const startPrevMonth = new Date(nowD.getFullYear(), nowD.getMonth() - 1, 1).getTime();
  const yearRoll = now - 365 * 86400000;
  // Hranice ve stejném rámci jako časy transakcí (SIS vrací lokální čas bez zóny).
  // Nepoužíváme reálné „teď" jako horní mez — kvůli TZ serveru by to ořízlo dnešní
  // transakce. Bereme přirozený konec dne/týdne/měsíce.
  const startTomorrow = startToday + 86400000;
  const startNextWeek = startThisWeek + 7 * 86400000;
  const startNextMonth = new Date(nowD.getFullYear(), nowD.getMonth() + 1, 1).getTime();
  const RANGES = {
    day: [startToday, startTomorrow],
    thisWeek: [startThisWeek, startNextWeek],
    prevWeek: [startPrevWeek, startThisWeek],
    thisMonth: [startThisMonth, startNextMonth],
    prevMonth: [startPrevMonth, startThisMonth],
    year: [yearRoll, startTomorrow],
    year2: [now - 730 * 86400000, startTomorrow],
  };
  const range = RANGES[period];
  if (!range) { const e = new Error('BAD_PERIOD'); e.code = 'BAD_PERIOD'; throw e; }
  const [start, end] = range;
  const baseUrl = (process.env.SIS_KIOSK_TX_API_URL
    || (process.env.SIS_KIOSK_API_URL ? process.env.SIS_KIOSK_API_URL.replace(/kiosk-values\/?$/, 'kiosk-transactions') : 'https://sis-test.infinitygrid.cloud/api/public/kiosk-transactions')).replace(/\/$/, '');
  let currency = null, offset = 0, pages = 0, total = 0, complete = false, successfulSum = 0;
  const out = [];
  const CAP = 20000;
  while (pages < 400) {
    if (Date.now() - now > 18000) break; // časový rozpočet
    const url = baseUrl + '/' + encodeURIComponent(code) + '?limit=200&offset=' + offset;
    const controller = new AbortController();
    const to = setTimeout(() => controller.abort(), 12000);
    let sisRes;
    try { sisRes = await fetch(url, { headers: { 'X-API-Key': apiKey, 'Accept': 'application/json' }, signal: controller.signal }); }
    catch (e) { clearTimeout(to); break; }
    clearTimeout(to);
    if (!sisRes.ok) break;
    const payload = await sisRes.json().catch(() => ({}));
    const txs = Array.isArray(payload.transactions) ? payload.transactions : [];
    if (typeof payload.total === 'number') total = payload.total;
    if (!txs.length) { complete = true; break; }
    let allOlder = true;
    for (const t of txs) {
      const ts = t.datetime ? new Date(t.datetime).getTime() : 0;
      if (!ts) continue;
      if (ts >= start) allOlder = false;
      if (ts >= start && ts < end) {
        if (!currency && t.currency) currency = t.currency;
        if (String(t.status) === 'Successful') successfulSum += (Number(t.amount) || 0);
        if (out.length < CAP) out.push(t);
      }
    }
    offset += txs.length; pages++;
    if (allOlder) { complete = true; break; }
    if (total && offset >= total) { complete = true; break; }
  }
  out.sort((a, b) => new Date(b.datetime).getTime() - new Date(a.datetime).getTime());
  return {
    code, period, currency: currency || 'CZK', start, end,
    count: out.length, successfulSum, complete,
    truncated: out.length >= CAP,
    transactions: out, generatedAt: new Date().toISOString(),
  };
}

function _sisErrToHttp(err, res, next) {
  if (err.code === 'SIS_NOT_CONFIGURED') return res.status(503).json({ error: 'SIS API není nakonfigurováno' });
  if (err.code === 'BAD_CODE') return res.status(400).json({ error: 'Neplatný kód kiosku' });
  if (err.code === 'BAD_PERIOD') return res.status(400).json({ error: 'Neplatné období' });
  return next(err);
}

router.get('/kiosk-revenue/:code/transactions', requireAuth, async (req, res, next) => {
  try {
    const data = await _computeKioskPeriodTx(req.params.code, req.query.period);
    res.json(data);
  } catch (err) { _sisErrToHttp(err, res, next); }
});

// ─── SIS: adresa/měna lokality podle kódu kiosku ────────────────────────────
// Bere z cache kiosk-values; když je prošlá, načte čerstvě ze SIS (klíč na serveru).
async function _sisKiosks() {
  if (_kioskCache.data && (Date.now() - _kioskCache.at) < KIOSK_CACHE_MS && Array.isArray(_kioskCache.data.kiosks)) {
    return _kioskCache.data.kiosks;
  }
  const apiKey = process.env.SIS_KIOSK_API_KEY;
  const stale = (_kioskCache.data && Array.isArray(_kioskCache.data.kiosks)) ? _kioskCache.data.kiosks : [];
  if (!apiKey) return stale;
  const apiUrl = process.env.SIS_KIOSK_API_URL
    || 'https://sis-test.infinitygrid.cloud/api/public/kiosk-values';
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const r = await fetch(apiUrl, { headers: { 'X-API-Key': apiKey, 'Accept': 'application/json' }, signal: controller.signal });
    clearTimeout(timeout);
    if (!r.ok) return stale;
    const payload = await r.json();
    return Array.isArray(payload.kiosks) ? payload.kiosks : stale;
  } catch (e) { return stale; }
}
// → { label, currency } lokality; prázdné label = kiosek v SIS nenalezen.
async function _sisKioskInfo(code) {
  try {
    const ks = await _sisKiosks();
    const kk = ks.find((k) => k.code === code);
    return {
      label: (kk && kk.label) ? String(kk.label) : '',
      currency: (kk && kk.currency) ? String(kk.currency).toUpperCase() : 'CZK',
    };
  } catch (e) { return { label: '', currency: 'CZK' }; }
}

// ─── Nastavení modulu Compounding (ceník V2/V3/V4 + cena lokality) ─────────
// Uloženo jako jeden JSON AppSetting (klíč 'compounding.settings'), sdílené pro
// všechny uživatele. Ceny ceníku se zadávají v EUR bez DPH (CZK se dopočítá
// kurzem na frontendu). locationMonths = násobitel pro cenu lokality
// (cena lokality = Ø top 3 × locationMonths).
const COMPOUNDING_SETTINGS_KEY = 'compounding.settings';
const COMPOUNDING_SETTINGS_DEFAULT = {
  pricelist: { v2: { eur: null }, v3: { eur: null }, v4: { eur: null } },
  locationMonths: 12,
  servicePct: 15,
  energyPct: 9.5,
  locationPriceMode: 'months',
  locationRoiPct: 25,
  buybackPct: 65,
  buybackYears: 5,
  reservationFeePerDayCzk: 20000,
  reservationHoldHours: 1,
  reservationSignDays: 1,
  reservationPayDays: 1,
  reservationReblockDays: 2,
  defaultCurrency: 'CZK',
  externalCommissionPct: 10,
  externalCommissionMachinePct: 5,
  externalCommissionLocationPct: 12,
  externalMarkupPct: 20,
  // Sleva: zvlášť na vstupní cenu prádlomatu (V2/V3/V4) a na cenu lokality.
  // validDays = počet dní platnosti od vytvoření přístupu leada do portálu.
  discount: { enabledForAll: false, machinePct: { v2: 0, v3: 0, v4: 0 }, locationPct: 0, validDays: 7 },
};

const compoundingSettingsSchema = z.object({
  pricelist: z.object({
    v2: z.object({ eur: z.number().nonnegative().nullable() }),
    v3: z.object({ eur: z.number().nonnegative().nullable() }),
    v4: z.object({ eur: z.number().nonnegative().nullable() }),
  }),
  locationMonths: z.number().int().min(1).max(600),
  servicePct: z.number().min(0).max(100).optional(),
  energyPct: z.number().min(0).max(100).optional(),
  locationPriceMode: z.enum(['months', 'roi']).optional(),
  locationRoiPct: z.number().min(1).max(100).optional(),
  buybackPct: z.number().min(0).max(100).optional(),
  buybackYears: z.number().min(1).max(50).optional(),
  reservationFeePerDayCzk: z.number().int().min(0).max(10000000).optional(),
  reservationHoldHours: z.number().min(0).max(720).optional(),
  reservationSignDays: z.number().int().min(0).max(365).optional(),
  reservationPayDays: z.number().int().min(0).max(365).optional(),
  reservationReblockDays: z.number().int().min(0).max(365).optional(),
  defaultCurrency: z.enum(['CZK', 'EUR']).optional(),
  externalCommissionPct: z.number().min(0).max(100).optional(),
  externalCommissionMachinePct: z.number().min(0).max(100).optional(),
  externalCommissionLocationPct: z.number().min(0).max(100).optional(),
  externalMarkupPct: z.number().min(0).max(1000).optional(),
  discount: z.object({
    enabledForAll: z.boolean().optional(),
    machinePct: z.object({ v2: z.number().min(0).max(100), v3: z.number().min(0).max(100), v4: z.number().min(0).max(100) }).partial().optional(),
    locationPct: z.number().min(0).max(100).optional(),
    validDays: z.number().int().min(0).max(3650).optional(),
  }).optional(),
  versionPhotos: z.object({ v2: z.string().max(600).nullable().optional(), v3: z.string().max(600).nullable().optional(), v4: z.string().max(600).nullable().optional() }).optional(),
});

// GET /api/compounder/compounding-settings
router.get('/compounding-settings', requireAuth, async (req, res, next) => {
  try {
    const val = await getSetting(COMPOUNDING_SETTINGS_KEY, {
      type: 'json',
      defaultValue: COMPOUNDING_SETTINGS_DEFAULT,
    });
    // Sloučení s defaultem — kdyby v uložené hodnotě chyběl nějaký klíč.
    const merged = {
      pricelist: {
        v2: { eur: (val && val.pricelist && val.pricelist.v2 && val.pricelist.v2.eur != null) ? val.pricelist.v2.eur : null },
        v3: { eur: (val && val.pricelist && val.pricelist.v3 && val.pricelist.v3.eur != null) ? val.pricelist.v3.eur : null },
        v4: { eur: (val && val.pricelist && val.pricelist.v4 && val.pricelist.v4.eur != null) ? val.pricelist.v4.eur : null },
      },
      locationMonths: (val && Number.isFinite(val.locationMonths)) ? val.locationMonths : 12,
      servicePct: (val && Number.isFinite(val.servicePct)) ? val.servicePct : 15,
      energyPct: (val && Number.isFinite(val.energyPct)) ? val.energyPct : 9.5,
      locationPriceMode: (val && (val.locationPriceMode === 'roi' || val.locationPriceMode === 'months')) ? val.locationPriceMode : 'months',
      locationRoiPct: (val && Number.isFinite(val.locationRoiPct)) ? val.locationRoiPct : 25,
      buybackPct: (val && Number.isFinite(val.buybackPct)) ? val.buybackPct : 65,
      buybackYears: (val && Number.isFinite(val.buybackYears)) ? val.buybackYears : 5,
      reservationFeePerDayCzk: (val && Number.isFinite(val.reservationFeePerDayCzk)) ? val.reservationFeePerDayCzk : 20000,
      reservationHoldHours: (val && Number.isFinite(val.reservationHoldHours)) ? val.reservationHoldHours : 1,
      reservationSignDays: (val && Number.isFinite(val.reservationSignDays)) ? val.reservationSignDays : 1,
      reservationPayDays: (val && Number.isFinite(val.reservationPayDays)) ? val.reservationPayDays : 1,
      reservationReblockDays: (val && Number.isFinite(val.reservationReblockDays)) ? val.reservationReblockDays : 2,
      defaultCurrency: (val && (val.defaultCurrency === 'EUR' || val.defaultCurrency === 'CZK')) ? val.defaultCurrency : 'CZK',
      externalCommissionPct: (val && Number.isFinite(val.externalCommissionPct)) ? val.externalCommissionPct : 10,
      externalCommissionMachinePct: (val && Number.isFinite(val.externalCommissionMachinePct)) ? val.externalCommissionMachinePct : 5,
      externalCommissionLocationPct: (val && Number.isFinite(val.externalCommissionLocationPct)) ? val.externalCommissionLocationPct : 12,
      externalMarkupPct: (val && Number.isFinite(val.externalMarkupPct)) ? val.externalMarkupPct : 20,
      discount: (function(){
        var d = (val && val.discount && typeof val.discount === 'object') ? val.discount : {};
        var m = (d.machinePct && typeof d.machinePct === 'object') ? d.machinePct : {};
        return {
          enabledForAll: !!d.enabledForAll,
          machinePct: {
            v2: Number.isFinite(m.v2) ? m.v2 : 0,
            v3: Number.isFinite(m.v3) ? m.v3 : 0,
            v4: Number.isFinite(m.v4) ? m.v4 : 0,
          },
          locationPct: Number.isFinite(d.locationPct) ? d.locationPct : 0,
          validDays: Number.isFinite(d.validDays) ? d.validDays : 7,
        };
      })(),
      versionPhotos: (val && val.versionPhotos && typeof val.versionPhotos === 'object') ? val.versionPhotos : {},
    };
    res.json(merged);
  } catch (err) {
    next(err);
  }
});

// PUT /api/compounder/compounding-settings
router.put('/compounding-settings', requireAuth, async (req, res, next) => {
  try {
    const parsed = compoundingSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Neplatná data nastavení', detail: parsed.error.flatten() });
    }
    const _data = parsed.data;
    if (_data.versionPhotos === undefined) { const _ex = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: {} }); if (_ex && _ex.versionPhotos) _data.versionPhotos = _ex.versionPhotos; }
    await setSetting(COMPOUNDING_SETTINGS_KEY, _data, {
      type: 'json',
      scope: 'compounding',
      description: 'Compounding — ceník V2/V3/V4 (EUR bez DPH) + počet měsíců pro cenu lokality',
      userId: req.user && req.user.id,
    });
    res.json({ ok: true, settings: _data });
  } catch (err) {
    next(err);
  }
});

// ─── Sleva per-lead ─────────────────────────────────────────────────────────
// "Vytvoření přístupu do portálu" = 1. odeslání přihlašovacího odkazu, jinak vznik leada.
function leadDiscountStart(lead) {
  return (lead && (lead.access_last_sent_at || lead.created_at)) || null;
}
// Vrátí efektivní slevu pro leada podle globálního nastavení + per-lead override.
function effectiveDiscount(lead, cs) {
  const disc = (cs && cs.discount) || {};
  const validDays = Number.isFinite(disc.validDays) ? disc.validDays : 7;
  const mp = disc.machinePct || {};
  const machinePct = { v2: Number(mp.v2) || 0, v3: Number(mp.v3) || 0, v4: Number(mp.v4) || 0 };
  const locationPct = Number(disc.locationPct) || 0;
  const hasAny = machinePct.v2 > 0 || machinePct.v3 > 0 || machinePct.v4 > 0 || locationPct > 0;
  const now = Date.now();
  let active = false, endsAt = null, mode = 'auto';
  const enabledForAll = !!disc.enabledForAll;
  if (lead && lead.discount_disabled) { mode = 'off'; active = false; endsAt = null; }
  else if (lead && lead.discount_permanent) { mode = 'permanent'; active = true; endsAt = null; }
  else if (lead && lead.discount_until) {
    // Individuální prodloužení (má přednost i když globálně vypnuto).
    const endMs = new Date(lead.discount_until).getTime();
    endsAt = new Date(endMs); active = now <= endMs; mode = 'extended';
  } else if (enabledForAll) {
    // Automaticky pro všechny leady — od vytvoření přístupu do portálu + platnost dní.
    const start = leadDiscountStart(lead);
    const autoEnd = start ? (new Date(start).getTime() + validDays * 86400000) : null;
    endsAt = autoEnd ? new Date(autoEnd) : null;
    active = autoEnd != null ? (now <= autoEnd) : false;
    mode = 'auto';
  } else {
    // Globálně vypnuto a lead nemá individuální slevu → žádná sleva.
    mode = 'off-default'; active = false; endsAt = null;
  }
  if (!hasAny) active = false; // žádná sleva nenastavena v Compounding
  return { active, mode, endsAt, machinePct, locationPct, validDays };
}

// POST /api/compounder/leads/:id/discount { action: extend|permanent|off|auto, days? }
router.post('/leads/:id(\\d+)/discount', requireAuth, async (req, res, next) => {
  try {
    // Oprávnění: admin/super-admin vždy; obchodník jen s právem can_give_discount.
    const _adm = req.user && (req.user.isSuperAdmin || req.user.role === 'admin');
    const _canDisc = req.user && req.user.person && req.user.person.can_give_discount;
    if (!_adm && !_canDisc) return res.status(403).json({ error: 'Nemáš oprávnění dávat slevu.' });
    const id = parseInt(req.params.id, 10);
    const action = String((req.body && req.body.action) || '');
    const sel = { id: true, discount_until: true, discount_permanent: true, discount_disabled: true, access_last_sent_at: true, created_at: true, status: true };
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: sel });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    const cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT })) || {};
    const data = {};
    if (action === 'permanent') { data.discount_permanent = true; data.discount_disabled = false; data.discount_until = null; }
    else if (action === 'off') { data.discount_disabled = true; data.discount_permanent = false; }
    else if (action === 'auto') { data.discount_disabled = false; data.discount_permanent = false; data.discount_until = null; }
    else if (action === 'extend') {
      const raw = Number(req.body && req.body.days);
      const days = (Number.isFinite(raw) && raw > 0) ? Math.min(3650, Math.floor(raw)) : 7;
      const eff = effectiveDiscount(lead, cs);
      const baseMs = (eff.endsAt && eff.endsAt.getTime() > Date.now()) ? eff.endsAt.getTime() : Date.now();
      data.discount_until = new Date(baseMs + days * 86400000);
      data.discount_disabled = false; data.discount_permanent = false;
    } else {
      return res.status(400).json({ error: 'Neznámá akce (extend|permanent|off|auto).' });
    }
    const updated = await prisma.compounderLead.update({ where: { id }, data, select: sel });
    const eff = effectiveDiscount(updated, cs);
    // Aktivní sleva → přepni na „dosledování" (jen z rané fáze). Datum dosledování = konec slevy (eff.endsAt).
    if (eff.active) {
      const EARLY = ['new', 'nedovolano', 'volat_pristi', 'contacted', 'access_sent', 'qualified'];
      if (EARLY.indexOf(updated.status) >= 0) {
        await prisma.compounderLead.update({ where: { id }, data: { status: 'dosledovani' } }).catch(() => {});
        updated.status = 'dosledovani';
      }
    }
    return res.json({ ok: true, discount: eff, status: updated.status });
  } catch (err) {
    next(err);
  }
});

// POST /api/compounder/leads/discount-followup — hromadně: všechny leady s AKTIVNÍ slevou
// přepne na stav „dosledování" (kromě těch, co už jsou dosledování/converted/rejected/nelze_pouzit).
router.post('/leads/discount-followup', requireAuth, async (req, res, next) => {
  try {
    if (!(req.user && (req.user.isSuperAdmin || req.user.role === 'admin'))) {
      return res.status(403).json({ error: 'Hromadnou akci smí spustit jen admin.' });
    }
    const cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT })) || {};
    const leads = await prisma.compounderLead.findMany({
      where: { is_test: false },
      select: { id: true, status: true, discount_until: true, discount_permanent: true, discount_disabled: true, access_last_sent_at: true, created_at: true },
    });
    const SKIP = ['dosledovani', 'converted', 'prodano', 'rejected', 'nelze_pouzit', 'nezajem'];
    const ids = [];
    for (const l of leads) {
      const eff = effectiveDiscount(l, cs);
      if (eff.active && SKIP.indexOf(l.status) === -1) ids.push(l.id);
    }
    if (ids.length) await prisma.compounderLead.updateMany({ where: { id: { in: ids } }, data: { status: 'dosledovani' } });
    return res.json({ ok: true, updated: ids.length });
  } catch (err) {
    next(err);
  }
});

// POST /api/compounder/leads/:id/offer  { code, action: 'add'|'remove' }
// Obchodník s právem can_add_individual_offers (nebo admin) přidá/odebere individuální lokalitu.
router.post('/leads/:id(\\d+)/offer', requireAuth, async (req, res, next) => {
  try {
    const _adm = req.user && (req.user.isSuperAdmin || req.user.role === 'admin');
    const _can = req.user && req.user.person && req.user.person.can_add_individual_offers;
    if (!_adm && !_can) return res.status(403).json({ error: 'Nemáš oprávnění přidávat individuální lokality.' });
    const id = parseInt(req.params.id, 10);
    const code = String((req.body && req.body.code) || '').trim().toUpperCase();
    const remove = String((req.body && req.body.action) || 'add') === 'remove';
    if (!code) return res.status(400).json({ error: 'Chybí kód lokality.' });
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, extra_offers: true } });
    if (!lead) return res.status(404).json({ error: 'Lead nenalezen' });
    const set = new Set(String(lead.extra_offers || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
    if (remove) set.delete(code); else set.add(code);
    const extra = Array.from(set).join(',');
    await prisma.compounderLead.update({ where: { id }, data: { extra_offers: extra } });
    return res.json({ ok: true, extra_offers: extra });
  } catch (err) {
    next(err);
  }
});

// ─── Per-lokalita konfigurace (verze kiosku + měsíční nájem) ───────────────
// Uloženo jako jedna JSON mapa (klíč 'compounding.kiosks'), kde klíč = kód kiosku
// a hodnota = { version: 'v2'|'v3'|'v4'|null, rentMonthlyCzk: number|null }.
const COMPOUNDING_KIOSKS_KEY = 'compounding.kiosks';

const kioskConfigSchema = z.object({
  version: z.enum(['v2', 'v3', 'v4']).nullable().optional(),
  rentMonthlyCzk: z.number().nonnegative().nullable().optional(),
  forSale: z.boolean().optional(),
  photos: z.array(z.string().max(600)).max(3).optional(),
});

// GET /api/compounder/kiosk-config → celá mapa { [code]: {version, rentMonthlyCzk} }
router.get('/kiosk-config', requireAuth, async (req, res, next) => {
  try {
    const map = await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} });
    res.json(map && typeof map === 'object' ? map : {});
  } catch (err) {
    next(err);
  }
});

// GET /api/compounder/kiosk-options → lokality k INDIVIDUÁLNÍ nabídce
// (Best Series, které NEJSOU v globální nabídce forSale a mají nastavenou verzi,
// aby se u nich dala dopočítat ekonomika). Vrací [{ code, label }].
router.get('/kiosk-options', requireAuth, async (req, res, next) => {
  try {
    const cfgMap = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
    const kiosks = await portalKiosks();
    const opts = kiosks
      .filter((k) => String(k.companyName || '').toLowerCase().includes('best series'))
      .filter((k) => { const c = cfgMap[k.code] || {}; return !c.forSale && c.version; })
      .map((k) => { const c = cfgMap[k.code] || {}; return { code: k.code, label: k.label || k.code, hasPhoto: Array.isArray(c.photos) && c.photos.length > 0 }; })
      .sort((a, b) => String(a.label).localeCompare(String(b.label), 'cs'));
    res.json(opts);
  } catch (err) { next(err); }
});

// POST /api/compounder/digest/run — ruční spuštění denního hodnocení leadů (test).
// Normálně běží automaticky ve 23:55 (daily-digest-worker).
router.post('/digest/run', requireAuth, async (req, res, next) => {
  try {
    const worker = require('../services/compounder/daily-digest-worker');
    const r = await worker.runNow();
    res.json(r || { ok: true });
  } catch (err) { next(err); }
});

// PUT /api/compounder/kiosk-config/:code → upsert konfigurace jedné lokality
router.put('/kiosk-config/:code', requireAuth, async (req, res, next) => {
  try {
    const code = String(req.params.code || '').trim().slice(0, 40);
    if (!code) return res.status(400).json({ error: 'Chybí kód lokality' });
    const parsed = kioskConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Neplatná data konfigurace', detail: parsed.error.flatten() });
    }
    const map = await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} });
    const next_ = (map && typeof map === 'object') ? { ...map } : {};
    next_[code] = { ...(next_[code] || {}), ...parsed.data };
    await setSetting(COMPOUNDING_KIOSKS_KEY, next_, {
      type: 'json',
      scope: 'compounding',
      description: 'Compounding — per-lokalita: verze kiosku + měsíční nájem (CZK)',
      userId: req.user && req.user.id,
    });
    res.json({ ok: true, code, config: parsed.data });
  } catch (err) {
    next(err);
  }
});

// ═════════════════════════════════════════════════════════════════════════
// META (Facebook / Instagram) LEAD ADS → CompounderLead
// ─────────────────────────────────────────────────────────────────────────
// Kontakty z FB „rychlých formulářů" chodí přes webhook a zakládají se jako
// Compounder leady. Podle ID formuláře (nastavení compounder.fb_lead_forms)
// se lead přiřadí konkrétnímu obchodníkovi (internímu nebo externímu) a označí
// štítkem kampaně. Webhook přijímá dva tvary:
//   1) přímý Meta leadgen (entry[].changes[].value + podpis app secretem),
//   2) generický JSON (Make.com / Zapier / ruční) ověřený API klíčem.
// ═════════════════════════════════════════════════════════════════════════
const FB_FORMS_KEY = 'compounder.fb_lead_forms';

async function _fbLoadForms() {
  const arr = await getSetting(FB_FORMS_KEY, { type: 'json', defaultValue: [] });
  return Array.isArray(arr) ? arr : [];
}
async function _fbSaveForms(arr, userId) {
  await setSetting(FB_FORMS_KEY, arr, {
    type: 'json', scope: 'compounder',
    description: 'FB Lead Ads — mapování formulářů na obchodníka + štítek kampaně',
    userId,
  });
}

// Sjednocené vytažení polí z leadu (Meta field_data i generický JSON).
function _fbExtractFields(src) {
  const f = {};
  if (Array.isArray(src.field_data)) {
    // Meta tvar: [{ name, values:[...] }]
    for (const fd of src.field_data) {
      f[String(fd.name || '').toLowerCase()] = Array.isArray(fd.values) ? fd.values[0] : fd.values;
    }
  }
  // Generické/ploché klíče přebijí (pokud přišly napřímo)
  const flat = ['first_name','last_name','full_name','name','email','phone','phone_number','company','city','country','lang','locale'];
  for (const k of flat) { if (src[k] != null && src[k] !== '') f[k] = src[k]; }
  // Meta field_data mívá lokalizované / vlastní názvy polí (celé_jméno, telefonní_číslo, e-mail, firma, město…) → namapovat na standardní klíče.
  const alias = (targets, test) => { if (targets.some((t) => f[t] != null && f[t] !== '')) return; for (const k of Object.keys(f)) { if (test(k) && f[k] != null && f[k] !== '') { f[targets[0]] = f[k]; return; } } };
  // Česká i polská lokalizace (PL formulář: „adres e-mail", „numer telefonu", „imię i nazwisko", „miasto"…); mezery a podtržítka jsou zaměnitelné.
  alias(['email'], (k) => /^(e-?mail|email_address|e_mail)/.test(k) || /^adres[\s_]*e-?mail/.test(k) || /e-?mail/.test(k));
  alias(['phone', 'phone_number'], (k) => /telefon|phone|mobil|tel\b|^tel_|numer[\s_]*(tel|kom)|komórk|komork/.test(k));
  alias(['full_name', 'name'], (k) => /cel[eé]_?jm[eé]no|full_?name|^jm[eé]no$|^name$|jm[eé]no_a_p|imi[eę][\s_]*i[\s_]*nazwisko|^imi[eę][\s_]*nazwisko/.test(k));
  alias(['first_name'], (k) => /^(k[rř]estn[ií]_?jm[eé]no|first_?name|imi[eę])$/.test(k));
  alias(['last_name'], (k) => /^(p[rř][ií]jmen[ií]|last_?name|nazwisko)$/.test(k));
  alias(['company'], (k) => /firma|spole[cč]nost|company|n[aá]zev_firmy|nazwa[\s_]*firmy/.test(k));
  alias(['city'], (k) => /m[eě]sto|^city$|obec|^miasto|miejscowo/.test(k));
  return f;
}

// Standardní / systémová pole, která NEjsou „doplňující otázka z formuláře".
const FB_STD_KEYS = new Set([
  'form_id','formid','form_name','lead_id','leadgen_id','id','page_id','ad_id','adset_id','campaign_id',
  'campaign','campaign_name','ad_name','adset_name','role','raw','field_data','position','is_organic',
  'first_name','firstname','last_name','lastname','full_name','fullname','name',
  'email','phone','phone_number','phonenumber','company','city','country','lang','locale','created_time','date_created',
]);
// Vytáhne doplňující odpovědi z formuláře (vše mimo standardní kontaktní/meta pole),
// jak z Meta field_data, tak z plochých klíčů (Make). Vrací [{label,value}].
function _fbIntake(src) {
  const out = [];
  const seen = new Set();
  const push = (label, value) => {
    const lab = String(label || '').trim();
    if (!lab) return;
    const norm = lab.toLowerCase().replace(/[\s?:_-]/g, '');
    if (FB_STD_KEYS.has(norm) || seen.has(norm)) return;
    let v = Array.isArray(value) ? value.filter((x) => x != null).join(', ') : value;
    v = (v == null) ? '' : String(v).trim();
    if (!v) return;
    seen.add(norm);
    out.push({ label: lab.replace(/_/g, ' '), value: v.slice(0, 500) });
  };
  if (src && Array.isArray(src.field_data)) {
    for (const fd of src.field_data) push(fd && fd.name, fd && fd.values);
  }
  if (src) {
    for (const k of Object.keys(src)) {
      if (FB_STD_KEYS.has(String(k).toLowerCase())) continue;
      const v = src[k];
      if (v == null || typeof v === 'object') continue;
      push(k, v);
    }
  }
  return out;
}

// Poskládá jméno/kontakt z polí a vytvoří CompounderLead podle konfigurace formuláře.
// Vrací { created, id, skipped }.
async function _fbCreateLead(fields, meta, formCfg) {
  const leadId = meta.leadId ? String(meta.leadId) : null;
  // Idempotence — stejný FB lead se nezaloží dvakrát.
  if (leadId) {
    const dup = await prisma.compounderLead.findUnique({ where: { meta_lead_id: leadId }, select: { id: true } });
    if (dup) return { created: false, id: dup.id, skipped: 'duplicate_lead_id' };
  }
  let firstName = String(fields.first_name || '').trim();
  let lastName = String(fields.last_name || '').trim();
  const full = String(fields.full_name || fields.name || '').trim();
  if (!firstName && full) { const p = full.split(/\s+/); firstName = p[0] || ''; lastName = p.slice(1).join(' '); }
  const company = String(fields.company || '').trim();
  const city = String(fields.city || '').trim();
  const country = String(fields.country || '').trim();
  const email = String(fields.email || '').trim().toLowerCase();
  const phone = String(fields.phone || fields.phone_number || '').trim();
  const composed = [firstName, lastName].filter(Boolean).join(' ').trim() || company || full;
  const name = (composed || email || phone || 'FB lead').slice(0, 255);
  // Jazyk: z leadu (locale cs_CZ → cs), jinak default z konfigurace formuláře.
  let lang = String(fields.lang || fields.locale || '').trim().toLowerCase().slice(0, 5) || null;
  if (lang && lang.indexOf('_') !== -1) lang = lang.split('_')[0];
  if (!lang && formCfg && formCfg.lang) lang = String(formCfg.lang).toLowerCase().slice(0, 10);
  if (formCfg && String(formCfg.lang || '').toLowerCase() === 'pl') lang = 'pl'; // formulář označený jako polský: jazyk leada je PL bez ohledu na locale z FB

  // Soft-dedup: existující lead se stejným e-mailem/telefonem nepřepisujeme,
  // jen mu doplníme řádek do aktivit (a nezakládáme duplikát).
  const dupOr = [];
  if (email) dupOr.push({ email: { equals: email, mode: 'insensitive' } });
  if (phone) { const pn = phone.replace(/\s+/g, ''); const vars = Array.from(new Set([phone, pn, pn.replace(/^\+420/, '+420 '), pn.replace(/^\+420/, '')])); dupOr.push({ phone: { in: vars } }); } // stejné číslo s mezerou / bez předvolby = stejný kontakt
  const existing = (dupOr.length && !meta.allowDuplicate) ? await prisma.compounderLead.findFirst({ where: { OR: dupOr }, select: { id: true, activity_log: true } }) : null;

  const role = (formCfg && formCfg.role === 'distributor') ? 'distributor' : 'compounder';
  const campaign = formCfg && formCfg.campaign ? String(formCfg.campaign).slice(0, 160) : null;
  let ownerPersonId = formCfg && formCfg.owner_kind === 'internal' && formCfg.owner_person_id ? Number(formCfg.owner_person_id) : null;
  let externalRepId = formCfg && formCfg.owner_kind === 'external' && formCfg.external_rep_id ? Number(formCfg.external_rep_id) : null;
  // Black list: kontakt s červeným ❗ (na seznamu „neoslovovat") přiřaď POUZE Janu Holému — přebije split i mapování.
  try {
    if ((email || phone) && !meta.allowDuplicate && await _isBlocked(email, phone)) {
      const jid = await _blacklistOwnerId();
      if (jid) { ownerPersonId = jid; externalRepId = null; }
    }
  } catch (e) { /* black list check best-effort */ }
  const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
  const srcLabel = (meta.srcLabel || 'FB reklama') + (formCfg && formCfg.form_name ? ' – ' + formCfg.form_name : '') + (campaign ? ' (' + campaign + ')' : '');

  if (existing) {
    const line = `${now} · Nová reakce z FB reklamy${formCfg && formCfg.form_name ? ' „' + formCfg.form_name + '"' : ''} — kontakt už v systému, nový lead nezaložen.`;
    try { await prisma.compounderLead.update({ where: { id: existing.id }, data: { activity_log: line + (existing.activity_log ? '\n' + existing.activity_log : '') } }); } catch (e) {}
    return { created: false, id: existing.id, skipped: 'duplicate_contact' };
  }

  // Doplňující odpovědi z formuláře (např. „Jakou investici plánujete", „Způsob provozu").
  const intake = _fbIntake(meta.raw || {});
  const intakeText = intake.map((x) => `${x.label}: ${x.value}`).join('\n');

  const initLog = `${now} · Lead přijat z ${srcLabel}` +
    (ownerPersonId ? ` · přiřazeno internímu obchodníkovi #${ownerPersonId}` : '') +
    (externalRepId ? ` · přiřazeno externímu zástupci #${externalRepId}` : '') +
    (!ownerPersonId && !externalRepId ? ' · zatím bez obchodníka' : '') +
    (intakeText ? ('\n— Z formuláře —\n' + intakeText) : '');

  // Ořez na max délky sloupců (VARCHAR) — FB může poslat cokoli, DB nesmí spadnout.
  const cap = (s, n) => { const v = (s == null ? '' : String(s)).trim(); return v ? v.slice(0, n) : null; };
  const created = await prisma.compounderLead.create({
    data: {
      name: (name || '').slice(0, 255), first_name: cap(firstName, 120), last_name: cap(lastName, 120),
      company: cap(company, 200), city: cap(city, 120), country: cap(country, 120),
      email: cap(email, 255), phone: cap(phone, 40),
      role, lang: cap(lang, 10), status: 'new', source: meta.source || 'facebook_ads',
      campaign: cap(campaign, 160),
      notes: intakeText || null,
      owner_person_id: ownerPersonId, external_rep_id: externalRepId,
      meta_lead_id: cap(leadId, 64), meta_form_id: cap(meta.formId, 64),
      meta_page_id: cap(meta.pageId, 64),
      meta_ad_id: cap(meta.adId, 64),
      meta_raw: meta.raw || null,
      activity_log: initLog,
    },
    select: { id: true, name: true, email: true, phone: true, owner_person_id: true, external_rep_id: true, status: true, source: true, ai_specialist_sms_sent_at: true, meta_lead_id: true, lang: true },
  });
  console.log(`[fb-webhook] Založen Compounder lead #${created.id} (${srcLabel})`);

  // Jméno přiřazeného obchodníka (pro text notifikace) — interní i externí.
  let ownerName = null;
  try {
    if (ownerPersonId) {
      const owner = await prisma.person.findUnique({ where: { id: ownerPersonId }, select: { first_name: true, last_name: true, user: { select: { id: true } } } });
      if (owner) {
        ownerName = ((owner.first_name || '') + ' ' + (owner.last_name || '')).trim() || null;
        // Osobní zvonek přiřazenému obchodníkovi (má-li účet).
        if (owner.user) {
          await createNotification({
            userId: owner.user.id, type: 'lead', title: 'Nový lead z ' + (meta.channelName || 'FB reklamy'),
            body: `${created.name}${campaign ? ' — ' + campaign : ''}`,
            link: '/modules/prodejni-objednavky/index.html#compounder',
          }).catch(() => {});
        }
      }
    } else if (externalRepId) {
      const reps = await _loadExternalReps();
      const rep = reps.find((r) => Number(r.id) === externalRepId);
      if (rep) ownerName = rep.jmeno || null;
    }
  } catch (e) { /* dohledání jména neblokuje příjem */ }

  // Velín push + zvonek majitelům (Jan + Tomáš, resp. compounder.velin_notify_person_ids).
  try { await compounderNotify.notifyFbLead(prisma, { lead: created, campaign, ownerName }); } catch (e) { /* neblokuje příjem */ }

  // Automatické odeslání SMS / E-MAILU s odkazem na AI specialistu (dle pravidel) — nebrání příjmu leada.
  autosendAiSpecialistSms(created).catch(() => {});
  autosendAiSpecialistEmail(created).catch(() => {});

  return { created: true, id: created.id };
}

// Po domluvení schůzky: lead z formuláře, jehož záchytná stránka ve funelu má nastaveno „přiřadit po schůzce", přejde na určenou osobu (výchozí Jan Holý)
// a odebere se dosavadnímu obchodníkovi (i externímu zástupci). Nastavení je u formuláře (fb_lead_forms.meeting_owner), plní se při uložení funelu.
async function _applyMeetingOwner(leadId) {
  const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { id: true, meta_form_id: true, owner_person_id: true, external_rep_id: true, activity_log: true } });
  if (!lead) return;
  // Výchozí pravidlo: domluvená schůzka s majitelem → kontakt přebírá Jan Holý (spravuje ho dál) a obchodníkovi se odebírá.
  // Formulář funelu může určit jinou osobu (meeting_owner = id osoby); 'jan' nebo nic = Jan Holý.
  let fc = null;
  if (lead.meta_form_id) { const forms = await _fbLoadForms().catch(() => []); fc = (forms || []).find((x) => String(x.form_id) === String(lead.meta_form_id)) || null; }
  const mo = fc && fc.meeting_owner ? String(fc.meeting_owner) : 'jan';
  const pid = mo === 'jan' ? await _blacklistOwnerId() : (parseInt(mo, 10) || await _blacklistOwnerId());
  if (!pid) return;
  if (lead.owner_person_id === pid && !lead.external_rep_id) return;
  const nm = async (id) => { if (!id) return 'nikdo'; const p = await prisma.person.findUnique({ where: { id }, select: { first_name: true, last_name: true } }).catch(() => null); return p ? ((p.first_name || '') + ' ' + (p.last_name || '')).trim() : ('#' + id); };
  const prev = lead.external_rep_id ? 'externí zástupce #' + lead.external_rep_id : await nm(lead.owner_person_id);
  const line = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' · Schůzka domluvena → lead přiřazen: ' + await nm(pid) + ' (odebráno: ' + prev + ')';
  await prisma.compounderLead.update({ where: { id: leadId }, data: { owner_person_id: pid, external_rep_id: null, activity_log: line + (lead.activity_log ? '\n' + lead.activity_log : '') } });
  console.log('[meeting-owner] lead', leadId, '→ osoba', pid, '(' + prev + ')');
}
// Vlastník pro black-list kontakty = Jan Holý. Lze přepsat AppSetting compounder.blacklist_owner_person_id,
// jinak se dohledá osoba jménem „Jan Holý".
async function _blacklistOwnerId() {
  try { const s = await getSetting('compounder.blacklist_owner_person_id', { type: 'number', defaultValue: null }); if (s) return Number(s); } catch (e) { /* fallback */ }
  try { const p = await prisma.person.findFirst({ where: { first_name: { equals: 'Jan', mode: 'insensitive' }, last_name: { equals: 'Holý', mode: 'insensitive' } }, select: { id: true } }); if (p) return p.id; } catch (e) { /* fallback */ }
  return null;
}

// Vybere obchodníka pro nový lead podle rozdělení (split) v poměru procent.
// Deterministicky: pozice = počet dosavadních leadů formuláře % součet procent → v poměru.
async function _fbResolveOwner(cfg) {
  // ── Rozdělení podle POČTU kontaktů za sebou (cyklus) ──
  // Když má aspoň jedna položka splitu `count`, jedeme dokola v zadaném pořadí:
  // např. 2 kontakty 1. obchodníkovi, 1 druhému → A,A,B, A,A,B, …
  // Pozice = počet leadů formuláře od uložení splitu (split_since) = jen od nově příchozích.
  const cyc = (cfg && Array.isArray(cfg.split))
    ? cfg.split.filter((s) => s && (s.owner_person_id || s.external_rep_id) && Number(s.count) > 0)
    : [];
  if (cyc.length) {
    if (cyc.length === 1) {
      const s = cyc[0];
      return { owner_kind: s.owner_person_id ? 'internal' : 'external', owner_person_id: s.owner_person_id || null, external_rep_id: s.external_rep_id || null };
    }
    const seq = [];
    for (const s of cyc) { const n = Math.min(999, Math.max(0, Math.round(Number(s.count) || 0))); for (let i = 0; i < n; i++) seq.push(s); }
    if (seq.length) {
      const where = { meta_form_id: String(cfg.form_id || '') };
      if (cfg.split_since) where.created_at = { gte: new Date(cfg.split_since) };
      let pos = 0; try { pos = await prisma.compounderLead.count({ where }); } catch (e) { /* 0 */ }
      const ch = seq[pos % seq.length];
      return { owner_kind: ch.owner_person_id ? 'internal' : 'external', owner_person_id: ch.owner_person_id || null, external_rep_id: ch.external_rep_id || null };
    }
  }

  // ── Zpětná kompatibilita: staré rozdělení v procentech ──
  const split = (cfg && Array.isArray(cfg.split))
    ? cfg.split.filter((s) => s && (s.owner_person_id || s.external_rep_id) && Number(s.percent) > 0)
    : [];
  if (split.length <= 1) {
    return { owner_kind: cfg && cfg.owner_kind, owner_person_id: cfg && cfg.owner_person_id, external_rep_id: cfg && cfg.external_rep_id };
  }
  const total = split.reduce((s, x) => s + (Number(x.percent) || 0), 0);
  if (total <= 0) return { owner_kind: cfg.owner_kind, owner_person_id: cfg.owner_person_id, external_rep_id: cfg.external_rep_id };
  // Přiřaď nový lead tomu ze splitu, kdo je nejvíc POD svým cílovým podílem — dle
  // skutečného počtu už přiřazených leadů z tohoto formuláře. Střídá správně
  // (75/25 → J,J,J,T,J,J,J,T…) místo bloků a zároveň dorovná stávající nepoměr.
  const formId = String(cfg.form_id || '');
  // Poměr počítej jen od nastavení splitu (split_since) — ne z celé historie, ať se to nedorovnává donekonečna.
  const sinceFilter = cfg.split_since ? { gte: new Date(cfg.split_since) } : null;
  const counts = [];
  let assigned = 0;
  for (const s of split) {
    const where = { meta_form_id: formId };
    if (sinceFilter) where.created_at = sinceFilter;
    if (s.owner_person_id) where.owner_person_id = Number(s.owner_person_id);
    else where.external_rep_id = Number(s.external_rep_id);
    let c = 0; try { c = await prisma.compounderLead.count({ where }); } catch (e) { /* 0 */ }
    counts.push(c); assigned += c;
  }
  const nextTotal = assigned + 1;
  let chosen = split[0], bestDeficit = -Infinity;
  for (let i = 0; i < split.length; i++) {
    const target = nextTotal * (Number(split[i].percent) || 0) / total; // kolik by měl mít po přidání tohoto leadu
    const deficit = target - counts[i];
    if (deficit > bestDeficit) { bestDeficit = deficit; chosen = split[i]; }
  }
  return { owner_kind: chosen.owner_person_id ? 'internal' : 'external', owner_person_id: chosen.owner_person_id || null, external_rep_id: chosen.external_rep_id || null };
}

// GET /api/compounder/fb-webhook — ověření webhooku (Meta hub.challenge). VEŘEJNÉ.
router.get('/fb-webhook', (req, res) => {
  const VERIFY_TOKEN = process.env.META_LEAD_VERIFY_TOKEN || 'holyos-meta-verify';
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === VERIFY_TOKEN) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.status(403).send('Forbidden');
});

// POST /api/compounder/fb-webhook — příjem leadu. VEŘEJNÉ (ověření podpisem/API klíčem).
router.post('/fb-webhook', async (req, res, next) => {
  try {
    const body = req.body || {};
    const isMetaDirect = Array.isArray(body.entry);
    const forms = await _fbLoadForms();
    const formById = {}; forms.forEach((f) => { formById[String(f.form_id)] = f; });

    if (isMetaDirect) {
      // Ověření podpisu Meta (X-Hub-Signature-256) — pokud máme app secret.
      const appSecret = process.env.META_APP_SECRET;
      if (appSecret) {
        const signature = req.headers['x-hub-signature-256'];
        const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(JSON.stringify(body)).digest('hex');
        if (!signature || signature !== expected) {
          console.warn('[fb-webhook] Neplatný podpis Meta — odmítnuto');
          return res.status(401).send('bad signature');
        }
      }
      // Page token: env, jinak centrálně z Centra reklamy (System User token → me/accounts).
      let PAGE_TOKEN = process.env.META_PAGE_ACCESS_TOKEN;
      if (!PAGE_TOKEN) { try { const pid = body.entry[0] && body.entry[0].id; PAGE_TOKEN = await require('../services/ads/meta-leads-sync').pageToken(pid); } catch (e) { /* bez centrálního tokenu */ } }
      for (const entry of body.entry) {
        for (const change of (entry.changes || [])) {
          if (change.field !== 'leadgen') continue;
          const v = change.value || {};
          if (!v.leadgen_id) continue;
          const cfg = formById[String(v.form_id)] || null;
          if (cfg && cfg.active === false) continue; // formulář vypnutý → ignoruj
          let raw = null, fields = {};
          if (PAGE_TOKEN) {
            try {
              const r = await fetch(`https://graph.facebook.com/v19.0/${v.leadgen_id}?access_token=${encodeURIComponent(PAGE_TOKEN)}`);
              if (r.ok) { raw = await r.json(); fields = _fbExtractFields(raw); }
            } catch (e) { console.error('[fb-webhook] Graph fetch:', e.message); }
          }
          const owner = await _fbResolveOwner(cfg || { form_id: v.form_id });
          await _fbCreateLead(fields, { leadId: v.leadgen_id, formId: v.form_id, pageId: v.page_id, adId: v.ad_id, raw }, Object.assign({}, cfg || {}, owner));
        }
      }
      return res.status(200).send('OK'); // Meta očekává 200 vždy
    }

    // ── Generický JSON (Make.com / Zapier / ruční) — ověření API klíčem ──
    const apiKey = process.env.FB_WEBHOOK_API_KEY || process.env.MAKE_WEBHOOK_API_KEY;
    if (!apiKey) return res.status(503).json({ error: 'Webhook není nakonfigurován (chybí FB_WEBHOOK_API_KEY).' });
    const auth = req.headers.authorization || '';
    const provided = auth.startsWith('Bearer ') ? auth.slice(7) : (auth || req.query.api_key || req.headers['x-api-key'] || '');
    if (!require('../config/secrets').safeEqual(provided, apiKey)) return res.status(401).json({ error: 'Neplatný API klíč' });

    const formId = body.form_id || body.formId || null;
    const cfg = formId ? (formById[String(formId)] || null) : null;
    // Umožni přijmout štítek/obchodníka i napřímo z payloadu, pokud formulář není namapovaný.
    const effCfg = cfg || (formId ? { form_id: String(formId), form_name: body.form_name || null, campaign: body.campaign || null, role: body.role || 'compounder', owner_kind: 'none' } : { form_name: body.form_name || null, campaign: body.campaign || null, role: 'compounder', owner_kind: 'none' });
    if (cfg && cfg.active === false) return res.json({ ok: true, skipped: 'form_inactive' });
    const fields = _fbExtractFields(body);
    const owner = await _fbResolveOwner(cfg || { form_id: formId });
    const out = await _fbCreateLead(fields, {
      leadId: body.lead_id || body.leadgen_id || body.id || null,
      formId, pageId: body.page_id || null, adId: body.ad_id || null, raw: body.raw || body,
    }, Object.assign({}, effCfg, owner));
    return res.status(out.created ? 201 : 200).json({ ok: true, lead_id: out.id, created: out.created, skipped: out.skipped || null });
  } catch (err) {
    console.error('[fb-webhook] Chyba:', err);
    // U Meta necháváme 200 (retry by nepomohl), u generického vrátíme 500.
    if (Array.isArray((req.body || {}).entry)) return res.status(200).send('OK');
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────
// Google Ads — Lead Form Extensions webhook
// Google posílá u každého leadu JSON s `google_key` (sdílené tajemství, které
// nastavíš v inzerátu / lead formuláři) a polem `user_column_data` s odpověďmi.
// Mapování formuláře na obchodníka (split) sdílíme se stejnou konfigurací jako
// FB (compounder.fb_lead_forms) — stačí přidat Google `form_id`.
// ─────────────────────────────────────────────────────────────────────────

// Mapa Google column_id → naše ploché pole.
const GOOGLE_COL_MAP = {
  FULL_NAME: 'full_name', FIRST_NAME: 'first_name', LAST_NAME: 'last_name',
  EMAIL: 'email', WORK_EMAIL: 'email', USER_EMAIL: 'email',
  PHONE_NUMBER: 'phone', WORK_PHONE: 'phone', USER_PHONE: 'phone',
  CITY: 'city', COUNTRY: 'country', REGION: 'country',
  COMPANY_NAME: 'company', COMPANY: 'company',
};

// Z Google payloadu poskládá ploché pole (fields) + „raw" pro doplňující otázky.
function _googleExtractFields(body) {
  const fields = {};
  const raw = {};
  const cols = Array.isArray(body.user_column_data) ? body.user_column_data
    : (Array.isArray(body.column_data) ? body.column_data : []);
  for (const c of cols) {
    if (!c) continue;
    const id = String(c.column_id || c.columnId || '').trim().toUpperCase();
    const label = String(c.column_name || c.columnName || c.column_id || '').trim();
    const val = (c.string_value != null ? c.string_value : c.stringValue);
    if (val == null || String(val).trim() === '') continue;
    const key = GOOGLE_COL_MAP[id];
    if (key) { if (fields[key] == null) fields[key] = String(val).trim(); }
    else if (label) { raw[label] = String(val).trim(); } // doplňující otázka → intake
  }
  return { fields, raw };
}

// GET /api/compounder/google-webhook — health/ověření dostupnosti (Google GET nepoužívá). VEŘEJNÉ.
router.get('/google-webhook', (req, res) => {
  res.status(200).json({ ok: true, service: 'holyos-google-lead-webhook' });
});

// POST /api/compounder/google-webhook — příjem leadu z Google Ads lead formuláře. VEŘEJNÉ (ověření google_key).
router.post('/google-webhook', async (req, res, next) => {
  try {
    const body = req.body || {};
    const KEY = process.env.GOOGLE_LEAD_WEBHOOK_KEY || process.env.GOOGLE_LEAD_VERIFY_TOKEN;
    if (!KEY) return res.status(503).json({ error: 'Webhook není nakonfigurován (chybí GOOGLE_LEAD_WEBHOOK_KEY).' });
    const provided = body.google_key || body.googleKey || req.headers['x-google-key'] || req.query.key || '';
    if (!require('../config/secrets').safeEqual(provided, KEY)) {
      console.warn('[google-webhook] Neplatný google_key — odmítnuto');
      return res.status(401).json({ error: 'Neplatný klíč' });
    }
    // Testovací ping z Google („Send test data") — nezakládej lead.
    if (body.is_test === true || body.isTest === true) {
      return res.status(200).json({ ok: true, test: true });
    }

    const forms = await _fbLoadForms();
    const formById = {}; forms.forEach((f) => { formById[String(f.form_id)] = f; });
    const formId = body.form_id != null ? String(body.form_id) : (body.formId != null ? String(body.formId) : null);
    const cfg = formId ? (formById[formId] || null) : null;
    if (cfg && cfg.active === false) return res.json({ ok: true, skipped: 'form_inactive' });

    const campaignLabel = (cfg && cfg.campaign) || body.campaign_id != null ? (cfg && cfg.campaign ? cfg.campaign : ('Kampaň ' + body.campaign_id)) : null;
    const effCfg = cfg || {
      form_id: formId || null,
      form_name: body.form_name || null,
      campaign: campaignLabel,
      role: 'compounder', owner_kind: 'none',
    };
    const { fields, raw } = _googleExtractFields(body);
    const owner = await _fbResolveOwner(cfg || { form_id: formId });
    const out = await _fbCreateLead(fields, {
      leadId: body.lead_id || body.leadId || body.id || null,
      formId, pageId: null, adId: body.creative_id != null ? String(body.creative_id) : null,
      raw, source: 'google_ads', srcLabel: 'Google reklama', channelName: 'Google reklamy',
    }, Object.assign({}, effCfg, owner));
    return res.status(out.created ? 201 : 200).json({ ok: true, lead_id: out.id, created: out.created, skipped: out.skipped || null });
  } catch (err) {
    console.error('[google-webhook] Chyba:', err);
    next(err);
  }
});

// GET /api/compounder/fb-lead-forms — nastavení formulářů + webhook info (+ živý seznam z FB).
router.get('/fb-lead-forms', requireAuth, async (req, res, next) => {
  try {
    const forms = await _fbLoadForms();
    const webhookUrl = (getAppUrl() || '').replace(/\/$/, '') + '/api/compounder/fb-webhook';
    const verifyToken = process.env.META_LEAD_VERIFY_TOKEN || 'holyos-meta-verify';
    const apiKeyConfigured = !!(process.env.FB_WEBHOOK_API_KEY || process.env.MAKE_WEBHOOK_API_KEY);
    const tokenConfigured = !!process.env.META_PAGE_ACCESS_TOKEN;
    // Živý seznam formulářů ze stránky (jen pokud máme page token + page id).
    let liveForms = null;
    const PAGE_TOKEN = process.env.META_PAGE_ACCESS_TOKEN;
    const PAGE_ID = process.env.META_PAGE_ID;
    if (PAGE_TOKEN && PAGE_ID) {
      try {
        const r = await fetch(`https://graph.facebook.com/v19.0/${PAGE_ID}/leadgen_forms?fields=id,name,status&limit=200&access_token=${encodeURIComponent(PAGE_TOKEN)}`);
        if (r.ok) { const j = await r.json(); liveForms = (j.data || []).map((f) => ({ id: String(f.id), name: f.name, status: f.status })); }
      } catch (e) { /* živý seznam je volitelný */ }
    }
    res.json({ forms, webhookUrl, verifyToken, apiKeyConfigured, tokenConfigured, liveForms });
  } catch (err) { next(err); }
});

// POST /api/compounder/fb-lead-forms — uložení mapování formulářů.
const fbFormSchema = z.object({
  form_id: z.string().trim().min(1).max(64),
  form_name: z.string().trim().max(160).nullable().optional(),
  owner_kind: z.enum(['internal', 'external', 'none']).optional(),
  owner_person_id: z.number().int().positive().nullable().optional(),
  external_rep_id: z.number().int().positive().nullable().optional(),
  // Rozdělení příchozích leadů mezi víc obchodníků v procentech (součet ideálně 100).
  split: z.array(z.object({
    key: z.string().max(24).nullable().optional(),
    owner_person_id: z.number().int().positive().nullable().optional(),
    external_rep_id: z.number().int().positive().nullable().optional(),
    percent: z.coerce.number().min(0).max(100).optional(),
    count: z.coerce.number().int().min(0).max(999).optional(),
  })).max(20).optional(),
  campaign: z.string().trim().max(160).nullable().optional(),
  role: z.enum(['compounder', 'distributor']).optional(),
  lang: z.string().trim().max(10).nullable().optional(),
  active: z.boolean().optional(),
});
router.post('/fb-lead-forms', requireAuth, async (req, res, next) => {
  try {
    const parsed = z.object({ forms: z.array(fbFormSchema).max(200) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Neplatná data', detail: parsed.error.flatten() });
    // Normalizace: doplň defaulty, deduplikuj podle form_id (poslední vyhrává).
    // Pro spravedlivé rozdělení se poměr počítá až OD nastavení splitu (split_since),
    // ne z celé historie — jinak by dorovnávání odklánělo dlouhou dobu vše na jednoho.
    const existingForms = await _fbLoadForms();
    const existMap = {}; existingForms.forEach((ef) => { if (ef && ef.form_id) existMap[String(ef.form_id)] = ef; });
    const _splitSig = (sp) => JSON.stringify((sp || []).map((s) => ({ o: s.owner_person_id ? ('i' + s.owner_person_id) : ('e' + (s.external_rep_id || 0)), p: Number(s.percent) || 0, c: Number(s.count) || 0 })).sort((a, b) => (a.o < b.o ? -1 : 1)));
    const map = {};
    for (const f of parsed.data.forms) {
      // Rozparsuj split (key 'i:5'/'e:2' → owner_person_id/external_rep_id), zahoď prázdné.
      const split = [];
      (f.split || []).forEach((s) => {
        let opId = s.owner_person_id || null, exId = s.external_rep_id || null;
        if (!opId && !exId && s.key) {
          if (String(s.key).slice(0, 2) === 'i:') opId = Number(String(s.key).slice(2)) || null;
          else if (String(s.key).slice(0, 2) === 'e:') exId = Number(String(s.key).slice(2)) || null;
        }
        const pct = Math.max(0, Math.round(Number(s.percent) || 0));
        const cnt = Math.max(0, Math.round(Number(s.count) || 0));
        if ((opId || exId) && (pct > 0 || cnt > 0)) split.push({ owner_person_id: opId, external_rep_id: exId, percent: pct, count: cnt });
      });
      // Primární vlastník (zpětná kompatibilita + fallback) = první ze split, jinak z owner_kind.
      let owner_kind = 'none', owner_person_id = null, external_rep_id = null;
      if (split.length) {
        if (split[0].owner_person_id) { owner_kind = 'internal'; owner_person_id = split[0].owner_person_id; }
        else if (split[0].external_rep_id) { owner_kind = 'external'; external_rep_id = split[0].external_rep_id; }
      } else if (f.owner_kind === 'internal' && f.owner_person_id) { owner_kind = 'internal'; owner_person_id = f.owner_person_id; }
      else if (f.owner_kind === 'external' && f.external_rep_id) { owner_kind = 'external'; external_rep_id = f.external_rep_id; }
      // split_since: reset baseline jen když se split (obchodníci/procenta) změnil; jinak zachovej.
      const prev = existMap[String(f.form_id)];
      let split_since = (prev && prev.split_since) ? prev.split_since : null;
      if (split.length >= 2) {
        if (!prev || _splitSig(prev.split) !== _splitSig(split)) split_since = new Date().toISOString();
      } else {
        split_since = null;
      }
      map[f.form_id] = {
        form_id: f.form_id,
        form_name: f.form_name || null,
        owner_kind, owner_person_id, external_rep_id,
        split, split_since,
        campaign: f.campaign || null,
        role: f.role || 'compounder',
        lang: f.lang || null,
        meeting_owner: f.meeting_owner ? String(f.meeting_owner).slice(0, 20) : null, // po domluvení schůzky přiřadit leada této osobě ('jan' nebo ID)
        active: f.active !== false,
      };
    }
    const out = Object.values(map);
    await _fbSaveForms(out, req.user && req.user.id);
    res.json({ ok: true, forms: out });
  } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────────────────
// EXTERNÍ OBCHODNÍCI — ruční agenda. Ukládá se do AppSetting JSON (stejně jako
// Ceník / compounding nastavení), klíč external.sales_reps = pole záznamů.
// ─────────────────────────────────────────────────────────────────────────
const EXTERNAL_REPS_KEY = 'external.sales_reps';

const externalRepSchema = z.object({
  jmeno: z.string().trim().min(1).max(255),
  ico: z.string().trim().max(40).nullable().optional(),
  email: z.string().trim().max(255).nullable().optional(),
  telefon: z.string().trim().max(60).nullable().optional(),
  adresa: z.string().trim().max(400).nullable().optional(),
  sazba: z.number().min(0).max(1000).nullable().optional(),
  zpusob_vypoctu: z.enum(['lokalita', 'celkova', 'fix']).optional(),
  splatnost: z.enum(['podpis', 'provoz', 'mesicne', 'individ']).optional(),
  lokality: z.array(z.string().max(40)).max(2000).optional(),
  stav: z.enum(['aktivni', 'neaktivni', 've_schvalovani']).optional(),
  poznamky: z.string().max(5000).nullable().optional(),
  login: z.string().trim().max(80).nullable().optional(),
  password: z.string().max(200).optional(),
  is_main: z.boolean().optional(), // hlavní externí obchodník (kurátoruje nabídku ostatním)
  min_deals: z.number().int().min(0).max(100000).nullable().optional(), // cílové minimum obchodů
  max_deals: z.number().int().min(0).max(100000).nullable().optional(), // cílové maximum obchodů
});

async function _loadExternalReps() {
  const arr = await getSetting(EXTERNAL_REPS_KEY, { type: 'json', defaultValue: [] });
  return Array.isArray(arr) ? arr : [];
}
async function _saveExternalReps(arr, userId) {
  await setSetting(EXTERNAL_REPS_KEY, arr, {
    type: 'json', scope: 'external',
    description: 'Externí obchodníci — ruční agenda (seznam zástupců, provize, lokality)',
    userId,
  });
}

// Nikdy neposílej hash hesla do frontendu; místo toho příznak has_password.
function _sanitizeRep(r) {
  const c = Object.assign({}, r);
  c.has_password = !!c.password_hash;
  delete c.password_hash; delete c.password;
  return c;
}

// Zaznamenej aktivitu obchodníka: last_seen + volitelně počítadlo (incKey) a řádek do logu (text).
async function _repActivity(repId, text, incKey) {
  try {
    const arr = await _loadExternalReps();
    const i = arr.findIndex((r) => Number(r.id) === repId);
    if (i === -1) return;
    const rep = Object.assign({}, arr[i]);
    const now = new Date().toISOString();
    rep.last_seen_at = now;
    if (incKey) rep[incKey] = (Number(rep[incKey]) || 0) + 1;
    if (text) {
      const act = Array.isArray(rep.activity) ? rep.activity.slice() : [];
      act.unshift({ at: now, text: String(text).slice(0, 200) });
      rep.activity = act.slice(0, 50);
    }
    arr[i] = rep;
    await _saveExternalReps(arr, null);
  } catch (e) { /* aktivita neblokuje hlavní request */ }
}
// Zpracuj login (normalizace + unikátnost) a heslo (bcrypt hash). Mutuje data.
// Vrací { status, error } při chybě, jinak null.
async function _prepRepCredentials(data, arr, selfId) {
  if (data.login !== undefined) {
    const loginNorm = String(data.login || '').trim();
    if (loginNorm) {
      const dup = arr.find((r) => Number(r.id) !== selfId && String(r.login || '').trim().toLowerCase() === loginNorm.toLowerCase());
      if (dup) return { status: 409, error: 'Přihlašovací jméno už používá jiný obchodník.' };
    }
    data.login = loginNorm;
  }
  if (data.password !== undefined) {
    const pw = String(data.password || '');
    if (pw.length >= 4) data.password_hash = await bcrypt.hash(pw, 12);
    else if (pw.length > 0) return { status: 400, error: 'Heslo musí mít aspoň 4 znaky.' };
    delete data.password;
  }
  return null;
}
// Session token externího obchodníka (HMAC, formát id.exp.sig, ~1 rok).
function makeExtRepToken(id, ttlMs) {
  const exp = Date.now() + (ttlMs || 365 * 24 * 3600 * 1000);
  return id + '.' + exp + '.' + hmacSig('extrep:' + id + ':' + exp);
}
function verifyExtRepToken(token) {
  if (!token || typeof token !== 'string') return null;
  const p = String(token).split('.');
  if (p.length !== 3) return null;
  const id = Number(p[0]), exp = Number(p[1]);
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(exp) || !p[2]) return null;
  if (Date.now() > exp) return null;
  return safeEqStr(p[2], hmacSig('extrep:' + id + ':' + exp)) ? id : null;
}

// GET /api/compounder/external-reps — seznam
router.get('/external-reps', requireAuth, async (req, res, next) => {
  try { res.json((await _loadExternalReps()).map(_sanitizeRep)); } catch (err) { next(err); }
});

// POST /api/compounder/external-reps — založ
router.post('/external-reps', requireAuth, async (req, res, next) => {
  try {
    const parsed = externalRepSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Neplatná data obchodníka', detail: parsed.error.flatten() });
    const arr = await _loadExternalReps();
    const id = arr.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1;
    const data = Object.assign({}, parsed.data);
    const cerr = await _prepRepCredentials(data, arr, id);
    if (cerr) return res.status(cerr.status).json({ error: cerr.error });
    const rec = Object.assign({
      id, jmeno: '', ico: '', email: '', telefon: '', adresa: '',
      sazba: null, zpusob_vypoctu: 'lokalita', splatnost: 'individ',
      lokality: [], stav: 'aktivni', poznamky: '', login: '', password_hash: null,
      datum_zalozeni: new Date().toISOString().slice(0, 10),
    }, data, { id });
    arr.push(rec);
    await _saveExternalReps(arr, req.user && req.user.id);
    // Automaticky založ ukázkový self-lead v Compounder portálu (aby obchodník viděl, jak to vypadá)
    try { rec.self_lead_id = await _ensureRepSelfLead(rec); } catch (e) { /* neblokovat vytvoření obchodníka */ }
    res.status(201).json(_sanitizeRep(rec));
  } catch (err) { next(err); }
});

// POST /api/compounder/external-reps/login — přihlášení externího obchodníka (veřejné)
const _repLoginIpLimiter = require('../middleware/rate-limit').createLimiter({ windowMs: 15 * 60e3, max: 40, message: 'Příliš mnoho pokusů o přihlášení. Zkuste to za 15 minut.' });
const _repLoginUserLimiter = require('../middleware/rate-limit').createLimiter({ windowMs: 15 * 60e3, max: 10, keyFn: (req) => 'rep:' + String((req.body && req.body.login) || '').toLowerCase().slice(0, 80), message: 'Příliš mnoho pokusů o přihlášení. Zkuste to za 15 minut.' });
router.post('/external-reps/login', _repLoginIpLimiter, _repLoginUserLimiter, async (req, res, next) => {
  try {
    const login = String((req.body && req.body.login) || '').trim();
    const password = String((req.body && req.body.password) || '');
    if (!login || !password) return res.status(400).json({ error: 'Zadejte přihlašovací jméno a heslo.' });
    const arr = await _loadExternalReps();
    const rep = arr.find((r) => String(r.login || '').trim().toLowerCase() === login.toLowerCase());
    if (!rep || !rep.password_hash || rep.stav !== 'aktivni') return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const ok = await bcrypt.compare(password, rep.password_hash);
    if (!ok) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    await _repActivity(rep.id, 'Přihlášení do portálu', 'logins');
    res.json({ ok: true, token: makeExtRepToken(rep.id), rep: _sanitizeRep(rep) });
  } catch (err) { next(err); }
});

// PUT /api/compounder/external-reps/:id — uprav (i změna stavu = deaktivace)
router.put('/external-reps/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const parsed = externalRepSchema.partial().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Neplatná data obchodníka', detail: parsed.error.flatten() });
    const arr = await _loadExternalReps();
    const i = arr.findIndex((r) => Number(r.id) === id);
    if (i === -1) return res.status(404).json({ error: 'Obchodník nenalezen' });
    const data = Object.assign({}, parsed.data);
    const cerr = await _prepRepCredentials(data, arr, id);
    if (cerr) return res.status(cerr.status).json({ error: cerr.error });
    arr[i] = Object.assign({}, arr[i], data, { id });
    // Hlavních externích obchodníků může být víc — každý má vlastní portfolio (samostatná obchodní větev).
    await _saveExternalReps(arr, req.user && req.user.id);
    // Doplň chybějící ukázkový self-lead i u dříve založených obchodníků
    try { if (!arr[i].self_lead_id) arr[i].self_lead_id = await _ensureRepSelfLead(arr[i]); } catch (e) { /* neblokovat uložení */ }
    res.json(_sanitizeRep(arr[i]));
  } catch (err) { next(err); }
});

// GET /api/compounder/external-reps/:id/preview-links — náhledové odkazy (admin):
// portál obchodníka + jeho Compounder portál (přes ukázkový self-lead). Bez zakládání účtu.
router.get('/external-reps/:id/preview-links', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const arr = await _loadExternalReps();
    const i = arr.findIndex((r) => Number(r.id) === id);
    if (i === -1) return res.status(404).json({ error: 'Obchodník nenalezen' });
    const rep = arr[i];
    let selfLeadId = rep.self_lead_id;
    if (!selfLeadId) { try { selfLeadId = await _ensureRepSelfLead(rep); if (selfLeadId) { arr[i].self_lead_id = selfLeadId; await _saveExternalReps(arr, null); } } catch (e) { /* self-lead volitelný */ } }
    const appBase = (getAppUrl() || '').replace(/\/$/, '');
    const repToken = makeExtRepToken(id, 2 * 3600 * 1000);
    const repPortalUrl = appBase + '/obchodnik-ext/?t=' + encodeURIComponent(repToken);
    const compounderPortalUrl = selfLeadId ? (`${portalBase()}/portal?t=${makePortalToken(Number(selfLeadId))}`) : null;
    res.json({ repPortalUrl, compounderPortalUrl });
  } catch (err) { next(err); }
});

// GET /api/compounder/external-reps/:id/lead-stats — komplexní výkonnostní statistika
// obchodníka z jeho leadů (admin). Trychtýř, stavy, volání, přístupy, portál, rezervace, konverze.
router.get('/external-reps/:id/lead-stats', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const arr = await _loadExternalReps();
    const rep = arr.find((r) => Number(r.id) === id);
    const selfLeadId = rep && rep.self_lead_id ? Number(rep.self_lead_id) : null;
    let leads = await prisma.compounderLead.findMany({
      where: { external_rep_id: id },
      select: { id: true, status: true, created_at: true, last_called_at: true, access_last_sent_at: true, access_sent_count: true, is_test: true },
    });
    // Vynecháme ukázkový self-lead a testovací kontakty.
    leads = leads.filter((l) => !l.is_test && (selfLeadId == null || l.id !== selfLeadId));
    const ids = new Set(leads.map((l) => l.id));
    // První návštěva portálu na leada (portal_view eventy).
    const firstPortal = {};
    if (ids.size) {
      const pv = await prisma.compounderEvent.findMany({ where: { event: 'portal_view' }, select: { props: true, created_at: true }, take: 300000 }).catch(() => []);
      pv.forEach((e) => {
        const lid = (e.props && e.props.lead_id != null) ? Number(e.props.lead_id) : null;
        if (lid == null || !ids.has(lid)) return;
        const t = new Date(e.created_at).getTime();
        if (!firstPortal[lid] || t < firstPortal[lid]) firstPortal[lid] = t;
      });
    }
    // Rezervace jeho leadů.
    let reservedIds = new Set();
    try {
      const resvs = await prisma.locationReservation.findMany({ where: { lead_id: { in: Array.from(ids) }, status: { in: ['reserved', 'active'] } }, select: { lead_id: true } });
      resvs.forEach((r) => reservedIds.add(Number(r.lead_id)));
    } catch (e) { /* rezervace volitelné */ }

    const SENT_STATUSES = ['access_sent', 'schuzka', 'schuzka_online', 'qualified', 'dosledovani', 'converted'];
    const ENGAGED = ['dosledovani', 'qualified', 'schuzka', 'schuzka_online'];
    const LOST = ['nelze_pouzit', 'rejected', 'nezajem'];
    const isToday = (d) => d && new Date(d).toDateString() === new Date().toDateString();
    const startOf = (days) => { const t = new Date(); t.setHours(0, 0, 0, 0); t.setDate(t.getDate() - days); return t.getTime(); };
    const day0 = startOf(0), day7 = startOf(6), day30 = startOf(29);

    const byStatus = {};
    leads.forEach((l) => { const s = l.status || 'new'; byStatus[s] = (byStatus[s] || 0) + 1; });

    const total = leads.length;
    const called = leads.filter((l) => l.last_called_at).length;
    const calledToday = leads.filter((l) => isToday(l.last_called_at)).length;
    const accessSent = leads.filter((l) => l.access_last_sent_at != null || (l.access_sent_count || 0) > 0 || SENT_STATUSES.includes(l.status)).length;
    const onPortal = leads.filter((l) => firstPortal[l.id] != null).length;
    const engaged = leads.filter((l) => ENGAGED.includes(l.status)).length;
    const reserved = leads.filter((l) => reservedIds.has(l.id)).length;
    const converted = leads.filter((l) => l.status === 'converted').length;
    const lost = leads.filter((l) => LOST.includes(l.status)).length;

    // Přírůstky za období (dle data vytvoření leada).
    const createdInRange = (from) => leads.filter((l) => new Date(l.created_at).getTime() >= from).length;
    const calledInRange = (from) => leads.filter((l) => l.last_called_at && new Date(l.last_called_at).getTime() >= from).length;

    // Latence vytvoření → první návštěva portálu.
    const lat = leads.filter((l) => firstPortal[l.id] != null).map((l) => (firstPortal[l.id] - new Date(l.created_at).getTime()) / 86400000).filter((d) => d >= 0).sort((a, b) => a - b);
    const avgDaysToPortal = lat.length ? Math.round((lat.reduce((a, b) => a + b, 0) / lat.length) * 10) / 10 : null;

    res.json({
      total, byStatus,
      called, calledToday, accessSent, onPortal, engaged, reserved, converted, lost,
      convRatePct: total ? Math.round(converted / total * 1000) / 10 : 0,
      portalRatePct: accessSent ? Math.round(onPortal / accessSent * 1000) / 10 : 0,
      avgDaysToPortal,
      funnel: { total, accessSent, onPortal, engaged, reserved, converted },
      newToday: createdInRange(day0), new7: createdInRange(day7), new30: createdInRange(day30),
      calledToday7: calledInRange(day7), calledToday30: calledInRange(day30),
    });
  } catch (err) { next(err); }
});

// DELETE /api/compounder/external-reps/:id — smaž
router.delete('/external-reps/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const arr = await _loadExternalReps();
    const kept = arr.filter((r) => Number(r.id) !== id);
    if (kept.length === arr.length) return res.status(404).json({ error: 'Obchodník nenalezen' });
    await _saveExternalReps(kept, req.user && req.user.id);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Zajistí „ukázkový" lead pro obchodníka (aby viděl portál jako zákazník). Idempotentní.
async function _ensureRepSelfLead(rep) {
  try {
    if (rep.self_lead_id) {
      const ex = await prisma.compounderLead.findUnique({ where: { id: Number(rep.self_lead_id) }, select: { id: true } }).catch(() => null);
      if (ex) return rep.self_lead_id;
    }
    const lead = await prisma.compounderLead.create({
      data: {
        name: (rep.jmeno || 'Obchodník') + ' (ukázka)',
        email: rep.email || null,
        phone: rep.telefon || null,
        role: 'compounder', source: 'obchodnik_ext_self', status: 'new',
        external_rep_id: rep.id,
        visible_sections: 'ekonomika,nabidka',
        visible_templates: 'rezervacni,kupni,servisni',
        show_revenue_stats: true,
        show_example: true, // Investor (nabidka) zapnut → Příklad viditelný ve výchozím stavu
      },
      select: { id: true },
    });
    const arr = await _loadExternalReps();
    const i = arr.findIndex((r) => Number(r.id) === Number(rep.id));
    if (i !== -1) { arr[i] = Object.assign({}, arr[i], { self_lead_id: lead.id }); await _saveExternalReps(arr, null); }
    return lead.id;
  } catch (e) { return rep.self_lead_id || null; }
}

// Serverový výpočet dat portálu externího obchodníka (metriky lokalit + provize).
async function _extRepPortalData(rep) {
  const kiosks = await _sisKiosks().catch(() => []);
  const cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT })) || {};
  const cfgMap = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
  // Společná nabídka (forSale) = základ pro běžného obchodníka; rep.lokality = VIP navíc.
  // HLAVNÍ obchodník má vlastní portfolio, které společnou nabídku NAHRAZUJE (jen jeho lokality).
  const isMainRep = !!rep.is_main;
  const forSaleSet = {}; Object.keys(cfgMap).forEach((c) => { if (cfgMap[c] && cfgMap[c].forSale) forSaleSet[String(c)] = true; });
  const vipList = (Array.isArray(rep.lokality) ? rep.lokality : []).map(String);
  const vipSet = {}; vipList.forEach((c) => { vipSet[c] = true; });
  const codes = isMainRep ? Array.from(new Set(vipList)) : Array.from(new Set(Object.keys(forSaleSet).concat(vipList)));
  // Lokality, které si obchodník sám skryl z nabídky (klikem na svém portálu).
  const hiddenSet = new Set((Array.isArray(rep.hidden_locations) ? rep.hidden_locations : []).map((c) => String(c).toUpperCase()));
  const fx = await fxRatesCzk().catch(() => ({ CZK: 1, EUR: 25 }));
  const eur = fx.EUR || 25;
  const months = Number.isFinite(cs.locationMonths) ? cs.locationMonths : 12;
  const svc = Number.isFinite(cs.servicePct) ? cs.servicePct : 15;
  const en = Number.isFinite(cs.energyPct) ? cs.energyPct : 9.5;
  const priceMode = (cs.locationPriceMode === 'roi') ? 'roi' : 'months';
  const roiPct = Number.isFinite(cs.locationRoiPct) ? cs.locationRoiPct : 25;
  const buybackPct = Number.isFinite(cs.buybackPct) ? cs.buybackPct : 65;
  const buybackYears = Number.isFinite(cs.buybackYears) ? cs.buybackYears : 5;
  const pl = cs.pricelist || {};
  const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : 0;
  const rate = Number(rep.sazba) || 0;
  let resMap = {};
  try {
    const resvs = await prisma.locationReservation.findMany({ where: { kiosk_code: { in: codes }, status: { in: ['reserved', 'active'] } }, select: { kiosk_code: true, status: true, reserved_until: true, fee_until: true, sign_until: true }, orderBy: { created_at: 'desc' } });
    resvs.forEach((r) => { if (!resMap[r.kiosk_code]) resMap[r.kiosk_code] = r; });
  } catch (e) { /* tabulka nemusí existovat */ }
  const rows = codes.map((code) => {
    const isVip = isMainRep ? false : !!(vipSet[code] && !forSaleSet[code]);
    const rv = resMap[String(code)];
    const resObj = rv ? { reserved: true, res_until: (rv.reserved_until || rv.fee_until || rv.sign_until || null), res_status: rv.status } : { reserved: false, res_until: null, res_status: null };
    const k = kiosks.find((x) => String(x.code) === String(code));
    if (!k) return Object.assign({ code, label: '(mimo seznam)', total: null, loc: null, machine: null, yearNet: 0, commission: null, navratnost: null, vip: isVip }, resObj);
    const cfg = cfgMap[code] || {};
    const ver = String(cfg.version || '').toLowerCase();
    const machine = (pl[ver] && pl[ver].eur != null && isFinite(Number(pl[ver].eur))) ? Math.round(Number(pl[ver].eur) * eur) : null;
    const curRate = fx[k.currency || 'CZK'] || 1;
    const obratBez = num(k.avgTop3) / 1.21;
    const servis = num(k.avgTop3) * (svc / 100);
    const najem = (typeof cfg.rentMonthlyCzk === 'number' && isFinite(cfg.rentMonthlyCzk)) ? cfg.rentMonthlyCzk : 0;
    const energie = obratBez * (en / 100);
    let loc;
    if (priceMode === 'roi') {
      if (machine == null) loc = 0;
      else { const cisty = obratBez - servis - najem - energie; const target = cisty * (1200 / (roiPct > 0 ? roiPct : 25)); loc = Math.max(0, target - machine); }
    } else { loc = num(k.avgTop3) * curRate * months; }
    const total = (machine != null) ? (loc + machine) : null;
    const yearNet = (obratBez - servis - najem - energie) * 12;
    let commission = null;
    if (rep.zpusob_vypoctu === 'fix') commission = rate;
    else if (rep.zpusob_vypoctu === 'celkova') commission = Math.round((total || 0) * rate / 100);
    else commission = Math.round((loc || 0) * rate / 100);
    const navratnost = (total > 0 && yearNet > 0) ? (Math.round(total / yearNet * 10) / 10) : null;
    const buyback = (total != null) ? Math.round(total * buybackPct / 100) : null;
    const profit5 = (total != null) ? Math.round(buybackYears * yearNet + total * buybackPct / 100) : null;
    const photo = (cfg.photos && cfg.photos.length) ? cfg.photos[0] : null;
    return Object.assign({ code, label: k.label || code, verze: ver ? ver.toUpperCase() : null, total: total != null ? Math.round(total) : null, loc: Math.round(loc || 0), machine, obrat_bez: Math.round(obratBez), servis: Math.round(servis), servis_pct: svc, najem: Math.round(najem), energie: Math.round(energie), energie_pct: en, yearNet: Math.round(yearNet), profit5, buyback, buyback_pct: buybackPct, buyback_years: buybackYears, commission, navratnost, photo, vip: isVip }, resObj);
  });
  rows.forEach((r) => { r.hidden = hiddenSet.has(String(r.code || '').toUpperCase()); });
  // Skryté lokality se nepočítají do souhrnů (nabídky) — obchodník je z nabídky vyřadil.
  const objem = rows.reduce((a, r) => a + (r.hidden ? 0 : (r.total || 0)), 0);
  const provize = rows.reduce((a, r) => a + (r.hidden ? 0 : (r.commission || 0)), 0);
  const obratSum = rows.reduce((a, r) => a + (r.hidden ? 0 : (r.obrat_bez || 0)), 0);
  // Ceník strojů (bez lokality) — z pricelistu + fotek verzí.
  const _rateM = Number(rep.sazba) || 0;
  const vpMap = (cs.versionPhotos && typeof cs.versionPhotos === 'object') ? cs.versionPhotos : {};
  const machines = ['v2', 'v3', 'v4'].map((v) => {
    const eurP = (pl[v] && pl[v].eur != null && isFinite(Number(pl[v].eur))) ? Number(pl[v].eur) : null;
    if (eurP == null) return null;
    const priceCzk = Math.round(eurP * eur);
    const commission = (rep.zpusob_vypoctu === 'fix') ? _rateM : Math.round(priceCzk * _rateM / 100);
    return { ver: v.toUpperCase(), priceCzk, photo: vpMap[v] || null, commission };
  }).filter(Boolean);
  const dealsCurrent = rows.filter((r) => r.reserved).length; // rozjednané/rezervované = obchody
  return {
    rep: _sanitizeRep(rep),
    is_main: !!rep.is_main,
    lokality: rows,
    machines: machines,
    currency: 'CZK',
    deals: { min: (rep.min_deals != null ? Number(rep.min_deals) : null), max: (rep.max_deals != null ? Number(rep.max_deals) : null), current: dealsCurrent },
    kpi: { pocet: rows.filter((r) => !r.hidden).length, objem: Math.round(objem), provize: Math.round(provize), obrat: Math.round(obratSum), sazba: rep.sazba, zpusob_vypoctu: rep.zpusob_vypoctu, splatnost: rep.splatnost },
  };
}

// GET /api/compounder/external-reps/me — data portálu (token v ?t= nebo Authorization: Bearer)
router.get('/external-reps/me', async (req, res, next) => {
  try {
    const token = String(req.query.t || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '');
    const repId = verifyExtRepToken(token);
    if (!repId) return res.status(401).json({ error: 'Neplatné nebo vypršelé přihlášení.' });
    const arr = await _loadExternalReps();
    const rep = arr.find((r) => Number(r.id) === repId);
    if (!rep) return res.status(404).json({ error: 'Obchodník nenalezen.' });
    if (rep.stav !== 'aktivni') return res.status(403).json({ error: 'Účet není aktivní.' });
    _repActivity(repId).catch(() => {});
    const data = await _extRepPortalData(rep);
    try {
      const selfLeadId = await _ensureRepSelfLead(rep);
      if (selfLeadId) data.self_portal_url = _extPortalBase() + '/portal?t=' + makeLoginToken(selfLeadId, 365 * 24 * 3600 * 1000);
    } catch (e) { /* ukázkový lead je best-effort */ }
    res.json(data);
  } catch (err) { next(err); }
});

// POST /api/compounder/external-reps/me/toggle-location {code} — hlavní obchodník si skryje/zobrazí
// lokalitu ve své nabídce (projeví se jemu i na portálech jeho kontaktů).
router.post('/external-reps/me/toggle-location', async (req, res, next) => {
  try {
    const token = String((req.body && req.body.t) || req.query.t || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '');
    const repId = verifyExtRepToken(token);
    if (!repId) return res.status(401).json({ error: 'Neplatné nebo vypršelé přihlášení.' });
    const code = String((req.body && req.body.code) || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ error: 'Chybí kód lokality' });
    const arr = await _loadExternalReps();
    const i = arr.findIndex((r) => Number(r.id) === repId);
    if (i === -1) return res.status(404).json({ error: 'Obchodník nenalezen.' });
    if (!arr[i].is_main) return res.status(403).json({ error: 'Skrývat lokality může jen hlavní obchodník.' });
    let hid = (Array.isArray(arr[i].hidden_locations) ? arr[i].hidden_locations : []).map((c) => String(c).toUpperCase());
    const idx = hid.indexOf(code);
    if (idx >= 0) hid.splice(idx, 1); else hid.push(code);
    arr[i].hidden_locations = hid;
    await _saveExternalReps(arr, null);
    res.json({ ok: true, hidden_locations: hid, hidden: idx < 0 });
  } catch (err) { next(err); }
});

// POST /api/compounder/external-reps/:id/send-login — pošle přihlašovací údaje e-mailem
router.post('/external-reps/:id/send-login', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const arr = await _loadExternalReps();
    const rep = arr.find((r) => Number(r.id) === id);
    if (!rep) return res.status(404).json({ error: 'Obchodník nenalezen.' });
    if (!rep.email) return res.status(400).json({ error: 'Obchodník nemá vyplněný e-mail.' });
    if (!rep.login) return res.status(400).json({ error: 'Obchodník nemá nastavené přihlašovací jméno.' });
    const base = (process.env.COMPOUNDER_BASE_URL || 'https://www.compounder.world').replace(/\/+$/, '');
    const portalUrl = base + '/obchodnik-ext';
    const autoUrl = portalUrl + '?t=' + encodeURIComponent(makeExtRepToken(rep.id, 30 * 24 * 3600 * 1000));
    const from = compounderMailFrom();
    const jmeno = String(rep.jmeno || '').trim();
    const body = 'Dobrý den' + (jmeno ? (', ' + jmeno) : '') + ',\n\n'
      + 'zde je přístup do vašeho obchodního portálu.\n\n'
      + 'Adresa portálu: ' + portalUrl + '\n'
      + 'Přihlašovací jméno: ' + rep.login + '\n'
      + 'Heslo vám bylo předáno zvlášť.\n\n'
      + 'Tlačítkem níže se přihlásíte jedním klikem (odkaz je platný 30 dní a je osobní — nesdílejte ho).';
    await sendMail({
      to: rep.email, from, fromName: compounderMailFromName(),
      replyTo: process.env.COMPOUNDER_MAIL_REPLYTO || from,
      brand: 'compounder',
      subject: 'Přístup do portálu obchodníka',
      preheader: 'Vaše přihlašovací údaje a odkaz na portál.',
      body,
      link: autoUrl,
      linkLabel: 'Otevřít portál obchodníka',
    });
    // Zaznamenej odeslání do záznamu obchodníka.
    const i = arr.findIndex((r) => Number(r.id) === id);
    if (i !== -1) { arr[i] = Object.assign({}, arr[i], { login_sent_at: new Date().toISOString(), login_sent_count: (Number(arr[i].login_sent_count) || 0) + 1 }); await _saveExternalReps(arr, req.user && req.user.id); }
    res.json({ ok: true, email: rep.email });
  } catch (err) { next(err); }
});

// ─── Kontakty externího obchodníka (token, portál obchodníka) ────────────────
function _extRepTokenFrom(req) {
  return String((req.body && req.body.t) || req.query.t || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '');
}
function _extPortalBase() {
  return (process.env.COMPOUNDER_BASE_URL || 'https://www.compounder.world').replace(/\/+$/, '');
}

// Do-not-contact: kontakt je blokovaný, pokud jeho e-mail nebo telefon je v compounder_blocklist.
async function _isBlocked(email, phone) {
  const em = String(email || '').trim().toLowerCase();
  const ph = String(phone || '').replace(/\D/g, '').slice(-9);
  if (!em && !(ph && ph.length >= 6)) return false;
  // Porovnávej NORMALIZOVANĚ (e-mail lowercase, telefon posledních 9 číslic) — shodně s odznakem ❗
  // (_annotateBlacklist). Jinak by se ❗ ukazoval, ale blokace/hláška by se nespustila.
  let rows = [];
  try { rows = await prisma.compounderBlocklist.findMany({ select: { email: true, phone: true } }); } catch (e) { return false; }
  for (const r of rows) {
    if (em && r.email && String(r.email).trim().toLowerCase() === em) return true;
    if (ph && ph.length >= 6 && r.phone) { const rp = String(r.phone).replace(/\D/g, '').slice(-9); if (rp.length >= 6 && rp === ph) return true; }
  }
  return false;
}

// Označí leady příznakem blacklisted (shoda e-mailu/telefonu s black listem) — jedním dotazem.
async function _annotateBlacklist(leads) {
  if (!leads || !leads.length) return;
  let rows = [];
  try { rows = await prisma.compounderBlocklist.findMany({ select: { email: true, phone: true } }); } catch (e) { return; }
  const emails = new Set();
  const phones = new Set();
  rows.forEach((r) => {
    if (r.email) emails.add(String(r.email).trim().toLowerCase());
    if (r.phone) { const p = String(r.phone).replace(/\D/g, '').slice(-9); if (p.length >= 6) phones.add(p); }
  });
  if (!emails.size && !phones.size) return;
  leads.forEach((l) => {
    const em = String(l.email || '').trim().toLowerCase();
    const ph = String(l.phone || '').replace(/\D/g, '').slice(-9);
    l.blacklisted = !!((em && emails.has(em)) || (ph && ph.length >= 6 && phones.has(ph)));
  });
}

// GET /api/compounder/blocklist?search=&limit=&offset= — výpis do-not-contact seznamu
router.get('/blocklist', requireAuth, async (req, res, next) => {
  try {
    const q = String(req.query.search || '').trim();
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    let where = {};
    if (q) {
      const or = [{ email: { contains: q.toLowerCase() } }, { name: { contains: q, mode: 'insensitive' } }];
      const ph = q.replace(/\D/g, '');
      if (ph) or.push({ phone: { contains: ph } });
      where = { OR: or };
    }
    const [total, items] = await Promise.all([
      prisma.compounderBlocklist.count({ where }),
      prisma.compounderBlocklist.findMany({ where, orderBy: { id: 'asc' }, skip: offset, take: limit, select: { id: true, name: true, email: true, phone: true, note: true } }),
    ]);
    res.json({ total, items });
  } catch (err) { next(err); }
});

// POST /api/compounder/blocklist — ruční přidání záznamu
router.post('/blocklist', requireAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 160) || null;
    const email = String(b.email || '').trim().toLowerCase() || null;
    const phone = String(b.phone || '').replace(/\D/g, '').slice(-9) || null;
    if (!email && !phone) return res.status(400).json({ error: 'Zadej e-mail nebo telefon.' });
    const rec = await prisma.compounderBlocklist.create({ data: { name, email, phone, note: 'ručně' } });
    res.status(201).json(rec);
  } catch (err) { next(err); }
});

// DELETE /api/compounder/blocklist/:id — odebrání záznamu
router.delete('/blocklist/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné ID' });
    await prisma.compounderBlocklist.delete({ where: { id } }).catch(() => null);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /api/compounder/external-reps/me/leads — vlastní kontakty
router.get('/external-reps/me/leads', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const where = { external_rep_id: repId };
    if (req.query.status) where.status = String(req.query.status);
    if (req.query.search) { const q = String(req.query.search); where.OR = [{ name: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }]; }
    const leads = await prisma.compounderLead.findMany({ where, orderBy: { created_at: 'desc' }, take: 500 });
    await enrichWarmth(leads);
    await _annotateBlacklist(leads).catch(() => {});
    const base = _extPortalBase();
    leads.forEach((l) => { l.portal_url = base + '/portal?t=' + makeLoginToken(l.id); });
    res.json(leads);
  } catch (err) { next(err); }
});

// POST /api/compounder/external-reps/me/leads/:id/called — zaznamená vytočení kontaktu.
router.post('/external-reps/me/leads/:id/called', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const lead = await prisma.compounderLead.findFirst({ where: { id, external_rep_id: repId }, select: { id: true } });
    if (!lead) return res.status(404).json({ error: 'Kontakt nenalezen.' });
    const upd = await prisma.compounderLead.update({ where: { id }, data: { last_called_at: new Date() }, select: { last_called_at: true } });
    res.json({ ok: true, last_called_at: upd.last_called_at });
  } catch (err) { next(err); }
});

// POST /api/compounder/external-reps/me/leads — nový kontakt (do Compounderu, označený jako od externího obchodníka)
router.post('/external-reps/me/leads', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 255);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 255);
    const phone = b.phone ? String(b.phone).trim().slice(0, 40) : null;
    const lang = b.lang ? String(b.lang).trim().toLowerCase().slice(0, 10) : null;
    if (email && email.indexOf('@') === -1) return res.status(400).json({ error: 'Neplatný e-mail.' });
    if (!email && !phone) return res.status(400).json({ error: 'Zadej aspoň e-mail nebo telefon.' });
    const dupOr = [];
    if (email) dupOr.push({ email: { equals: email, mode: 'insensitive' } });
    if (phone) dupOr.push({ phone: phone });
    if (name) dupOr.push({ name: { equals: name, mode: 'insensitive' } });
    const existing = dupOr.length ? await prisma.compounderLead.findFirst({ where: { OR: dupOr }, select: { id: true } }) : null;
    if (existing) return res.status(409).json({ error: 'Tento kontakt už je v systému.' });
    // Black list: kontakt se ULOŽÍ interně (přiřadí se Janovi, mimo pipeline obchodníka, stav „Nelze použít"),
    // ale obchodníkovi řekneme, že ho nelze použít. My ho v databázi uvidíme.
    if (await _isBlocked(email, phone)) {
      const jid = await _blacklistOwnerId();
      await prisma.compounderLead.create({
        data: { name: name || email || phone, email: email || null, role: 'compounder', lang, phone, source: 'obchodnik_ext', status: 'nelze_pouzit', owner_person_id: jid || null, external_rep_id: null, notes: 'Zadal externí obchodník #' + repId + ' — kontakt je na BLACK LISTU (neoslovovat).' },
        select: { id: true },
      }).catch(() => {});
      _repActivity(repId, 'Pokus o kontakt z black listu (nelze použít): ' + (name || email || phone || ''), 'contacts_created').catch(() => {});
      return res.status(200).json({ ok: true, blacklisted: true, message: 'Tento kontakt je na black listu — nelze ho použít.' });
    }
    const lead = await prisma.compounderLead.create({
      data: { name: name || email || phone, email: email || null, role: 'compounder', lang, phone, source: 'obchodnik_ext', status: 'new', external_rep_id: repId },
      select: { id: true, name: true, email: true, phone: true, status: true },
    });
    _repActivity(repId, 'Založil kontakt: ' + (lead.name || ''), 'contacts_created').catch(() => {});
    res.status(201).json({ ok: true, lead, portal_url: _extPortalBase() + '/portal?t=' + makeLoginToken(lead.id) });
  } catch (err) { next(err); }
});

// PATCH /api/compounder/external-reps/me/leads/:id — změna stavu / poznámky / aktivita (jen vlastní)
router.patch('/external-reps/me/leads/:id', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, external_rep_id: true, activity_log: true, visible_sections: true } });
    if (!lead || lead.external_rep_id !== repId) return res.status(404).json({ error: 'Kontakt nenalezen.' });
    const b = req.body || {};
    const data = {};
    if (b.status && ['new', 'contacted', 'qualified', 'converted', 'rejected'].indexOf(b.status) !== -1) data.status = b.status;
    if (b.notes !== undefined) data.notes = (b.notes === null) ? null : String(b.notes).slice(0, 5000);
    if (b.activity) { const line = '[' + new Date().toLocaleString('cs-CZ') + '] ' + String(b.activity).slice(0, 500); data.activity_log = (lead.activity_log ? (lead.activity_log + '\n') : '') + line; }
    if (b.sections !== undefined) {
      const a = Array.isArray(b.sections) ? b.sections : String(b.sections || '').split(',');
      const cleaned = a.map((x) => String(x).trim()).filter(Boolean);
      data.visible_sections = cleaned.join(',');
      // Měkký default: nové zpřístupnění Investoru (nabidka) zapne i sekci „Příklad".
      const hadNabidka = String(lead.visible_sections || '').split(',').map((s) => s.trim()).includes('nabidka');
      if (cleaned.includes('nabidka') && !hadNabidka) data.show_example = true;
    }
    if (b.templates !== undefined) { const a = Array.isArray(b.templates) ? b.templates : String(b.templates || '').split(','); data.visible_templates = a.map((x) => String(x).trim()).filter(Boolean).join(','); }
    if (b.show_revenue_stats !== undefined) data.show_revenue_stats = !!b.show_revenue_stats;
    if (b.pradlomat_version && ['V2', 'V3', 'BOTH', 'PROVOZ'].indexOf(b.pradlomat_version) !== -1) data.pradlomat_version = b.pradlomat_version;
    if (typeof b.eco_no_price !== 'undefined') data.eco_no_price = !!b.eco_no_price;
    const upd = await prisma.compounderLead.update({ where: { id }, data });
    _repActivity(repId, 'Upravil kontakt #' + id, null).catch(() => {});
    res.json({ ok: true, lead: upd });
  } catch (err) { next(err); }
});

// POST /api/compounder/external-reps/me/leads/:id/offer — HLAVNÍ externí obchodník
// nastaví individuální (VIP) nabídku lokalit jednomu svému kontaktu. Vybírat lze POUZE
// z lokalit přiřazených tomuto hlavnímu obchodníkovi (jeho portfolio rep.lokality).
// Body: { codes: ['00015CZ', ...] } — kompletní množina (nahradí extra_offers).
router.post('/external-reps/me/leads/:id/offer', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const arr = await _loadExternalReps();
    const rep = arr.find((r) => Number(r.id) === repId);
    if (!rep) return res.status(404).json({ error: 'Obchodník nenalezen.' });
    if (!rep.is_main) return res.status(403).json({ error: 'Individuální nabídku může vytvořit jen hlavní obchodník.' });
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, external_rep_id: true } });
    if (!lead || lead.external_rep_id !== repId) return res.status(404).json({ error: 'Kontakt nenalezen.' });
    // Portfolio hlavního obchodníka = povolené kódy.
    const allowed = new Set((Array.isArray(rep.lokality) ? rep.lokality : []).map((c) => String(c).trim().toUpperCase()).filter(Boolean));
    const req_codes = Array.isArray(req.body && req.body.codes) ? req.body.codes : [];
    const clean = Array.from(new Set(req_codes.map((c) => String(c).trim().toUpperCase()).filter(Boolean))).filter((c) => allowed.has(c));
    const extra = clean.join(',');
    const upd = await prisma.compounderLead.update({ where: { id }, data: { extra_offers: extra }, select: { id: true, extra_offers: true } });
    _repActivity(repId, 'Nastavil VIP nabídku lokalit (' + (clean.length || 0) + ') kontaktu #' + id, null).catch(() => {});
    res.json({ ok: true, extra_offers: upd.extra_offers });
  } catch (err) { next(err); }
});

// POST /api/compounder/external-reps/me/leads/:id/send-access — pošle zákazníkovi přístup e-mailem (jen vlastní)
router.post('/external-reps/me/leads/:id/send-access', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, name: true, email: true, lang: true, external_rep_id: true } });
    if (!lead || lead.external_rep_id !== repId) return res.status(404).json({ error: 'Kontakt nenalezen.' });
    if (!lead.email) return res.status(400).json({ error: 'Kontakt nemá e-mail.' });
    const url = `${portalBase()}/portal?t=${makeLoginToken(lead.id)}`;
    await sendPortalLogin({ name: lead.name, email: lead.email, lang: lead.lang }, url);
    const updated = await prisma.compounderLead.update({ where: { id }, data: { access_sent_count: { increment: 1 }, access_last_sent_at: new Date() }, select: { access_sent_count: true, access_last_sent_at: true } });
    _repActivity(repId, 'Odeslal přístup e-mailem: ' + (lead.name || lead.email), null).catch(() => {});
    res.json({ ok: true, access_sent_count: updated.access_sent_count, access_last_sent_at: updated.access_last_sent_at });
  } catch (err) { next(err); }
});

// POST /api/compounder/external-reps/me/leads/:id/access-link — přístupový odkaz + text pro WhatsApp (jen vlastní)
router.post('/external-reps/me/leads/:id/access-link', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, name: true, phone: true, lang: true, external_rep_id: true } });
    if (!lead || lead.external_rep_id !== repId) return res.status(404).json({ error: 'Kontakt nenalezen.' });
    if (!lead.phone) return res.status(400).json({ error: 'Kontakt nemá telefon.' });
    const url = `${portalBase()}/portal?t=${makeLoginToken(lead.id)}`;
    const code = String(lead.lang || 'cs').toLowerCase().split(/[-_]/)[0];
    const msgFn = WA_MSG[code] || WA_MSG.cs;
    const flyerFn = FLYER_LINE[code] || FLYER_LINE.cs;
    const message = msgFn(lead.name || '', url) + '\n\n' + flyerFn(flyerImageUrl());
    let wa = String(lead.phone).replace(/[^\d]/g, ''); if (wa.startsWith('00')) wa = wa.slice(2);
    const updated = await prisma.compounderLead.update({ where: { id }, data: { access_sent_count: { increment: 1 }, access_last_sent_at: new Date() }, select: { access_sent_count: true, access_last_sent_at: true } });
    _repActivity(repId, 'Poslal přístup na WhatsApp: ' + (lead.name || ''), null).catch(() => {});
    res.json({ ok: true, url, phone: wa, message, access_sent_count: updated.access_sent_count, access_last_sent_at: updated.access_last_sent_at });
  } catch (err) { next(err); }
});

// GET /api/compounder/external-reps/me/leads/:id/activity — cesta zákazníka / analytika (jen vlastní)
router.get('/external-reps/me/leads/:id/activity', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, external_rep_id: true } });
    if (!lead || lead.external_rep_id !== repId) return res.status(404).json({ error: 'Kontakt nenalezen.' });
    const reg = await prisma.compounderEvent.findFirst({ where: { event: 'register_success', props: { path: ['lead_id'], equals: id } }, orderBy: { created_at: 'asc' }, select: { sid: true } });
    const or = [{ props: { path: ['lead_id'], equals: id } }];
    if (reg && reg.sid) or.push({ sid: reg.sid });
    const events = (await prisma.compounderEvent.findMany({ where: { OR: or }, orderBy: { created_at: 'desc' }, take: 500 })).reverse();
    const sections = {}; let portalOpened = false; let totalMs = 0;
    events.forEach((e) => { const p = e.props || {}; if (e.event === 'section_view' && p.section) sections[p.section] = (sections[p.section] || 0) + 1; if (e.event === 'portal_view') portalOpened = true; if ((e.event === 'page_leave' || e.event === 'visit_end') && p.ms) totalMs += Number(p.ms) || 0; });
    res.json({ count: events.length, portalOpened, totalMs, sections, events: events.map((e) => ({ event: e.event, props: e.props, at: e.created_at })) });
  } catch (err) { next(err); }
});

// GET /api/compounder/external-reps/me/profile — vlastní profil obchodníka
router.get('/external-reps/me/profile', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const arr = await _loadExternalReps();
    const rep = arr.find((r) => Number(r.id) === repId);
    if (!rep) return res.status(404).json({ error: 'Nenalezeno.' });
    res.json({
      jmeno: rep.jmeno || '', login: rep.login || '',
      email: rep.email || '', telefon: rep.telefon || '', adresa: rep.adresa || '',
      fakturacni_adresa: rep.fakturacni_adresa || '',
      notify_email: rep.notify_email || '',
      notify_contact_open: !!rep.notify_contact_open,
      notify_contact_request: rep.notify_contact_request !== false,
      notify_reservation: rep.notify_reservation !== false,
      has_password: !!rep.password_hash,
    });
  } catch (err) { next(err); }
});

// PUT /api/compounder/external-reps/me/profile — úprava vlastního profilu
router.put('/external-reps/me/profile', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const b = req.body || {};
    const arr = await _loadExternalReps();
    const i = arr.findIndex((r) => Number(r.id) === repId);
    if (i === -1) return res.status(404).json({ error: 'Nenalezeno.' });
    const rep = Object.assign({}, arr[i]);
    if (b.email !== undefined) rep.email = String(b.email || '').trim().slice(0, 255) || null;
    if (b.telefon !== undefined) rep.telefon = String(b.telefon || '').trim().slice(0, 60) || null;
    if (b.adresa !== undefined) rep.adresa = String(b.adresa || '').trim().slice(0, 400) || null;
    if (b.fakturacni_adresa !== undefined) rep.fakturacni_adresa = String(b.fakturacni_adresa || '').trim().slice(0, 400) || null;
    if (b.notify_email !== undefined) rep.notify_email = String(b.notify_email || '').trim().slice(0, 255) || null;
    if (b.notify_contact_open !== undefined) rep.notify_contact_open = !!b.notify_contact_open;
    if (b.notify_contact_request !== undefined) rep.notify_contact_request = !!b.notify_contact_request;
    if (b.notify_reservation !== undefined) rep.notify_reservation = !!b.notify_reservation;
    arr[i] = rep;
    await _saveExternalReps(arr, null);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// POST /api/compounder/external-reps/me/password — změna vlastního hesla
router.post('/external-reps/me/password', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const pw = String((req.body && req.body.password) || '');
    if (pw.length < 4) return res.status(400).json({ error: 'Heslo musí mít aspoň 4 znaky.' });
    const arr = await _loadExternalReps();
    const i = arr.findIndex((r) => Number(r.id) === repId);
    if (i === -1) return res.status(404).json({ error: 'Nenalezeno.' });
    arr[i] = Object.assign({}, arr[i], { password_hash: await bcrypt.hash(pw, 12) });
    await _saveExternalReps(arr, null);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /api/compounder/external-reps/me/leads/:id/offer-preview — nabídka lokalit, kterou lead vidí (jen vlastní)
router.get('/external-reps/me/leads/:id/offer-preview', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const id = Number(req.params.id);
    const lead = await prisma.compounderLead.findUnique({ where: { id }, select: { id: true, external_rep_id: true } });
    if (!lead || lead.external_rep_id !== repId) return res.status(404).json({ error: 'Kontakt nenalezen.' });
    res.json(await buildOfferedLocations(id, { includeHidden: true }));
  } catch (err) { next(err); }
});

// GET /api/compounder/external-reps/me/kiosk-revenue?code=&t= — tržby lokality pro obchodníka
router.get('/external-reps/me/kiosk-revenue', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const code = String(req.query.code || '').trim();
    if (!code) return res.status(400).json({ error: 'Chybí kód lokality.' });
    const arr = await _loadExternalReps();
    const rep = arr.find((r) => Number(r.id) === repId);
    if (!rep) return res.status(404).json({ error: 'Obchodník nenalezen.' });
    const cfgMap = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
    const isVip = Array.isArray(rep.lokality) && rep.lokality.map(String).indexOf(code) !== -1;
    const isOffered = !!(cfgMap[code] && cfgMap[code].forSale);
    if (!isVip && !isOffered) return res.status(403).json({ error: 'K této lokalitě nemáte přístup.' });
    _repActivity(repId, 'Zobrazil tržby: ' + code, 'revenue_views').catch(() => {});
    const data = await _computeKioskRevenue(code, req.query.fresh === '1');
    return res.json(data);
  } catch (err) {
    if (err.code === 'SIS_NOT_CONFIGURED') return res.status(503).json({ error: 'SIS API není nakonfigurováno.' });
    if (err.code === 'BAD_CODE') return res.status(400).json({ error: 'Neplatný kód kiosku.' });
    return next(err);
  }
});

// GET /api/compounder/external-reps/me/kiosk-revenue/transactions?code=&period=&t= — drill-down transakcí
router.get('/external-reps/me/kiosk-revenue/transactions', async (req, res, next) => {
  try {
    const repId = verifyExtRepToken(_extRepTokenFrom(req));
    if (!repId) return res.status(401).json({ error: 'Neplatné přihlášení.' });
    const code = String(req.query.code || '').trim();
    const period = String(req.query.period || '').trim();
    if (!code) return res.status(400).json({ error: 'Chybí kód lokality.' });
    const arr = await _loadExternalReps();
    const rep = arr.find((r) => Number(r.id) === repId);
    if (!rep) return res.status(404).json({ error: 'Obchodník nenalezen.' });
    const cfgMap = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
    const isVip = Array.isArray(rep.lokality) && rep.lokality.map(String).indexOf(code) !== -1;
    const isOffered = !!(cfgMap[code] && cfgMap[code].forSale);
    if (!isVip && !isOffered) return res.status(403).json({ error: 'K této lokalitě nemáte přístup.' });
    const data = await _computeKioskPeriodTx(code, period);
    return res.json(data);
  } catch (err) {
    if (err.code === 'SIS_NOT_CONFIGURED') return res.status(503).json({ error: 'SIS API není nakonfigurováno.' });
    if (err.code === 'BAD_CODE' || err.code === 'BAD_PERIOD') return res.status(400).json({ error: 'Neplatný vstup.' });
    return next(err);
  }
});

// POST /api/compounder/kiosk-config/:code/photos → nahraje až 3 fotky lokality do R2
router.post('/kiosk-config/:code/photos', requireAuth, kioskPhotoUpload.array('photos', 3), async (req, res, next) => {
  try {
    const code = String(req.params.code || '').trim().slice(0, 40);
    if (!code) return res.status(400).json({ error: 'Chybí kód lokality' });
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'Žádné soubory' });

    const map = await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} });
    const next_ = (map && typeof map === 'object') ? { ...map } : {};
    const cur = next_[code] || {};
    const photos = Array.isArray(cur.photos) ? cur.photos.slice() : [];
    const newUrls = [];

    for (const f of files) {
      if (photos.length >= 3) break;
      if (!/^image\//.test(f.mimetype || '')) continue;
      const ext = (f.mimetype === 'image/png') ? '.png' : (f.mimetype === 'image/webp') ? '.webp' : '.jpg';
      const key = 'compounding/' + code + '/' + crypto.randomUUID() + ext;
      const { url } = await r2Put(key, f.buffer, f.mimetype);
      if (url) { photos.push(url); newUrls.push(url); }
    }

    // Automatická detekce středu prádlomatu u nových fotek (Claude vision).
    const focusMap = (cur.photoFocus && typeof cur.photoFocus === 'object') ? { ...cur.photoFocus } : {};
    try {
      const { detectPhotoFocus } = require('../services/compounder/photo-focus');
      for (const u of newUrls) { const fp = await detectPhotoFocus(u); if (fp) focusMap[u] = fp; }
    } catch (e) { /* detekce je best-effort */ }

    next_[code] = { ...cur, photos: photos.slice(0, 3), photoFocus: focusMap };
    await setSetting(COMPOUNDING_KIOSKS_KEY, next_, {
      type: 'json', scope: 'compounding',
      description: 'Compounding — per-lokalita: verze kiosku + nájem + fotky',
      userId: req.user && req.user.id,
    });
    res.json({ ok: true, code, photos: next_[code].photos });
  } catch (err) {
    if (err && err.status === 503) return res.status(503).json({ error: 'Úložiště fotek (R2) není nakonfigurované.' });
    next(err);
  }
});

// POST /api/compounder/version-photo/:ver → nahraje obrázek verze kiosku (v2/v3/v4) do R2
router.post('/version-photo/:ver', requireAuth, kioskPhotoUpload.single('photo'), async (req, res, next) => {
  try {
    const ver = String(req.params.ver || '').toLowerCase();
    if (['v2', 'v3', 'v4'].indexOf(ver) === -1) return res.status(400).json({ error: 'Neplatná verze.' });
    const fl = req.file;
    if (!fl || !/^image\//.test(fl.mimetype || '')) return res.status(400).json({ error: 'Nahraj obrázek.' });
    const ext = (fl.mimetype === 'image/png') ? '.png' : (fl.mimetype === 'image/webp') ? '.webp' : '.jpg';
    const key = 'compounding/versions/' + ver + '-' + crypto.randomUUID() + ext;
    const { url } = await r2Put(key, fl.buffer, fl.mimetype);
    if (!url) return res.status(503).json({ error: 'Úložiště (R2) není nakonfigurované.' });
    const cs = (await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT })) || {};
    const vp = (cs.versionPhotos && typeof cs.versionPhotos === 'object') ? { ...cs.versionPhotos } : {};
    vp[ver] = url;
    await setSetting(COMPOUNDING_SETTINGS_KEY, { ...cs, versionPhotos: vp }, { type: 'json', scope: 'compounding', description: 'Compounding — nastavení + fotky verzí', userId: req.user && req.user.id });
    res.json({ ok: true, ver, url });
  } catch (err) {
    if (err && err.status === 503) return res.status(503).json({ error: 'Úložiště (R2) není nakonfigurované.' });
    next(err);
  }
});

// Notifikace na nový lead. Cíl = env COMPOUNDER_NOTIFY_USER_ID (konkrétní kompetentní
// osoba), jinak fallback na všechny super-adminy (ať Tomáš dostane upozornění i bez configu).
// Vytvoří in-app notifikaci (zvonek + SSE realtime); chyba se jen zaloguje.
// Cíloví uživatelé notifikací = Jan & Tomáš (COMPOUNDER_OWNER_EMAILS / _IDS),
// fallback super-admini. Sdíleno pro nový lead i žádost o kontakt.
async function resolveOwnerUserIds() {
  const envIds = (process.env.COMPOUNDER_NOTIFY_USER_IDS || '')
    .split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  if (envIds.length) return envIds;
  const ownerEmails = (process.env.COMPOUNDER_OWNER_EMAILS || 'jan.holy@bestseries.cz,tomas.holy@bestseries.cz')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const persons = await prisma.person.findMany({
    where: { user_id: { not: null }, OR: ownerEmails.map((e) => ({ email: { equals: e, mode: 'insensitive' } })) },
    select: { user_id: true },
  });
  const ids = persons.map((p) => p.user_id).filter(Boolean);
  if (ids.length) return ids;
  const admins = await prisma.user.findMany({ where: { is_super_admin: true }, select: { id: true } });
  return admins.map((u) => u.id);
}
async function notifyNewLead(leadId, d) {
  const userIds = await resolveOwnerUserIds();
  const roleLabel = d.role === 'distributor' ? 'Distributor' : 'Compounder';
  for (const userId of userIds) {
    await createNotification({
      userId,
      type: 'compounder_lead',
      title: `🌐 Nový Compounder lead: ${d.name}`,
      body: `${roleLabel} — ${d.email}`,
      link: '/modules/prodejni-objednavky/index.html',
      meta: { lead_id: leadId, role: d.role, email: d.email },
    });
  }
}

// ─── Compounder Portal — magic-link token (HMAC, bez DB sloupce) ─────────────
function portalSecret() {
  return process.env.COMPOUNDER_TOKEN_SECRET || process.env.JWT_SECRET || 'compounder-portal-secret';
}
// Základ URL pro odkazy na AI specialistu. Lze přesměrovat na vlastní doménu
// (env COMPOUNDER_SPECIALIST_BASE, např. https://pradlomaty.info); jinak = portalBase().
function specialistBase() {
  const b = process.env.COMPOUNDER_SPECIALIST_BASE;
  return (b && String(b).trim()) ? String(b).trim().replace(/\/+$/, '') : portalBase();
}
// Veřejná URL letáku/prospektu (obrázek). Servíruje se z Compounder statiky na
// doméně specialisty (pradlomaty.info/ai/letak.png). Vkládá se do portálových e-mailů
// a jako odkaz do SMS/WhatsApp zpráv při zaslání přístupu na portál.
function flyerImageUrl() {
  return specialistBase() + '/ai/letak.png';
}
// Krátký odkaz na specialistu s označením kanálu (sms|email) — pro A/B srovnání.
function specialistShortLink(id, channel) {
  const ch = channel === 'email' ? 'email' : 'sms';
  return specialistBase() + '/s/' + makeShortCode(id) + '?c=' + ch;
}
// Základ URL pro „cestu k rozhodnutí" (pradlomaty.info). Env COMPOUNDER_SCHUZKA_BASE,
// jinak specialistBase() (obvykle taky pradlomaty.info).
function schuzkaBase() {
  const b = process.env.COMPOUNDER_SCHUZKA_BASE;
  return (b && String(b).trim()) ? String(b).trim().replace(/\/+$/, '') : specialistBase();
}
// Krátký odkaz /c/<kód> → stránka /home?t=<token> (kalendář rezervace, spáruje leada).
// channel: 'sms' (default, bez parametru) | 'email' (?c=email) — ať jde poznat, odkud lead přišel.
function schuzkaShortLink(id, channel) {
  return schuzkaBase() + '/c/' + makeShortCode(id) + (channel === 'email' ? '?c=email' : '');
}
function shortCodeToCestaUrl(code, channel) {
  const id = verifyShortCode(code);
  if (!id) return null;
  const ch = channel === 'email' ? 'email' : 'sms';
  // Klik na odkaz = „otevřel odkaz" (jen první otevření; rezervace ho už nepřepisuje) + kanál do eventů.
  prisma.compounderLead.updateMany({ where: { id, schuzka_opened_at: null }, data: { schuzka_opened_at: new Date() } }).catch(() => {});
  prisma.compounderEvent.create({ data: { sid: 'server', event: 'schuzka_open', path: '/c', props: { lead_id: id, ch } } }).catch(() => {});
  try { require('../services/ads/funnel-events').record('landing', id, { variant: 'schuzka', channel: ch }); } catch (e) { /* best-effort */ }
  return schuzkaBase() + '/home?t=' + makePortalToken(id);
}
function portalBase() {
  return (process.env.COMPOUNDER_BASE_URL || 'https://www.compounder.world').replace(/\/+$/, '');
}
function hmacSig(payload) {
  return crypto.createHmac('sha256', portalSecret()).update(payload).digest('base64url');
}
function safeEqStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
// Permanentní token (registrace) — formát: id.sig
function makePortalToken(leadId) {
  return leadId + '.' + hmacSig('compounder:' + leadId);
}
// Krátký kód pro zkrácený odkaz /s/<kód> → base36(id) + '.' + 8 znaků podpisu. Šetří délku SMS.
function makeShortCode(leadId) {
  const id = Number(leadId);
  return id.toString(36) + '.' + hmacSig('short:' + id).slice(0, 8);
}
function verifyShortCode(code) {
  const s = String(code || '');
  const i = s.lastIndexOf('.');
  if (i < 1) return null;
  const id = parseInt(s.slice(0, i), 36);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (!safeEqStr(s.slice(i + 1), hmacSig('short:' + id).slice(0, 8))) return null;
  return id;
}
// Z krátkého kódu vyrobí cílovou adresu AI specialisty (pro přesměrování /s/<kód>).
// channel (sms|email) se předá dál, ať /ai stránka zaznamená otevření dle kanálu.
function shortCodeToAiUrl(code, channel) {
  if (String(code || '') === makeShortCode(0)) return specialistBase() + '/ai?test=1'; // testovací e-mail z editoru funelu (bez leada)
  const id = verifyShortCode(code);
  if (!id) return null;
  try { require('../services/ads/funnel-events').record('landing', id, { variant: 'specialist', channel: channel === 'email' ? 'email' : 'sms' }); } catch (e) { /* best-effort */ }
  const ch = (channel === 'sms' || channel === 'email') ? ('&c=' + channel) : '';
  return specialistBase() + '/ai?t=' + makePortalToken(id) + ch;
}
// Zpřístupníme app.js (přesměrování /s/<kód> na compounder.world i holyos.cz).
router.shortCodeToAiUrl = shortCodeToAiUrl;
router.shortCodeToCestaUrl = shortCodeToCestaUrl;
router.trackedLandingRedirect = trackedLandingRedirect;
router.makeShortCode = makeShortCode;
router.verifyShortCode = verifyShortCode;
router.specialistShortLink = specialistShortLink;
router.schuzkaShortLink = schuzkaShortLink;
// Časově omezený přihlašovací token — formát: id.exp.sig (exp = ms epoch). Default 24 h.
function makeLoginToken(leadId, ttlMs) {
  const exp = Date.now() + (ttlMs || 10 * 24 * 3600 * 1000); // přístupový odkaz platí 10 dní
  return leadId + '.' + exp + '.' + hmacSig('compounder:' + leadId + ':' + exp);
}
// Dlouhá session ("zůstat přihlášen") — ~1 rok. Stejný formát id.exp.sig.
function makeSessionToken(leadId) {
  return makeLoginToken(leadId, 365 * 24 * 3600 * 1000);
}
// Ověří oba formáty: 2-part permanentní (registrace) i 3-part s expirací (login).
function verifyPortalToken(token) {
  if (!token || typeof token !== 'string' || token.indexOf('.') < 0) return null;
  const parts = token.split('.');
  const id = Number(parts[0]);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (parts.length === 2) {
    // permanentní (registrace)
    if (!parts[1]) return null;
    return safeEqStr(parts[1], hmacSig('compounder:' + id)) ? id : null;
  }
  if (parts.length === 3) {
    // časově omezený login token: id.exp.sig
    const exp = Number(parts[1]);
    if (!Number.isInteger(exp) || !parts[2]) return null;
    if (Date.now() > exp) return null; // expirovaný
    return safeEqStr(parts[2], hmacSig('compounder:' + id + ':' + exp)) ? id : null;
  }
  return null;
}
function compounderMailFromName() {
  return process.env.COMPOUNDER_MAIL_FROM_NAME || 'Compounder · World';
}
// Odesílatel Compounder e-mailů. VÝHRADNĚ dedikovaná adresa COMPOUNDER_MAIL_FROM —
// NIKDY se nesmí spadnout na fakturační schránku (INVOICE_IMAP_USER) ani jiný box.
// Když není nastavená, vrací null a volající e-mail neodešle (radši nic než z cizí adresy).
function compounderMailFrom() {
  return process.env.COMPOUNDER_MAIL_FROM || null;
}
// Odesílatel pro e-maily z funelu (Centrum reklamy → Nastavení → výchozí odesílatel); jinak env
async function funnelMailFrom(variant, cfgOverride) { try { if (variant) { let c = cfgOverride; if (!c || c === 'pl') { c = await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null }); if (cfgOverride === 'pl' && c) c = plOverlay(c); } /* 'pl' = odesílatel pro polské e-maily (cfg.pl.*EmailFrom, jinak český) */ const f = c && (variant === 'schuzka' ? c.schuzkaEmailFrom : c.specialistEmailFrom); if (f) return String(f); } } catch (e) { /* výchozí */ } try { const v = await getSetting('ads_center.channels', { type: 'json', defaultValue: null }); if (v && v.email_from) return String(v.email_from); } catch (e) { /* env */ } return process.env.COMPOUNDER_SPECIALIST_MAIL_FROM || compounderMailFrom(); }
async function sendPortalInvite(d, portalUrl) {
  const from = compounderMailFrom();
  // E-mail v jazyce, který zájemce zvolil na webu (d.lang); fallback angličtina.
  const t = inviteEmail(d.name, d.lang);
  await sendMail({
    to: d.email,
    from,
    fromName: compounderMailFromName(),
    replyTo: process.env.COMPOUNDER_MAIL_REPLYTO || from,
    brand: 'compounder',
    subject: t.subject,
    preheader: t.preheader,
    body: t.body,
    link: portalUrl,
    linkLabel: t.linkLabel,
    flyerUrl: flyerImageUrl(),
  });
}
async function sendPortalLogin(d, url) {
  const from = compounderMailFrom();
  const t = loginEmail(d.name, d.lang);
  await sendMail({
    to: d.email,
    from,
    fromName: compounderMailFromName(),
    replyTo: process.env.COMPOUNDER_MAIL_REPLYTO || from,
    brand: 'compounder',
    subject: t.subject,
    preheader: t.preheader,
    body: t.body,
    link: url,
    linkLabel: t.linkLabel,
    flyerUrl: flyerImageUrl(),
  });
}

// ─── Web Push (VAPID) — odesílání ────────────────────────────────────────────
let _webpush = null;
let _webpushReady = false;
function getWebpush() {
  if (_webpushReady) return _webpush;
  _webpushReady = true;
  try { _webpush = require('web-push'); } catch (e) { _webpush = null; return null; }
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  if (pub && priv) {
    try { _webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:info@bestseries.cz', pub, priv); }
    catch (e) { console.error('[compounder] VAPID setup:', e.message); }
  }
  return _webpush;
}

// Odešle push odběrům leada (leadId) nebo všem (leadId=null = broadcast).
// Vrací { sent, failed, removed }. Volatelné i z workeru (automatika).
async function sendCompounderPush({ leadId, title, body, url }) {
  const wp = getWebpush();
  if (!wp) return { sent: 0, failed: 0, removed: 0, error: 'web-push není nainstalován' };
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
    return { sent: 0, failed: 0, removed: 0, error: 'chybí VAPID klíče v env' };
  }
  const where = leadId ? { lead_id: leadId } : {};
  const subs = await prisma.compounderPushSub.findMany({ where, take: 5000 });
  let sent = 0, failed = 0, removed = 0;
  const nonce = Date.now().toString(36);
  for (const s of subs) {
    const payload = JSON.stringify({
      title,
      body: body || '',
      url: url || (process.env.COMPOUNDER_BASE_URL || 'https://www.compounder.world') + '/portal',
      id: (s.lead_id || 0) + '.' + nonce,
    });
    try {
      await wp.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload);
      sent++;
      await prisma.compounderPushSub.update({ where: { endpoint: s.endpoint }, data: { last_sent_at: new Date() } }).catch(() => {});
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) {
        removed++;
        await prisma.compounderPushSub.delete({ where: { endpoint: s.endpoint } }).catch(() => {});
      } else {
        failed++;
      }
    }
  }
  await prisma.compounderEvent.create({
    data: { sid: 'admin', event: 'push_sent', props: { lead_id: leadId || undefined, sent, failed, removed, title } },
  }).catch(() => {});
  return { sent, failed, removed };
}

// ─── Location-assess helpers ────────────────────────────────────────────────
const _locHits = new Map(); // "ip|lead" → [timestamps]; jednoduchý in-memory limiter
function locRateOk(ip, leadId) {
  const key = (ip || '?') + '|' + leadId;
  const now = Date.now(), win = 60 * 60 * 1000, max = 8;
  const arr = (_locHits.get(key) || []).filter((t) => now - t < win);
  if (arr.length >= max) { _locHits.set(key, arr); return false; }
  arr.push(now); _locHits.set(key, arr);
  if (_locHits.size > 5000) _locHits.clear();
  return true;
}
function locUA() { return 'CompounderPortal/1.0 (+https://compounder.world)'; }
async function locFetchJson(url, opts, ms) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), ms || 9000);
  try {
    const r = await fetch(url, Object.assign({ signal: ctrl.signal, headers: { 'User-Agent': locUA(), 'Accept': 'application/json' } }, opts || {}));
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; } finally { clearTimeout(to); }
}
async function geocodeAddress(address) {
  const url = 'https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=1&q=' + encodeURIComponent(address);
  const j = await locFetchJson(url);
  if (!Array.isArray(j) || !j.length) return null;
  const x = j[0];
  const lat = parseFloat(x.lat), lon = parseFloat(x.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const cc = (x.address && x.address.country_code) ? String(x.address.country_code).toLowerCase() : '';
  const country = (x.address && x.address.country) || '';
  return { lat, lon, display_name: x.display_name || address, country_code: cc, country: country };
}
// Regionální zvyk prát ve veřejných prádelnách → typický počet zákazníků/den.
function regionBenchmark(cc) {
  var west = ['gb', 'ie', 'fr', 'es', 'pt', 'it', 'be', 'nl', 'lu', 'mt', 'cy'];
  var east = ['bg', 'ro', 'hr', 'rs', 'lt', 'lv', 'ee', 'ua', 'gr', 'md', 'ba', 'mk', 'al', 'me', 'xk'];
  if (west.indexOf(cc) >= 0) return { region: 'West', perday: 12 };
  if (east.indexOf(cc) >= 0) return { region: 'East', perday: 6 };
  return { region: 'Central', perday: 7.5 };
}
async function overpassQuery(query) {
  return locFetchJson('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'User-Agent': locUA(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'data=' + encodeURIComponent(query),
  }, 14000);
}
function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}
// Jedním dotazem: parkoviště + okolní podniky generující provoz (anchors).
async function osmNearby(lat, lon) {
  const q = '[out:json][timeout:25];(' +
    'nwr[amenity=parking](around:600,' + lat + ',' + lon + ');' +
    'nwr[shop~"^(supermarket|hypermarket|mall|department_store|convenience|wholesale)$"](around:700,' + lat + ',' + lon + ');' +
    'nwr[amenity~"^(marketplace|fuel)$"](around:700,' + lat + ',' + lon + ');' +
    ');out center 80;';
  const j = await overpassQuery(q);
  const els = (j && j.elements) || [];
  let parkCount = 0, parkNearest = null, nearestRetail = null;
  const anchors = [];
  const retail = { supermarket: 1, hypermarket: 1, mall: 1, department_store: 1, convenience: 1, wholesale: 1 };
  els.forEach((e) => {
    const ll = e.center || e; if (ll.lat == null) return;
    const t = e.tags || {};
    const d = haversineM(lat, lon, ll.lat, ll.lon);
    if (t.amenity === 'parking') {
      parkCount++;
      if (parkNearest == null || d < parkNearest) parkNearest = d;
      return;
    }
    const type = t.shop || t.amenity || '?';
    anchors.push({ name: t.name || t.brand || type, type: type, dist: d });
    if (retail[t.shop] && (nearestRetail == null || d < nearestRetail)) nearestRetail = d;
  });
  anchors.sort((a, b) => a.dist - b.dist);
  return {
    parking: { count: parkCount, nearest_m: parkNearest },
    anchors: { list: anchors.slice(0, 15), count: anchors.length, nearest_retail_m: nearestRetail },
  };
}
async function osmPopulation(lat, lon, radius) {
  const q = '[out:json][timeout:25];node(around:' + radius + ',' + lat + ',' + lon + ')[place][population];out 100;';
  const j = await overpassQuery(q);
  const els = (j && j.elements) || [];
  let total = 0; const places = [];
  els.forEach((e) => {
    const raw = (e.tags && e.tags.population) || '';
    const p = parseInt(String(raw).replace(/[^0-9]/g, ''), 10);
    if (!Number.isFinite(p) || p <= 0) return;
    total += p;
    places.push({ name: (e.tags && (e.tags.name || e.tags['name:en'])) || '?', population: p, place: e.tags && e.tags.place });
  });
  places.sort((a, b) => b.population - a.population);
  return { population: total, places };
}
// GeoNames: populace obcí v okruhu (z národních statistik) — funguje po celé
// Evropě/světě a je výrazně úplnější než OSM. Vyžaduje free username
// v GEONAMES_USERNAME (geonames.org → Free Web Services).
async function geonamesPopulation(lat, lon, radiusKm) {
  const user = process.env.GEONAMES_USERNAME;
  if (!user) return null;
  const url = 'https://secure.geonames.org/findNearbyPlaceNameJSON?lat=' + lat + '&lng=' + lon +
    '&radius=' + radiusKm + '&maxRows=500&style=FULL&featureClass=P&username=' + encodeURIComponent(user);
  const j = await locFetchJson(url, null, 12000);
  if (!j || !Array.isArray(j.geonames)) return null;
  let total = 0; const places = [];
  j.geonames.forEach((g) => {
    const p = parseInt(g.population, 10);
    if (!Number.isFinite(p) || p <= 0) return;
    total += p;
    places.push({ name: g.name, population: p, place: g.fcodeName || g.fcode });
  });
  places.sort((a, b) => b.population - a.population);
  return { population: total, places: places };
}
// Nejdřív GeoNames (přesnější), fallback OpenStreetMap.
async function populationLookup(lat, lon, radiusKm) {
  const gn = await geonamesPopulation(lat, lon, radiusKm);
  if (gn && gn.population > 0) return Object.assign(gn, { source: 'GeoNames' });
  const osm = await osmPopulation(lat, lon, radiusKm * 1000);
  return Object.assign(osm, { source: 'OpenStreetMap' });
}
async function locationReportAI(facts, lang) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const model = process.env.COMPOUNDER_LOCATION_MODEL || 'claude-sonnet-4-6';
    const sys = 'Jsi analytik lokality pro venkovní samoobslužnou prádelnu (Compounder Machine). Z dodaných dat napiš stručné, věcné zhodnocení místa. Odpověz POUZE platným JSON bez markdownu ve tvaru: {"verdict":"<2-4 slova>","scorePct":<celé 0-100>,"summary":"<2-4 věty>","factors":[{"label":"<krátké>","value":"<krátké>","good":<true|false>}],"recommendation":"<1-2 věty>","estPerDay":<celé číslo, odhad zákazníků/den>}. Klíčový faktor je required_pct = jaké procento populace v okruhu musí přijít prát; čím nižší, tím lépe (do 1,5 % velmi dobré, 1,5-3 % dobré, 3-6 % náročné, >6 % velmi náročné). Zohledni i absolutní spádovou populaci v okruhu 15 km: ~15 000 a více je dobré, ~10 000 je hraniční a výrazně pod 10 000 je rizikové (málo lidí provoz neuživí). Zohledni také regionální zvyk prát ve veřejných prádelnách (pole region a region_perday_norm): v západní Evropě jsou lidé zvyklejší (IE, GB, ES, FR apod. ~12 zákazníků/den), střední Evropa ~7,5/den, východní Evropa ~6/den. Porovnej předpokládaný per_day s region_perday_norm — pokud je per_day pod regionálním zvykem, je plán reálnější (vyšší šance), pokud výrazně nad, je optimistický; krátce to zmiň. V datech je i seznam okolních podniků (anchors) s typem a vzdáleností — supermarkety, hypermarkety, obchodní domy, tržnice a čerpací stanice generují denní provoz lidí; odhadni z nich potenciální denní průtok zákazníků kolem místa a zohledni ho ve skóre (vyšší provoz = vyšší šance) a přidej faktor o provozu/návštěvnosti v okolí. Parkoviště poblíž je zásadní plus; pokud parking_immediate je true (místo je přímo u velkého obchodu), ber parkování jako bezprostřední (u vchodu). Populace pochází ze zdroje population_source (GeoNames je výrazně přesnější než OpenStreetMap) a je orientační — u velkých měst zasahujících jen částečně do okruhu může být nadhodnocená, u malých obcí bez dat naopak podhodnocená; krátce to zmiň. Pokud population_15km = 0, jde o chybějící data — buď opatrný. Pole estPerDay = realistický odhad zákazníků/den pro jeden kiosk na této lokalitě: vyjdi z region_perday_norm a uprav podle velikosti obce, okolního provozu (anchors) a parkování; spádová populace je sekundární. Kalibrace: středoevropské okresní město ~10 tis. obyvatel se supermarkety v okolí ≈ 9 zákazníků/den. Piš v jazyce s kódem: ' + lang + '.';
    const usr = 'Data o místě (JSON):\n' + JSON.stringify(facts);
    const msg = await client.messages.create({ model, max_tokens: 900, system: sys, messages: [{ role: 'user', content: usr }] });
    let text = (msg && msg.content && msg.content[0] && msg.content[0].text) || '';
    text = text.replace(/^```(json)?/i, '').replace(/```\s*$/, '').trim();
    const j = JSON.parse(text);
    return {
      verdict: String(j.verdict || '').slice(0, 60),
      scorePct: Math.max(0, Math.min(100, Math.round(Number(j.scorePct) || 0))),
      summary: String(j.summary || '').slice(0, 1200),
      factors: Array.isArray(j.factors) ? j.factors.slice(0, 8).map((f) => ({ label: String(f.label || '').slice(0, 60), value: String(f.value || '').slice(0, 80), good: !!f.good })) : [],
      recommendation: String(j.recommendation || '').slice(0, 600),
      estPerDay: (j.estPerDay != null && isFinite(j.estPerDay)) ? Math.max(0, Math.min(100, Math.round(Number(j.estPerDay)))) : null,
    };
  } catch (e) { return null; }
}
function locationReportFallback(facts, lang) {
  const rp = facts.required_pct;
  let score = 50;
  if (rp != null) score = rp <= 1.5 ? 85 : rp < 3 ? 60 : rp < 6 ? 38 : 18;
  if (facts.parking_count > 0) score = Math.min(100, score + 6);
  // Absolutní práh spádové populace: ~15k dobré, ~10k hraniční, méně rizikové.
  var pop15 = facts.population_15km || 0;
  if (pop15 > 0 && pop15 < 10000) score = Math.min(score, 35);
  else if (pop15 >= 10000 && pop15 < 15000) score = Math.min(score, 55);
  // Regionální zvyk: per_day pod normou regionu = reálnější (+), výrazně nad = optimistické (−).
  var norm = facts.region_perday_norm;
  if (norm && facts.per_day) {
    if (facts.per_day <= norm) score = Math.min(100, score + 5);
    else if (facts.per_day > norm * 1.3) score = Math.max(0, score - 10);
  }
  const cs = lang === 'cs';
  const summary = cs
    ? ('V okruhu 15 km žije přibližně ' + facts.population_15km.toLocaleString('cs') + ' lidí. Pro ' + facts.monthly_customers + ' zákazníků měsíčně potřebuješ přesvědčit ' + (rp == null ? '— (chybí data)' : (rp + ' %')) + ' z nich. Parkoviště v okolí: ' + facts.parking_count + '. Čísla jsou orientační (OpenStreetMap).')
    : ('About ' + facts.population_15km.toLocaleString('en') + ' people live within 15 km. For ' + facts.monthly_customers + ' monthly customers you need ' + (rp == null ? '— (no data)' : (rp + ' %')) + ' of them. Nearby parking: ' + facts.parking_count + '. Figures are indicative (OpenStreetMap).');
  // Odhad zákazníků/den: regionální norma upravená o okolní provoz, parkování a populaci.
  var est = facts.region_perday_norm || 7.5;
  if (facts.anchor_count >= 4) est += 1; else if (facts.anchor_count >= 1) est += 0.5;
  if (facts.parking_immediate) est += 0.5;
  if (pop15 > 0 && pop15 < 8000) est -= 2; else if (pop15 > 0 && pop15 < 12000) est -= 1;
  est = Math.max(1, Math.round(est));
  return { verdict: cs ? 'Orientační' : 'Indicative', scorePct: score, summary, factors: [], recommendation: '', estPerDay: est };
}

// E-mail majitelům Best Series, když lead z portálu požádá o kontakt.
async function notifyOwnersContact(lead, phone, isDist) {
  const recipients = (process.env.COMPOUNDER_OWNER_EMAILS || 'jan.holy@bestseries.cz,tomas.holy@bestseries.cz')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const from = compounderMailFrom();
  const base = process.env.HOLYOS_BASE_URL || 'https://app.holyos.cz';
  const adminUrl = base + '/modules/prodejni-objednavky/index.html';
  const roleLabel = lead.role === 'distributor' ? 'Distributor' : 'Compounder';
  const subject = isDist
    ? ('Compounder: zájem o DISTRIBUCI — ' + (lead.name || lead.email))
    : ('Compounder: žádost o kontakt — ' + (lead.name || lead.email));
  const intro = isDist
    ? ((lead.name || '(bez jména)') + ' (' + roleLabel + ') má zájem o DISTRIBUCI a žádá o osobní kontakt.')
    : ((lead.name || '(bez jména)') + ' (' + roleLabel + ') žádá, abychom se s ním spojili.');
  const body =
    intro + '\n\n' +
    'Telefon: ' + phone + '\n' +
    'E-mail: ' + lead.email + '\n\n' +
    'Telefonní číslo je uložené u profilu kontaktu v administraci leadů — odtud mu můžeš zavolat.';
  for (const to of recipients) {
    await sendMail({
      to: to, from: from, fromName: compounderMailFromName(), brand: 'compounder',
      subject: subject, body: body, link: adminUrl, linkLabel: 'Otevřít kontakt',
    }).catch((e) => console.error('[compounder] owner mail ' + to + ':', e && e.message));
  }
}

// Začátek dnešního dne ve VELIN_TZ — shodné s velin.routes (klíč denního plánu).
function startOfTodayCmp() {
  const tz = process.env.VELIN_TZ || 'Europe/Prague';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return new Date(parts + 'T00:00:00Z');
}
// Vytvoří úkol "Zavolat …" na dnešek do Velínu (denní plán) Janovi/Tomášovi + push.
async function notifyContactTask(lead, phone, isDist) {
  const ownerEmails = (process.env.COMPOUNDER_OWNER_EMAILS || 'jan.holy@bestseries.cz,tomas.holy@bestseries.cz')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const persons = await prisma.person.findMany({
    where: { OR: ownerEmails.map((e) => ({ email: { equals: e, mode: 'insensitive' } })) },
    select: { id: true },
  });
  let personIds = persons.map((p) => p.id);
  if (!personIds.length) {
    const admins = await prisma.user.findMany({ where: { is_super_admin: true }, select: { person: { select: { id: true } } } });
    personIds = admins.map((a) => a.person && a.person.id).filter(Boolean);
  }
  if (!personIds.length) return;
  const today = startOfTodayCmp();
  const title = (isDist ? 'Zavolat zájemci o distribuci: ' : 'Zavolat kontaktu: ') + (lead.name || lead.email);
  const desc = 'Telefon: ' + phone + '\nE-mail: ' + lead.email + (isDist ? '\nZájem: distribuce' : '') + '\nZdroj: Compounder portál.';
  let notifyPerson = null;
  try { notifyPerson = require('../services/push/expo-push').notifyPerson; } catch (e) { /* push volitelný */ }
  for (const personId of personIds) {
    try {
      const plan = await prisma.dailyPlan.upsert({
        where: { person_id_date: { person_id: personId, date: today } },
        create: { person_id: personId, date: today, generated_by: 'manager', status: 'published' },
        update: {},
      });
      const task = await prisma.taskAssignment.create({
        data: {
          daily_plan_id: plan.id, person_id: personId,
          created_by: 'manager', source: 'manager',
          title: title, description: desc, priority: 2, status: 'proposed',
        },
      });
      // Push + zvonek řeší sjednocený compounderNotify.notifyContactRequest (bez duplicit).
      void task;
    } catch (e) { console.error('[compounder] velín task person ' + personId + ':', e && e.message); }
  }
}

// In-app notifikace (zvonek + Velín) majitelům při žádosti o kontakt.
async function notifyContactUsers(lead, phone, isDist) {
  let userIds = [];
  const envIds = (process.env.COMPOUNDER_NOTIFY_USER_IDS || '')
    .split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  if (envIds.length) {
    userIds = envIds;
  } else {
    const ownerEmails = (process.env.COMPOUNDER_OWNER_EMAILS || 'jan.holy@bestseries.cz,tomas.holy@bestseries.cz')
      .split(',').map((s) => s.trim()).filter(Boolean);
    const persons = await prisma.person.findMany({
      where: { user_id: { not: null }, OR: ownerEmails.map((e) => ({ email: { equals: e, mode: 'insensitive' } })) },
      select: { user_id: true },
    });
    userIds = persons.map((p) => p.user_id).filter(Boolean);
  }
  if (!userIds.length) {
    const admins = await prisma.user.findMany({ where: { is_super_admin: true }, select: { id: true } });
    userIds = admins.map((u) => u.id);
  }
  const roleLabel = lead.role === 'distributor' ? 'Distributor' : 'Compounder';
  const title = isDist ? ('📞 Zájem o distribuci: ' + (lead.name || lead.email)) : ('📞 Žádost o kontakt: ' + (lead.name || lead.email));
  const body = roleLabel + ' · tel: ' + phone;
  for (const userId of userIds) {
    await createNotification({
      userId, type: 'compounder_contact', title, body,
      link: '/modules/prodejni-objednavky/index.html',
      meta: { lead_id: lead.id, phone: phone, intent: isDist ? 'distributor' : 'contact' },
    }).catch(() => {});
  }
}

// AI vyhodnocení leada (pro administraci, výstup česky).
async function leadEvalAI(facts) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const model = process.env.COMPOUNDER_LOCATION_MODEL || 'claude-sonnet-4-6';
    const sys = 'Jsi obchodní analytik. Z aktivity zájemce (lead) na webu compounder.world (prémiové samoobslužné prádelny jako investiční aktivum) vyhodnoť, jak je "zahřátý" a o jak velkém byznysu uvažuje. Data: počet eventů, čas na webu, jestli otevřel Portal, navštívené sekce (sections), počty typů eventů (event_counts), kontroly lokalit (location_checks – populace/potřebný podíl/skóre), jestli požádal o kontakt (requested_contact / has_phone), stav a poznámky. Silné signály zájmu: požádal o kontakt, opakované kontroly lokalit, čas v ekonomice/návratnosti/Gold & Diamond, otevřený Portal. Odpověz POUZE platným JSON bez markdownu: {"warmthPct":<celé 0-100>,"warmth":"<2-3 slova, např. Studený/Vlažný/Zahřátý/Horký>","summary":"<2-4 věty česky>","businessSize":"<krátce: o jakém rozsahu uvažuje, např. jeden kiosk / malá síť / regionální síť / nejasné>","signals":[{"label":"<krátké>","value":"<krátké>","good":<true|false>}]}. Pokud je minutes null nebo 0, čas na webu se nezměřil — neber to jako slabinu ani nezájem, jen to nezmiňuj. DŮLEŽITÉ: názvy sekcí v poli "sections" jsou už aktuální lidské názvy webu (např. Provozovatel, Investor, Distributor, Compounder Machine, Milníky, Lokalita). Odkazuj se VÝHRADNĚ na tyto názvy z dat; nevymýšlej ani nepoužívej žádné jiné/staré názvy sekcí. Kompletní aktuální struktura webu je v poli "site_sections". Piš česky.';
    const usr = 'Lead (JSON):\n' + JSON.stringify(facts);
    const msg = await client.messages.create({ model, max_tokens: 700, system: sys, messages: [{ role: 'user', content: usr }] });
    let text = (msg && msg.content && msg.content[0] && msg.content[0].text) || '';
    text = text.replace(/^```(json)?/i, '').replace(/```\s*$/, '').trim();
    const j = JSON.parse(text);
    return {
      warmthPct: Math.max(0, Math.min(100, Math.round(Number(j.warmthPct) || 0))),
      warmth: String(j.warmth || '').slice(0, 40),
      summary: String(j.summary || '').slice(0, 1200),
      businessSize: String(j.businessSize || '').slice(0, 200),
      signals: Array.isArray(j.signals) ? j.signals.slice(0, 8).map((s) => ({ label: String(s.label || '').slice(0, 60), value: String(s.value || '').slice(0, 80), good: !!s.good })) : [],
    };
  } catch (e) { return null; }
}
function leadEvalFallback(facts) {
  let s = 15;
  if (facts.requested_contact || facts.has_phone) s += 35;
  if (facts.portal_opened) s += 15;
  s += Math.min(20, Object.keys(facts.sections || {}).length * 3);
  if ((facts.location_checks || []).length > 0) s += 12;
  if (facts.minutes >= 5) s += 8;
  s = Math.max(0, Math.min(100, s));
  const warmth = s >= 70 ? 'Horký' : s >= 45 ? 'Zahřátý' : s >= 25 ? 'Vlažný' : 'Studený';
  const summary = 'Lead s ' + facts.total_events + ' eventy' + (facts.portal_opened ? ', otevřel Portal' : '') +
    ((facts.location_checks || []).length ? (', ' + facts.location_checks.length + 'x kontrola lokality') : '') +
    (facts.requested_contact ? ', požádal o telefonický kontakt' : '') + '.';
  return { warmthPct: s, warmth: warmth, summary: summary, businessSize: '—', signals: [] };
}


// ─── Smlouvy k lokalitě prádlomatu (Compounding tab) ─────────────────────────
// Bezstavové: data lokality přijdou z frontendu (SIS kiosk-values), ne z DB.
// GET prefill — schéma polí + předvyplněné hodnoty (prodávající = naše firma,
// protistrana zůstává prázdná k ručnímu doplnění).
router.get('/contracts/:type(kupni|servisni|rezervacni)/prefill', requireAuth, async (req, res, next) => {
  try {
    const { type } = req.params;
    if (!contracts.isValidType(type)) return res.status(400).json({ error: 'Neznámý typ smlouvy' });
    const q = req.query || {};
    const code = String(q.code || '').slice(0, 40);
    const label = String(q.label || '').slice(0, 300);
    const priceNum = (q.price != null && q.price !== '') ? Number(q.price) : null;
    const avgNum = (q.avg != null && q.avg !== '') ? Number(q.avg) : null;
    const monthsNum = (q.months != null && q.months !== '') ? Number(q.months) : null;
    const machineNum = (q.machine != null && q.machine !== '') ? Number(q.machine) : null;
    const ver = String(q.ver || '').slice(0, 4);
    const _cs = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT }).catch(() => null);
    const _servicePct = (_cs && Number.isFinite(_cs.servicePct)) ? _cs.servicePct : 15;
    const _buybackPct = (_cs && Number.isFinite(_cs.buybackPct)) ? _cs.buybackPct : 65;
    const _buybackYears = (_cs && Number.isFinite(_cs.buybackYears)) ? _cs.buybackYears : 5;
    const pseudoSite = {
      name: code ? ('Lokalita ' + code) : (label || ''),
      address: label, city: '', zip: '', country: 'CZ',
      purchase_price: (priceNum != null && isFinite(priceNum)) ? priceNum : null,
      pradlomat_ref: code, contacts: [],
      _avgTurnover: (avgNum != null && isFinite(avgNum)) ? avgNum : null,
      _locationMonths: (monthsNum != null && isFinite(monthsNum)) ? monthsNum : 12,
      _version: ver || null,
      _machinePrice: (machineNum != null && isFinite(machineNum)) ? machineNum : null,
      _servicePct,
      _buybackPct,
      _buybackYears,
    };
    const our = await getOurCompany().catch(() => null);
    const pf = contracts.getPrefill(type, pseudoSite, our);
    if (pf && pf.values && !pf.values.seller_bank) pf.values.seller_bank = OUR_BANK_LINE;
    res.json(pf);
  } catch (err) { next(err); }
});

// POST vygenerovat PDF smlouvy z (upravených) polí. Vrací PDF ke stažení.
router.post('/contracts/:type(kupni|servisni|rezervacni)/pdf', requireAuth, async (req, res, next) => {
  try {
    const { type } = req.params;
    if (!contracts.isValidType(type)) return res.status(400).json({ error: 'Neznámý typ smlouvy' });
    const fields = (req.body && req.body.fields) || {};
    let pdf;
    try {
      pdf = await contracts.generateContractPdf(type, fields);
    } catch (e) {
      console.error('[compounder-contract-pdf] Generování selhalo:', e);
      return res.status(500).json({ error: 'PDF generování selhalo: ' + e.message });
    }
    const safe = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
    const base = safe(contracts.TYPE_LABEL[type]) + (req.body && req.body.code ? ('_' + safe(req.body.code)) : '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="' + base + '.pdf"');
    res.setHeader('Content-Length', pdf.length);
    res.send(pdf);
  } catch (err) { next(err); }
});



// ─── Evidence smluv u lokality (Compounding) ─────────────────────────────────
const CONTRACT_STATES = ['koncept', 'odeslano', 'vyplneno', 'k_podpisu', 'podepsano'];
function _safeContractName(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
}

// GET seznam smluv u lokality (dle kódu)
router.get('/contracts/list', requireAuth, async (req, res, next) => {
  try {
    const code = String(req.query.code || '').slice(0, 40);
    if (!code) return res.status(400).json({ error: 'Chybí kód lokality' });
    const rows = await prisma.compoundingContract.findMany({
      where: { kiosk_code: code },
      orderBy: { created_at: 'desc' },
      select: {
        id: true, type: true, status: true, kiosk_label: true, fields: true,
        share_token: true, filled_at: true, signed_at: true,
        created_at: true, updated_at: true,
      },
    });
    res.json(rows);
  } catch (err) { next(err); }
});

// POST uložit koncept / aktualizovat smlouvu
router.post('/contracts/save', requireAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const type = String(b.type || '');
    if (!contracts.isValidType(type)) return res.status(400).json({ error: 'Neznámý typ smlouvy' });
    const code = String(b.code || '').slice(0, 40);
    if (!code) return res.status(400).json({ error: 'Chybí kód lokality' });
    const fields = (b.fields && typeof b.fields === 'object') ? b.fields : {};
    let row;
    if (b.id) {
      row = await prisma.compoundingContract.update({
        where: { id: Number(b.id) },
        data: { fields, kiosk_label: b.label ? String(b.label).slice(0, 300) : undefined },
      });
    } else {
      row = await prisma.compoundingContract.create({
        data: {
          kiosk_code: code,
          kiosk_label: b.label ? String(b.label).slice(0, 300) : null,
          type, fields, status: 'koncept',
          created_by_id: (req.user && req.user.id) || null,
        },
      });
      compounderNotify.notifyContractEvent(prisma, { contract: row, event: 'created' }).catch(() => {});
    }
    res.json({ id: row.id, status: row.status });
  } catch (err) { next(err); }
});

// PATCH změna stavu smlouvy
router.patch('/contracts/:id(\\d+)/status', requireAuth, async (req, res, next) => {
  try {
    const status = String((req.body && req.body.status) || '');
    if (!CONTRACT_STATES.includes(status)) return res.status(400).json({ error: 'Neplatný stav' });
    const data = { status };
    if (status === 'podepsano') data.signed_at = new Date();
    const row = await prisma.compoundingContract.update({ where: { id: Number(req.params.id) }, data });
    const cEv = { odeslano: 'sent', vyplneno: 'filled', podepsano: 'signed' };
    if (cEv[status]) compounderNotify.notifyContractEvent(prisma, { contract: row, event: cEv[status] }).catch(() => {});
    res.json({ id: row.id, status: row.status });
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Smlouva nenalezena' });
    next(err);
  }
});

// DELETE smlouvu
router.delete('/contracts/:id(\\d+)', requireAuth, async (req, res, next) => {
  try {
    await prisma.compoundingContract.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Smlouva nenalezena' });
    next(err);
  }
});

// POST archivovat / obnovit smlouvu — archivovaná se ZÁKAZNÍKOVI v portálu nezobrazí
// (skrytá), ale v HolyOS zůstává kvůli historii. Příznak fields._archived.
router.post('/contracts/:id(\\d+)/archive', requireAuth, async (req, res, next) => {
  try {
    const row = await prisma.compoundingContract.findUnique({ where: { id: Number(req.params.id) } });
    if (!row) return res.status(404).json({ error: 'Smlouva nenalezena' });
    const archived = !!(req.body && req.body.archived);
    const merged = Object.assign({}, row.fields || {});
    if (archived) merged._archived = true; else delete merged._archived;
    await prisma.compoundingContract.update({ where: { id: row.id }, data: { fields: merged } });
    res.json({ ok: true, archived });
  } catch (err) { next(err); }
});

// POST vygenerovat PDF z uložené smlouvy (volitelně z upravených polí)
// Starší auto-vytvořené rezervační smlouvy měly ve fields omylem uloženou celou
// obálku getPrefill ({type,label,groups,values,...}) místo plochých polí — PDF pak
// vycházelo prázdné. Tohle je srovná do plochého tvaru (podpisy zůstávají).
function _flattenLegacyContractFields(f) {
  if (!f || typeof f !== 'object') return {};
  if (!f.values || typeof f.values !== 'object' || !Array.isArray(f.groups)) return f;
  const flat = Object.assign({}, f.values);
  Object.keys(f).forEach((k) => {
    if (k !== 'type' && k !== 'label' && k !== 'groups' && k !== 'values') flat[k] = f[k];
  });
  // U starých rozbitých smluv doplníme chybějící údaje poskytovatele (Best Series).
  const sellerFallback = {
    seller_name: 'BEST SERIES s.r.o.',
    seller_address: 'Zámostní 1155/27, Slezská Ostrava, 71000 Ostrava',
    seller_ico: '05643724',
    seller_dic: 'CZ05643724',
    seller_bank: '221913663/0600',
  };
  Object.keys(sellerFallback).forEach((k) => { if (!flat[k]) flat[k] = sellerFallback[k]; });
  return flat;
}

// Částka slovy (česky), pro celé koruny. 60000 → „šedesát tisíc".
const _CZ_ONES = ['', 'jedna', 'dva', 'tři', 'čtyři', 'pět', 'šest', 'sedm', 'osm', 'devět', 'deset', 'jedenáct', 'dvanáct', 'třináct', 'čtrnáct', 'patnáct', 'šestnáct', 'sedmnáct', 'osmnáct', 'devatenáct'];
const _CZ_TENS = ['', '', 'dvacet', 'třicet', 'čtyřicet', 'padesát', 'šedesát', 'sedmdesát', 'osmdesát', 'devadesát'];
const _CZ_HUNDREDS = ['', 'sto', 'dvě stě', 'tři sta', 'čtyři sta', 'pět set', 'šest set', 'sedm set', 'osm set', 'devět set'];
function _czTriplet(n) {
  let s = '';
  const h = Math.floor(n / 100), r = n % 100;
  if (h) s += _CZ_HUNDREDS[h];
  if (r) {
    if (s) s += ' ';
    if (r < 20) s += _CZ_ONES[r];
    else { s += _CZ_TENS[Math.floor(r / 10)]; if (r % 10) s += ' ' + _CZ_ONES[r % 10]; }
  }
  return s;
}
function czAmountWords(n) {
  n = Math.round(Number(n) || 0);
  if (n <= 0) return '';
  const out = [];
  const mil = Math.floor(n / 1000000);
  const th = Math.floor((n % 1000000) / 1000);
  const rest = n % 1000;
  if (mil) out.push(mil === 1 ? 'jeden milion' : (_czTriplet(mil) + (mil <= 4 ? ' miliony' : ' milionů')));
  if (th) out.push(th === 1 ? 'tisíc' : (_czTriplet(th) + (th >= 2 && th <= 4 ? ' tisíce' : ' tisíc')));
  if (rest) out.push(_czTriplet(rest));
  return out.join(' ');
}

// Částka slovy (anglicky), pro celé částky. 60000 → "sixty thousand".
const _EN_ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const _EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function _enTriplet(n) {
  let s = '';
  const h = Math.floor(n / 100), r = n % 100;
  if (h) s += _EN_ONES[h] + ' hundred';
  if (r) {
    if (s) s += ' ';
    if (r < 20) s += _EN_ONES[r];
    else { s += _EN_TENS[Math.floor(r / 10)]; if (r % 10) s += '-' + _EN_ONES[r % 10]; }
  }
  return s;
}
function enAmountWords(n) {
  n = Math.round(Number(n) || 0);
  if (n <= 0) return '';
  const out = [];
  const mil = Math.floor(n / 1000000);
  const th = Math.floor((n % 1000000) / 1000);
  const rest = n % 1000;
  if (mil) out.push(_enTriplet(mil) + ' million');
  if (th) out.push(_enTriplet(th) + ' thousand');
  if (rest) out.push(_enTriplet(rest));
  return out.join(' ');
}

// Zpětné doplnění starých (rozbitých) smluv při generování PDF: zástupci dle
// podpisů, adresa lokality ze SIS, podmínky rezervace z rezervace v DB.
async function _enrichLegacyContract(row, fields) {
  if (!(row.fields && row.fields.groups)) return fields; // jen legacy tvar
  // Zastoupen(a) = jména z uložených podpisů.
  if (!fields.seller_rep && fields._signature_bestseries && fields._signature_bestseries.name) {
    fields.seller_rep = fields._signature_bestseries.name;
  }
  if (!fields.buyer_rep && fields._signature_customer && fields._signature_customer.name) {
    fields.buyer_rep = fields._signature_customer.name;
  }
  if (row.kiosk_code) {
    const ki = await _sisKioskInfo(row.kiosk_code);
    if (ki.label) {
      fields.location_name = row.kiosk_code + ' — ' + ki.label;
      fields.location_address = ki.label;
    }
  }
  // Podmínky rezervace z poslední rezervace této lokality.
  if (row.type === 'rezervacni' && row.kiosk_code) {
    const resv = await prisma.locationReservation.findFirst({
      where: { kiosk_code: row.kiosk_code },
      orderBy: { created_at: 'desc' },
    }).catch(() => null);
    if (resv) {
      if (!fields.reservation_fee && resv.fee_total != null) {
        fields.reservation_fee = Math.round(resv.fee_total).toLocaleString('cs-CZ');
        fields.reservation_fee_currency = 'Kč';
        const words = czAmountWords(resv.fee_total);
        if (words) fields.reservation_fee_words = words + ' korun českých';
      }
      if (resv.days) fields.reservation_period = resv.days + ' dní';
      if (!fields.reserved_until && resv.reserved_until) {
        fields.reserved_until = new Date(resv.reserved_until).toLocaleDateString('cs-CZ');
      }
      fields.fee_due_days = ''; // splatnost = den podpisu
    }
  }
  return fields;
}

router.post('/contracts/:id(\\d+)/pdf', requireAuth, async (req, res, next) => {
  try {
    const row = await prisma.compoundingContract.findUnique({ where: { id: Number(req.params.id) } });
    if (!row) return res.status(404).json({ error: 'Smlouva nenalezena' });
    let fields = (req.body && req.body.fields) || _flattenLegacyContractFields(row.fields);
    // U starých rozbitých smluv doplň chybějící údaje (zástupci, lokalita, poplatek…).
    if (!(req.body && req.body.fields)) fields = await _enrichLegacyContract(row, fields);
    let pdf;
    try {
      pdf = await contracts.generateContractPdf(row.type, fields);
    } catch (e) {
      console.error('[contract-pdf] Generování selhalo:', e);
      return res.status(500).json({ error: 'PDF generování selhalo: ' + e.message });
    }
    const base = _safeContractName(contracts.TYPE_LABEL[row.type]) + '_' + _safeContractName(row.kiosk_code || ('id' + row.id));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="' + base + '.pdf"');
    res.setHeader('Content-Length', pdf.length);
    res.send(pdf);
  } catch (err) { next(err); }
});


// ─── Sdílený odkaz pro protistranu (vyplnění hlavičky) ───────────────────────
// POST vygenerovat/obnovit veřejný odkaz; nastaví stav na 'odeslano'.
router.post('/contracts/:id(\\d+)/share', requireAuth, async (req, res, next) => {
  try {
    const row = await prisma.compoundingContract.findUnique({ where: { id: Number(req.params.id) } });
    if (!row) return res.status(404).json({ error: 'Smlouva nenalezena' });
    const token = row.share_token || crypto.randomBytes(24).toString('hex');
    const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000);
    await prisma.compoundingContract.update({
      where: { id: row.id },
      data: {
        share_token: token,
        share_expires_at: expires,
        status: row.status === 'koncept' ? 'odeslano' : row.status,
      },
    });
    if (row.status === 'koncept') compounderNotify.notifyContractEvent(prisma, { contract: row, event: 'sent' }).catch(() => {});
    res.json({ url: buildShareUrl('/smlouva/' + token), token });
  } catch (err) { next(err); }
});

// GET veřejné (bez auth) — schéma hlavičky + případně už vyplněné hodnoty
router.get('/contracts/public/:token', async (req, res, next) => {
  try {
    const row = await prisma.compoundingContract.findUnique({ where: { share_token: String(req.params.token || '') } });
    if (!row) return res.status(404).json({ error: 'Odkaz nenalezen nebo neplatný' });
    if (row.share_expires_at && new Date(row.share_expires_at) < new Date()) {
      return res.status(410).json({ error: 'Platnost odkazu vypršela' });
    }
    const groups = contracts.SCHEMAS[row.type] || [];
    const buyerGroup = groups.find((g) => g.key === 'buyer');
    const fields = buyerGroup ? buyerGroup.fields : [];
    const values = {};
    const rowFields = _flattenLegacyContractFields(row.fields);
    fields.forEach((f) => { values[f.name] = (rowFields[f.name] != null) ? rowFields[f.name] : ''; });
    // Jazyk smlouvy → formulář zákazníka se zobrazí ve stejném jazyce (cs/en).
    const _cl = String((row.fields && row.fields._lang) || 'cs').toLowerCase();
    const _clEn = _cl.indexOf('cs') !== 0;
    const CT_LABEL_EN = { kupni: 'Purchase Agreement', servisni: 'Service Agreement', rezervacni: 'Reservation Agreement' };
    res.json({
      typeLabel: _clEn ? (CT_LABEL_EN[row.type] || 'Contract') : (contracts.TYPE_LABEL[row.type] || 'Smlouva'),
      kioskLabel: row.kiosk_label || '',
      status: row.status,
      lang: _clEn ? _cl : 'cs',
      fields, values,
    });
  } catch (err) { next(err); }
});

// GET veřejné PDF smlouvy podle tokenu — zákazník si smlouvu přečte před podpisem.
router.get('/contracts/public/:token/pdf', async (req, res, next) => {
  try {
    const row = await prisma.compoundingContract.findUnique({ where: { share_token: String(req.params.token || '') } });
    if (!row) return res.status(404).json({ error: 'Odkaz nenalezen nebo neplatný' });
    // Plně podepsanou smlouvu si zákazník může stáhnout i po vypršení odkazu.
    if (row.status !== 'podepsano' && row.share_expires_at && new Date(row.share_expires_at) < new Date()) {
      return res.status(410).json({ error: 'Platnost odkazu vypršela' });
    }
    const pubFields = await _enrichLegacyContract(row, _flattenLegacyContractFields(row.fields));
    let pdf;
    try { pdf = await contracts.generateContractPdf(row.type, pubFields); }
    catch (e) { console.error('[contract public pdf]', e); return res.status(500).json({ error: 'PDF se nepodařilo vytvořit' }); }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="' + _safeContractName(contracts.TYPE_LABEL[row.type]) + '.pdf"');
    res.setHeader('Content-Length', pdf.length);
    res.send(pdf);
  } catch (err) { next(err); }
});

// POST veřejné (bez auth) — protistrana uloží hlavičku; stav 'vyplneno' + notifikace
router.post('/contracts/public/:token', async (req, res, next) => {
  try {
    const row = await prisma.compoundingContract.findUnique({ where: { share_token: String(req.params.token || '') } });
    if (!row) return res.status(404).json({ error: 'Odkaz nenalezen' });
    if (row.share_expires_at && new Date(row.share_expires_at) < new Date()) {
      return res.status(410).json({ error: 'Platnost odkazu vypršela' });
    }
    const groups = contracts.SCHEMAS[row.type] || [];
    const buyerGroup = groups.find((g) => g.key === 'buyer');
    const allowed = new Set((buyerGroup ? buyerGroup.fields : []).map((f) => f.name));
    const incoming = (req.body && req.body.fields) || {};
    const merged = Object.assign({}, row.fields || {});
    Object.keys(incoming).forEach((k) => {
      if (allowed.has(k)) merged[k] = String(incoming[k] == null ? '' : incoming[k]).slice(0, 500);
    });
    // Plátce DPH z jiné země EU → režim reverse charge (dle prefixu DIČ).
    merged._reverse_charge = _isEuReverseCharge(merged.buyer_dic);
    const filledRow = await prisma.compoundingContract.update({
      where: { id: row.id },
      data: { fields: merged, status: 'vyplneno', filled_at: new Date() },
    });
    compounderNotify.notifyContractEvent(prisma, { contract: filledRow, event: 'filled' }).catch(() => {});
    try {
      const ids = await resolveOwnerUserIds();
      const label = (contracts.TYPE_LABEL[row.type] || 'Smlouva') + ' — ' + (row.kiosk_code || '');
      const link = (getAppUrl() || '') + '/modules/prodejni-objednavky/index.html';
      for (const uid of ids) {
        await createNotification({
          userId: uid, type: 'contract_filled',
          title: 'Vyplněná hlavička smlouvy',
          body: label + ' — protistrana vyplnila své údaje.',
          link,
        }).catch(() => {});
      }
    } catch (e) { console.error('[contract-fill notify]', e); }
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ─── Provázané podpisy (rezervační ⇄ kupní) ─────────────────────────────────
// V okamžiku podpisu rezervační smlouvy se stejným podpisem podepisuje i
// provázaná kupní smlouva (fields._linked_contract_id) — a naopak.
async function _propagateCustomerSign(row, sigObj, buyerData, placeSigned) {
  try {
    const linkedId = row.fields && row.fields._linked_contract_id;
    if (!linkedId) return;
    const linked = await prisma.compoundingContract.findUnique({ where: { id: Number(linkedId) } });
    if (!linked || linked.status === 'podepsano') return;
    if (linked.fields && linked.fields._signature_customer) return;
    const m = Object.assign({}, linked.fields || {});
    Object.keys(buyerData || {}).forEach((k) => { m[k] = buyerData[k]; });
    if (!m.buyer_rep) m.buyer_rep = sigObj.name;
    if (placeSigned) m.place_signed = placeSigned;
    m._reverse_charge = _isEuReverseCharge(m.buyer_dic);
    // Hash obsahu provázané smlouvy (bez podpisů).
    const noSig = Object.assign({}, m); delete noSig._signature_customer; delete noSig._signature_bestseries;
    m._signature_customer = Object.assign({}, sigObj, {
      content_hash: crypto.createHash('sha256').update(JSON.stringify({ type: linked.type, kiosk: linked.kiosk_code, fields: noSig })).digest('hex'),
    });
    const signedAt = new Date();
    if (m._signature_bestseries) {
      const fr = await prisma.compoundingContract.update({
        where: { id: linked.id },
        data: { fields: m, status: 'podepsano', filled_at: linked.filled_at || signedAt, signed_at: signedAt },
      });
      compounderNotify.notifyContractEvent(prisma, { contract: fr, event: 'signed' }).catch(() => {});
    } else {
      const ar = await prisma.compoundingContract.update({
        where: { id: linked.id },
        data: { fields: m, status: 'k_podpisu', filled_at: linked.filled_at || signedAt },
      });
      const signUrl = (getAppUrl() || '') + '/modules/podpis-smlouvy/index.html?id=' + linked.id;
      compounderNotify.notifyContractAwaitingCountersign(prisma, ar, signUrl).catch(() => {});
    }
  } catch (e) { console.error('[contract propagate customer sign]', e); }
}

async function _propagateCountersign(row, sigObj, placeSigned) {
  try {
    const linkedId = row.fields && row.fields._linked_contract_id;
    if (!linkedId) return;
    const linked = await prisma.compoundingContract.findUnique({ where: { id: Number(linkedId) } });
    if (!linked || linked.status === 'podepsano') return;
    if (linked.fields && linked.fields._signature_bestseries) return;
    const m = Object.assign({}, linked.fields || {});
    if (!m.seller_rep) m.seller_rep = sigObj.name;
    if (placeSigned && !m.place_signed) m.place_signed = placeSigned;
    m._signature_bestseries = sigObj;
    const weFirst = (linked.status === 'k_autorizaci') && !(linked.fields && linked.fields._signature_customer);
    if (weFirst) {
      const token = linked.share_token || crypto.randomBytes(24).toString('hex');
      await prisma.compoundingContract.update({
        where: { id: linked.id },
        data: { fields: m, status: 'k_podpisu_zakaznik', share_token: token, share_expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000) },
      });
    } else {
      const signedAt = new Date();
      const sr = await prisma.compoundingContract.update({
        where: { id: linked.id },
        data: { fields: m, status: 'podepsano', signed_at: signedAt },
      });
      compounderNotify.notifyContractEvent(prisma, { contract: sr, event: 'signed' }).catch(() => {});
    }
  } catch (e) { console.error('[contract propagate countersign]', e); }
}

// POST veřejné (bez auth) — protistrana ELEKTRONICKY PODEPÍŠE (SES). Uloží podpis
// (obrázek), jméno, souhlas, čas, IP, user-agent a hash obsahu → stav 'podepsano'.
router.post('/contracts/public/:token/sign', async (req, res, next) => {
  try {
    const row = await prisma.compoundingContract.findUnique({ where: { share_token: String(req.params.token || '') } });
    if (!row) return res.status(404).json({ error: 'Odkaz nenalezen' });
    if (row.share_expires_at && new Date(row.share_expires_at) < new Date()) {
      return res.status(410).json({ error: 'Platnost odkazu vypršela' });
    }
    if (row.status === 'podepsano') return res.status(409).json({ error: 'Smlouva už je podepsaná.' });
    if (row.status === 'k_autorizaci') return res.status(409).json({ error: 'Smlouva zatím čeká na autorizaci Best Series. Podepíšete ji hned, jakmile ji schválíme.' });
    const b = req.body || {};
    const signerName = String(b.signer_name || '').trim().slice(0, 200);
    const signature = String(b.signature || '');
    const consent = !!b.consent;
    if (!consent) return res.status(400).json({ error: 'Chybí souhlas s podpisem.' });
    if (!signerName) return res.status(400).json({ error: 'Chybí jméno podepisujícího.' });
    if (!/^data:image\/(png|jpeg);base64,/.test(signature) || signature.length > 400000) {
      return res.status(400).json({ error: 'Neplatný nebo příliš velký podpis.' });
    }
    // Sloučení případně došlých polí hlavičky (jako u /public POST)
    const groups = contracts.SCHEMAS[row.type] || [];
    const buyerGroup = groups.find((g) => g.key === 'buyer');
    const allowed = new Set((buyerGroup ? buyerGroup.fields : []).map((f) => f.name));
    const incoming = (b.fields && typeof b.fields === 'object') ? b.fields : {};
    const merged = Object.assign({}, row.fields || {});
    const buyerData = {};
    Object.keys(incoming).forEach((k) => {
      if (allowed.has(k)) { merged[k] = String(incoming[k] == null ? '' : incoming[k]).slice(0, 500); buyerData[k] = merged[k]; }
    });
    // Plátce DPH z jiné země EU → režim reverse charge (dle prefixu DIČ).
    merged._reverse_charge = _isEuReverseCharge(merged.buyer_dic);
    // Zájemce zastoupen(a) = podepisující zákazník; místo podpisu z formuláře.
    if (!merged.buyer_rep) merged.buyer_rep = signerName;
    const placeSignedCust = String(b.place_signed || '').trim().slice(0, 120);
    if (placeSignedCust) merged.place_signed = placeSignedCust;
    // Povinné údaje: adresa, bankovní spojení a místo podpisu.
    if (!String(merged.buyer_address || '').trim() || !String(merged.buyer_bank || '').trim()) {
      return res.status(400).json({ error: 'Vyplňte prosím adresu a bankovní spojení.' });
    }
    if (!String(merged.place_signed || '').trim()) {
      return res.status(400).json({ error: 'Vyplňte prosím místo podpisu.' });
    }
    // Hash obsahu smlouvy (bez podpisu) jako důkaz integrity.
    const noSig = Object.assign({}, merged); delete noSig._signature;
    const contentHash = crypto.createHash('sha256').update(JSON.stringify({ type: row.type, kiosk: row.kiosk_code, fields: noSig })).digest('hex');
    const signedAt = new Date();
    merged._signature_customer = {
      name: signerName,
      image: signature,
      signed_at: signedAt.toISOString(),
      ip: (req.headers['x-forwarded-for'] || req.socket && req.socket.remoteAddress || '').toString().split(',')[0].trim().slice(0, 64),
      user_agent: String(req.headers['user-agent'] || '').slice(0, 300),
      content_hash: contentHash,
      method: 'SES-drawn',
    };
    // Když jsme smlouvu podepsali už dřív (rezervační flow – my první), pak podpisem
    // zákazníka je smlouva PLNĚ podepsaná → uloží se a Velín (Jan/Tomáš) dostane notifikaci.
    if (row.fields && row.fields._signature_bestseries) {
      const fullRow = await prisma.compoundingContract.update({
        where: { id: row.id },
        data: { fields: merged, status: 'podepsano', filled_at: row.filled_at || signedAt, signed_at: signedAt },
      });
      compounderNotify.notifyContractEvent(prisma, { contract: fullRow, event: 'signed' }).catch(() => {});
      // Pozn.: podpisy se NEpropagují mezi smlouvami — každá se podepisuje zvlášť.
      // Rezervace: lhůty se počítají od DATA PODPISU rezervační smlouvy (ne od vytvoření).
      // Kontrola platby = den po podpisu; konec rezervace = podpis + počet dní ze smlouvy.
      if (row.type === 'rezervacni') {
        try {
          const resv = await prisma.locationReservation.findFirst({
            where: { kiosk_code: row.kiosk_code, status: { in: ['reserved', 'active'] } },
            orderBy: { created_at: 'desc' },
          });
          if (resv) {
            const feeUntil = new Date(signedAt.getTime() + 86400000);
            const reservedUntil = new Date(signedAt.getTime() + (resv.days || 0) * 86400000);
            await prisma.locationReservation.update({
              where: { id: resv.id },
              data: { signed_at: signedAt, fee_until: feeUntil, reserved_until: reservedUntil },
            });
          }
        } catch (e) { console.error('[compounder] přepočet lhůt rezervace po podpisu selhal:', e.message); }
      }
      return res.json({ ok: true, fully_signed: true });
    }
    // Klasický flow: zákazník podepsal → čeká na náš podpis (Jan/Tomáš dostanou push + odkaz).
    const awaitingRow = await prisma.compoundingContract.update({
      where: { id: row.id },
      data: { fields: merged, status: 'k_podpisu', filled_at: row.filled_at || signedAt },
    });
    const signUrl = (getAppUrl() || '') + '/modules/podpis-smlouvy/index.html?id=' + row.id;
    compounderNotify.notifyContractAwaitingCountersign(prisma, awaitingRow, signUrl).catch(() => {});
    // Pozn.: podpisy se NEpropagují mezi smlouvami — každá se podepisuje zvlášť.
    res.json({ ok: true, awaiting_countersign: true });
  } catch (err) { next(err); }
});


// Je přihlášený uživatel podepisující za Best Series? (admin/superadmin nebo v seznamu příjemců)
async function isContractSigner(req) {
  const u = req.user || {};
  if (u.isSuperAdmin || u.role === 'admin') return true;
  const pid = u.person && u.person.id;
  if (!pid) return false;
  try {
    const ids = await compounderNotify.resolveRecipientPersonIds(prisma);
    return Array.isArray(ids) && ids.indexOf(pid) !== -1;
  } catch (e) { return false; }
}

// GET /api/compounder/contracts/:id/for-sign — data pro podpis za Best Series (auth, podepisující).
router.get('/contracts/:id(\\d+)/for-sign', requireAuth, async (req, res, next) => {
  try {
    if (!(await isContractSigner(req))) return res.status(403).json({ error: 'Jen podepisující za Best Series.' });
    const row = await prisma.compoundingContract.findUnique({ where: { id: Number(req.params.id) } });
    if (!row) return res.status(404).json({ error: 'Smlouva nenalezena' });
    const f = row.fields || {};
    const cust = f._signature_customer || null;
    res.json({
      ok: true, id: row.id, type: row.type, typeLabel: contracts.TYPE_LABEL[row.type] || 'Smlouva',
      kiosk_code: row.kiosk_code, kiosk_label: row.kiosk_label, status: row.status,
      share_token: row.share_token || null,
      customer_signature: cust ? cust.image : null,
      customer_name: cust ? cust.name : null,
      customer_signed_at: cust ? cust.signed_at : null,
    });
  } catch (err) { next(err); }
});

// POST /api/compounder/contracts/:id/countersign — podpis za Best Series → stav podepsano.
router.post('/contracts/:id(\\d+)/countersign', requireAuth, async (req, res, next) => {
  try {
    if (!(await isContractSigner(req))) return res.status(403).json({ error: 'Jen podepisující za Best Series.' });
    const row = await prisma.compoundingContract.findUnique({ where: { id: Number(req.params.id) } });
    if (!row) return res.status(404).json({ error: 'Smlouva nenalezena' });
    if (row.status === 'podepsano') return res.status(409).json({ error: 'Smlouva už je plně podepsaná.' });
    const b = req.body || {};
    const signature = String(b.signature || '');
    if (!b.consent) return res.status(400).json({ error: 'Chybí souhlas s podpisem.' });
    if (!/^data:image\/(png|jpeg);base64,/.test(signature) || signature.length > 400000) return res.status(400).json({ error: 'Neplatný nebo příliš velký podpis.' });
    const person = req.user.person;
    const signerName = person ? ((person.first_name || '') + ' ' + (person.last_name || '')).trim() : (req.user.displayName || 'Best Series');
    const merged = Object.assign({}, row.fields || {});
    // Poskytovatel zastoupen(a) = podepisující za Best Series; místo podpisu z formuláře.
    if (!merged.seller_rep) merged.seller_rep = signerName;
    const placeSigned = String(b.place_signed || '').trim().slice(0, 120);
    if (placeSigned) merged.place_signed = placeSigned;
    const signedAt = new Date();
    merged._signature_bestseries = {
      name: signerName, image: signature, signed_at: signedAt.toISOString(),
      person_id: person ? person.id : null,
      ip: (req.headers['x-forwarded-for'] || req.socket && req.socket.remoteAddress || '').toString().split(',')[0].trim().slice(0, 64),
      method: 'SES-drawn',
    };
    // "My podepisujeme první" (rezervační flow): stav k_autorizaci + zákazník ještě
    // nepodepsal → náš podpis smlouvu NEUZAVÍRÁ, ale zpřístupní ji zákazníkovi k podpisu.
    const weFirst = (row.status === 'k_autorizaci') && !(row.fields && row.fields._signature_customer);
    if (weFirst) {
      const token = row.share_token || crypto.randomBytes(24).toString('hex');
      await prisma.compoundingContract.update({
        where: { id: row.id },
        data: { fields: merged, status: 'k_podpisu_zakaznik', share_token: token, share_expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000) },
      });
      // Pozn.: podpisy se NEpropagují mezi smlouvami — každá se podepisuje zvlášť.
      return res.json({ ok: true, awaiting_customer: true });
    }
    const signedRow = await prisma.compoundingContract.update({
      where: { id: row.id }, data: { fields: merged, status: 'podepsano', signed_at: signedAt },
    });
    compounderNotify.notifyContractEvent(prisma, { contract: signedRow, event: 'signed' }).catch(() => {});
    // Pozn.: podpisy se NEpropagují mezi smlouvami — každá se podepisuje zvlášť.
    // TODO Fáze B: po plném podpisu automaticky vytvořit koncept faktury dle smlouvy.
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ─── Portál: nabídka lokalit k prodeji (jen forSale, kurátorovaná ekonomika) ──
// Kurzy z ČNB (CZK za 1 jednotku měny). Hodinová cache + fallback, když ČNB nedostupné.
let _fxRates = null, _fxAt = 0;
const FX_WANT = ['EUR', 'USD', 'GBP', 'PLN']; // PLN pro polskou kalkulačku na laundromats.eu (kurz ČNB, ne pevný)
const FX_FALLBACK = { EUR: 25, USD: 23, GBP: 29, PLN: 5.8 };
async function fxRatesCzk() {
  if (_fxRates && (Date.now() - _fxAt) < 3600000) return _fxRates;
  try {
    const r = await fetch('https://api.cnb.cz/cnbapi/exrates/daily?lang=EN');
    if (r.ok) {
      const d = await r.json();
      const out = {};
      FX_WANT.forEach((c) => {
        const row = (d.rates || []).find((x) => x.currencyCode === c);
        if (row) {
          const amt = parseFloat(row.amount) || 1;
          const rate = parseFloat(row.rate);
          if (rate > 0) out[c] = rate / amt;
        }
      });
      if (out.EUR) { _fxRates = Object.assign({}, FX_FALLBACK, out); _fxAt = Date.now(); return _fxRates; }
    }
  } catch (e) { /* fallback níže */ }
  return _fxRates || FX_FALLBACK;
}
async function eurToCzk() { const f = await fxRatesCzk(); return f.EUR || 25; }

// Trvalý fallback: poslední úspěšně načtená data kiosků ze SIS ukládáme do DB
// (AppSetting), aby portál (nabídka lokalit) při výpadku SIS nezůstal prázdný.
const KIOSK_SNAPSHOT_KEY = 'compounding.kiosk_values_snapshot';
async function _kioskSnapshotSave(kiosks) {
  try {
    if (!Array.isArray(kiosks) || !kiosks.length) return;
    await setSetting(KIOSK_SNAPSHOT_KEY, { kiosks, at: Date.now() }, { type: 'json', scope: 'compounding', description: 'Poslední úspěšný snapshot SIS kiosk-values (fallback při výpadku SIS)' });
  } catch (e) { /* best-effort */ }
}
async function _kioskSnapshotLoad() {
  try {
    const s = await getSetting(KIOSK_SNAPSHOT_KEY, { type: 'json', defaultValue: null });
    return (s && Array.isArray(s.kiosks)) ? s.kiosks : [];
  } catch (e) { return []; }
}

async function portalKiosks() {
  if (_kioskCache.data && Array.isArray(_kioskCache.data.kiosks) && (Date.now() - _kioskCache.at) < KIOSK_CACHE_MS) {
    return _kioskCache.data.kiosks;
  }
  const apiKey = process.env.SIS_KIOSK_API_KEY;
  if (!apiKey) return (_kioskCache.data && _kioskCache.data.kiosks) || (await _kioskSnapshotLoad());
  const apiUrl = process.env.SIS_KIOSK_API_URL || 'https://sis-test.infinitygrid.cloud/api/public/kiosk-values';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const r = await fetch(apiUrl, { headers: { 'X-API-Key': apiKey, 'Accept': 'application/json' }, signal: controller.signal });
    clearTimeout(timeout);
    if (!r.ok) return (_kioskCache.data && _kioskCache.data.kiosks) || (await _kioskSnapshotLoad());
    const payload = await r.json();
    const kiosks = Array.isArray(payload.kiosks) ? payload.kiosks : [];
    if (kiosks.length) _kioskSnapshotSave(kiosks); // best-effort, nečekáme na zápis
    return kiosks;
  } catch (e) {
    clearTimeout(timeout);
    // SIS nedostupné → poslední snapshot z DB (lepší stará nabídka než prázdno).
    return (_kioskCache.data && _kioskCache.data.kiosks) || (await _kioskSnapshotLoad());
  }
}

// Lazy doplnění středu prádlomatu (Claude vision) u fotek, které ho ještě nemají.
// Běží na pozadí, max pár detekcí na běh, aby to nezatěžovalo ani neopakovalo.
let _focusBgRunning = false;
async function _ensurePhotoFocusBg() {
  if (_focusBgRunning) return;
  _focusBgRunning = true;
  try {
    const { detectPhotoFocus } = require('../services/compounder/photo-focus');
    const map = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
    let changed = false, done = 0;
    for (const code of Object.keys(map)) {
      if (done >= 5) break;
      const cfg = map[code] || {};
      const photos = Array.isArray(cfg.photos) ? cfg.photos : [];
      if (!photos.length) continue;
      const focus = (cfg.photoFocus && typeof cfg.photoFocus === 'object') ? cfg.photoFocus : {};
      const u = photos[0];
      if (focus[u]) continue;
      const fp = await detectPhotoFocus(u);
      done++;
      focus[u] = fp || { fx: 50, fy: 50 }; // i neúspěch uložíme (default střed), ať to nezkoušíme donekonečna
      map[code] = { ...cfg, photoFocus: focus };
      changed = true;
    }
    if (changed) await setSetting(COMPOUNDING_KIOSKS_KEY, map, { type: 'json', scope: 'compounding', description: 'Compounding kiosk config (photoFocus)' });
  } catch (e) { /* best-effort */ } finally { _focusBgRunning = false; }
}

// Sdílený výpočet nabídky lokalit pro daného leada (globální forSale + jeho VIP).
// Používá veřejný token endpoint i admin náhled (ikonka v HolyOS / u obchodníka).
async function buildOfferedLocations(leadId, opts) {
    opts = opts || {}; // opts.includeHidden = i lokality bez fotky (pro admin/obchodník náhled)
    const cs = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT });
    const cfgMap = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
    const kiosks = await portalKiosks();
    const fx = await fxRatesCzk();
    const eur = fx.EUR || 25;
    const busyInfo = await activeReservationInfo();
    const feePerDay = Number.isFinite(cs.reservationFeePerDayCzk) ? cs.reservationFeePerDayCzk : 20000;
    const holdHours = Number.isFinite(cs.reservationHoldHours) ? cs.reservationHoldHours : 1;
    const signDays = Number.isFinite(cs.reservationSignDays) ? cs.reservationSignDays : 1;
    const payDays = Number.isFinite(cs.reservationPayDays) ? cs.reservationPayDays : 1;
    const reblockDays = Number.isFinite(cs.reservationReblockDays) ? cs.reservationReblockDays : 2;
    // Výchozí měna se řídí jazykem leada: čeština → CZK, jinak EUR (fallback = globální nastavení).
    const _lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { lang: true, extra_offers: true, discount_until: true, discount_permanent: true, discount_disabled: true, access_last_sent_at: true, created_at: true, external_rep_id: true } }).catch(() => null);
    // Když lead patří pod HLAVNÍHO externího obchodníka, nabídka lokalit = jeho portfolio (nahrazuje společnou forSale nabídku).
    let repPortfolioSet = null;
    if (_lead && _lead.external_rep_id) {
      try {
        const _reps = (await getSetting(EXTERNAL_REPS_KEY, { type: 'json', defaultValue: [] })) || [];
        const _rep = _reps.find((r) => Number(r.id) === Number(_lead.external_rep_id));
        if (_rep && _rep.is_main) {
          repPortfolioSet = new Set((Array.isArray(_rep.lokality) ? _rep.lokality : []).map((c) => String(c).toUpperCase()));
          // Lokality, které si obchodník skryl, do nabídky kontaktů nepatří.
          (Array.isArray(_rep.hidden_locations) ? _rep.hidden_locations : []).forEach((c) => repPortfolioSet.delete(String(c).toUpperCase()));
        }
      } catch (e) { /* fallback na společnou nabídku */ }
    }
    // Efektivní sleva leada (cena zadaná v nastavení je PO slevě → neaktivní sleva = cena PŘED slevou).
    const _disc = effectiveDiscount(_lead || {}, cs);
    const _leadLang = (_lead && _lead.lang) ? _lead.lang.toLowerCase() : null;
    // Individuální nabídka lokalit navíc pro tohoto leada (union se společnou forSale nabídkou).
    const extraSet = new Set(String((_lead && _lead.extra_offers) || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
    const defCur = _leadLang ? (_leadLang.indexOf('cs') === 0 ? 'CZK' : 'EUR') : ((cs.defaultCurrency === 'EUR') ? 'EUR' : 'CZK');

    const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : 0;
    const svcPct = Number.isFinite(cs.servicePct) ? cs.servicePct : 15;
    const enPct = Number.isFinite(cs.energyPct) ? cs.energyPct : 9.5;
    const months = Number.isFinite(cs.locationMonths) ? cs.locationMonths : 12;
    const mode = cs.locationPriceMode === 'roi' ? 'roi' : 'months';
    const roiPct = Number.isFinite(cs.locationRoiPct) ? cs.locationRoiPct : 25;
    const buybackPct = Number.isFinite(cs.buybackPct) ? cs.buybackPct : 65;
    const buybackYears = Number.isFinite(cs.buybackYears) ? cs.buybackYears : 5;
    const pl = cs.pricelist || {};

    const machinePrice = (ver) => {
      const v = pl[ver] && pl[ver].eur != null ? Number(pl[ver].eur) : null;
      return v != null && isFinite(v) ? Math.round(v * eur) : null;
    };

    const list = kiosks
      .filter((k) => {
        const code = String(k.code || '').toUpperCase();
        if (extraSet.has(code)) return true; // individuální nabídka — vždy zobrazit (i mimo Best Series / ne-forSale)
        if (!String(k.companyName || '').toLowerCase().includes('best series')) return false;
        if (repPortfolioSet) return repPortfolioSet.has(code); // hlavní obchodník → jen jeho portfolio
        return (cfgMap[k.code] || {}).forSale;
      })
      .map((k) => {
        const cfg = cfgMap[k.code] || {};
        const isIndividual = !(cfg.forSale) && extraSet.has(String(k.code || '').toUpperCase());
        const bi = busyInfo.get(k.code);
        const ver = String(cfg.version || '').toLowerCase();
        const machine = machinePrice(ver);
        const avg = num(k.avgTop3);
        const obratBez = avg / 1.21;
        const servis = avg * (svcPct / 100);
        const najem = (typeof cfg.rentMonthlyCzk === 'number' && isFinite(cfg.rentMonthlyCzk)) ? cfg.rentMonthlyCzk : 0;
        const energie = obratBez * (enPct / 100);
        const cisty = obratBez - servis - najem - energie;
        let locality;
        if (mode === 'roi') {
          locality = machine != null ? Math.max(0, Math.round(cisty * (1200 / (roiPct > 0 ? roiPct : 25)) - machine)) : null;
        } else {
          locality = Math.round(avg * months);
        }
        // Sleva per-lead: aktivní → promo (zadaná) cena; neaktivní → cena PŘED slevou.
        //  stroj: zadaná cena je po slevě → neaktivní se dopočítá nahoru o machinePct.
        //  lokalita: aktivní → −locationPct %, jinak plná (počítaná) cena.
        let mDisp = machine, lDisp = locality;
        if (machine != null) {
          const _mp = (_disc.machinePct && _disc.machinePct[ver]) ? Number(_disc.machinePct[ver]) : 0;
          mDisp = _disc.active ? machine : ((_mp > 0 && _mp < 100) ? Math.round(machine / (1 - _mp / 100)) : machine);
        }
        // Cena po slevě = stroj (po slevě) + plná lokalita — SHODNĚ s adminem (Compounding).
        // Sleva se počítá jen jednou (na stroji, machinePct); locationPct se už NEaplikuje,
        // jinak by se sleva zdvojila a cena i % by se lišily od adminu.
        let total = (mDisp != null && lDisp != null) ? (mDisp + lDisp) : null;
        // Vlaječka ukazuje slevu NA STROJI (machinePct) → jednotné % napříč lokalitami.
        let priceBeforeCzk = total, discPct = 0;
        if (machine != null && locality != null) {
          const _mp2 = (_disc.machinePct && _disc.machinePct[ver]) ? Number(_disc.machinePct[ver]) : 0;
          // Sleva z CELKOVÉ ceny: když je aktivní, `total` je cena PO slevě → před slevou = total ÷ (1 − pct).
          // Když sleva neaktivní, `total` už je cena před slevou (stroj se dopočítal nahoru výše) → neděl znovu.
          if (_disc.active && _mp2 > 0 && _mp2 < 100) {
            priceBeforeCzk = Math.round(total / (1 - _mp2 / 100));
            discPct = Math.round(_mp2);
          } else {
            priceBeforeCzk = total;
          }
        }
        const yearly = Math.round(cisty * 12);
        return {
          code: k.code,
          label: k.label,
          version: ver ? ver.toUpperCase() : null,
          totalPrice: total,
          discountActive: !!(_disc.active && discPct > 0),
          discountEndsAt: (_disc.active && _disc.endsAt) ? _disc.endsAt.toISOString() : null,
          discountPct: discPct,
          priceBeforeCzk: priceBeforeCzk,
          yearlyYield: yearly,
          roiPct: (total > 0) ? Math.round(cisty * 12 / total * 1000) / 10 : null,
          guaranteePct: buybackPct,
          guaranteeYears: buybackYears,
          guaranteeValue: total != null ? Math.round(total * buybackPct / 100) : null,
          reserved: !!bi,
          reservedUntil: bi ? (bi.reserved_until || null) : null,
          mine: bi ? (bi.lead_id === leadId) : false,
          resStatus: bi ? bi.status : null,
          resUntil: bi ? (bi.until || null) : null,
          individual: isIndividual,
          noPhoto: !(Array.isArray(cfg.photos) && cfg.photos.length > 0),
          photos: Array.isArray(cfg.photos) ? cfg.photos : [],
          thumbFocus: (function(){ var ps = Array.isArray(cfg.photos) ? cfg.photos : []; var fm = (cfg.photoFocus && typeof cfg.photoFocus === 'object') ? cfg.photoFocus : {}; return (ps[0] && fm[ps[0]]) ? fm[ps[0]] : null; })(),
        };
      })
      // Lokality bez fotky: na portálu skrýt, v admin/obchodník náhledu ponechat (s flagem noPhoto).
      .filter((o) => opts.includeHidden || !o.noPhoto)
      .sort((a, b) => {
        // VIP (individuální) nabídky nahoru, pak podle ročního výnosu.
        if (!!a.individual !== !!b.individual) return a.individual ? -1 : 1;
        return (b.yearlyYield || 0) - (a.yearlyYield || 0);
      });

    try { _ensurePhotoFocusBg(); } catch (e) {}
    return { ok: true, currency: 'CZK', defaultCurrency: defCur, eurRate: eur, rates: fx, feePerDayCzk: feePerDay, reservation: { feePerDayCzk: feePerDay, holdHours, signDays, payDays, reblockDays }, discount: { active: !!_disc.active, endsAt: _disc.endsAt ? _disc.endsAt.toISOString() : null }, count: list.length, locations: list };
}

router.get('/portal/offered-locations', async (req, res, next) => {
  try {
    const leadId = verifyPortalToken(String(req.query.t || ''));
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });
    res.json(await buildOfferedLocations(leadId));
  } catch (err) { next(err); }
});

// ─── Sekce „Příklad" (skládačka portfolia) — jen pro lead se show_example ─────
// GET /portal/example?t= → uložený model + datum založení účtu (pro ušlý zisk).
router.get('/portal/example', async (req, res, next) => {
  try {
    const leadId = verifyPortalToken(String(req.query.t || ''));
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });
    const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { show_example: true, example_model: true, created_at: true } });
    if (!lead) return res.status(404).json({ ok: false, error: 'Registrace nenalezena.' });
    if (!lead.show_example) return res.status(403).json({ ok: false, error: 'Sekce není zpřístupněna.' });
    let codes = [], buyDate = null, investment = null, invHistory = [];
    try {
      const m = lead.example_model ? JSON.parse(lead.example_model) : null;
      if (m && Array.isArray(m.codes)) codes = m.codes.map((c) => String(c).toUpperCase());
      if (m && m.buyDate) buyDate = String(m.buyDate).slice(0, 10);
      if (m && m.investment != null && Number.isFinite(Number(m.investment))) investment = Number(m.investment);
      if (m && Array.isArray(m.invHistory)) invHistory = m.invHistory;
    } catch (e) { /* poškozený JSON ignoruj */ }
    res.json({ ok: true, enabled: true, accountCreatedAt: lead.created_at, model: { codes, buyDate, investment, invHistory } });
  } catch (err) { next(err); }
});

// POST /portal/example?t= { codes:[...] } → ulož model + zaloguj vizi.
router.post('/portal/example', async (req, res, next) => {
  try {
    const leadId = verifyPortalToken(String(req.query.t || ''));
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });
    const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { show_example: true } });
    if (!lead || !lead.show_example) return res.status(403).json({ ok: false, error: 'Sekce není zpřístupněna.' });
    const body = req.body || {};
    let codes = Array.isArray(body.codes) ? body.codes.map((c) => String(c).trim().toUpperCase()).filter(Boolean).slice(0, 200) : [];
    codes = Array.from(new Set(codes));
    // Plánované datum nákupu (start projekce) — jen YYYY-MM-DD.
    const bd = String(body.buyDate || '').slice(0, 10);
    const buyDate = /^\d{4}-\d{2}-\d{2}$/.test(bd) ? bd : null;
    // Objem investice + historie zadaných hodnot (ať obchodník vidí, jak se vize vyvíjela).
    const invNum = Number(body.investment);
    const investment = (Number.isFinite(invNum) && invNum > 0) ? Math.round(invNum) : null;
    let prev = null;
    try { prev = (await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { example_model: true } })).example_model; } catch (e) { prev = null; }
    let invHistory = [], history = [];
    try {
      const pm = prev ? JSON.parse(prev) : null;
      if (pm && Array.isArray(pm.invHistory)) invHistory = pm.invHistory;
      if (pm && Array.isArray(pm.history)) history = pm.history;
    } catch (e) { invHistory = []; history = []; }
    if (investment != null && (!invHistory.length || Number(invHistory[invHistory.length - 1].amount) !== investment)) {
      invHistory.push({ amount: investment, at: new Date().toISOString() });
      if (invHistory.length > 50) invHistory = invHistory.slice(-50);
    }
    // Historie celých modelů — ať obchodník vidí, jak zákazník nad portfoliem přemýšlel.
    const snap = { codes, investment, buyDate, at: new Date().toISOString() };
    const lastSnap = history.length ? history[history.length - 1] : null;
    const sameAsLast = lastSnap
      && String((lastSnap.codes || []).join(',')) === String(codes.join(','))
      && Number(lastSnap.investment || 0) === Number(investment || 0)
      && String(lastSnap.buyDate || '') === String(buyDate || '');
    if (!sameAsLast) {
      history.push(snap);
      if (history.length > 50) history = history.slice(-50);
    }
    const model = { codes, buyDate, investment, invHistory, history, savedAt: new Date().toISOString() };
    await prisma.compounderLead.update({ where: { id: leadId }, data: { example_model: JSON.stringify(model) } });
    try { await prisma.compounderEvent.create({ data: { sid: 'portal-lead-' + leadId, event: 'example_save', props: { lead_id: leadId, codes, investment, buyDate }, path: '/portal#priklad' } }); } catch (e) { /* log best-effort */ }
    res.json({ ok: true, model });
  } catch (err) { next(err); }
});

// Brána pro portálové statistiky: ověří token → lead, že má show_revenue_stats
// a že daný kód lokality je v jeho nabídce. Vrací { leadId } nebo { status, error }.
async function _portalRevenueGate(token, code) {
  const leadId = verifyPortalToken(String(token || ''));
  if (!leadId) return { status: 401, error: 'Neplatný nebo chybějící přístupový odkaz.' };
  const lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { show_revenue_stats: true } }).catch(() => null);
  if (!lead || !lead.show_revenue_stats) return { status: 403, error: 'Statistiky nejsou pro tento účet dostupné.' };
  const want = String(code || '').toUpperCase();
  if (!want) return { status: 400, error: 'Chybí kód lokality.' };
  const offer = await buildOfferedLocations(leadId).catch(() => null);
  const codes = new Set(((offer && offer.locations) || []).map((l) => String(l.code || '').toUpperCase()));
  if (!codes.has(want)) return { status: 404, error: 'Lokalita není ve tvé nabídce.' };
  return { leadId };
}

// GET /api/compounder/portal/kiosk-revenue?t=<token>&code=<code> — tržby lokality pro zákazníka.
router.get('/portal/kiosk-revenue', async (req, res, next) => {
  try {
    const g = await _portalRevenueGate(req.query.t, req.query.code);
    if (g.status) return res.status(g.status).json({ ok: false, error: g.error });
    const data = await _computeKioskRevenue(req.query.code, req.query.fresh === '1');
    res.json(data);
  } catch (err) { _sisErrToHttp(err, res, next); }
});

// GET /api/compounder/portal/kiosk-revenue/transactions?t=&code=&period= — transakce období pro zákazníka.
router.get('/portal/kiosk-revenue/transactions', async (req, res, next) => {
  try {
    const g = await _portalRevenueGate(req.query.t, req.query.code);
    if (g.status) return res.status(g.status).json({ ok: false, error: g.error });
    const data = await _computeKioskPeriodTx(req.query.code, req.query.period);
    res.json(data);
  } catch (err) { _sisErrToHttp(err, res, next); }
});

// ADMIN náhled nabídky, kterou lead reálně vidí na portálu (společné + VIP).
router.get('/leads/:id(\\d+)/offer-preview', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    res.json(await buildOfferedLocations(id, { includeHidden: true }));
  } catch (err) { next(err); }
});

router.post('/portal/reserve-interest', async (req, res, next) => {
  try {
    const b = req.body || {};
    const leadId = verifyPortalToken(String(b.t || ''));
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });
    const code = String(b.code || '').slice(0, 40);
    const lead = await prisma.compounderLead.findUnique({
      where: { id: leadId }, select: { id: true, name: true, email: true, phone: true },
    }).catch(() => null);
    try {
      const ids = await resolveOwnerUserIds();
      const who = (lead && (lead.name || lead.email)) || ('lead #' + leadId);
      const title = 'Zájem o rezervaci lokality ' + (code || '');
      const body = who + ' má zájem rezervovat lokalitu ' + (code || '') + '.' + (lead && lead.phone ? (' Tel: ' + lead.phone) : '') + (lead && lead.email ? (' E-mail: ' + lead.email) : '');
      const link = (getAppUrl() || '') + '/modules/prodejni-objednavky/index.html';
      for (const uid of ids) {
        await createNotification({ userId: uid, type: 'compounder_reserve_interest', title, body, link }).catch(() => {});
      }
    } catch (e) { console.error('[reserve-interest notify]', e); }
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// =============================================================================
// COMPOUNDING — rezervace lokalit
// =============================================================================
const RES_ACTIVE = ['reserved', 'active'];
const RES_BUSY = ['hold', 'reserved', 'active']; // obsazeno pro ostatní

// Lazy expirace prošlých rezervací (uvolní lokalitu ostatním).
async function expireStaleReservations() {
  const now = new Date();
  try {
    // Vypršelý 1h hold → smazat (nikdy se nestal rezervací, neblokuje re-rezervaci).
    await prisma.locationReservation.deleteMany({
      where: { status: 'hold', hold_until: { lt: now } },
    });
    await prisma.locationReservation.updateMany({
      where: { status: 'reserved', fee_until: { lt: now } },
      data: { status: 'expired', cancel_reason: 'Rezervační poplatek nepřišel včas' },
    });
    await prisma.locationReservation.updateMany({
      where: { status: 'active', reserved_until: { lt: now } },
      data: { status: 'expired', cancel_reason: 'Kupní smlouva nedokončena v rezervační době' },
    });
  } catch (e) { /* tabulka nemusí existovat před migrací */ }
}

async function activeReservationCodes() {
  await expireStaleReservations();
  try {
    const rows = await prisma.locationReservation.findMany({
      where: { status: { in: RES_BUSY } }, select: { kiosk_code: true },
    });
    return new Set(rows.map((r) => r.kiosk_code));
  } catch (e) { return new Set(); }
}

// Mapa obsazených lokalit (vč. holdu): kiosk_code → { until, status, lead_id }.
async function activeReservationInfo() {
  await expireStaleReservations();
  try {
    const rows = await prisma.locationReservation.findMany({
      where: { status: { in: RES_BUSY } },
      select: { kiosk_code: true, reserved_until: true, hold_until: true, status: true, lead_id: true },
    });
    const m = new Map();
    for (const r of rows) {
      const until = r.status === 'hold' ? r.hold_until : r.reserved_until;
      const u = until ? new Date(until).getTime() : 0;
      const cur = m.get(r.kiosk_code);
      if (!cur || u > cur._t) m.set(r.kiosk_code, { _t: u, until: until, reserved_until: r.reserved_until, status: r.status, lead_id: r.lead_id });
    }
    return m;
  } catch (e) { return new Map(); }
}

const reserveSchema = z.object({
  t: z.string(),
  code: z.string().min(1).max(40),
  days: z.number().int().min(1).max(365),
  totalPrice: z.number().int().nonnegative().optional(),
  lang: z.string().max(10).optional(),     // jazyk nastavený na portálu → jazyk smlouvy
  currency: z.string().max(5).optional(),  // měna zvolená na portálu → měna ve smlouvě
  buyer: z.object({
    name: z.string().max(255).optional(),
    email: z.string().max(255).optional(),
    phone: z.string().max(40).optional(),
    ico: z.string().max(20).optional(),
    dic: z.string().max(20).optional(), // DIČ / VAT ID (plátce DPH)
    address: z.string().max(500).optional(),
    rep: z.string().max(255).optional(),
    bank: z.string().max(120).optional(),
  }).optional(),
});

// Plátce DPH z jiné země EU → fakturace bez DPH (reverse charge, čl. 196 směrnice 2006/112/ES).
// Určuje se z prefixu DIČ/VAT ID (DE…, SK…, PL…); CZ a neplátci = běžný režim s DPH.
const EU_VAT_PREFIXES = ['AT', 'BE', 'BG', 'HR', 'CY', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'EL', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'];
function _isEuReverseCharge(dic) {
  const p = String(dic || '').trim().toUpperCase().slice(0, 2);
  return !!p && p !== 'CZ' && EU_VAT_PREFIXES.indexOf(p) !== -1;
}

// POST /api/compounder/portal/reserve — vytvoří rezervaci (blokuje lokalitu)
// POST /api/compounder/portal/hold { t, code } — 1h blokace lokality po kliknutí Rezervovat.
router.post('/portal/hold', async (req, res, next) => {
  try {
    const t = String((req.body || {}).t || '');
    const code = String((req.body || {}).code || '').slice(0, 40);
    const leadId = verifyPortalToken(t);
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });
    if (!code) return res.status(400).json({ ok: false, error: 'Chybí lokalita.' });
    await expireStaleReservations();
    const cs = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT });
    const holdHours = Number.isFinite(cs.reservationHoldHours) ? cs.reservationHoldHours : 1;
    // Obsazeno někým jiným?
    const busy = await prisma.locationReservation.findFirst({ where: { kiosk_code: code, status: { in: RES_BUSY }, NOT: { lead_id: leadId } }, select: { id: true } });
    if (busy) return res.status(409).json({ ok: false, error: 'Tato lokalita je právě obsazená někým jiným.' });
    // Moje existující blokace/rezervace? → vrátíme ji (můžu pokračovat).
    const mine = await prisma.locationReservation.findFirst({ where: { kiosk_code: code, lead_id: leadId, status: { in: RES_BUSY } }, orderBy: { created_at: 'desc' } });
    if (mine) return res.json({ ok: true, id: mine.id, status: mine.status, hold_until: mine.hold_until, reserved_until: mine.reserved_until });
    // Blokace po nedávném zrušení
    const reblockDays = Number.isFinite(cs.reservationReblockDays) ? cs.reservationReblockDays : 2;
    if (reblockDays > 0) {
      const since = new Date(Date.now() - reblockDays * 86400000);
      const recent = await prisma.locationReservation.findFirst({ where: { kiosk_code: code, lead_id: leadId, status: { in: ['cancelled', 'expired'] }, updated_at: { gt: since } }, select: { id: true } });
      if (recent) return res.status(429).json({ ok: false, error: 'Tuto lokalitu můžete znovu rezervovat až za ' + reblockDays + ' dny.' });
    }
    const holdUntil = new Date(Date.now() + holdHours * 3600000);
    const rec = await prisma.locationReservation.create({ data: { kiosk_code: code, lead_id: leadId, status: 'hold', hold_until: holdUntil } });
    // Notifikace: Jan/Tomáš + obchodník vlastnící kontakt.
    (async () => {
      try {
        const l = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { name: true, owner_person_id: true } });
        compounderNotify.notifyReservationHold(prisma, { reservation: rec, leadName: l && l.name, ownerPersonId: l && l.owner_person_id });
      } catch (_) {}
    })();
    res.json({ ok: true, id: rec.id, status: 'hold', hold_until: holdUntil });
  } catch (err) { next(err); }
});

router.post('/portal/reserve', async (req, res, next) => {
  try {
    const parsed = reserveSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'Neplatná data rezervace.' });
    const { t, code } = parsed.data;
    const days = Math.min(Math.max(1, parseInt(parsed.data.days, 10) || 1), 10); // rezervace max 10 dní
    const leadId = verifyPortalToken(t);
    if (!leadId) return res.status(401).json({ ok: false, error: 'Neplatný nebo chybějící přístupový odkaz.' });

    await expireStaleReservations();

    const busy = await prisma.locationReservation.findFirst({
      where: { kiosk_code: code, status: { in: RES_BUSY }, NOT: { lead_id: leadId } }, select: { id: true },
    });
    if (busy) return res.status(409).json({ ok: false, error: 'Tato lokalita je právě rezervovaná někým jiným. Zkuste to prosím později nebo vyberte jinou.' });

    const cs = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT });
    const feePerDay = Number.isFinite(cs.reservationFeePerDayCzk) ? cs.reservationFeePerDayCzk : 20000;
    const signDays = Number.isFinite(cs.reservationSignDays) ? cs.reservationSignDays : 1;
    const payDays = Number.isFinite(cs.reservationPayDays) ? cs.reservationPayDays : 1;
    const reblockDays = Number.isFinite(cs.reservationReblockDays) ? cs.reservationReblockDays : 2;

    if (reblockDays > 0) {
      const since = new Date(Date.now() - reblockDays * 86400000);
      const recent = await prisma.locationReservation.findFirst({
        where: { kiosk_code: code, lead_id: leadId, status: { in: ['cancelled', 'expired'] }, updated_at: { gt: since } },
        select: { id: true },
      });
      if (recent) return res.status(429).json({ ok: false, error: 'Tuto lokalitu můžete znovu rezervovat až za ' + reblockDays + ' dny (od zrušení předchozí rezervace).' });
    }

    const now = new Date();
    // Rezervace je ZDARMA a nezávazná — bez poplatku a bez lhůt na podpis/platbu.
    const feeTotal = 0;
    const signUntil = null;
    const feeUntil = null;
    const reservedUntil = new Date(now.getTime() + days * 86400000);
    const b = parsed.data.buyer || {};

    const commonData = {
      buyer_name: b.name || null, buyer_email: b.email || null, buyer_phone: b.phone || null,
      buyer_ico: b.ico || null, buyer_dic: b.dic || null, buyer_address: b.address || null,
      buyer_rep: b.rep || null, buyer_bank: b.bank || null,
      days, fee_per_day: 0, fee_total: feeTotal,
      purchase_price: (parsed.data.totalPrice != null) ? parsed.data.totalPrice : null,
      currency: 'CZK', status: 'reserved', hold_until: null,
      sign_until: null, fee_until: null, reserved_until: reservedUntil,
    };
    // Převezmi můj 1h hold (pokud existuje), jinak vytvoř novou rezervaci.
    const myHold = await prisma.locationReservation.findFirst({ where: { kiosk_code: code, lead_id: leadId, status: 'hold' }, orderBy: { created_at: 'desc' } });
    const rec = myHold
      ? await prisma.locationReservation.update({ where: { id: myHold.id }, data: commonData })
      : await prisma.locationReservation.create({ data: Object.assign({ kiosk_code: code, lead_id: leadId }, commonData) });

    // Velín push + zvonek nastaveným osobám (Jan/Tomáš) o nové rezervaci.
    compounderNotify.notifyReservationEvent(prisma, { reservation: rec, event: 'created' }).catch(() => {});

    // Automatické smlouvy VYPNUTÉ — rezervace je nezávazná; kompetentní osoba
    // vše dořeší ručně. (Blok ponechán pro případné budoucí zapnutí.)
    var AUTO_RESERVATION_CONTRACTS = false;
    if (AUTO_RESERVATION_CONTRACTS) try {
      const already = await prisma.compoundingContract.findFirst({
        where: { kiosk_code: code, type: 'rezervacni', status: { notIn: ['podepsano'] } }, select: { id: true },
      });
      if (!already) {
        const our = await getOurCompany().catch(() => null);
        // Jazyk smlouvy = jazyk nastavený na portálu; fallback jazyk leada; jinak čeština.
        let contractLang = String(parsed.data.lang || '').toLowerCase().slice(0, 2);
        if (!contractLang) {
          const _lead = await prisma.compounderLead.findUnique({ where: { id: leadId }, select: { lang: true } }).catch(() => null);
          contractLang = String((_lead && _lead.lang) || 'cs').toLowerCase().slice(0, 2);
        }
        const isCs = contractLang === 'cs' || !contractLang;
        // Adresu lokality a měnu vezmeme ze SIS (kiosk-values), ne z adresy zákazníka.
        const _ki = await _sisKioskInfo(code);
        const kioskLabel = _ki.label;
        // Měna smlouvy = měna zvolená na portálu; fallback měna lokality; jinak CZK.
        const _curBody = String(parsed.data.currency || '').toUpperCase();
        const contractCur = (['CZK', 'EUR', 'USD', 'GBP'].indexOf(_curBody) !== -1) ? _curBody : (_ki.currency || 'CZK');
        const pseudoSite = { name: (isCs ? 'Lokalita ' : 'Location ') + code, address: kioskLabel, pradlomat_ref: code, purchase_price: (rec.purchase_price != null) ? rec.purchase_price : null, contacts: [] };
        // POZOR: getPrefill vrací { type, label, groups, values } — pole smlouvy jsou ve .values!
        let cf = {};
        try {
          const pf = contracts.getPrefill('rezervacni', pseudoSite, our, contractLang);
          cf = Object.assign({}, (pf && pf.values) || {});
        } catch (e) { cf = { _lang: isCs ? 'cs' : contractLang }; }
        if (!isCs) cf._lang = contractLang;
        // Zájemce = zákazník (údaje z rezervačního formuláře v portálu).
        cf.buyer_name = rec.buyer_name || cf.buyer_name || '';
        cf.buyer_address = rec.buyer_address || cf.buyer_address || '';
        cf.buyer_ico = rec.buyer_ico || cf.buyer_ico || '';
        cf.buyer_dic = rec.buyer_dic || cf.buyer_dic || '';
        cf.buyer_rep = rec.buyer_rep || cf.buyer_rep || '';
        cf.buyer_bank = rec.buyer_bank || cf.buyer_bank || '';
        cf._reverse_charge = _isEuReverseCharge(cf.buyer_dic);
        cf.seller_bank = cf.seller_bank || OUR_BANK_LINE;
        // Podmínky rezervace z právě vytvořené rezervace.
        cf.location_name = kioskLabel ? (code + ' — ' + kioskLabel) : ((isCs ? 'Lokalita ' : 'Location ') + code);
        if (kioskLabel) cf.location_address = kioskLabel;
        // Poplatek = dny × sazba (v CZK). Když je zvolená jiná měna, přepočteme
        // aktuálním kurzem ČNB a do smlouvy dáme částku i měnu.
        if (rec.fee_total != null) {
          let feeAmount = Math.round(rec.fee_total);
          let feeCur = isCs ? 'Kč' : 'CZK';
          if (contractCur !== 'CZK') {
            try {
              const rates = await fxRatesCzk();
              const rate = rates && rates[contractCur];
              if (rate > 0) {
                feeAmount = Math.round(rec.fee_total / rate);
                feeCur = contractCur;
              }
            } catch (e) { /* zůstane CZK */ }
          }
          cf.reservation_fee = feeAmount.toLocaleString('cs-CZ');
          cf.reservation_fee_currency = feeCur;
          // Částka slovy: česky pro Kč, anglicky pro EN smlouvy (jen celé částky).
          cf.reservation_fee_words = '';
          if (Number.isInteger(feeAmount)) {
            const CUR_CZ = { 'Kč': 'korun českých', CZK: 'korun českých', EUR: 'eur', USD: 'amerických dolarů', GBP: 'britských liber' };
            const CUR_EN = { CZK: 'Czech crowns', 'Kč': 'Czech crowns', EUR: 'euros', USD: 'US dollars', GBP: 'pounds sterling' };
            if (isCs) {
              const w = czAmountWords(feeAmount);
              if (w) cf.reservation_fee_words = w + ' ' + (CUR_CZ[feeCur] || feeCur);
            } else {
              const w = enAmountWords(feeAmount);
              if (w) cf.reservation_fee_words = w + ' ' + (CUR_EN[feeCur] || feeCur);
            }
          }
        }
        // Splatnost poplatku = den podpisu smlouvy (prázdné fee_due_days → „v den podpisu").
        cf.fee_due_days = '';
        cf.reservation_period = days + (isCs ? ' dní' : ' days');
        cf.reserved_until = reservedUntil.toLocaleDateString(isCs ? 'cs-CZ' : 'en-GB');
        const token = crypto.randomBytes(24).toString('hex');
        const contract = await prisma.compoundingContract.create({
          data: { kiosk_code: code, kiosk_label: kioskLabel || null, type: 'rezervacni', status: 'k_autorizaci', fields: cf, share_token: token, share_expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000) },
        });

        // KUPNÍ smlouva se podepisuje SPOLEČNĚ s rezervační — vytvoří se hned a
        // provázáním (_linked_contract_id) se podpisy z rezervační propisují i do ní.
        let kupniContract = null;
        try {
          const alreadyKupni = await prisma.compoundingContract.findFirst({
            where: { kiosk_code: code, type: 'kupni', status: { notIn: ['podepsano'] } }, select: { id: true },
          });
          if (alreadyKupni) {
            // Kupní už existuje → jen ji provaž s rezervační, ať se podpisy propisují.
            const exist = await prisma.compoundingContract.findUnique({ where: { id: alreadyKupni.id } });
            if (exist) {
              const ef = Object.assign({}, exist.fields || {}, { _linked_contract_id: contract.id });
              await prisma.compoundingContract.update({
                where: { id: exist.id },
                data: { fields: ef, status: (exist.status === 'koncept' ? 'k_autorizaci' : exist.status) },
              });
              await prisma.compoundingContract.update({
                where: { id: contract.id },
                data: { fields: Object.assign({}, cf, { _linked_contract_id: exist.id }) },
              });
              kupniContract = exist;
            }
          }
          if (!alreadyKupni) {
            const cfgMap2 = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
            const cfg2 = cfgMap2[code] || {};
            const ks2 = await _sisKiosks();
            const kk2 = ks2.find((k) => k.code === code) || {};
            const fx2 = await fxRatesCzk();
            const eur2 = fx2.EUR || 25;
            const ver2 = String(cfg2.version || '').toLowerCase();
            const pl2 = cs.pricelist || {};
            const machineCzk = (pl2[ver2] && pl2[ver2].eur != null && isFinite(Number(pl2[ver2].eur))) ? Math.round(Number(pl2[ver2].eur) * eur2) : null;
            const totalCzk = (rec.purchase_price != null) ? Number(rec.purchase_price) : null;
            const localityCzk = (totalCzk != null && machineCzk != null) ? Math.max(0, totalCzk - machineCzk) : null;
            const pseudoKupni = {
              name: (isCs ? 'Lokalita ' : 'Location ') + code,
              address: kioskLabel, city: '', zip: '', country: 'CZ',
              purchase_price: localityCzk,
              pradlomat_ref: code, contacts: [],
              _avgTurnover: (typeof kk2.avgTop3 === 'number' && isFinite(kk2.avgTop3)) ? kk2.avgTop3 : null,
              _locationMonths: Number.isFinite(cs.locationMonths) ? cs.locationMonths : 12,
              _version: ver2 || null,
              _machinePrice: machineCzk,
              _servicePct: Number.isFinite(cs.servicePct) ? cs.servicePct : 15,
              _buybackPct: Number.isFinite(cs.buybackPct) ? cs.buybackPct : 65,
              _buybackYears: Number.isFinite(cs.buybackYears) ? cs.buybackYears : 5,
            };
            let kf = {};
            try {
              const pf2 = contracts.getPrefill('kupni', pseudoKupni, our, contractLang);
              kf = Object.assign({}, (pf2 && pf2.values) || {});
            } catch (e) { kf = {}; }
            if (!isCs) kf._lang = contractLang;
            kf.buyer_name = rec.buyer_name || '';
            kf.buyer_address = rec.buyer_address || '';
            kf.buyer_ico = rec.buyer_ico || '';
            kf.buyer_dic = rec.buyer_dic || '';
            kf.buyer_rep = rec.buyer_rep || '';
            kf.buyer_bank = rec.buyer_bank || '';
            kf._reverse_charge = _isEuReverseCharge(kf.buyer_dic);
            kf.location_desc = kioskLabel ? (code + ' — ' + kioskLabel) : code;
            // Ceny v měně zvolené na portálu (kurz ČNB).
            const rate2 = (contractCur !== 'CZK') ? ((fx2 && fx2[contractCur]) || 0) : 1;
            const priceInCur = (czk) => {
              if (czk == null || !isFinite(czk)) return '';
              if (contractCur !== 'CZK' && rate2 > 0) return (Math.round((czk / rate2) * 100) / 100).toLocaleString('cs-CZ');
              return Math.round(czk).toLocaleString('cs-CZ');
            };
            kf.price_currency = (contractCur !== 'CZK' && rate2 > 0) ? contractCur : (isCs ? 'Kč' : 'CZK');
            if (machineCzk != null) kf.price_machine = priceInCur(machineCzk);
            if (localityCzk != null) kf.price_location = priceInCur(localityCzk);
            if (totalCzk != null) kf.price_total = priceInCur(totalCzk);
            if (rec.fee_total != null) kf.reservation_credit = priceInCur(rec.fee_total);
            kf._linked_contract_id = contract.id;
            const token2 = crypto.randomBytes(24).toString('hex');
            kupniContract = await prisma.compoundingContract.create({
              data: { kiosk_code: code, kiosk_label: kioskLabel || null, type: 'kupni', status: 'k_autorizaci', fields: kf, share_token: token2, share_expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000) },
            });
            // Zpětná vazba: rezervační smlouva zná ID kupní.
            await prisma.compoundingContract.update({
              where: { id: contract.id },
              data: { fields: Object.assign({}, cf, { _linked_contract_id: kupniContract.id }) },
            });
          }
        } catch (e) { console.error('[compounder] auto kupní smlouva selhala:', e.message); }

        const signUrl = (getAppUrl() || '') + '/modules/podpis-smlouvy/index.html?id=' + contract.id;
        compounderNotify.notifyContractAwaitingAuthorization(prisma, contract, signUrl).catch(() => {});
      }
    } catch (e) { console.error('[compounder] auto rezervační smlouva selhala:', e.message); }

    res.json({ ok: true, id: rec.id, code, days, feePerDay, feeTotal, signUntil, feeUntil, reservedUntil });
  } catch (err) { next(err); }
});

// POST /api/compounder/reservations/:id/regenerate-contracts — admin
// Přegeneruje pole nepodepsaných smluv (rezervační + kupní) této rezervace podle
// aktuálního kódu. Měnu a jazyk odvodí z existujících smluv (rezervace si je sama
// nepamatuje). ID, tokeny, provázání i stav smluv zůstávají zachované.
router.post('/reservations/:id/regenerate-contracts', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ ok: false, error: 'Neplatné ID.' });
    const rec = await prisma.locationReservation.findUnique({ where: { id } });
    if (!rec) return res.status(404).json({ ok: false, error: 'Rezervace nenalezena.' });
    const code = rec.kiosk_code;
    const rezC = await prisma.compoundingContract.findFirst({ where: { kiosk_code: code, type: 'rezervacni', status: { notIn: ['podepsano'] } }, orderBy: { id: 'desc' } });
    const kupC = await prisma.compoundingContract.findFirst({ where: { kiosk_code: code, type: 'kupni', status: { notIn: ['podepsano'] } }, orderBy: { id: 'desc' } });
    if (!rezC && !kupC) return res.status(404).json({ ok: false, error: 'K teto rezervaci neni zadna nepodepsana smlouva k pregenerovani.' });

    const exRez = (rezC && rezC.fields) || {};
    const exKup = (kupC && kupC.fields) || {};
    const contractLang = String(exRez._lang || exKup._lang || 'cs').toLowerCase().slice(0, 2);
    const isCs = contractLang === 'cs' || !contractLang;
    let contractCur = String(exKup.price_currency || exRez.reservation_fee_currency || rec.currency || 'CZK').toUpperCase();
    if (contractCur === 'KC' || contractCur === 'KČ') contractCur = 'CZK';
    if (['CZK', 'EUR', 'USD', 'GBP'].indexOf(contractCur) === -1) contractCur = 'CZK';

    const our = await getOurCompany().catch(() => null);
    const _ki = await _sisKioskInfo(code);
    const kioskLabel = _ki.label;
    const cs = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT });
    const fx = await fxRatesCzk();

    // ---- Rezervacni smlouva ----
    if (rezC) {
      const pseudoSite = { name: (isCs ? 'Lokalita ' : 'Location ') + code, address: kioskLabel, pradlomat_ref: code, purchase_price: (rec.purchase_price != null) ? rec.purchase_price : null, contacts: [] };
      let cf = {};
      try { const pf = contracts.getPrefill('rezervacni', pseudoSite, our, contractLang); cf = Object.assign({}, (pf && pf.values) || {}); } catch (e) { cf = { _lang: isCs ? 'cs' : contractLang }; }
      if (!isCs) cf._lang = contractLang;
      cf.buyer_name = rec.buyer_name || cf.buyer_name || '';
      cf.buyer_address = rec.buyer_address || cf.buyer_address || '';
      cf.buyer_ico = rec.buyer_ico || cf.buyer_ico || '';
      cf.buyer_dic = rec.buyer_dic || cf.buyer_dic || '';
      cf.buyer_rep = rec.buyer_rep || cf.buyer_rep || '';
      cf.buyer_bank = rec.buyer_bank || cf.buyer_bank || '';
      cf._reverse_charge = _isEuReverseCharge(cf.buyer_dic);
      cf.seller_bank = cf.seller_bank || OUR_BANK_LINE;
      cf.location_name = kioskLabel ? (code + ' — ' + kioskLabel) : ((isCs ? 'Lokalita ' : 'Location ') + code);
      if (kioskLabel) cf.location_address = kioskLabel;
      if (rec.fee_total != null) {
        let feeAmount = Math.round(rec.fee_total);
        let feeCur = isCs ? 'Kč' : 'CZK';
        if (contractCur !== 'CZK') {
          const rate = fx && fx[contractCur];
          if (rate > 0) { feeAmount = Math.round(rec.fee_total / rate); feeCur = contractCur; }
        }
        cf.reservation_fee = feeAmount.toLocaleString('cs-CZ');
        cf.reservation_fee_currency = feeCur;
        cf.reservation_fee_words = '';
        if (Number.isInteger(feeAmount)) {
          const CUR_CZ = { 'Kč': 'korun českých', CZK: 'korun českých', EUR: 'eur', USD: 'amerických dolarů', GBP: 'britských liber' };
          const CUR_EN = { CZK: 'Czech crowns', 'Kč': 'Czech crowns', EUR: 'euros', USD: 'US dollars', GBP: 'pounds sterling' };
          if (isCs) { const w = czAmountWords(feeAmount); if (w) cf.reservation_fee_words = w + ' ' + (CUR_CZ[feeCur] || feeCur); }
          else { const w = enAmountWords(feeAmount); if (w) cf.reservation_fee_words = w + ' ' + (CUR_EN[feeCur] || feeCur); }
        }
      }
      cf.fee_due_days = '';
      if (rec.days != null) cf.reservation_period = rec.days + (isCs ? ' dní' : ' days');
      if (rec.reserved_until) cf.reserved_until = new Date(rec.reserved_until).toLocaleDateString(isCs ? 'cs-CZ' : 'en-GB');
      cf._linked_contract_id = kupC ? kupC.id : (exRez._linked_contract_id || null);
      await prisma.compoundingContract.update({ where: { id: rezC.id }, data: { fields: cf } });
    }

    // ---- Kupni smlouva ----
    if (kupC) {
      const cfgMap = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
      const cfg = cfgMap[code] || {};
      const ks = await _sisKiosks();
      const kk = ks.find((k) => k.code === code) || {};
      const eur = fx.EUR || 25;
      const ver = String(cfg.version || '').toLowerCase();
      const pl = cs.pricelist || {};
      const machineCzk = (pl[ver] && pl[ver].eur != null && isFinite(Number(pl[ver].eur))) ? Math.round(Number(pl[ver].eur) * eur) : null;
      const totalCzk = (rec.purchase_price != null) ? Number(rec.purchase_price) : null;
      const localityCzk = (totalCzk != null && machineCzk != null) ? Math.max(0, totalCzk - machineCzk) : null;
      const pseudoKupni = {
        name: (isCs ? 'Lokalita ' : 'Location ') + code, address: kioskLabel, city: '', zip: '', country: 'CZ',
        purchase_price: localityCzk, pradlomat_ref: code, contacts: [],
        _avgTurnover: (typeof kk.avgTop3 === 'number' && isFinite(kk.avgTop3)) ? kk.avgTop3 : null,
        _locationMonths: Number.isFinite(cs.locationMonths) ? cs.locationMonths : 12,
        _version: ver || null, _machinePrice: machineCzk,
        _servicePct: Number.isFinite(cs.servicePct) ? cs.servicePct : 15,
        _buybackPct: Number.isFinite(cs.buybackPct) ? cs.buybackPct : 65,
        _buybackYears: Number.isFinite(cs.buybackYears) ? cs.buybackYears : 5,
      };
      let kf = {};
      try { const pf = contracts.getPrefill('kupni', pseudoKupni, our, contractLang); kf = Object.assign({}, (pf && pf.values) || {}); } catch (e) { kf = {}; }
      if (!isCs) kf._lang = contractLang;
      kf.buyer_name = rec.buyer_name || '';
      kf.buyer_address = rec.buyer_address || '';
      kf.buyer_ico = rec.buyer_ico || '';
      kf.buyer_dic = rec.buyer_dic || '';
      kf.buyer_rep = rec.buyer_rep || '';
      kf.buyer_bank = rec.buyer_bank || '';
      kf._reverse_charge = _isEuReverseCharge(kf.buyer_dic);
      kf.location_desc = kioskLabel ? (code + ' — ' + kioskLabel) : code;
      const rate2 = (contractCur !== 'CZK') ? ((fx && fx[contractCur]) || 0) : 1;
      const priceInCur = (czk) => {
        if (czk == null || !isFinite(czk)) return '';
        if (contractCur !== 'CZK' && rate2 > 0) return (Math.round((czk / rate2) * 100) / 100).toLocaleString('cs-CZ');
        return Math.round(czk).toLocaleString('cs-CZ');
      };
      kf.price_currency = (contractCur !== 'CZK' && rate2 > 0) ? contractCur : (isCs ? 'Kč' : 'CZK');
      if (machineCzk != null) kf.price_machine = priceInCur(machineCzk);
      if (localityCzk != null) kf.price_location = priceInCur(localityCzk);
      if (totalCzk != null) kf.price_total = priceInCur(totalCzk);
      if (rec.fee_total != null) kf.reservation_credit = priceInCur(rec.fee_total);
      kf._linked_contract_id = rezC ? rezC.id : (exKup._linked_contract_id || null);
      await prisma.compoundingContract.update({ where: { id: kupC.id }, data: { fields: kf } });
    }

    res.json({ ok: true, currency: contractCur, lang: contractLang, regenerated: { rezervacni: rezC ? rezC.id : null, kupni: kupC ? kupC.id : null } });
  } catch (err) { next(err); }
});

// GET /api/compounder/reservations — admin přehled
router.get('/reservations', requireAuth, async (req, res, next) => {
  try {
    await expireStaleReservations();
    const status = req.query.status ? String(req.query.status) : null;
    const where = {};
    if (status) where.status = status;
    const rows = await prisma.locationReservation.findMany({ where, orderBy: { created_at: 'desc' }, take: 500 });
    // Doplň celé jméno kupujícího z propojeného kontaktu (jméno + příjmení), když je uloženo jen křestní.
    try {
      const lids = Array.from(new Set(rows.map((r) => r.lead_id).filter(Boolean)));
      if (lids.length) {
        const leads = await prisma.compounderLead.findMany({ where: { id: { in: lids } }, select: { id: true, name: true, first_name: true, last_name: true } });
        const lmap = new Map(leads.map((l) => [l.id, l]));
        rows.forEach((r) => {
          const l = r.lead_id ? lmap.get(r.lead_id) : null;
          const full = l ? ([l.first_name, l.last_name].filter(Boolean).join(' ').trim() || (l.name || '')) : '';
          // Použij plné jméno z kontaktu, pokud je delší/úplnější než uložené buyer_name.
          if (full && (!r.buyer_name || full.length > String(r.buyer_name).length)) r.buyer_name_full = full;
        });
      }
    } catch (e) { /* doplnění jména best-effort */ }
    // Název lokality (místo/město) z kiosk-values místo holého kódu.
    try {
      const ks = await _sisKiosks();
      const kmap = new Map((ks || []).map((k) => [String(k.code), k.label || '']));
      rows.forEach((r) => { const lbl = kmap.get(String(r.kiosk_code)); if (lbl) { const ci = lbl.indexOf(','); r.location_name = (ci > 0 ? lbl.slice(0, ci) : lbl).trim(); } });
    } catch (e) { /* název lokality best-effort */ }
    res.json(rows);
  } catch (err) { next(err); }
});

// POST /reservations — ruční založení rezervace z modulu (admin). Bez vazby na lead/nabídku.
router.post('/reservations', requireAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const code = String(b.kiosk_code || '').trim().toUpperCase().slice(0, 40);
    if (!code) return res.status(400).json({ error: 'Zadej kód lokality.' });
    const STATUSES = ['hold', 'reserved', 'active', 'completed', 'cancelled', 'expired'];
    const status = STATUSES.indexOf(String(b.status)) >= 0 ? String(b.status) : 'reserved';
    const days = Math.max(0, Math.round(Number(b.days) || 0));
    let reserved_until = null;
    if (b.reserved_until) { const d = new Date(String(b.reserved_until)); if (!isNaN(d.getTime())) { d.setHours(23, 59, 59, 0); reserved_until = d; } }
    if (!reserved_until && days > 0) reserved_until = new Date(Date.now() + days * 86400000);
    const num = (v) => (v != null && v !== '' && isFinite(Number(v))) ? Math.round(Number(v)) : null;
    const rec = await prisma.locationReservation.create({
      data: {
        kiosk_code: code,
        lead_id: (b.lead_id && Number.isInteger(Number(b.lead_id))) ? Number(b.lead_id) : null,
        status, on_trust: !!b.on_trust,
        days, fee_per_day: num(b.fee_per_day) || 0, fee_total: num(b.fee_total) || 0,
        purchase_price: num(b.purchase_price),
        currency: String(b.currency || 'CZK').toUpperCase().slice(0, 3),
        reserved_until,
        sign_until: b.sign_until ? new Date(b.sign_until) : null,
        fee_until: b.fee_until ? new Date(b.fee_until) : null,
        fee_paid_at: (status === 'active' || b.on_trust) ? new Date() : null,
        buyer_name: b.buyer_name ? String(b.buyer_name).trim().slice(0, 255) : null,
        buyer_email: b.buyer_email ? String(b.buyer_email).trim().slice(0, 255) : null,
        buyer_phone: b.buyer_phone ? String(b.buyer_phone).trim().slice(0, 40) : null,
      },
    });
    res.status(201).json({ ok: true, reservation: rec });
  } catch (err) { next(err); }
});

// PATCH /reservations/:id/buyer — ruční doplnění/úprava fakturačních údajů kupujícího (admin).
router.patch('/reservations/:id(\\d+)/buyer', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const rec = await prisma.locationReservation.findUnique({ where: { id } });
    if (!rec) return res.status(404).json({ error: 'Rezervace nenalezena' });
    const b = req.body || {};
    const clip = (v, n) => (v == null ? undefined : (String(v).trim().slice(0, n) || null));
    const data = {};
    if (b.buyer_name !== undefined) data.buyer_name = clip(b.buyer_name, 255);
    if (b.buyer_ico !== undefined) data.buyer_ico = clip(b.buyer_ico, 20);
    if (b.buyer_dic !== undefined) data.buyer_dic = clip(b.buyer_dic, 20);
    if (b.buyer_address !== undefined) data.buyer_address = clip(b.buyer_address, 2000);
    if (b.buyer_rep !== undefined) data.buyer_rep = clip(b.buyer_rep, 255);
    if (b.buyer_bank !== undefined) data.buyer_bank = clip(b.buyer_bank, 120);
    if (b.buyer_email !== undefined) data.buyer_email = clip(b.buyer_email, 255);
    if (b.buyer_phone !== undefined) data.buyer_phone = clip(b.buyer_phone, 40);
    const upd = await prisma.locationReservation.update({ where: { id }, data });
    // Propis ke kontaktu (firma + doplnění).
    if (rec.lead_id) {
      try {
        const lead = await prisma.compounderLead.findUnique({ where: { id: rec.lead_id } });
        if (lead) { const patch = {}; if (data.buyer_name && !lead.company) patch.company = String(data.buyer_name).slice(0, 255); if (Object.keys(patch).length) await prisma.compounderLead.update({ where: { id: lead.id }, data: patch }); }
      } catch (e) {}
    }
    res.json({ ok: true, reservation: upd });
  } catch (err) { next(err); }
});

// PATCH /reservations/:id/schedule — ruční úprava termínu rezervace (datum + počet dní).
router.patch('/reservations/:id(\\d+)/schedule', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const rec = await prisma.locationReservation.findUnique({ where: { id } });
    if (!rec) return res.status(404).json({ error: 'Rezervace nenalezena' });
    const b = req.body || {};
    const data = {};
    // Datum rezervace (Vytvořeno) — bereme jako počátek běhu lhůty.
    let startDate = rec.created_at ? new Date(rec.created_at) : new Date();
    if (b.created_at !== undefined && b.created_at) {
      const d = new Date(String(b.created_at));
      if (!isNaN(d.getTime())) { data.created_at = d; startDate = d; }
    }
    // Počet dní.
    let days = rec.days;
    if (b.days !== undefined && b.days !== '') {
      days = Math.max(0, Math.round(Number(b.days) || 0));
      data.days = days;
    }
    // Konec rezervace: explicitně zadaný má přednost, jinak přepočti z datumu + dní.
    if (b.reserved_until !== undefined && b.reserved_until) {
      const d = new Date(String(b.reserved_until));
      if (!isNaN(d.getTime())) { d.setHours(23, 59, 59, 0); data.reserved_until = d; }
    } else if ((b.days !== undefined || b.created_at !== undefined) && days > 0) {
      const d = new Date(startDate.getTime() + days * 86400000);
      d.setHours(23, 59, 59, 0);
      data.reserved_until = d;
    }
    if (b.sign_until !== undefined) data.sign_until = b.sign_until ? new Date(String(b.sign_until)) : null;
    if (b.fee_until !== undefined) data.fee_until = b.fee_until ? new Date(String(b.fee_until)) : null;
    // Dodatečná sleva (%) — promítne se do vygenerovaných smluv.
    if (b.extra_discount_pct !== undefined) {
      const v = (b.extra_discount_pct === '' || b.extra_discount_pct === null) ? null : Number(b.extra_discount_pct);
      data.extra_discount_pct = (v != null && isFinite(v)) ? Math.max(0, Math.min(100, v)) : null;
    }
    if (!Object.keys(data).length) return res.json({ ok: true, reservation: rec });
    const upd = await prisma.locationReservation.update({ where: { id }, data });
    res.json({ ok: true, reservation: upd });
  } catch (err) { next(err); }
});

// POST /reservations/:id/generate-contracts — hromadně vygeneruje smlouvy k rezervaci
// PŘEDVYPLNĚNÉ daty lokality (Compounding) + iniciály kupujícího. Nepřepisuje už podepsané.
router.post('/reservations/:id(\\d+)/generate-contracts', requireAuth, async (req, res, next) => {
  try {
    const rec = await prisma.locationReservation.findUnique({ where: { id: Number(req.params.id) } });
    if (!rec) return res.status(404).json({ error: 'Rezervace nenalezena' });
    const code = rec.kiosk_code;
    if (!code) return res.status(400).json({ error: 'Rezervace nemá lokalitu.' });
    const wantTypes = Array.isArray(req.body && req.body.types) && req.body.types.length
      ? req.body.types.filter((t) => ['rezervacni', 'kupni', 'servisni'].indexOf(t) >= 0)
      : ['rezervacni', 'kupni', 'servisni'];
    const force = !!(req.body && req.body.force);
    // Společný kontext (lokalita + ceny) — spočítá se jednou.
    const our = await getOurCompany().catch(() => null);
    let lang = 'cs';
    try { const l = rec.lead_id ? await prisma.compounderLead.findUnique({ where: { id: rec.lead_id }, select: { lang: true } }) : null; if (l && l.lang) lang = String(l.lang).toLowerCase().slice(0, 2); } catch (e) {}
    const isCs = lang === 'cs' || !lang;
    const ki = await _sisKioskInfo(code);
    const cs = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT });
    const cfgMap = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
    const cfg = cfgMap[code] || {};
    const ks = await _sisKiosks();
    const kk = ks.find((k) => k.code === code) || {};
    const fx = await fxRatesCzk();
    const eur = fx.EUR || 25;
    const ver = String(cfg.version || '').toLowerCase();
    const pl = cs.pricelist || {};
    const machineCzk = (pl[ver] && pl[ver].eur != null && isFinite(Number(pl[ver].eur))) ? Math.round(Number(pl[ver].eur) * eur) : null;
    const totalCzk = (rec.purchase_price != null) ? Number(rec.purchase_price) : null;
    const localityCzk = (totalCzk != null && machineCzk != null) ? Math.max(0, totalCzk - machineCzk) : null;
    const pseudo = {
      name: (isCs ? 'Lokalita ' : 'Location ') + code, address: ki.label, city: '', zip: '', country: 'CZ',
      purchase_price: localityCzk, pradlomat_ref: code, contacts: [],
      _avgTurnover: (typeof kk.avgTop3 === 'number' && isFinite(kk.avgTop3)) ? kk.avgTop3 : null,
      _locationMonths: Number.isFinite(cs.locationMonths) ? cs.locationMonths : 12,
      _version: ver || null, _machinePrice: machineCzk,
      _servicePct: Number.isFinite(cs.servicePct) ? cs.servicePct : 15,
      _buybackPct: Number.isFinite(cs.buybackPct) ? cs.buybackPct : 65,
      _buybackYears: Number.isFinite(cs.buybackYears) ? cs.buybackYears : 5,
    };
    const cur = (String(rec.currency || 'CZK').toUpperCase() !== 'CZK') ? String(rec.currency).toUpperCase() : 'CZK';
    const rate = (cur !== 'CZK') ? ((fx && fx[cur]) || 0) : 1;
    const priceInCur = (czk) => { if (czk == null || !isFinite(czk)) return ''; if (cur !== 'CZK' && rate > 0) return (Math.round((czk / rate) * 100) / 100).toLocaleString('cs-CZ'); return Math.round(czk).toLocaleString('cs-CZ'); };
    const created = []; const skipped = [];
    for (const type of wantTypes) {
      if (!force) {
        const exists = await prisma.compoundingContract.findFirst({ where: { kiosk_code: code, type, status: { notIn: ['podepsano'] } }, select: { id: true } });
        if (exists) { skipped.push({ type, id: exists.id, reason: 'existuje' }); continue; }
      }
      let f = {};
      try { const pf = contracts.getPrefill(type, pseudo, our, lang); f = Object.assign({}, (pf && pf.values) || {}); } catch (e) { f = {}; }
      if (!isCs) f._lang = lang;
      // Iniciály kupujícího z rezervace (doplněné přes „Vyžádat údaje" nebo ručně).
      f.buyer_name = rec.buyer_name || f.buyer_name || '';
      f.buyer_address = rec.buyer_address || f.buyer_address || '';
      f.buyer_ico = rec.buyer_ico || f.buyer_ico || '';
      f.buyer_dic = rec.buyer_dic || f.buyer_dic || '';
      f.buyer_rep = rec.buyer_rep || f.buyer_rep || '';
      f.buyer_bank = rec.buyer_bank || f.buyer_bank || '';
      f._reverse_charge = _isEuReverseCharge(f.buyer_dic);
      f.location_desc = ki.label ? (code + ' — ' + ki.label) : code;
      f.price_currency = (cur !== 'CZK' && rate > 0) ? cur : (isCs ? 'Kč' : 'CZK');
      if (machineCzk != null) f.price_machine = priceInCur(machineCzk);
      if (localityCzk != null) f.price_location = priceInCur(localityCzk);
      if (totalCzk != null) f.price_total = priceInCur(totalCzk);
      if (rec.fee_total != null) f.reservation_credit = priceInCur(rec.fee_total);
      const token = crypto.randomBytes(24).toString('hex');
      const row = await prisma.compoundingContract.create({
        data: { kiosk_code: code, kiosk_label: ki.label || null, type, status: 'koncept', fields: f, share_token: token, share_expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000) },
      });
      created.push({ type, id: row.id });
    }
    res.json({ ok: true, created, skipped });
  } catch (err) { next(err); }
});

// POST /reservations/:id/contracts-docx — vygeneruje SADU DOCX smluv (kupní, nájemní, přílohy 1–3)
// předvyplněných daty rezervace/kontaktu, lokality (Compounding) a SIS (příloha 3). Vrací ZIP.
const contractDocx = require('../services/docx/contract-docx');
async function _sisTxBase() {
  return (process.env.SIS_KIOSK_TX_API_URL || (process.env.SIS_KIOSK_API_URL ? process.env.SIS_KIOSK_API_URL.replace(/kiosk-values\/?$/, 'kiosk-transactions') : 'https://sis-test.infinitygrid.cloud/api/public/kiosk-transactions')).replace(/\/$/, '');
}
async function _sisRevenueForContract(code) {
  const apiKey = process.env.SIS_KIOSK_API_KEY;
  const CZ = ['Leden', 'Únor', 'Březen', 'Duben', 'Květen', 'Červen', 'Červenec', 'Srpen', 'Září', 'Říjen', 'Listopad', 'Prosinec'];
  const now = new Date();
  const keys = []; for (let i = 12; i >= 1; i--) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); keys.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')); }
  const sums = {}; keys.forEach((k) => sums[k] = 0);
  let firstTs = null; const base = await _sisTxBase();
  if (!apiKey) return { firstTs: null, months12: [], total12: null, avg: null, periodLabel: null };
  let offset = 0, pages = 0, total = null; const started = Date.now();
  while (pages < 200) {
    if (Date.now() - started > 20000) break;
    let r; try { r = await fetch(base + '/' + encodeURIComponent(code) + '?limit=500&offset=' + offset, { headers: { 'X-API-Key': apiKey, 'Accept': 'application/json' } }); } catch (e) { break; }
    if (!r || !r.ok) break;
    const d = await r.json().catch(() => ({}));
    const txs = Array.isArray(d.transactions) ? d.transactions : [];
    if (typeof d.total === 'number') total = d.total;
    if (!txs.length) break;
    for (const t of txs) {
      const ts = t.datetime ? new Date(t.datetime).getTime() : 0;
      if (ts && (firstTs == null || ts < firstTs)) firstTs = ts;
      if (String(t.status) !== 'Successful' || !ts) continue;
      const dt = new Date(ts); const ym = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
      if (ym in sums) sums[ym] += (Number(t.amount) || 0);
    }
    offset += txs.length; pages++;
    if (total && offset >= total) break;
  }
  const monthsNewestFirst = keys.slice().reverse().map((k) => { const p = k.split('-'); return { label: CZ[Number(p[1]) - 1] + ' ' + p[0], value: Math.round(sums[k]) }; });
  let sum = 0; keys.forEach((k) => sum += sums[k]);
  const fk = keys[0].split('-'); const lk = keys[keys.length - 1].split('-');
  return { firstTs, months12: monthsNewestFirst, total12: Math.round(sum), avg: Math.round(sum / 12), periodLabel: CZ[Number(fk[1]) - 1] + ' ' + fk[0] + ' – ' + CZ[Number(lk[1]) - 1].toLowerCase() + ' ' + lk[0] };
}
// Přidělí (nebo vrátí už přidělené) číslo smlouvy k rezervaci. Číslo se přidělí JEDNOU
// a natrvalo uloží k rezervaci (contract_no_kupni/najemni), takže se při dalších generacích
// nemění a nikdy nekoliduje. Sekvence (contracts.seq) je globální a čte se ČERSTVĚ z DB
// v transakci (bez 30s cache getSetting), aby dvě rezervace nedostaly stejné číslo.
async function _reservationContractNumbers(recId) {
  const year = new Date().getFullYear();
  const rec = await prisma.locationReservation.findUnique({ where: { id: recId }, select: { contract_seq: true, contract_no_kupni: true, contract_no_najemni: true, contract_year: true } });
  // Už přidělené pro letošní rok → vrať beze změny (trvalé, neměnné).
  if (rec && rec.contract_no_kupni && rec.contract_year === year) {
    return { year, n: rec.contract_seq, kupni: rec.contract_no_kupni, najemni: rec.contract_no_najemni };
  }
  // Migrace ze staré mapy (contracts.res_numbers) — zachovej dřív přidělené číslo (např. 2026K0002).
  try {
    const oldMap = (await getSetting('contracts.res_numbers', { type: 'json', defaultValue: {} })) || {};
    const prev = oldMap[recId] || oldMap[String(recId)];
    if (prev && prev.year === year && prev.kupni) {
      await prisma.locationReservation.update({ where: { id: recId }, data: { contract_seq: prev.n || null, contract_no_kupni: prev.kupni, contract_no_najemni: prev.najemni || (year + 'N' + String(prev.n || 0).padStart(4, '0')), contract_year: year } }).catch(() => {});
      return { year, n: prev.n, kupni: prev.kupni, najemni: prev.najemni || (year + 'N' + String(prev.n || 0).padStart(4, '0')) };
    }
  } catch (e) {}
  // Atomicky rezervuj další pořadové číslo v globální sekvenci.
  const seq = await prisma.$transaction(async (tx) => {
    const row = await tx.appSetting.findUnique({ where: { key: 'contracts.seq' } });
    const cur = row ? (parseInt(row.value, 10) || 0) : 0;
    const next = cur < 1 ? 1 : cur; // první číslo = 1
    const stored = String(next + 1);
    if (row) await tx.appSetting.update({ where: { key: 'contracts.seq' }, data: { value: stored, value_type: 'number' } });
    else await tx.appSetting.create({ data: { key: 'contracts.seq', value: stored, value_type: 'number' } });
    return next;
  });
  const out = { year, n: seq, kupni: year + 'K' + String(seq).padStart(4, '0'), najemni: year + 'N' + String(seq).padStart(4, '0') };
  // Ulož natrvalo k rezervaci.
  await prisma.locationReservation.update({ where: { id: recId }, data: { contract_seq: seq, contract_no_kupni: out.kupni, contract_no_najemni: out.najemni, contract_year: year } }).catch(() => {});
  return out;
}
router.post('/reservations/:id(\\d+)/contracts-docx', requireAuth, async (req, res, next) => {
  try {
    const rec = await prisma.locationReservation.findUnique({ where: { id: Number(req.params.id) } });
    if (!rec) return res.status(404).json({ error: 'Rezervace nenalezena' });
    const code = rec.kiosk_code;
    if (!code) return res.status(400).json({ error: 'Rezervace nemá lokalitu.' });
    const our = await getOurCompany().catch(() => null);
    const ki = await _sisKioskInfo(code);
    const cs = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT });
    const cfgMap = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
    const cfg = cfgMap[code] || {};
    const fx = await fxRatesCzk(); const eur = fx.EUR || 25;
    const ver = String(cfg.version || '').toLowerCase(); const pl = cs.pricelist || {};
    const machineCzk = (pl[ver] && pl[ver].eur != null && isFinite(Number(pl[ver].eur))) ? Math.round(Number(pl[ver].eur) * eur) : null;
    const totalCzk = (rec.purchase_price != null) ? Number(rec.purchase_price) : null; // původní kupní cena (v tabulce zůstává)
    const localityCzk = (totalCzk != null && machineCzk != null) ? Math.max(0, totalCzk - machineCzk) : null;
    // Dodatečná sleva (%) — ceny zůstávají původní, přidá se řádek „Cena po slevě".
    const discPct = (rec.extra_discount_pct != null && isFinite(Number(rec.extra_discount_pct))) ? Math.max(0, Math.min(100, Number(rec.extra_discount_pct))) : 0;
    const priceAfterDiscount = (discPct && totalCzk != null) ? Math.round(totalCzk * (1 - discPct / 100)) : null;
    const discountCzk = (priceAfterDiscount != null) ? (totalCzk - priceAfterDiscount) : null;
    const label = ki.label || code; const ci = label.indexOf(',');
    const locationName = ci > 0 ? label.slice(0, ci).trim() : label;
    const locationStreet = ci > 0 ? label.slice(ci + 1).trim() : '';
    let sis = { firstTs: null, months12: [], total12: null, avg: null, periodLabel: null };
    try { sis = await _sisRevenueForContract(code); } catch (e) {}
    const provozStart = sis.firstTs ? new Date(sis.firstTs).toLocaleDateString('cs-CZ').replace(/\s/g, '') : null;
    const provozDays = sis.firstTs ? Math.floor((Date.now() - sis.firstTs) / 86400000) : null;
    const nums = await _reservationContractNumbers(rec.id);
    const sidloOur = our ? [our.address, [our.zip, our.city].filter(Boolean).join(' ')].filter(Boolean).join(', ') : '';
    const fields = {
      kupniNo: nums.kupni, najemniNo: nums.najemni,
      buyerSlug: String(rec.buyer_name || '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'kontakt',
      seller: our ? { name: our.name, sidlo: sidloOur, ico: our.ico, dic: our.dic, rep: '', bank: our.bank_account, email: our.email } : {},
      buyer: { name: rec.buyer_name || '', sidlo: rec.buyer_address || '', ico: rec.buyer_ico || '', dic: rec.buyer_dic || '', rep: rec.buyer_rep || '', bank: rec.buyer_bank || '', email: rec.buyer_email || '' },
      locationName, locationStreet, locationAddr: label,
      priceMachine: machineCzk, priceLocation: localityCzk, priceTotal: totalCzk, fee: rec.fee_total || null,
      discountPct: discPct || null, discountCzk: discountCzk || null, priceAfterDiscount: priceAfterDiscount,
      provozStart, provozDays, periodLabel: sis.periodLabel,
      rev: { total12: sis.total12, avg: sis.avg, rentMonthly: (typeof cfg.rentMonthlyCzk === 'number' ? cfg.rentMonthlyCzk : null), months: sis.months12 },
    };
    const files = contractDocx.fillContracts(fields);
    const zipBuf = contractDocx.zipFiles(files);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="Smlouvy_' + code + '_' + nums.kupni + '.zip"');
    res.send(zipBuf);
  } catch (err) { next(err); }
});

// Pojistka: když k rezervaci chybí kupní smlouva (starý deploy, dřívější přeskočení…),
// dovytvoří se při akci „Poplatek přišel" a Velín dostane výzvu k podpisu za Best Series.
async function _ensureKupniContract(rec) {
  const code = rec.kiosk_code;
  if (!code) return;
  const already = await prisma.compoundingContract.findFirst({
    where: { kiosk_code: code, type: 'kupni', status: { notIn: ['podepsano'] } }, select: { id: true },
  });
  if (already) return;
  const our = await getOurCompany().catch(() => null);
  let lang = 'cs';
  try {
    const l = rec.lead_id ? await prisma.compounderLead.findUnique({ where: { id: rec.lead_id }, select: { lang: true } }) : null;
    if (l && l.lang) lang = String(l.lang).toLowerCase().slice(0, 2);
  } catch (e) {}
  const isCs = lang === 'cs' || !lang;
  const ki = await _sisKioskInfo(code);
  const cs = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT });
  const cfgMap = (await getSetting(COMPOUNDING_KIOSKS_KEY, { type: 'json', defaultValue: {} })) || {};
  const cfg = cfgMap[code] || {};
  const ks = await _sisKiosks();
  const kk = ks.find((k) => k.code === code) || {};
  const fx = await fxRatesCzk();
  const eur = fx.EUR || 25;
  const ver = String(cfg.version || '').toLowerCase();
  const pl = cs.pricelist || {};
  const machineCzk = (pl[ver] && pl[ver].eur != null && isFinite(Number(pl[ver].eur))) ? Math.round(Number(pl[ver].eur) * eur) : null;
  const totalCzk = (rec.purchase_price != null) ? Number(rec.purchase_price) : null;
  const localityCzk = (totalCzk != null && machineCzk != null) ? Math.max(0, totalCzk - machineCzk) : null;
  const pseudo = {
    name: (isCs ? 'Lokalita ' : 'Location ') + code,
    address: ki.label, city: '', zip: '', country: 'CZ',
    purchase_price: localityCzk, pradlomat_ref: code, contacts: [],
    _avgTurnover: (typeof kk.avgTop3 === 'number' && isFinite(kk.avgTop3)) ? kk.avgTop3 : null,
    _locationMonths: Number.isFinite(cs.locationMonths) ? cs.locationMonths : 12,
    _version: ver || null, _machinePrice: machineCzk,
    _servicePct: Number.isFinite(cs.servicePct) ? cs.servicePct : 15,
    _buybackPct: Number.isFinite(cs.buybackPct) ? cs.buybackPct : 65,
    _buybackYears: Number.isFinite(cs.buybackYears) ? cs.buybackYears : 5,
  };
  let kf = {};
  try {
    const pf = contracts.getPrefill('kupni', pseudo, our, lang);
    kf = Object.assign({}, (pf && pf.values) || {});
  } catch (e) { kf = {}; }
  if (!isCs) kf._lang = lang;
  kf.buyer_name = rec.buyer_name || '';
  kf.buyer_address = rec.buyer_address || '';
  kf.buyer_ico = rec.buyer_ico || '';
  kf.buyer_dic = rec.buyer_dic || '';
  kf.buyer_rep = rec.buyer_rep || '';
  kf.buyer_bank = rec.buyer_bank || '';
  kf._reverse_charge = _isEuReverseCharge(kf.buyer_dic);
  kf.location_desc = ki.label ? (code + ' — ' + ki.label) : code;
  const cur = (String(rec.currency || 'CZK').toUpperCase() !== 'CZK') ? String(rec.currency).toUpperCase() : 'CZK';
  const rate = (cur !== 'CZK') ? ((fx && fx[cur]) || 0) : 1;
  const priceInCur = (czk) => {
    if (czk == null || !isFinite(czk)) return '';
    if (cur !== 'CZK' && rate > 0) return (Math.round((czk / rate) * 100) / 100).toLocaleString('cs-CZ');
    return Math.round(czk).toLocaleString('cs-CZ');
  };
  kf.price_currency = (cur !== 'CZK' && rate > 0) ? cur : (isCs ? 'Kč' : 'CZK');
  if (machineCzk != null) kf.price_machine = priceInCur(machineCzk);
  if (localityCzk != null) kf.price_location = priceInCur(localityCzk);
  if (totalCzk != null) kf.price_total = priceInCur(totalCzk);
  if (rec.fee_total != null) kf.reservation_credit = priceInCur(rec.fee_total);
  // Provaž s poslední rezervační smlouvou téže lokality (podpisy se propisují).
  const rez = await prisma.compoundingContract.findFirst({
    where: { kiosk_code: code, type: 'rezervacni' }, orderBy: { created_at: 'desc' },
  }).catch(() => null);
  if (rez) kf._linked_contract_id = rez.id;
  const token = crypto.randomBytes(24).toString('hex');
  const kupni = await prisma.compoundingContract.create({
    data: { kiosk_code: code, kiosk_label: ki.label || null, type: 'kupni', status: 'k_autorizaci', fields: kf, share_token: token, share_expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000) },
  });
  if (rez) {
    await prisma.compoundingContract.update({
      where: { id: rez.id },
      data: { fields: Object.assign({}, rez.fields || {}, { _linked_contract_id: kupni.id }) },
    }).catch(() => {});
  }
  // Výzva do Velína: podepsat kupní smlouvu za Best Series.
  const signUrl = (getAppUrl() || '') + '/modules/podpis-smlouvy/index.html?id=' + kupni.id;
  compounderNotify.notifyContractAwaitingAuthorization(prisma, kupni, signUrl).catch(() => {});
}

// Po zaplacení kupní ceny nabídneme zákazníkovi KOMPLETNÍ SERVIS: připraví se
// servisní smlouva se sdíleným odkazem — zákazník ji uvidí v portálu (Moje
// smlouvy) a pokud o servis stojí, podepíše ji; jinak ji nechá být.
async function _offerServiceContract(rec) {
  const code = rec.kiosk_code;
  if (!code) return;
  const already = await prisma.compoundingContract.findFirst({
    where: { kiosk_code: code, type: 'servisni', status: { notIn: ['podepsano'] } }, select: { id: true },
  });
  if (already) return;
  const our = await getOurCompany().catch(() => null);
  let lang = 'cs';
  try {
    const l = rec.lead_id ? await prisma.compounderLead.findUnique({ where: { id: rec.lead_id }, select: { lang: true } }) : null;
    if (l && l.lang) lang = String(l.lang).toLowerCase().slice(0, 2);
  } catch (e) {}
  const isCs = lang === 'cs' || !lang;
  const ki = await _sisKioskInfo(code);
  const cs = await getSetting(COMPOUNDING_SETTINGS_KEY, { type: 'json', defaultValue: COMPOUNDING_SETTINGS_DEFAULT });
  const pseudo = {
    name: (isCs ? 'Lokalita ' : 'Location ') + code, address: ki.label, pradlomat_ref: code, contacts: [],
    _servicePct: Number.isFinite(cs.servicePct) ? cs.servicePct : 15,
  };
  let sf = {};
  try {
    const pf = contracts.getPrefill('servisni', pseudo, our, lang);
    sf = Object.assign({}, (pf && pf.values) || {});
  } catch (e) { sf = {}; }
  if (!isCs) sf._lang = lang;
  sf.buyer_name = rec.buyer_name || '';
  sf.buyer_address = rec.buyer_address || '';
  sf.buyer_ico = rec.buyer_ico || '';
  sf.buyer_dic = rec.buyer_dic || '';
  sf.buyer_rep = rec.buyer_rep || '';
  sf.buyer_bank = rec.buyer_bank || '';
  sf._reverse_charge = _isEuReverseCharge(sf.buyer_dic);
  sf.location_desc = ki.label ? (code + ' — ' + ki.label) : code;
  const token = crypto.randomBytes(24).toString('hex');
  await prisma.compoundingContract.create({
    data: { kiosk_code: code, kiosk_label: ki.label || null, type: 'servisni', status: 'odeslano', fields: sf, share_token: token, share_expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000) },
  });
  try {
    const ids = await resolveOwnerUserIds();
    for (const uid of ids) {
      await createNotification({
        userId: uid, type: 'compounder_service_offer',
        title: 'Nabídka servisní smlouvy — ' + code,
        body: 'Kupní cena zaplacena. Zákazníkovi byla v portálu nabídnuta servisní smlouva (kompletní servis) k podpisu.',
        link: (getAppUrl() || '') + '/modules/prodejni-objednavky/index.html',
      }).catch(() => {});
    }
  } catch (e) {}
}

const resPatchSchema = z.object({
  action: z.enum(['fee_paid', 'fee_unpaid', 'purchase_paid', 'purchase_unpaid', 'cancel', 'reopen']),
  cancel_reason: z.string().max(200).optional(),
});

// PATCH /api/compounder/reservations/:id — admin akce (platba / zrušení)
router.patch('/reservations/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const parsed = resPatchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Neplatná data' });
    const now = new Date();
    const data = {};
    switch (parsed.data.action) {
      case 'fee_paid': data.fee_paid_at = now; data.signed_at = now; data.status = 'active'; break;
      case 'fee_unpaid': data.fee_paid_at = null; data.status = 'reserved'; break;
      case 'purchase_paid': data.purchase_paid_at = now; data.status = 'completed'; break;
      case 'purchase_unpaid': data.purchase_paid_at = null; data.status = 'active'; break;
      case 'cancel': data.status = 'cancelled'; data.cancel_reason = parsed.data.cancel_reason || 'Zrušeno ručně'; break;
      case 'reopen': data.status = 'cancelled'; data.cancel_reason = 'Uvolněno ručně'; break;
    }
    const rec = await prisma.locationReservation.update({ where: { id }, data });
    const evMap = { fee_paid: 'fee_paid', purchase_paid: 'purchase_paid', cancel: 'cancelled', reopen: 'cancelled' };
    if (evMap[parsed.data.action]) compounderNotify.notifyReservationEvent(prisma, { reservation: rec, event: evMap[parsed.data.action] }).catch(() => {});
    // Poplatek přišel → pojistka: chybí-li kupní smlouva, dovytvoř ji a pošli k podpisu.
    if (parsed.data.action === 'fee_paid') {
      _ensureKupniContract(rec).catch((e) => console.error('[kupni ensure]', e));
    }
    // Kupní cena zaplacena → nabídnout zákazníkovi kompletní servis (servisní smlouva v portálu).
    if (parsed.data.action === 'purchase_paid') {
      _offerServiceContract(rec).catch((e) => console.error('[servisni offer]', e));
    }
    res.json(rec);
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Rezervace nenalezena' });
    next(err);
  }
});

// ─── Nastavení příjemců Velín notifikací (ozubené kolečko) ───────────────────
// GET vrátí seznam Velín osob + aktuálně vybrané (fallback = majitelé Jan/Tomáš).
router.get('/notify-settings', requireAuth, async (req, res, next) => {
  try {
    const people = await compounderNotify.getEligibleVelinPeople(prisma);
    let selected = await getSetting(compounderNotify.NOTIFY_SETTING_KEY, { type: 'json', defaultValue: null });
    if (!Array.isArray(selected)) selected = await compounderNotify.defaultRecipientPersonIds(prisma);
    res.json({ people, selected });
  } catch (err) { next(err); }
});

const notifySettingsSchema = z.object({ person_ids: z.array(z.number().int().positive()).max(50) });

// PUT uloží vybrané Person.id příjemců.
router.put('/notify-settings', requireAuth, async (req, res, next) => {
  try {
    const parsed = notifySettingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Neplatná data' });
    const ids = Array.from(new Set(parsed.data.person_ids));
    await setSetting(compounderNotify.NOTIFY_SETTING_KEY, ids, { type: 'json' });
    res.json({ ok: true, selected: ids });
  } catch (err) { next(err); }
});

// ─── Rezervace + smlouvy konkrétního leada (pro detail v tabu Compounder) ─────
router.get('/leads/:id(\\d+)/reservations', requireAuth, async (req, res, next) => {
  try {
    await expireStaleReservations();
    const leadId = Number(req.params.id);
    const reservations = await prisma.locationReservation.findMany({
      where: { lead_id: leadId }, orderBy: { created_at: 'desc' }, take: 50,
    });
    const codes = Array.from(new Set(reservations.map((r) => r.kiosk_code).filter(Boolean)));
    let contracts = [];
    if (codes.length) {
      const raw = await prisma.compoundingContract.findMany({
        where: { kiosk_code: { in: codes } },
        orderBy: { created_at: 'desc' },
        select: { id: true, kiosk_code: true, kiosk_label: true, type: true, status: true, signed_at: true, updated_at: true, fields: true },
      });
      // Nevracíme celá fields (obsahují base64 podpisy) — jen příznak archivace.
      contracts = raw.map((c) => ({
        id: c.id, kiosk_code: c.kiosk_code, kiosk_label: c.kiosk_label, type: c.type,
        status: c.status, signed_at: c.signed_at, updated_at: c.updated_at,
        archived: !!(c.fields && c.fields._archived),
      }));
    }
    res.json({ reservations, contracts });
  } catch (err) { next(err); }
});

// POST /api/compounder/leads/:id/reserve-trust — rezervace lokality „na důvěru"
// (podání ruky) BEZ rezervační smlouvy a poplatku. Blokuje lokalitu jako běžná
// rezervace a sama vyprší k zadanému termínu (reserved_until). Bez ceny (nekazí
// prodejní statistiky) a bez generování smluv.
router.post('/leads/:id(\\d+)/reserve-trust', requireAuth, async (req, res, next) => {
  try {
    const leadId = Number(req.params.id);
    const b = req.body || {};
    const code = String(b.code || '').trim().toUpperCase().slice(0, 40);
    if (!code) return res.status(400).json({ error: 'Vyber lokalitu.' });
    const lead = await prisma.compounderLead.findUnique({
      where: { id: leadId }, select: { id: true, name: true, email: true, phone: true, lang: true },
    });
    if (!lead) return res.status(404).json({ error: 'Kontakt nenalezen' });
    // Termín „rezervováno do" — konec zadaného dne; default +14 dní.
    let until = null;
    if (b.reserved_until) { const d = new Date(String(b.reserved_until)); if (!isNaN(d.getTime())) { d.setHours(23, 59, 59, 0); until = d; } }
    if (!until) until = new Date(Date.now() + 14 * 86400000);
    if (until.getTime() <= Date.now()) return res.status(400).json({ error: 'Termín musí být v budoucnu.' });
    // Lokalita musí být v nabídce kontaktu a nesmí být obsazená někým jiným.
    const offer = await buildOfferedLocations(leadId, { includeHidden: true });
    const loc = (offer.locations || []).find((o) => String(o.code || '').toUpperCase() === code);
    if (!loc) return res.status(400).json({ error: 'Tato lokalita není v nabídce tohoto kontaktu.' });
    const busy = await activeReservationInfo();
    const bi = busy.get(loc.code) || busy.get(code);
    if (bi) return res.status(409).json({ error: (bi.lead_id === leadId) ? 'Tento kontakt už tuto lokalitu rezervovanou má.' : 'Lokalita je už rezervovaná někým jiným.' });
    const days = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 86400000));
    const rec = await prisma.locationReservation.create({
      data: {
        kiosk_code: loc.code, lead_id: leadId, status: 'active', on_trust: true,
        hold_until: null, sign_until: null, fee_until: null, reserved_until: until,
        fee_paid_at: new Date(), // „na důvěru" — držíme bez poplatku
        days, fee_per_day: 0, fee_total: 0, purchase_price: null,
        currency: (lead.lang && lead.lang.toLowerCase().indexOf('cs') === 0) ? 'CZK' : (offer.defaultCurrency || 'CZK'),
        buyer_name: lead.name || null, buyer_email: lead.email || null, buyer_phone: lead.phone || null,
      },
    });
    console.log(`[compounder] Rezervace na důvěru: lead #${leadId} → ${loc.code} do ${until.toISOString().slice(0, 10)}`);
    res.status(201).json({ ok: true, reservation: rec });
  } catch (err) { next(err); }
});

// ─── Pokyny k platbě (Compounding rezervace) ─────────────────────────────────
const paymentInstructions = require('../services/pdf/payment-instructions');
function makePayToken(id) { return id + '.' + hmacSig('pay:' + id); }
function verifyPayToken(token) {
  if (!token || String(token).indexOf('.') < 0) return null;
  const p = String(token).split('.'); const id = Number(p[0]);
  if (!Number.isInteger(id) || id <= 0) return null;
  return safeEqStr(p[1], hmacSig('pay:' + id)) ? id : null;
}
// Naše bankovní účty (Best Series s.r.o.): CZK pro tuzemské platby, EUR pro zahraniční.
const OUR_BANK = {
  czk: { account: '221913663', bankCode: '0600', iban: 'CZ6706000000000221913663', bic: 'AGBACZPP', name: 'BEST SERIES S.R.O.' },
  eur: { account: '222043452', bankCode: '0600', iban: 'CZ8306000000000222043452', bic: 'AGBACZPP', name: 'BEST SERIES S.R.O.' },
};
const OUR_BANK_LINE = 'CZK: 221913663/0600 (IBAN CZ6706000000000221913663); EUR: 222043452/0600 (IBAN CZ8306000000000222043452, BIC AGBACZPP)';
const PAY_L = {
  cs: { fee: 'Rezervační poplatek', buy: 'Kupní cena (po odečtení poplatku)', title: 'Pokyny k platbě — rezervace', subj: 'Pokyny k platbě — Compounder', pre: 'Údaje k úhradě rezervace a kupní ceny.', body: (n) => 'Dobrý den' + (n ? ', ' + n : '') + ',\n\nv příloze posíláme pokyny k platbě (rezervační poplatek a kupní cena) včetně QR kódů. Po přijetí platby vám vystavíme fakturu.', wa: (n, k, u) => 'Dobrý den' + (n ? ', ' + n : '') + ', zde jsou pokyny k platbě za rezervaci ' + k + ' (QR uvnitř PDF): ' + u },
  en: { fee: 'Reservation fee', buy: 'Purchase price (less reservation fee)', title: 'Payment instructions — reservation', subj: 'Payment instructions — Compounder', pre: 'Details to pay the reservation and purchase price.', body: (n) => 'Hello' + (n ? ' ' + n : '') + ',\n\nplease find attached the payment instructions (reservation fee and purchase price) including QR codes. Once received, we will issue an invoice.', wa: (n, k, u) => 'Hello' + (n ? ' ' + n : '') + ', here are the payment instructions for reservation ' + k + ' (QR inside the PDF): ' + u },
  sk: { fee: 'Rezervačný poplatok', buy: 'Kúpna cena (po odčítaní poplatku)', title: 'Pokyny na platbu — rezervácia', subj: 'Pokyny na platbu — Compounder', pre: 'Údaje na úhradu rezervácie a kúpnej ceny.', body: (n) => 'Dobrý deň' + (n ? ', ' + n : '') + ',\n\nv prílohe posielame pokyny na platbu (rezervačný poplatok a kúpna cena) vrátane QR kódov. Po prijatí platby vystavíme faktúru.', wa: (n, k, u) => 'Dobrý deň' + (n ? ', ' + n : '') + ', tu sú pokyny na platbu za rezerváciu ' + k + ' (QR v PDF): ' + u },
  de: { fee: 'Reservierungsgebühr', buy: 'Kaufpreis (abzüglich Gebühr)', title: 'Zahlungsanweisungen — Reservierung', subj: 'Zahlungsanweisungen — Compounder', pre: 'Angaben zur Zahlung von Reservierung und Kaufpreis.', body: (n) => 'Hallo' + (n ? ' ' + n : '') + ',\n\nim Anhang senden wir die Zahlungsanweisungen (Reservierungsgebühr und Kaufpreis) inkl. QR-Codes. Nach Zahlungseingang stellen wir eine Rechnung aus.', wa: (n, k, u) => 'Hallo' + (n ? ' ' + n : '') + ', hier sind die Zahlungsanweisungen für die Reservierung ' + k + ' (QR im PDF): ' + u },
  pl: { fee: 'Opłata rezerwacyjna', buy: 'Cena zakupu (po odjęciu opłaty)', title: 'Instrukcje płatności — rezerwacja', subj: 'Instrukcje płatności — Compounder', pre: 'Dane do zapłaty rezerwacji i ceny zakupu.', body: (n) => 'Dzień dobry' + (n ? ' ' + n : '') + ',\n\nw załączniku przesyłamy instrukcje płatności (opłata rezerwacyjna i cena zakupu) wraz z kodami QR. Po otrzymaniu płatności wystawimy fakturę.', wa: (n, k, u) => 'Dzień dobry' + (n ? ' ' + n : '') + ', oto instrukcje płatności za rezerwację ' + k + ' (QR w PDF): ' + u },
};
function payL(l) { const c = String(l || 'cs').toLowerCase().split(/[-_]/)[0]; return PAY_L[c] || PAY_L.en; }
const PAY_PORTAL_BTN = { cs: 'Otevřít Compounder Portal', en: 'Open the Compounder Portal', sk: 'Otvoriť Compounder Portál', de: 'Compounder Portal öffnen', pl: 'Otwórz Compounder Portal' };
function payPortalBtn(l) { const c = String(l || 'cs').toLowerCase().split(/[-_]/)[0]; return PAY_PORTAL_BTN[c] || PAY_PORTAL_BTN.en; }
async function _buildPaymentCtx(resId) {
  const resv = await prisma.locationReservation.findUnique({ where: { id: resId } });
  if (!resv) return null;
  let lang = 'cs';
  if (resv.lead_id) { try { const l = await prisma.compounderLead.findUnique({ where: { id: resv.lead_id }, select: { lang: true } }); if (l && l.lang) lang = l.lang; } catch (e) {} }
  const tr = payL(lang);
  // Tuzemské (CZK) i zahraniční (EUR) platby jdou na naše účty Best Series.
  const bank = {
    czk: { account: OUR_BANK.czk.account, bankCode: OUR_BANK.czk.bankCode, iban: OUR_BANK.czk.iban, name: OUR_BANK.czk.name },
    eur: { iban: OUR_BANK.eur.iban, bic: OUR_BANK.eur.bic, name: OUR_BANK.eur.name },
  };
  const cur = resv.currency || 'CZK';
  const vs = String(resv.id);
  const items = [];
  if (resv.fee_total) items.push({ label: tr.fee + ' — ' + resv.kiosk_code, amount: resv.fee_total, currency: cur, due: resv.fee_until, vs });
  if (resv.purchase_price != null) {
    const rest = Math.max(0, resv.purchase_price - (resv.fee_total || 0));
    items.push({ label: tr.buy + ' — ' + resv.kiosk_code, amount: rest, currency: cur, due: resv.reserved_until, vs });
  }
  let eurRate = 25;
  try { const fx = await fxRatesCzk(); if (fx && fx.EUR) eurRate = fx.EUR; } catch (e) {}
  // Neplátce / CZ plátce → přičteme 21 % DPH; EU plátce (zahraniční DIČ) → reverse charge (0 %).
  const reverseCharge = _isEuReverseCharge(resv.buyer_dic);
  return { resv, bank, items, lang, tr, eurRate, reverseCharge, buyer: { name: resv.buyer_name, email: resv.buyer_email, phone: resv.buyer_phone } };
}
async function _payPdf(resId) {
  const ctx = await _buildPaymentCtx(resId);
  if (!ctx) return null;
  return paymentInstructions.generatePaymentInstructionsPdf({
    title: ctx.tr.title + ' ' + ctx.resv.kiosk_code,
    buyer: ctx.buyer, items: ctx.items, bank: ctx.bank, lang: ctx.lang, eurRate: ctx.eurRate,
    reverseCharge: ctx.reverseCharge, vatRate: 0.21,
  });
}
router.get('/reservations/:id(\\d+)/payment-instructions.pdf', requireAuth, async (req, res, next) => {
  try {
    const pdf = await _payPdf(Number(req.params.id));
    if (!pdf) return res.status(404).json({ error: 'Rezervace nenalezena' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="pokyny-k-platbe.pdf"');
    res.send(pdf);
  } catch (err) { console.error('[pay-pdf]', err); return res.status(500).type('text/plain; charset=utf-8').send('Nepodařilo se vytvořit PDF pokynů k platbě: ' + ((err && err.message) || String(err))); }
});
router.get('/reservations/pay/:token/pdf', async (req, res, next) => {
  try {
    const id = verifyPayToken(String(req.params.token || ''));
    if (!id) return res.status(404).json({ error: 'Neplatný odkaz' });
    const pdf = await _payPdf(id);
    if (!pdf) return res.status(404).json({ error: 'Rezervace nenalezena' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="pokyny-k-platbe.pdf"');
    res.send(pdf);
  } catch (err) { console.error('[pay-pdf]', err); return res.status(500).type('text/plain; charset=utf-8').send('Nepodařilo se vytvořit PDF pokynů k platbě: ' + ((err && err.message) || String(err))); }
});
router.post('/reservations/:id(\\d+)/payment-instructions/email', requireAuth, async (req, res, next) => {
  try {
    const ctx = await _buildPaymentCtx(Number(req.params.id));
    if (!ctx.buyer.email) return res.status(400).json({ error: 'Rezervace nemá e-mail kupujícího.' });
    const pdf = await _payPdf(Number(req.params.id));
    const from = compounderMailFrom();
    // Odkaz na PORTÁL (compounder.world), přihlášený přes token leada — žádná vazba na HolyOS.
    const portalLink = ctx.resv.lead_id
      ? (portalBase() + '/portal?t=' + makeLoginToken(ctx.resv.lead_id))
      : (portalBase() + '/portal');
    await sendMail({
      to: ctx.buyer.email, from, fromName: compounderMailFromName(),
      replyTo: process.env.COMPOUNDER_MAIL_REPLYTO || from, brand: 'compounder',
      subject: ctx.tr.subj, preheader: ctx.tr.pre,
      body: ctx.tr.body(ctx.buyer.name || ''),
      link: portalLink, linkLabel: payPortalBtn(ctx.lang),
      attachments: [{ filename: 'pokyny-k-platbe.pdf', content: pdf, contentType: 'application/pdf' }],
    });
    const upd = await prisma.locationReservation.update({ where: { id: Number(req.params.id) }, data: { pay_instr_sent_count: { increment: 1 }, pay_instr_last_sent_at: new Date() }, select: { pay_instr_sent_count: true, pay_instr_last_sent_at: true } });
    res.json({ ok: true, pay_instr_sent_count: upd.pay_instr_sent_count, pay_instr_last_sent_at: upd.pay_instr_last_sent_at });
  } catch (err) { next(err); }
});
router.post('/reservations/:id(\\d+)/payment-instructions/whatsapp', requireAuth, async (req, res, next) => {
  try {
    const ctx = await _buildPaymentCtx(Number(req.params.id));
    if (!ctx) return res.status(404).json({ error: 'Rezervace nenalezena' });
    if (!ctx.buyer.phone) return res.status(400).json({ error: 'Rezervace nemá telefon kupujícího.' });
    const url = portalBase() + '/api/compounder/reservations/pay/' + makePayToken(Number(req.params.id)) + '/pdf';
    const msg = ctx.tr.wa(ctx.buyer.name || '', ctx.resv.kiosk_code, url);
    let wa = String(ctx.buyer.phone).replace(/[^\d]/g, ''); if (wa.startsWith('00')) wa = wa.slice(2);
    const upd = await prisma.locationReservation.update({ where: { id: Number(req.params.id) }, data: { pay_instr_sent_count: { increment: 1 }, pay_instr_last_sent_at: new Date() }, select: { pay_instr_sent_count: true, pay_instr_last_sent_at: true } });
    res.json({ ok: true, phone: wa, message: msg, url, pay_instr_sent_count: upd.pay_instr_sent_count, pay_instr_last_sent_at: upd.pay_instr_last_sent_at });
  } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────────────────────
// Sběr identifikačních údajů kupujícího přes veřejný odkaz (compounder.world)
// Tlačítko u rezervace → e-mail s odkazem → zákazník vyplní údaje do smlouvy + poznámku
// → uloží se k rezervaci i ke kontaktu (CompounderLead). IČO se dohledá přes ARES.
// ─────────────────────────────────────────────────────────────────────────────
const DETAILS_L = {
  cs: { subj: 'Doplnění údajů ke smlouvě — Compounder', pre: 'Vyplňte prosím údaje, které mají být ve smlouvě.', btn: 'Vyplnit údaje', body: (n) => 'Dobrý den' + (n ? ', ' + n : '') + ',\n\npro přípravu smlouvy nás prosím doplňte své identifikační údaje (u firmy stačí IČO — zbytek dohledáme) a případnou poznámku. Zabere to minutu.' },
  en: { subj: 'Contract details — Compounder', pre: 'Please fill in the details for the contract.', btn: 'Fill in details', body: (n) => 'Hello' + (n ? ' ' + n : '') + ',\n\nto prepare the contract, please provide your identification details (for a company the ID number is enough — we will look up the rest) and any note. It takes a minute.' },
  sk: { subj: 'Doplnenie údajov k zmluve — Compounder', pre: 'Vyplňte prosím údaje do zmluvy.', btn: 'Vyplniť údaje', body: (n) => 'Dobrý deň' + (n ? ', ' + n : '') + ',\n\npre prípravu zmluvy nás prosím doplňte svoje identifikačné údaje a prípadnú poznámku.' },
  de: { subj: 'Vertragsdaten — Compounder', pre: 'Bitte füllen Sie die Vertragsdaten aus.', btn: 'Daten ausfüllen', body: (n) => 'Hallo' + (n ? ' ' + n : '') + ',\n\nzur Vorbereitung des Vertrags geben Sie bitte Ihre Identifikationsdaten und ggf. eine Notiz an.' },
  pl: { subj: 'Dane do umowy — Compounder', pre: 'Proszę uzupełnić dane do umowy.', btn: 'Uzupełnij dane', body: (n) => 'Dzień dobry' + (n ? ' ' + n : '') + ',\n\nw celu przygotowania umowy prosimy o podanie danych identyfikacyjnych oraz ewentualnej uwagi.' },
};
function detailsL(l) { const c = String(l || 'cs').toLowerCase().split(/[-_]/)[0]; return DETAILS_L[c] || DETAILS_L.en; }
async function _resLang(resv) {
  let lang = 'cs';
  if (resv && resv.lead_id) { try { const l = await prisma.compounderLead.findUnique({ where: { id: resv.lead_id }, select: { lang: true } }); if (l && l.lang) lang = l.lang; } catch (e) {} }
  return lang;
}
// Odeslat e-mail s odkazem na veřejný formulář údajů
router.post('/reservations/:id(\\d+)/details/email', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const resv = await prisma.locationReservation.findUnique({ where: { id } });
    if (!resv) return res.status(404).json({ error: 'Rezervace nenalezena' });
    let email = resv.buyer_email;
    if (!email && resv.lead_id) { try { const l = await prisma.compounderLead.findUnique({ where: { id: resv.lead_id }, select: { email: true } }); if (l) email = l.email; } catch (e) {} }
    if (!email) return res.status(400).json({ error: 'Rezervace ani kontakt nemají e-mail. Doplň e-mail kupujícího.' });
    const from = compounderMailFrom();
    if (!from) return res.status(500).json({ error: 'Není nastavený odesílatel (COMPOUNDER_MAIL_FROM).' });
    const token = crypto.randomBytes(24).toString('hex');
    await prisma.locationReservation.update({ where: { id }, data: { details_token: token, details_expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000) } });
    const lang = await _resLang(resv);
    const tr = detailsL(lang);
    const link = portalBase() + '/rezervace-udaje/' + token; // doména compounder.world
    const r = await sendMail({
      to: email, from, fromName: compounderMailFromName(),
      replyTo: process.env.COMPOUNDER_MAIL_REPLYTO || from, brand: 'compounder',
      subject: tr.subj, preheader: tr.pre, body: tr.body(resv.buyer_name || ''),
      link, linkLabel: tr.btn,
    });
    if (r && r.sent === false) return res.status(502).json({ error: 'E-mail se nepodařilo odeslat.' });
    res.json({ ok: true, email, link });
  } catch (err) { next(err); }
});
// Veřejné: načtení formuláře podle tokenu
router.get('/reservations/details/:token', async (req, res, next) => {
  try {
    const token = String(req.params.token || '');
    const resv = await prisma.locationReservation.findUnique({ where: { details_token: token } });
    if (!resv) return res.status(404).json({ error: 'Neplatný odkaz' });
    if (resv.details_expires_at && Date.now() > new Date(resv.details_expires_at).getTime()) return res.status(410).json({ error: 'Odkaz vypršel' });
    const lang = await _resLang(resv);
    res.json({
      ok: true, lang, kiosk_code: resv.kiosk_code, filled: !!resv.details_filled_at,
      buyer: {
        name: resv.buyer_name || '', email: resv.buyer_email || '', phone: resv.buyer_phone || '',
        ico: resv.buyer_ico || '', dic: resv.buyer_dic || '', address: resv.buyer_address || '',
        rep: resv.buyer_rep || '', bank: resv.buyer_bank || '',
      },
      note: resv.note || '',
    });
  } catch (err) { next(err); }
});
// Veřejné: uložení vyplněných údajů → k rezervaci i ke kontaktu
router.post('/reservations/details/:token', async (req, res, next) => {
  try {
    const token = String(req.params.token || '');
    const resv = await prisma.locationReservation.findUnique({ where: { details_token: token } });
    if (!resv) return res.status(404).json({ error: 'Neplatný odkaz' });
    if (resv.details_expires_at && Date.now() > new Date(resv.details_expires_at).getTime()) return res.status(410).json({ error: 'Odkaz vypršel' });
    const b = req.body || {};
    const clip = (v, n) => (v == null ? null : String(v).trim().slice(0, n) || null);
    const data = {
      buyer_name: clip(b.buyer_name, 255), buyer_ico: clip(b.buyer_ico, 20), buyer_dic: clip(b.buyer_dic, 20),
      buyer_address: clip(b.buyer_address, 2000), buyer_rep: clip(b.buyer_rep, 255), buyer_bank: clip(b.buyer_bank, 120),
      note: clip(b.note, 4000), details_filled_at: new Date(),
    };
    // e-mail/telefon nepřepisujeme, pokud je zákazník nevyplní (drží se původní z rezervace)
    if (clip(b.buyer_email, 255)) data.buyer_email = clip(b.buyer_email, 255);
    if (clip(b.buyer_phone, 40)) data.buyer_phone = clip(b.buyer_phone, 40);
    const updated = await prisma.locationReservation.update({ where: { id: resv.id }, data });
    // Propis ke kontaktu (CompounderLead): doplň firmu a poznámku s identifikací.
    if (resv.lead_id) {
      try {
        const lead = await prisma.compounderLead.findUnique({ where: { id: resv.lead_id } });
        if (lead) {
          const patch = {};
          if (data.buyer_name && !lead.company) patch.company = data.buyer_name.slice(0, 255);
          if (data.buyer_name && !lead.name) patch.name = data.buyer_name.slice(0, 255);
          const idBlock = [
            '— Údaje do smlouvy (' + new Date().toLocaleDateString('cs-CZ') + ') —',
            data.buyer_name ? ('Název/jméno: ' + data.buyer_name) : null,
            data.buyer_ico ? ('IČO: ' + data.buyer_ico) : null,
            data.buyer_dic ? ('DIČ: ' + data.buyer_dic) : null,
            data.buyer_address ? ('Adresa: ' + data.buyer_address) : null,
            data.buyer_rep ? ('Zastoupení: ' + data.buyer_rep) : null,
            data.buyer_bank ? ('IBAN: ' + data.buyer_bank) : null,
            data.note ? ('Poznámka: ' + data.note) : null,
          ].filter(Boolean).join('\n');
          patch.notes = (lead.notes ? (lead.notes + '\n\n') : '') + idBlock;
          if (Object.keys(patch).length) await prisma.compounderLead.update({ where: { id: lead.id }, data: patch });
        }
      } catch (e) { console.error('[res-details] lead update:', e && e.message); }
    }
    // Velín notifikace (best-effort)
    try { await compounderNotify.notifyOwnersMessage(prisma, { title: 'Vyplněny údaje ke smlouvě', body: (updated.buyer_name || 'Zákazník') + ' · ' + updated.kiosk_code, data: { type: 'reservation_details', reservationId: updated.id } }); } catch (e) {}
    res.json({ ok: true });
  } catch (err) { next(err); }
});
// Veřejné: ARES lookup podle IČO (pro autofill firmy ve formuláři)
router.get('/ares/:ico(\\d{6,8})', async (req, res, next) => {
  try {
    const ico = String(req.params.ico).padStart(8, '0');
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 8000);
    let r;
    try { r = await fetch('https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/' + ico, { signal: ctrl.signal, headers: { 'accept': 'application/json' } }); }
    finally { clearTimeout(to); }
    if (!r || !r.ok) return res.status(404).json({ error: 'Firma nenalezena v ARES' });
    const d = await r.json();
    res.json({
      ok: true, ico,
      name: d.obchodniJmeno || '',
      address: (d.sidlo && d.sidlo.textovaAdresa) || '',
      dic: d.dic || '',
    });
  } catch (err) { return res.status(502).json({ error: 'ARES je nedostupný, zkuste to prosím ručně.' }); }
});

module.exports = router;
// Interní API pro přímé stahování leadů z FB (services/ads/meta-leads-sync.js) – stejná cesta založení jako webhook.
// Ruční / opravné spuštění automatu (SMS + e-mail) pro lead – čte čerstvý stav z DB
module.exports._extraKiosks = _extraKiosks; // Návštěvnost kiosků: stejný seznam strojů jako Compounding
module.exports._linkSidToLead = _linkSidToLead; module.exports.funnelMailFrom = funnelMailFrom; module.exports.plUrl = plUrl;
try { require('../services/meetings/autorelease').start(); } catch (e) { console.warn('[meeting-autorelease] start:', e.message); } // automatické uvolňování termínů schůzek
module.exports.rerunAutosend = async function (leadId) { const lead = await prisma.compounderLead.findUnique({ where: { id: Number(leadId) } }); if (!lead) return { ok: false, error: 'lead nenalezen' }; await autosendAiSpecialistSms(lead); const lead2 = await prisma.compounderLead.findUnique({ where: { id: Number(leadId) } }); if (lead2 && !lead2.schuzka_email_sent_at && !lead2.ai_specialist_email_sent_at) await autosendAiSpecialistEmail(lead2); const l3 = await prisma.compounderLead.findUnique({ where: { id: Number(leadId) }, select: { status: true, outreach_variant: true, schuzka_sms_sent_at: true, ai_specialist_sms_sent_at: true, schuzka_email_sent_at: true, ai_specialist_email_sent_at: true } }); return { ok: true, lead: l3 }; };
// Dodatečné / opakované odeslání z funelu: kanál sms|email; force = ignoruje pojistku „už odesláno" (lead se tváří jako čerstvý)
module.exports.forceSend = async function (leadId, channel, force) { const L = await prisma.compounderLead.findUnique({ where: { id: Number(leadId) } }); if (!L) return { ok: false, error: 'lead nenalezen' }; const lead = Object.assign({}, L);
  // Pojistky: "uz osloveno" a stav se uvolni vzdy (posilame cilene jeden kanal); vlastni priznak kanalu (SMS/e-mail uz odeslan) se uvolni jen pri force (= poslat znovu)
  lead.outreach_variant = null; if (['odeslana_schuzka', 'odeslan_specialista'].includes(lead.status)) lead.status = 'new';
  if (channel === 'email') { lead.schuzka_sms_sent_at = null; lead.ai_specialist_sms_sent_at = null; if (force) { lead.schuzka_email_sent_at = null; lead.ai_specialist_email_sent_at = null; } } else { lead.schuzka_email_sent_at = null; lead.ai_specialist_email_sent_at = null; if (force) { lead.schuzka_sms_sent_at = null; lead.ai_specialist_sms_sent_at = null; } }
  const t0 = new Date(Date.now() - 2000);
  if (channel === 'email') { const cfg = Object.assign({}, AISPEC_AUTOSEND_DEFAULT, (await getSetting('compounder.aispec_autosend', { type: 'json', defaultValue: null })) || {}); if (Array.isArray(cfg.schuzkaOwnerPersonIds) && cfg.schuzkaOwnerPersonIds.indexOf(lead.owner_person_id) !== -1) await sendSchuzkaEmailAuto(lead, await cfgForLead(cfg, lead)); else await autosendAiSpecialistEmail(lead, { manual: true }); } else await autosendAiSpecialistSms(lead, { only: 'sms' });
  const l3 = await prisma.compounderLead.findUnique({ where: { id: Number(leadId) }, select: { status: true, outreach_variant: true, schuzka_sms_sent_at: true, ai_specialist_sms_sent_at: true, schuzka_email_sent_at: true, ai_specialist_email_sent_at: true } }); const after = channel === 'email' ? (l3.schuzka_email_sent_at || l3.ai_specialist_email_sent_at) : (l3.schuzka_sms_sent_at || l3.ai_specialist_sms_sent_at); const sent = !!after && new Date(after).getTime() >= t0.getTime(); let reason = ''; if (!sent) { try { const ev = await prisma.compounderEvent.findFirst({ where: { event: { in: ['outreach_skip', 'outreach_error'] }, path: '/autosend', created_at: { gte: t0 } }, orderBy: { created_at: 'desc' } }); if (ev && Number(ev.props && ev.props.lead_id) === Number(leadId)) reason = (ev.event === 'outreach_error' ? '⚠ ' : '') + (ev.props.reason || ''); } catch (e) { /* bez důvodu */ } if (!reason) reason = after ? 'zpráva už byla odeslána ' + new Date(after).toLocaleString('cs-CZ') + ' (použij „znovu“)' : 'automat zprávu neodeslal (zkontroluj kontakt / nastavení uzlu)'; } return { ok: true, sent, reason, lead: l3 }; };
module.exports._fbCreateLead = _fbCreateLead; module.exports._fbExtractFields = _fbExtractFields; module.exports._fbLoadForms = _fbLoadForms; module.exports._fbSaveForms = _fbSaveForms; module.exports._fbResolveOwner = _fbResolveOwner;
