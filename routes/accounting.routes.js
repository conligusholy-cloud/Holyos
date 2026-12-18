// HolyOS — Účetní doklady (faktury přijaté/vydané, workflow, 3-way match)
// Route prefix: /api/accounting

const express = require('express');
const router = express.Router();
const { prisma } = require('../config/database');
const { requireAuth, requireSuperAdmin } = require('../middleware/auth');
const { logAudit, diffObjects, makeSnapshot } = require('../services/audit');
const { generateAboKpc, validateBatchInput } = require('../services/banking/abo-kpc');
const { unmatchTransaction } = require('../services/banking/auto-matcher');
const { getPaymentBatchApprovalLimit, getOurCompany, getDefaultInvoiceDueDays } = require('../services/settings');
const { generateInvoicePdf } = require('../services/pdf/invoice-pdf');
const { sendMail } = require('../services/email');
const { generateInvoiceNumber } = require('../services/accountant/invoice-numbering');
const { z } = require('zod');

router.use(requireAuth);

// ─── Fakturace Best Series 2.0: nastavení (šablona + bankovní účty CZK/EUR) per kategorie ───
router.get('/bs2-billing/config', async (req, res, next) => {
  try {
    const svc = require('../services/bs2-billing');
    const ov = await require('../services/accountant/billing-accounts').getOverview();
    res.json({ config: await svc.getConfig(), templates: svc.TEMPLATES, accounts: ov.accounts });
  } catch (err) { next(err); }
});
router.put('/bs2-billing/config', async (req, res, next) => {
  try {
    const svc = require('../services/bs2-billing');
    const body = req.body || {};
    for (const cat of svc.CATS) {
      for (const c of ['CZK', 'EUR']) {
        const id = parseInt(body[cat] && body[cat][c], 10);
        if (id > 0) {
          const a = await prisma.bankAccount.findUnique({ where: { id } });
          if (!a || !a.active) return res.status(400).json({ error: 'Vybraný ' + c + ' účet neexistuje nebo je neaktivní.' });
        }
      }
    }
    res.json({ config: await svc.setConfig(body, req.user && req.user.id) });
  } catch (err) { next(err); }
});

// GAME: doplní doklady k už zaplaceným nákupům, které ještě fakturu nemají (nic se neodesílá, jen vystaví)
router.post('/bs2-billing/game/backfill', async (req, res, next) => {
  try {
    const svc = require('../services/bs2-billing');
    const paid = await prisma.gamePurchase.findMany({ where: { status: 'paid' }, orderBy: { id: 'asc' }, select: { id: true } });
    let created = 0, existing = 0, failed = 0;
    for (const p of paid) {
      const r = await svc.issueGame(p.id, { send: false }).catch(() => ({ ok: false }));
      if (r.ok && r.existing) existing++; else if (r.ok) created++; else failed++;
    }
    res.json({ total: paid.length, created, existing, failed });
  } catch (err) { next(err); }
});

// Zobrazení QR platby přímo v HolyOS smí jen Tomáš Holý
function isTomasHoly(user) {
  const p = user && user.person; if (!p) return false;
  return String(p.first_name || '').trim().toLowerCase() === 'tomáš' && String(p.last_name || '').trim().toLowerCase() === 'holý';
}
// POST /api/accounting/invoices/:id/qr-show — vygeneruje QR platbu přijaté faktury a přepne doklad do „platí se přes QR"
router.post('/invoices/:id/qr-show', async (req, res, next) => {
  try {
    if (!isTomasHoly(req.user)) return res.status(403).json({ error: 'QR platbu zde smí zobrazit jen Tomáš Holý.' });
    const id = parseInt(req.params.id, 10);
    const { makeToken } = require('../services/accounting/invoice-qr');
    const { generateByToken } = require('./invoice-qr-public.routes');
    const r = await generateByToken(makeToken(id, 1));
    res.status(r.http || 200).json(r.body);
  } catch (err) { next(err); }
});

// Pro UI — info o aktuálním uživateli (potřeba pro skryté akce)
router.get('/whoami', async (req, res) => {
  let canManual = false;
  try { canManual = await canManualMatch(req.user); } catch (e) { /* false */ }
  res.json({
    canManualMatch: canManual,
    canQrShow: isTomasHoly(req.user),
    id: req.user.id,
    username: req.user.username,
    displayName: req.user.displayName,
    email: (req.user.person && req.user.person.email) || null,
    isSuperAdmin: !!req.user.isSuperAdmin,
    role: req.user.role,
  });
});

// ────────────────────────────────────────────────────────────────────────────
// POMOCNÉ FUNKCE
// ────────────────────────────────────────────────────────────────────────────

/**
 * Vygeneruje interní číslo faktury podle typu a roku.
 * Formáty:
 *   received            → FP-2026-00001   (faktura přijatá)
 *   issued              → FV-2026-00001   (faktura vydaná)
 *   credit_note_received→ DP-2026-00001   (dobropis přijatý)
 *   credit_note_issued  → DV-2026-00001   (dobropis vydaný)
 *   proforma_received   → ZP-2026-00001   (zálohová přijatá)
 *   proforma_issued     → ZV-2026-00001   (zálohová vydaná)
 */
// generateInvoiceNumber — viz services/accountant/invoice-numbering.js
// (extrahováno do servisního modulu, aby ho mohl použít i final-invoice worker)

/** Derivovat direction (ap/ar) z typu dokladu */
function directionFromType(type) {
  if (type && type.endsWith('_received')) return 'ap';
  if (type === 'received') return 'ap';
  if (type && type.endsWith('_issued')) return 'ar';
  if (type === 'issued') return 'ar';
  return 'ap';
}

/** Přepočet sum faktury z položek (subtotal, vat_amount, total) */
async function recalculateInvoiceTotals(invoice_id) {
  const items = await prisma.invoiceItem.findMany({
    where: { invoice_id },
    select: { subtotal: true, vat_amount: true, total: true },
  });
  const subtotal = items.reduce((s, i) => s + Number(i.subtotal || 0), 0);
  const vat_amount = items.reduce((s, i) => s + Number(i.vat_amount || 0), 0);
  const total = items.reduce((s, i) => s + Number(i.total || 0), 0);
  const rounded = Math.round(total * 100) / 100;
  const rounding = Math.round((rounded - total) * 100) / 100;

  await prisma.invoice.update({
    where: { id: invoice_id },
    data: {
      subtotal: subtotal.toFixed(2),
      vat_amount: vat_amount.toFixed(2),
      total: rounded.toFixed(2),
      rounding: rounding.toFixed(2),
    },
  });
}

/** Přepočítat řádek faktury (subtotal, vat_amount, total z quantity, unit_price, vat_rate) */
// Variabilní symbol vydané faktury, když ho nikdo nezadal: číslice z čísla dokladu (FV-2026-00009 → 202600009), max. 10 číslic
function vsFromNumber(no) { const d = String(no || '').replace(/\D/g, ''); return d ? d.slice(-10) : null; }

function calcItemAmounts(quantity, unit_price, vat_rate) {
  const q = Number(quantity);
  const up = Number(unit_price);
  const vr = Number(vat_rate);
  const subtotal = +(q * up).toFixed(2);
  const vat_amount = +(subtotal * vr / 100).toFixed(2);
  const total = +(subtotal + vat_amount).toFixed(2);
  return { subtotal, vat_amount, total };
}

// ────────────────────────────────────────────────────────────────────────────
// INVOICES — LIST + DETAIL
// ────────────────────────────────────────────────────────────────────────────

// GET /api/accounting/invoices — seznam s filtry
// GET /api/accounting/invoices/next-number?type=issued — náhled příštího čísla (nepřiděluje)
router.get('/invoices/next-number', async (req, res, next) => {
  try {
    const { peekInvoiceNumber } = require('../services/accountant/invoice-numbering');
    res.json({ number: await peekInvoiceNumber(String(req.query.type || 'received')) });
  } catch (err) { next(err); }
});

router.get('/invoices', async (req, res, next) => {
  try {
    const {
      type, direction, status, company_id, search,
      date_from, date_to, overdue, needs_review, limit = '200', source, unpaid,
    } = req.query;

    const where = {};
    if (source) where.source = String(source);
    if (type) where.type = type;
    if (direction) where.direction = direction;
    if (status) where.status = status;
    if (company_id) where.company_id = parseInt(company_id, 10);
    if (needs_review === 'true') where.needs_human_review = true;

    if (date_from || date_to) {
      where.date_issued = {};
      if (date_from) where.date_issued.gte = new Date(date_from);
      if (date_to) where.date_issued.lte = new Date(date_to);
    }

    // Nezaplacené (stejná definice jako dlaždice v summary)
    if (unpaid === 'true' && !status) {
      where.status = { notIn: ['paid', 'cancelled', 'written_off', 'archived'] };
    }

    if (overdue === 'true') {
      where.date_due = { lt: new Date() };
      where.status = { notIn: ['paid', 'cancelled', 'written_off', 'archived', 'qr_pending'] };
    }

    if (search) {
      where.OR = [
        { invoice_number: { contains: search, mode: 'insensitive' } },
        { external_number: { contains: search, mode: 'insensitive' } },
        { variable_symbol: { contains: search, mode: 'insensitive' } },
        { company: { name: { contains: search, mode: 'insensitive' } } },
        // „Za co platím" — ať se dá doklad najít i podle účelu platby, ne jen
        // podle čísel a firmy. Sloupcový filtr hledá nad načtenými řádky,
        // tohle projde celou databázi. (Požadavek #150)
        { payment_note: { contains: search, mode: 'insensitive' } },
      ];
    }

    const invoices = await prisma.invoice.findMany({
      where,
      include: {
        company: { select: { id: true, name: true, ico: true, bank_account: true, verified_bank_accounts: true } },
        order: { select: { id: true, order_number: true } },
        warehouse_document: { select: { id: true, number: true, type: true, status: true } },
        created_by: { select: { id: true, first_name: true, last_name: true } },
        created_by_user: { select: { id: true, username: true, display_name: true } },
        _count: { select: { items: true, allocations: true, approval_steps: true } },
      },
      orderBy: { created_at: 'desc' },
      take: Math.min(parseInt(limit, 10) || 200, 1000),
    });

    // Odesláno do účetnictví (ÚOL): doklad, který prošel exportem, má v
    // accounting_export_items.sent=true. Taháme to JEDNÍM dotazem pro celou
    // stránku (ne per doklad) a bereme nejstarší odeslání — kdy to odešlo poprvé.
    const uolSentAt = new Map();
    if (invoices.length) {
      const expItems = await prisma.accountingExportItem.findMany({
        where: { invoice_id: { in: invoices.map((i) => i.id) }, sent: true },
        select: { invoice_id: true, acc_export: { select: { created_at: true } } },
      });
      for (const it of expItems) {
        const at = it.acc_export && it.acc_export.created_at;
        if (!at) continue;
        const cur = uolSentAt.get(it.invoice_id);
        if (!cur || at < cur) uolSentAt.set(it.invoice_id, at);
      }
    }

    // Anti-podvod kontrola: pro každou fakturu s vyplněným partner_bank_account
    // porovnej s Company.verified_bank_accounts (whitelist). UI zobrazí badge.
    const { normalizeAccount } = require('../services/banking/account-verification');
    const nmSetsList = await noMatchSets();
    const result = invoices.map(inv => {
      let verification = null;
      if (inv.direction !== 'ar' && (inv.partner_bank_account || inv.partner_iban)) { // vydané: náš účet, neověřujeme
        if (!inv.company) {
          verification = { status: 'unknown', message: 'Faktura nemá napojenou firmu.' };
        } else {
          const whitelist = Array.isArray(inv.company.verified_bank_accounts)
            ? inv.company.verified_bank_accounts
            : [];
          const accNorm = normalizeAccount(inv.partner_bank_account);
          const ibanNorm = (inv.partner_iban || '').replace(/\s+/g, '').toUpperCase();
          const { canonAccount } = require('../services/banking/mfcr-registr');
          const mine = [canonAccount(inv.partner_bank_account), canonAccount(inv.partner_iban)].filter(Boolean);
          const hit = (...vals) => vals.some((v) => { const c = canonAccount(v); return c && mine.includes(c); });
          // stejné pravidlo jako detail (account-verification): whitelist + hlavní účet v kartě firmy
          const matched = whitelist.find(e => {
            const eAcc = normalizeAccount(e.account);
            const eIban = (e.iban || '').replace(/\s+/g, '').toUpperCase();
            return (accNorm && eAcc === accNorm) || (ibanNorm && eIban === ibanNorm) || hit(e.account, e.iban);
          }) || (inv.company.bank_account && hit(inv.company.bank_account) ? { source: 'card' } : null);
          if (matched) {
            verification = { status: 'verified', source: matched.source || 'manual', message: 'Známý účet ✓' };
          } else if (whitelist.length > 0 || inv.company.bank_account) {
            verification = {
              status: 'mismatch',
              message: `Firma má ${whitelist.length + (inv.company.bank_account ? 1 : 0)} jiných účtů — tenhle není mezi nimi!`,
            };
          } else {
            verification = { status: 'unknown', message: 'Firma zatím nemá ověřené účty.' };
          }
        }
      } else {
        verification = { status: 'no_account', message: 'Účet protistrany není vyplněn.' };
      }

      // Strip whitelist z odpovědi (lehčí payload, raw data nepotřebujeme v listingu)
      const { verified_bank_accounts, bank_account: _cardAcc, ...companyTrimmed } = inv.company || {};
      return {
        ...inv,
        company: inv.company ? companyTrimmed : null,
        has_source_file: !!(inv.source_file_path || inv.pdf_file_path),
        bank_account_verification: verification,
        // Kdy doklad odešel účetní v exportu (null = exportem zatím neodešel).
        uol_export_at: uolSentAt.get(inv.id) || null,
        // „nevede se": 'invoice' (jen tento doklad / služba) | 'supplier' (vždy u dodavatele) | null
        receipt_na: matchNa(inv, 'receipt', nmSetsList),
        order_na: matchNa(inv, 'order', nmSetsList),
      };
    });

    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/accounting/invoices/:id — detail se vším
router.get('/invoices/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: {
        company: true,
        order: { include: { items: true } },
        warehouse_document: { include: { movements: { include: { material: true } } } },
        items: {
          include: {
            cost_center: { select: { id: true, code: true, name: true, type: true } },
            material: { select: { id: true, code: true, name: true } },
            product: { select: { id: true, code: true, name: true } },
            vehicle: { select: { id: true, license_plate: true, model: true } },
            person: { select: { id: true, first_name: true, last_name: true } },
            order_item: { select: { id: true, name: true, quantity: true, unit_price: true } },
          },
          orderBy: { line_order: 'asc' },
        },
        created_by_user: { select: { id: true, username: true, display_name: true } },
        allocations: {
          include: { payment: { select: {
            id: true, executed_date: true, amount: true, currency: true, method: true, status: true, direction: true,
            partner_name: true, partner_account: true, variable_symbol: true,
            batch: { select: { id: true, batch_number: true, status: true, due_date: true } },
            bank_transaction: { select: { id: true, transaction_date: true, amount: true, direction: true, counterparty_name: true, counterparty_account: true, variable_symbol: true, message: true, statement: { select: { statement_number: true } }, bank_account: { select: { name: true } } } },
          } } },
          orderBy: { id: 'asc' },
        },
        approval_steps: {
          include: { approver: { select: { id: true, first_name: true, last_name: true } } },
          orderBy: { step_order: 'asc' },
        },
        reminders: { orderBy: { level: 'asc' } },
        email_ingest: { select: { id: true, from_email: true, subject: true, received_at: true } },
        ocr_extractions: { orderBy: { pass_number: 'asc' } },
        created_by: { select: { id: true, first_name: true, last_name: true } },
        approved_by: { select: { id: true, first_name: true, last_name: true } },
      },
    });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });

    // Anti-podvod ověření účtu protistrany
    let bank_account_verification = null;
    try {
      const { verifyAccount } = require('../services/banking/account-verification');
      bank_account_verification = await verifyAccount({
        companyId: invoice.company_id,
        partnerBankAccount: invoice.partner_bank_account,
        partnerIban: invoice.partner_iban,
      });
    } catch (e) {
      console.error('[verify-account] selhalo:', e.message);
    }

    res.json({ ...invoice, bank_account_verification });
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// INVOICES — CREATE + UPDATE + DELETE
// ────────────────────────────────────────────────────────────────────────────

const invoiceCreateSchema = z.object({
  type: z.enum([
    'received', 'issued',
    'credit_note_received', 'credit_note_issued',
    'proforma_received', 'proforma_issued',
    'tax_receipt_received',
  ]),
  company_id: z.number().int(),
  external_number: z.string().max(100).optional().nullable(),
  order_id: z.number().int().optional().nullable(),
  warehouse_document_id: z.number().int().optional().nullable(),
  currency: z.string().length(3).default('CZK'),
  exchange_rate: z.number().default(1),
  date_issued: z.string(),     // ISO string
  date_taxable: z.string().optional().nullable(),
  date_due: z.string(),
  payment_method: z.string().default('bank_transfer'),
  variable_symbol: z.string().max(20).optional().nullable(),
  constant_symbol: z.string().max(10).optional().nullable(),
  specific_symbol: z.string().max(20).optional().nullable(),
  partner_bank_account: z.string().max(50).optional().nullable(),
  partner_iban: z.string().max(34).optional().nullable(),
  partner_bic: z.string().max(11).optional().nullable(),
  vat_regime: z.string().default('standard'),
  language: z.enum(['cs', 'en']).default('cs'),
  invoice_number: z.string().trim().min(1).max(50).optional().nullable(), // jen admin: ruční číslo (staré doklady)
  note: z.string().optional().nullable(),
  internal_note: z.string().optional().nullable(),
  source: z.string().default('manual'),
  tags: z.array(z.string()).default([]),
  items: z.array(z.object({
    description: z.string(),
    quantity: z.number(),
    unit: z.string().default('ks'),
    unit_price: z.number(),
    vat_rate: z.number().default(21),
    cost_center_id: z.number().int().optional().nullable(),
    material_id: z.number().int().optional().nullable(),
    product_id: z.number().int().optional().nullable(),
    vehicle_id: z.number().int().optional().nullable(),
    person_id: z.number().int().optional().nullable(),
    order_item_id: z.number().int().optional().nullable(),
    note: z.string().optional().nullable(),
  })).default([]),
});

// POST /api/accounting/invoices — vytvoření nové faktury (ručně)
// POST /api/accounting/invoices/preview — živý náhled rozpracované faktury (HTML stejnou šablonou jako PDF, nic se neukládá)
router.post('/invoices/preview', async (req, res, next) => {
  try {
    const b = req.body || {};
    const our = await getOurCompany();
    const cid = parseInt(b.company_id, 10);
    let company = cid ? await prisma.company.findUnique({ where: { id: cid } }).catch(() => null) : null;
    const consId = b.consignee_id !== undefined ? (parseInt(b.consignee_id, 10) || null) : (company ? company.consignee_id : null);
    if (company) { company = Object.assign({}, company); company.consignee = consId ? await prisma.company.findUnique({ where: { id: consId } }).catch(() => null) : null; }
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 300).map((it, idx) => {
      const q = Number(it.quantity) || 0, up = Number(it.unit_price) || 0, vr = Number(it.vat_rate) || 0;
      return Object.assign({ line_order: idx + 1, description: String(it.description || '—').slice(0, 500), quantity: q, unit: it.unit || 'ks', unit_price: up, vat_rate: vr }, calcItemAmounts(q, up, vr));
    });
    const sum = (k) => items.reduce((s, i) => s + Number(i[k] || 0), 0);
    const dt = (v) => { const d = v ? new Date(v) : null; return d && !isNaN(d) ? d : null; };
    const type = String(b.type || 'issued');
    const inv = {
      invoice_number: String(b.invoice_number || b.preview_number || 'NÁHLED').slice(0, 40), type, direction: directionFromType(type),
      company: company || { name: '— vyberte firmu —' }, items, currency: b.currency || 'CZK',
      subtotal: sum('subtotal'), vat_amount: sum('vat_amount'), total: sum('total'),
      vat_regime: b.vat_regime || 'standard', language: b.language === 'en' ? 'en' : 'cs',
      external_number: b.external_number || null, variable_symbol: b.variable_symbol || (directionFromType(type) === 'ar' ? vsFromNumber(b.invoice_number || b.preview_number) : null),
      date_issued: dt(b.date_issued) || new Date(), date_taxable: dt(b.date_taxable), date_due: dt(b.date_due),
      payment_method: b.payment_method || 'bank_transfer', partner_bank_account: b.partner_bank_account || null,
      partner_iban: b.partner_iban || null, partner_bic: b.partner_bic || null, note: b.note || null, tags: Array.isArray(b.tags) ? b.tags : [],
    };
    const P = require('../services/pdf/invoice-pdf');
    const data = P.buildTemplateData(inv, our || {});
    // QR platba jako obrázek přímo v HTML (náhled nesmí záviset na externí službě)
    try {
      const iban = inv.partner_iban || (inv.partner_bank_account ? P.czAccountToIban(inv.partner_bank_account) : null);
      if (iban && ['CZK', 'EUR'].includes(inv.currency) && inv.total > 0) {
        const spayd = P.buildSpaydString({ iban, amount: inv.total, currency: inv.currency, vs: inv.variable_symbol, message: (inv.language === 'en' ? 'Invoice ' : 'Faktura ') + inv.invoice_number });
        if (spayd) data.qr_url = await require('qrcode').toDataURL(spayd, { margin: 1, width: 220 });
      }
    } catch (e) { /* bez QR */ }
    res.json({ html: P.renderTemplate(P.loadTemplate(), data) });
  } catch (err) { next(err); }
});

