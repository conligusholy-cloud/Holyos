// HolyOS — E-mail ingest pro faktury přes Microsoft Graph API.
// Nahradili jsme původní IMAP/imapflow implementaci, protože Microsoft 365 2026
// neumožňuje IMAP.AccessAsApp spolehlivě pro všechny tenanty (MAPI logon selhává
// s "AuthenticationContext has no rights on this session" i po udělení FullAccess).
// Graph REST funguje plynule, vyžaduje permission Mail.ReadWrite nebo Mail.Read.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { prisma } = require('../config/database');
const { runPipeline, CONFIDENCE_THRESHOLDS } = require('./ocr/pipeline');
const { sendMail: smtpSendMail } = require('./email');
const msGraph = require('./ms-graph-client');
const msOAuth2 = require('./ms-oauth2');
const { logAudit } = require('./audit');
const linkFetch = require('./invoice-link-fetch');

const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, '..', 'data', 'storage');
const INVOICE_INGEST_SUBDIR = 'invoices-incoming';

function isImapConfigured() {
  // Ponecháváme název funkce kvůli zpětné kompatibilitě (email-ingest-worker)
  // ale ve skutečnosti kontroluje konfiguraci Graph API.
  return !!(process.env.INVOICE_IMAP_USER && msOAuth2.isConfigured());
}

// ────────────────────────────────────────────────────────────────────────────
// Storage pro přílohy
// ────────────────────────────────────────────────────────────────────────────

function ensureIngestDir() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const dir = path.join(STORAGE_DIR, INVOICE_INGEST_SUBDIR, String(y), m);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sanitizeFilename(name) {
  return String(name || 'file').replace(/[^\w\-\.\s]/g, '_').slice(0, 120);
}

function isInvoiceCandidate(filename, contentType) {
  const n = (filename || '').toLowerCase();
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('application/pdf')) return true;
  if (ct.startsWith('image/')) return true;
  if (n.endsWith('.pdf') || n.endsWith('.png') || n.endsWith('.jpg') || n.endsWith('.jpeg') || n.endsWith('.webp')) return true;
  return false;
}

// ────────────────────────────────────────────────────────────────────────────
// Detekce a stažení faktury z odkazu v těle (Fáze 3 — rozšíření 2026-04-27)
// Některé portály posílají fakturu jen jako URL (např. Nayax, Aircall, atd.)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Najde URL kandidáty na fakturu v HTML/textovém těle e-mailu.
 * Score: PDF link = 10, "invoice|faktura|download|stahnout|attachment" v URL = 5.
 * @returns {Array<{url, score}>} unikátní top 5 podle score
 */
