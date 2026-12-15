// =============================================================================
// HolyOS — Daňový doklad k přijaté platbě (DPPP)
// =============================================================================
//
// Po spárování bankovní platby se zálohovou fakturou (proforma_issued, AR) vzniká
// podle zákona o DPH samostatný daňový doklad k přijaté platbě (typ 'tax_receipt',
// řada DD). Tato služba ho vytváří AUTOMATICKY a IDEMPOTENTNĚ.
//
// Zásady (dle zadání):
//   • §2  každý doklad je samostatný (DPPP je NOVÝ dokument, ne úprava zálohové),
//   • §10 trigger = PAYMENT MATCHED,
//   • §11 DUZP = skutečné datum přijetí úplaty (datum bank. transakce),
//   • §16 idempotence: 1 (platba × zálohová) → max 1 DPPP,
//   • §29 vytvoření dokladu v transakci; e-mail až po commitu (guarded).
//
// Odeslání zákazníkovi je za pojistkou env `DEPOSIT_TAX_AUTO_SEND==='1'`.
// Bez ní se DPPP jen vytvoří (delivery_status='not_sent') a odešle se ručně.

'use strict';

const { prisma: defaultPrisma } = require('../../config/database');
const { generateInvoiceNumber } = require('./invoice-numbering');

// Zálohu uhrazenou daňovým dokladem promítnout do rozložení plateb objednávky (splátka „zaplaceno"),
// aby ji finální faktura odečetla. Jen když DPPP pokrývají celou zálohu.
async function syncSplatka(prisma, proformaId) {
  try {
    const src = await prisma.invoice.findUnique({ where: { id: proformaId }, select: { id: true, total: true } });
    if (!src) return;
    const dd = await prisma.invoice.findMany({ where: { type: 'tax_receipt', parent_invoice_id: proformaId, status: { not: 'cancelled' } }, select: { total: true, date_taxable: true } });
    const sum = dd.reduce((s, x) => s + Number(x.total), 0);
    if (sum < Number(src.total) - 0.01) return;
    const last = dd.map((x) => x.date_taxable).filter(Boolean).sort().pop() || new Date();
    await prisma.orderPayment.updateMany({ where: { invoice_id: proformaId, paid: false }, data: { paid: true, paid_at: last } });
  } catch (e) { console.warn('[deposit-tax-doc] splátka:', e.message); }
}

function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }

// Sazba DPH odvozená ze zálohové faktury (poměr total/subtotal), fallback dle režimu.
function deriveVatRate(src) {
  if (src.vat_regime && src.vat_regime !== 'standard') return 0; // reverse_charge, non_vat_payer, …
  const sub = Number(src.subtotal), tot = Number(src.total);
  if (sub > 0 && tot > 0) {
    const r = Math.round((tot / sub - 1) * 100);
    if (Number.isFinite(r) && r >= 0) return r;
  }
  return 21;
}

/**
 * Vytvoří (idempotentně) daňové doklady k přijaté platbě pro všechny zálohové
 * faktury, na které byla platba alokována. Voláno PO commitu spárování.
 * @param {number} paymentId
 * @param {object} [opts] { prisma }
 * @returns {Promise<Array<{id:number, invoice_number?:string, created?:boolean, skipped?:boolean}>>}
 */