router.post('/invoices', async (req, res, next) => {
  try {
    const parsed = invoiceCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validace selhala', details: parsed.error.issues });
    }
    const data = parsed.data;

    // Vygeneruj interní číslo + urči direction
    // Ruční číslo dokladu smí zadat jen admin (zápis starých dokladů mimo číselnou řadu)
    let invoice_number;
    const manualNo = data.invoice_number ? String(data.invoice_number).trim() : '';
    if (manualNo) {
      if (req.user?.role !== 'admin' && !req.user?.isSuperAdmin) {
        return res.status(403).json({ error: 'Ruční číslo dokladu může zadat jen admin' });
      }
      const dup = await prisma.invoice.findUnique({ where: { invoice_number: manualNo }, select: { id: true } });
      if (dup) return res.status(409).json({ error: 'Doklad s číslem ' + manualNo + ' už existuje' });
      invoice_number = manualNo;
    } else {
      invoice_number = await generateInvoiceNumber(data.type);
    }
    const direction = directionFromType(data.type);

    // Counterpart kontrola — pokud je order_id, musí být typ objednávky kompatibilní
    if (data.order_id) {
      const order = await prisma.order.findUnique({ where: { id: data.order_id } });
      if (!order) return res.status(400).json({ error: 'Objednávka neexistuje' });
      if (direction === 'ap' && order.type !== 'purchase') {
        return res.status(400).json({ error: 'Přijatá faktura vyžaduje nákupní objednávku (type=purchase)' });
      }
      if (direction === 'ar' && order.type !== 'sales') {
        return res.status(400).json({ error: 'Vydaná faktura vyžaduje prodejní objednávku (type=sales)' });
      }
    }

    // Spočti sumy z řádků
    const itemsWithAmounts = data.items.map((it, idx) => {
      const { subtotal, vat_amount, total } = calcItemAmounts(it.quantity, it.unit_price, it.vat_rate);
      return { ...it, line_order: idx + 1, subtotal, vat_amount, total };
    });
    const subtotal = itemsWithAmounts.reduce((s, i) => s + i.subtotal, 0);
    const vat_amount = itemsWithAmounts.reduce((s, i) => s + i.vat_amount, 0);
    const total = itemsWithAmounts.reduce((s, i) => s + i.total, 0);

    // Initial status podle typu
    let status = 'draft';
    if (direction === 'ap' && data.order_id) status = 'po_matched';
    if (direction === 'ar') status = 'draft';

    // Ručně zadané číslo ve tvaru PREFIX-ROK-NNNNN posune číselnou řadu, aby další přidělené číslo nekolidovalo
    if (manualNo) {
      const m = manualNo.match(/^(.*)-(\d+)$/);
      if (m) {
        try {
          await prisma.$executeRaw`UPDATE document_counters SET last_seq = GREATEST(last_seq, ${parseInt(m[2], 10)}), updated_at = now() WHERE series = ${m[1]}`;
        } catch (e) { console.warn('[invoice] posun řady selhal:', e.message); }
      }
    }

    const invoice = await prisma.invoice.create({
      data: {
        invoice_number,
        external_number: data.external_number || null,
        type: data.type,
        direction,
        company_id: data.company_id,
        order_id: data.order_id || null,
        warehouse_document_id: data.warehouse_document_id || null,
        currency: data.currency,
        exchange_rate: data.exchange_rate,
        subtotal: subtotal.toFixed(2),
        vat_amount: vat_amount.toFixed(2),
        total: total.toFixed(2),
        vat_regime: data.vat_regime,
        language: data.language,
        date_issued: new Date(data.date_issued),
        date_taxable: data.date_taxable ? new Date(data.date_taxable) : null,
        date_due: new Date(data.date_due),
        payment_method: data.payment_method,
        variable_symbol: data.variable_symbol || (direction === 'ar' ? vsFromNumber(invoice_number) : null),
        constant_symbol: data.constant_symbol || null,
        specific_symbol: data.specific_symbol || null,
        partner_bank_account: data.partner_bank_account || null,
        partner_iban: data.partner_iban || null,
        partner_bic: data.partner_bic || null,
        status,
        source: data.source,
        note: data.note || null,
        internal_note: data.internal_note || null,
        tags: Array.isArray(data.tags) ? data.tags : [],
        created_by_id: req.user?.person?.id || null,
        created_by_user_id: req.user?.id || null,
        items: {
          create: itemsWithAmounts.map(it => ({
            line_order: it.line_order,
            description: it.description,
            quantity: it.quantity,
            unit: it.unit,
            unit_price: it.unit_price,
            vat_rate: it.vat_rate,
            subtotal: it.subtotal.toFixed(2),
            vat_amount: it.vat_amount.toFixed(2),
            total: it.total.toFixed(2),
            cost_center_id: it.cost_center_id || null,
            material_id: it.material_id || null,
            product_id: it.product_id || null,
            vehicle_id: it.vehicle_id || null,
            person_id: it.person_id || null,
            order_item_id: it.order_item_id || null,
            note: it.note || null,
          })),
        },
      },
      include: { items: true, company: { select: { id: true, name: true } } },
    });

    logAudit({
      action: 'create', entity: 'invoice', entity_id: invoice.id,
      description: `Vytvořena faktura ${invoice.invoice_number} (${invoice.type}) od ${invoice.company?.name}`,
      snapshot: makeSnapshot(invoice), user: req.user,
    }).catch(() => {});

    res.status(201).json(invoice);
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/change-type { type, mark_paid? } — oprava druhu dokladu (např. OCR přečetlo
// „Daňový doklad k přijaté platbě" jako fakturu přijatou). Přečísluje doklad do řady nového typu (FP → DDP…),
// přepočte směr ap/ar. U přijatého daňového dokladu k platbě volitelně rovnou „zaplaceno" (záloha už je uhrazená).
const CHANGEABLE_TYPES = {
  received: 'Faktura přijatá', credit_note_received: 'Dobropis přijatý', proforma_received: 'Záloha přijatá', tax_receipt_received: 'Daňový doklad k platbě (přijatý)',
  issued: 'Faktura vydaná', credit_note_issued: 'Dobropis vydaný', proforma_issued: 'Zálohová faktura vydaná', tax_receipt: 'Daňový doklad k platbě (vydaný)',
};
router.post('/invoices/:id/change-type', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const type = String((req.body || {}).type || '');
    if (!CHANGEABLE_TYPES[type]) return res.status(400).json({ error: 'Neznámý typ dokladu' });
    const before = await prisma.invoice.findUnique({ where: { id }, select: { id: true, type: true, direction: true, invoice_number: true, status: true, total: true, paid_amount: true, note: true, date_issued: true } });
    if (!before) return res.status(404).json({ error: 'Doklad nenalezen' });
    if (before.type === type) return res.json({ ok: true, unchanged: true, invoice_number: before.invoice_number });
    if (['cancelled', 'written_off', 'archived'].includes(before.status)) return res.status(400).json({ error: 'Doklad ve stavu ' + before.status + ' nelze měnit' });
    const direction = type === 'tax_receipt' ? 'ar' : directionFromType(type);
    const { generateInvoiceNumber } = require('../services/accountant/invoice-numbering');
    const data = { type, direction };
    // Nové číslo v řadě nového typu (jen pokud se mění prefix řady)
    const PFX = require('../services/accountant/invoice-numbering').PREFIX_MAP || {};
    const oldPfx = String(before.invoice_number).split('-')[0];
    if (PFX[type] && PFX[type] !== oldPfx) data.invoice_number = await generateInvoiceNumber(type, { prisma });
    const markPaid = !!(req.body && req.body.mark_paid) && type === 'tax_receipt_received' && before.status !== 'paid';
    if (markPaid) {
      data.status = 'paid'; data.paid_amount = before.total;
      data.note = [before.note, 'Daňový doklad k přijaté platbě — záloha už byla zaplacena, doklad se neplatí.'].filter(Boolean).join(' ');
    }
    const inv = await prisma.invoice.update({ where: { id }, data });
    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: 'Změna druhu dokladu ' + before.invoice_number + ': ' + (CHANGEABLE_TYPES[before.type] || before.type) + ' → ' + CHANGEABLE_TYPES[type] + (data.invoice_number ? ' (nové číslo ' + data.invoice_number + ')' : '') + (markPaid ? ', označeno zaplaceno' : ''),
      user: req.user,
    }).catch(() => {});
    res.json({ ok: true, invoice_number: inv.invoice_number, type: inv.type, status: inv.status });
  } catch (err) { next(err); }
});

// PUT /api/accounting/invoices/:id — úprava hlavičky
router.put('/invoices/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const before = await prisma.invoice.findUnique({ where: { id } });
    if (!before) return res.status(404).json({ error: 'Faktura nenalezena' });

    // Nelze upravovat zaplacenou/zrušenou/archivovanou
    if (['paid', 'cancelled', 'written_off', 'archived'].includes(before.status)) {
      return res.status(400).json({ error: `Fakturu ve stavu ${before.status} nelze upravovat` });
    }

    const allowed = [
      'external_number', 'order_id', 'warehouse_document_id', 'currency', 'exchange_rate',
      'date_issued', 'date_taxable', 'date_due', 'payment_method',
      'variable_symbol', 'constant_symbol', 'specific_symbol',
      'partner_bank_account', 'partner_iban', 'partner_bic',
      'vat_regime', 'language', 'note', 'internal_note', 'company_id', 'tags',
    ];
    const updateData = {};
    for (const k of allowed) {
      if (k in req.body) {
        if (['date_issued', 'date_taxable', 'date_due'].includes(k) && req.body[k]) {
          updateData[k] = new Date(req.body[k]);
        } else {
          updateData[k] = req.body[k];
        }
      }
    }

    // Ruční změna čísla dokladu — jen admin, jen u rozpracované faktury, bez duplicit
    if (req.body.invoice_number && String(req.body.invoice_number).trim() !== before.invoice_number) {
      if (req.user?.role !== 'admin' && !req.user?.isSuperAdmin) return res.status(403).json({ error: 'Číslo dokladu může změnit jen admin' });
      if (before.status !== 'draft') return res.status(400).json({ error: 'Číslo lze měnit jen u rozpracované faktury' });
      const no = String(req.body.invoice_number).trim().slice(0, 50);
      const dup = await prisma.invoice.findUnique({ where: { invoice_number: no }, select: { id: true } });
      if (dup) return res.status(409).json({ error: 'Doklad s číslem ' + no + ' už existuje' });
      updateData.invoice_number = no;
    }
    if (updateData.company_id != null) updateData.company_id = parseInt(updateData.company_id, 10);
    // Vydaná faktura bez VS → doplnit z čísla dokladu (banka podle něj páruje platbu)
    if (before.direction === 'ar' && !String(('variable_symbol' in updateData ? updateData.variable_symbol : before.variable_symbol) || '').trim()) updateData.variable_symbol = vsFromNumber(updateData.invoice_number || before.invoice_number);

    // Položky: pokud přijdou, nahradí se celé (jen u rozpracované faktury)
    let newItems = null;
    if (Array.isArray(req.body.items)) {
      if (before.status !== 'draft') return res.status(400).json({ error: 'Položky lze přepsat jen u rozpracované faktury' });
      const parsedItems = z.array(itemSchema).safeParse(req.body.items);
      if (!parsedItems.success) return res.status(400).json({ error: 'Validace položek selhala', details: parsedItems.error.issues });
      newItems = parsedItems.data.map((it, idx) => {
        const am = calcItemAmounts(it.quantity, it.unit_price, it.vat_rate);
        return {
          invoice_id: id, line_order: idx + 1, description: it.description, quantity: it.quantity,
          unit: it.unit || 'ks', unit_price: it.unit_price, vat_rate: it.vat_rate,
          subtotal: am.subtotal.toFixed(2), vat_amount: am.vat_amount.toFixed(2), total: am.total.toFixed(2),
          cost_center_id: it.cost_center_id || null, material_id: it.material_id || null, product_id: it.product_id || null,
          vehicle_id: it.vehicle_id || null, person_id: it.person_id || null, order_item_id: it.order_item_id || null,
          note: it.note || null,
        };
      });
    }

    let invoice;
    if (newItems) {
      invoice = await prisma.$transaction(async (tx) => {
        await tx.invoiceItem.deleteMany({ where: { invoice_id: id } });
        if (newItems.length) await tx.invoiceItem.createMany({ data: newItems });
        return tx.invoice.update({ where: { id }, data: updateData });
      });
      await recalculateInvoiceTotals(id);
      invoice = await prisma.invoice.findUnique({ where: { id } });
    } else {
      invoice = await prisma.invoice.update({ where: { id }, data: updateData });
    }
    // Změna čísla dokladu → přepiš starý odkaz i v ostatních dokladech (např. „Odpočet zálohy ZA-…“ na konečné faktuře)
    if (updateData.invoice_number && updateData.invoice_number !== before.invoice_number && String(before.invoice_number).length >= 6) {
      const oldNo = before.invoice_number, newNo = updateData.invoice_number, like = '%' + oldNo + '%';
      try {
        await prisma.$executeRaw`UPDATE invoice_items SET description = REPLACE(description, ${oldNo}, ${newNo}) WHERE description LIKE ${like}`;
        await prisma.$executeRaw`UPDATE invoice_items SET note = REPLACE(note, ${oldNo}, ${newNo}) WHERE note LIKE ${like}`;
        await prisma.$executeRaw`UPDATE invoices SET note = REPLACE(note, ${oldNo}, ${newNo}) WHERE id <> ${id} AND note LIKE ${like}`;
      } catch (e) { console.warn('[invoice] přepis odkazů na číslo dokladu selhal:', e.message); }
    }
    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: `Upravena faktura ${invoice.invoice_number}`,
      changes: diffObjects(before, invoice), user: req.user,
    }).catch(() => {});
    res.json(invoice);
  } catch (err) { next(err); }
});

// DELETE /api/accounting/invoices/:id — soft cancel (status=cancelled)
// DELETE /api/accounting/invoices/:id?hard=true — TRVALÉ smazání (jen super admin)
router.delete('/invoices/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const hard = req.query.hard === 'true';
    const before = await prisma.invoice.findUnique({ where: { id } });
    if (!before) return res.status(404).json({ error: 'Faktura nenalezena' });

    if (hard) {
      if (!req.user?.isSuperAdmin) {
        return res.status(403).json({ error: 'Trvalé smazání faktury vyžaduje super admin oprávnění.' });
      }

      // Pokud je faktura napojená na e-mail (Fáze 3 ingest), zjisti, jestli je
      // jediná napojená faktura. Pokud ano, e-mail po smazání osiří — resetni mu
      // status na 'archived', ať se neukazuje jako linked_to_invoice s prázdnou
      // relací (orphan). Pokud na e-mailu visí další faktura (multi-attachment),
      // nech status být.
      let archiveEmailIngestId = null;
      if (before.email_ingest_id) {
        const otherCount = await prisma.invoice.count({
          where: { email_ingest_id: before.email_ingest_id, NOT: { id } },
        });
        if (otherCount === 0) archiveEmailIngestId = before.email_ingest_id;
      }

      // Cascade ručně — Prisma má onDelete:Cascade na items, ale ne na allocations/approvals
      const ops = [
        prisma.paymentAllocation.deleteMany({ where: { invoice_id: id } }),
        prisma.invoiceApprovalStep.deleteMany({ where: { invoice_id: id } }),
        prisma.reminder.deleteMany({ where: { invoice_id: id } }),
        prisma.cashMovement.updateMany({ where: { invoice_id: id }, data: { invoice_id: null } }),
        prisma.ocrExtraction.updateMany({ where: { invoice_id: id }, data: { invoice_id: null } }),
        prisma.accountantHandoverItem.deleteMany({ where: { invoice_id: id } }),
        prisma.invoiceItem.deleteMany({ where: { invoice_id: id } }),
        prisma.invoice.delete({ where: { id } }),
      ];
      if (archiveEmailIngestId) {
        ops.push(prisma.emailIngest.update({
          where: { id: archiveEmailIngestId },
          data: {
            status: 'archived',
            note: `Auto-archived po hard-delete faktury ${before.invoice_number} (${new Date().toISOString().slice(0, 10)})`,
          },
        }));
      }
      await prisma.$transaction(ops);

      logAudit({
        action: 'delete', entity: 'invoice', entity_id: id,
        description: `🗑️ TRVALĚ smazána faktura ${before.invoice_number} super adminem ${req.user.username}${archiveEmailIngestId ? ` (e-mail ingest #${archiveEmailIngestId} archivován)` : ''}`,
        snapshot: makeSnapshot(before), user: req.user,
      }).catch(() => {});
      return res.json({ ok: true, hard_deleted: true, email_ingest_archived: archiveEmailIngestId });
    }

    if (before.paid_amount && Number(before.paid_amount) > 0) {
      return res.status(400).json({ error: 'Nelze zrušit fakturu s proběhlou platbou (zkus hard delete jako super admin)' });
    }

    const invoice = await prisma.invoice.update({
      where: { id },
      data: { status: 'cancelled' },
    });
    logAudit({
      action: 'delete', entity: 'invoice', entity_id: id,
      description: `Zrušena faktura ${invoice.invoice_number}`,
      snapshot: makeSnapshot(before), user: req.user,
    }).catch(() => {});
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// INVOICE ITEMS — CRUD
// ────────────────────────────────────────────────────────────────────────────

const itemSchema = z.object({
  description: z.string(),
  quantity: z.number(),
  unit: z.string().default('ks'),
  unit_price: z.number(),
  vat_rate: z.number().default(21),
  cost_center_id: z.number().int().optional().nullable(),
  material_id: z.number().int().optional().nullable(),
  product_id: z.number().int().optional().nullable(),
  vehicle_id: z.number().int().optional().nullable(),
  person_id: z.number().int().optional().nullable(),
  order_item_id: z.number().int().optional().nullable(),
  note: z.string().optional().nullable(),
});

router.post('/invoices/:id/items', async (req, res, next) => {
  try {
    const invoice_id = parseInt(req.params.id, 10);
    const parsed = itemSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Validace', details: parsed.error.issues });
    const d = parsed.data;

    const lastItem = await prisma.invoiceItem.findFirst({
      where: { invoice_id }, orderBy: { line_order: 'desc' },
    });
    const line_order = (lastItem?.line_order || 0) + 1;
    const amounts = calcItemAmounts(d.quantity, d.unit_price, d.vat_rate);

    const item = await prisma.invoiceItem.create({
      data: {
        invoice_id, line_order,
        description: d.description,
        quantity: d.quantity,
        unit: d.unit,
        unit_price: d.unit_price,
        vat_rate: d.vat_rate,
        subtotal: amounts.subtotal.toFixed(2),
        vat_amount: amounts.vat_amount.toFixed(2),
        total: amounts.total.toFixed(2),
        cost_center_id: d.cost_center_id || null,
        material_id: d.material_id || null,
        product_id: d.product_id || null,
        vehicle_id: d.vehicle_id || null,
        person_id: d.person_id || null,
        order_item_id: d.order_item_id || null,
        note: d.note || null,
      },
    });
    await recalculateInvoiceTotals(invoice_id);
    res.status(201).json(item);
  } catch (err) { next(err); }
});

router.put('/invoices/:id/items/:itemId', async (req, res, next) => {
  try {
    const invoice_id = parseInt(req.params.id, 10);
    const itemId = parseInt(req.params.itemId, 10);
    const parsed = itemSchema.partial().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Validace', details: parsed.error.issues });
    const d = parsed.data;

    const existing = await prisma.invoiceItem.findUnique({ where: { id: itemId } });
    if (!existing || existing.invoice_id !== invoice_id) {
      return res.status(404).json({ error: 'Položka nenalezena' });
    }

    const merged = {
      quantity: d.quantity ?? existing.quantity,
      unit_price: d.unit_price ?? existing.unit_price,
      vat_rate: d.vat_rate ?? existing.vat_rate,
    };
    const amounts = calcItemAmounts(merged.quantity, merged.unit_price, merged.vat_rate);

    const item = await prisma.invoiceItem.update({
      where: { id: itemId },
      data: {
        ...d,
        subtotal: amounts.subtotal.toFixed(2),
        vat_amount: amounts.vat_amount.toFixed(2),
        total: amounts.total.toFixed(2),
      },
    });
    await recalculateInvoiceTotals(invoice_id);
    res.json(item);
  } catch (err) { next(err); }
});

router.delete('/invoices/:id/items/:itemId', async (req, res, next) => {
  try {
    const invoice_id = parseInt(req.params.id, 10);
    const itemId = parseInt(req.params.itemId, 10);
    await prisma.invoiceItem.delete({ where: { id: itemId } });
    await recalculateInvoiceTotals(invoice_id);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// 3-WAY MATCH — objednávka + příjemka + faktura
// ────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/accounting/invoices/:id/suggest-matches
 * Navrhne možné Order a WarehouseDocument (příjemku) pro tuto fakturu
 * na základě dodavatele + přibližné shody částky + VS.
 */
router.get('/invoices/:id/suggest-matches', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const invoice = await prisma.invoice.findUnique({ where: { id } });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (invoice.direction !== 'ap') return res.json({ orders: [], receipts: [] });

    // Orders — purchase pro tuto firmu, bez navázané faktury (nebo navázané na jinou)
    const orders = await prisma.order.findMany({
      where: {
        type: 'purchase',
        company_id: invoice.company_id,
        status: { notIn: ['cancelled'] },
      },
      include: {
        items: true,
        _count: { select: { invoices: true } },
      },
      orderBy: { created_at: 'desc' },
      take: 20,
    });

    // Příjemky pro tuto firmu, typ receipt_doc, stav completed
    const receipts = await prisma.warehouseDocument.findMany({
      where: {
        type: 'receipt_doc',
        partner_id: invoice.company_id,
        status: { in: ['completed', 'in_progress'] },
      },
      include: {
        movements: { include: { material: { select: { id: true, code: true, name: true } } } },
      },
      orderBy: { created_at: 'desc' },
      take: 20,
    });

    // Skóre — čím blíž částkou a datem, tím výš
    const invTotal = Number(invoice.total);
    const scored = orders.map(o => {
      const orderTotal = Number(o.total_amount);
      const diffPct = orderTotal > 0 ? Math.abs(orderTotal - invTotal) / orderTotal : 1;
      const amountScore = Math.max(0, 1 - diffPct); // 1 = perfect match
      return { ...o, _score: amountScore };
    }).sort((a, b) => b._score - a._score);

    res.json({ orders: scored, receipts });
  } catch (err) { next(err); }
});

/**
 * POST /api/accounting/invoices/:id/match
 * Body: { order_id?, warehouse_document_id? }
 * Naváže fakturu na objednávku a/nebo příjemku, aktualizuje status.
 */
router.post('/invoices/:id/match', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { order_id, warehouse_document_id } = req.body;
    const invoice = await prisma.invoice.findUnique({ where: { id } });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });

    const update = {};
    if (order_id !== undefined) {
      if (order_id) {
        const order = await prisma.order.findUnique({ where: { id: order_id } });
        if (!order) return res.status(400).json({ error: 'Objednávka neexistuje' });
        if (order.company_id !== invoice.company_id) {
          return res.status(400).json({ error: 'Objednávka patří jiné firmě než faktura' });
        }
        update.order_id = order_id;
      } else {
        update.order_id = null;
      }
    }
    if (warehouse_document_id !== undefined) {
      if (warehouse_document_id) {
        const doc = await prisma.warehouseDocument.findUnique({ where: { id: warehouse_document_id } });
        if (!doc) return res.status(400).json({ error: 'Doklad neexistuje' });
        update.warehouse_document_id = warehouse_document_id;
      } else {
        update.warehouse_document_id = null;
      }
    }

    // Auto-transition statusu v AP workflow
    if (invoice.direction === 'ap') {
      const hasOrder = update.order_id !== undefined ? !!update.order_id : !!invoice.order_id;
      const hasReceipt = update.warehouse_document_id !== undefined
        ? !!update.warehouse_document_id : !!invoice.warehouse_document_id;

      if (hasOrder && hasReceipt && ['draft', 'awaiting_po_match', 'po_matched', 'awaiting_goods_receipt'].includes(invoice.status)) {
        update.status = 'goods_received';
      } else if (hasOrder && !hasReceipt && ['draft', 'awaiting_po_match'].includes(invoice.status)) {
        update.status = 'awaiting_goods_receipt';
      } else if (!hasOrder && hasReceipt && invoice.status === 'draft') {
        update.status = 'awaiting_po_match';
      }
    }

    const updated = await prisma.invoice.update({
      where: { id }, data: update,
      include: {
        order: { select: { id: true, order_number: true } },
        warehouse_document: { select: { id: true, number: true } },
      },
    });

    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: `3-way match: order=${update.order_id || '-'}, receipt=${update.warehouse_document_id || '-'}, status=${updated.status}`,
      user: req.user,
    }).catch(() => {});
    res.json(updated);
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// SCHVALOVÁNÍ (AP)
// ────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/accounting/invoices/:id/submit-for-approval
 * Body: { approver_ids: [personId1, personId2, ...] }
 */
router.post('/invoices/:id/submit-for-approval', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { approver_ids } = req.body;
    if (!Array.isArray(approver_ids) || approver_ids.length === 0) {
      return res.status(400).json({ error: 'Přiřaďte aspoň jednoho schvalovatele' });
    }
    const invoice = await prisma.invoice.findUnique({ where: { id } });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (invoice.direction !== 'ap') {
      return res.status(400).json({ error: 'Schvalování je jen pro přijaté faktury' });
    }

    await prisma.$transaction([
      prisma.invoiceApprovalStep.deleteMany({
        where: { invoice_id: id, status: 'pending' },
      }),
      ...approver_ids.map((pid, idx) => prisma.invoiceApprovalStep.create({
        data: { invoice_id: id, step_order: idx + 1, approver_id: pid, status: 'pending', required: true },
      })),
      prisma.invoice.update({ where: { id }, data: { status: 'awaiting_approval' } }),
    ]);

    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: `Faktura odeslána ke schválení — ${approver_ids.length} schvalovatel(ů)`,
      user: req.user,
    }).catch(() => {});

    const updated = await prisma.invoice.findUnique({
      where: { id },
      include: { approval_steps: { include: { approver: true }, orderBy: { step_order: 'asc' } } },
    });
    res.json(updated);
  } catch (err) { next(err); }
});

/**
 * POST /api/accounting/invoices/:id/approve — schválit (volá aktuální user podle person_id)
 * POST /api/accounting/invoices/:id/reject  — zamítnout
 */
async function decideApproval(req, res, decision) {
  try {
    const id = parseInt(req.params.id, 10);
    const note = req.body?.note || null;
    const personId = req.user?.person?.id || null;
    const isSuperAdmin = !!req.user?.isSuperAdmin;

    // Logika přístupu:
    //  1) User má přiřazený Person → schvaluje sám za sebe (standard)
    //  2) User je super admin bez Person → admin override (může schválit jakýkoli pending krok)
    //  3) Jinak → chyba
    let step = null;
    let adminOverride = false;

    if (personId) {
      step = await prisma.invoiceApprovalStep.findFirst({
        where: { invoice_id: id, approver_id: personId, status: 'pending' },
        orderBy: { step_order: 'asc' },
      });
      if (!step && isSuperAdmin) {
        // Spadni na admin override, když superadmin nemá svůj vlastní krok
        step = await prisma.invoiceApprovalStep.findFirst({
          where: { invoice_id: id, status: 'pending' },
          orderBy: { step_order: 'asc' },
        });
        adminOverride = !!step;
      }
      if (!step) {
        return res.status(400).json({ error: 'Nemáš pending schválení k této faktuře' });
      }
    } else if (isSuperAdmin) {
      step = await prisma.invoiceApprovalStep.findFirst({
        where: { invoice_id: id, status: 'pending' },
        orderBy: { step_order: 'asc' },
      });
      if (!step) return res.status(400).json({ error: 'Žádný pending krok schválení' });
      adminOverride = true;
    } else {
      return res.status(400).json({
        error: 'Nemůžeš schvalovat — tvůj účet nemá propojený Person záznam. Admin: propoj si svůj User s osobou v modulu Lidé a HR.',
      });
    }

    const finalNote = adminOverride
      ? `[Admin override${req.user.displayName ? ' — ' + req.user.displayName : ''}]${note ? ' ' + note : ''}`
      : note;

    const decidingPersonId = step.approver_id; // vždy zůstává, kdo měl schválit

    await prisma.invoiceApprovalStep.update({
      where: { id: step.id },
      data: { status: decision, decided_at: new Date(), note: finalNote },
    });

    // Pokud všechny required steps = approved → faktura schválena
    const steps = await prisma.invoiceApprovalStep.findMany({ where: { invoice_id: id } });
    const allApproved = steps.filter(s => s.required).every(s => s.status === 'approved');
    const anyRejected = steps.some(s => s.status === 'rejected');

    const invoice = await prisma.invoice.findUnique({ where: { id } });
    let newStatus = invoice.status;
    let approvedAt = null;
    let approvedById = null;
    if (anyRejected) {
      newStatus = 'draft'; // vrátit na draft, ať se buď opraví nebo zruší
    } else if (allApproved) {
      newStatus = 'approved';
      approvedAt = new Date();
      approvedById = decidingPersonId;

      // Pokud už je matched + goods_received, rovnou na ready_to_pay
      const nm = await noMatchSets();
      if (matchOk(invoice, 'order', nm) && matchOk(invoice, 'receipt', nm)) {
        newStatus = 'ready_to_pay';
      }
    }

    await prisma.invoice.update({
      where: { id },
      data: { status: newStatus, approved_at: approvedAt, approved_by_id: approvedById },
    });

    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: `Schvalování: ${decision} (krok #${step.step_order})${adminOverride ? ' [admin override]' : ''} → status ${newStatus}`,
      user: req.user,
    }).catch(() => {});

    res.json({ ok: true, status: newStatus, admin_override: adminOverride });
  } catch (err) { res.status(500).json({ error: err.message }); }
}
router.post('/invoices/:id/approve', (req, res) => decideApproval(req, res, 'approved'));
router.post('/invoices/:id/reject',  (req, res) => decideApproval(req, res, 'rejected'));