function extractInvoiceLinksFromBody(html, text) {
  const haystack = (html || '') + '\n' + (text || '');
  if (!haystack.trim()) return [];
  const urlRegex = /https?:\/\/[^\s"'<>)]+/gi;
  const urls = [...haystack.matchAll(urlRegex)].map(m => linkFetch.normUrl(m[0]));
  const seen = new Map();
  for (const u of urls) {
    let score = 0;
    if (/\.pdf(\?|$|#)/i.test(u)) score += 10;
    if (/invoice|faktur|attachment|download|stahnout|st%c3%a1hnout/i.test(u)) score += 5;
    if (/stripe\.com\/(i|invoice|receipts?)\//i.test(u)) score += 8; // Stripe faktura/účtenka (Anthropic, OpenAI…)
    if (score > 0 && !seen.has(u)) seen.set(u, { url: u, score });
  }
  return linkFetch.preferInvoiceLinks([...seen.values()].sort((a, b) => b.score - a.score)).slice(0, 5);
}

/**
 * Stáhne PDF/obrázek z URL (max 20 MB, timeout 30 s, follow redirects).
 * Uloží jako EmailAttachment (source='link_download', source_url=URL).
 * @returns {Promise<EmailAttachment|null>} null pokud neúspěšné nebo není kandidát
 */
async function downloadInvoiceFromLink(url, ingestId, targetDir) {
  try {
    // Přímý PDF/obrázek, nebo HTML stránka (Stripe apod.), ze které se PDF dohledá
    const doc = await linkFetch.fetchInvoiceDocument(url);
    if (!doc) {
      console.warn(`[email-ingest] Link download ${url} → žádný dokument k načtení`);
      return null;
    }
    const buffer = doc.buffer;
    const contentType = doc.contentType;
    const filename = doc.filename;
    if (!isInvoiceCandidate(filename, contentType)) {
      console.warn(`[email-ingest] Link ${url} → ${contentType}, není faktura-kandidát, přeskakuji`);
      return null;
    }

    const safeName = `${ingestId}-${Date.now()}-${sanitizeFilename(filename)}`;
    const filePath = path.join(targetDir, safeName);
    fs.writeFileSync(filePath, buffer);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    return prisma.emailAttachment.create({
      data: {
        email_ingest_id: ingestId,
        filename,
        content_type: contentType || 'application/pdf',
        size_bytes: buffer.length,
        file_path: filePath,
        source: 'link_download',
        source_url: url.slice(0, 1000),
        sha256,
        is_invoice_candidate: true,
      },
    });
  } catch (err) {
    console.error(`[email-ingest] Link download ${url} selhal:`, err.message);
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Hlavní fetch loop
// ────────────────────────────────────────────────────────────────────────────

async function fetchNew({ markSeen = true } = {}) {
  if (!isImapConfigured()) {
    return { ok: false, reason: 'Microsoft Graph není nakonfigurovaný (chybí INVOICE_IMAP_USER nebo AZURE_* v .env)' };
  }

  const user = process.env.INVOICE_IMAP_USER;
  const stats = {
    fetched: 0, parsed: 0, saved_ingests: 0, invoices_created: 0,
    skipped: 0, errors: [], auth_mode: 'graph',
  };

  let messages;
  try {
    messages = await msGraph.listUnreadMessages(user, { top: 50, includeAttachments: true });
  } catch (err) {
    console.error('[email-ingest] Graph listUnreadMessages selhal:', err.message);
    return { ok: false, error: err.message, ...stats };
  }

  stats.fetched = messages.length;
  if (messages.length === 0) {
    return { ok: true, ...stats };
  }

  for (const msg of messages) {
    try {
      await processMessage(user, msg);
      stats.parsed++;
      if (markSeen) {
        await msGraph.markAsRead(user, msg.id);
      }
    } catch (err) {
      console.error('[email-ingest] Chyba zpracování zprávy', msg.id, err);
      stats.errors.push({ id: msg.id, message: err.message });
    }
  }

  return { ok: true, ...stats };
}

// ────────────────────────────────────────────────────────────────────────────
// Zpracování jedné zprávy
// ────────────────────────────────────────────────────────────────────────────

async function processMessage(userPrincipalName, msg) {
  const messageId = msg.internetMessageId || `graph:${msg.id}`;

  // Check duplikace podle messageId
  const existing = await prisma.emailIngest.findUnique({ where: { message_id: messageId } });
  if (existing) return existing;

  const fromAddr = msg.from?.emailAddress?.address || 'unknown';
  const fromName = msg.from?.emailAddress?.name || null;
  const toAddr = msg.toRecipients?.[0]?.emailAddress?.address || userPrincipalName;

  // Vytvořit EmailIngest
  const ingest = await prisma.emailIngest.create({
    data: {
      mailbox: userPrincipalName,
      message_id: messageId,
      thread_id: msg.conversationId || null,
      from_email: fromAddr,
      from_name: fromName,
      to_email: toAddr,
      subject: msg.subject || '(bez předmětu)',
      body_text: msg.body?.contentType === 'text' ? String(msg.body.content).slice(0, 50000) : (msg.bodyPreview || null),
      body_html: msg.body?.contentType === 'html' ? String(msg.body.content).slice(0, 100000) : null,
      received_at: msg.receivedDateTime ? new Date(msg.receivedDateTime) : new Date(),
      status: 'parsing',
      attempts: 0,
    },
  });

  // Pravidla příjmu (Účetní doklady → Statistika e-mailů): ignorovaný odesílatel / klíčové slovo v předmětu
  // → zapíše se jako „ignored" (zůstane v logu), bez OCR a bez upozornění odesílateli.
  try {
    const { getSetting } = require('./settings');
    const rules = (await getSetting('accounting.email_ingest.rules', { type: 'json', defaultValue: {} })) || {};
    const from = String(fromAddr || '').toLowerCase(); const subj = String(msg.subject || '').toLowerCase();
    const hitSender = (rules.ignore_senders || []).find((s) => s && (s.startsWith('@') ? from.endsWith(s) : from === s));
    const hitSubj = !hitSender && (rules.ignore_subject_keywords || []).find((w) => w && subj.includes(w));
    if (hitSender || hitSubj) {
      await prisma.emailIngest.update({ where: { id: ingest.id }, data: { status: 'ignored', confidence: 0, note: 'Ignorováno pravidlem: ' + (hitSender ? 'odesílatel ' + hitSender : 'předmět obsahuje „' + hitSubj + '"') } });
      return ingest;
    }
  } catch (e) { console.warn('[email-ingest] pravidla příjmu:', e.message); }

  // Stáhnout a uložit přílohy
  const targetDir = ensureIngestDir();
  const savedAttachments = [];

  const rawAttachments = (msg.attachments || []).filter(a =>
    a['@odata.type'] === '#microsoft.graph.fileAttachment' && !a.isInline
  );

  for (const att of rawAttachments) {
    try {
      const file = await msGraph.downloadAttachment(userPrincipalName, msg.id, att.id);
      if (!file) continue;

      // Drobné obrázky (loga, tracking pixely, podpisy do ~10 kB) nejsou faktury — jen by zahltily OCR a shodily jistotu
      const tinyImage = /^image\//i.test(file.contentType || '') && file.buffer.length < 10 * 1024;
      const candidate = isInvoiceCandidate(file.name, file.contentType) && !tinyImage;
      const filename = `${ingest.id}-${Date.now()}-${sanitizeFilename(file.name || 'attachment')}`;
      const filePath = path.join(targetDir, filename);
      fs.writeFileSync(filePath, file.buffer);
      const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');

      const rec = await prisma.emailAttachment.create({
        data: {
          email_ingest_id: ingest.id,
          filename: file.name || filename,
          content_type: file.contentType || 'application/octet-stream',
          size_bytes: file.buffer.length,
          file_path: filePath,
          source: 'attachment',
          sha256,
          is_invoice_candidate: candidate,
        },
      });
      savedAttachments.push(rec);
    } catch (err) {
      console.error('[email-ingest] Download attachment selhal:', err.message);
    }
  }

  let candidates = savedAttachments.filter(a => a.is_invoice_candidate);

  // Fáze 3 rozšíření: VŽDYCKY zkus odkazy v těle (i když máme přílohy — ty mohou
  // být jen logo/banner, skutečná faktura je v URL).
  // Skip jen pokud už máme stahnutý link z předchozího běhu (sha256 nebo source_url match).
  const links = extractInvoiceLinksFromBody(msg.body?.content, msg.bodyPreview);
  if (links.length > 0) {
    const existingLinks = new Set(
      savedAttachments.filter(a => a.source === 'link_download' && a.source_url).map(a => a.source_url)
    );
    const newLinks = links.filter(l => !existingLinks.has(l.url));
    if (newLinks.length > 0) {
      console.log(`[email-ingest] Mail "${msg.subject}" — zkouším ${newLinks.length} odkazů (z ${links.length} celkem, ${candidates.length} stávajících příloh-kandidátů).`);
      for (const { url } of newLinks) {
        const downloaded = await downloadInvoiceFromLink(url, ingest.id, targetDir);
        if (downloaded) {
          savedAttachments.push(downloaded);
          candidates.push(downloaded);
          console.log(`[email-ingest] Stažena faktura z odkazu: ${downloaded.filename} (${downloaded.size_bytes} B)`);
        }
      }
    }
  }

  if (candidates.length === 0) {
    await prisma.emailIngest.update({
      where: { id: ingest.id },
      data: { status: 'unreadable', confidence: 0, sender_notify_reason: 'Žádná čitelná příloha ani odkaz na fakturu' },
    });
    await notifySenderUnreadable(
      userPrincipalName, fromAddr, msg,
      'V e-mailu nebyla nalezena čitelná příloha ani odkaz na fakturu (PDF / obrázek).'
    );
    return ingest;
  }

  await prisma.emailIngest.update({ where: { id: ingest.id }, data: { status: 'extracting' } });
  return await runPipelineAndFinalize(ingest, candidates, {
    notifyContext: { userPrincipalName, fromAddr, msg },
  });
}

/**
 * Společná logika: pro každou přílohu spustí OCR pipeline, vytvoří Invoice
 * pro každý platný kandidát (s duplicate prevention), zaktualizuje EmailIngest status.
 *
 * Používá se z processMessage (fetchNew flow) i z reprocessIngest (manual retry).
 */
async function runPipelineAndFinalize(ingest, candidates, opts = {}) {
  const { notifyContext = null } = opts;

  // Drobné obrázky (loga, ikony, tracking pixely do ~10 kB) nejsou faktury — vyřadit, ať nesráží průměrnou jistotu
  // a nepřebíjí skutečné PDF (starší ingesty je mají uložené jako kandidáty). Když by nezbylo nic, ponecháme původní seznam.
  const isTinyImage = (a) => /^image\//i.test(a.content_type || '') && (a.size_bytes || 0) < 10 * 1024;
  const realCandidates = candidates.filter((a) => !isTinyImage(a));
  if (realCandidates.length > 0) candidates = realCandidates;

  // Účtenka / potvrzení o platbě (Stripe „Receipt-…pdf") není samostatný doklad — patří k faktuře ze stejného e-mailu.
  // Má-li e-mail i fakturu, účtenka se nezpracovává (zůstane uložená jako příloha e-mailu, ke kterému je faktura navázaná).
  const isReceiptDoc = (a) => /receipt|účtenk|uctenk|potvrzen[ií] (o )?(platb|přijetí|prijeti)/i.test(a.filename || '');
  const nonReceipts = candidates.filter((a) => !isReceiptDoc(a));
  const skippedReceipts = nonReceipts.length > 0 ? candidates.filter(isReceiptDoc) : [];
  if (skippedReceipts.length > 0) candidates = nonReceipts;

  const results = [];
  const total = candidates.length;
  for (let i = 0; i < candidates.length; i++) {
    const att = candidates[i];
    try {
      const result = await runPipeline(att.file_path, {
        email_ingest_id: ingest.id,
        attachment_id: att.id,
        progress_offset: i / total,         // 0, 0.5 (pro 2 přílohy)
        progress_scale: 1 / total,           // 0.5 (pro 2 přílohy)
        attachment_idx: i + 1,
        total_attachments: total,
      });
      results.push({ ...result, attachment: att });
    } catch (err) {
      console.error('[email-ingest] OCR selhalo na', att.file_path, err);
    }
  }

  if (results.length === 0) {
    await prisma.emailIngest.update({
      where: { id: ingest.id },
      data: { status: 'unreadable', confidence: 0, sender_notify_reason: 'OCR selhalo na všech přílohách' },
    });
    if (notifyContext) {
      await notifySenderUnreadable(notifyContext.userPrincipalName, notifyContext.fromAddr, notifyContext.msg, 'Přílohy se nepodařilo přečíst.');
    }
    return { ingest, invoices: [], skippedDuplicates: [], results };
  }

  // Přílohy, ze kterých OCR nevyčetla žádnou částku ani číslo dokladu (screenshoty, ikony, loga), nejsou faktury.
  // Pokud e-mail obsahuje aspoň jeden skutečný doklad, takové výsledky zahodíme — jinak by vznikaly prázdné faktury na 0 Kč.
  const isJunkResult = (r) => !(Number(r.header && r.header.total) > 0) && !(r.header && r.header.external_number);
  if (results.some((r) => !isJunkResult(r))) {
    for (let i = results.length - 1; i >= 0; i--) if (isJunkResult(results[i])) results.splice(i, 1);
  }

  const createdInvoices = [];
  const skippedDuplicates = [];
  const lowConfidenceResults = [];
  const awaitingReviewResults = [];
  const nonInvoiceResults = [];

  for (const result of results) {
    if (result.recommendation === 'unreadable') {
      lowConfidenceResults.push(result);
      continue;
    }
    if (result.duplicate?.strongMatch) {
      skippedDuplicates.push({
        attachment_id: result.attachment.id,
        attachment_name: result.attachment.filename,
        existing_invoice_ids: (result.duplicate.matches || []).map(m => m.id),
        existing_invoice_number: (result.duplicate.matches || [])[0] && result.duplicate.matches[0].invoice_number,
        reason: 'stejné číslo dokladu ' + ((result.header && result.header.external_number) || '') + ' u stejného dodavatele',
      });
      console.log(`[email-ingest] Duplikát z přílohy ${result.attachment.filename} (existuje invoice ${result.duplicate.matches[0]?.invoice_number}). Přeskakuji.`);
      continue;
    }
    // Bezpečnostní brzda: OCR direction-detekce je podezřelá → fakturu nevyrobíme
    // automaticky. EmailIngest skončí v `awaiting_review` (tab Aktivní) a uživatel
    // musí v UI ručně schválit směr a založit fakturu. Past z 2026-04-27 (BestDrive
    // HROMADNÁ FAKTURA, atypický small-print layout dodavatele).
    // Doklad není vystaven na nás (odběratel je jiná firma) → nezakládat vůbec, ani ke kontrole.
    if (result.not_ours) {
      result.ignore_note = result.not_ours_reason;
      nonInvoiceResults.push(result);
      console.log(`[email-ingest] ${result.attachment.filename}: ${result.not_ours_reason}`);
      continue;
    }
    if (result.direction_suspicious) {
      awaitingReviewResults.push(result);
      console.log(`[email-ingest] Direction sanity check selhal pro ${result.attachment.filename}: ${result.direction_reason}. Posílám do awaiting_review.`);
      continue;
    }
    // Není to faktura (soupis/přehled faktur, výpis, upomínka, objednávka…) → doklad se nezakládá vůbec.
    const hdr = result.header || {};
    if (/^(statement|other)$/i.test(String(hdr.document_kind || ''))) {
      nonInvoiceResults.push(result);
      console.log(`[email-ingest] ${result.attachment.filename} není faktura (document_kind=${hdr.document_kind}) — doklad nezakládám.`);
      continue;
    }
    // Skutečná faktura má číslo dokladu nebo aspoň VS. Když chybí obojí, je to pravděpodobně soupis/přehled → ruční ověření, nezakládat.
    if (!String(hdr.external_number || '').trim() && !String(hdr.variable_symbol || '').trim()) {
      result.direction_reason = 'Na dokladu chybí číslo faktury i variabilní symbol — pravděpodobně to není faktura (soupis, přehled). Ověř ručně.';
      awaitingReviewResults.push(result);
      continue;
    }
    // Dodavatel, který se platí VŽDY kartou (Autodesk, Anthropic…): seznam v nastavení + naučené z dřívějších faktur (karta u téže firmy).
    const cardSupplier = await isCardSupplier(result);
    if (cardSupplier) result.header.payment_method = 'card';
    // Úhrada převodem musí mít číslo účtu (z dokladu, nebo z karty společnosti). Bez něj by nešlo zaplatit → ruční doplnění.
    {
      const payM = (hdr.payment_method || 'bank_transfer');
      const paidSig = cardSupplier || hdr.paid_by_card === true || payM === 'card' || payM === 'cash' || skippedReceipts.length > 0;
      if (result.direction === 'ap' && !paidSig && payM === 'bank_transfer' && !hdr.partner_bank_account && !hdr.partner_iban) {
        let known = null;
        if (result.matched_company_id) { try { const c = await prisma.company.findUnique({ where: { id: result.matched_company_id }, select: { bank_account: true } }); known = c && c.bank_account; } catch (e) { /* bez účtu z karty */ } }
        if (known) { result.header.partner_bank_account = known; }
        else {
          result.direction_reason = 'Úhrada převodem, ale na dokladu chybí číslo účtu dodavatele — doplň ručně.';
          awaitingReviewResults.push(result);
          continue;
        }
      }
    }
    // Pojistka proti duplicitám i bez rozpoznané firmy (zahraniční dodavatel bez IČO → „Neznámý dodavatel"):
    // stejné externí číslo, nebo stejná částka + měna + datum (Stripe posílá k jedné platbě fakturu i účtenku).
    try {
      const dup = await findExistingInvoiceDuplicate(result);
      if (dup) {
        skippedDuplicates.push({
          attachment_id: result.attachment.id,
          attachment_name: result.attachment.filename,
          existing_invoice_ids: [dup.id],
          existing_invoice_number: dup.invoice_number,
          reason: dup.reason,
        });
        console.log(`[email-ingest] Duplikát (externí č./částka+datum) z ${result.attachment.filename} — už existuje ${dup.invoice_number}. Přeskakuji.`);
        continue;
      }
    } catch (e) { console.warn('[email-ingest] kontrola duplicit selhala:', e.message); }
    try {
      // Důkaz o zaplacení kartou: účtenka (Receipt) ve stejném e-mailu, nebo předmět „receipt/účtenka/platba přijata"
      const subj = String(ingest.subject || '');
      const subjectPaid = /receipt|účtenk|uctenk|payment (received|successful)|platba (přijata|proběhla)/i.test(subj) && !/unsuccessful|failed|declined|nepodař|selhal|zamítnut/i.test(subj);
      const invoice = await createInvoiceFromResult(result, ingest, { paidEvidence: skippedReceipts.length > 0 || subjectPaid || cardSupplier });
      createdInvoices.push(invoice);
      await prisma.ocrExtraction.updateMany({
        where: {
          email_ingest_id: ingest.id,
          attachment_id: result.attachment.id,
          invoice_id: null,
        },
        data: { invoice_id: invoice.id },
      });
    } catch (err) {
      console.error('[email-ingest] Vytvoření Invoice selhalo:', err);
      lowConfidenceResults.push(result);
    }
  }

  const avgConfidence = results.reduce((s, r) => s + (r.composite_confidence || 0), 0) / results.length;

  if (createdInvoices.length > 0) {
    const noteParts = [];
    if (skippedDuplicates.length > 0) noteParts.push(`Vytvořeno ${createdInvoices.length} faktur, přeskočeno ${skippedDuplicates.length} duplikátů.`);
    if (skippedReceipts.length > 0) noteParts.push(`Účtenka (${skippedReceipts.map((a) => a.filename).join(', ')}) je přiložena k faktuře, samostatný doklad nevznikl.`);
    const note = noteParts.length ? noteParts.join(' ') : null;
    await prisma.emailIngest.update({
      where: { id: ingest.id },
      data: { status: 'linked_to_invoice', confidence: avgConfidence, note },
    });
    logAudit({
      action: 'create', entity: 'email_ingest', entity_id: ingest.id,
      description: `📧 ${ingest.subject?.slice(0, 60) || ''} → vytvořeno ${createdInvoices.length} faktur (${createdInvoices.map(i => i.invoice_number).join(', ')}), přeskočeno ${skippedDuplicates.length} duplikátů`,
      user: { username: 'system', display_name: 'Email ingest' },
    }).catch(() => {});
    return { ingest, invoices: createdInvoices, skippedDuplicates, results };
  }

  if (skippedDuplicates.length > 0 && lowConfidenceResults.length === 0 && awaitingReviewResults.length === 0) {
    await prisma.emailIngest.update({
      where: { id: ingest.id },
      data: {
        status: 'duplicate',
        confidence: avgConfidence,
        note: (`Všechny faktury (${skippedDuplicates.length}) jsou duplikáty existujících záznamů: ` + skippedDuplicates.map((d) => `${d.attachment_name} = ${d.existing_invoice_number || '#' + (d.existing_invoice_ids || [])[0]} (${d.reason || 'shoda'})`).join('; ')).slice(0, 900),
      },
    });
    logAudit({
      action: 'update', entity: 'email_ingest', entity_id: ingest.id,
      description: `🔁 ${ingest.subject?.slice(0, 60) || ''} → duplikát ${skippedDuplicates.length} faktur (existují v systému)`,
      user: { username: 'system', display_name: 'Email ingest' },
    }).catch(() => {});
    return { ingest, invoices: [], skippedDuplicates, results };
  }

  // Direction-suspicious větev — OCR si není jistá směrem (AP/AR), čekáme na manual review.
  // Toto je MEZIstav: faktura není vytvořená, ale e-mail není ani "nečitelný" — Tomáš
  // ho v UI Aktivní tabu otevře, schválí směr a založí fakturu ručně.
  // Všechny přílohy jsou „není faktura" (soupis, přehled, výpis…) → e-mail ignorovat, doklad nezakládat, odesílateli nic neposílat.
  if (nonInvoiceResults.length > 0 && awaitingReviewResults.length === 0 && lowConfidenceResults.length === 0) {
    await prisma.emailIngest.update({
      where: { id: ingest.id },
      data: { status: 'ignored', confidence: avgConfidence, note: (nonInvoiceResults.find((r) => r.ignore_note) || {}).ignore_note || 'Není faktura (soupis / přehled / výpis) — doklad nebyl založen.', sender_notify_reason: null },
    });
    logAudit({
      action: 'update', entity: 'email_ingest', entity_id: ingest.id,
      description: `🚫 ${ingest.subject?.slice(0, 60) || ''} → není faktura (${nonInvoiceResults.map((r) => r.attachment.filename).join(', ').slice(0, 120)}), doklad nezaložen`,
      user: { username: 'system', display_name: 'Email ingest' },
    }).catch(() => {});
    return { ingest, invoices: [], skippedDuplicates, results };
  }

  if (awaitingReviewResults.length > 0) {
    const reasons = awaitingReviewResults
      .map(r => r.direction_reason || 'OCR si není jistá směrem')
      .filter((v, i, a) => a.indexOf(v) === i)
      .join(' | ');
    await prisma.emailIngest.update({
      where: { id: ingest.id },
      data: {
        status: 'awaiting_review',
        confidence: avgConfidence,
        note: `Vyžaduje ruční ověření: ${reasons}`,
        sender_notify_reason: null,
      },
    });
    logAudit({
      action: 'update', entity: 'email_ingest', entity_id: ingest.id,
      description: `⚠️ ${ingest.subject?.slice(0, 60) || ''} → čeká na manuální schválení směru (${awaitingReviewResults.length} příloh): ${reasons.slice(0, 200)}`,
      user: { username: 'system', display_name: 'Email ingest' },
    }).catch(() => {});
    return { ingest, invoices: [], skippedDuplicates, results };
  }

  // Skutečná příčina (např. „Claude Vision selhal: …“ / nevalidní JSON / nepodporovaný formát) — ať je vidět v detailu i v auditu
  const failReason = lowConfidenceResults
    .map((r) => r.reason || (r.errors && r.errors[0] && r.errors[0].message) || '')
    .filter(Boolean).join(' | ').replace(/\s+/g, ' ').slice(0, 400);
  await prisma.emailIngest.update({
    where: { id: ingest.id },
    data: {
      status: 'unreadable',
      confidence: avgConfidence,
      sender_notify_reason: `Nízká důvěra extrakce (${Math.round(avgConfidence * 100)} %)` + (failReason ? ' — ' + failReason : ''),
    },
  });
  logAudit({
    action: 'update', entity: 'email_ingest', entity_id: ingest.id,
    description: `❌ ${ingest.subject?.slice(0, 60) || ''} → nečitelné (${results.length} příloh, průměrná důvěra ${Math.round(avgConfidence * 100)}%)` + (failReason ? ` — příčina: ${failReason.slice(0, 200)}` : ''),
    user: { username: 'system', display_name: 'Email ingest' },
  }).catch(() => {});
  if (notifyContext) {
    await notifySenderUnreadable(
      notifyContext.userPrincipalName, notifyContext.fromAddr, notifyContext.msg,
      `Žádný z ${results.length} příloh jsme nemohli spolehlivě přečíst (průměrná důvěra ${Math.round(avgConfidence * 100)} %).`
    );
  }
  return { ingest, invoices: [], skippedDuplicates, results };
}

// ────────────────────────────────────────────────────────────────────────────
// Vytvořit Invoice z výsledku pipeline
// ────────────────────────────────────────────────────────────────────────────

// Typ dokladu musí odpovídat směru: OCR občas vrátí „issued“ i u přijaté faktury (a naopak).
// Daňový doklad k přijaté platbě (dodavatel ho pošle po zaplacení zálohy) — pozná se i z textu, kdyby ho OCR označilo jako fakturu
const TAX_RECEIPT_RE = /da[ňn]ov[ýy]\s+doklad\s+(k|za)\s+(p[řr]ijat[ée]|zaplacen[ée])\s+platb|da[ňn]ov[ýy]\s+doklad\s+k\s+(z[áa]loze|platb[ěe])|doklad\s+o\s+p[řr]ijet[íi]\s+platby/i;
function looksLikeTaxReceipt(result) {
  const h = (result && result.header) || {};
  const txt = [h.document_title, h.title, ...((result && result.items) || []).map((i) => i && i.description)].filter(Boolean).join(' | ');
  return TAX_RECEIPT_RE.test(txt);
}
function typeForDirection(type, direction) {
  const t = String(type || '');
  if (t.startsWith('tax_receipt')) return direction === 'ap' ? 'tax_receipt_received' : 'tax_receipt';
  const base = t.startsWith('credit_note') ? 'credit_note' : t.startsWith('proforma') ? 'proforma' : '';
  const suffix = direction === 'ap' ? 'received' : 'issued';
  return base ? `${base}_${suffix}` : suffix;
}

async function createInvoiceFromResult(result, ingest, opts = {}) {
  const h = Object.assign({}, result.header || {});
  const direction = result.direction;
  if (direction === 'ap' && !String(h.type || '').startsWith('credit_note') && looksLikeTaxReceipt(result)) h.type = 'tax_receipt_received';
  h.type = typeForDirection(h.type, direction);
  const needsReview = result.recommendation === 'needs_review';
  // Přijatá faktura zaplacená kartou (Stripe, Anthropic, OpenAI…) → rovnou „zaplaceno", ať se nedostane do plateb a upomínek.
  const paidByCard = direction === 'ap' && (h.paid_by_card === true || h.payment_method === 'card' || !!opts.paidEvidence);
  // Hotovost = zaplaceno na místě (pokladní doklad, paragon) → také rovnou „zaplaceno".
  const paidByCash = direction === 'ap' && !paidByCard && h.payment_method === 'cash';
  // Přijatý daňový doklad k platbě = potvrzení už zaplacené zálohy → nic se neplatí, rovnou „zaplaceno"
  const paidByTaxReceipt = direction === 'ap' && h.type === 'tax_receipt_received';
  const paidNow = paidByCard || paidByCash || paidByTaxReceipt;
  const totalNum = Number(h.total || 0);

  // ─── Na faktuře odečtená uhrazená záloha (Požadavek #158) ─────────────────
  // Dodavatel pod součtem odečte zálohu, kterou jsme mu zaplatili dřív, takže
  // „Celkem k úhradě" je nižší než součet faktury — klidně i nula. `total`
  // zůstává částkou celé faktury (to je číslo pro DPH a pro účetní firmu),
  // odečtená záloha jde do `paid_amount`. Zbývá k úhradě se všude v HolyOSu
  // počítá jako total − paid_amount, takže na to naváže banka, příkazy i QR.
  //
  // Záloha se bere jen u přijatých faktur a jen když dává smysl: po odečtení
  // musí sedět to, co je na dokladu jako k úhradě, a nesmí přesáhnout součet.
  const zalohaRaw = Math.abs(Number(h.deposit_deducted || 0));
  const kUhradeRaw = h.amount_due == null ? null : Number(h.amount_due);
  let depositPaid = 0;
  if (direction === 'ap' && !paidNow && isFinite(zalohaRaw) && zalohaRaw > 0 && totalNum > 0) {
    depositPaid = Math.min(zalohaRaw, totalNum);
    // Kontrola proti „k úhradě" z dokladu — když si čísla odporují o víc než
    // korunu, OCR nejspíš přečetlo něco jiného a záloha se radši neuplatní.
    if (kUhradeRaw != null && isFinite(kUhradeRaw)
        && Math.abs((totalNum - depositPaid) - kUhradeRaw) > 1) {
      console.warn('[email-ingest] odečtená záloha nesedí s částkou k úhradě, ignoruji:',
        { total: totalNum, zaloha: zalohaRaw, k_uhrade: kUhradeRaw });
      depositPaid = 0;
    }
  }
  const depositRemaining = Math.round((totalNum - depositPaid) * 100) / 100;
  // Když po odečtení zálohy nezbývá nic, není co platit → rovnou zaplaceno.
  const paidByDeposit = depositPaid > 0 && depositRemaining <= 0.004;
  const paidFinal = paidNow || paidByDeposit;
  const paidAmountFinal = paidNow ? totalNum : depositPaid;

  const year = new Date().getFullYear();
  const prefix = direction === 'ap' ? 'FP' : 'FV';
  const prefix2 = h.type === 'tax_receipt_received' ? 'DDP' : (h.type || '').startsWith('credit_note') ? (direction === 'ap' ? 'DP' : 'DV')
    : (h.type || '').startsWith('proforma') ? (direction === 'ap' ? 'ZP' : 'ZV')
    : prefix;
  const yearPart = `${prefix2}-${year}-`;
  const last = await prisma.invoice.findFirst({
    where: { invoice_number: { startsWith: yearPart } },
    orderBy: { invoice_number: 'desc' },
    select: { invoice_number: true },
  });
  let nextSeq = 1;
  if (last) {
    const m = last.invoice_number.match(/(\d+)$/);
    if (m) nextSeq = parseInt(m[1], 10) + 1;
  }
  const invoice_number = `${yearPart}${String(nextSeq).padStart(5, '0')}`;

  const items = (result.items || []).map((it, idx) => ({
    line_order: it.line_order || idx + 1,
    description: it.description || 'Bez popisu',
    quantity: Number(it.quantity) || 1,
    unit: it.unit || 'ks',
    unit_price: Number(it.unit_price) || 0,
    vat_rate: Number(it.vat_rate) || 0,
    subtotal: Number(it.subtotal || 0).toFixed(2),
    vat_amount: Number(it.vat_amount || 0).toFixed(2),
    total: Number(it.total || 0).toFixed(2),
  }));

  const invoice = await prisma.invoice.create({
    data: {
      invoice_number,
      external_number: h.external_number || null,
      type: h.type,
      direction,
      company_id: result.matched_company_id || await getPlaceholderCompanyId(),
      currency: h.currency || 'CZK',
      exchange_rate: 1,
      subtotal: Number(h.subtotal || 0).toFixed(2),
      vat_amount: Number(h.vat_amount || 0).toFixed(2),
      total: Number(h.total || 0).toFixed(2),
      rounding: Number(h.rounding || 0).toFixed(2),
      vat_regime: h.vat_regime || 'standard',
      date_issued: h.date_issued ? new Date(h.date_issued) : new Date(),
      date_taxable: h.date_taxable ? new Date(h.date_taxable) : null,
      date_received: ingest.received_at || new Date(),
      // Pozor: u zálohy se splatnost nechává tak, jak je na dokladu — kdyby OCR
      // zálohu přečetlo špatně, ať se neztratí původní termín. (#158)
      date_due: paidNow
        ? new Date(h.date_paid || h.date_issued || Date.now())
        : (h.date_due ? new Date(h.date_due) : new Date(Date.now() + 14 * 86400 * 1000)),
      payment_method: paidByCard ? 'card' : (h.payment_method || 'bank_transfer'),
      paid_amount: Number(paidAmountFinal || 0).toFixed(2),
      variable_symbol: h.variable_symbol || null,
      constant_symbol: h.constant_symbol || null,
      specific_symbol: h.specific_symbol || null,
      partner_bank_account: h.partner_bank_account || null,
      partner_iban: h.partner_iban || null,
      partner_bic: h.partner_bic || null,
      status: paidFinal ? 'paid' : (depositPaid > 0 ? 'partially_paid' : 'draft'),
      source: 'email',
      email_ingest_id: ingest.id,
      ocr_confidence: result.composite_confidence,
      ocr_passes_done: result.passes_count,
      needs_human_review: needsReview,
      source_file_path: result.attachment?.file_path || null,
      note: [paidByCard ? 'Zaplaceno kartou (rozpoznáno z dokladu / účtenky) — automaticky označeno jako zaplacené.' : (paidByCash ? 'Zaplaceno hotově — automaticky označeno jako zaplacené.' : (paidByTaxReceipt ? 'Daňový doklad k přijaté platbě — záloha už byla zaplacena, doklad se neplatí.' : null)),
        depositPaid > 0 ? ('Na faktuře je odečtená uhrazená záloha ' + depositPaid.toFixed(2) + ' ' + (h.currency || 'CZK') + ' — zapsána jako zaplaceno, k úhradě zbývá ' + depositRemaining.toFixed(2) + '. Celková částka faktury zůstává ' + totalNum.toFixed(2) + '.') : null,
        needsReview ? 'OCR vyhodnotilo středí důvěru — zkontrolovat údaje.' : null].filter(Boolean).join(' ') || null,
      items: { create: items },
    },
  });

  // Účet z dokladu doplnit do Společnosti, pokud tam ještě žádný není (existující účet nepřepisujeme; do whitelistu ověřených účtů
  // se automaticky NIC nepřidává — to zůstává ruční potvrzení kvůli ochraně proti podvodům).
  try {
    const acc = (h.partner_bank_account || h.partner_iban || '').toString().trim().slice(0, 50);
    if (acc && result.matched_company_id) {
      await prisma.company.updateMany({ where: { id: result.matched_company_id, bank_account: null }, data: { bank_account: acc } });
    }
  } catch (e) { console.warn('[email-ingest] doplnění účtu do společnosti:', e.message); }

  return invoice;
}

// Je dodavatel „vždy kartou"? 1) názvový seznam v nastavení accounting.card_suppliers (podřetězce, bez diakritiky/velikosti),
// 2) naučeno: u téže firmy už existuje přijatá faktura s úhradou kartou.
const DEFAULT_CARD_SUPPLIERS = ['autodesk', 'anthropic'];
async function isCardSupplier(result) {
  try {
    if (result.direction !== 'ap') return false;
    const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const name = norm(result.header && result.header.supplier && result.header.supplier.name);
    let list = DEFAULT_CARD_SUPPLIERS;
    try { const s = await require('./settings').getSetting('accounting.card_suppliers', { type: 'json', defaultValue: null }); if (Array.isArray(s) && s.length) list = s; } catch (e) { /* výchozí seznam */ }
    if (name && list.some((k) => { const n = norm(k); return n && name.includes(n); })) return true;
    if (result.matched_company_id) {
      const prev = await prisma.invoice.findFirst({ where: { company_id: result.matched_company_id, direction: 'ap', payment_method: 'card' }, select: { id: true } });
      if (prev) return true;
    }
  } catch (e) { console.warn('[email-ingest] isCardSupplier:', e.message); }
  return false;
}

// Najde už existující fakturu, která je stejným dokladem jako právě přečtený výsledek OCR.
// Vrací { id, invoice_number, external_number, reason } nebo null.
// 1) stejné externí číslo dokladu u STEJNÉHO dodavatele (bez rozpoznané firmy u „Neznámého dodavatele"),
// 2) stejná částka + měna + datum + dodavatel — ALE jen když se externí čísla nevylučují
//    (dva různé daňové doklady téhož dne na stejnou částku nejsou duplikát — past Tesco 11/2026).
async function findExistingInvoiceDuplicate(result) {
  const h = result.header || {};
  const companyId = result.matched_company_id || await getPlaceholderCompanyId();
  const ext = String(h.external_number || '').trim();
  const sel = { id: true, invoice_number: true, external_number: true, total: true, date_issued: true };
  if (ext.length >= 4) {
    const m = await prisma.invoice.findFirst({ where: { direction: result.direction, company_id: companyId, external_number: { equals: ext, mode: 'insensitive' }, status: { not: 'cancelled' } }, select: sel });
    if (m) return { ...m, reason: 'stejné číslo dokladu ' + ext };
  }
  const total = Number(h.total);
  if (total > 0 && h.date_issued) {
    const d = new Date(h.date_issued);
    if (!isNaN(d)) {
      const cands = await prisma.invoice.findMany({ where: { direction: result.direction, total: total.toFixed(2), currency: h.currency || 'CZK', date_issued: d, company_id: companyId, status: { not: 'cancelled' } }, select: sel, take: 10 });
      const norm = (v) => String(v || '').replace(/\s/g, '').toLowerCase();
      const m = cands.find((c) => !ext || !c.external_number || norm(c.external_number) === norm(ext));
      if (m) return { ...m, reason: 'stejná částka ' + total.toFixed(2) + ' ' + (h.currency || 'CZK') + ' a datum' + (ext ? '' : ' (doklad bez čísla)') };
    }
  }
  return null;
}

async function getPlaceholderCompanyId() {
  let c = await prisma.company.findFirst({ where: { name: 'Neznámý dodavatel (OCR fallback)' } });
  if (!c) {
    c = await prisma.company.create({
      data: { name: 'Neznámý dodavatel (OCR fallback)', type: 'supplier', active: true, notes: 'Fallback pro OCR bez IČO' },
    });
  }
  return c.id;
}

// ────────────────────────────────────────────────────────────────────────────
// Auto-reply při nečitelné faktuře
// ────────────────────────────────────────────────────────────────────────────

// Pojistka proti smyčce: neodpovídat na nedoručenky, automatické odpovědi, systémové a vlastní adresy.
function shouldSkipAutoReply(userPrincipalName, toAddress, originalMsg) {
  const addr = String(toAddress || '').toLowerCase().trim();
  const subj = String((originalMsg && originalMsg.subject) || '').toLowerCase();
  if (!addr || !addr.includes('@')) return 'neplatná adresa';
  if (addr === String(userPrincipalName || '').toLowerCase()) return 'vlastní schránka';
  if (/^(microsoftexchange|mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounce)/.test(addr)) return 'systémová adresa';
  const ownDomains = (process.env.OWN_MAIL_DOMAINS || 'bestseries.cz').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (ownDomains.some((d) => addr.endsWith('@' + d))) return 'interní adresa';
  if (/(automatick[aá] odpov[eě][dď]|nedoru[cč]iteln|undeliverable|delivery status|automatic reply|auto[- ]?reply|out of office|mimo kancel)/.test(subj)) return 'automatická zpráva / nedoručenka';
  return null;
}

async function notifySenderUnreadable(userPrincipalName, toAddress, originalMsg, reason) {
  if (!toAddress) return;
  const skip = shouldSkipAutoReply(userPrincipalName, toAddress, originalMsg);
  if (skip) { console.log(`[email-ingest] auto-reply přeskočena (${skip}): ${toAddress}`); return; }
  // Max. 1 upozornění na stejnou adresu za 24 h
  try {
    const recent = await prisma.emailIngest.findFirst({
      where: { from_email: { equals: String(toAddress), mode: 'insensitive' }, sender_notified_at: { gte: new Date(Date.now() - 24 * 3600 * 1000) } },
      select: { id: true },
    });
    if (recent) { console.log(`[email-ingest] auto-reply přeskočena (už upozorněn za 24 h): ${toAddress}`); return; }
  } catch (e) { /* při chybě raději neposílat */ return; }
  const subject = 'Automatická odpověď: faktura nebyla čitelná';
  const body = `Dobrý den,

obdrželi jsme Váš e-mail "${originalMsg.subject || '(bez předmětu)'}".

Bohužel, ${reason}

Prosím pošlete nám fakturu znovu — ideálně jako strojově čitelný PDF soubor (ne foto, ne sken papíru). Pokud jste nám zaslali odkaz ke stažení, ověřte prosím, že je platný a dostupný bez přihlášení.

Děkujeme za pochopení.

— Automatický systém HolyOS`;

  try {
    // Preferovaně přes Graph sendMail (z mailboxu faktury@). Fallback na SMTP (services/email.js).
    await msGraph.sendReply(userPrincipalName, { to: toAddress, subject, body });
  } catch (err) {
    console.warn('[email-ingest] Graph sendReply selhal, zkouším SMTP:', err.message);
    try {
      await smtpSendMail({ to: toAddress, subject, body });
    } catch (e) {
      console.error('[email-ingest] Auto-reply SMTP taky selhal:', e.message);
    }
  }

  const ingest = await prisma.emailIngest.findFirst({
    where: { message_id: originalMsg.internetMessageId || `graph:${originalMsg.id}` },
  });
  if (ingest) {
    await prisma.emailIngest.update({
      where: { id: ingest.id },
      data: { sender_notified_at: new Date() },
    });
  }
}

module.exports = { fetchNew, isImapConfigured, runPipelineAndFinalize };