async function createDepositTaxDocsForPayment(paymentId, opts = {}) {
  const prisma = opts.prisma || defaultPrisma;
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      bank_transaction: { select: { id: true, transaction_date: true, value_date: true } },
      allocations: { include: { invoice: true } },
    },
  });
  if (!payment) return [];

  const results = [];
  for (const alloc of payment.allocations) {
    const src = alloc.invoice;
    // Jen zálohové faktury VYDANÉ zákazníkovi (AR proforma_issued).
    if (!src || src.direction !== 'ar' || src.type !== 'proforma_issued') continue;
    // Zálohy z Best Series 2.0: místo DPPP se po zaplacení vystavuje finální faktura (services/bs2-billing)
    if (src.source === 'bs2_products') continue;
    const gross = Number(alloc.amount);
    if (!(gross > 0)) continue;

    // Idempotence: existuje už DPPP pro (tuto platbu, tuto zálohovou)?
    const existing = await prisma.invoice.findFirst({
      where: { type: 'tax_receipt', source_payment_id: payment.id, parent_invoice_id: src.id },
      select: { id: true, invoice_number: true },
    });
    if (existing) { results.push({ id: existing.id, invoice_number: existing.invoice_number, skipped: true }); continue; }

    const rate = deriveVatRate(src);
    const base = rate > 0 ? round2(gross / (1 + rate / 100)) : gross;
    const vat = round2(gross - base);
    // §11 DUZP = skutečné datum přijetí úplaty (bank. transakce), ne import/spárování.
    const received = payment.bank_transaction?.transaction_date
      || payment.bank_transaction?.value_date
      || payment.executed_date
      || new Date();

    const data = {
      type: 'tax_receipt',
      direction: 'ar',
      invoice_role: 'deposit_tax',
      company_id: src.company_id,
      order_id: src.order_id || null,
      parent_invoice_id: src.id,
      source_payment_id: payment.id,
      source_bank_transaction_id: payment.bank_transaction_id || null,
      currency: src.currency,
      exchange_rate: src.exchange_rate,
      subtotal: base,
      vat_amount: vat,
      total: gross,
      paid_amount: gross, // DPPP vzniká z již přijaté platby → uhrazeno
      vat_regime: src.vat_regime,
      date_issued: new Date(),
      date_taxable: received,
      date_due: received,
      payment_method: 'bank_transfer',
      variable_symbol: src.variable_symbol || null,
      partner_bank_account: src.partner_bank_account || null,
      partner_iban: src.partner_iban || null,
      status: 'issued',
      delivery_status: 'not_sent',
      source: 'auto_payment_match',
      note: 'Daňový doklad k přijaté platbě k zálohové faktuře ' + src.invoice_number,
    };

    try {
      const dppp = await prisma.$transaction(async (tx) => {
        const number = await generateInvoiceNumber('tax_receipt', { prisma: tx });
        return tx.invoice.create({
          data: {
            ...data,
            invoice_number: number,
            items: {
              create: [{
                line_order: 1,
                description: 'Přijatá úplata k zálohové faktuře ' + src.invoice_number,
                quantity: 1, unit: 'ks', unit_price: base, vat_rate: rate,
                subtotal: base, vat_amount: vat, total: gross,
              }],
            },
          },
        });
      });
      results.push({ id: dppp.id, invoice_number: dppp.invoice_number, created: true });
      await syncSplatka(prisma, src.id);
    } catch (e) {
      // P2002 = souběžné vytvoření stejného DPPP → ber jako již vytvořený (idempotence).
      if (e && e.code === 'P2002') {
        const dup = await prisma.invoice.findFirst({
          where: { type: 'tax_receipt', source_payment_id: payment.id, parent_invoice_id: src.id },
          select: { id: true, invoice_number: true },
        });
        if (dup) { results.push({ id: dup.id, invoice_number: dup.invoice_number, skipped: true }); continue; }
      }
      console.warn('[deposit-tax-doc] create failed for záloha', src.invoice_number, e.message);
    }
  }
  return results;
}

/**
 * Ruční vystavení DPPP k zálohové faktuře vydané — když platba nepřišla přes spárovanou
 * bankovní transakci (hotovost, platba na jiný účet, zápočet…). DUZP = zadané datum přijetí.
 * Částka výchozí = zbytek zálohy, na který ještě DPPP nevznikl. Zálohu označí jako uhrazenou.
 * @param {number} invoiceId  id zálohové faktury vydané (proforma_issued, AR)
 * @param {object} [opts] { prisma, date, amount, userId }
 */