/**
 * POST /api/accounting/invoices/:id/mark-ready-to-pay
 * Ručně posunout fakturu do ready_to_pay — vyžaduje splněné předpoklady.
 */
router.post('/invoices/:id/mark-ready-to-pay', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: { approval_steps: true },
    });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (invoice.direction !== 'ap') {
      return res.status(400).json({ error: 'Jen pro přijaté faktury' });
    }
    if (invoice.status === 'qr_pending') return res.status(400).json({ error: 'Doklad se už platí přes QR — počkej na nalezení ve výpisu' });

    // Faktury za služby (energie, telco, pojistky, nájem) nemají objednávku
    // ani příjemku — 3-way match guard se na ně neaplikuje. Označí se přes
    // tag `service` (přidávaný v UI nebo přes Prisma Studio).
    const isService = Array.isArray(invoice.tags) && (
      invoice.tags.includes('service') || invoice.tags.includes('sluzba')
    );

    // Objednávka typu Spotřeba nebo Služba skladem neprochází — příjemka u ní
    // z povahy věci neexistuje a nemá smysl ji po účetní chtít.
    let bezPrijemky = false;
    if (invoice.order_id) {
      try {
        const OK = require('../services/purchase/order-kinds');
        const ord = await prisma.order.findUnique({ where: { id: invoice.order_id }, select: { type: true, purchase_kind: true } });
        bezPrijemky = !!ord && !OK.requiresReceipt(ord);
      } catch (e) { /* při chybě raději příjemku vyžadujeme */ }
    }

    const hardChecks = [];
    if (!isService) {
      const nm = await noMatchSets();
      if (!matchOk(invoice, 'order', nm)) hardChecks.push('chybí objednávka (napoj ji, ručně zaškrtni „má objednávku", nebo označ „nevede se")');
      if (!bezPrijemky && !matchOk(invoice, 'receipt', nm)) hardChecks.push('chybí příjemka (napoj ji, ručně zaškrtni „má příjemku", nebo označ „nevede se")');
    }
    const allApproved = invoice.approval_steps.length > 0 &&
      invoice.approval_steps.filter(s => s.required).every(s => s.status === 'approved');
    if (!allApproved) hardChecks.push('faktura není schválena všemi schvalovateli');

    // Anti-podvod: převodem jen na ověřený účet (firma / registr DPH / fyzické ověření)
    if ((invoice.payment_method || 'bank_transfer') === 'bank_transfer' && (invoice.partner_bank_account || invoice.partner_iban)) {
      const v = await verifyAccount({ companyId: invoice.company_id, partnerBankAccount: invoice.partner_bank_account, partnerIban: invoice.partner_iban });
      if (v.needs_physical) hardChecks.push('bankovní účet protistrany není ověřený — v detailu faktury ho fyzicky ověř („🔐 Fyzicky ověřit účet“)');
    }

    if (hardChecks.length > 0) {
      return res.status(400).json({
        error: 'Faktura ještě není připravena k platbě',
        blockers: hardChecks,
        hint: isService ? null : 'Pokud je to faktura za službu (energie, telco, pojistky), přidej fakturu tag "service" — guard se přeskočí.',
      });
    }

    const updated = await prisma.invoice.update({
      where: { id }, data: { status: 'ready_to_pay' },
    });
    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: `Faktura připravena k platbě: ${updated.invoice_number}`,
      user: req.user,
    }).catch(() => {});
    res.json(updated);
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// ARES LOOKUP (pro autofill při zakládání faktury s novým dodavatelem)
// ────────────────────────────────────────────────────────────────────────────

router.get('/ares/:ico', async (req, res, next) => {
  try {
    const ico = String(req.params.ico).replace(/\D/g, '');
    if (!ico || ico.length < 6) return res.status(400).json({ error: 'Neplatné IČO' });
    const url = `https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/${ico}`;
    const r = await fetch(url);
    if (!r.ok) return res.status(404).json({ error: 'IČO nenalezeno v ARES' });
    const d = await r.json();
    const sidlo = d.sidlo || {};
    res.json({
      ico: d.ico,
      name: d.obchodniJmeno,
      dic: d.dic || (d.icDph || null),
      address: [sidlo.nazevUlice, sidlo.cisloDomovni, sidlo.cisloOrientacni].filter(Boolean).join(' '),
      city: sidlo.nazevObce || sidlo.nazevCastiObce,
      zip: sidlo.psc ? String(sidlo.psc) : null,
      country: sidlo.kodStatu || 'CZ',
      legal_form: d.pravniForma,
      active: !d.datumZaniku,
    });
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// SOURCE PDF — originální příloha faktury (z e-mailu)
// ────────────────────────────────────────────────────────────────────────────

const fs = require('fs');
const path = require('path');

router.get('/invoices/:id/source-pdf', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      select: { source_file_path: true, invoice_number: true, pdf_file_path: true },
    });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    const filePath = invoice.source_file_path || invoice.pdf_file_path;
    if (!filePath) return res.status(404).json({ error: 'Faktura nemá originální přílohu' });
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Soubor neexistuje na disku' });
    }
    // Path traversal protection — soubor musí být uvnitř STORAGE_DIR
    const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, '..', 'data', 'storage');
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(path.resolve(STORAGE_DIR) + path.sep)) {
      return res.status(403).json({ error: 'Soubor mimo povolený adresář' });
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = ext === '.pdf' ? 'application/pdf'
      : ext === '.png' ? 'image/png'
      : ext === '.webp' ? 'image/webp'
      : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
      : 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `inline; filename="${invoice.invoice_number}${ext}"`);
    fs.createReadStream(filePath).pipe(res);
  } catch (err) { next(err); }
});


// ────────────────────────────────────────────────────────────────────────────
// NAHRÁNÍ ORIGINÁLU K DOKLADU (Požadavek #146)
// ────────────────────────────────────────────────────────────────────────────
//
// Doklad, který nepřišel e-mailem, dosud neměl jak získat originál — šlo ho jen
// stáhnout, ne nahrát. Tenhle endpoint doplňuje ruční nahrání (PDF nebo foto)
// a volitelně na něj pustí stejnou OCR pipeline jako u faktur z e-mailu.
//
// Vyčtení z dokladu NIKDY nepřepisuje, co už je vyplněné — doplní jen prázdná
// pole. Ruční zápis má vždycky přednost před strojem.

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB — větší sken nemá smysl
const UPLOAD_SUBDIR = 'invoices-manual';

// Ruční nahrání originálu a vyčtení z něj mění účetní doklad (a stojí AI kredit),
// proto jen admin nebo super admin. Běžný uživatel originál vidí a stáhne, ale
// nemění ho.
function smiNahravatOriginal(user) {
  return !!(user && (user.isSuperAdmin || user.role === 'admin'));
}

const sourceUploadSchema = z.object({
  filename: z.string().trim().min(1, 'Chybí název souboru').max(255),
  data: z.string().min(1, 'Chybí obsah souboru'), // base64 bez data: prefixu
  mime: z.string().trim().max(120).nullish(),
  run_ocr: z.boolean().default(false),
  replace: z.boolean().default(false),
});

// Jen formáty, které umí přečíst OCR pipeline i náhled originálu.
function uploadExt(filename, mime, buf) {
  const m = String(mime || '').toLowerCase();
  const n = String(filename || '').toLowerCase();
  // Rozhoduje obsah, ne přípona — přejmenovaný .exe na .pdf tudy neprojde.
  if (buf.length >= 5 && buf.slice(0, 5).toString('latin1') === '%PDF-') return '.pdf';
  if (buf.length >= 8 && buf.slice(0, 8).toString('hex') === '89504e470d0a1a0a') return '.png';
  if (buf.length >= 3 && buf.slice(0, 3).toString('hex') === 'ffd8ff') return '.jpg';
  if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return '.webp';
  // Fallback podle hlášeného typu jen u formátů bez jasné signatury (nic takového zatím nepouštíme dál)
  if (m === 'application/pdf' || n.endsWith('.pdf')) return null; // tvrdilo PDF, ale obsah to není
  return null;
}

function uploadMime(ext) {
  return ext === '.pdf' ? 'application/pdf'
    : ext === '.png' ? 'image/png'
    : ext === '.webp' ? 'image/webp'
    : 'image/jpeg';
}

// Smaže předchozí originál, ale JEN když ho nahrál tenhle endpoint (leží
// v invoices-manual/). Doklad z e-mailu má ve `source_file_path` tutéž cestu
// jako EmailAttachment.file_path — smazat ji by rozbilo přílohu e-mailu
// i jeho opakované zpracování. Takový soubor proto necháváme ležet.
function smazStaryOriginal(filePath) {
  try {
    if (!filePath) return;
    const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, '..', 'data', 'storage');
    const nasRoot = path.resolve(path.join(STORAGE_DIR, UPLOAD_SUBDIR)) + path.sep;
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(nasRoot)) return;
    if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
  } catch (e) { console.warn('[accounting] úklid starého originálu:', e.message); }
}

// Běží na dokladu právě vyčtení? OCR trvá desítky sekund a stojí kredit —
// druhý souběžný běh by jen zdvojil zápisy i účet za API.
const _ocrBezi = new Set();

router.post('/invoices/:id/source-pdf', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID dokladu' });
    if (!smiNahravatOriginal(req.user)) {
      return res.status(403).json({ error: 'Nahrát originál k dokladu smí jen administrátor.' });
    }

    const parsed = sourceUploadSchema.safeParse(req.body || {});
    if (!parsed.success) {
      const issue = parsed.error.issues && parsed.error.issues[0];
      return res.status(400).json({ error: (issue && issue.message) || 'Neplatná data přílohy' });
    }
    const b = parsed.data;

    const invoice = await prisma.invoice.findUnique({
      where: { id },
      select: { id: true, invoice_number: true, source_file_path: true, pdf_file_path: true, direction: true },
    });
    if (!invoice) return res.status(404).json({ error: 'Doklad nenalezen' });

    // Vydaná faktura má vlastní vygenerované PDF — ruční originál by se s ním pral.
    if (invoice.direction === 'ar') {
      return res.status(400).json({ error: 'Vydaná faktura má vlastní PDF, které generuje HolyOS — nahrávat k ní originál nedává smysl.' });
    }

    // Starý originál přepíšeme jen na výslovné přání (frontend se nejdřív zeptá).
    if (invoice.source_file_path && !b.replace) {
      return res.status(409).json({ error: 'Doklad už má nahraný originál.', has_file: true });
    }

    let buf;
    try {
      buf = Buffer.from(String(b.data).replace(/^data:[^;]+;base64,/, ''), 'base64');
    } catch (e) {
      return res.status(400).json({ error: 'Soubor se nepodařilo přečíst' });
    }
    if (!buf.length) return res.status(400).json({ error: 'Soubor je prázdný' });
    if (buf.length > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: `Soubor je příliš velký (${(buf.length / 1048576).toFixed(1)} MB). Limit je ${MAX_UPLOAD_BYTES / 1048576} MB.` });
    }

    const ext = uploadExt(b.filename, b.mime, buf);
    if (!ext) {
      return res.status(400).json({ error: 'Nepodporovaný soubor. Nahraj PDF nebo obrázek dokladu (PNG, JPG, WEBP).' });
    }

    // Uložení do úložiště: invoices-manual/<rok>/<měsíc>/<id>-<uuid><ext>
    const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, '..', 'data', 'storage');
    const now = new Date();
    const dir = path.join(STORAGE_DIR, UPLOAD_SUBDIR, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'));
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${id}-${require('crypto').randomUUID()}${ext}`);
    fs.writeFileSync(filePath, buf);

    const stary = invoice.source_file_path;
    await prisma.invoice.update({ where: { id }, data: { source_file_path: filePath } });
    if (stary && stary !== filePath) smazStaryOriginal(stary);

    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: `Nahrán originál dokladu ${invoice.invoice_number}: ${b.filename} (${(buf.length / 1024).toFixed(0)} kB)`
        + (stary ? ' — nahradil předchozí přílohu' : ''),
      user: req.user,
    }).catch(() => {});

    // Vyčtení z dokladu — doplní jen to, co je prázdné.
    let ocr = null;
    if (b.run_ocr) ocr = await vyctiZOriginalu(id, filePath, req.user);

    res.status(201).json({
      ok: true,
      filename: b.filename,
      size: buf.length,
      mime: uploadMime(ext),
      replaced: !!stary,
      ocr,
    });
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/read-source — vyčtení z už nahraného originálu
router.post('/invoices/:id/read-source', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné ID dokladu' });
    if (!smiNahravatOriginal(req.user)) {
      return res.status(403).json({ error: 'Vyčíst údaje z dokladu smí jen administrátor.' });
    }
    const invoice = await prisma.invoice.findUnique({ where: { id }, select: { source_file_path: true, pdf_file_path: true } });
    if (!invoice) return res.status(404).json({ error: 'Doklad nenalezen' });
    // Stejný fallback jako u stahování originálu — ať tlačítko v UI nesvítí nadarmo.
    const cesta = [invoice.source_file_path, invoice.pdf_file_path].find((f) => f && fs.existsSync(f));
    if (!cesta) {
      return res.status(400).json({ error: 'Doklad nemá nahraný originál, ze kterého se dá číst.' });
    }
    const ocr = await vyctiZOriginalu(id, cesta, req.user);
    if (ocr && ocr.error) return res.status(422).json({ error: ocr.error });
    res.json({ ok: true, ocr });
  } catch (err) { next(err); }
});

/**
 * Přečte originál dokladu a doplní PRÁZDNÁ pole faktury. Co už je vyplněné,
 * zůstává — ruční zápis má přednost. Vrací přehled doplněných polí, ať
 * uživatel vidí, co se změnilo, a nemusí to hledat.
 */
async function vyctiZOriginalu(invoiceId, filePath, user) {
  // Zámek na doklad — bez něj druhé kliknutí rozjede druhou pipeline, zdvojí
  // zápisy v ocr_extractions a zaplatíš Anthropic dvakrát.
  if (_ocrBezi.has(invoiceId)) {
    return { error: 'Na tomhle dokladu už vyčtení běží — počkej, až doběhne.' };
  }

  // Uzavřený doklad se nepřepisuje. Stejný seznam stavů jako u běžné editace.
  const BLOKOVANE = ['paid', 'cancelled', 'written_off', 'archived'];
  const pred = await prisma.invoice.findUnique({ where: { id: invoiceId } });
  if (!pred) return { error: 'Doklad mezitím zmizel.' };
  if (BLOKOVANE.includes(pred.status)) {
    return { error: `Doklad ve stavu ${pred.status} už nelze přepisovat — údaje doplň ručně.` };
  }

  _ocrBezi.add(invoiceId);
  let result;
  try {
    const { runPipeline } = require('../services/ocr/pipeline');
    result = await runPipeline(filePath, { invoice_id: invoiceId });
  } catch (e) {
    console.warn('[accounting] vyčtení z originálu:', e.message);
    return { error: 'Vyčtení z dokladu selhalo: ' + e.message };
  } finally {
    _ocrBezi.delete(invoiceId);
  }
  if (!result || !result.ok) {
    return { error: (result && result.reason) || 'Doklad se nepodařilo přečíst.' };
  }

  // Doklad načteme znovu — pipeline běžela dlouho, mezitím ho mohl někdo upravit.
  const inv = await prisma.invoice.findUnique({ where: { id: invoiceId } });
  if (!inv) return { error: 'Doklad mezitím zmizel.' };
  if (BLOKOVANE.includes(inv.status)) {
    return { error: `Doklad je mezitím ve stavu ${inv.status} — nic se nedoplnilo.` };
  }

  const h = result.header || {};
  const data = {};
  const doplneno = [];
  // Doplňujeme JEN prázdná pole — ruční zápis má vždycky přednost před strojem.
  // `max` je délka sloupce v databázi; delší hodnota by zápis shodila a tiše
  // zahodila i všechna ostatní doplněná pole.
  const text = (pole, popis, hodnota, max, bezMezer) => {
    if (!hodnota) return;
    if (inv[pole] !== null && inv[pole] !== undefined && String(inv[pole]).trim() !== '') return;
    let v = String(hodnota).trim();
    if (bezMezer) v = v.replace(/\s+/g, '');
    v = v.slice(0, max);
    if (!v) return;
    data[pole] = v;
    doplneno.push(popis + ': ' + v);
  };

  text('external_number', 'Číslo dokladu', h.external_number, 100);
  text('variable_symbol', 'Variabilní symbol', h.variable_symbol, 20, true);
  text('constant_symbol', 'Konstantní symbol', h.constant_symbol, 10, true);
  text('specific_symbol', 'Specifický symbol', h.specific_symbol, 20, true);
  text('partner_bank_account', 'Bankovní účet', h.partner_bank_account, 50, true);
  text('partner_iban', 'IBAN', h.partner_iban, 34, true);
  text('partner_bic', 'BIC', h.partner_bic, 11, true);

  // Částky se doplňují jen u dokladu, který je ČÁSTKOU CELÝ prázdný. Nula totiž
  // nemusí znamenat „nevyplněno": u reverse charge je nulová DPH správně a
  // nulový dobropis je taky platný doklad.
  if (Number(inv.total || 0) === 0 && Number(inv.subtotal || 0) === 0 && Number(inv.vat_amount || 0) === 0) {
    const castka = (pole, popis, hodnota) => {
      const n = Number(hodnota);
      if (!Number.isFinite(n) || n === 0) return;
      data[pole] = n.toFixed(2);
      doplneno.push(popis + ': ' + n.toFixed(2));
    };
    castka('subtotal', 'Základ bez DPH', h.subtotal);
    castka('vat_amount', 'DPH', h.vat_amount);
    castka('total', 'Celkem s DPH', h.total);

    // Odečtená uhrazená záloha z faktury → pole Zaplaceno. `total` zůstává
    // částkou celé faktury (číslo pro DPH), zbývá k úhradě se pak počítá jako
    // total − paid_amount, stejně jako všude jinde v HolyOSu. (Požadavek #158)
    // Doplňuje se jen u dokladu, kde zatím nic zaplaceného není.
    const celkem = Number(data.total || 0);
    const zaloha = Math.abs(Number(h.deposit_deducted || 0));
    const kUhrade = h.amount_due == null ? null : Number(h.amount_due);
    if (inv.direction === 'ap' && Number(inv.paid_amount || 0) === 0
        && Number.isFinite(zaloha) && zaloha > 0 && celkem > 0) {
      const pouzit = Math.min(zaloha, celkem);
      const sedi = kUhrade == null || !Number.isFinite(kUhrade)
        || Math.abs((celkem - pouzit) - kUhrade) <= 1;
      if (sedi) {
        data.paid_amount = pouzit.toFixed(2);
        const zbyva = Math.round((celkem - pouzit) * 100) / 100;
        doplneno.push('Odečtená záloha (zapsána jako zaplaceno): ' + pouzit.toFixed(2));
        if (zbyva <= 0.004) {
          data.status = 'paid';
          doplneno.push('K úhradě nezbývá nic → doklad označen jako zaplacený');
        } else {
          data.status = 'partially_paid';
        }
      } else {
        console.warn('[accounting] odečtená záloha nesedí s částkou k úhradě, ignoruji:',
          { total: celkem, zaloha, k_uhrade: kUhrade });
      }
    }
  }

  // DUZP se doplní, jen když chybí (na rozdíl od date_issued / date_due, které
  // jsou povinné a vždycky vyplněné).
  if (!inv.date_taxable && h.date_taxable) {
    const d = new Date(h.date_taxable);
    if (!isNaN(d.getTime())) {
      data.date_taxable = d;
      doplneno.push('DUZP: ' + String(h.date_taxable).slice(0, 10));
    }
  }
  // Dodavatel se mění jen u dokladu, kde zatím sedí zástupná „neznámá" firma.
  if (result.matched_company_id && result.matched_company_id !== inv.company_id) {
    try {
      // Stejný název používá services/email-ingest.js (getPlaceholderCompanyId).
      const placeholder = await prisma.company.findFirst({
        where: { name: 'Neznámý dodavatel (OCR fallback)' }, select: { id: true },
      });
      if (placeholder && inv.company_id === placeholder.id) {
        const c = await prisma.company.findUnique({ where: { id: result.matched_company_id }, select: { name: true } });
        data.company_id = result.matched_company_id;
        doplneno.push('Dodavatel: ' + ((c && c.name) || ('#' + result.matched_company_id)));
      }
    } catch (e) { /* firmu raději necháme být */ }
  }

  data.ocr_confidence = result.composite_confidence;
  data.ocr_passes_done = (inv.ocr_passes_done || 0) + (result.passes_count || 0);
  // Příznak „ke kontrole" jen zapínáme. Zhasnout ho smí člověk, ne stroj —
  // jinak by vyčtení potichu smazalo varování od předchozího čtení.
  if (result.recommendation !== 'ready') data.needs_human_review = true;

  try {
    await prisma.invoice.update({ where: { id: invoiceId }, data });
  } catch (e) {
    // Neúspěšný zápis se NESMÍ tvářit jako úspěch — uživatel by viděl seznam
    // „doplněno" a v dokladu by nebylo nic.
    console.warn('[accounting] zápis vyčtených polí:', e.message);
    return { error: 'Údaje se přečetly, ale uložit je do dokladu se nepovedlo: ' + e.message };
  }

  if (doplneno.length) {
    logAudit({
      action: 'update', entity: 'invoice', entity_id: invoiceId,
      description: `Vyčteno z originálu dokladu ${inv.invoice_number}: ` + doplneno.join(', '),
      snapshot: makeSnapshot(inv), user,
    }).catch(() => {});
  }

  const polozky = Array.isArray(result.items) ? result.items.length : 0;
  return {
    confidence: result.composite_confidence,
    recommendation: result.recommendation,
    filled: doplneno,
    items_found: polozky,
    warnings: (result.warnings || []).map((w) => w.message).filter(Boolean).slice(0, 5),
  };
}

// POST /api/accounting/invoices/:id/manual-match — ruční potvrzení „má objednávku" / „má příjemku" (dočasně místo 3-way match)
// Body: { field: 'order'|'receipt', checked: bool }. Ukládá se jako tag manual_order / manual_receipt (bez migrace).
// Když má faktura obojí a je už schválená (approved), posune se rovnou do ready_to_pay.
// Kdo smí škrtat: admin / super admin + jmenovitě povolené osoby (výchozí Radomír Bečka, Lucie Makalušová).
// Seznam lze přepsat v AppSetting accounting.manual_match_people (JSON pole jmen).
// ─── Příjemka / objednávka „nevede se" ───────────────────────────────────────
// Některé doklady (služby, energie, telco, software, nájem…) příjemku ani objednávku nemají.
//  • jen tento doklad: tag no_receipt / no_order (nebo service / sluzba = obojí)
//  • vždy u dodavatele: AppSetting accounting.no_match_companies = { receipt: [company_id…], order: [company_id…] }
// Takový doklad se v kontrole k platbě bere, jako by příjemku/objednávku měl.
const NO_MATCH_KEY = 'accounting.no_match_companies';
async function noMatchSets() {
  let v = null; try { v = await require('../services/settings').getSetting(NO_MATCH_KEY, { type: 'json', defaultValue: null }); } catch (e) { /* */ }
  v = v || {};
  return { receipt: new Set((v.receipt || []).map(Number)), order: new Set((v.order || []).map(Number)) };
}
// → 'invoice' | 'supplier' | null (null = je potřeba)
function matchNa(inv, field, sets) {
  const tg = Array.isArray(inv.tags) ? inv.tags : [];
  if (tg.includes('service') || tg.includes('sluzba') || tg.includes(field === 'order' ? 'no_order' : 'no_receipt')) return 'invoice';
  if (sets && inv.company_id && sets[field] && sets[field].has(Number(inv.company_id))) return 'supplier';
  return null;
}
function matchOk(inv, field, sets) {
  const tg = Array.isArray(inv.tags) ? inv.tags : [];
  if (field === 'order') return !!inv.order_id || tg.includes('manual_order') || !!matchNa(inv, 'order', sets);
  return !!inv.warehouse_document_id || tg.includes('manual_receipt') || !!matchNa(inv, 'receipt', sets);
}

// Ruční kontrola (dočasně místo schvalování): doklad je ZKONTROLOVÁN proti originálu (tag ocr_checked)
// + má objednávku + má příjemku (nebo „nevede se") → stav ready_to_pay („Zkontrolováno – k platbě").
// Když se některá z podmínek zruší, vrátí se zpět (auto_ready → draft, jinak approved).
const CHECK_READY_FROM = ['draft', 'awaiting_po_match', 'po_matched', 'awaiting_goods_receipt', 'goods_received', 'approved'];
async function syncCheckedStatus(id, user, sets) {
  const inv = await prisma.invoice.findUnique({ where: { id }, select: { id: true, invoice_number: true, direction: true, status: true, tags: true, order_id: true, warehouse_document_id: true, company_id: true } });
  if (!inv || inv.direction !== 'ap') return null;
  const nm = sets || await noMatchSets();
  const tg = Array.isArray(inv.tags) ? inv.tags : [];
  const ok = tg.includes('ocr_checked') && matchOk(inv, 'order', nm) && matchOk(inv, 'receipt', nm);
  let to = null, tags = tg;
  if (ok && CHECK_READY_FROM.includes(inv.status)) { to = 'ready_to_pay'; if (inv.status !== 'approved' && !tg.includes('auto_ready')) tags = tg.concat('auto_ready'); }
  else if (!ok && inv.status === 'ready_to_pay') {
    const okOM = matchOk(inv, 'order', nm) && matchOk(inv, 'receipt', nm);
    if (tg.includes('auto_ready')) { to = 'draft'; tags = tg.filter((t) => t !== 'auto_ready'); }
    else if (!okOM) to = 'approved'; // schválený doklad bez objednávky/příjemky
  }
  if (!to) return inv.status;
  await prisma.invoice.update({ where: { id }, data: { status: to, tags } });
  logAudit({ action: 'update', entity: 'invoice', entity_id: id, description: inv.invoice_number + ': ' + (to === 'ready_to_pay' ? 'zkontrolováno (údaje + objednávka + příjemka) → k platbě' : 'kontrola zrušena → ' + to), changes: { checked_status: { from: inv.status, to } }, user }).catch(() => {});
  return to;
}

// Jednorázově po startu: doklady, které už jsou zkontrolované a mají objednávku + příjemku, posunout na „k platbě".
setTimeout(async () => {
  try {
    const rows = await prisma.invoice.findMany({ where: { direction: 'ap', status: { in: CHECK_READY_FROM }, tags: { has: 'ocr_checked' } }, select: { id: true }, take: 2000 });
    const sets = await noMatchSets(); let n = 0;
    for (const r of rows) { const st = await syncCheckedStatus(r.id, null, sets).catch(() => null); if (st === 'ready_to_pay') n++; }
    if (n) console.log('[accounting] zkontrolované doklady posunuty k platbě:', n);
  } catch (e) { console.warn('[accounting] backfill k platbě:', e.message); }
}, 45000);

const MANUAL_MATCH_DEFAULT_PEOPLE = ['Radomír Bečka', 'Lucie Makalušová', 'Lucie Makalousová'];
const normName = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
async function canManualMatch(user) {
  if (!user) return false;
  if (user.isSuperAdmin || user.role === 'admin') return true;
  let list = MANUAL_MATCH_DEFAULT_PEOPLE;
  try { const s = await require('../services/settings').getSetting('accounting.manual_match_people', { type: 'json', defaultValue: null }); if (Array.isArray(s) && s.length) list = MANUAL_MATCH_DEFAULT_PEOPLE.concat(s); } catch (e) { /* výchozí */ }
  const allowed = list.map(normName);
  const p = user.person || {};
  const names = [
    p.first_name && p.last_name ? p.first_name + ' ' + p.last_name : null,
    p.first_name && p.last_name ? p.last_name + ' ' + p.first_name : null,
    user.displayName,
  ].filter(Boolean).map(normName);
  return names.some((n) => allowed.includes(n));
}
function userLabel(user) {
  const p = (user && user.person) || {};
  return ((p.first_name && p.last_name) ? p.first_name + ' ' + p.last_name : (user && (user.displayName || user.username))) || 'neznámý';
}

// GET /api/accounting/invoices/:id/manual-match/history?field=order|receipt — historie změn zaškrtávátka (z audit logu)
router.get('/invoices/:id/manual-match/history', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const field = req.query.field === 'receipt' ? 'receipt' : 'order';
    const word = field === 'order' ? 'objednávka' : 'příjemka';
    const rows = await prisma.auditLog.findMany({
      where: { entity: 'invoice', entity_id: id, description: { contains: 'ručně' } },
      orderBy: { timestamp: 'desc' },
      take: 50,
      select: { timestamp: true, user_display: true, user_name: true, description: true, changes: true },
    });
    const out = rows.map((r) => {
      const mm = r.changes && r.changes.manual_match;
      const f = mm ? mm.field : (r.description.includes(word) ? field : null);
      if (f !== field) return null;
      const checked = mm ? !!mm.checked : r.description.includes('potvrzena');
      return { at: r.timestamp, by: (mm && mm.by) || r.user_display || r.user_name || 'neznámý', checked, status_to: mm ? mm.status_to : null };
    }).filter(Boolean);
    res.json(out);
  } catch (err) { next(err); }
});

router.post('/invoices/:id/manual-match', async (req, res, next) => {
  try {
    if (!(await canManualMatch(req.user))) return res.status(403).json({ error: 'Ruční potvrzení objednávky/příjemky smí jen admin, Radomír Bečka a Lucie Makalousová' });
    const id = parseInt(req.params.id, 10);
    const field = req.body?.field;
    if (!['order', 'receipt'].includes(field)) return res.status(400).json({ error: 'field musí být order nebo receipt' });
    const checked = req.body?.checked !== false;
    const tag = field === 'order' ? 'manual_order' : 'manual_receipt';
    const invoice = await prisma.invoice.findUnique({ where: { id }, select: { id: true, tags: true, status: true, direction: true, invoice_number: true, order_id: true, warehouse_document_id: true, company_id: true } });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (['paid', 'cancelled', 'payment_queued', 'qr_pending'].includes(invoice.status)) return res.status(400).json({ error: 'U faktury v tomto stavu už nelze měnit' });
    const tags = (invoice.tags || []).filter(t => t !== tag);
    if (checked) tags.push(tag);
    const nmSets = await noMatchSets();
    const hasOrder = matchOk(Object.assign({}, invoice, { tags }), 'order', nmSets);
    const hasReceipt = matchOk(Object.assign({}, invoice, { tags }), 'receipt', nmSets);
    const data = { tags };
    // Kdo a kdy — při zaškrtnutí i odškrtnutí (poslední změna)
    if (field === 'order') { data.manual_order_at = new Date(); data.manual_order_by = (checked ? '' : 'zrušil ') + userLabel(req.user); }
    else { data.manual_receipt_at = new Date(); data.manual_receipt_by = (checked ? '' : 'zrušil ') + userLabel(req.user); }
    if (invoice.direction === 'ap' && invoice.status === 'approved' && hasOrder && hasReceipt) data.status = 'ready_to_pay';
    if (invoice.status === 'ready_to_pay' && !(hasOrder && hasReceipt)) data.status = (invoice.tags || []).includes('auto_ready') ? 'draft' : 'approved';
    let updated = await prisma.invoice.update({ where: { id }, data, select: { id: true, tags: true, status: true, manual_order_at: true, manual_order_by: true, manual_receipt_at: true, manual_receipt_by: true } });
    const st2 = await syncCheckedStatus(id, req.user, nmSets).catch(() => null);
    if (st2 && st2 !== updated.status) updated = Object.assign({}, updated, { status: st2 });
    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: `${invoice.invoice_number}: ručně ${checked ? 'potvrzena' : 'zrušena'} ${field === 'order' ? 'objednávka' : 'příjemka'}${data.status ? ' → ' + data.status : ''}`,
      changes: { manual_match: { field, checked, by: userLabel(req.user), status_to: data.status || null } },
      user: req.user,
    }).catch(() => {});
    res.json({ ...updated, has_order: hasOrder, has_receipt: hasReceipt });
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/match-na { field:'receipt'|'order', scope:'invoice'|'supplier', on:bool }
// Označí, že se u dokladu (nebo u všech dokladů dodavatele) příjemka / objednávka NEVEDE. Přepočítá approved ↔ ready_to_pay.
router.post('/invoices/:id/match-na', async (req, res, next) => {
  try {
    if (!(await canManualMatch(req.user))) return res.status(403).json({ error: 'Měnit smí jen admin, Radomír Bečka a Lucie Makalousová' });
    const id = parseInt(req.params.id, 10);
    const b = req.body || {}; const field = b.field === 'order' ? 'order' : 'receipt'; const scope = b.scope === 'supplier' ? 'supplier' : 'invoice'; const on = b.on !== false;
    const inv = await prisma.invoice.findUnique({ where: { id }, select: { id: true, tags: true, invoice_number: true, company_id: true, company: { select: { name: true } } } });
    if (!inv) return res.status(404).json({ error: 'Faktura nenalezena' });
    const { getSetting, setSetting } = require('../services/settings');
    let affected = [id];
    if (scope === 'supplier') {
      if (!inv.company_id) return res.status(400).json({ error: 'Doklad nemá dodavatele' });
      const cur = (await getSetting(NO_MATCH_KEY, { type: 'json', defaultValue: null }).catch(() => null)) || {};
      const list = new Set((cur[field] || []).map(Number));
      if (on) list.add(Number(inv.company_id)); else list.delete(Number(inv.company_id));
      cur[field] = Array.from(list);
      await setSetting(NO_MATCH_KEY, cur, { type: 'json', description: 'Účetní doklady — dodavatelé, u kterých se nevede příjemka / objednávka', scope: 'accounting', userId: req.user && req.user.id });
      // Při vypnutí na úrovni dodavatele zrušit i případné „jen tento doklad" — ať se vrátí do běžné kontroly
      const open = await prisma.invoice.findMany({ where: { company_id: inv.company_id, direction: 'ap', status: { in: ['approved', 'ready_to_pay'] } }, select: { id: true } });
      affected = open.map((x) => x.id);
    } else {
      const tag = field === 'order' ? 'no_order' : 'no_receipt';
      const tags = (inv.tags || []).filter((t) => t !== tag); if (on) tags.push(tag);
      await prisma.invoice.update({ where: { id }, data: { tags } });
    }
    // přepočet stavu k platbě
    const sets = await noMatchSets();
    if (scope === 'supplier') { const more = await prisma.invoice.findMany({ where: { company_id: inv.company_id, direction: 'ap', status: { in: CHECK_READY_FROM }, tags: { has: 'ocr_checked' } }, select: { id: true } }); affected = Array.from(new Set(affected.concat(more.map((x) => x.id)))); }
    const rows = await prisma.invoice.findMany({ where: { id: { in: affected } }, select: { id: true, tags: true, status: true, direction: true, order_id: true, warehouse_document_id: true, company_id: true } });
    for (const r of rows) {
      const ok = matchOk(r, 'order', sets) && matchOk(r, 'receipt', sets);
      if (r.direction === 'ap' && r.status === 'approved' && ok) await prisma.invoice.update({ where: { id: r.id }, data: { status: 'ready_to_pay' } });
      else if (r.status === 'ready_to_pay' && !ok && !(r.tags || []).includes('auto_ready')) await prisma.invoice.update({ where: { id: r.id }, data: { status: 'approved' } });
      await syncCheckedStatus(r.id, req.user, sets).catch(() => null);
    }
    const what = field === 'order' ? 'objednávka' : 'příjemka';
    logAudit({ action: 'update', entity: 'invoice', entity_id: id, description: inv.invoice_number + ': ' + what + ' ' + (on ? 'se nevede' : 'se zase vyžaduje') + (scope === 'supplier' ? ' — u všech dokladů dodavatele ' + ((inv.company && inv.company.name) || '') : ''), changes: { match_na: { field, scope, on, by: userLabel(req.user) } }, user: req.user }).catch(() => {});
    res.json({ ok: true, field, scope, on, affected: affected.length });
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/send-pay-request — pošle Tomášovi / Janovi Holému e-mail s odkazem na QR platbu dokladu
// Body: { recipients: ['tomas'|'jan', …] }
const PAY_REQUEST_PEOPLE = { tomas: { email: 'tomas.holy@bestseries.cz', name: 'Tomáš Holý' }, jan: { email: 'jan.holy@bestseries.cz', name: 'Jan Holý' } };
router.post('/invoices/:id/send-pay-request', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const keys = (Array.isArray(req.body?.recipients) ? req.body.recipients : []).filter((k) => PAY_REQUEST_PEOPLE[k]);
    if (!keys.length) return res.status(400).json({ error: 'Vyber příjemce (Tomáš / Jan).' });
    const inv = await prisma.invoice.findUnique({ where: { id }, include: { company: { select: { id: true, name: true } } } });
    if (!inv) return res.status(404).json({ error: 'Doklad nenalezen' });
    if (inv.direction !== 'ap') return res.status(400).json({ error: 'Jen pro přijaté doklady' });
    const qrSvc = require('../services/accounting/invoice-qr');
    if (qrSvc.BLOCKED[inv.status]) return res.status(400).json({ error: qrSvc.BLOCKED[inv.status] });
    const remaining = Math.round((Number(inv.total) - Number(inv.paid_amount || 0)) * 100) / 100;
    if (remaining <= 0.009) return res.status(400).json({ error: 'Na dokladu není co doplácet' });
    if (!inv.partner_bank_account && !inv.partner_iban) return res.status(400).json({ error: 'Doklad nemá účet příjemce' });
    const v = await verifyAccount({ companyId: inv.company_id, partnerBankAccount: inv.partner_bank_account, partnerIban: inv.partner_iban });
    if (v.needs_physical) return res.status(400).json({ error: 'Bankovní účet příjemce není ověřený — nejdřív ho ověř („🔐 Fyzicky ověřit účet" v detailu dokladu).' });

    const { getAppUrl, getShareBaseUrl } = require('../services/share-url');
    const link = (getAppUrl() || getShareBaseUrl()) + '/platba-qr/' + qrSvc.makeToken(inv.id);
    const fmt = (n) => Number(n).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const due = inv.date_due ? new Date(inv.date_due).toLocaleDateString('cs-CZ') : '—';
    const body = `Doklad ke kontrole a úhradě:\n\n` +
      `Dodavatel: ${inv.company?.name || '—'}\n` +
      `Doklad: ${inv.external_number || inv.invoice_number} (${inv.invoice_number})\n` +
      `K úhradě: ${fmt(remaining)} ${inv.currency}\n` +
      `Splatnost: ${due}\n` +
      `Variabilní symbol: ${inv.variable_symbol || '—'}\n\n` +
      `Odkazem níže si vygeneruješ QR kód pro platbu v bankovní aplikaci. Po vygenerování QR kódu se doklad v HolyOS označí jako „platí se přes QR" ` +
      `a přestane se nabízet k platbě; jako zaplacený se potvrdí až po nalezení platby ve výpisu.\n\nOdeslal: ${userLabel(req.user)}`;
    // Primárně push do Velína (+ záznam v historii notifikací s odkazem); e-mail jen jako záloha, když příjemce nemá Velín na zařízení
    const token = link.split('/').pop();
    const from = process.env.PURCHASE_MAIL_FROM || process.env.GRAPH_DEFAULT_FROM || process.env.INVOICE_IMAP_USER || undefined;
    const { notifyPerson } = require('../services/push/expo-push');
    const { createNotification } = require('./notifications.routes');
    const nrm = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    const holys = await prisma.person.findMany({ where: { active: true, last_name: { in: ['Holý', 'Holy'], mode: 'insensitive' } }, select: { id: true, user_id: true, first_name: true } });
    const title = `💳 Zaplatit: ${inv.company?.name || ''} — ${fmt(remaining)} ${inv.currency}`;
    const pushBody = `${inv.external_number || inv.invoice_number} · splatnost ${due}${inv.variable_symbol ? ' · VS ' + inv.variable_symbol : ''}`;
    const sent = [], failed = [];
    for (const k of keys) {
      const p = PAY_REQUEST_PEOPLE[k];
      const person = holys.find((h) => nrm(h.first_name) === nrm(p.name.split(' ')[0]));
      let viaVelin = false;
      if (person) {
        try {
          const tickets = await notifyPerson(prisma, person.id, { title, body: pushBody, data: { type: 'pay_request', token, invoice_id: inv.id, link }, sound: 'default', bypassQuiet: true });
          viaVelin = Array.isArray(tickets) && tickets.length > 0;
        } catch (e) { console.warn('[pay-request] push:', e.message); }
        if (person.user_id) createNotification({ userId: person.user_id, type: 'system', title, body: pushBody, link }).catch(() => {});
      }
      if (viaVelin) { sent.push(p.name + ' (Velín)'); continue; }
      const r = await sendMail({ from, fromName: 'HolyOS', to: p.email, subject: title.replace('💳 ', ''), preheader: 'QR platba dokladu', body, link, linkLabel: 'Vygenerovat QR platbu' });
      if (r && r.sent) sent.push(p.name + ' (e-mail — Velín není aktivní)'); else failed.push(p.name + ': ' + ((r && (r.error || r.skipped)) || 'neodesláno'));
    }
    logAudit({ action: 'update', entity: 'invoice', entity_id: id, description: `${inv.invoice_number}: odeslána žádost o zaplacení (QR) → ${sent.join(', ') || '—'}`, changes: { pay_request: { by: userLabel(req.user), sent, failed } }, user: req.user }).catch(() => {});
    if (!sent.length) return res.status(502).json({ error: 'Žádost se nepodařilo doručit: ' + failed.join('; ') });
    res.json({ sent, failed });
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/qr-cancel — zrušit stav „platí se přes QR" (QR se nakonec nezaplatilo) → vrátí původní stav
router.post('/invoices/:id/qr-cancel', async (req, res, next) => {
  try {
    if (!(req.user && (req.user.role === 'admin' || req.user.isSuperAdmin))) return res.status(403).json({ error: 'Zrušit stav QR smí jen admin' });
    const id = parseInt(req.params.id, 10);
    const inv = await prisma.invoice.findUnique({ where: { id }, select: { id: true, status: true, tags: true, invoice_number: true } });
    if (!inv) return res.status(404).json({ error: 'Doklad nenalezen' });
    if (inv.status !== 'qr_pending') return res.status(400).json({ error: 'Doklad není ve stavu „platí se přes QR"' });
    const prevTag = (inv.tags || []).find((t) => String(t).startsWith('qr_prev:'));
    let prev = prevTag ? String(prevTag).slice(8) : 'approved';
    if (!prev || ['qr_pending', 'paid', 'payment_queued'].includes(prev)) prev = 'approved';
    const tags = (inv.tags || []).filter((t) => !String(t).startsWith('qr_prev:'));
    await prisma.invoice.update({ where: { id }, data: { status: prev, tags } });
    logAudit({ action: 'update', entity: 'invoice', entity_id: id, description: `${inv.invoice_number}: zrušeno „platí se přes QR" → ${prev}`, user: req.user }).catch(() => {});
    res.json({ id, status: prev });
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/mark-paid — admin: ruční označení faktury jako zaplacené (mimo výpisy)
// Body: { date?: 'YYYY-MM-DD', method?: 'bank_transfer'|'cash'|'card'|'barter', note?: string }
router.post('/invoices/:id/mark-paid', async (req, res, next) => {
  try {
    if (!(req.user && (req.user.role === 'admin' || req.user.isSuperAdmin))) {
      return res.status(403).json({ error: 'Ruční označení jako zaplaceno smí jen admin' });
    }
    const id = parseInt(req.params.id, 10);
    const invoice = await prisma.invoice.findUnique({ where: { id }, include: { company: { select: { name: true } } } });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (['paid', 'cancelled', 'written_off', 'archived'].includes(invoice.status)) {
      return res.status(400).json({ error: 'Faktura je už ve stavu, který nelze označit jako zaplacená (' + invoice.status + ')' });
    }
    if (invoice.status === 'payment_queued') {
      return res.status(400).json({ error: 'Faktura je v platebním příkazu — nejdřív ji z dávky odeber, jinak hrozí dvojí platba' });
    }
    const total = Number(invoice.total);
    const remaining = Math.round((total - Number(invoice.paid_amount || 0)) * 100) / 100;
    if (total <= 0) {
      // Nulový / záporný doklad (dobropis, nepřečtená částka): žádný pohyb peněz → jen uzavřít stav bez vytvoření platby
      const closed = await prisma.invoice.update({ where: { id }, data: { paid_amount: total, status: 'paid' }, select: { id: true, status: true, paid_amount: true } });
      logAudit({
        action: 'update', entity: 'invoice', entity_id: id,
        description: `${invoice.invoice_number}: ručně uzavřeno jako zaplaceno (částka ${total} ${invoice.currency}, bez platby)`,
        changes: { manual_paid: { by: userLabel(req.user), amount: total, status_from: invoice.status, no_payment: true } },
        user: req.user,
      }).catch(() => {});
      return res.json(closed);
    }
    if (remaining <= 0) {
      // Už plně uhrazeno platbami, jen stav nebyl přepnut → jen srovnat stav
      const fixed = await prisma.invoice.update({ where: { id }, data: { status: 'paid' }, select: { id: true, status: true, paid_amount: true } });
      logAudit({
        action: 'update', entity: 'invoice', entity_id: id,
        description: `${invoice.invoice_number}: stav srovnán na zaplaceno (částka už byla uhrazena)`,
        user: req.user,
      }).catch(() => {});
      return res.json(fixed);
    }

    const method = ['bank_transfer', 'cash', 'card', 'barter'].includes(req.body?.method) ? req.body.method : 'bank_transfer';
    const d = req.body?.date ? new Date(req.body.date) : new Date();
    const execDate = isNaN(d.getTime()) ? new Date() : d;
    const note = String(req.body?.note || '').slice(0, 120);
    const rate = invoice.currency === 'CZK' ? 1 : (Number(invoice.exchange_rate) || 1);
    const amountCzk = Math.round(remaining * rate * 100) / 100;

    const result = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          direction: invoice.direction === 'ap' ? 'out' : 'in',
          method,
          amount: remaining,
          currency: invoice.currency,
          amount_czk: amountCzk,
          partner_name: (invoice.company && invoice.company.name) || '—',
          variable_symbol: invoice.variable_symbol || null,
          message: ('Ručně: ' + (note || userLabel(req.user))).slice(0, 140),
          executed_date: execDate,
          status: 'executed',
        },
      });
      await tx.paymentAllocation.create({
        data: { payment_id: payment.id, invoice_id: id, amount: remaining, note: 'Ruční úhrada (' + userLabel(req.user) + ')' },
      });
      return tx.invoice.update({
        where: { id },
        data: { paid_amount: total, status: 'paid' },
        select: { id: true, status: true, paid_amount: true },
      });
    });
    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: `${invoice.invoice_number}: ručně označeno jako zaplaceno (${remaining} ${invoice.currency}, ${method})`,
      changes: { manual_paid: { by: userLabel(req.user), amount: remaining, method, status_from: invoice.status } },
      user: req.user,
    }).catch(() => {});
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/payment-note — „za co platím" (ruční úprava, nebo { regenerate:true } = znovu přes AI)
router.post('/invoices/:id/payment-note', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const svc = require('../services/accounting/payment-note');
    if (req.body?.regenerate) {
      await prisma.invoice.update({ where: { id }, data: { payment_note: null } });
      return res.json({ id, payment_note: await svc.ensurePaymentNote(id) });
    }
    const note = String(req.body?.note || '').replace(/\s+/g, ' ').trim().slice(0, 60) || null;
    const r = await prisma.invoice.update({ where: { id }, data: { payment_note: note }, select: { id: true, payment_note: true } });
    res.json(r);
  } catch (err) { next(err); }
});

// ─── „ZA CO PLATÍM" PODLE DODAVATELE (požadavek #149) ─────────────────────
// Pravidlo = pevný text u firmy (např. Tesco → „Potraviny"). Platí pro všechny
// její PŘIJATÉ doklady: existující se doplní hned, nové při vzniku poznámky
// (services/accounting/payment-note.js má pravidlo přednostně před AI).

// GET /api/accounting/payment-note-rules — seznam pravidel i s názvy firem
router.get('/payment-note-rules', async (req, res, next) => {
  try {
    const svc = require('../services/accounting/payment-note');
    const rules = await svc.getRules();
    const ids = Object.keys(rules).map((k) => parseInt(k, 10)).filter((n) => Number.isInteger(n) && n > 0);
    const companies = ids.length
      ? await prisma.company.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
      : [];
    const byId = new Map(companies.map((c) => [c.id, c.name]));
    res.json(ids.map((id) => ({ company_id: id, company_name: byId.get(id) || ('#' + id), note: rules[String(id)] })));
  } catch (err) { next(err); }
});