async function createDepositTaxDocManual(invoiceId, opts = {}) {
  const prisma = opts.prisma || defaultPrisma;
  const src = await prisma.invoice.findUnique({ where: { id: invoiceId } });
  if (!src) throw Object.assign(new Error('Doklad nenalezen'), { status: 404 });
  if (src.direction !== 'ar' || src.type !== 'proforma_issued') throw Object.assign(new Error('Daňový doklad k platbě se vystavuje jen k zálohové faktuře vydané'), { status: 400 });
  if (src.status === 'cancelled') throw Object.assign(new Error('Zálohová faktura je zrušená'), { status: 400 });
  const prev = await prisma.invoice.findMany({ where: { type: 'tax_receipt', parent_invoice_id: src.id, status: { not: 'cancelled' } }, select: { total: true } });
  const done = round2(prev.reduce((s, x) => s + Number(x.total), 0));
  const zbyva = round2(Number(src.total) - done);
  const gross = opts.amount != null && opts.amount !== '' ? round2(Number(opts.amount)) : zbyva;
  if (!(gross > 0)) throw Object.assign(new Error(zbyva <= 0 ? 'K této záloze už je daňový doklad na celou částku' : 'Zadejte kladnou částku'), { status: 400 });
  if (gross > zbyva + 0.01) throw Object.assign(new Error('Částka je vyšší než zbývající nevyúčtovaná část zálohy (' + zbyva + ' ' + src.currency + ')'), { status: 400 });
  const received = opts.date ? new Date(opts.date) : new Date();
  if (isNaN(received)) throw Object.assign(new Error('Neplatné datum přijetí platby'), { status: 400 });
  const rate = deriveVatRate(src);
  const base = rate > 0 ? round2(gross / (1 + rate / 100)) : gross;
  const vat = round2(gross - base);
  const dppp = await prisma.$transaction(async (tx) => {
    const number = await generateInvoiceNumber('tax_receipt', { prisma: tx });
    const inv = await tx.invoice.create({ data: {
      type: 'tax_receipt', direction: 'ar', invoice_role: 'deposit_tax', company_id: src.company_id, order_id: src.order_id || null,
      parent_invoice_id: src.id, currency: src.currency, exchange_rate: src.exchange_rate,
      subtotal: base, vat_amount: vat, total: gross, paid_amount: gross, vat_regime: src.vat_regime,
      date_issued: new Date(), date_taxable: received, date_due: received, payment_method: 'bank_transfer',
      variable_symbol: src.variable_symbol || null, partner_bank_account: src.partner_bank_account || null, partner_iban: src.partner_iban || null,
      status: 'issued', delivery_status: 'not_sent', source: 'manual', created_by_user_id: opts.userId || null,
      note: 'Daňový doklad k přijaté platbě k zálohové faktuře ' + src.invoice_number + ' (vystaveno ručně)',
      invoice_number: number,
      items: { create: [{ line_order: 1, description: 'Přijatá úplata k zálohové faktuře ' + src.invoice_number, quantity: 1, unit: 'ks', unit_price: base, vat_rate: rate, subtotal: base, vat_amount: vat, total: gross }] },
    } });
    // záloha: připsat přijatou částku, při plné úhradě „zaplaceno"
    const paidNow = round2(Number(src.paid_amount || 0) + gross);
    await tx.invoice.update({ where: { id: src.id }, data: { paid_amount: paidNow, ...(paidNow >= Number(src.total) - 0.01 ? { status: 'paid' } : {}) } });
    return inv;
  });
  await syncSplatka(prisma, src.id);
  return { id: dppp.id, invoice_number: dppp.invoice_number, total: gross, created: true };
}

/**
 * Odešle DPPP zákazníkovi e-mailem (PDF v příloze) a zaeviduje výsledek.
 * Idempotentní vůči existenci dokladu — NEVYTVÁŘÍ nový doklad, jen odesílá.
 * @param {number} invoiceId
 * @param {object} [opts] { prisma }
 */