const paymentNoteRuleSchema = z.object({
  note: z.string().max(60).nullable().optional(),
  overwrite: z.boolean().optional(),
});

// PUT /api/accounting/payment-note-rules/:companyId — nastavit/zrušit pravidlo
// Tělo: { note: "Potraviny", overwrite?: false }. Prázdné note pravidlo smaže.
router.put('/payment-note-rules/:companyId', async (req, res, next) => {
  try {
    const companyId = parseInt(req.params.companyId, 10);
    if (!Number.isInteger(companyId) || companyId <= 0) return res.status(400).json({ error: 'Neplatné ID firmy.' });
    const parsed = paymentNoteRuleSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: 'Text smí mít nejvýš 60 znaků.' });

    const company = await prisma.company.findUnique({ where: { id: companyId }, select: { id: true, name: true } });
    if (!company) return res.status(404).json({ error: 'Firma nenalezena.' });

    const svc = require('../services/accounting/payment-note');
    const note = svc.normNote(parsed.data.note);
    await svc.setRule(companyId, note, req.user && req.user.id);
    const updated = note ? await svc.applyRuleToInvoices(companyId, note, { overwrite: !!parsed.data.overwrite }) : 0;

    await logAudit({
      action: 'update', entity: 'company', entity_id: companyId,
      description: note
        ? `„Za co platím" pro ${company.name}: ${note} (doplněno u ${updated} dokladů)`
        : `Zrušeno pravidlo „za co platím" pro ${company.name}`,
      changes: { payment_note_rule: { note, overwrite: !!parsed.data.overwrite, invoices_updated: updated } },
      user: req.user,
    }).catch(() => {});

    res.json({ company_id: companyId, company_name: company.name, note, invoices_updated: updated });
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/unmark-paid — admin: vrátit ručně zaplacený doklad zpět na „Rozpracovaný"
// Odebere jen RUČNÍ úhrady (ne spárované z výpisu ani z platebního příkazu). Zbylé bankovní platby zůstanou.
router.post('/invoices/:id/unmark-paid', async (req, res, next) => {
  try {
    if (!(req.user && (req.user.role === 'admin' || req.user.isSuperAdmin))) {
      return res.status(403).json({ error: 'Vrátit ruční úhradu smí jen admin' });
    }
    const id = parseInt(req.params.id, 10);
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: { allocations: { include: { payment: { select: { id: true, bank_transaction_id: true, batch_id: true, message: true, _count: { select: { allocations: true } } } } } } },
    });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (!['paid', 'partially_paid'].includes(invoice.status)) {
      return res.status(400).json({ error: 'Doklad není ve stavu Zaplaceno' });
    }
    const isManual = (a) => a.payment && !a.payment.bank_transaction_id && !a.payment.batch_id &&
      ((a.note || '').startsWith('Ruční úhrada') || (a.payment.message || '').startsWith('Ručně:'));
    const manual = invoice.allocations.filter(isManual);
    const total = Number(invoice.total);
    if (!manual.length && total > 0) {
      return res.status(400).json({ error: 'Doklad nemá ruční úhradu — je zaplacený platbou z výpisu. Tu odpoj v Banka → Platby.' });
    }
    const removed = manual.reduce((s, a) => s + Number(a.amount), 0);
    const newPaid = total <= 0 && !manual.length ? 0 : Math.max(0, Math.round((Number(invoice.paid_amount || 0) - removed) * 100) / 100);
    const newStatus = newPaid > 0.009 ? (newPaid + 0.01 >= total ? 'paid' : 'partially_paid') : 'draft';
    const result = await prisma.$transaction(async (tx) => {
      for (const a of manual) {
        await tx.paymentAllocation.delete({ where: { id: a.id } });
        if (a.payment._count.allocations <= 1) await tx.payment.delete({ where: { id: a.payment.id } });
      }
      return tx.invoice.update({ where: { id }, data: { paid_amount: newPaid, status: newStatus }, select: { id: true, status: true, paid_amount: true } });
    });
    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: `${invoice.invoice_number}: ruční úhrada vrácena (${removed} ${invoice.currency}) → ${newStatus}`,
      changes: { manual_paid_undo: { by: userLabel(req.user), amount: removed, status_from: invoice.status, status_to: newStatus } },
      user: req.user,
    }).catch(() => {});
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/mark-checked — vizuální kontrola přepsaných údajů proti originálu
// Body: { checked: true|false }. Ukládá se jako tag `ocr_checked` (bez migrace) + shodí needs_human_review.
router.post('/invoices/:id/mark-checked', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const checked = req.body?.checked !== false;
    const invoice = await prisma.invoice.findUnique({ where: { id }, select: { id: true, tags: true, invoice_number: true } });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    const tags = (invoice.tags || []).filter(t => t !== 'ocr_checked');
    if (checked) tags.push('ocr_checked');
    const updated = await prisma.invoice.update({
      where: { id },
      data: { tags, ...(checked ? { needs_human_review: false } : {}) },
      select: { id: true, tags: true, needs_human_review: true, status: true },
    });
    const st = await syncCheckedStatus(id, req.user).catch(() => null);
    if (st) updated.status = st;
    logAudit({
      action: 'update', entity: 'invoice', entity_id: id,
      description: checked
        ? `Údaje faktury ${invoice.invoice_number} zkontrolovány proti originálu`
        : `Zrušena kontrola údajů faktury ${invoice.invoice_number}`,
      user: req.user,
    }).catch(() => {});
    res.json(updated);
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// E-MAIL INGEST — seznam, ruční spuštění, reprocess
// ────────────────────────────────────────────────────────────────────────────

const emailWorker = require('../services/email-ingest-worker');
const { fetchNew, runPipelineAndFinalize } = require('../services/email-ingest');
const { runPipeline } = require('../services/ocr/pipeline');

// GET /api/accounting/email — stav workeru + poslední běh
router.get('/email/status', async (req, res, next) => {
  try {
    res.json(emailWorker.status());
  } catch (err) { next(err); }
});

// POST /api/accounting/email/fetch-now — ruční pull
router.post('/email/fetch-now', async (req, res, next) => {
  try {
    const result = await emailWorker.triggerNow();
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/accounting/email/ingests — seznam příchozích mailů
// Query parameters:
//   ?status=...   konkrétní status (přesný match)
//   ?group=active | duplicate | archive | all  (skupina statusů)
//
// Skupiny:
//   active    — vyžadují akci (received, parsing, extracting, awaiting_review, unreadable)
//   duplicate — duplikáty existujících faktur
//   archive   — zpracované e-maily, kde Invoice vznikly (linked_to_invoice, processed)
//   all       — všechno (default pokud nic nezadáno)
const ACTIVE_STATUSES = ['received', 'parsing', 'extracting', 'awaiting_review', 'unreadable'];
const ARCHIVE_STATUSES = ['linked_to_invoice', 'processed', 'archived', 'ignored'];
const DUPLICATE_STATUSES = ['duplicate'];

router.get('/email/ingests', async (req, res, next) => {
  try {
    const { status, group, limit = '100' } = req.query;
    const where = {};
    if (status) {
      where.status = status;
    } else if (group === 'active') {
      where.status = { in: ACTIVE_STATUSES };
    } else if (group === 'archive') {
      where.status = { in: ARCHIVE_STATUSES };
    } else if (group === 'duplicate') {
      where.status = { in: DUPLICATE_STATUSES };
    }
    const ingests = await prisma.emailIngest.findMany({
      where,
      include: {
        attachments: { select: { id: true, filename: true, size_bytes: true, is_invoice_candidate: true, sha256: true } },
        invoices: { select: { id: true, invoice_number: true, total: true, currency: true, status: true, needs_human_review: true } },
      },
      orderBy: { received_at: 'desc' },
      take: Math.min(parseInt(limit, 10) || 100, 500),
    });
    // Původní odesílatel: u přeposlaných e-mailů (FW:) je from_email přeposílající schránka,
    // skutečný odesílatel je v hlavičce „Od:/From:" uvnitř textu zprávy.
    const stripTags = (h) => String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const ownAddr = (e) => String(e || '').toLowerCase();
    const parseOriginalSender = (ing) => {
      const txt = ing.body_text || stripTags(ing.body_html);
      if (!txt) return null;
      const re = /^[\s>*_]*(?:From|Od|Odesílatel)\s*:\s*(.+)$/gim;
      let m;
      while ((m = re.exec(txt.slice(0, 20000)))) {
        const line = m[1].replace(/\*+/g, '').trim();
        const em = /([A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(line);
        if (!em) continue;
        if (ownAddr(em[1]) === ownAddr(ing.from_email)) continue;
        const name = line.replace(/[<\[(]?\s*(mailto:)?[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\s*[>\])]?/g, '').replace(/["']/g, '').replace(/\s+/g, ' ').trim();
        return { email: em[1], name: name || null };
      }
      return null;
    };
    // Skutečná cena OCR: součet tokenů z uložených průchodů × ceník modelu (USD/MTok vstup, výstup) × kurz
    const PRICES = {
      'claude-fable-5-1': [10, 50], 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5],
      'claude-opus-4-6': [5, 25], 'claude-sonnet-4-6': [3, 15], 'claude-haiku-4-5-20251001': [1, 5],
    };
    const usdCzk = Number(process.env.USD_CZK) || 21.7;
    const costByIngest = {};
    if (ingests.length) {
      const usage = await prisma.ocrExtraction.groupBy({
        by: ['email_ingest_id', 'model_used'],
        where: { email_ingest_id: { in: ingests.map((i) => i.id) }, input_tokens: { not: null } },
        _sum: { input_tokens: true, output_tokens: true },
      });
      for (const u of usage) {
        const p = PRICES[u.model_used];
        if (!p) continue;
        const usd = ((u._sum.input_tokens || 0) * p[0] + (u._sum.output_tokens || 0) * p[1]) / 1e6;
        costByIngest[u.email_ingest_id] = (costByIngest[u.email_ingest_id] || 0) + usd * usdCzk;
      }
    }
    res.json(ingests.map((ing) => Object.assign({}, ing, {
      original_sender: parseOriginalSender(ing),
      ocr_cost_czk: costByIngest[ing.id] != null ? Math.round(costByIngest[ing.id] * 100) / 100 : null,
    })));
  } catch (err) { next(err); }
});

// GET /api/accounting/email/logs — audit log z e-mail ingestu a OCR pipeline
router.get('/email/logs', async (req, res, next) => {
  try {
    const { limit = '200' } = req.query;
    const logs = await prisma.auditLog.findMany({
      where: {
        OR: [
          { entity: 'email_ingest' },
          { entity: 'ocr_pipeline' },
          { entity: 'invoice', action: 'create', description: { contains: 'email' } },
        ],
      },
      orderBy: { timestamp: 'desc' },
      take: Math.min(parseInt(limit, 10) || 200, 500),
    });
    res.json(logs);
  } catch (err) { next(err); }
});

// ── Denní statistika e-mailového příjmu dokladů + log problémů + AI návrh pravidel ──
const INGEST_RULES_KEY = 'accounting.email_ingest.rules';
const INGEST_AI_KEY = 'accounting.email_ingest.ai_last';
function ingestBucket(st) {
  if (st === 'linked_to_invoice' || st === 'processed') return 'ok';
  if (st === 'duplicate') return 'duplicate';
  if (st === 'awaiting_review') return 'review';
  if (st === 'unreadable') return 'unreadable';
  if (st === 'ignored' || st === 'spam') return 'ignored';
  if (st === 'archived') return 'archived';
  return 'pending'; // received / parsing / extracting
}
function ingestReason(i) {
  return i.sender_notify_reason || i.note || ({ unreadable: 'Doklad se nepodařilo přečíst', awaiting_review: 'Čeká na ruční ověření', duplicate: 'Duplikát existující faktury', ignored: 'Ignorováno pravidlem' }[i.status]) || '';
}
function dayRange(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  const d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date();
  d.setHours(0, 0, 0, 0); const to = new Date(d); to.setDate(to.getDate() + 1);
  return { from: d, to };
}
const dayKey = (x) => { const d = new Date(x); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

// GET /api/accounting/email/daily-stats?date=YYYY-MM-DD — jednodenní statistika + log problémových e-mailů + trend 14 dní
router.get('/email/daily-stats', async (req, res, next) => {
  try {
    const { from, to } = dayRange(req.query.date);
    const rows = await prisma.emailIngest.findMany({
      where: { received_at: { gte: from, lt: to } },
      select: { id: true, received_at: true, from_email: true, from_name: true, subject: true, status: true, note: true, sender_notify_reason: true, confidence: true,
        attachments: { select: { filename: true, content_type: true, is_invoice_candidate: true, source: true } },
        invoices: { select: { id: true, invoice_number: true } } },
      orderBy: { received_at: 'desc' },
    });
    const k = { emails: rows.length, ok: 0, duplicate: 0, review: 0, unreadable: 0, ignored: 0, archived: 0, pending: 0, documents: 0, with_attachment: 0 };
    rows.forEach((r) => { k[ingestBucket(r.status)]++; k.documents += r.invoices.length; if (r.attachments.some((a) => a.is_invoice_candidate)) k.with_attachment++; });
    const handled = k.ok + k.duplicate + k.ignored + k.archived;
    k.success_rate = rows.length ? Math.round(handled / rows.length * 100) : null;
    const log = rows.map((r) => ({
      id: r.id, received_at: r.received_at, from: r.from_email, from_name: r.from_name, subject: r.subject, status: r.status, bucket: ingestBucket(r.status),
      reason: ingestReason(r), confidence: r.confidence != null ? Number(r.confidence) : null,
      attachments: r.attachments.map((a) => ({ name: a.filename, type: a.content_type, candidate: a.is_invoice_candidate, source: a.source })),
      invoices: r.invoices,
    }));
    // trend 14 dní do vybraného dne
    const tFrom = new Date(from); tFrom.setDate(tFrom.getDate() - 13);
    const tr = await prisma.emailIngest.findMany({ where: { received_at: { gte: tFrom, lt: to } }, select: { received_at: true, status: true } });
    const trend = {}; for (let i = 0; i < 14; i++) { const d = new Date(tFrom); d.setDate(tFrom.getDate() + i); trend[dayKey(d)] = { date: dayKey(d), emails: 0, ok: 0, problem: 0 }; }
    tr.forEach((r) => { const o = trend[dayKey(r.received_at)]; if (!o) return; o.emails++; const b = ingestBucket(r.status); if (b === 'ok' || b === 'duplicate' || b === 'ignored' || b === 'archived') o.ok++; else if (b !== 'pending') o.problem++; });
    const worker = (() => { try { return emailWorker.status(); } catch (e) { return null; } })();
    res.json({ date: dayKey(from), kpi: k, log, trend: Object.values(trend), worker });
  } catch (err) { next(err); }
});

// GET/PUT /api/accounting/email/ingest-rules — pravidla příjmu (ignorovaní odesílatelé / klíčová slova v předmětu)
router.get('/email/ingest-rules', async (req, res, next) => {
  try {
    const rules = (await getSetting(INGEST_RULES_KEY, { type: 'json', defaultValue: {} })) || {};
    const ai = (await getSetting(INGEST_AI_KEY, { type: 'json', defaultValue: null })) || null;
    res.json({ rules: { ignore_senders: rules.ignore_senders || [], ignore_subject_keywords: rules.ignore_subject_keywords || [] }, ai_last: ai });
  } catch (err) { next(err); }
});
router.put('/email/ingest-rules', async (req, res, next) => {
  try {
    const clean = (a) => [...new Set((Array.isArray(a) ? a : []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))].slice(0, 300);
    const v = { ignore_senders: clean(req.body && req.body.ignore_senders), ignore_subject_keywords: clean(req.body && req.body.ignore_subject_keywords), updated_at: new Date().toISOString() };
    await setSetting(INGEST_RULES_KEY, v, { type: 'json', description: 'Účetní doklady – pravidla příjmu faktur e-mailem (ignorovat odesílatele / předměty)', scope: 'accounting', userId: req.user && req.user.id });
    await logAudit({ action: 'update', entity: 'email_ingest', entity_id: 0, description: `Pravidla příjmu e-mailů: ${v.ignore_senders.length} ignorovaných odesílatelů, ${v.ignore_subject_keywords.length} klíčových slov`, user: req.user }).catch(() => {});
    res.json({ ok: true, rules: v });
  } catch (err) { next(err); }
});

// POST /api/accounting/email/ai-analyze { days } — AI rozbor problémových e-mailů → návrh nastavení
router.post('/email/ai-analyze', async (req, res, next) => {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY; if (!apiKey) return res.status(400).json({ error: 'ANTHROPIC_API_KEY není nastavený' });
    const days = Math.min(Math.max(parseInt((req.body && req.body.days) || 14, 10) || 14, 1), 90);
    const since = new Date(); since.setHours(0, 0, 0, 0); since.setDate(since.getDate() - days + 1);
    const all = await prisma.emailIngest.findMany({
      where: { received_at: { gte: since } },
      select: { id: true, received_at: true, from_email: true, subject: true, status: true, note: true, sender_notify_reason: true, body_text: true, body_html: true,
        attachments: { select: { filename: true, content_type: true, is_invoice_candidate: true, source: true } } },
      orderBy: { received_at: 'desc' }, take: 2000,
    });
    const problems = all.filter((r) => ['unreadable', 'review', 'pending'].includes(ingestBucket(r.status)));
    if (!problems.length) return res.json({ ok: true, empty: true, summary: 'Za ' + days + ' dní žádné problémové e-maily – není co navrhovat.' });
    const strip = (h) => String(h || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    const sample = problems.slice(0, 80).map((r) => ({
      od: r.from_email, predmet: String(r.subject || '').slice(0, 160), stav: r.status, duvod: ingestReason(r).slice(0, 200),
      prilohy: r.attachments.map((a) => a.filename + ' [' + a.content_type + (a.is_invoice_candidate ? ', kandidát' : '') + (a.source === 'link_download' ? ', z odkazu' : '') + ']').slice(0, 6),
      text: strip(r.body_text || r.body_html).slice(0, 350),
    }));
    const rules = (await getSetting(INGEST_RULES_KEY, { type: 'json', defaultValue: {} })) || {};
    const cnt = {}; all.forEach((r) => { const b = ingestBucket(r.status); cnt[b] = (cnt[b] || 0) + 1; });
    const prompt = 'Jsi expert na automatické zpracování přijatých faktur z e-mailové schránky (OCR) v české firmě Best Series s.r.o.\n' +
      'Systém HolyOS stahuje e-maily ze schránky pro faktury, hledá PDF/obrázkové přílohy a odkazy na faktury v těle, spustí OCR a vytvoří přijatou fakturu.\n' +
      'Za posledních ' + days + ' dní: ' + all.length + ' e-mailů, rozložení: ' + JSON.stringify(cnt) + ' (ok = vytvořena faktura, unreadable = nepodařilo se, review = čeká na ruční ověření, pending = rozpracováno).\n' +
      'Aktuální pravidla: ' + JSON.stringify({ ignore_senders: rules.ignore_senders || [], ignore_subject_keywords: rules.ignore_subject_keywords || [] }) + '\n' +
      'Log problémových e-mailů (JSON):\n' + JSON.stringify(sample) + '\n\n' +
      'Úkol: najdi opakující se příčiny, proč se doklady nepodařilo zpracovat, a navrhni nastavení. Rozliš:\n' +
      '- e-maily, které vůbec nejsou faktury (newslettery, notifikace, reklama, upomínky bez dokladu) → navrhni je ignorovat (adresa odesílatele nebo @doména, případně klíčové slovo v předmětu, malými písmeny),\n' +
      '- skutečné faktury, které selhaly (faktura jen v odkazu za přihlášením, nečitelný sken, faktura v těle e-mailu, ZIP, XML/ISDOC apod.) → doporuč konkrétní opatření (co nastavit u dodavatele, co doplnit do systému).\n' +
      'Do ignore pravidel NIKDY nedávej odesílatele, kteří posílají skutečné faktury.\n' +
      'Odpověz POUZE validním JSON bez markdownu ve tvaru:\n' +
      '{"summary":"2-4 věty česky","problems":[{"title":"krátký název","count":0,"senders":["..."],"cause":"příčina","fix":"konkrétní doporučení"}],' +
      '"rules":{"ignore_senders":["adresa nebo @domena"],"ignore_subject_keywords":["slovo"]},"other_suggestions":["doporučení pro nastavení / dodavatele / vývoj"]}';
    const Anthropic = require('@anthropic-ai/sdk'); const client = new Anthropic({ apiKey });
    const resp = await client.messages.create({ model: process.env.INGEST_AI_MODEL || 'claude-sonnet-4-6', max_tokens: 3000, messages: [{ role: 'user', content: prompt }] });
    const txt = (resp.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    let out; try { out = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1)); } catch (e) { out = { summary: txt.slice(0, 2000), problems: [], rules: {}, other_suggestions: [] }; }
    out.generated_at = new Date().toISOString(); out.days = days; out.analyzed = problems.length; out.total = all.length;
    await setSetting(INGEST_AI_KEY, out, { type: 'json', description: 'Účetní doklady – poslední AI rozbor příjmu e-mailů', scope: 'accounting', userId: req.user && req.user.id }).catch(() => {});
    res.json({ ok: true, ...out });
  } catch (err) { next(err); }
});

// POST /api/accounting/email/diagnose { ids?, group? } — AI agent: u každého nezpracovaného e-mailu zjistí PROČ se nezpracoval
// (tělo e-mailu, přílohy, výsledky a chyby OCR průchodů) a navrhne konkrétní opatření (ignorovat / znovu zpracovat / ručně / změna systému).
router.post('/email/diagnose', async (req, res, next) => {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY; if (!apiKey) return res.status(400).json({ error: 'ANTHROPIC_API_KEY není nastavený' });
    const body = req.body || {};
    const where = Array.isArray(body.ids) && body.ids.length
      ? { id: { in: body.ids.map(Number).filter(Boolean).slice(0, 60) } }
      : { status: { in: ['unreadable', 'awaiting_review', 'extracting', 'parsing', 'received'] } };
    const ingests = await prisma.emailIngest.findMany({
      where, orderBy: { received_at: 'desc' }, take: 40,
      include: {
        attachments: { select: { filename: true, content_type: true, size_bytes: true, is_invoice_candidate: true, source: true } },
        extractions: { orderBy: { pass_number: 'asc' }, select: { pass_type: true, model_used: true, confidence: true, warnings: true, errors: true, extracted_data: true } },
        invoices: { select: { invoice_number: true } },
      },
    });
    if (!ingests.length) return res.json({ ok: true, empty: true, summary: 'Žádné nezpracované e-maily.', items: [], improvements: [] });

    const strip = (h) => String(h || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
    const links = (h) => [...new Set((String(h || '').match(/https?:\/\/[^\s"'<>)]+/g) || []).filter((u) => !/unsubscribe|facebook|twitter|linkedin|instagram/i.test(u)))].slice(0, 6);
    const short = (v, n) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s ? s.slice(0, n) : null; };
    const evidence = ingests.map((i) => {
      const txt = strip(i.body_text || i.body_html);
      const hdr = (i.extractions || []).find((e) => e.pass_type === 'claude_vision_header');
      const hd = hdr && hdr.extracted_data ? hdr.extracted_data : null;
      return {
        id: i.id, stav: i.status, pokusu: i.attempts, jistota: i.confidence != null ? Number(i.confidence) : null,
        od: i.from_email, predmet: String(i.subject || '').slice(0, 200), poznamka: short(i.note || i.sender_notify_reason, 300),
        text_emailu: txt.slice(0, 900), odkazy_v_tele: links(i.body_html || i.body_text),
        prilohy: i.attachments.map((a) => ({ nazev: a.filename, typ: a.content_type, kb: a.size_bytes ? Math.round(a.size_bytes / 1024) : null, kandidat: a.is_invoice_candidate, zdroj: a.source })),
        ocr: (i.extractions || []).map((e) => ({ pruchod: e.pass_type, model: e.model_used, jistota: e.confidence != null ? Number(e.confidence) : null, varovani: short(e.warnings, 300), chyby: short(e.errors, 300) })).slice(0, 8),
        ocr_hlavicka: hd ? { druh: hd.document_kind, dodavatel: hd.supplier && hd.supplier.name, ico: hd.supplier && hd.supplier.ico, cislo: hd.external_number, celkem: hd.total, ucet: hd.partner_bank_account || hd.partner_iban, zpusob_platby: hd.payment_method } : null,
        vytvorene_faktury: i.invoices.map((x) => x.invoice_number),
      };
    });
    const rules = (await getSetting(INGEST_RULES_KEY, { type: 'json', defaultValue: {} })) || {};
    const { MODEL_OPUS } = require('../services/ocr/claude-vision');
    const Anthropic = require('@anthropic-ai/sdk'); const client = new Anthropic({ apiKey });
    const sys = 'Jsi senior inženýr zpracování přijatých faktur. HolyOS sleduje schránku invoice@ (do ní přeposílají faktury kolegové — předmět často „FW:“), z příloh/odkazů čte doklady pomocí Claude Vision OCR, ověřuje IČO v ARES, počítá DPH a zakládá přijatou fakturu. ' +
      'Pravidla systému: jen přijaté faktury; platba kartou = zaplaceno; hotově = zaplaceno; u převodu musí být číslo účtu; soupis faktur / potvrzení platby / upomínka NENÍ faktura; když je v e-mailu faktura i potvrzení, platí jen faktura; obrázky <10 kB jsou ignorovány (loga, podpisy). ' +
      'Odpovídáš výhradně validním JSON bez markdownu.';
    const items = [];
    const batchSize = 8;
    for (let b = 0; b < evidence.length; b += batchSize) {
      const part = evidence.slice(b, b + batchSize);
      const prompt = 'Pro každý e-mail níže urči PRAVOU příčinu, proč se nezpracoval (nebo proč skončil v ověření), opři se o konkrétní důkazy (tělo, přílohy, chyby a varování OCR, přečtená hlavička). Nehádej — když to z důkazů nelze poznat, řekni co chybí.\n' +
        'Kategorie (category): not_invoice (nejde o fakturu: notifikace, soupis, upomínka, potvrzení…), no_attachment (přeposlaný e-mail bez přílohy/odkazu, např. jen text), link_only (faktura jen odkazem / za přihlášením), image_junk (jen loga/podpisy), scan_unreadable (nečitelný sken), ocr_wrong (OCR přečetlo špatně — uveď co), missing_data (chybí číslo dokladu/účet/dodavatel), duplicate (už existuje), system_error (technická chyba pipeline), other.\n' +
        'Akce (action): ignore_sender (pravidlo ignorovat — jen když odesílatel NIKDY neposílá faktury; uveď ignore_value), reprocess (po opravě systému stačí znovu zpracovat), manual (zadat/ověřit ručně), ask_sender (požádat odesílatele o PDF), system_change (potřeba úprava systému — popiš v fix).\n' +
        'Aktuální ignore pravidla: ' + JSON.stringify({ ignore_senders: rules.ignore_senders || [], ignore_subject_keywords: rules.ignore_subject_keywords || [] }) + '\n' +
        'E-maily:\n' + JSON.stringify(part) + '\n\n' +
        'Vrať JSON: {"items":[{"id":0,"category":"...","cause":"1-2 věty česky, konkrétně","fix":"co přesně udělat, aby se příště zpracoval správně","action":"...","ignore_value":null,"confidence":0.0}],"improvements":[{"title":"...","detail":"konkrétní úprava systému (co a kde změnit)","priority":"high|medium|low","affected":0}]}';
      const resp = await client.messages.create({ model: process.env.INGEST_DIAG_MODEL || MODEL_OPUS, max_tokens: 6000, system: sys, messages: [{ role: 'user', content: prompt }] });
      const txt = (resp.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      try {
        const o = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
        (o.items || []).forEach((x) => items.push(x));
        (o.improvements || []).forEach((x) => { x._batch = b; (items.improvements = items.improvements || []).push(x); });
      } catch (e) { part.forEach((p) => items.push({ id: p.id, category: 'other', cause: 'AI vrátila nečitelnou odpověď — spusť diagnostiku znovu.', fix: '', action: 'manual', confidence: 0 })); }
    }
    // Souhrn souhrnných vylepšení: sloučit duplicity podle názvu
    const impMap = new Map();
    (items.improvements || []).forEach((x) => { const k = String(x.title || '').toLowerCase().trim(); if (!k) return; const e = impMap.get(k); if (e) e.affected = (Number(e.affected) || 0) + (Number(x.affected) || 0); else impMap.set(k, { title: x.title, detail: x.detail, priority: x.priority, affected: Number(x.affected) || 0 }); });
    const improvements = [...impMap.values()].sort((a, b) => ({ high: 0, medium: 1, low: 2 }[a.priority] ?? 3) - ({ high: 0, medium: 1, low: 2 }[b.priority] ?? 3));
    const catCount = {}; items.forEach((x) => { catCount[x.category] = (catCount[x.category] || 0) + 1; });
    const out = { ok: true, generated_at: new Date().toISOString(), analyzed: evidence.length, items: items.slice(), counts: catCount, improvements };
    await setSetting('accounting.email_ingest.diagnose_last', out, { type: 'json', description: 'Účetní doklady – poslední AI diagnostika nezpracovaných e-mailů', scope: 'accounting', userId: req.user && req.user.id }).catch(() => {});
    res.json(out);
  } catch (err) { next(err); }
});
router.get('/email/diagnose-last', async (req, res, next) => {
  try { res.json((await getSetting('accounting.email_ingest.diagnose_last', { type: 'json', defaultValue: null })) || null); } catch (err) { next(err); }
});

// GET /api/accounting/email/ingests/:id — detail s extrakcemi
router.get('/email/ingests/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const ingest = await prisma.emailIngest.findUnique({
      where: { id },
      include: {
        attachments: true,
        invoices: true,
        extractions: { orderBy: { pass_number: 'asc' } },
      },
    });
    if (!ingest) return res.status(404).json({ error: 'Email ingest nenalezen' });
    res.json(ingest);
  } catch (err) { next(err); }
});

// Stav hromadného reprocessu (v paměti serveru) — UI ho dotazuje a kreslí ukazatel průběhu
const reprocessBatch = { running: false, total: 0, done: 0, created: 0, duplicates: 0, failed: 0, current: null, started_at: null, finished_at: null };
router.get('/email/reprocess-status', (req, res) => { // mimo /email/ingests/:id, aby ho dynamická cesta nepřebila
  res.set('Cache-Control', 'no-store');
  const elapsed = reprocessBatch.started_at ? ((reprocessBatch.finished_at || Date.now()) - reprocessBatch.started_at) / 1000 : 0;
  const eta = reprocessBatch.running && reprocessBatch.done > 0 ? Math.round((elapsed / reprocessBatch.done) * (reprocessBatch.total - reprocessBatch.done)) : null;
  res.json(Object.assign({}, reprocessBatch, { elapsed_s: Math.round(elapsed), eta_s: eta }));
});

// POST /api/accounting/email/ingests/reprocess-all — hromadný reprocess
// Query: ?group=active|duplicate|archive  (default: active)
router.post('/email/ingests/reprocess-all', async (req, res, next) => {
  try {
    const { group = 'active' } = req.query;
    let where = {};
    if (group === 'active') where.status = { in: ACTIVE_STATUSES };
    else if (group === 'duplicate') where.status = { in: DUPLICATE_STATUSES };
    else if (group === 'archive') where.status = { in: ARCHIVE_STATUSES };
    else return res.status(400).json({ error: 'Neplatná skupina' });

    const ingests = await prisma.emailIngest.findMany({
      where,
      include: { attachments: { where: { is_invoice_candidate: true } } },
    });

    const eligible = ingests.filter(i => i.attachments.length > 0);

    // Už běží jiná dávka? Nespouštět druhou současně (stejné e-maily by se zpracovávaly dvakrát).
    if (reprocessBatch.running) return res.status(409).json({ error: 'Hromadný reprocess už běží (' + reprocessBatch.done + ' / ' + reprocessBatch.total + ').' });

    // Vrátíme hned a pipeline běží na pozadí (jinak by request timed out při více ingests)
    res.json({ ok: true, queued: eligible.length, total_in_group: ingests.length });

    // Background processing (fire-and-forget, errors jen do logu) + průběh pro UI (GET /email/ingests/reprocess-status)
    Object.assign(reprocessBatch, { running: true, total: eligible.length, done: 0, created: 0, duplicates: 0, failed: 0, current: null, started_at: Date.now(), finished_at: null });
    (async () => {
      // 3 e-maily paralelně (jinak 75 × desítky sekund trvá věčnost) + limit 4 min na e-mail, aby jeden zaseknutý nezablokoval dávku
      const queue = eligible.slice();
      const worker = async () => {
        for (let ingest = queue.shift(); ingest; ingest = queue.shift()) {
          reprocessBatch.current = (ingest.subject || '').slice(0, 80) || ('e-mail #' + ingest.id);
          let timer;
          try {
            await prisma.ocrExtraction.deleteMany({ where: { email_ingest_id: ingest.id } });
            await prisma.emailIngest.update({
              where: { id: ingest.id },
              data: { status: 'extracting', attempts: { increment: 1 }, sender_notify_reason: null, note: 'Hromadný reprocess' },
            });
            const r = await Promise.race([
              runPipelineAndFinalize(ingest, ingest.attachments, { notifyContext: null }),
              new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('Časový limit 4 min')), 240000); }),
            ]);
            if (r) { reprocessBatch.created += (r.invoices || []).length; reprocessBatch.duplicates += (r.skippedDuplicates || []).length; }
          } catch (e) {
            reprocessBatch.failed++;
            console.error(`[reprocess-all] Chyba u ingestu ${ingest.id}:`, e.message);
            try { await prisma.emailIngest.update({ where: { id: ingest.id }, data: { status: 'unreadable', note: 'Reprocess selhal: ' + e.message } }); } catch (_) { /* ignoruj */ }
          } finally { clearTimeout(timer); }
          reprocessBatch.done++;
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      Object.assign(reprocessBatch, { running: false, current: null, finished_at: Date.now() });
      console.log(`[reprocess-all] Dokončeno pro ${eligible.length} e-mailů ze skupiny "${group}".`);
    })().catch(() => { reprocessBatch.running = false; });
  } catch (err) { next(err); }
});

// POST /api/accounting/email/ingests/:id/reprocess — znovu spustit OCR + vytvořit Invoice
// Rozšíření: pokus o stažení faktury z URL v těle e-mailu (Nayax-style faktury jako odkaz).
router.post('/email/ingests/:id/reprocess', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const ingest = await prisma.emailIngest.findUnique({
      where: { id },
      include: { attachments: true },
    });
    if (!ingest) return res.status(404).json({ error: 'Email ingest nenalezen' });

    // Pokus o stažení faktury z URL v body (i když máme přílohy — můžou být logo/banner)
    const fsLink = require('fs');
    const pathLink = require('path');
    const cryptoLink = require('crypto');
    const STORAGE_LINK = process.env.STORAGE_DIR || pathLink.join(__dirname, '..', 'data', 'storage');
    const now = new Date();
    const targetDir = pathLink.join(STORAGE_LINK, 'invoices-incoming', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'));
    if (!fsLink.existsSync(targetDir)) fsLink.mkdirSync(targetDir, { recursive: true });

    const haystack = (ingest.body_html || '') + '\n' + (ingest.body_text || '');
    const urlRegex = /https?:\/\/[^\s"'<>)]+/gi;
    const seen = new Map();
    const linkFetch = require('../services/invoice-link-fetch');
    for (const m of haystack.matchAll(urlRegex)) {
      const u = linkFetch.normUrl(m[0]);
      // Vyloučit běžné non-invoice URL (analytics, social, unsubscribe)
      if (/google-analytics|googletagmanager|facebook\.com|twitter\.com|linkedin\.com|youtube\.com|unsubscribe|preferences|privacy-policy/i.test(u)) continue;
      let score = 0;
      if (/\.pdf(\?|$|#)/i.test(u)) score += 10;
      if (/invoice|faktur|attachment|download|stahnout|view.{0,5}doc|getfile|nayax|portal/i.test(u)) score += 5;
      if (/stripe\.com\/(i|invoice|receipts?)\//i.test(u)) score += 8; // Stripe faktura/účtenka (Anthropic, OpenAI…)
      // I score=0 přijmeme — content-type rozhodne při fetchi
      if (!seen.has(u)) seen.set(u, { url: u, score });
    }
    const links = linkFetch.preferInvoiceLinks([...seen.values()].sort((a, b) => b.score - a.score)).slice(0, 10);
    const existingUrls = new Set(ingest.attachments.filter(a => a.source_url).map(a => a.source_url));
    let newlyDownloaded = 0;

    for (const { url } of links) {
      if (existingUrls.has(url)) continue;
      try {
        // PDF/obrázek přímo, nebo HTML stránka (Stripe apod.), ze které se PDF dohledá
        const doc = await linkFetch.fetchInvoiceDocument(url);
        if (!doc) { console.warn(`[reprocess link] ${url} → žádný dokument (PDF/obrázek) nenalezen`); continue; }
        const buffer = doc.buffer;
        const ct = doc.contentType;
        const fname = doc.filename;
        const safeName = `${id}-${Date.now()}-${fname.replace(/[^\w\-\.\s]/g, '_').slice(0, 120)}`;
        const filePath = pathLink.join(targetDir, safeName);
        fsLink.writeFileSync(filePath, buffer);
        const sha256 = cryptoLink.createHash('sha256').update(buffer).digest('hex');
        await prisma.emailAttachment.create({
          data: {
            email_ingest_id: id, filename: fname, content_type: ct || 'application/pdf',
            size_bytes: buffer.length, file_path: filePath,
            source: 'link_download', source_url: url.slice(0, 1000), sha256, is_invoice_candidate: true,
          },
        });
        newlyDownloaded++;
        console.log(`[reprocess link] Stažena faktura z ${url} → ${fname} (${buffer.length} B)`);
      } catch (e) {
        console.warn(`[reprocess link] ${url} selhal: ${e.message}`);
      }
    }

    // Reload kandidátů (včetně právě stažených)
    const allCandidates = await prisma.emailAttachment.findMany({
      where: { email_ingest_id: id, is_invoice_candidate: true },
    });
    if (!allCandidates.length) {
      return res.status(400).json({ error: 'Žádný invoice kandidát ani po pokusu o stažení odkazů z těla e-mailu' });
    }

    // Smaž staré extrakce a uvolni starou vazbu na Invoice
    await prisma.ocrExtraction.deleteMany({ where: { email_ingest_id: id } });
    await prisma.emailIngest.update({
      where: { id },
      data: { status: 'extracting', attempts: { increment: 1 }, sender_notify_reason: null },
    });

    // Použijeme společnou pipeline + finalize logiku (vytvoří Invoice s duplicate prevention)
    const result = await runPipelineAndFinalize(ingest, allCandidates, { notifyContext: null });

    res.json({
      ok: true,
      created_invoices: result.invoices.map(i => ({ id: i.id, invoice_number: i.invoice_number, total: i.total })),
      skipped_duplicates: result.skippedDuplicates,
      pipeline_count: result.results.length,
      newly_downloaded_links: newlyDownloaded,
      // Diagnostika: proč se doklad nepodařilo přečíst (přesná chyba z OCR) + co se vlastně zpracovávalo
      failure_reasons: result.results
        .filter((r) => r.recommendation === 'unreadable' || r.ok === false)
        .map((r) => String(r.reason || (r.errors && r.errors[0] && r.errors[0].message) || 'neznámá příčina').replace(/\s+/g, ' ').slice(0, 400)),
      warnings: result.results.flatMap((r) => (r.warnings || []).map((w) => String(w.message || w).slice(0, 250))).slice(0, 6),
      candidates: allCandidates.map((a) => ({ name: a.filename, type: a.content_type, size_kb: Math.round((a.size_bytes || 0) / 1024) })),
    });
  } catch (err) { next(err); }
});

// POST /api/accounting/email/ingests/:id/mark-unreadable — ruční override
router.post('/email/ingests/:id/mark-unreadable', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const note = req.body?.note || 'Ručně označeno uživatelem';
    await prisma.emailIngest.update({
      where: { id }, data: { status: 'unreadable', sender_notify_reason: note },
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// STATISTIKY (rychlé summary pro dashboard)
// ────────────────────────────────────────────────────────────────────────────

router.get('/summary', async (req, res, next) => {
  try {
    const now = new Date();
    const [
      unpaidAp, unpaidAr, overdueAp, overdueAr, needsReview, pendingApproval, readyToPay,
    ] = await Promise.all([
      prisma.invoice.aggregate({
        where: { direction: 'ap', status: { notIn: ['paid', 'cancelled', 'written_off', 'archived'] } },
        _sum: { total: true }, _count: true,
      }),
      prisma.invoice.aggregate({
        where: { direction: 'ar', status: { notIn: ['paid', 'cancelled', 'written_off'] } },
        _sum: { total: true }, _count: true,
      }),
      prisma.invoice.count({ where: { direction: 'ap', date_due: { lt: now }, status: { notIn: ['paid', 'cancelled', 'written_off', 'archived', 'qr_pending'] } } }),
      prisma.invoice.count({ where: { direction: 'ar', date_due: { lt: now }, status: { notIn: ['paid', 'cancelled', 'written_off'] } } }),
      prisma.invoice.count({ where: { needs_human_review: true } }),
      prisma.invoice.count({ where: { status: 'awaiting_approval' } }),
      prisma.invoice.count({ where: { status: 'ready_to_pay' } }),
    ]);
    res.json({
      unpaid_ap: { count: unpaidAp._count, total: unpaidAp._sum.total || 0 },
      unpaid_ar: { count: unpaidAr._count, total: unpaidAr._sum.total || 0 },
      overdue_ap: overdueAp,
      overdue_ar: overdueAr,
      needs_review: needsReview,
      pending_approval: pendingApproval,
      ready_to_pay: readyToPay,
    });
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// PAYMENT BATCH (ABO/KPC platební příkaz) — Fáze 4
// ────────────────────────────────────────────────────────────────────────────
//
// Workflow:
//   1) Faktury ve stavu `ready_to_pay` se vyberou v UI (tab "K platbě")
//   2) POST /payment-batches → vytvoří PaymentBatch + Payment per faktura,
//      faktury přejdou do stavu `payment_queued`
//   3) GET /payment-batches/:id/download.kpc → stáhne ABO/KPC soubor
//   4) POST /payment-batches/:id/submit → po importu do banky uživatel
//      ručně označí jako "submitted_to_bank" (Fio API přijde ve Fázi 4.5)
//   5) Po spárování příchozího výpisu (Fáze 5) přejdou faktury do `paid`

/** Vygeneruje pořadové číslo batche (PB-2026-0001) */
async function generatePaymentBatchNumber() {
  const year = new Date().getFullYear();
  const prefix = `PB-${year}-`;
  const last = await prisma.paymentBatch.findFirst({
    where: { batch_number: { startsWith: prefix } },
    orderBy: { batch_number: 'desc' },
    select: { batch_number: true },
  });
  let nextSeq = 1;
  if (last) {
    const m = last.batch_number.match(/(\d+)$/);
    if (m) nextSeq = parseInt(m[1], 10) + 1;
  }
  return `${prefix}${String(nextSeq).padStart(4, '0')}`;
}

/** Spočítá pořadové č. KPC souboru za den (001–999) — pro UHL hlavičku */
async function nextDailyFileSeq(creationDate = new Date()) {
  const dayStart = new Date(creationDate); dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(creationDate); dayEnd.setHours(23, 59, 59, 999);
  const count = await prisma.paymentBatch.count({
    where: { generated_at: { gte: dayStart, lte: dayEnd } },
  });
  return String(count + 1).padStart(3, '0');
}

const paymentBatchCreateSchema = z.object({
  bank_account_id: z.number().int().positive(),
  invoice_ids: z.array(z.number().int().positive()).min(1, 'Vyberte alespoň jednu fakturu'),
  due_date: z.string().optional(), // ISO; default = dnes
  format: z.enum(['ABO-KPC', 'ABO-GPC', 'SEPA-XML', 'FIO-API', 'CSOB-API']).default('ABO-KPC'),
  note: z.string().optional().nullable(),
  // z Plánu plateb: povolí i doklady mimo stav „K platbě" (rozpracované, schválené, částečně zaplacené),
  // ale vždy jen na ověřený účet příjemce (anti-podvod)
  from_plan: z.boolean().optional(),
});

// ─── Trvalé příkazy (evidence toho, co je nastavené v bankovnictví; výhled do Plánu plateb) ───
const standingOrderSchema = z.object({
  name: z.string().trim().min(1, 'Zadej popis').max(150),
  bank_account_id: z.number().int().positive(),
  recipient_name: z.string().trim().max(255).nullish(),
  recipient_account: z.string().trim().max(50).nullish(),
  variable_symbol: z.string().trim().max(20).nullish(),
  constant_symbol: z.string().trim().max(10).nullish(),
  specific_symbol: z.string().trim().max(20).nullish(),
  message: z.string().trim().max(140).nullish(),
  amount: z.number().positive('Částka musí být kladná'),
  currency: z.string().trim().length(3).transform(s => s.toUpperCase()).default('CZK'),
  day_of_month: z.number().int().min(1).max(31),
  valid_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Neplatné datum „od"'),
  valid_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish().or(z.literal('')),
  active: z.boolean().optional(),
  note: z.string().max(2000).nullish(),
});
function standingOrderData(p) {
  return {
    name: p.name, bank_account_id: p.bank_account_id,
    recipient_name: p.recipient_name || null, recipient_account: p.recipient_account || null,
    variable_symbol: p.variable_symbol || null, constant_symbol: p.constant_symbol || null, specific_symbol: p.specific_symbol || null,
    message: p.message || null, amount: p.amount, currency: p.currency || 'CZK',
    frequency: 'monthly', day_of_month: p.day_of_month,
    valid_from: new Date(p.valid_from), valid_to: p.valid_to ? new Date(p.valid_to) : null,
    ...(p.active !== undefined ? { active: p.active } : {}),
    note: p.note || null,
  };
}
router.get('/standing-orders', async (req, res, next) => {
  try {
    const rows = await prisma.standingOrder.findMany({
      orderBy: [{ active: 'desc' }, { day_of_month: 'asc' }, { id: 'asc' }],
      include: { bank_account: { select: { id: true, name: true, account_number: true, bank_code: true, currency: true } } },
    });
    res.json(rows);
  } catch (err) { next(err); }
});
router.post('/standing-orders', async (req, res, next) => {
  try {
    const parsed = standingOrderSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map(i => i.message).join('; ') });
    const p = parsed.data;
    if (p.valid_to && p.valid_to < p.valid_from) return res.status(400).json({ error: 'Konec platnosti je před začátkem' });
    const created = await prisma.standingOrder.create({ data: standingOrderData(p) });
    logAudit({ action: 'create', entity: 'standing_order', entity_id: created.id, description: `Trvalý příkaz „${created.name}" (${p.amount} ${p.currency}, ${p.day_of_month}. v měsíci)`, user: req.user }).catch(() => {});
    res.status(201).json(created);
  } catch (err) { next(err); }
});
router.put('/standing-orders/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const parsed = standingOrderSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map(i => i.message).join('; ') });
    const p = parsed.data;
    if (p.valid_to && p.valid_to < p.valid_from) return res.status(400).json({ error: 'Konec platnosti je před začátkem' });
    const exists = await prisma.standingOrder.findUnique({ where: { id }, select: { id: true } });
    if (!exists) return res.status(404).json({ error: 'Trvalý příkaz nenalezen' });
    const updated = await prisma.standingOrder.update({ where: { id }, data: standingOrderData(p) });
    logAudit({ action: 'update', entity: 'standing_order', entity_id: id, description: `Upraven trvalý příkaz „${updated.name}"`, user: req.user }).catch(() => {});
    res.json(updated);
  } catch (err) { next(err); }
});
router.delete('/standing-orders/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const row = await prisma.standingOrder.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!row) return res.status(404).json({ error: 'Trvalý příkaz nenalezen' });
    await prisma.standingOrder.delete({ where: { id } });
    logAudit({ action: 'delete', entity: 'standing_order', entity_id: id, description: `Smazán trvalý příkaz „${row.name}"`, user: req.user }).catch(() => {});
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /api/accounting/payment-plan — Plán plateb: nezaplacené přijaté doklady (po dnech splatnosti)
// query: to=YYYY-MM-DD (volitelně jen do data)
router.get('/payment-plan', async (req, res, next) => {
  try {
    const where = { direction: 'ap', status: { notIn: ['paid', 'cancelled', 'written_off', 'archived', 'qr_pending'] } }; // qr_pending = už se platí přes QR → nenabízet
    if (req.query.to) where.date_due = { lte: new Date(String(req.query.to)) };
    const invoices = await prisma.invoice.findMany({
      where,
      select: {
        id: true, invoice_number: true, external_number: true, type: true, status: true, variable_symbol: true,
        constant_symbol: true, specific_symbol: true, date_issued: true, date_due: true, total: true, paid_amount: true,
        currency: true, payment_method: true, partner_bank_account: true, partner_iban: true, company_id: true, tags: true, payment_note: true,
        company: { select: { id: true, name: true } },
        allocations: { select: { amount: true, payment: { select: { status: true, batch: { select: { id: true, batch_number: true, status: true } } } } } },
      },
      orderBy: [{ date_due: 'asc' }, { id: 'asc' }],
    });
    const verCache = new Map();
    const out = [];
    for (const inv of invoices) {
      const remaining = Math.round((Number(inv.total) - Number(inv.paid_amount || 0)) * 100) / 100;
      if (remaining <= 0.009) continue;
      let ver = { status: 'no_account' };
      if ((inv.payment_method || 'bank_transfer') === 'bank_transfer' && (inv.partner_bank_account || inv.partner_iban)) {
        const key = inv.company_id + '|' + (inv.partner_bank_account || '') + '|' + (inv.partner_iban || '');
        if (!verCache.has(key)) {
          try { verCache.set(key, await verifyAccount({ companyId: inv.company_id, partnerBankAccount: inv.partner_bank_account, partnerIban: inv.partner_iban, useRegistry: false })); }
          catch (e) { verCache.set(key, { status: 'unknown', needs_physical: true, message: e.message }); }
        }
        const v = verCache.get(key); ver = { status: v.status, needs_physical: !!v.needs_physical, message: v.message };
      }
      const queued = (inv.allocations || []).find((a) => a.payment && a.payment.batch && ['queued', 'submitted', 'draft'].includes(a.payment.status) && !['cancelled', 'rejected'].includes(a.payment.batch.status));
      out.push({
        id: inv.id, invoice_number: inv.invoice_number, external_number: inv.external_number, type: inv.type, status: inv.status,
        company: inv.company, variable_symbol: inv.variable_symbol, date_due: inv.date_due, date_issued: inv.date_issued,
        total: inv.total, paid_amount: inv.paid_amount, remaining, currency: inv.currency || 'CZK',
        payment_method: inv.payment_method || 'bank_transfer', partner_bank_account: inv.partner_bank_account, partner_iban: inv.partner_iban,
        verification: ver,
        in_batch: queued ? { id: queued.payment.batch.id, batch_number: queued.payment.batch.batch_number } : null,
        payment_note: inv.payment_note || null,
      });
    }
    res.json(out);
    // na pozadí doplnit shrnutí „za co platím" u nejbližších splatností (příště už se ukáže)
    const missing = out.filter(r => !r.payment_note).slice(0, 40).map(r => r.id);
    if (missing.length) require('../services/accounting/payment-note').ensureMany(missing, 3).catch(() => {});
  } catch (err) { next(err); }
});

// GET /api/accounting/payment-batches — list
router.get('/payment-batches', async (req, res, next) => {
  try {
    const status = req.query.status ? String(req.query.status) : undefined;
    const where = status ? { status } : {};
    const batches = await prisma.paymentBatch.findMany({
      where,
      include: {
        bank_account: { select: { id: true, name: true, bank: true, account_number: true, bank_code: true } },
        created_by: { select: { id: true, first_name: true, last_name: true } },
        _count: { select: { payments: true } },
      },
      orderBy: { created_at: 'desc' },
      take: 200,
    });
    res.json(batches);
  } catch (err) { next(err); }
});

// GET /api/accounting/payment-batches/eligible-invoices — pomocný endpoint pro UI tab "K platbě"
// POZOR: musí být PŘED /payment-batches/:id, jinak ho :id zachytí (route-order gotcha)
router.get('/payment-batches/eligible-invoices', async (req, res, next) => {
  try {
    const invoices = await prisma.invoice.findMany({
      where: {
        direction: 'ap',
        status: 'ready_to_pay',
      },
      include: {
        company: { select: { id: true, name: true, ico: true } },
      },
      orderBy: { date_due: 'asc' },
    });
    res.json(invoices);
  } catch (err) { next(err); }
});

// GET /api/accounting/payment-batches/:id — detail s platbami a fakturami
router.get('/payment-batches/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const batch = await prisma.paymentBatch.findUnique({
      where: { id },
      include: {
        bank_account: true,
        created_by: { select: { id: true, first_name: true, last_name: true } },
        payments: {
          include: {
            allocations: {
              include: {
                invoice: {
                  select: {
                    id: true, invoice_number: true, external_number: true, status: true,
                    company: { select: { id: true, name: true, ico: true } },
                  },
                },
              },
            },
          },
          orderBy: { id: 'asc' },
        },
      },
    });
    if (!batch) return res.status(404).json({ error: 'Batch nenalezen' });
    res.json(batch);
  } catch (err) { next(err); }
});

// POST /api/accounting/payment-batches — vytvoř z vybraných faktur
router.post('/payment-batches', async (req, res, next) => {
  try {
    const parsed = paymentBatchCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validace selhala', details: parsed.error.issues });
    }
    const { bank_account_id, invoice_ids, due_date, format, note, from_plan } = parsed.data;

    // 1) Bankovní účet existuje a je aktivní
    const bankAccount = await prisma.bankAccount.findUnique({ where: { id: bank_account_id } });
    if (!bankAccount) return res.status(400).json({ error: 'Bankovní účet nenalezen' });
    if (!bankAccount.active) return res.status(400).json({ error: 'Bankovní účet je deaktivován' });

    // 2) Faktury existují a jsou ve stavu ready_to_pay
    const invoices = await prisma.invoice.findMany({
      where: { id: { in: invoice_ids } },
      include: { company: { select: { id: true, name: true, ico: true } } },
    });
    if (invoices.length !== invoice_ids.length) {
      return res.status(400).json({ error: 'Některé faktury neexistují' });
    }
    const wrongStatus = from_plan
      ? invoices.filter(i => ['paid', 'cancelled', 'written_off', 'archived', 'payment_queued', 'qr_pending'].includes(i.status))
      : invoices.filter(i => i.status !== 'ready_to_pay');
    if (wrongStatus.length > 0) {
      return res.status(400).json({
        error: from_plan ? 'Některé doklady jsou už zaplacené, zrušené, v jiném příkazu nebo se platí přes QR' : 'Některé faktury nejsou ve stavu "K platbě"',
        invalid: wrongStatus.map(i => ({ id: i.id, invoice_number: i.invoice_number, status: i.status })),
      });
    }
    if (from_plan) {
      // Anti-podvod: z Plánu plateb jen na ověřený účet, jen převodem a v CZK (ABO)
      const bad = [];
      for (const i of invoices) {
        if ((i.payment_method || 'bank_transfer') !== 'bank_transfer') { bad.push({ id: i.id, invoice_number: i.invoice_number, reason: 'nehradí se převodem' }); continue; }
        if ((i.currency || 'CZK') !== 'CZK') { bad.push({ id: i.id, invoice_number: i.invoice_number, reason: 'měna ' + i.currency }); continue; }
        if (i.partner_bank_account || i.partner_iban) {
          const v = await verifyAccount({ companyId: i.company_id, partnerBankAccount: i.partner_bank_account, partnerIban: i.partner_iban });
          if (v.needs_physical) bad.push({ id: i.id, invoice_number: i.invoice_number, reason: 'neověřený účet příjemce' });
        }
      }
      if (bad.length) return res.status(400).json({ error: 'Některé doklady nelze zařadit do příkazu', invalid: bad });
    }
    // Platí se zbývající částka (u částečně zaplacených jen doplatek)
    const payAmount = (i) => Math.round((Number(i.total || 0) - Number(i.paid_amount || 0)) * 100) / 100;
    const zero = invoices.filter(i => payAmount(i) <= 0);
    if (zero.length) return res.status(400).json({ error: 'Některé doklady nemají co doplatit', invalid: zero.map(i => ({ id: i.id, invoice_number: i.invoice_number })) });
    const wrongDirection = invoices.filter(i => i.direction !== 'ap');
    if (wrongDirection.length > 0) {
      return res.status(400).json({
        error: 'Pouze přijaté faktury (AP) lze platit přes platební příkaz',
        invalid: wrongDirection.map(i => ({ id: i.id, invoice_number: i.invoice_number })),
      });
    }
    // Každá faktura musí mít cílový účet (partner_iban nebo partner_bank_account)
    const missingAccount = invoices.filter(i => !i.partner_bank_account && !i.partner_iban);
    if (missingAccount.length > 0) {
      return res.status(400).json({
        error: 'Některé faktury nemají vyplněný účet příjemce',
        invalid: missingAccount.map(i => ({ id: i.id, invoice_number: i.invoice_number })),
      });
    }

    // 3) Approval limit guard
    const totalAmount = invoices.reduce((s, i) => s + payAmount(i), 0);
    const limit = await getPaymentBatchApprovalLimit();
    if (limit > 0 && totalAmount > limit && !req.user?.isSuperAdmin) {
      return res.status(403).json({
        error: `Celková částka (${totalAmount.toLocaleString('cs-CZ')} Kč) překračuje schvalovací limit ${limit.toLocaleString('cs-CZ')} Kč. Vyžaduje potvrzení super admina.`,
        total_amount: totalAmount,
        limit,
      });
    }

    // 4) Vygeneruj batch_number, dueDate, payments
    const batchNumber = await generatePaymentBatchNumber();
    const dueDate = due_date ? new Date(due_date) : new Date();

    // Pre-validace ABO vstupu před otevřením transakce — chybí účet → fail fast
    const aboInputCheck = {
      senderAccount: { account: `${bankAccount.account_number}/${bankAccount.bank_code}` },
      payments: invoices.map(i => ({
        targetAccount: i.partner_bank_account || i.partner_iban,
        amount: payAmount(i),
        variableSymbol: i.variable_symbol,
        constantSymbol: i.constant_symbol,
        specificSymbol: i.specific_symbol,
      })),
    };
    const validationErrors = validateBatchInput(aboInputCheck);
    if (validationErrors.length > 0) {
      return res.status(400).json({ error: 'Validace ABO vstupu selhala', details: validationErrors });
    }

    // Krátké shrnutí „za co platím" u každého dokladu (uloží se k dokladu a do platby příkazu)
    let notes = {};
    try { notes = await require('../services/accounting/payment-note').ensureMany(invoices.map(i => i.id)); } catch (e) { /* bez poznámek */ }

    // 5) Atomická transakce: PaymentBatch + Payments + PaymentAllocations
    //    + posun statusů faktur na payment_queued
    const created = await prisma.$transaction(async tx => {
      // Najdi Person z User (pro created_by_id) — admin může nemít Person, pak null
      const personId = req.user?.person?.id || null;

      const batch = await tx.paymentBatch.create({
        data: {
          batch_number: batchNumber,
          bank_account_id,
          format,
          status: 'draft',
          total_count: invoices.length,
          total_amount: totalAmount,
          due_date: dueDate,
          note: note || (from_plan ? 'Z Plánu plateb' : null),
          created_by_id: personId,
        },
      });

      // Pro každou fakturu: 1 Payment + 1 PaymentAllocation pokrývající celou částku
      for (const inv of invoices) {
        const payment = await tx.payment.create({
          data: {
            direction: 'out',
            method: 'bank_transfer',
            batch_id: batch.id,
            amount: payAmount(inv),
            currency: inv.currency || 'CZK',
            amount_czk: payAmount(inv), // FX rate řešíme až ve Fázi 5
            partner_name: inv.company?.name || inv.external_number || `Faktura ${inv.invoice_number}`,
            partner_account: inv.partner_bank_account,
            message: notes[inv.id] ? String(notes[inv.id]).slice(0, 140) : null,
            variable_symbol: inv.variable_symbol,
            constant_symbol: inv.constant_symbol,
            specific_symbol: inv.specific_symbol,
            scheduled_date: dueDate,
            status: 'queued',
            allocations: {
              create: [{
                invoice_id: inv.id,
                amount: payAmount(inv),
                note: `Platební příkaz ${batchNumber} [prev:${inv.status}]`,
              }],
            },
          },
        });

        // Posun fakturu do payment_queued
        await tx.invoice.update({
          where: { id: inv.id },
          data: { status: 'payment_queued' },
        });
      }

      return batch;
    });

    logAudit({
      action: 'create', entity: 'payment_batch', entity_id: created.id,
      description: `Vytvořen platební příkaz ${batchNumber} (${invoices.length} faktur, ${totalAmount.toFixed(2)} Kč)`,
      snapshot: makeSnapshot(created), user: req.user,
    }).catch(() => {});

    res.status(201).json({ ...created, total_amount: totalAmount });
  } catch (err) { next(err); }
});

// GET /api/accounting/payment-batches/:id/download.kpc — stáhni ABO/KPC soubor
router.get('/payment-batches/:id/download.kpc', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const batch = await prisma.paymentBatch.findUnique({
      where: { id },
      include: {
        bank_account: true,
        payments: {
          include: {
            allocations: { include: { invoice: { select: { invoice_number: true, partner_iban: true, partner_bank_account: true } } } },
          },
        },
      },
    });
    if (!batch) return res.status(404).json({ error: 'Batch nenalezen' });

    const fileSeq = batch.file_path ? '001' : await nextDailyFileSeq(new Date());
    const aboInput = {
      senderAccount: {
        account: `${batch.bank_account.account_number}/${batch.bank_account.bank_code}`,
        bankCodeFile: fileSeq,
      },
      batchNumber: batch.batch_number,
      creationDate: new Date(),
      dueDate: batch.due_date,
      payments: batch.payments.map(p => ({
        targetAccount: p.partner_account,
        amount: Number(p.amount),
        variableSymbol: p.variable_symbol,
        constantSymbol: p.constant_symbol,
        specificSymbol: p.specific_symbol,
      })),
    };

    const result = generateAboKpc(aboInput);

    // Aktualizuj batch — generated_at a status
    if (batch.status === 'draft') {
      await prisma.paymentBatch.update({
        where: { id },
        data: { status: 'generated', generated_at: new Date() },
      });
    }

    const filename = `${batch.batch_number}.kpc`;
    res.setHeader('Content-Type', 'text/plain; charset=cp852');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('X-Payment-Count', String(result.paymentCount));
    res.setHeader('X-Total-Amount-Haler', String(result.totalHaler));
    res.send(result.contentBuffer);
  } catch (err) { next(err); }
});

// POST /api/accounting/payment-batches/:id/submit
// Označit, že batch byl naimportován do banky (manual potvrzení)
router.post('/payment-batches/:id/submit', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const batch = await prisma.paymentBatch.findUnique({ where: { id } });
    if (!batch) return res.status(404).json({ error: 'Batch nenalezen' });
    if (!['draft', 'generated'].includes(batch.status)) {
      return res.status(400).json({ error: `Batch ve stavu "${batch.status}" nelze odeslat` });
    }

    const updated = await prisma.paymentBatch.update({
      where: { id },
      data: { status: 'submitted_to_bank', submitted_at: new Date() },
    });

    // Posun všechny související Payments do "submitted"
    await prisma.payment.updateMany({
      where: { batch_id: id },
      data: { status: 'submitted' },
    });

    logAudit({
      action: 'update', entity: 'payment_batch', entity_id: id,
      description: `Batch ${batch.batch_number} označen jako odeslaný do banky`,
      changes: { status: { from: batch.status, to: 'submitted_to_bank' } },
      user: req.user,
    }).catch(() => {});

    res.json(updated);
  } catch (err) { next(err); }
});

// POST /api/accounting/payment-batches/:id/cancel — zruš batch (vrátí faktury do ready_to_pay)
router.post('/payment-batches/:id/cancel', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const batch = await prisma.paymentBatch.findUnique({
      where: { id },
      include: { payments: { include: { allocations: true } } },
    });
    if (!batch) return res.status(404).json({ error: 'Batch nenalezen' });
    if (['processed', 'cancelled'].includes(batch.status)) {
      return res.status(400).json({ error: `Batch ve stavu "${batch.status}" nelze zrušit` });
    }

    const invoiceIds = [];
    const prevById = {};
    for (const p of batch.payments) {
      for (const a of p.allocations) {
        invoiceIds.push(a.invoice_id);
        const m = a.note && String(a.note).match(/\[prev:([a-z_0-9]+)\]/);
        if (m) prevById[a.invoice_id] = m[1];
      }
    }
    if (batch.payments.some(p => p.bank_transaction_id)) {
      return res.status(400).json({ error: 'Některé platby příkazu už jsou spárované s výpisem — nejdřív je v Banka → Platby odpoj.' });
    }

    await prisma.$transaction(async tx => {
      // Vrátit doklady do původního stavu (z Plánu plateb uložený [prev:…], jinak „K platbě")
      for (const invId of [...new Set(invoiceIds)]) {
        const prev = prevById[invId];
        await tx.invoice.updateMany({
          where: { id: invId, status: 'payment_queued' },
          data: { status: prev && !['payment_queued', 'paid'].includes(prev) ? prev : 'ready_to_pay' },
        });
      }
      // Smazat allocations a payments
      const paymentIds = batch.payments.map(p => p.id);
      await tx.paymentAllocation.deleteMany({ where: { payment_id: { in: paymentIds } } });
      await tx.payment.deleteMany({ where: { batch_id: id } });
      // Update batch status
      await tx.paymentBatch.update({
        where: { id },
        data: { status: 'cancelled' },
      });
    });

    logAudit({
      action: 'update', entity: 'payment_batch', entity_id: id,
      description: `Batch ${batch.batch_number} zrušen, ${invoiceIds.length} faktur vráceno do "K platbě"`,
      user: req.user,
    }).catch(() => {});

    res.json({ ok: true, returned_invoices: invoiceIds.length });
  } catch (err) { next(err); }
});

// DELETE /api/accounting/payment-batches/:id — smazání batche
// - Cancelled batch → smaže se okamžitě (allocations + payments už nejsou)
// - Jiný stav → vyžaduje ?force=true a super-admina:
//     * pro každou Payment s bank_transaction_id zavolá unmatchTransaction (vrátí paid_amount, smaže Payment+Allocation, reset bank tx)
//     * pro Payment bez bank_transaction_id (queued) vrátí faktury z payment_queued na ready_to_pay a smaže payment+allocation
//     * pak smaže batch
router.delete('/payment-batches/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné id' });

    const force = req.query.force === 'true' || req.query.force === '1';
    const isSuperAdmin = !!req.user?.isSuperAdmin;

    const batch = await prisma.paymentBatch.findUnique({
      where: { id },
      include: {
        bank_account: { select: { name: true } },
        payments: {
          include: { allocations: { select: { invoice_id: true, amount: true } } },
        },
      },
    });
    if (!batch) return res.status(404).json({ error: 'Batch nenalezen' });

    // Cancelled batch: payments už jsou smazané, jen smaž row
    if (batch.status === 'cancelled') {
      if (!isSuperAdmin) {
        return res.status(403).json({ error: 'Smazání zrušeného batche vyžaduje super-admin práva.' });
      }
      await prisma.paymentBatch.delete({ where: { id } });
      await logAudit({
        action: 'delete', entity: 'payment_batch', entity_id: id,
        description: `Smazán zrušený batch ${batch.batch_number} (${batch.bank_account.name})`,
        user: req.user, snapshot: batch,
      }).catch(() => {});
      return res.json({ ok: true, forced: false });
    }

    // Aktivní batch (draft, generated, submitted_to_bank, processed, rejected) — vyžaduje force
    const totalPayments = batch.payments.length;
    const matchedPayments = batch.payments.filter(p => p.bank_transaction_id).length;
    const queuedPayments = totalPayments - matchedPayments;

    if (!force || !isSuperAdmin) {
      return res.status(409).json({
        error: `Batch ${batch.batch_number} (stav: ${batch.status}) má aktivní platby. Použij Zrušit nebo super-admin force-delete.`,
        status: batch.status,
        total_payments: totalPayments,
        matched_payments: matchedPayments,
        queued_payments: queuedPayments,
        can_force: isSuperAdmin,
      });
    }

    // Force path — projdi všechny platby
    let unmatchedTxCount = 0;
    let restoredInvoiceCount = 0;

    for (const payment of batch.payments) {
      if (payment.bank_transaction_id) {
        // Platba je už spárovaná s bank tx → unmatch (vrátí paid_amount, smaže Payment+Allocation, reset bank tx)
        try {
          await unmatchTransaction(payment.bank_transaction_id, prisma, req.user);
          unmatchedTxCount++;
        } catch (err) {
          console.error(`[accounting] Force-delete batch ${id}: unmatch tx ${payment.bank_transaction_id} selhal:`, err.message);
          return res.status(500).json({
            error: `Nepodařilo se odpárovat bank transakci ${payment.bank_transaction_id}: ${err.message}. Některé platby už byly odpárovány.`,
          });
        }
      } else {
        // Payment je jen v batch (queued) → vrátit faktury + smazat payment+allocation
        const invoiceIds = payment.allocations.map(a => a.invoice_id);
        const restored = await prisma.invoice.updateMany({
          where: { id: { in: invoiceIds }, status: 'payment_queued' },
          data: { status: 'ready_to_pay' },
        });
        restoredInvoiceCount += restored.count;
        await prisma.paymentAllocation.deleteMany({ where: { payment_id: payment.id } });
        await prisma.payment.delete({ where: { id: payment.id } });
      }
    }

    // Smaž samotný batch
    await prisma.paymentBatch.delete({ where: { id } });

    await logAudit({
      action: 'delete', entity: 'payment_batch', entity_id: id,
      description:
        `Smazán batch ${batch.batch_number} (${batch.bank_account.name}, ` +
        `stav před: ${batch.status}) [FORCE: odpárováno ${unmatchedTxCount} bank tx, ` +
        `vráceno ${restoredInvoiceCount} faktur]`,
      user: req.user, snapshot: batch,
    }).catch(() => {});

    res.json({
      ok: true,
      forced: true,
      previous_status: batch.status,
      unmatched_tx_count: unmatchedTxCount,
      restored_invoice_count: restoredInvoiceCount,
    });
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// FÁZE 7 — UPOMÍNKY (AR cron + manual)
// ────────────────────────────────────────────────────────────────────────────

const dunningWorker = require('../services/dunning-worker');
const { buildReminder } = require('../services/reminders/templates');
const { setSetting, getSetting } = require('../services/settings');

// GET /api/accounting/reminders — list odeslaných/scheduled upomínek
router.get('/reminders', async (req, res, next) => {
  try {
    const { status, invoice_id, limit = '100' } = req.query;
    const where = {};
    if (status) where.status = String(status);
    if (invoice_id) where.invoice_id = parseInt(invoice_id, 10);
    const reminders = await prisma.reminder.findMany({
      where,
      include: {
        invoice: {
          select: {
            id: true, invoice_number: true, total: true, currency: true, date_due: true,
            paid_amount: true, status: true,
            company: { select: { id: true, name: true, country: true } },
          },
        },
      },
      orderBy: { created_at: 'desc' },
      take: Math.min(parseInt(limit, 10) || 100, 500),
    });
    res.json(reminders);
  } catch (err) { next(err); }
});

// GET /api/accounting/reminders/status — stav workeru + pause flag
router.get('/reminders/status', async (req, res, next) => {
  try {
    const workerStatus = dunningWorker.status();
    const pausedSetting = await prisma.appSetting.findUnique({
      where: { key: 'reminders_paused' },
    });
    const paused = pausedSetting && (pausedSetting.value === 'true' || pausedSetting.value === '1');
    res.json({ ...workerStatus, paused: !!paused });
  } catch (err) { next(err); }
});

// POST /api/accounting/reminders/pause — body { paused: true|false }
router.post('/reminders/pause', requireSuperAdmin, async (req, res, next) => {
  try {
    const paused = !!req.body?.paused;
    await setSetting('reminders_paused', paused ? 'true' : 'false', { type: 'boolean' });
    await logAudit({
      action: 'update', entity: 'app_setting', entity_id: 0,
      description: `Upomínky ${paused ? 'POZASTAVENY' : 'spuštěny'}`,
      user: req.user,
    }).catch(() => {});
    res.json({ ok: true, paused });
  } catch (err) { next(err); }
});

// POST /api/accounting/reminders/run-now — manuální spuštění workeru
router.post('/reminders/run-now', requireSuperAdmin, async (req, res, next) => {
  try {
    const result = await dunningWorker.triggerNow();
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/accounting/reminders/preview/:invoiceId/:level — náhled mailu (bez odeslání)
router.get('/reminders/preview/:invoiceId/:level', async (req, res, next) => {
  try {
    const invoiceId = parseInt(req.params.invoiceId, 10);
    const level = parseInt(req.params.level, 10);
    if (![1, 2, 3].includes(level)) return res.status(400).json({ error: 'Level musí být 1, 2 nebo 3' });

    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { company: true },
    });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (invoice.direction !== 'ar') return res.status(400).json({ error: 'Upomínky lze posílat jen pro AR (vydané) faktury' });

    const ourCompany = await getOurCompany().catch(() => null);
    const us = { name: ourCompany?.name || 'Best Series s.r.o.', iban: ourCompany?.iban || null };
    const built = buildReminder({ level, invoice, partner: invoice.company, us });

    res.json({
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      to: invoice.company?.email || null,
      subject: built.subject,
      body: built.body,
      language: built.language,
      days_overdue: built.days_overdue,
    });
  } catch (err) { next(err); }
});

// POST /api/accounting/reminders/send/:invoiceId/:level — manuální odeslání jedné upomínky
router.post('/reminders/send/:invoiceId/:level', async (req, res, next) => {
  try {
    const invoiceId = parseInt(req.params.invoiceId, 10);
    const level = parseInt(req.params.level, 10);
    if (![1, 2, 3].includes(level)) return res.status(400).json({ error: 'Level musí být 1, 2 nebo 3' });

    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { company: true, reminders: true },
    });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (invoice.direction !== 'ar') return res.status(400).json({ error: 'Upomínky lze posílat jen pro AR (vydané) faktury' });

    const existing = invoice.reminders.find(r => r.level === level && r.status === 'sent');
    if (existing) return res.status(409).json({ error: `Upomínka úrovně ${level} už byla odeslána ${existing.sent_at}` });

    const toEmail = req.body?.to || invoice.company?.email;
    if (!toEmail) return res.status(400).json({ error: 'Chybí email — odběratel ho nemá ve své Company.email a v body není override.' });

    const ourCompany = await getOurCompany().catch(() => null);
    const us = { name: ourCompany?.name || 'Best Series s.r.o.', iban: ourCompany?.iban || null };
    const built = buildReminder({ level, invoice, partner: invoice.company, us });

    // Vytvoř Reminder záznam s upsert (umí přepsat scheduled, ale ne sent)
    const reminder = await prisma.reminder.upsert({
      where: { invoice_id_level: { invoice_id: invoice.id, level } },
      create: {
        invoice_id: invoice.id, level,
        scheduled_at: new Date(),
        subject: built.subject, body: built.body,
        sent_to_email: toEmail, status: 'scheduled',
      },
      update: {
        subject: built.subject, body: built.body,
        sent_to_email: toEmail, status: 'scheduled',
      },
    });

    const fromUpn = process.env.INVOICE_IMAP_USER || 'faktury@bestseries.cz';
    const result = await sendMail({ audience: 'customer', brand: 'bestseries', noLink: true, to: toEmail, subject: built.subject, body: built.body, from: fromUpn });
    if (!result?.sent) {
      await prisma.reminder.update({ where: { id: reminder.id }, data: { status: 'bounced' } });
      return res.status(502).json({ error: result?.skipped || 'Odeslání selhalo' });
    }

    await prisma.reminder.update({
      where: { id: reminder.id },
      data: { status: 'sent', sent_at: new Date() },
    });
    const reminderField = `reminder_${level}_sent_at`;
    const newStatus = level === 1 ? 'reminder_1_sent' : level === 2 ? 'reminder_2_sent' : 'reminder_3_sent';
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { [reminderField]: new Date(), status: newStatus },
    });
    await logAudit({
      action: 'reminder_sent', entity: 'invoice', entity_id: invoice.id,
      description: `Manuální upomínka ${level}/3 (${built.language}) odeslána na ${toEmail}, ${built.days_overdue} dní po splatnosti`,
      user: req.user,
    }).catch(() => {});

    res.json({ ok: true, reminder_id: reminder.id, language: built.language, days_overdue: built.days_overdue });
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// FÁZE 6 — FAKTURY VYDANÉ (AR): autofill z Order, PDF export, e-mail
// ────────────────────────────────────────────────────────────────────────────

const fromOrderSchema = z.object({
  order_id: z.number().int().positive(),
  warehouse_document_id: z.number().int().positive().optional().nullable(),
  default_vat_rate: z.number().default(21),
  date_due: z.string().optional(),  // ISO string, jinak today + due_days
});

// POST /api/accounting/invoices/from-order — vytvoří draft AR fakturu z prodejní objednávky
router.post('/invoices/from-order', async (req, res, next) => {
  try {
    const parsed = fromOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validace selhala', details: parsed.error.issues });
    }
    const { order_id, warehouse_document_id, default_vat_rate, date_due } = parsed.data;

    const order = await prisma.order.findUnique({
      where: { id: order_id },
      include: {
        company: true,
        items: { include: { material: true, product: true } },
      },
    });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    if (order.type !== 'sales') {
      return res.status(400).json({ error: 'Faktura vydaná lze vytvořit jen z prodejní objednávky (type=sales)' });
    }

    // Validuj warehouse doc (pokud je předán)
    if (warehouse_document_id) {
      const wd = await prisma.warehouseDocument.findUnique({ where: { id: warehouse_document_id } });
      if (!wd) return res.status(400).json({ error: 'Skladový doklad neexistuje' });
    }

    // Vygeneruj číslo + datumy
    const invoiceNumber = await generateInvoiceNumber('issued');
    const dueDays = await getDefaultInvoiceDueDays();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const due = date_due ? new Date(date_due) : new Date(today.getTime() + dueDays * 86400000);

    // Spočítej položky
    const items = order.items.map((it, idx) => {
      const qty = Number(it.quantity);
      const unitPrice = Number(it.unit_price);
      const subtotal = qty * unitPrice;
      const vatAmount = subtotal * (default_vat_rate / 100);
      const total = subtotal + vatAmount;
      return {
        line_order: idx + 1,
        description: it.name + (it.product ? '' : (it.material ? ` (${it.material.code || ''})` : '')),
        quantity: qty,
        unit: it.unit || 'ks',
        unit_price: unitPrice,
        vat_rate: default_vat_rate,
        subtotal: subtotal.toFixed(2),
        vat_amount: vatAmount.toFixed(2),
        total: total.toFixed(2),
        order_item_id: it.id,
        material_id: it.material_id || null,
        product_id: it.product_id || null,
      };
    });
    const totalSubtotal = items.reduce((s, i) => s + Number(i.subtotal), 0);
    const totalVat = items.reduce((s, i) => s + Number(i.vat_amount), 0);
    const totalAmount = items.reduce((s, i) => s + Number(i.total), 0);

    // Variable symbol = invoice_number bez prefixu (pouze cifry)
    const vs = invoiceNumber.replace(/\D/g, '').slice(-10);

    const invoice = await prisma.invoice.create({
      data: {
        invoice_number: invoiceNumber,
        type: 'issued',
        direction: 'ar',
        company_id: order.company_id,
        order_id: order.id,
        warehouse_document_id: warehouse_document_id || null,
        currency: 'CZK',
        exchange_rate: 1,
        subtotal: totalSubtotal.toFixed(2),
        vat_amount: totalVat.toFixed(2),
        total: totalAmount.toFixed(2),
        vat_regime: 'standard',
        date_issued: today,
        date_taxable: today,
        date_due: due,
        payment_method: 'bank_transfer',
        variable_symbol: vs,
        status: 'draft',
        source: 'from_order',
        created_by_id: req.user?.person?.id || null,
        created_by_user_id: req.user?.id || null,
        items: {
          create: items.map(it => ({
            line_order: it.line_order,
            description: it.description,
            quantity: it.quantity,
            unit: it.unit,
            unit_price: it.unit_price,
            vat_rate: it.vat_rate,
            subtotal: it.subtotal,
            vat_amount: it.vat_amount,
            total: it.total,
            order_item_id: it.order_item_id,
            material_id: it.material_id,
            product_id: it.product_id,
          })),
        },
      },
      include: { items: true, company: true },
    });

    await logAudit({
      user: req.user,
      action: 'create',
      entity: 'invoice',
      entity_id: invoice.id,
      description: `Faktura vydaná ${invoice.invoice_number} vytvořena z objednávky ${order.order_number || order.id}`,
      snapshot: invoice,
    }).catch(() => {});

    res.status(201).json(invoice);
  } catch (err) { next(err); }
});

// GET /api/accounting/invoices/:id/pdf — vrátí PDF buffer (download)
router.get('/invoices/:id/pdf', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné id' });

    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: {
        company: true,
        items: { orderBy: { line_order: 'asc' } },
      },
    });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });

    const ourCompany = await getOurCompany();
    if (!ourCompany) {
      return res.status(400).json({
        error: 'Není nastavená naše firma — nastav `accounting.our_company_id` v Nastavení',
      });
    }

    let pdfBuffer;
    try {
      // Doklady z Reklamací praní (doklad k platbě / dobropis) mají vlastní vzhled
      if (invoice.source === 'wash_receipt' || invoice.source === 'wash_refund') pdfBuffer = await require('./wash-complaints.routes').pdfForInvoice(invoice).catch(() => null);
      if (!pdfBuffer) pdfBuffer = await generateInvoicePdf(invoice, ourCompany);
    } catch (e) {
      console.error('[invoice-pdf] Generation failed:', e);
      return res.status(500).json({ error: 'PDF generování selhalo: ' + e.message });
    }

    const filename = `${invoice.invoice_number}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    // ?inline=1 → zobrazit v prohlížeči / náhledu (iframe), jinak stáhnout
    res.setHeader('Content-Disposition', `${req.query.inline ? 'inline' : 'attachment'}; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.send(pdfBuffer);
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/send — pošle PDF e-mailem zákazníkovi
const sendInvoiceSchema = z.object({
  to: z.string().email().optional(), // jinak company.email
  subject: z.string().optional(),
  message: z.string().optional(),
});