async function sendDepositTaxDoc(invoiceId, opts = {}) {
  const prisma = opts.prisma || defaultPrisma;
  const { getOurCompany } = require('../settings');
  const { generateInvoicePdf } = require('../pdf/invoice-pdf');
  const { sendMail } = require('../email');

  const inv = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: { company: true, items: true, order: { select: { customer_email: true } } },
  });
  if (!inv || inv.type !== 'tax_receipt') return { ok: false, reason: 'not_tax_receipt' };

  const to = (inv.company && inv.company.email) || (inv.order && inv.order.customer_email) || null;
  await prisma.invoice.update({ where: { id: invoiceId }, data: { delivery_status: 'queued', send_attempts: { increment: 1 } } });
  if (!to) {
    await prisma.invoice.update({ where: { id: invoiceId }, data: { delivery_status: 'failed', send_error: 'Chybí fakturační e-mail zákazníka' } });
    return { ok: false, reason: 'no_email' };
  }
  try {
    const our = await getOurCompany();
    const pdf = await generateInvoicePdf(inv, our);
    const subject = 'Daňový doklad k přijaté platbě ' + inv.invoice_number;
    const body = 'Dobrý den,\n\nv příloze zasíláme daňový doklad k přijaté platbě č. ' + inv.invoice_number +
      (inv.parent_invoice_id ? '' : '') + '.\n\nS pozdravem\n' + ((our && our.name) || 'Best Series s.r.o.');
    const from = (our && our.email) || null;
    const result = await sendMail({
      audience: 'customer', from, to, subject, body,
      attachments: [{ filename: inv.invoice_number + '.pdf', content: pdf, contentType: 'application/pdf' }],
    });
    if (!result || !result.sent) {
      const reason = (result && (result.skipped || result.error)) || 'unknown';
      await prisma.invoice.update({ where: { id: invoiceId }, data: { delivery_status: 'failed', send_error: String(reason).slice(0, 1000), sent_to: to } });
      return { ok: false, reason: 'send_failed', error: reason };
    }
    await prisma.invoice.update({
      where: { id: invoiceId },
      data: { delivery_status: 'sent', sent_at: new Date(), sent_to: to, send_error: null, send_message_id: (result && result.messageId) || null },
    });
    return { ok: true };
  } catch (e) {
    await prisma.invoice.update({ where: { id: invoiceId }, data: { delivery_status: 'failed', send_error: String(e.message || e).slice(0, 1000), sent_to: to } });
    return { ok: false, reason: 'send_failed', error: e.message };
  }
}

/**
 * Kompletní automatika po spárování platby: vytvoř DPPP a (za pojistkou) odešli.
 * Bezpečné volat best-effort po commitu spárování. Nikdy nevyhazuje.
 * Odeslání jen když env DEPOSIT_TAX_AUTO_SEND==='1'.
 */
async function processPaymentForDepositTaxDocs(paymentId, opts = {}) {
  try {
    // Best Series 2.0: finální faktura k zaplacené záloze + e-mail (nezávisle na DEPOSIT_TAX_AUTO_SEND)
    require('../bs2-billing').processPayment(paymentId).catch((e) => console.warn('[bs2-billing] processPayment:', e.message));
    // Reklamace praní: zaplacený dobropis → žádost „Zaplaceno" + e-mail s dobropisem zákazníkovi
    require('../../routes/wash-complaints.routes').processPaymentForRefunds(paymentId).catch((e) => console.warn('[wash-refund] processPayment:', e.message));
    const created = await createDepositTaxDocsForPayment(paymentId, opts);
    const autoSend = process.env.DEPOSIT_TAX_AUTO_SEND === '1';
    if (autoSend) {
      for (const r of created) {
        if (r && r.created && r.id) {
          await sendDepositTaxDoc(r.id, opts).catch((e) => console.warn('[deposit-tax-doc] send failed', r.id, e.message));
        }
      }
    }
    return created;
  } catch (e) {
    console.warn('[deposit-tax-doc] processPayment failed', paymentId, e.message);
    return [];
  }
}

module.exports = {
  createDepositTaxDocManual,
  createDepositTaxDocsForPayment,
  sendDepositTaxDoc,
  processPaymentForDepositTaxDocs,
  deriveVatRate,
};