router.post('/invoices/:id/send', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné id' });

    const parsed = sendInvoiceSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validace selhala', details: parsed.error.issues });
    }

    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: {
        company: true,
        items: { orderBy: { line_order: 'asc' } },
      },
    });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (invoice.direction !== 'ar') {
      return res.status(400).json({ error: 'Posílat lze jen vydané faktury (AR)' });
    }

    const recipient = parsed.data.to || invoice.company?.email;
    if (!recipient) {
      return res.status(400).json({
        error: 'Odběratel nemá nastavený e-mail — zadej `to` v body, nebo doplň e-mail u firmy',
      });
    }

    const ourCompany = await getOurCompany();
    if (!ourCompany) {
      return res.status(400).json({
        error: 'Není nastavená naše firma — nastav `accounting.our_company_id` v Nastavení',
      });
    }

    // Vygeneruj PDF
    let pdfBuffer;
    try {
      pdfBuffer = await generateInvoicePdf(invoice, ourCompany);
    } catch (e) {
      console.error('[invoice-pdf] Generation failed:', e);
      return res.status(500).json({ error: 'PDF generování selhalo: ' + e.message });
    }

    const subject = parsed.data.subject ||
      `Faktura ${invoice.invoice_number} od ${ourCompany.name}`;
    const body = parsed.data.message ||
      `Dobrý den,\n\nzasíláme fakturu ${invoice.invoice_number} se splatností ${new Date(invoice.date_due).toLocaleDateString('cs-CZ')}.\n\n` +
      `Celková částka: ${Number(invoice.total).toLocaleString('cs-CZ', { minimumFractionDigits: 2 })} ${invoice.currency}\n` +
      `Variabilní symbol: ${invoice.variable_symbol || vsFromNumber(invoice.invoice_number) || '—'}\n\n` +
      `S pozdravem\n${ourCompany.name}`;

    // Odesílatel = e-mail přihlášeného uživatele (Graph send-as).
    // Fallback: fakturační e-mail naší firmy nebo SMTP_FROM z .env.
    const senderEmail = req.user?.person?.email || ourCompany.email || null;

    const result = await sendMail({
      audience: 'customer',
      manual: true, // ruční odeslání tlačítkem — pozastavení automatických e-mailů zákazníkům se neuplatní
      brand: 'bestseries', noLink: true, // zákaznický e-mail: hlavička Best Series, bez odkazu „Otevřít v HolyOS“ a patičky HolyOS
      from: senderEmail,
      to: recipient,
      subject,
      body,
      attachments: [{
        filename: `${invoice.invoice_number}.pdf`,
        content: pdfBuffer,
        contentType: 'application/pdf',
      }],
    });

    if (!result.sent) {
      return res.status(502).json({
        error: 'E-mail se nepodařilo odeslat',
        reason: result.skipped || result.error || 'unknown',
        hint: !senderEmail
          ? 'Tvůj uživatelský účet nemá vyplněný e-mail v Person profilu — doplň ho v Lidé a HR.'
          : null,
      });
    }

    // Update faktury — status sent
    const updated = await prisma.invoice.update({
      where: { id },
      data: {
        status: invoice.status === 'draft' ? 'sent' : invoice.status,
      },
    });

    await logAudit({
      user: req.user,
      action: 'send',
      entity: 'invoice',
      entity_id: id,
      description: `Faktura ${invoice.invoice_number} odeslaná na ${recipient} (z ${senderEmail || '?'} přes ${result.via || '?'})`,
      snapshot: { recipient, subject, sender: senderEmail, via: result.via, message_id: result.messageId },
    }).catch(() => {});

    res.json({
      ok: true,
      sent_to: recipient,
      sent_from: senderEmail,
      via: result.via, // 'graph' nebo 'smtp'
      message_id: result.messageId,
      invoice: updated,
    });
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/tax-receipt { date?, amount? } — ruční vystavení daňového dokladu
// k přijaté platbě k zálohové faktuře vydané (když platba nešla přes spárovanou bankovní transakci)
router.post('/invoices/:id/tax-receipt', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné id' });
    const { createDepositTaxDocManual } = require('../services/accountant/deposit-tax-doc');
    const r = await createDepositTaxDocManual(id, { date: req.body && req.body.date, amount: req.body && req.body.amount, userId: req.user && req.user.id });
    logAudit({ action: 'create', entity: 'invoice', entity_id: r.id, description: 'Ručně vystaven daňový doklad k platbě ' + r.invoice_number + ' k záloze #' + id, user: req.user }).catch(() => {});
    res.status(201).json(r);
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});

// POST /api/accounting/invoices/:id/send-tax-receipt — ruční (znovu)odeslání
// daňového dokladu k přijaté platbě (DPPP) zákazníkovi; eviduje stav odeslání (§14,§15).
router.post('/invoices/:id/send-tax-receipt', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné id' });
    const inv = await prisma.invoice.findUnique({ where: { id }, select: { id: true, type: true, invoice_number: true } });
    if (!inv) return res.status(404).json({ error: 'Doklad nenalezen' });
    if (inv.type !== 'tax_receipt') return res.status(400).json({ error: 'Není daňový doklad k přijaté platbě' });
    const { sendDepositTaxDoc } = require('../services/accountant/deposit-tax-doc');
    const r = await sendDepositTaxDoc(id);
    await logAudit({
      user: req.user, action: 'send', entity: 'invoice', entity_id: id,
      description: `DPPP ${inv.invoice_number} odeslání: ${r.ok ? 'OK' : ('CHYBA ' + (r.reason || ''))}`,
      snapshot: r,
    }).catch(() => {});
    if (!r.ok) return res.status(502).json({ error: 'Odeslání selhalo', reason: r.reason, detail: r.error });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// POST /api/accounting/invoices/:id/correction — opravný daňový doklad (ODD) k DPPP (§26).
// Vytvoří NOVÝ dokument (řada ODD) se zápornými částkami, naváže na původní a ten
// označí jako stornovaný. Číslo původního se nikdy znovu nepoužije.
router.post('/invoices/:id/correction', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné id' });
    const src = await prisma.invoice.findUnique({ where: { id }, include: { items: true } });
    if (!src) return res.status(404).json({ error: 'Doklad nenalezen' });
    if (src.type !== 'tax_receipt') return res.status(400).json({ error: 'Opravný doklad umíme zatím jen k daňovému dokladu k platbě' });
    const existing = await prisma.invoice.findFirst({ where: { type: 'credit_note_issued', parent_invoice_id: src.id }, select: { id: true, invoice_number: true } });
    if (existing) return res.json({ ok: true, already: true, correction: existing });
    const { generateInvoiceNumber } = require('../services/accountant/invoice-numbering');
    const reason = (req.body && req.body.reason) ? String(req.body.reason).slice(0, 500) : null;
    const odd = await prisma.$transaction(async (tx) => {
      const number = await generateInvoiceNumber('credit_note_issued', { prisma: tx });
      const created = await tx.invoice.create({
        data: {
          invoice_number: number, type: 'credit_note_issued', direction: 'ar', invoice_role: 'correction',
          company_id: src.company_id, order_id: src.order_id, parent_invoice_id: src.id,
          currency: src.currency, exchange_rate: src.exchange_rate,
          subtotal: (-Number(src.subtotal)).toFixed(2), vat_amount: (-Number(src.vat_amount)).toFixed(2), total: (-Number(src.total)).toFixed(2),
          vat_regime: src.vat_regime, date_issued: new Date(), date_taxable: new Date(), date_due: new Date(),
          payment_method: 'bank_transfer', status: 'issued', source: 'manual_correction',
          note: 'Opravný daňový doklad k ' + src.invoice_number + (reason ? (' — ' + reason) : ''),
          created_by_user_id: req.user?.id || null,
          items: {
            create: (src.items || []).map((it, ix) => ({
              line_order: ix + 1, description: 'Storno: ' + it.description,
              quantity: it.quantity, unit: it.unit, unit_price: (-Number(it.unit_price)),
              vat_rate: it.vat_rate, subtotal: (-Number(it.subtotal)).toFixed(2),
              vat_amount: (-Number(it.vat_amount)).toFixed(2), total: (-Number(it.total)).toFixed(2),
            })),
          },
        },
      });
      await tx.invoice.update({ where: { id: src.id }, data: { status: 'cancelled' } });
      return created;
    });
    await logAudit({
      user: req.user, action: 'correction', entity: 'invoice', entity_id: src.id,
      description: `Vystaven opravný doklad ${odd.invoice_number} k ${src.invoice_number}`,
      snapshot: { correction_id: odd.id, reason },
    }).catch(() => {});
    res.status(201).json({ ok: true, correction: odd });
  } catch (err) { next(err); }
});

// ────────────────────────────────────────────────────────────────────────────
// OVĚŘENÍ BANKOVNÍHO ÚČTU (anti-podvod whitelist)
// ────────────────────────────────────────────────────────────────────────────

const { addToWhitelist, verifyAccount } = require('../services/banking/account-verification');

// POST /api/accounting/invoices/:id/verify-bank-account — přidá účet z faktury
// do whitelistu firmy (Company.verified_bank_accounts). Volat z UI tlačítkem
// "Potvrdit účet" v detailu faktury, kde verification.status je 'unknown' nebo 'mismatch'.
const PHYSICAL_METHODS = {
  phone_known: 'telefonicky na známý kontakt (ne z faktury/e-mailu)',
  in_person: 'osobně',
  signed_letter: 'podepsaným dopisem / smlouvou',
  bank_confirm: 'potvrzením banky / výpisem',
};
const verifyAccountSchema = z.object({
  note: z.string().max(500).optional().nullable(), // prázdná poznámka = null
  override_mismatch: z.boolean().optional(), // legacy — fyzické ověření nesoulad přebíjí
  // Fyzické ověření (povinné, když účet nesedí s firmou ani s registrem DPH)
  physical: z.object({
    method: z.enum(Object.keys(PHYSICAL_METHODS)),
    contact: z.string().min(2).max(200), // s kým / na jaké číslo
    confirmed: z.literal(true),
  }).optional().nullable(),
});

router.post('/invoices/:id/verify-bank-account', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné id' });

    const parsed = verifyAccountSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: 'Validace selhala', details: parsed.error.issues });

    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: { company: { select: { id: true, name: true, verified_bank_accounts: true } } },
    });
    if (!invoice) return res.status(404).json({ error: 'Faktura nenalezena' });
    if (!invoice.company_id) return res.status(400).json({ error: 'Faktura nemá napojenou firmu — nelze přidat do whitelistu.' });
    if (!invoice.partner_bank_account && !invoice.partner_iban) {
      return res.status(400).json({ error: 'Faktura nemá vyplněný účet protistrany.' });
    }

    // Účet, který nesedí s firmou ani s registrem DPH, jde zapsat JEN po fyzickém ověření
    const verification = await verifyAccount({
      companyId: invoice.company_id,
      partnerBankAccount: invoice.partner_bank_account,
      partnerIban: invoice.partner_iban,
    });
    if (verification.status === 'verified' || verification.status === 'mfcr_ok') {
      return res.json({ ok: true, message: 'Účet už je ověřený (' + verification.message + ')', verification });
    }
    const ph = parsed.data.physical;
    if (!ph) {
      return res.status(409).json({ error: 'Účet nesedí s účty firmy ani s registrem DPH — vyžaduje fyzické ověření (způsob + kontakt + potvrzení).', verification });
    }
    const whitelist = Array.isArray(invoice.company.verified_bank_accounts) ? invoice.company.verified_bank_accounts : [];
    const physNote = `Fyzicky ověřeno ${PHYSICAL_METHODS[ph.method]} — ${ph.contact}; faktura ${invoice.invoice_number}` + (parsed.data.note ? ` — ${parsed.data.note}` : '');

    const result = await addToWhitelist({
      companyId: invoice.company_id,
      account: invoice.partner_bank_account,
      iban: invoice.partner_iban,
      verifiedByUserId: req.user?.id,
      source: 'physical',
      note: physNote,
    });
    parsed.data.override_mismatch = whitelist.length > 0;

    if (!result.added) {
      return res.json({ ok: true, message: 'Účet už ve whitelistu byl.', entry: result.entry });
    }

    await logAudit({
      action: 'update', entity: 'company', entity_id: invoice.company_id,
      description: `🔐 Účet ${invoice.partner_bank_account || invoice.partner_iban} fyzicky ověřen a zapsán k firmě ${invoice.company.name} (faktura ${invoice.invoice_number})${parsed.data.override_mismatch ? ' [firma měla jiné účty]' : ''}: ${physNote}`,
      snapshot: { entry: result.entry },
      user: req.user,
    }).catch(() => {});

    res.json({ ok: true, message: 'Účet fyzicky ověřen a zapsán k firmě — příště se zkontroluje automaticky.', entry: result.entry, total: result.total });
  } catch (err) { next(err); }
});

// ─── 📦 Exporty dokladů pro účetní (services/accountant/export-service.js) ───────────────
// GET  /exports/config            nastavení + příští období
// PUT  /exports/config            uložit nastavení
// GET  /exports/preview?from&to   náhled (počet dokladů, odhad velikosti a počtu ZIPů) — nic neposílá
// POST /exports/run {from,to,recipients?,include_sent?}  ruční export a odeslání
// GET  /exports                   historie odeslání
// GET  /exports/:id               detail (seznam dokladů)
// GET  /exports/:id/download?part=N   stažení ZIPu
// POST /exports/:id/resend {all?, recipients?}  znovu odeslat (neodeslané / všechny části)
const accExport = require('../services/accountant/export-service');
router.get('/exports/config', async (req, res, next) => {
  try { const cfg = await accExport.getConfig(); const np = accExport.nextPeriod(cfg); res.json({ config: cfg, next: np, intervals: accExport.INTERVAL_LABEL }); } catch (err) { next(err); }
});
router.put('/exports/config', async (req, res, next) => {
  try { const cfg = await accExport.saveConfig(req.body || {}, req.user && req.user.id); res.json({ ok: true, config: cfg, next: accExport.nextPeriod(cfg) }); } catch (err) { next(err); }
});
function _expRange(q) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(q.from || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(q.to || ''))) return null;
  const from = accExport.dayStart(q.from); const to = accExport.dayStart(q.to); to.setDate(to.getDate() + 1); // „do" včetně celého dne
  return to > from ? { from, to } : null;
}
router.get('/exports/preview', async (req, res, next) => {
  try { const r = _expRange(req.query); if (!r) return res.status(400).json({ error: 'Zadej platné období od–do' }); res.json(await accExport.runExport(r.from, r.to, { dryRun: true, includeSent: req.query.include_sent === '1' })); } catch (err) { next(err); }
});
router.post('/exports/run', async (req, res, next) => {
  try {
    const b = req.body || {}; const r = _expRange(b); if (!r) return res.status(400).json({ error: 'Zadej platné období od–do' });
    if (b.test && !String(b.recipients || '').trim()) return res.status(400).json({ error: 'Pro test zadej svůj e-mail' });
    res.json(await accExport.runExport(r.from, r.to, { trigger: b.test ? 'test' : 'manual', test: !!b.test, recipients: b.recipients || undefined, includeSent: !!b.include_sent || !!b.test, userId: req.user && req.user.id }));
  } catch (err) { res.status(400).json({ error: err.message }); }
});
router.get('/exports', async (req, res, next) => {
  try {
    // Testovací odeslání starší 5 minut uklidíme ještě před výpisem, ať je
    // historie čistá hned, jak uživatel okno otevře (worker běží po intervalech).
    await accExport.cleanupTestExports();
    res.json(await prisma.accountingExport.findMany({ orderBy: { created_at: 'desc' }, take: 200 }));
  } catch (err) { next(err); }
});
router.get('/exports/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10); if (!Number.isInteger(id)) return res.status(400).json({ error: 'Neplatné id' });
    const exp = await prisma.accountingExport.findUnique({ where: { id }, include: { items: { orderBy: [{ part: 'asc' }, { direction: 'asc' }, { invoice_number: 'asc' }] } } });
    if (!exp) return res.status(404).json({ error: 'Export nenalezen' });
    res.json(exp);
  } catch (err) { next(err); }
});
router.get('/exports/:id/download', async (req, res, next) => {
  try {
    const exp = await prisma.accountingExport.findUnique({ where: { id: parseInt(req.params.id, 10) || 0 } });
    if (!exp) return res.status(404).json({ error: 'Export nenalezen' });
    const f = accExport.zipPathFor(exp, parseInt(req.query.part, 10) || 1);
    if (!f) return res.status(404).json({ error: 'ZIP na disku není' });
    res.download(f, path.basename(f));
  } catch (err) { next(err); }
});
router.post('/exports/:id/resend', async (req, res) => {
  try { const b = req.body || {}; res.json(await accExport.resendExport(parseInt(req.params.id, 10) || 0, { all: !!b.all, recipients: b.recipients || undefined })); } catch (err) { res.status(400).json({ error: err.message }); }
});

module.exports = router;
