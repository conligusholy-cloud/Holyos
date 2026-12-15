// =============================================================================
// HolyOS — Warehouse routes (materiály, firmy, objednávky, sklady, inventury)
// =============================================================================

const express = require('express');
const router = express.Router();
const { prisma } = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const { logAudit, diffObjects, makeSnapshot } = require('../services/audit');
const { buildShareUrl: buildOrderShareUrl } = require('../services/share-url');
const {
  releaseOrderToProduction,
  shouldRelease,
} = require('../services/orders/release-to-production');
const {
  issueFinalInvoiceForOrder,
  markFinalInvoicePaid,
  unmarkFinalInvoicePaid,
} = require('../services/orders/final-invoice');

router.use(requireAuth);

// Helper — bezpečně převede datum string (YYYY-MM-DD nebo ISO) na Date objekt.
// Prisma DateTime fieldy odmítají string, vyžadují Date instanci.
function parseDate(v) {
  if (v === undefined) return undefined; // neměnit pole
  if (v === null || v === '') return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

// Helper — normalizuje nullable unikátní textová pole materiálu.
// Prázdný string "" není NULL, takže @unique constraint povolí jen JEDEN
// záznam s "". Editační formulář posílá barcode: "" pro zboží bez kódu, což
// po prvním uložení způsobí kolizi (P2002) u všech dalších. Prázdné/whitespace
// hodnoty proto převedeme na null — NULLů smí být v unikátním sloupci víc.
function normalizeMaterialBody(body) {
  const data = { ...body };
  for (const field of ['barcode']) {
    if (field in data && typeof data[field] === 'string' && data[field].trim() === '') {
      data[field] = null;
    }
  }
  return data;
}

// Vygeneruje unikátní kód materiálu, když uživatel nechá pole "Kód" prázdné
// (formulář slibuje "Auto"). Formát: MAT-000001 — sekvenčně podle nejvyššího
// existujícího MAT- čísla. Pole code je @unique a NENÍ nullable, takže prázdný
// string "" smí být v DB jen jednou; bez tohoto by druhý a další uživatel
// narazil na P2002 (409 Duplicitní záznam, field: ["code"]).
async function generateMaterialCode() {
  const last = await prisma.material.findFirst({
    where: { code: { startsWith: 'MAT-' } },
    orderBy: { code: 'desc' },
    select: { code: true },
  });
  let next = 1;
  if (last) {
    const n = parseInt(last.code.slice(4), 10);
    if (!isNaN(n)) next = n + 1;
  }
  return 'MAT-' + String(next).padStart(6, '0');
}

// ─── FIRMY ─────────────────────────────────────────────────────────────────

// GET /api/wh/companies
router.get('/companies', async (req, res, next) => {
  try {
    const { search, type, active } = req.query;
    const where = {};
    if (type) where.type = type;
    if (active !== undefined) where.active = active === 'true';
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { ico: { contains: search } },
      ];
    }

    const companies = await prisma.company.findMany({
      where,
      orderBy: { name: 'asc' },
    });
    res.json(companies);
  } catch (err) {
    next(err);
  }
});

// Příjemce: consignee_id → číslo / null; firma nemůže být sama svým příjemcem
function normalizeCompanyBody(body, selfId) {
  const data = Object.assign({}, body);
  delete data.consignee; delete data.consignee_of;
  if ('consignee_id' in data) {
    const n = parseInt(data.consignee_id, 10);
    data.consignee_id = Number.isFinite(n) && n !== selfId ? n : null;
  }
  ['vat_id_gb', 'eori_gb', 'eori', 'customs_note'].forEach((k) => { if (k in data) data[k] = String(data[k] || '').trim() || null; });
  ['branch_address', 'branch_city', 'branch_zip'].forEach((k) => { if (k in data && data[k] === '') data[k] = null; });
  return data;
}

// POST /api/wh/companies
// GET /api/wh/companies/:id — detail společnosti (formulář Upravit společnost)
router.get('/companies/:id(\\d+)', async (req, res, next) => {
  try {
    const c = await prisma.company.findUnique({ where: { id: parseInt(req.params.id, 10) } });
    if (!c) return res.status(404).json({ error: 'Společnost nenalezena' });
    res.json(c);
  } catch (err) { next(err); }
});

// GET /api/wh/companies/:id/bank-accounts — evidované účty firmy: ověřené (whitelist) + účty z přijatých faktur
router.get('/companies/:id(\\d+)/bank-accounts', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const c = await prisma.company.findUnique({ where: { id }, select: { bank_account: true, verified_bank_accounts: true } });
    if (!c) return res.status(404).json({ error: 'Společnost nenalezena' });
    const norm = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
    const verified = Array.isArray(c.verified_bank_accounts) ? c.verified_bank_accounts : [];
    const vset = new Set(); verified.forEach((v) => { if (v.account) vset.add(norm(v.account)); if (v.iban) vset.add(norm(v.iban)); });
    // jen přijaté (AP) – u vydaných je v partner_bank_account náš vlastní účet
    const invs = await prisma.invoice.findMany({
      where: Object.assign({ company_id: id, direction: 'ap', OR: [{ partner_bank_account: { not: null } }, { partner_iban: { not: null } }] }, parseInt(req.query.exclude_invoice, 10) ? { NOT: { id: parseInt(req.query.exclude_invoice, 10) } } : {}), // bez právě otevřené faktury (nepočítat ji samu sebe)
      select: { invoice_number: true, date_issued: true, partner_bank_account: true, partner_iban: true },
      orderBy: { date_issued: 'desc' }, take: 500,
    });
    const map = new Map();
    for (const i of invs) {
      const k = norm(i.partner_bank_account || i.partner_iban); if (!k) continue;
      const e = map.get(k) || { account: i.partner_bank_account || null, iban: i.partner_iban || null, count: 0, last_date: i.date_issued, last_invoice: i.invoice_number };
      e.count++; map.set(k, e);
    }
    const fromInvoices = [...map.values()].map((e) => ({ ...e, verified: vset.has(norm(e.account)) || vset.has(norm(e.iban)) }));
    res.json({ bank_account: c.bank_account || null, verified, from_invoices: fromInvoices });
  } catch (err) { next(err); }
});

router.post('/companies', async (req, res, next) => {
  try {
    const company = await prisma.company.create({ data: normalizeCompanyBody(req.body) });
    await logAudit({ action: 'create', entity: 'company', entity_id: company.id, description: `Vytvořena společnost: ${company.name}`, snapshot: makeSnapshot(company), user: req.user });
    res.status(201).json(company);
  } catch (err) {
    next(err);
  }
});

// PUT /api/wh/companies/:id
router.put('/companies/:id', async (req, res, next) => {
  try {
    const before = await prisma.company.findUnique({ where: { id: parseInt(req.params.id) } });
    const company = await prisma.company.update({ where: { id: parseInt(req.params.id) }, data: normalizeCompanyBody(req.body, parseInt(req.params.id)) });
    const changes = diffObjects(before, company);
    if (changes) await logAudit({ action: 'update', entity: 'company', entity_id: company.id, description: `Upravena společnost: ${company.name}`, changes, snapshot: makeSnapshot(before), user: req.user });
    res.json(company);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/companies/:id
router.delete('/companies/:id', async (req, res, next) => {
  try {
    const before = await prisma.company.findUnique({ where: { id: parseInt(req.params.id) } });
    await prisma.company.update({ where: { id: parseInt(req.params.id) }, data: { active: false } });
    await logAudit({ action: 'delete', entity: 'company', entity_id: parseInt(req.params.id), description: `Smazána společnost: ${before ? before.name : req.params.id}`, snapshot: makeSnapshot(before), user: req.user });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ─── KATEGORIE ZBOŽÍ ───────────────────────────────────────────────────────
// Stromová hierarchie (osnova) — spravuje se v záložce Kategorie modulu
// Nákup a sklad, zboží se zařazuje přes Material.category_id.

// Vrátí množinu ID kategorie + všech jejích potomků (pro filtr podstromem).
async function collectCategorySubtreeIds(rootId) {
  const all = await prisma.materialCategory.findMany({ select: { id: true, parent_id: true } });
  const byParent = new Map();
  for (const c of all) {
    if (!byParent.has(c.parent_id)) byParent.set(c.parent_id, []);
    byParent.get(c.parent_id).push(c.id);
  }
  const ids = [];
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift();
    ids.push(id);
    for (const childId of byParent.get(id) || []) queue.push(childId);
  }
  return ids;
}

// GET /api/wh/categories — plochý seznam (strom skládá frontend podle parent_id)
router.get('/categories', async (req, res, next) => {
  try {
    const categories = await prisma.materialCategory.findMany({
      include: { _count: { select: { materials: true, children: true } } },
      orderBy: [{ sort_order: 'asc' }, { name: 'asc' }],
    });
    res.json(categories);
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/categories
router.post('/categories', async (req, res, next) => {
  try {
    const { name, parent_id, description, sort_order } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Název kategorie je povinný' });
    }
    const category = await prisma.materialCategory.create({
      data: {
        name: String(name).trim(),
        parent_id: parent_id ? parseInt(parent_id) : null,
        description: description || null,
        sort_order: Number.isFinite(parseInt(sort_order)) ? parseInt(sort_order) : 0,
      },
    });
    res.status(201).json(category);
  } catch (err) {
    next(err);
  }
});

// PUT /api/wh/categories/:id
router.put('/categories/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const { name, parent_id, description, sort_order } = req.body;
    // Ochrana proti cyklu: kategorie nesmí být zanořená sama do sebe / svého podstromu
    if (parent_id) {
      const subtreeIds = await collectCategorySubtreeIds(id);
      if (subtreeIds.includes(parseInt(parent_id))) {
        return res.status(400).json({ error: 'Kategorii nelze zanořit do jejího vlastního podstromu' });
      }
    }
    const data = {};
    if (name !== undefined) data.name = String(name).trim();
    if (parent_id !== undefined) data.parent_id = parent_id ? parseInt(parent_id) : null;
    if (description !== undefined) data.description = description || null;
    if (sort_order !== undefined) data.sort_order = parseInt(sort_order) || 0;
    const category = await prisma.materialCategory.update({ where: { id }, data });
    res.json(category);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/categories/:id — podkategorie se přesunou na root,
// zboží zůstane nezařazené (FK má ON DELETE SET NULL)
router.delete('/categories/:id', async (req, res, next) => {
  try {
    await prisma.materialCategory.delete({ where: { id: parseInt(req.params.id) } });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ─── MATERIÁLY ─────────────────────────────────────────────────────────────

// GET /api/wh/materials
router.get('/materials', async (req, res, next) => {
  try {
    const { search, type, low_stock, category_id, supplier_id, status } = req.query;
    // Stav: konkrétní z filtru (active/new/first_run/deleted), jinak vše kromě smazaných.
    // Dřív tu bylo natvrdo 'active' → položky ve stavu Nový / První běh nešly nikde najít.
    const where = status ? { status: String(status) } : { status: { not: 'deleted' } };
    if (type) where.type = type;
    // Filtr dodavatele — jen zboží přiřazené konkrétnímu dodavateli
    if (supplier_id) where.supplier_id = parseInt(supplier_id);
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { code: { contains: search, mode: 'insensitive' } },
        { barcode: { contains: search } },
      ];
    }
    // Filtr kategorie: "none" = nezařazené, jinak ID kategorie včetně podstromu
    if (category_id === 'none') {
      where.category_id = null;
    } else if (category_id) {
      where.category_id = { in: await collectCategorySubtreeIds(parseInt(category_id)) };
    }

    let materials = await prisma.material.findMany({
      where,
      include: {
        supplier: { select: { id: true, name: true } },
        category: { select: { id: true, name: true, parent_id: true } },
        parent_material: { select: { id: true, code: true, name: true } },
        // Počet napojených CAD výkresů — pro sloupec „Dokumentace" (od konstruktéra); barevné varianty
        _count: { select: { cad_drawings: true, color_variants: true } },
      },
      orderBy: { name: 'asc' },
    });

    // Filtr: jen materiály pod minimem
    if (low_stock === 'true') {
      materials = materials.filter(m =>
        m.min_stock && parseFloat(m.current_stock) <= parseFloat(m.min_stock)
      );
    }

    res.json(materials);
  } catch (err) {
    next(err);
  }
});

// ---- Barevné varianty materiálu ----
// Varianta = samostatná skladová karta (kód NA0034-cervena), parent_material_id → základ. Základ s variantami
// se nesmí používat přímo (sklad, kusovník) — vždy se musí zvolit konkrétní barva.
const colorSlug = (name) => String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
const MATERIAL_COPY_FIELDS = ['type', 'unit', 'sector', 'unit_price', 'min_stock', 'max_stock', 'min_stock_type', 'max_stock_type', 'supplier_id', 'lead_time_days', 'batch_size_min', 'batch_size_max', 'batch_size_default', 'processed_in_multiples', 'reorder_quantity', 'expedition_reserve_days', 'delivery_tolerance_pct', 'plan_orders', 'classification', 'family', 'material_group', 'norm', 'weight', 'dimension', 'category_id', 'non_stock', 'distinguish_batches'];

// GET /api/wh/materials/:id/color-variants
// GET /api/wh/materials/postup-vazby — kontrola vazby karta ↔ pracovní postup.
// Vazbu drží Product.material_id. Když chybí, změna názvu/kódu na kartě se do
// postupu nepropíše a oba údaje se rozejdou. Tahle routa ukáže:
//   • rozejité  — vazba je, ale název nebo kód nesedí (propíše se při uložení karty)
//   • nenavázané — postup bez material_id, u kterého se podle kódu nebo názvu
//                  nabízí konkrétní karta
// Nic nemění, jen hlásí. (Požadavek #145)
router.get('/materials/postup-vazby', async (req, res, next) => {
  try {
    const produkty = await prisma.product.findMany({
      select: { id: true, code: true, name: true, material_id: true },
      orderBy: { code: 'asc' },
    });
    const karty = await prisma.material.findMany({
      select: { id: true, code: true, name: true, status: true },
    });

    const kartaPodleId = new Map(karty.map((m) => [m.id, m]));
    const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
    const kartaPodleKodu = new Map(karty.map((m) => [norm(m.code), m]));
    const kartyPodleNazvu = new Map();
    for (const m of karty) {
      const k = norm(m.name);
      if (!kartyPodleNazvu.has(k)) kartyPodleNazvu.set(k, []);
      kartyPodleNazvu.get(k).push(m);
    }

    const rozejite = [];
    const nenavazane = [];
    for (const p of produkty) {
      if (p.material_id) {
        const m = kartaPodleId.get(p.material_id);
        if (!m) continue; // vazba na neexistující kartu — řeší se jinde
        if (norm(m.name) !== norm(p.name) || norm(m.code) !== norm(p.code)) {
          rozejite.push({
            product_id: p.id, product_code: p.code, product_name: p.name,
            material_id: m.id, material_code: m.code, material_name: m.name,
            nesedi_nazev: norm(m.name) !== norm(p.name),
            nesedi_kod: norm(m.code) !== norm(p.code),
          });
        }
        continue;
      }
      // Bez vazby — zkusíme najít kartu podle kódu, jinak podle názvu.
      const podleKodu = kartaPodleKodu.get(norm(p.code));
      const podleNazvu = kartyPodleNazvu.get(norm(p.name)) || [];
      const navrh = podleKodu || (podleNazvu.length === 1 ? podleNazvu[0] : null);
      if (navrh) {
        nenavazane.push({
          product_id: p.id, product_code: p.code, product_name: p.name,
          navrh_material_id: navrh.id, navrh_code: navrh.code, navrh_name: navrh.name,
          shoda: podleKodu ? 'kód' : 'název',
        });
      }
    }

    res.json({
      produktu_celkem: produkty.length,
      bez_vazby: produkty.filter((p) => !p.material_id).length,
      rozejite, nenavazane,
    });
  } catch (err) { next(err); }
});

// POST /api/wh/materials/postup-vazby/propojit — doplní Product.material_id
// u vybraných dvojic. Tělo: { pary: [{ product_id, material_id }] }.
// Název ani kód nemění — jen vytvoří vazbu, aby příští uložení karty fungovalo.
router.post('/materials/postup-vazby/propojit', async (req, res, next) => {
  try {
    const { z } = require('zod');
    const schema = z.object({
      pary: z.array(z.object({
        product_id: z.coerce.number().int().positive(),
        material_id: z.coerce.number().int().positive(),
      })).min(1, 'Nevybral jsi žádnou dvojici.'),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join(' ') });
    }
    let propojeno = 0;
    for (const par of parsed.data.pary) {
      try {
        await prisma.product.update({ where: { id: par.product_id }, data: { material_id: par.material_id } });
        await logAudit({
          action: 'update', entity: 'product', entity_id: par.product_id,
          description: `Pracovní postup propojen se skladovou kartou #${par.material_id}`,
          user: req.user,
        });
        propojeno++;
      } catch (e) {
        console.warn('[wh] propojení postupu #' + par.product_id + ' selhalo:', e.message);
      }
    }
    res.json({ ok: true, propojeno, z_celkem: parsed.data.pary.length });
  } catch (err) { next(err); }
});

router.get('/materials/:id/color-variants', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const rows = await prisma.material.findMany({ where: { parent_material_id: id }, select: { id: true, code: true, name: true, color_name: true, color: true, status: true, current_stock: true, unit: true }, orderBy: { color_name: 'asc' } });
    res.json(rows);
  } catch (err) { next(err); }
});

// POST /api/wh/materials/:id/color-variants { color_name, color? (#hex) }
router.post('/materials/:id/color-variants', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const colorName = String((req.body || {}).color_name || '').trim();
    const colorHex = /^#[0-9a-f]{6}$/i.test(String((req.body || {}).color || '')) ? String(req.body.color) : null;
    if (!colorName) return res.status(400).json({ error: 'Zadej název barvy' });
    const base = await prisma.material.findUnique({ where: { id } });
    if (!base) return res.status(404).json({ error: 'Materiál nenalezen' });
    if (base.parent_material_id) return res.status(400).json({ error: 'Varianta nemůže mít vlastní varianty — zakládej je u základního dílu' });
    const slug = colorSlug(colorName);
    if (!slug) return res.status(400).json({ error: 'Název barvy musí obsahovat písmena nebo čísla' });
    const code = base.code + '-' + slug;
    const exists = await prisma.material.findFirst({ where: { OR: [{ code: { equals: code, mode: 'insensitive' } }, { parent_material_id: id, color_name: { equals: colorName, mode: 'insensitive' } }] }, select: { id: true, code: true } });
    if (exists) return res.status(400).json({ error: 'Varianta „' + colorName + '" (' + code + ') už existuje' });
    const data = { code, name: base.name + ' – ' + colorName, status: 'active', parent_material_id: id, color_name: colorName, color: colorHex };
    for (const f of MATERIAL_COPY_FIELDS) if (base[f] !== undefined) data[f] = base[f];
    const v = await prisma.material.create({ data });
    res.status(201).json(v);
  } catch (err) { next(err); }
});

// DELETE /api/wh/materials/:id/color-variants/:vid — smaže variantu bez pohybů/zásoby, jinak archivuje
router.delete('/materials/:id/color-variants/:vid', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10), vid = parseInt(req.params.vid, 10);
    const v = await prisma.material.findFirst({ where: { id: vid, parent_material_id: id } });
    if (!v) return res.status(404).json({ error: 'Varianta nenalezena' });
    const used = Number(v.current_stock) !== 0 || (await prisma.inventoryMovement.count({ where: { material_id: vid } })) > 0 || (await prisma.operationMaterial.count({ where: { material_id: vid } })) > 0;
    if (used) { await prisma.material.update({ where: { id: vid }, data: { status: 'archived' } }); return res.json({ ok: true, archived: true }); }
    await prisma.material.delete({ where: { id: vid } });
    res.json({ ok: true, deleted: true });
  } catch (err) { next(err); }
});

// GET /api/wh/materials/:id/image — vrátí fotografii materiálu z persistent volume.
// (Pevný podcest před dynamickou /:id route — viz holyos_express_route_order memory.)
// Soubor je hledán v data/product-images/ pod jménem mat-<id>.<libovolná přípona>.
router.get('/materials/:id/image', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const fs = require('fs');
    const path = require('path');
    const IMAGES_DIR = path.join(__dirname, '..', 'data', 'product-images');
    if (!fs.existsSync(IMAGES_DIR)) {
      return res.status(404).json({ error: 'Adresář s obrázky neexistuje' });
    }
    const prefix = `mat-${id}.`;
    const match = fs.readdirSync(IMAGES_DIR).find(f => f.startsWith(prefix));
    if (!match) return res.status(404).json({ error: 'Materiál nemá fotografii' });
    const filePath = path.join(IMAGES_DIR, match);
    const ext = (path.extname(match) || '').toLowerCase();
    const mime = ext === '.png' ? 'image/png'
      : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
      : ext === '.gif' ? 'image/gif'
      : ext === '.webp' ? 'image/webp'
      : 'application/octet-stream';
    res.set('Content-Type', mime);
    res.set('Cache-Control', 'public, max-age=3600');
    fs.createReadStream(filePath).pipe(res);
  } catch (err) { next(err); }
});

// GET /api/wh/materials/:id
router.get('/materials/:id', async (req, res, next) => {
  try {
    const material = await prisma.material.findUnique({
      where: { id: parseInt(req.params.id) },
      include: {
        supplier: true,
        movements: { take: 20, orderBy: { created_at: 'desc' } },
        stock_rules: true,
        parent_material: { select: { id: true, code: true, name: true } },
      },
    });

    if (!material) return res.status(404).json({ error: 'Materiál nenalezen' });
    res.json(material);
  } catch (err) {
    next(err);
  }
});

// GET /api/wh/materials/:id/where-used — kde se díl používá: konstrukční kusovník (CAD)
// + kusovník pracovního postupu (FY BOM). Páruje se podle material_id, kódu a názvu.
router.get('/materials/:id/where-used', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const mat = await prisma.material.findUnique({ where: { id }, select: { id: true, code: true, name: true } });
    if (!mat) return res.status(404).json({ error: 'Materiál nenalezen' });
    const code = (mat.code || '').trim();
    const name = (mat.name || '').trim();
    const baseName = (n) => String(n || '').replace(/[-_]\d+\s*$/, '').trim();
    const norm = (s) => String(s || '').trim().toLowerCase();
    const keys = new Set([norm(code), norm(name)].filter(Boolean));

    // ── Konstrukční kusovník (CAD) ──
    const orCad = [{ material_id: id }];
    if (code) orCad.push({ name: { contains: code, mode: 'insensitive' } });
    if (name) orCad.push({ name: { contains: name, mode: 'insensitive' } });
    const comps = await prisma.cadComponent.findMany({
      where: { OR: orCad },
      include: { parent_config: { include: { drawing: { include: { project: { select: { code: true, name: true } } } } } } },
      take: 2000,
    });
    const cadMap = new Map();
    for (const c of comps) {
      // Přesná shoda dílu (název bez instanční přípony) proti kódu/názvu — jinak přeskoč.
      if (c.material_id !== id && !keys.has(norm(baseName(c.name)))) continue;
      const dr = c.parent_config && c.parent_config.drawing;
      if (!dr) continue;
      const key = dr.id;
      const q = Number(c.quantity) || 1;
      if (cadMap.has(key)) { cadMap.get(key).quantity += q; }
      else {
        cadMap.set(key, {
          drawing_id: dr.id,
          file_name: dr.file_name,
          title: dr.title || null,
          version: dr.version,
          project: dr.project ? (dr.project.code || dr.project.name) : null,
          quantity: q,
        });
      }
    }

    // ── Kusovník pracovního postupu (FY BOM) ──
    const orBom = [];
    if (name) orBom.push({ name: { equals: name, mode: 'insensitive' } });
    if (code) orBom.push({ name: { contains: code, mode: 'insensitive' } });
    let bomItems = [];
    if (orBom.length) {
      bomItems = await prisma.productFyBomItem.findMany({
        where: { OR: orBom },
        include: { fy_bom: { include: { product: { select: { id: true, code: true, name: true } } } } },
        take: 2000,
      });
    }
    const bomMap = new Map();
    for (const it of bomItems) {
      const p = it.fy_bom && it.fy_bom.product;
      if (!p) continue;
      const key = p.id;
      const q = Number(it.quantity) || 1;
      if (bomMap.has(key)) { bomMap.get(key).quantity += q; }
      else {
        bomMap.set(key, {
          product_id: p.id, code: p.code || null, name: p.name || null,
          level: it.level || null, quantity: q,
        });
      }
    }

    res.json({
      material: mat,
      cad: Array.from(cadMap.values()).sort((a, b) => String(a.file_name).localeCompare(String(b.file_name))),
      routing: Array.from(bomMap.values()).sort((a, b) => String(a.code || a.name).localeCompare(String(b.code || b.name))),
    });
  } catch (err) { next(err); }
});

// POST /api/wh/materials
router.post('/materials', async (req, res, next) => {
  try {
    const data = normalizeMaterialBody(req.body);
    // Prázdný/chybějící kód → auto-generuj (formulář slibuje "Auto").
    const autoCode = !data.code || String(data.code).trim() === '';
    if (autoCode) data.code = await generateMaterialCode();

    // Při souběhu dvou uživatelů může vygenerovaný kód kolidovat (P2002).
    // Pro auto-kódy zkusíme znovu s dalším pořadovým číslem.
    let material;
    for (let attempt = 0; ; attempt++) {
      try {
        material = await prisma.material.create({ data });
        break;
      } catch (err) {
        const dupCode = err.code === 'P2002' && (err.meta?.target || []).includes('code');
        if (autoCode && dupCode && attempt < 5) {
          data.code = await generateMaterialCode();
          continue;
        }
        throw err;
      }
    }

    await logAudit({ action: 'create', entity: 'material', entity_id: material.id, description: `Vytvořen materiál: ${material.name}`, snapshot: makeSnapshot(material), user: req.user });
    res.status(201).json(material);
  } catch (err) {
    next(err);
  }
});

// PUT /api/wh/materials/:id
router.put('/materials/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const before = await prisma.material.findUnique({ where: { id } });
    const body = { ...req.body };
    const confirmRename = body.confirm_rename === true || body.confirm_rename === 'true';
    delete body.confirm_rename;

    // Pojistka proti „recyklaci" karet: přejmenování / změna kódu karty, na kterou je napojený
    // pracovní postup, nebo obnovení smazané karty pod jiným názvem, mění význam kódu.
    // (Stalo se 21.–23. 10. 2026: staré smazané karty NA00xx dostaly názvy jiných dílů a postupy
    // zůstaly pod původními názvy.) Vyžaduje vědomé potvrzení; po potvrzení se název/kód
    // přenese i do napojeného postupu, aby sklad a pracovní postup nikdy nebyly v rozporu.
    const trim = (v) => String(v == null ? '' : v).trim();
    const renamed = !!before && body.name !== undefined && trim(body.name) !== trim(before.name);
    const recoded = !!before && body.code !== undefined && trim(body.code) !== '' && trim(body.code) !== trim(before.code);
    const reactivating = !!before && before.status !== 'active' && body.status === 'active';
    let linked = [];
    if (renamed || recoded) {
      // Vazbu hledáme dvěma cestami: přes material_id (správný stav) a přes shodný
      // kód. Spousta postupů z importu material_id vyplněné nemá a propagace se
      // tím dřív tiše přeskočila — karta a postup pak zůstaly rozejité. (Požadavek #145)
      linked = await prisma.product.findMany({
        where: { OR: [{ material_id: id }, { code: before.code }] },
        select: { id: true, code: true, name: true, material_id: true, _count: { select: { operations: true } } },
      });
    }
    if ((renamed || recoded) && (linked.length || reactivating) && !confirmRename) {
      return res.status(409).json({
        code: 'CONFIRM_RENAME',
        error: reactivating
          ? 'Obnovuješ smazanou kartu a zároveň měníš její ' + (renamed ? 'název' : 'kód') + '. Pokud jde o JINÝ díl, nepoužívej starou kartu — založ novou (nový kód). Starý kód má historii, výkresy a pracovní postup původního dílu.'
          : 'Karta je napojená na pracovní postup. Změna ' + (renamed ? 'názvu' : 'kódu') + ' se přenese i do postupu. Pokud jde o JINÝ díl, nepřejmenovávej — založ novou kartu.',
        old_name: before.name, new_name: renamed ? trim(body.name) : before.name,
        old_code: before.code, new_code: recoded ? trim(body.code) : before.code,
        reactivating,
        linked: linked.map((p) => ({ id: p.id, code: p.code, name: p.name, operations: p._count.operations })),
      });
    }

    const material = await prisma.material.update({ where: { id }, data: normalizeMaterialBody(body) });
    const changes = diffObjects(before, material);
    if (changes) await logAudit({ action: 'update', entity: 'material', entity_id: material.id, description: `Upraven materiál: ${material.name}`, changes, snapshot: makeSnapshot(before), user: req.user });

    // Přenést název / kód do napojených pracovních postupů (sklad = zdroj pravdy)
    const neprenesene = [];
    for (const p of linked) {
      // Postup se stejným kódem, ale navázaný na JINOU kartu, nám nepatří — nesaháme na něj.
      if (p.material_id && p.material_id !== id) continue;
      const data = {};
      if (renamed && p.name !== material.name) data.name = material.name;
      // Kód se přenese i tam, kde měl postup vlastní (85-M-4020 → 4600) —
      // sklad je zdroj pravdy. Product.code je @unique, takže kolizi hlídáme.
      if (recoded && p.code !== material.code) data.code = material.code;
      // Postup dohledaný jen podle kódu vazbu doplníme, ať příště drží i po změně kódu.
      if (!p.material_id) data.material_id = id;
      if (!Object.keys(data).length) continue;

      if (data.code) {
        const kolize = await prisma.product.findFirst({
          where: { code: data.code, NOT: { id: p.id } },
          select: { id: true, name: true },
        });
        if (kolize) {
          // Kód už patří jinému postupu — název přeneseme, kód ne, a dáme vědět.
          delete data.code;
          neprenesene.push({ product_id: p.id, product_code: p.code, duvod: 'kód ' + material.code + ' už má postup „' + kolize.name + '"' });
          if (!Object.keys(data).length) continue;
        }
      }

      try {
        await prisma.product.update({ where: { id: p.id }, data });
        await logAudit({ action: 'update', entity: 'product', entity_id: p.id, description: `Pracovní postup srovnán se skladovou kartou ${material.code}`, changes: Object.fromEntries(Object.keys(data).map((k) => [k, { from: p[k], to: data[k] }])), user: req.user });
      } catch (e) {
        console.warn('[wh] propagace do postupu #' + p.id + ' selhala:', e.message);
        neprenesene.push({ product_id: p.id, product_code: p.code, duvod: e.message });
      }
    }
    // Když se něco nepřeneslo, ať to uživatel vidí — jinak zůstane rozpor skrytý.
    res.json(neprenesene.length ? { ...material, postupy_neprenesene: neprenesene } : material);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/materials/:id (soft delete)
router.delete('/materials/:id', async (req, res, next) => {
  try {
    const before = await prisma.material.findUnique({ where: { id: parseInt(req.params.id) } });
    await prisma.material.update({ where: { id: parseInt(req.params.id) }, data: { status: 'inactive' } });
    await logAudit({ action: 'delete', entity: 'material', entity_id: parseInt(req.params.id), description: `Smazán materiál: ${before ? before.name : req.params.id}`, snapshot: makeSnapshot(before), user: req.user });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/materials/bulk — hromadný import
router.post('/materials/bulk', async (req, res, next) => {
  try {
    const { materials } = req.body;
    if (!Array.isArray(materials)) {
      return res.status(400).json({ error: 'Očekáván pole materials' });
    }

    const result = await prisma.material.createMany({
      data: materials.map(normalizeMaterialBody),
      skipDuplicates: true,
    });

    res.status(201).json({ created: result.count });
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/materials/bulk-category — hromadné přiřazení kategorie
// Body: { material_ids: number[], category_id: number|null } (null = vyřadit z kategorie)
router.post('/materials/bulk-category', async (req, res, next) => {
  try {
    const { material_ids, category_id } = req.body;
    if (!Array.isArray(material_ids) || material_ids.length === 0) {
      return res.status(400).json({ error: 'Očekáváno neprázdné pole material_ids' });
    }
    const ids = material_ids.map(Number).filter(Number.isFinite);
    const catId = category_id === null || category_id === '' || category_id === undefined
      ? null
      : parseInt(category_id);
    if (catId !== null) {
      const exists = await prisma.materialCategory.findUnique({ where: { id: catId } });
      if (!exists) return res.status(404).json({ error: 'Kategorie nenalezena' });
    }
    const result = await prisma.material.updateMany({
      where: { id: { in: ids } },
      data: { category_id: catId },
    });
    await logAudit({ action: 'update', entity: 'material', entity_id: null, description: `Hromadně přiřazena kategorie (${catId === null ? 'odebráno' : 'ID ' + catId}) u ${result.count} položek zboží`, user: req.user });
    res.json({ updated: result.count });
  } catch (err) {
    next(err);
  }
});

// ─── OBJEDNÁVKY ────────────────────────────────────────────────────────────

// GET /api/wh/orders
router.get('/orders', async (req, res, next) => {
  try {
    const { type, status, company_id } = req.query;
    const where = {};
    if (type) where.type = type;
    if (status) where.status = status;
    if (company_id) where.company_id = parseInt(company_id);

    const orders = await prisma.order.findMany({
      where,
      include: {
        company: { select: { id: true, name: true } },
        sales_person: { select: { id: true, first_name: true, last_name: true } },
        items: { include: { product: { select: { id: true, code: true, name: true } } } },
        // Příjmy zboží (PWA čtečka) — kdy a kdo přijímal, pro sloupec „Doručeno"
        events: { where: { type: 'goods_received' }, orderBy: { ts: 'asc' }, select: { ts: true, actor: true, label: true, detail: true } },
        final_invoice: {
          select: {
            id: true, invoice_number: true, total: true, currency: true,
            date_issued: true, date_due: true, status: true, paid_amount: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    // Dopočítej výrobní datumy ze slotů (bez N+1 queries)
    const enriched = await enrichOrdersWithProductionDates(orders);
    res.json(enriched);
  } catch (err) {
    next(err);
  }
});

// ─── Helper: dopočítej výrobní datumy ze slot-assignmentů ──────────────────
// Pro každou položku (OrderItem) najdeme její přiřazený slot a vrátíme:
//   - production_start  = start_date slotu (kdy výroba začíná)
//   - production_finish = end_date slotu (kdy výroba končí)
// Pro celou objednávku:
//   - production_start_last  = start_date NEJPOZDĚJŠÍHO slotu ze všech položek
//   - production_finish_last = end_date  NEJPOZDĚJŠÍHO slotu (= kdy je vše hotovo)
// Pro plánování výroby se hodí position_start per položka + finish_last per order.
async function enrichOrdersWithProductionDates(orders) {
  if (!orders || !orders.length) return orders;

  // Sesbírej všechna order_item_ids, jedním dotazem natáhni jejich sloty
  const itemIds = [];
  for (const o of orders) {
    if (Array.isArray(o.items)) for (const it of o.items) itemIds.push(it.id);
  }
  if (!itemIds.length) return orders;

  const assignments = await prisma.slotAssignment.findMany({
    where: { order_item_id: { in: itemIds } },
    include: { slot: { select: { start_date: true, end_date: true } } },
  });

  // Mapa: order_item_id → { start_date, end_date } — bereme NEJDŘÍVĚJŠÍ start
  // a NEJPOZDĚJŠÍ end, kdyby jedna položka byla přiřazena do více slotů.
  const byItem = {};
  for (const a of assignments) {
    if (!a.slot || !a.order_item_id) continue;
    const cur = byItem[a.order_item_id] || { start: null, end: null };
    const s = a.slot.start_date;
    const e = a.slot.end_date;
    if (s && (!cur.start || s < cur.start)) cur.start = s;
    if (e && (!cur.end || e > cur.end)) cur.end = e;
    byItem[a.order_item_id] = cur;
  }

  // Aplikuj na položky + agreguj na úroveň objednávky
  const DELIVERY_LEAD_DAYS = 10; // datum slíbené zákazníkovi = konec posledního slotu + 10 dní
  const toPersist = [];
  const result = orders.map(o => {
    let orderLatestStart = null;
    let orderLatestEnd = null;
    let orderEarliestStart = null; // nejranější start ze všech slotů (kdy výroba reálně začne)
    const items = Array.isArray(o.items) ? o.items.map(it => {
      const m = byItem[it.id];
      const ps = m?.start || null;
      const pe = m?.end || null;
      // Na úrovni objednávky: nejpozdější slot (nejpozdější end_date)
      if (pe && (!orderLatestEnd || pe > orderLatestEnd)) {
        orderLatestEnd = pe;
        orderLatestStart = ps;
      }
      // Nejranější start — pro trigger doplatkové faktury "N dní před výroba od"
      if (ps && (!orderEarliestStart || ps < orderEarliestStart)) {
        orderEarliestStart = ps;
      }
      return { ...it, production_start: ps, production_finish: pe };
    }) : [];

    // Datum slíbené zákazníkovi — automaticky = konec posledního výrobního slotu + 10 dní,
    // pokud ho obchodník nezadal ručně (expected_delivery_manual). Uloží se, ať teče i do faktur/PDF.
    let expected = o.expected_delivery;
    if (!o.expected_delivery_manual && orderLatestEnd) {
      const auto = new Date(orderLatestEnd);
      auto.setDate(auto.getDate() + DELIVERY_LEAD_DAYS);
      const cur = expected ? new Date(expected) : null;
      if (!cur || cur.getTime() !== auto.getTime()) {
        expected = auto;
        toPersist.push({ id: o.id, expected_delivery: auto });
      }
    }

    return {
      ...o,
      items,
      expected_delivery: expected,
      production_start_last: orderLatestStart,   // start NEJPOZDĚJŠÍHO slotu
      production_finish_last: orderLatestEnd,    // end NEJPOZDĚJŠÍHO slotu (= kdy je objednávka hotová)
      production_start_first: orderEarliestStart, // start NEJRANĚJŠÍHO slotu (= kdy výroba reálně začne)
      // Externí share URL (přes SHARE_BASE_URL — typicky bestseries.cash)
      share_url: o.share_token ? buildOrderShareUrl('/order/' + o.share_token) : null,
    };
  });

  // Best-effort persistence dopočítaných termínů (jen když se změnily).
  if (toPersist.length) {
    await Promise.all(toPersist.map(u =>
      prisma.order.update({ where: { id: u.id }, data: { expected_delivery: u.expected_delivery } }).catch(() => {})
    ));
  }
  return result;
}

// POST /api/wh/orders
// Pojistka: globální pozastavení e-mailů zákazníkům (potvrzení objednávky, doklady, faktury, upomínky)
// GET /api/wh/customer-mail-pause → { paused, changed_at, changed_by }
router.get('/customer-mail-pause', async (req, res, next) => {
  try {
    const { getSetting } = require('../services/settings');
    const paused = (await getSetting('customer_emails_paused', { type: 'boolean', defaultValue: false })) === true;
    const meta = await getSetting('customer_emails_paused.meta', { type: 'json', defaultValue: null });
    res.json({ paused, changed_at: meta && meta.at, changed_by: meta && meta.by });
  } catch (err) { next(err); }
});
// PUT /api/wh/customer-mail-pause { paused: boolean }
router.put('/customer-mail-pause', async (req, res, next) => {
  try {
    const { setSetting } = require('../services/settings');
    const paused = !!(req.body && req.body.paused);
    const by = req.user ? (req.user.username || req.user.email || String(req.user.id)) : null;
    await setSetting('customer_emails_paused', paused, { type: 'boolean' });
    await setSetting('customer_emails_paused.meta', { at: new Date().toISOString(), by }, { type: 'json' });
    console.log(`[orders] e-maily zákazníkům ${paused ? 'POZASTAVENY' : 'obnoveny'} (${by})`);
    res.json({ paused, changed_at: new Date().toISOString(), changed_by: by });
  } catch (err) { next(err); }
});

// Atomické přidělení čísla nákupní objednávky PO-ROK-0001 (DocumentCounter; jeden retry při souběhu create)
async function nextPurchaseNumber() {
  const year = new Date().getFullYear(); const series = 'PO-' + year;
  for (let k = 0; k < 3; k++) {
    try {
      const row = await prisma.documentCounter.upsert({ where: { series }, create: { series, last_seq: 1 }, update: { last_seq: { increment: 1 } } });
      const num = series + '-' + String(row.last_seq).padStart(4, '0');
      if (!(await prisma.order.findUnique({ where: { order_number: num }, select: { id: true } }))) return num;
    } catch (e) { if (k === 2) throw e; }
  }
  return 'PO-' + year + '-' + Date.now().toString().slice(-6);
}

// Nákupní ceník dodavatele (SupplierPriceList + množstevní tiery): načtení pro více materiálů a výběr tieru podle množství
async function loadPriceTiers(supplierId, materialIds) {
  const map = {}; if (!supplierId || !materialIds.length) return map;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const lists = await prisma.supplierPriceList.findMany({
    where: { supplier_id: supplierId, material_id: { in: materialIds }, is_valid: true, OR: [{ valid_from: null }, { valid_from: { lte: today } }], AND: [{ OR: [{ valid_to: null }, { valid_to: { gte: today } }] }] },
    include: { items: true }, orderBy: [{ is_primary: 'desc' }, { id: 'desc' }],
  });
  for (const l of lists) {
    if (map[l.material_id]) continue; // první = primární / nejnovější ceník
    map[l.material_id] = l.items.map((i) => ({ qmin: Number(i.quantity_min) || 0, price: Number(i.price) || 0, currency: i.currency || 'CZK', moq: Number(i.min_order_quantity) || 0, days: i.delivery_time_days, partno: i.supplier_part_no })).filter((t) => t.price > 0).sort((a, b) => a.qmin - b.qmin);
  }
  return map;
}
function pickTier(tiers, qty) {
  if (!tiers || !tiers.length) return null; let best = tiers[0];
  for (const t of tiers) if (t.qmin <= qty) best = t;
  return best;
}

// Nákupní report z plánovače je drahý (MRP přes všechny dávky) → krátká cache 90 s
let _prCache = { at: 0, data: null };
async function getPurchaseReportCached() {
  if (_prCache.data && Date.now() - _prCache.at < 90000) return _prCache.data;
  const data = await require('../services/planning/purchase-report').computePurchaseReport({});
  _prCache = { at: Date.now(), data };
  return data;
}

// GET /api/wh/orders/purchase-assist — chytrý asistent tvorby nákupní objednávky
//   bez supplier_id: dodavatelé, u kterých je zboží pod minimem (přehled „co je potřeba objednat")
//   se supplier_id: údaje dodavatele, podmínky z poslední objednávky a návrh položek (nedostatek – už objednáno)
router.get('/orders/purchase-assist', async (req, res, next) => {
  try {
    const supplierId = req.query.supplier_id ? parseInt(req.query.supplier_id) : null;
    const mats = await prisma.material.findMany({
      where: { status: 'active', supplier_id: supplierId || { not: null } },
      select: { id: true, code: true, name: true, unit: true, unit_price: true, weighted_avg_price: true, current_stock: true, min_stock: true, max_stock: true, reorder_quantity: true, processed_in_multiples: true, batch_size_min: true, batch_size_default: true, lead_time_days: true, supplier_id: true },
    });
    const ids = mats.map((m) => m.id);
    // Už objednané a nedodané množství (otevřené nákupní objednávky)
    const open = ids.length ? await prisma.orderItem.findMany({
      where: { material_id: { in: ids }, status: { notIn: ['completed', 'cancelled'] }, order: { type: { in: ['purchase', 'cooperation'] }, status: { notIn: ['delivered', 'cancelled'] } } },
      select: { material_id: true, quantity: true, delivered_quantity: true, expected_delivery: true, confirmed_delivery: true, order: { select: { order_number: true } } },
    }) : [];
    const incoming = {};
    for (const it of open) { const r = incoming[it.material_id] || (incoming[it.material_id] = { qty: 0, orders: [] }); r.qty += Math.max(0, Number(it.quantity) - Number(it.delivered_quantity)); if (!r.orders.includes(it.order.order_number)) r.orders.push(it.order.order_number); }
    // Potřeba výroby: nedostatek materiálu napříč aktivními výrobními dávkami (MRP) + termín = start dávky
    const prod = {};
    try {
      const rep = await getPurchaseReportCached();
      for (const it of rep.items || []) {
        const mid = it.material && it.material.id; if (!mid) continue;
        prod[mid] = { shortage: Number(it.total_shortage) || 0, needed_by: it.needed_by || null, batches: (it.contributors || []).map((c) => ({ batch_number: c.batch_number, product: c.product, planned_start: c.planned_start, shortage: c.shortage })) };
      }
    } catch (e) { console.warn('[purchase-assist] výrobní potřeba nedostupná:', e.message); }
    const todayD = new Date(); todayD.setHours(0, 0, 0, 0);
    const roundQty = (m, qty) => { const mult = Number(m.processed_in_multiples) || 0; if (mult > 0) qty = Math.ceil(qty / mult) * mult; const bmin = Number(m.batch_size_min) || 0; if (bmin > 0 && qty < bmin) qty = bmin; return Math.round(qty * 100) / 100; };
    const suggestions = [];
    for (const m of mats) {
      const stock = Number(m.current_stock) || 0; const min = Number(m.min_stock) || 0; const max = Number(m.max_stock) || 0;
      const inc = (incoming[m.id] && incoming[m.id].qty) || 0; const lead = Number(m.lead_time_days) || 0;
      const base = { material_id: m.id, supplier_id: m.supplier_id, code: m.code, name: m.name, unit: m.unit, stock, min_stock: min, incoming: inc, incoming_orders: (incoming[m.id] && incoming[m.id].orders) || [], unit_price: Number(m.weighted_avg_price || m.unit_price) || 0, lead_time_days: lead };
      // 1) Do výroby — přesně to, co plán potřebuje (po odečtení již objednaného), s termínem
      const p = prod[m.id]; const open = p ? p.shortage - inc : 0;
      if (p && open > 0.0001) {
        const needed = p.needed_by ? new Date(p.needed_by) : null; const orderBy = needed ? new Date(needed.getTime() - lead * 86400000) : null;
        suggestions.push(Object.assign(base, { kind: 'production', suggested_qty: roundQty(m, open), exact_qty: Math.round(open * 100) / 100, needed_by: needed ? needed.toISOString().slice(0, 10) : null, order_by: orderBy ? orderBy.toISOString().slice(0, 10) : null, late: !!(orderBy && orderBy < todayD), batches: p.batches.slice(0, 6), urgency: (orderBy && orderBy < todayD) || stock <= 0 ? 'critical' : 'low' }));
        continue;
      }
      // 2) Na minimum — doplnění zásoby na cílovou úroveň
      if (!(min > 0) || stock + inc >= min) continue;
      const target = max > 0 ? max : min + (Number(m.reorder_quantity) || min);
      const qty = target - stock - inc; if (!(qty > 0)) continue;
      suggestions.push(Object.assign(base, { kind: 'minimum', suggested_qty: roundQty(m, qty), urgency: stock <= 0 ? 'critical' : 'low' }));
    }
    suggestions.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'production' ? -1 : 1) : a.kind === 'production' ? String(a.order_by || '9').localeCompare(String(b.order_by || '9')) : (a.urgency === b.urgency ? a.name.localeCompare(b.name, 'cs') : a.urgency === 'critical' ? -1 : 1)));
    if (!supplierId) {
      const by = {}; for (const s of suggestions) { const r = by[s.supplier_id] || (by[s.supplier_id] = { supplier_id: s.supplier_id, min: 0, min_critical: 0, prod: 0, prod_late: 0 }); if (s.kind === 'production') { r.prod++; if (s.late) r.prod_late++; } else { r.min++; if (s.urgency === 'critical') r.min_critical++; } }
      return res.json({ suppliers: Object.values(by) });
    }
    // Ceny z poslední objednávky + podmínky poslední objednávky dodavateli
    const lastPrices = {};
    if (ids.length) {
      const hist = await prisma.orderItem.findMany({ where: { material_id: { in: ids }, unit_price: { gt: 0 }, order: { type: { in: ['purchase', 'cooperation'] }, company_id: supplierId } }, orderBy: { id: 'desc' }, take: 400, select: { material_id: true, unit_price: true } });
      for (const h of hist) if (lastPrices[h.material_id] === undefined) lastPrices[h.material_id] = Number(h.unit_price);
    }
    // Ceny z odpovězených poptávek tohoto dodavatele (posledních 180 dní) — novější než poslední objednávka
    const inqPrices = {};
    if (ids.length) {
      try {
        const since = new Date(Date.now() - 180 * 86400000);
        const qi = await prisma.purchaseInquiryItem.findMany({ where: { material_id: { in: ids }, offered_price: { gt: 0 }, inquiry: { company_id: supplierId, status: { in: ['answered', 'converted'] }, answered_at: { gte: since } } }, orderBy: { id: 'desc' }, take: 400, select: { material_id: true, offered_price: true, lead_time_days: true, inquiry: { select: { number: true } } } });
        for (const q of qi) if (inqPrices[q.material_id] === undefined) inqPrices[q.material_id] = { price: Number(q.offered_price), lead: q.lead_time_days, number: q.inquiry.number };
      } catch (e) { /* tabulka poptávek ještě neexistuje */ }
    }
    // Cena: 1) nákupní ceník dodavatele (tier podle množství) → 2) poptávka → 3) poslední objednávka → 4) karta zboží → jinak ručně
    const tiers = await loadPriceTiers(supplierId, ids);
    let priceCur = null;
    suggestions.forEach((s) => {
      const t = pickTier(tiers[s.material_id], s.suggested_qty);
      if (t) {
        s.unit_price = t.price; s.price_source = 'cenik'; s.price_currency = t.currency; priceCur = priceCur || t.currency;
        if (t.moq && s.suggested_qty < t.moq) { s.suggested_qty = t.moq; s.moq_applied = true; }
        if (t.days != null && !s.lead_time_days) s.lead_time_days = t.days;
      } else if (inqPrices[s.material_id]) { const q = inqPrices[s.material_id]; s.unit_price = q.price; s.price_source = 'inquiry'; s.price_ref = q.number; if (q.lead != null && !s.lead_time_days) s.lead_time_days = q.lead; }
      else if (lastPrices[s.material_id] !== undefined) { s.unit_price = lastPrices[s.material_id]; s.price_source = 'last_order'; }
      else if (s.unit_price > 0) s.price_source = 'material';
      else s.price_source = 'none';
    });
    const company = await prisma.company.findUnique({ where: { id: supplierId } });
    const lastOrder = await prisma.order.findFirst({ where: { type: { in: ['purchase', 'cooperation'] }, company_id: supplierId, status: { not: 'cancelled' } }, orderBy: { id: 'desc' }, select: { order_number: true, currency: true, po_data: true, note: true } });
    const keep = ['transport_by', 'unloading_by', 'delivery_place', 'receiver', 'receiving_hours', 'pre_notice', 'packaging', 'incoterms', 'returnable', 'pay_method', 'due_days', 'deposit', 'invoice_docs', 'invoice_email', 'partial_invoicing', 'docs_required', 'acceptance', 'warranty', 'partial_ok', 'early_ok', 'term_meaning'];
    const terms = {}; if (lastOrder && lastOrder.po_data) for (const k of keep) if (lastOrder.po_data[k]) terms[k] = lastOrder.po_data[k];
    if (company && company.payment_terms_days && !terms.due_days) terms.due_days = String(company.payment_terms_days);
    res.json({ company, last_order: lastOrder ? { order_number: lastOrder.order_number, currency: lastOrder.currency } : null, terms, currency: priceCur || (lastOrder && lastOrder.currency) || 'CZK', suggestions, all_goods: mats.filter((m) => !suggestions.find((s) => s.material_id === m.id)).map((m) => { const t = pickTier(tiers[m.id], 1); const q = inqPrices[m.id]; return ({ material_id: m.id, code: m.code, name: m.name, unit: m.unit, price_source: t ? 'cenik' : q ? 'inquiry' : lastPrices[m.id] !== undefined ? 'last_order' : Number(m.weighted_avg_price || m.unit_price) > 0 ? 'material' : 'none', price_ref: !t && q ? q.number : undefined, unit_price: t ? t.price : q ? q.price : lastPrices[m.id] !== undefined ? lastPrices[m.id] : Number(m.weighted_avg_price || m.unit_price) || 0, lead_time_days: Number(m.lead_time_days) || 0, stock: Number(m.current_stock) || 0 }); }) });
  } catch (err) { next(err); }
});

router.post('/orders', async (req, res, next) => {
  try {
    const { items, items_count, total_amount, ...rest } = req.body;

    // Druh nákupní objednávky (kooperace | vyroba | spotreba | sluzba) určuje typ dokladu
    // i to, jestli se zboží vybírá ze skladu a jestli se bude čekat příjemka.
    const OK = require('../services/purchase/order-kinds');
    const druh = OK.kind(rest.purchase_kind);
    const typObjednavky = druh ? druh.orderType : rest.type;

    // Nákupní/kooperační objednávka: číslo se přidělí automaticky, položky se založí společně s hlavičkou
    if (['purchase', 'cooperation'].includes(typObjednavky)) {
      const cid = parseInt(rest.company_id);
      if (!cid || isNaN(cid)) return res.status(400).json({ error: 'Vyberte dodavatele.' });
      if (rest.purchase_kind && !druh) return res.status(400).json({ error: 'Neznámý druh objednávky.' });
      const list = (Array.isArray(items) ? items : []).filter((i) => i && String(i.name || '').trim());
      // Skladová objednávka (kooperace, do výroby): položka musí mít skladovou kartu.
      // Výjimkou jsou vedlejší náklady — doprava, recyklační poplatek, dobírka.
      if (druh && druh.stock) {
        const bezKarty = list.filter((i) => !i.material_id && !OK.COST_KINDS[i.cost_kind]);
        if (bezKarty.length) {
          return res.status(400).json({ error: 'U objednávky „' + druh.label + '" zboží prochází skladem, takže položky musí být vybrané ze zboží. Bez skladové karty jsou: '
            + bezKarty.map((i) => i.name).slice(0, 5).join(', ') + (bezKarty.length > 5 ? ' …' : '') + '.' });
        }
      }
      const po = {}; if (rest.po_data && typeof rest.po_data === 'object') for (const [k, v] of Object.entries(rest.po_data)) if (/^[a-z_]{1,40}$/.test(k) && String(v || '').trim()) po[k] = String(v).slice(0, 2000);
      // Každá položka musí mít cenu: ručně zadaná, jinak z nákupního ceníku dodavatele (tier podle množství)
      const needPrice = list.filter((i) => !(parseFloat(i.unit_price) > 0) && i.material_id);
      if (needPrice.length) {
        const tiers = await loadPriceTiers(cid, needPrice.map((i) => parseInt(i.material_id)));
        for (const i of needPrice) { const t = pickTier(tiers[parseInt(i.material_id)], parseFloat(i.quantity) || 1); if (t) i.unit_price = t.price; }
      }
      const noPrice = list.filter((i) => !(parseFloat(i.unit_price) > 0));
      if (noPrice.length) return res.status(400).json({ error: 'Položky bez ceny: ' + noPrice.map((i) => i.name).slice(0, 5).join(', ') + (noPrice.length > 5 ? ' …' : '') + '. Doplň cenu ručně (v nákupním ceníku dodavatele není).' });
      const mk = list.map((i) => { const q = parseFloat(i.quantity) || 1; const up = parseFloat(i.unit_price) || 0; return { name: String(i.name).slice(0, 255), cost_kind: OK.COST_KINDS[i.cost_kind] ? i.cost_kind : null, material_id: (i.material_id && !OK.COST_KINDS[i.cost_kind]) ? parseInt(i.material_id) : null, quantity: q, unit: i.unit || 'ks', unit_price: up, total_price: Math.round(q * up * 100) / 100, expected_delivery: parseDate(i.expected_delivery), needed_by: parseDate(i.needed_by), vat_rate: i.vat_rate !== undefined && i.vat_rate !== null && i.vat_rate !== '' ? parseFloat(i.vat_rate) : null, spec: i.spec ? String(i.spec).trim() || null : null, production_ref: i.production_ref ? String(i.production_ref).slice(0, 100) : null }; });
      const created = await prisma.order.create({
        data: {
          order_number: await nextPurchaseNumber(), type: typObjednavky, purchase_kind: druh ? druh.key : null, company_id: cid, status: rest.status || 'new', currency: rest.currency === 'EUR' ? 'EUR' : 'CZK',
          note: rest.note || null, expected_delivery: parseDate(rest.expected_delivery), expected_delivery_manual: !!parseDate(rest.expected_delivery),
          created_by: (req.user && req.user.person && req.user.person.id) || null, po_data: Object.keys(po).length ? po : undefined,
          items_count: mk.length, total_amount: mk.reduce((s, i) => s + i.total_price, 0), items: { create: mk },
        },
        include: { items: true, company: true },
      });
      return res.status(201).json(created);
    }

    // Zajisti správné typy
    const orderData = {
      order_number: rest.order_number,
      type: rest.type || 'sales',
      company_id: parseInt(rest.company_id),
      status: rest.status || 'new',
      currency: rest.currency || 'CZK',
      note: rest.note || null,
      // Odpovědný obchodník: z formuláře, jinak přihlášený uživatel (jeho Person)
      sales_person_id: rest.sales_person_id ? parseInt(rest.sales_person_id) : ((req.user && req.user.person && req.user.person.id) || null),
      // Prisma DateTime vyžaduje Date objekt, ne string
      expected_delivery: parseDate(rest.expected_delivery),
      items_count: parseInt(items_count) || 0,
      total_amount: parseFloat(total_amount) || 0,
    };

    if (!orderData.company_id || isNaN(orderData.company_id)) {
      return res.status(400).json({ error: 'Odběratel je povinný — vyberte firmu.' });
    }

    const order = await prisma.order.create({
      data: orderData,
      include: { items: true, company: true },
    });

    res.status(201).json(order);
  } catch (err) {
    next(err);
  }
});

// GET /api/wh/orders/:id — detail jedné objednávky
router.get('/orders/:id', async (req, res, next) => {
  try {
    const order = await prisma.order.findUnique({
      where: { id: parseInt(req.params.id) },
      include: {
        company: true,
        sales_person: { select: { id: true, first_name: true, last_name: true } },
        creator: { select: { id: true, first_name: true, last_name: true } },
        items: {
          include: {
            product: { select: { id: true, code: true, name: true } },
            configs: {
              include: {
                option: {
                  include: {
                    group: true,
                  },
                },
              },
            },
          },
        },
        final_invoice: {
          select: {
            id: true, invoice_number: true, total: true, currency: true,
            date_issued: true, date_due: true, status: true, paid_amount: true,
          },
        },
      },
    });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    const [enriched] = await enrichOrdersWithProductionDates([order]);
    // Účetní doklady navázané na objednávku (faktury) + jejich stavy.
    try {
      enriched.invoices = await prisma.invoice.findMany({
        where: { order_id: order.id },
        orderBy: { id: 'asc' },
        select: {
          id: true, invoice_number: true, type: true, invoice_role: true, direction: true,
          total: true, currency: true, status: true, date_issued: true, date_taxable: true, date_due: true, paid_amount: true,
          parent_invoice_id: true, delivery_status: true, sent_at: true, sent_to: true, send_error: true, send_attempts: true,
        },
      });
    } catch (e) { enriched.invoices = []; }
    res.json(enriched);
  } catch (err) { next(err); }
});

// POST /api/wh/orders/:id/share — Vygeneruj sdílecí token
router.post('/orders/:id/share', async (req, res, next) => {
  try {
    const order = await prisma.order.findUnique({ where: { id: parseInt(req.params.id) } });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });

    // Pokud už má token, vrať ho
    if (order.share_token) {
      return res.json({
        share_token: order.share_token,
        share_url: buildOrderShareUrl('/order/' + order.share_token),
      });
    }

    // Vygeneruj unikátní token
    const crypto = require('crypto');
    const token = crypto.randomBytes(24).toString('hex');

    try {
      const updated = await prisma.order.update({
        where: { id: parseInt(req.params.id) },
        data: { share_token: token },
      });
      res.json({
        share_token: updated.share_token,
        share_url: buildOrderShareUrl('/order/' + updated.share_token),
      });
    } catch (dbErr) {
      // Sloupec share_token pravděpodobně ještě neexistuje — nasaďte migraci
      console.error('Share token DB error (spusťte migraci):', dbErr.message);
      res.status(503).json({ error: 'Sdílení není dostupné — nasaďte databázovou migraci (npx prisma migrate deploy)' });
    }
  } catch (err) { next(err); }
});

// =============================================================================
// PLATBA NA PRODEJNÍ OBJEDNÁVCE — záloha/doplatek + auto-uvolnění do výroby
// =============================================================================
//
// Pevné podcesty pod /orders/:id (přesně před dynamickou PUT /:id).

// PUT /api/wh/orders/:id/payment-config
//   Nastaví parametry platby (rozdělení, výši zálohy, kdy uvolnit výrobu).
//   body: { payment_split?, deposit_amount?, deposit_percent?, release_on_deposit? }
router.put('/orders/:id/payment-config', async (req, res, next) => {
  try {
    const orderId = parseInt(req.params.id, 10);
    if (isNaN(orderId)) return res.status(400).json({ error: 'Neplatné ID' });

    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    if (order.type !== 'sales') {
      return res.status(400).json({ error: 'Platby řešíme jen pro prodejní objednávky' });
    }

    const { payment_split, deposit_amount, deposit_percent, release_on_deposit, final_invoice_lead_days } = req.body || {};
    const data = {};
    if (payment_split !== undefined) data.payment_split = !!payment_split;
    if (deposit_amount !== undefined) {
      data.deposit_amount = deposit_amount === null || deposit_amount === '' ? null : deposit_amount;
    }
    if (deposit_percent !== undefined) {
      data.deposit_percent = deposit_percent === null || deposit_percent === '' ? null : parseInt(deposit_percent, 10);
    }
    if (release_on_deposit !== undefined) data.release_on_deposit = !!release_on_deposit;
    if (final_invoice_lead_days !== undefined) {
      const n = parseInt(final_invoice_lead_days, 10);
      data.final_invoice_lead_days = isNaN(n) ? 14 : Math.max(0, Math.min(180, n));
    }

    // Když uživatel zruší payment_split, vyčistíme zálohové údaje (ale ne final_paid — to je platná platba).
    if (data.payment_split === false) {
      data.deposit_amount = null;
      data.deposit_percent = null;
      data.deposit_paid = false;
      data.deposit_paid_at = null;
    }

    const updated = await prisma.order.update({ where: { id: orderId }, data });
    res.json(updated);
  } catch (err) { next(err); }
});

// POST /api/wh/orders/:id/payment
//   Manuálně označí platbu jako přijatou. Backend rozhodne, jestli překlopit
//   status na 'confirmed' a/nebo rozpadnout objednávku do výroby.
//
//   body: { kind: 'deposit' | 'final' | 'full', paid: boolean (default true) }
//     - 'deposit': označí zálohu (vyžaduje payment_split=true)
//     - 'final':   označí doplatek (vyžaduje payment_split=true)
//     - 'full':    označí jednorázovou platbu (vyžaduje payment_split=false)
//
//   Vrací: { order, released? (info o uvolnění do výroby pokud proběhlo) }
//
//   TODO (Účetní iniciativa): místo manuálního označení tu bude trigger
//   z BankTransaction → Invoice → Order auto-párovače.
// ─── Rozložení plateb (splátkový kalendář) ───────────────────────────────────
// GET  /api/wh/orders/:id/payments           → plán + šablony
// PUT  /api/wh/orders/:id/payments           → uložit plán { scope, payments[] }
// POST /api/wh/orders/:id/payments/:pid/invoice → vystavit fakturu ke splátce (ručně)
// POST /api/wh/orders/:id/payments/:pid/paid    → { paid: boolean }
router.get('/orders/:id/payments', async (req, res, next) => {
  try {
    const pp = require('../services/orders/payment-plan');
    const plan = await pp.getPlan(parseInt(req.params.id, 10));
    if (!plan) return res.status(404).json({ error: 'Objednávka nenalezena' });
    res.json({ ...plan, templates: pp.TEMPLATES, milestones: pp.MILESTONE_LABEL });
  } catch (err) { next(err); }
});
router.put('/orders/:id/payments', async (req, res, next) => {
  try {
    const pp = require('../services/orders/payment-plan');
    const plan = await pp.savePlan(parseInt(req.params.id, 10), req.body || {});
    res.json(plan);
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});
router.post('/orders/:id/payments/:pid/invoice', async (req, res, next) => {
  try {
    const pp = require('../services/orders/payment-plan');
    const r = await pp.issueInvoiceForPayment(parseInt(req.params.pid, 10), { force: !!(req.body && req.body.force), createdByUserId: (req.user && req.user.id) || null, actor: (req.user && (req.user.username || req.user.email)) || 'uživatel' });
    res.json(r);
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message, code: err.code }); next(err); }
});
router.post('/orders/:id/payments/:pid/sent', async (req, res, next) => {
  try {
    const pp = require('../services/orders/payment-plan');
    const r = await pp.setSent(parseInt(req.params.pid, 10), !!(req.body && req.body.sent), { actor: (req.user && (req.user.username || req.user.email)) || 'uživatel' });
    res.json(r);
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});
router.post('/orders/:id/payments/:pid/unlock', async (req, res, next) => {
  try {
    const pp = require('../services/orders/payment-plan');
    const r = await pp.unlockPayment(parseInt(req.params.pid, 10), { actor: (req.user && (req.user.username || req.user.email)) || 'uživatel' });
    res.json(r);
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});
router.post('/orders/:id/payments/:pid/paid', async (req, res, next) => {
  try {
    const pp = require('../services/orders/payment-plan');
    const r = await pp.setPaid(parseInt(req.params.pid, 10), !!(req.body && req.body.paid), { createdById: (req.user && req.user.person && req.user.person.id) || null, actor: (req.user && (req.user.username || req.user.email)) || 'uživatel' });
    res.json(r);
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});

router.post('/orders/:id/payment', async (req, res, next) => {
  try {
    const orderId = parseInt(req.params.id, 10);
    if (isNaN(orderId)) return res.status(400).json({ error: 'Neplatné ID' });

    const { kind, paid } = req.body || {};
    if (!['deposit', 'final', 'full'].includes(kind)) {
      return res.status(400).json({ error: "kind musí být 'deposit' | 'final' | 'full'" });
    }
    const isPaid = paid === undefined ? true : !!paid;

    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    if (order.type !== 'sales') {
      return res.status(400).json({ error: 'Platby řešíme jen pro prodejní objednávky' });
    }

    // Validace dle režimu split
    if ((kind === 'deposit' || kind === 'final') && !order.payment_split) {
      return res.status(400).json({ error: 'Objednávka není rozdělená na zálohu + doplatek' });
    }
    if (kind === 'full' && order.payment_split) {
      return res.status(400).json({ error: "Použij 'deposit' nebo 'final' (objednávka je rozdělená)" });
    }

    const data = {};
    const now = isPaid ? new Date() : null;
    if (kind === 'deposit') {
      data.deposit_paid = isPaid;
      data.deposit_paid_at = now;
    } else if (kind === 'final') {
      data.final_paid = isPaid;
      data.final_paid_at = now;
    } else if (kind === 'full') {
      // jednorázová platba: final_paid drží celkovou částku
      data.final_paid = isPaid;
      data.final_paid_at = now;
    }

    // Auto-status: jakmile přijde záloha nebo plná platba, překlopíme na 'confirmed'
    // (zachováme 'cancelled' / 'delivered' / cokoli pokročilejšího beze změny).
    const updated = await prisma.order.update({ where: { id: orderId }, data });

    let statusChanged = null;
    if (isPaid && ['new', 'quoted', 'ordered'].includes(updated.status)) {
      const after = await prisma.order.update({
        where: { id: orderId },
        data: { status: 'confirmed' },
      });
      statusChanged = { from: updated.status, to: after.status };
    }

    // Načti znovu (s případnou aktualizací statusu) a rozhodni o uvolnění do výroby
    const fresh = await prisma.order.findUnique({ where: { id: orderId } });

    // Po zaplacení zálohy automaticky potvrď všechny rezervace slotů,
    // které patří této objednávce. Idempotentní: updateMany s reservation_status=reserved.
    let reservationsConfirmed = 0;
    if (isPaid) require('../services/orders/it-request').autoSendOnFirstPayment(orderId).catch(() => {}); // IT dotazník po první platbě
    if (isPaid && (kind === 'deposit' || kind === 'full')) {
      const confirmRes = await prisma.slotAssignment.updateMany({
        where: { order_id: orderId, reservation_status: 'reserved' },
        data: { reservation_status: 'confirmed', reservation_confirmed_at: new Date() },
      });
      reservationsConfirmed = confirmRes.count;
      if (confirmRes.count > 0) require('../services/orders/slot-paid-notify').notifySlotPaid(prisma, orderId); // ředitel výroby
    }

    let releaseResult = null;
    if (shouldRelease(fresh)) {
      releaseResult = await releaseOrderToProduction(orderId, {
        createdById: req.user?.person_id || null,
      });
    }

    // Propsání platby doplatku na linked Invoice (pokud existuje doplatková faktura).
    // 'final' nebo 'full' v split-režimu — propis na Invoice.status='paid'/'issued'.
    let finalInvoiceUpdate = null;
    if ((kind === 'final' || kind === 'full') && fresh.final_invoice_id) {
      try {
        if (isPaid) {
          finalInvoiceUpdate = await markFinalInvoicePaid(orderId);
        } else {
          finalInvoiceUpdate = await unmarkFinalInvoicePaid(orderId);
        }
      } catch (e) {
        console.error('[orders/payment] propsání na Invoice selhalo:', e.message);
      }
    }

    res.json({
      order: fresh,
      status_changed: statusChanged,
      release: releaseResult,
      final_invoice_update: finalInvoiceUpdate,
      reservations_confirmed: reservationsConfirmed,
    });
  } catch (err) { next(err); }
});

// POST /api/wh/orders/:id/release-to-production
//   Ruční override — uvolnit do výroby i bez zaplacení (např. interní zakázka).
router.post('/orders/:id/release-to-production', async (req, res, next) => {
  try {
    const orderId = parseInt(req.params.id, 10);
    if (isNaN(orderId)) return res.status(400).json({ error: 'Neplatné ID' });

    const result = await releaseOrderToProduction(orderId, {
      createdById: req.user?.person_id || null,
    });
    if (!result.released && result.reason === 'order_not_found') {
      return res.status(404).json({ error: 'Objednávka nenalezena' });
    }
    if (!result.released && result.reason === 'not_a_sales_order') {
      return res.status(400).json({ error: 'Jen prodejní objednávka se rozpadá do výroby' });
    }
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/wh/orders/:id/issue-final-invoice
//   Ruční vystavení doplatkové faktury (override workeru). Vrací Invoice nebo
//   reason, proč ji nelze vystavit (např. order_not_found, already_issued).
//   body: { skipEligibilityChecks?: bool } — true = vystavit i bez zaplacené zálohy
router.post('/orders/:id/issue-final-invoice', async (req, res, next) => {
  try {
    const orderId = parseInt(req.params.id, 10);
    if (isNaN(orderId)) return res.status(400).json({ error: 'Neplatné ID' });

    const skipChecks = !!req.body?.skipEligibilityChecks;
    const result = await issueFinalInvoiceForOrder(orderId, {
      createdByUserId: req.user?.id || null,
      skipEligibilityChecks: skipChecks,
    });
    if (result.reason === 'order_not_found') {
      return res.status(404).json({ error: 'Objednávka nenalezena' });
    }
    if (result.reason === 'not_a_sales_order') {
      return res.status(400).json({ error: 'Jen prodejní objednávka může mít doplatkovou fakturu' });
    }
    if (result.reason === 'already_issued') {
      return res.status(409).json({ error: 'Faktura na doplatek už byla vystavena', invoice: result.invoice });
    }
    if (result.reason === 'payment_not_split') {
      return res.status(400).json({ error: 'Objednávka nemá rozdělenou platbu' });
    }
    if (result.reason === 'deposit_not_paid' && !skipChecks) {
      return res.status(400).json({ error: 'Záloha ještě nebyla zaplacena. Použij skipEligibilityChecks pro override.' });
    }
    if (result.reason === 'final_amount_zero') {
      return res.status(400).json({ error: 'Částka doplatku je 0 — není co fakturovat' });
    }
    res.json(result);
  } catch (err) { next(err); }
});

// PUT /api/wh/orders/:id
router.put('/orders/:id', async (req, res, next) => {
  try {
    const orderId = parseInt(req.params.id);
    const allowed = {};
    const fields = ['status', 'currency', 'note', 'expected_delivery', 'items_count', 'total_amount', 'company_id', 'sales_person_id', 'financing_type', 'leasing_company_id'];
    for (const f of fields) {
      if (req.body[f] !== undefined) allowed[f] = req.body[f];
    }
    // Nákupní objednávka: revize, potvrzený termín, podmínky (JSON po_data se slučuje po klíčích)
    if (req.body.revision !== undefined) allowed.revision = Math.max(0, parseInt(req.body.revision) || 0);
    if (req.body.confirmed_delivery !== undefined) allowed.confirmed_delivery = parseDate(req.body.confirmed_delivery);
    if (req.body.po_data && typeof req.body.po_data === 'object' && !Array.isArray(req.body.po_data)) {
      const cur = await prisma.order.findUnique({ where: { id: orderId }, select: { po_data: true } });
      const merged = Object.assign({}, (cur && cur.po_data) || {});
      for (const [k, v] of Object.entries(req.body.po_data)) {
        if (!/^[a-z_]{1,40}$/.test(k)) continue;
        const s = v == null ? '' : String(v).slice(0, 2000);
        if (s.trim() === '') delete merged[k]; else merged[k] = s;
      }
      allowed.po_data = merged;
    }
    // Náš účet pro platby zákazníka — propíše se i na dosud nezaplacené faktury objednávky (koncept / vystavená / odeslaná)
    if (req.body.payment_account_id !== undefined) {
      const pa = parseInt(req.body.payment_account_id, 10);
      allowed.payment_account_id = pa > 0 ? pa : null;
      const fields = await require('../services/orders/payment-plan').paymentAccountFields(prisma, allowed.payment_account_id);
      if (allowed.payment_account_id && !Object.keys(fields).length) return res.status(400).json({ error: 'Bankovní účet nenalezen' });
      await prisma.invoice.updateMany({ where: { order_id: orderId, direction: 'ar', status: { in: ['draft', 'issued', 'sent'] } }, data: Object.keys(fields).length ? fields : { partner_bank_account: null, partner_iban: null } });
    }
    // Slíbeno s místem: při ANO je povinná lokalita i termín; změna zadání znovu povolí upozornění
    if (req.body.location_promised !== undefined) {
      const promised = !!req.body.location_promised;
      allowed.location_promised = promised;
      if (promised) {
        const area = String(req.body.location_search_area || '').trim().slice(0, 255);
        const dl = parseDate(req.body.location_search_deadline);
        if (!area) return res.status(400).json({ error: 'Vyplň lokalitu, kde se má místo hledat' });
        if (!dl) return res.status(400).json({ error: 'Vyplň termín, do kdy má být místo vyřešené' });
        const prev = await prisma.order.findUnique({ where: { id: orderId }, select: { location_search_area: true, location_search_deadline: true, location_promised: true } });
        const changed = !prev || !prev.location_promised || prev.location_search_area !== area || String(prev.location_search_deadline || '').slice(0, 10) !== String(dl).slice(0, 10);
        allowed.location_search_area = area;
        allowed.location_search_deadline = dl;
        if (changed) allowed.location_notified_at = null;
      } else {
        allowed.location_search_area = null;
        allowed.location_search_deadline = null;
      }
    }
    if (allowed.company_id) allowed.company_id = parseInt(allowed.company_id);
    if (allowed.sales_person_id !== undefined) allowed.sales_person_id = allowed.sales_person_id ? parseInt(allowed.sales_person_id) : null;
    if (allowed.financing_type !== undefined) allowed.financing_type = ['own', 'leasing'].includes(allowed.financing_type) ? allowed.financing_type : null;
    if (allowed.leasing_company_id !== undefined) allowed.leasing_company_id = allowed.leasing_company_id ? parseInt(allowed.leasing_company_id) : null;
    if (allowed.items_count !== undefined) allowed.items_count = parseInt(allowed.items_count) || 0;
    if (allowed.total_amount !== undefined) allowed.total_amount = parseFloat(allowed.total_amount) || 0;
    if (allowed.expected_delivery !== undefined) {
      allowed.expected_delivery = parseDate(allowed.expected_delivery);
      // Zadané datum = ruční override (neautomatizovat). Vymazané = zpět na auto z posledního slotu.
      allowed.expected_delivery_manual = !!allowed.expected_delivery;
    }

    // Nákupní objednávku nelze objednat/potvrdit, dokud má položku bez ceny
    if (['ordered', 'confirmed'].includes(allowed.status)) {
      const cur = await prisma.order.findUnique({ where: { id: orderId }, select: { type: true, items: { select: { name: true, unit_price: true, status: true } } } });
      if (cur && ['purchase', 'cooperation'].includes(cur.type)) {
        const bad = cur.items.filter((i) => i.status !== 'cancelled' && !(Number(i.unit_price) > 0));
        if (bad.length) return res.status(400).json({ error: 'Nelze objednat — položky bez ceny: ' + bad.map((i) => i.name).slice(0, 5).join(', ') });
      }
    }

    // Při zrušení objednávky uvolni sloty
    if (allowed.status === 'cancelled') {
      const assignments = await prisma.slotAssignment.findMany({ where: { order_id: orderId } });
      const slotIds = [...new Set(assignments.map(a => a.slot_id))];
      await prisma.slotAssignment.deleteMany({ where: { order_id: orderId } });
      // Uvolni sloty, které nemají další přiřazení
      for (const sid of slotIds) {
        const remaining = await prisma.slotAssignment.count({ where: { slot_id: sid } });
        if (remaining === 0) {
          await prisma.productionSlot.update({ where: { id: sid }, data: { status: 'open' } });
        }
      }
    }

    const order = await prisma.order.update({
      where: { id: orderId },
      data: allowed,
      include: { items: true },
    });
    if (req.body.location_promised !== undefined) require('../services/orders/site-search-notify').notifyIfDue(orderId).catch(() => {});
    res.json(order);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/orders/:id
// DELETE /api/wh/orders/imported — hromadně smazat naimportované objednávky (stav „imported", jen admin).
// ?dry=1 jen spočítá. Pevná podcesta MUSÍ být nad /orders/:id.
router.delete('/orders/imported', require('../middleware/auth').requireAdmin, async (req, res, next) => {
  try {
    // Import z Factorify = stav „imported" NEBO číslo objednávky FY-… (i ty už ukončené)
    const where = { OR: [{ status: 'imported' }, { order_number: { startsWith: 'FY-' } }] };
    if (req.query.type) where.type = String(req.query.type);
    const orders = await prisma.order.findMany({ where, select: { id: true, order_number: true } });
    if (req.query.dry === '1') return res.json({ count: orders.length });
    let deleted = 0; const failed = [];
    for (const o of orders) {
      try {
        const assignments = await prisma.slotAssignment.findMany({ where: { order_id: o.id } });
        const slotIds = [...new Set(assignments.map((a) => a.slot_id))];
        await prisma.slotAssignment.deleteMany({ where: { order_id: o.id } });
        for (const sid of slotIds) {
          const remaining = await prisma.slotAssignment.count({ where: { slot_id: sid } });
          if (remaining === 0) await prisma.productionSlot.update({ where: { id: sid }, data: { status: 'open' } });
        }
        await prisma.order.delete({ where: { id: o.id } });
        deleted++;
      } catch (e) { failed.push(o.order_number); }
    }
    await logAudit({ action: 'delete', entity: 'order', entity_id: 0, description: `Hromadně smazány objednávky importované z Factorify: ${deleted} (přeskočeno ${failed.length})`, user: req.user }).catch(() => {});
    res.json({ deleted, failed });
  } catch (err) { next(err); }
});

router.delete('/orders/:id', async (req, res, next) => {
  try {
    const orderId = parseInt(req.params.id);

    // Uvolni sloty přiřazené k této objednávce
    const assignments = await prisma.slotAssignment.findMany({ where: { order_id: orderId } });
    const slotIds = [...new Set(assignments.map(a => a.slot_id))];
    await prisma.slotAssignment.deleteMany({ where: { order_id: orderId } });
    // Uvolni sloty, které nemají další přiřazení
    for (const sid of slotIds) {
      const remaining = await prisma.slotAssignment.count({ where: { slot_id: sid } });
      if (remaining === 0) {
        await prisma.productionSlot.update({ where: { id: sid }, data: { status: 'open' } });
      }
    }

    await prisma.order.delete({ where: { id: orderId } });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ─── POLOŽKY OBJEDNÁVEK ───────────────────────────────────────────────────

// Kapacita kamionu podle délky (verze): kolik stejných strojů se vejde na 1 kamion.
const TRUCK_CAPACITY = { L1: 4, L2: 4, L3: 3, L4: 3 };

// Automatické přepnutí ceny za kus na kamionovou, když počet stejného stroje na
// objednávce dosáhne kapacity kamionu dané délky. Sahá jen na ceny, které odpovídají
// známé maloobchodní nebo kamionové ceně z ceníku — ručně přepsané ceny nechává být.
// Nakonec přepočítá celkovou částku objednávky.
async function applyTruckPricing(orderId) {
  const oid = parseInt(orderId, 10);
  if (!oid) return;
  const order = await prisma.order.findUnique({ where: { id: oid }, select: { id: true, currency: true } });
  const items = await prisma.orderItem.findMany({ where: { order_id: oid }, orderBy: { id: 'asc' } });
  if (order && items.length) {
    const cur = order.currency === 'EUR' ? 'EUR' : 'CZK';
    const pls = await prisma.salesPricelistItem.findMany({
      where: { active: true, kind: 'machine' },
      select: { id: true, name_cs: true, name_en: true, product_id: true, model_version: true, price_czk: true, price_eur: true, truck_price_czk: true, truck_price_eur: true },
    });
    const num = (d) => (d == null ? null : Number(d));
    const matchPl = (it) => {
      if (it.product_id) { const byP = pls.find((p) => p.product_id && p.product_id === it.product_id); if (byP) return byP; }
      const nm = String(it.name || '').trim();
      return pls.find((p) => {
        const cs = (p.name_cs || '').trim(), en = (p.name_en || '').trim();
        return nm === cs || (en && nm === en) || (en && cs && nm === (en + '\n' + cs)) || (en && cs && nm === (cs + '\n' + en));
      });
    };
    const groups = new Map();   // pl.id -> count
    const itemPl = new Map();   // orderItem.id -> pl
    for (const it of items) {
      const p = matchPl(it);
      if (!p) continue;
      itemPl.set(it.id, p);
      groups.set(p.id, (groups.get(p.id) || 0) + 1);
    }
    const eps = 0.005;
    for (const it of items) {
      const p = itemPl.get(it.id);
      if (!p) continue;
      const cap = TRUCK_CAPACITY[p.model_version];
      if (!cap) continue;
      const retail = cur === 'EUR' ? num(p.price_eur) : num(p.price_czk);
      const truck = cur === 'EUR' ? num(p.truck_price_eur) : num(p.truck_price_czk);
      if (truck == null) continue; // bez kamionové ceny neřešíme
      const target = (groups.get(p.id) >= cap) ? truck : retail;
      if (target == null) continue;
      const cp = num(it.unit_price) || 0;
      const recognized = cp === 0 || (retail != null && Math.abs(cp - retail) < eps) || Math.abs(cp - truck) < eps;
      if (!recognized) continue; // ruční cena — nesahat
      if (Math.abs(cp - target) > eps) {
        const qty = Number(it.quantity) || 1;
        await prisma.orderItem.update({ where: { id: it.id }, data: { unit_price: target, total_price: qty * target } });
      }
    }
  }
  const all = await prisma.orderItem.findMany({ where: { order_id: oid } });
  const total = all.reduce((s, i) => s + Number(i.total_price || 0), 0);
  await prisma.order.update({ where: { id: oid }, data: { total_amount: total, items_count: all.length } });
}

// GET /api/wh/orders/:id/items
router.get('/orders/:id/items', async (req, res, next) => {
  try {
    const items = await prisma.orderItem.findMany({
      where: { order_id: parseInt(req.params.id) },
      include: { material: { select: { id: true, name: true, code: true, unit: true } } },
      orderBy: { id: 'asc' },
    });
    res.json(items);
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/orders/:id/items
router.post('/orders/:id/items', async (req, res, next) => {
  try {
    const { product_id, material_id, name, quantity, unit, total_price, note, expected_delivery, serial_number, spec, vat_rate, production_ref, needed_by } = req.body;
    let unit_price = req.body.unit_price;
    // Nákupní objednávka: chybí-li cena, doplň z nákupního ceníku dodavatele
    if (material_id && !(parseFloat(unit_price) > 0)) {
      const ord = await prisma.order.findUnique({ where: { id: parseInt(req.params.id) }, select: { company_id: true, type: true } });
      if (ord && ['purchase', 'cooperation'].includes(ord.type)) {
        const t = pickTier((await loadPriceTiers(ord.company_id, [parseInt(material_id)]))[parseInt(material_id)], parseFloat(quantity) || 1);
        if (t) unit_price = t.price;
      }
    }
    // Stroj s vybranou zemí určení: výrobní číslo se přidělí z řady té země (kontrola řady PŘED vytvořením položky)
    const destCc = String(req.body.destination_country || '').trim().toUpperCase();
    let autoSeries = null; let manualSerial = serial_number ? String(serial_number).trim() : '';
    if (destCc.length === 2 && !manualSerial) {
      const list = await prisma.productionSerialSeries.findMany({ where: { country: destCc, active: true }, orderBy: { id: 'asc' } });
      if (!list.length) return res.status(400).json({ error: 'Pro zemi ' + destCc + ' není založená žádná číselná řada — založ ji v záložce Výrobní čísla', code: 'no_series' });
      if (list.length > 1 && !req.body.series_id) return res.status(409).json({ error: 'Pro zemi ' + destCc + ' je víc řad — vyber jednu', code: 'multiple', options: list.map(serialSeriesView) });
      autoSeries = list.find((x) => String(x.id) === String(req.body.series_id)) || list[0];
    }
    if (manualSerial) {
      const dup = await serialInUse(manualSerial);
      if (dup) return res.status(409).json({ error: 'Výrobní číslo ' + manualSerial + ' už je použité u objednávky ' + ((dup.order && dup.order.order_number) || ('#' + dup.order_id)), code: 'serial_duplicate' });
    }
    const autoSerial = autoSeries ? await allocateSerial(autoSeries) : null;
    if (autoSeries && !autoSerial) return res.status(500).json({ error: 'Nepodařilo se najít volné výrobní číslo — zkontroluj počáteční číslo řady' });
    const item = await prisma.orderItem.create({
      data: {
        destination_country: destCc.length === 2 ? destCc : null,
        order_id: parseInt(req.params.id),
        product_id: product_id ? parseInt(product_id) : null,
        material_id: material_id ? parseInt(material_id) : null,
        name: name || '—',
        quantity: parseFloat(quantity) || 1,
        unit: unit || 'ks',
        unit_price: parseFloat(unit_price) || 0,
        total_price: parseFloat(total_price) || (parseFloat(quantity) || 1) * (parseFloat(unit_price) || 0),
        note: note || null,
        expected_delivery: parseDate(expected_delivery),
        needed_by: parseDate(needed_by),
        serial_number: manualSerial || autoSerial || null,
        spec: spec ? String(spec).trim() || null : null,
        vat_rate: vat_rate !== undefined && vat_rate !== null && vat_rate !== '' ? parseFloat(vat_rate) : null,
        production_ref: production_ref ? String(production_ref).trim().slice(0, 100) || null : null,
      },
    });
    // Auto kamionová cena při plném kamionu + přepočet celkové částky
    await applyTruckPricing(req.params.id);
    res.status(201).json(item);
  } catch (err) {
    next(err);
  }
});

// Výrobní číslo smí přepsat i když je vygenerované z řady jen Tomáš a Jan Holý
function smiMenitVyrobniCislo(user) {
  const person = user && user.person;
  if (!person) return false;
  const nz = (x) => String(x || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const fn = nz(person.first_name), ln = nz(person.last_name);
  return ln === 'holy' && (fn === 'tomas' || fn === 'jan');
}

// PUT /api/wh/orders/:orderId/items/:itemId
router.put('/orders/:orderId/items/:itemId', async (req, res, next) => {
  try {
    // Whitelist polí + konverze typů (nikdy nespreaduj req.body napřímo do data)
    const allowed = {};
    const stringFields = ['name', 'unit', 'note', 'serial_number', 'spec', 'delivery_place', 'production_ref'];
    const intFields = ['product_id', 'material_id'];
    const floatFields = ['quantity', 'unit_price', 'total_price', 'delivered_quantity', 'vat_rate'];
    const dateFields = ['expected_delivery', 'confirmed_delivery', 'needed_by'];
    // Rozpis dílčích dodávek [{qty, requested, confirmed}]
    if (req.body.deliveries !== undefined) {
      allowed.deliveries = Array.isArray(req.body.deliveries)
        ? req.body.deliveries.slice(0, 50).map((d) => ({ qty: parseFloat(d && d.qty) || 0, requested: (d && d.requested) || null, confirmed: (d && d.confirmed) || null }))
        : [];
    }
    // Stav položky (jen známé hodnoty)
    if (req.body.status !== undefined && ['pending', 'ordered', 'partial', 'completed', 'cancelled'].includes(String(req.body.status))) allowed.status = String(req.body.status);
    // Změna množství / ceny za kus bez explicitní celkové ceny → dopočítat celkem řádku
    if ((req.body.quantity !== undefined || req.body.unit_price !== undefined) && req.body.total_price === undefined) {
      const cur = await prisma.orderItem.findUnique({ where: { id: parseInt(req.params.itemId) }, select: { quantity: true, unit_price: true } });
      if (cur) {
        const q = req.body.quantity !== undefined ? (parseFloat(req.body.quantity) || 0) : Number(cur.quantity);
        const up = req.body.unit_price !== undefined ? (parseFloat(req.body.unit_price) || 0) : Number(cur.unit_price);
        allowed.total_price = Math.round(q * up * 100) / 100;
      }
    }

    for (const f of stringFields) {
      if (req.body[f] !== undefined) {
        // Prázdný string → null (aby se v DB neukládal prázdný serial "")
        const v = req.body[f];
        allowed[f] = v != null && String(v).trim() !== '' ? String(v).trim() : null;
      }
    }
    // Vygenerované výrobní číslo (z řady dané země) je zamčené — nejde ručně měnit ani mazat, ani přepnout zemi
    if (req.body.serial_number !== undefined || req.body.destination_country !== undefined) {
      const cur = await prisma.orderItem.findUnique({ where: { id: parseInt(req.params.itemId, 10) }, select: { serial_number: true, destination_country: true } });
      if (cur && cur.serial_number && cur.destination_country && !smiMenitVyrobniCislo(req.user)) {
        const sameSerial = req.body.serial_number === undefined || String(req.body.serial_number || '').trim() === cur.serial_number;
        const sameCountry = req.body.destination_country === undefined || String(req.body.destination_country || '').trim().toUpperCase() === cur.destination_country;
        if (!sameSerial || !sameCountry) return res.status(409).json({ error: 'Výrobní číslo ' + cur.serial_number + ' bylo vygenerováno z řady země ' + cur.destination_country + ' a nelze ho ručně měnit.', code: 'serial_locked' });
      }
    }
    // Země určení (kam jede prádlomat) — dvoupísmenný kód
    if (req.body.destination_country !== undefined) {
      const cc = String(req.body.destination_country || '').trim().toUpperCase();
      allowed.destination_country = cc.length === 2 ? cc : null;
    }
    // Kontrola duplicit: dvě položky nesmí mít stejné výrobní číslo
    if (allowed.serial_number) {
      const dup = await serialInUse(allowed.serial_number, parseInt(req.params.itemId, 10));
      if (dup) return res.status(409).json({ error: 'Výrobní číslo ' + allowed.serial_number + ' už je použité u objednávky ' + ((dup.order && dup.order.order_number) || ('#' + dup.order_id)), code: 'serial_duplicate' });
    }
    for (const f of intFields) if (req.body[f] !== undefined) allowed[f] = req.body[f] ? parseInt(req.body[f]) : null;
    for (const f of floatFields) if (req.body[f] !== undefined) allowed[f] = req.body[f] !== null && req.body[f] !== '' ? parseFloat(req.body[f]) : null;
    for (const f of dateFields) if (req.body[f] !== undefined) allowed[f] = parseDate(req.body[f]);

    const item = await prisma.orderItem.update({
      where: { id: parseInt(req.params.itemId) },
      data: allowed,
    });
    // Přepočet celkové částky objednávky (po změně množství / ceny / smazání řádku)
    if (allowed.quantity !== undefined || allowed.unit_price !== undefined || allowed.total_price !== undefined) {
      const oid = parseInt(req.params.orderId);
      if (oid) {
        const all = await prisma.orderItem.findMany({ where: { order_id: oid }, select: { total_price: true } });
        const total = all.reduce((s, i) => s + Number(i.total_price || 0), 0);
        await prisma.order.update({ where: { id: oid }, data: { total_amount: total, items_count: all.length } });
      }
    }
    res.json(item);
  } catch (err) {
    next(err);
  }
});

// PUT /api/wh/orders/:orderId/items/:itemId — editace položky objednávky
router.put('/orders/:orderId/items/:itemId', async (req, res, next) => {
  try {
    const { name, quantity, unit, unit_price } = req.body;
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (quantity !== undefined) {
      updateData.quantity = parseFloat(quantity);
      updateData.total_price = parseFloat(quantity) * parseFloat(unit_price || req.body.unit_price || 0);
    }
    if (unit !== undefined) updateData.unit = unit;
    if (unit_price !== undefined) {
      updateData.unit_price = parseFloat(unit_price);
      updateData.total_price = parseFloat(quantity || req.body.quantity || 0) * parseFloat(unit_price);
    }

    const item = await prisma.orderItem.update({
      where: { id: parseInt(req.params.itemId) },
      data: updateData,
    });

    // Přepočítej celkovou částku objednávky
    const allItems = await prisma.orderItem.findMany({
      where: { order_id: parseInt(req.params.orderId) },
    });
    const newTotal = allItems.reduce((sum, i) => sum + parseFloat(i.total_price || 0), 0);
    await prisma.order.update({
      where: { id: parseInt(req.params.orderId) },
      data: { total_amount: newTotal, items_count: allItems.length },
    });

    res.json(item);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/orders/:orderId/items/:itemId
router.delete('/orders/:orderId/items/:itemId', async (req, res, next) => {
  try {
    const itemId = parseInt(req.params.itemId);
    // Uvolni sloty přiřazené k této položce
    const assignments = await prisma.slotAssignment.findMany({ where: { order_item_id: itemId } });
    const slotIds = [...new Set(assignments.map(a => a.slot_id))];
    await prisma.slotAssignment.deleteMany({ where: { order_item_id: itemId } });
    for (const sid of slotIds) {
      const remaining = await prisma.slotAssignment.count({ where: { slot_id: sid } });
      if (remaining === 0) {
        await prisma.productionSlot.update({ where: { id: sid }, data: { status: 'open' } });
      }
    }
    await prisma.orderItem.delete({ where: { id: itemId } });
    await applyTruckPricing(req.params.orderId);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/orders/:orderId/items/:itemId/duplicate — naklonuje položku
// jako nový samostatný řádek včetně konfigurací (OrderItemConfig). Používá se
// když chce uživatel další kus stejného výrobku se stejnou konfigurací —
// místo zvýšení quantity (které by konfiguraci neodlišilo).
router.post('/orders/:orderId/items/:itemId/duplicate', async (req, res, next) => {
  try {
    const orderId = parseInt(req.params.orderId);
    const itemId = parseInt(req.params.itemId);
    const source = await prisma.orderItem.findUnique({
      where: { id: itemId },
      include: { configs: true },
    });
    if (!source) return res.status(404).json({ error: 'Položka nenalezena' });
    if (source.order_id !== orderId) return res.status(400).json({ error: 'Položka nepatří k této objednávce' });

    const clone = await prisma.orderItem.create({
      data: {
        order_id: orderId,
        product_id: source.product_id,
        material_id: source.material_id,
        name: source.name,
        quantity: 1,
        unit: source.unit,
        unit_price: source.unit_price,
        total_price: source.unit_price, // 1 × unit_price
        note: source.note,
        spec: source.spec, // výbava / popis zůstává i u kopie
        destination_country: source.destination_country, // země určení; výrobní číslo se nekopíruje (musí být unikátní)
        expected_delivery: source.expected_delivery,
        configs: source.configs.length
          ? { create: source.configs.map(c => ({ option_id: c.option_id, custom_value: c.custom_value })) }
          : undefined,
      },
      include: { configs: { include: { option: { include: { group: true } } } } },
    });

    // Auto kamionová cena při plném kamionu + přepočet celkové částky
    await applyTruckPricing(orderId);
    res.status(201).json(clone);
  } catch (err) { next(err); }
});

// DELETE /api/wh/order-items/:id — kompatibilní alias (frontend volá tuto cestu)
router.delete('/order-items/:id', async (req, res, next) => {
  try {
    const itemId = parseInt(req.params.id);
    const oiRow = await prisma.orderItem.findUnique({ where: { id: itemId }, select: { order_id: true } });
    // Uvolni sloty přiřazené k této položce
    const assignments = await prisma.slotAssignment.findMany({ where: { order_item_id: itemId } });
    const slotIds = [...new Set(assignments.map(a => a.slot_id))];
    await prisma.slotAssignment.deleteMany({ where: { order_item_id: itemId } });
    for (const sid of slotIds) {
      const remaining = await prisma.slotAssignment.count({ where: { slot_id: sid } });
      if (remaining === 0) {
        await prisma.productionSlot.update({ where: { id: sid }, data: { status: 'open' } });
      }
    }
    await prisma.orderItem.delete({ where: { id: itemId } });
    if (oiRow) await applyTruckPricing(oiRow.order_id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/orders/:id/authorize — Tomáš/Jan autorizuje podepsanou objednávku.
// Stav 'signed' → 'confirmed'; poté se zákazníkovi automaticky odešle potvrzení
// objednávky + faktura (zálohová při záloze, plná při platbě celé částky předem).
router.post('/orders/:id/authorize', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    if (order.status === 'confirmed') return res.json({ ok: true, already: true });
    if (order.status !== 'signed') return res.status(400).json({ error: 'Autorizovat lze jen podepsanou objednávku.' });
    // Volitelný podpis dodavatele (Jan/Tomáš) — „objednávku potvrzuji a autorizuji".
    const sig = (req.body && typeof req.body.signature === 'string' && /^data:image\//.test(req.body.signature)) ? req.body.signature.slice(0, 600000) : null;
    const place = (req.body && req.body.place) ? String(req.body.place).slice(0, 120) : null;
    await prisma.order.update({ where: { id }, data: {
      status: 'confirmed', authorized_at: new Date(),
      authorized_by_user_id: (req.user && req.user.id) || null,
      authorizer_signature_data: sig,
      authorizer_place: place,
    } });
    let _authName = null;
    try { if (req.user && req.user.id) { const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { display_name: true, username: true } }); _authName = u && (u.display_name || u.username); } } catch (e) {}
    require('../services/order-events').logOrderEvent(id, { type: 'authorized', label: 'Objednávka autorizována dodavatelem', detail: place ? ('místo: ' + place) : null, actor: _authName || 'dodavatel' });
    require('../services/order-docs').sendOrderConfirmationDocs(id).catch((e) => console.error('[order-authorize] doklady:', e && e.message));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /api/wh/orders/:id/history — časová osa (co se s objednávkou dělo) + související doklady.
router.get('/orders/:id/history', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });

    // Autorizující (jméno) pro popisek.
    let authorizerName = null;
    if (order.authorized_by_user_id) {
      try {
        const u = await prisma.user.findUnique({ where: { id: order.authorized_by_user_id }, select: { display_name: true, username: true } });
        if (u) authorizerName = u.display_name || u.username || null;
      } catch (e) {}
    }

    const invoices = await prisma.invoice.findMany({
      where: { order_id: id }, orderBy: { id: 'asc' },
      select: { id: true, invoice_number: true, type: true, invoice_role: true, total: true, currency: true, status: true, date_issued: true, date_due: true, paid_amount: true },
    });

    const invLabel = (inv) => (inv.invoice_role === 'deposit' || inv.type === 'proforma_issued') ? 'Zálohová faktura' : 'Faktura';

    // ── Časová osa ──
    // Primárně z logu událostí (OrderEvent); doplníme odvozené milníky, které
    // v logu nejsou (starší objednávky, platby označené ručně). Bez duplicit.
    let events = [];
    try {
      events = await prisma.orderEvent.findMany({ where: { order_id: id }, orderBy: { ts: 'asc' } });
    } catch (e) {}
    const tl = events.map((e) => ({ ts: new Date(e.ts).toISOString(), label: e.label, detail: e.detail || null, actor: e.actor || null }));
    const loggedTypes = new Set(events.map((e) => e.type));
    const derive = (cond, ts, label, detail) => { if (cond && ts) tl.push({ ts: new Date(ts).toISOString(), label, detail: detail || null, actor: null }); };
    // Odvozené doplňky jen když chybí odpovídající událost:
    derive(!loggedTypes.has('order_created'), order.created_at, 'Objednávka vytvořena', order.order_number);
    derive(!loggedTypes.has('customer_signed'), order.signed_at, 'Zákazník podepsal', order.signature_place ? ('místo: ' + order.signature_place) : null);
    derive(!loggedTypes.has('authorized'), order.authorized_at, 'Autorizováno dodavatelem', authorizerName);
    derive(!loggedTypes.has('docs_emailed'), order.customer_docs_sent_at, 'Doklady odeslány zákazníkovi', null);
    if (!loggedTypes.has('invoice_created')) invoices.forEach((inv) => derive(true, inv.date_issued, 'Vystavena ' + invLabel(inv).toLowerCase(), inv.invoice_number));
    // Platby, uvolnění, doručení, vypršení — vždy z polí (nelogují se jako událost jinde):
    derive(true, order.deposit_paid_at, 'Záloha zaplacena', null);
    derive(true, order.final_paid_at, 'Doplatek zaplacen', null);
    derive(true, order.released_at, 'Uvolněno do výroby', null);
    derive(!loggedTypes.has('expired'), order.expired_at, 'Vypršelo — sloty uvolněny', null);
    derive(true, order.delivered_at, 'Doručeno', null);
    tl.sort((a, b) => new Date(a.ts) - new Date(b.ts));

    // ── Související doklady ──
    const documents = [];
    if (['signed', 'confirmed', 'ordered', 'delivered', 'in_production'].includes(order.status) || order.confirmation_pdf_path) {
      documents.push({ kind: 'order', title: 'Potvrzená objednávka ' + order.order_number, status: order.status, url: '/api/wh/orders/' + id + '/confirmation-pdf' });
    }
    invoices.forEach((inv) => {
      documents.push({ kind: 'invoice', title: invLabel(inv) + ' ' + (inv.invoice_number || ('#' + inv.id)), status: inv.status, total: inv.total, currency: inv.currency, paid_amount: inv.paid_amount, date_due: inv.date_due, url: '/api/accounting/invoices/' + inv.id + '/pdf' });
    });

    res.json({ order_id: id, order_number: order.order_number, status: order.status, timeline: tl, documents });
  } catch (err) { next(err); }
});

// GET /api/wh/orders/:id/confirmation-pdf — PDF potvrzené objednávky (uložené, nebo vygenerované on-the-fly).
router.get('/orders/:id/confirmation-pdf', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({ where: { id }, include: { company: true, items: true, sales_person: { select: { id: true, first_name: true, last_name: true } } } });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });

    const fs = require('fs');
    const disp = (req.query.download === '1' ? 'attachment' : 'inline') + '; filename="Objednavka-' + order.order_number + '.pdf"';
    // ?fresh=1 — vždy vygeneruj z aktuálních dat podle šablony (tlačítko „Objednávka" v detailu); uložené potvrzené PDF zůstane beze změny.
    if (req.query.fresh === '1') {
      let our = null;
      try { our = await require('../services/settings').getOurCompany(); } catch (e) {}
      const buf = await require('../services/order-docs').buildOrderPdfBuffer(order, our);
      if (!buf || !buf.length) return res.status(500).json({ error: 'PDF se nepodařilo vygenerovat' });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', disp);
      return res.end(buf);
    }
    // Uložené PDF z data volume má přednost.
    if (order.confirmation_pdf_path && fs.existsSync(order.confirmation_pdf_path)) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="Objednavka-' + order.order_number + '.pdf"');
      return fs.createReadStream(order.confirmation_pdf_path).pipe(res);
    }
    // Fallback: vygeneruj on-the-fly.
    let ourCompany = null;
    try { ourCompany = await require('../services/settings').getOurCompany(); } catch (e) {}
    const { buildAndStoreOrderPdf } = require('../services/order-docs');
    const { buffer } = await buildAndStoreOrderPdf(order, ourCompany);
    if (!buffer || !buffer.length) return res.status(500).json({ error: 'PDF se nepodařilo vygenerovat' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="Objednavka-' + order.order_number + '.pdf"');
    res.end(buffer);
  } catch (err) { next(err); }
});

// ─── SKLADY ───────────────────────────────────────────────────────────────

// GET /api/wh/warehouses
router.get('/warehouses', async (req, res, next) => {
  try {
    const warehouses = await prisma.warehouse.findMany({
      where: { active: true },
      include: {
        manager: { select: { id: true, first_name: true, last_name: true } },
        _count: { select: { locations: true, movements: true } },
      },
      orderBy: { name: 'asc' },
    });
    res.json(warehouses);
  } catch (err) {
    next(err);
  }
});

// GET /api/wh/warehouses/:id — detail skladu s pozicemi a pracovišti
router.get('/warehouses/:id', async (req, res, next) => {
  try {
    const wh = await prisma.warehouse.findUnique({
      where: { id: parseInt(req.params.id) },
      include: {
        manager: { select: { id: true, first_name: true, last_name: true } },
        locations: { orderBy: [{ section: 'asc' }, { rack: 'asc' }, { position: 'asc' }] },
        workstations_input: { select: { id: true, name: true, code: true } },
        workstations_output: { select: { id: true, name: true, code: true } },
        _count: { select: { locations: true, movements: true } },
      },
    });
    if (!wh) return res.status(404).json({ error: 'Sklad nenalezen' });
    res.json(wh);
  } catch (err) { next(err); }
});

// POST /api/wh/warehouses
router.post('/warehouses', async (req, res, next) => {
  try {
    const wh = await prisma.warehouse.create({ data: req.body });
    await logAudit({ action: 'create', entity: 'warehouse', entity_id: wh.id, description: `Vytvořen sklad: ${wh.name}`, snapshot: makeSnapshot(wh), user: req.user });
    res.status(201).json(wh);
  } catch (err) {
    next(err);
  }
});

// PUT /api/wh/warehouses/:id
router.put('/warehouses/:id', async (req, res, next) => {
  try {
    const before = await prisma.warehouse.findUnique({ where: { id: parseInt(req.params.id) } });
    const wh = await prisma.warehouse.update({ where: { id: parseInt(req.params.id) }, data: req.body });
    const changes = diffObjects(before, wh);
    if (changes) await logAudit({ action: 'update', entity: 'warehouse', entity_id: wh.id, description: `Upraven sklad: ${wh.name}`, changes, snapshot: makeSnapshot(before), user: req.user });
    res.json(wh);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/warehouses/:id — smaže sklad jen pokud nemá naskladněné zboží
router.delete('/warehouses/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const before = await prisma.warehouse.findUnique({ where: { id } });

    // Zkontroluj, jestli sklad má pohyby (= naskladněné zboží)
    const movementCount = await prisma.inventoryMovement.count({ where: { warehouse_id: id } });
    if (movementCount > 0) {
      return res.status(409).json({ error: 'Sklad nelze smazat — obsahuje naskladněné zboží (' + movementCount + ' pohybů)' });
    }

    // Smaž pozice a pak sklad
    await prisma.warehouseLocation.deleteMany({ where: { warehouse_id: id } });
    await prisma.warehouse.delete({ where: { id } });
    await logAudit({ action: 'delete', entity: 'warehouse', entity_id: id, description: `Smazán sklad: ${before ? before.name : id}`, snapshot: makeSnapshot(before), user: req.user });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/warehouses/bulk — hromadné smazání skladů
router.delete('/warehouses-bulk', async (req, res, next) => {
  try {
    const { ids } = req.body;
    if (!ids || !ids.length) return res.status(400).json({ error: 'Žádné sklady k smazání' });

    const blocked = [];
    const deleted = [];

    for (const id of ids) {
      const movementCount = await prisma.inventoryMovement.count({ where: { warehouse_id: id } });
      if (movementCount > 0) {
        const wh = await prisma.warehouse.findUnique({ where: { id }, select: { name: true } });
        blocked.push({ id, name: wh?.name || id, movements: movementCount });
      } else {
        await prisma.warehouseLocation.deleteMany({ where: { warehouse_id: id } });
        await prisma.warehouse.delete({ where: { id } });
        deleted.push(id);
      }
    }

    res.json({ deleted: deleted.length, blocked });
  } catch (err) {
    next(err);
  }
});

// ─── POZICE VE SKLADU ─────────────────────────────────────────────────────

// GET /api/wh/warehouses/:id/locations
router.get('/warehouses/:id/locations', async (req, res, next) => {
  try {
    const locations = await prisma.warehouseLocation.findMany({
      where: { warehouse_id: parseInt(req.params.id) },
      orderBy: [{ section: 'asc' }, { rack: 'asc' }, { position: 'asc' }],
    });
    res.json(locations);
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/warehouses/:id/locations/bulk — hromadné vytvoření pozic
router.post('/warehouses/:id/locations/bulk', async (req, res, next) => {
  try {
    const warehouseId = parseInt(req.params.id);
    const { section, racks, shelves } = req.body;
    if (!section || !racks || !shelves) return res.status(400).json({ error: 'Chybí parametry (section, racks, shelves)' });

    const data = [];
    for (let r = 1; r <= racks; r++) {
      for (let s = 1; s <= shelves; s++) {
        const rackStr = String(r).padStart(2, '0');
        const shelfStr = String(s).padStart(2, '0');
        data.push({
          warehouse_id: warehouseId,
          section: section.toUpperCase(),
          rack: 'R' + rackStr,
          position: 'P' + shelfStr,
          label: section.toUpperCase() + '-R' + rackStr + '-P' + shelfStr,
        });
      }
    }

    // Přeskoč duplicitní labely (unique constraint na label)
    const result = await prisma.warehouseLocation.createMany({ data, skipDuplicates: true });
    const skipped = data.length - result.count;
    res.status(201).json({ created: result.count, total: data.length, skipped });
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/warehouses/:id/locations
router.post('/warehouses/:id/locations', async (req, res, next) => {
  try {
    // Kontrola duplicitního labelu napříč všemi sklady
    if (req.body.label) {
      const existing = await prisma.warehouseLocation.findUnique({ where: { label: req.body.label } });
      if (existing) return res.status(409).json({ error: 'Pozice s označením "' + req.body.label + '" již existuje' });
    }
    const loc = await prisma.warehouseLocation.create({
      data: { warehouse_id: parseInt(req.params.id), ...req.body },
    });
    res.status(201).json(loc);
  } catch (err) {
    next(err);
  }
});

// PUT /api/wh/locations/:id
router.put('/locations/:id', async (req, res, next) => {
  try {
    const loc = await prisma.warehouseLocation.update({
      where: { id: parseInt(req.params.id) },
      data: req.body,
    });
    res.json(loc);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/locations/:id — smaže pozici jen pokud nemá naskladněné zboží
router.delete('/locations/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const movementCount = await prisma.inventoryMovement.count({ where: { location_id: id } });
    if (movementCount > 0) {
      return res.status(409).json({ error: 'Pozici nelze smazat — obsahuje naskladněné zboží (' + movementCount + ' pohybů)' });
    }
    await prisma.warehouseLocation.delete({ where: { id } });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ─── INVENTURY ────────────────────────────────────────────────────────────

// GET /api/wh/inventories
router.get('/inventories', async (req, res, next) => {
  try {
    const { warehouse_id, status } = req.query;
    const where = {};
    if (warehouse_id) where.warehouse_id = parseInt(warehouse_id);
    if (status) where.status = status;

    const inventories = await prisma.inventory.findMany({
      where,
      include: {
        warehouse: { select: { id: true, name: true } },
        creator: { select: { id: true, first_name: true, last_name: true } },
        _count: { select: { items: true } },
      },
      orderBy: { created_at: 'desc' },
    });
    // Souhrny pro seznam (počet položek, spočítané, rozdíl v Kč) — dvěma agregacemi, ne N+1
    const [totals, counted] = await Promise.all([
      prisma.inventoryItem.groupBy({ by: ['inventory_id'], _count: { _all: true }, _sum: { value_difference: true } }),
      prisma.inventoryItem.groupBy({ by: ['inventory_id'], where: { actual_qty: { not: null } }, _count: { _all: true } }),
    ]);
    const tMap = Object.fromEntries(totals.map((t) => [t.inventory_id, t]));
    const cMap = Object.fromEntries(counted.map((t) => [t.inventory_id, t._count._all]));
    res.json(inventories.map((i) => ({
      ...i,
      warehouse_name: i.warehouse ? i.warehouse.name : null,
      items_total: tMap[i.id] ? tMap[i.id]._count._all : 0,
      items_counted: cMap[i.id] || 0,
      value_difference: tMap[i.id] && tMap[i.id]._sum.value_difference != null ? Number(tMap[i.id]._sum.value_difference) : 0,
    })));
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/inventories/all — hromadně smazat všechny inventury včetně položek (jen admin; ?dry=1 jen spočítá).
// Pozor: nevrací zpět skladové pohyby, které případně vznikly při uzavření inventury. Pevná podcesta nad /:id.
router.delete('/inventories/all', require('../middleware/auth').requireAdmin, async (req, res, next) => {
  try {
    const count = await prisma.inventory.count();
    if (req.query.dry === '1') return res.json({ count });
    const r = await prisma.inventory.deleteMany({});
    await logAudit({ action: 'delete', entity: 'inventory', entity_id: 0, description: `Hromadně smazány všechny inventury: ${r.count}`, user: req.user }).catch(() => {});
    res.json({ deleted: r.count });
  } catch (err) { next(err); }
});

// DELETE /api/wh/inventories/:id — smazat jednu inventuru (jen nezahájenou/zrušenou/dokončenou lze řešit z UI)
router.delete('/inventories/:id', async (req, res, next) => {
  try {
    await prisma.inventory.delete({ where: { id: parseInt(req.params.id, 10) } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /api/wh/inventories/:id
router.get('/inventories/:id', async (req, res, next) => {
  try {
    const inv = await prisma.inventory.findUnique({
      where: { id: parseInt(req.params.id) },
      include: {
        warehouse: true,
        creator: { select: { id: true, first_name: true, last_name: true } },
        items: {
          include: {
            material: { select: { id: true, name: true, code: true, unit: true } },
            location: { select: { id: true, label: true, section: true, rack: true, position: true } },
            counter: { select: { id: true, first_name: true, last_name: true } },
          },
        },
      },
    });
    if (!inv) return res.status(404).json({ error: 'Inventura nenalezena' });
    res.json(inv);
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/inventories — založit novou inventuru
router.post('/inventories', async (req, res, next) => {
  try {
    const inv = await prisma.inventory.create({
      data: {
        ...req.body,
        created_by: req.user.person?.id || null,
      },
    });
    res.status(201).json(inv);
  } catch (err) {
    next(err);
  }
});

// PUT /api/wh/inventories/:id
router.put('/inventories/:id', async (req, res, next) => {
  try {
    const inv = await prisma.inventory.update({
      where: { id: parseInt(req.params.id) },
      data: req.body,
    });
    res.json(inv);
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/inventories/:id/start — zahájit inventuru (vygenerovat položky)
router.post('/inventories/:id/start', async (req, res, next) => {
  try {
    const inv = await prisma.inventory.findUnique({ where: { id: parseInt(req.params.id) } });
    if (!inv) return res.status(404).json({ error: 'Inventura nenalezena' });

    // Vygenerovat položky ze všech aktivních materiálů
    const materials = await prisma.material.findMany({
      where: { status: 'active' },
      select: { id: true, current_stock: true, unit_price: true },
    });

    const items = materials.map(m => ({
      inventory_id: inv.id,
      material_id: m.id,
      expected_qty: m.current_stock,
      unit_price: m.unit_price,
    }));

    await prisma.inventoryItem.createMany({ data: items });

    const updated = await prisma.inventory.update({
      where: { id: inv.id },
      data: { status: 'in_progress', started_at: new Date() },
    });

    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// POST /api/wh/inventories/:id/complete — uzavřít inventuru
router.post('/inventories/:id/complete', async (req, res, next) => {
  try {
    // Spočítat rozdíly u všech položek
    const items = await prisma.inventoryItem.findMany({
      where: { inventory_id: parseInt(req.params.id) },
    });

    for (const item of items) {
      if (item.actual_qty !== null) {
        const diff = parseFloat(item.actual_qty) - parseFloat(item.expected_qty);
        const valueDiff = item.unit_price ? diff * parseFloat(item.unit_price) : null;
        await prisma.inventoryItem.update({
          where: { id: item.id },
          data: { difference: diff, value_difference: valueDiff },
        });
      }
    }

    const updated = await prisma.inventory.update({
      where: { id: parseInt(req.params.id) },
      data: { status: 'completed', completed_at: new Date() },
    });

    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// PUT /api/wh/inventories/:invId/items/:itemId — zadat skutečný stav
router.put('/inventories/:invId/items/:itemId', async (req, res, next) => {
  try {
    const item = await prisma.inventoryItem.update({
      where: { id: parseInt(req.params.itemId) },
      data: {
        ...req.body,
        counted_by: req.user.person?.id || null,
        counted_at: new Date(),
      },
    });
    res.json(item);
  } catch (err) {
    next(err);
  }
});

// --- EXCHANGE RATES (CNB denni kurzy, cache 1h) ---
// Vraci { rates: { EUR: 25.12, USD: 22.4, ... }, source: 'CNB', valid_for: '2026-04-21' }.
// Kazda sazba je normalizovana na 1 jednotku zahranicni meny -> X CZK.
let _fxRatesCache = null;
let _fxRatesCacheUntil = 0;
router.get('/exchange-rates', async (req, res, next) => {
  try {
    const now = Date.now();
    if (_fxRatesCache && now < _fxRatesCacheUntil) {
      return res.json(_fxRatesCache);
    }
    const response = await fetch('https://api.cnb.cz/cnbapi/exrates/daily?lang=CZ');
    if (!response.ok) throw new Error('CNB API nedostupne');
    const data = await response.json();
    const rates = { CZK: 1 };
    for (const r of (data.rates || [])) {
      const code = r.currencyCode;
      const amount = parseFloat(r.amount) || 1;
      const rate = parseFloat(r.rate);
      if (code && !isNaN(rate) && rate > 0) {
        rates[code] = rate / amount; // 1 jednotka -> X CZK
      }
    }
    const out = {
      rates,
      source: 'CNB',
      valid_for: (data.rates && data.rates[0] && data.rates[0].validFor) || null,
      fetched_at: new Date().toISOString(),
    };
    _fxRatesCache = out;
    _fxRatesCacheUntil = now + 60 * 60 * 1000; // 1h cache
    res.json(out);
  } catch (err) {
    // Fallback — priblizne sazby, at UI neprestane fungovat kdyz CNB spadne.
    res.json({
      rates: { CZK: 1, EUR: 25, USD: 22, GBP: 29, PLN: 6, HUF: 0.065 },
      source: 'fallback',
      valid_for: null,
      fetched_at: new Date().toISOString(),
      error: err.message,
    });
  }
});

// ─── ARES (vyhledání firmy podle IČO) ─────────────────────────────────────

// GET /api/wh/ares/:ico
router.get('/ares/:ico', async (req, res, next) => {
  try {
    const ico = req.params.ico;
    const response = await fetch(`https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/${ico}`);

    if (!response.ok) {
      return res.status(404).json({ error: 'IČO nenalezeno v ARES' });
    }

    const data = await response.json();
    res.json({
      ico: data.ico,
      name: data.obchodniJmeno,
      dic: data.dic || null,
      address: data.sidlo ? `${data.sidlo.nazevUlice || ''} ${data.sidlo.cisloDomovni || ''}`.trim() : null,
      city: data.sidlo?.nazevObce || null,
      zip: data.sidlo?.psc ? String(data.sidlo.psc) : null,
    });
  } catch (err) {
    next(err);
  }
});

// ─── SKLADOVÉ POHYBY ──────────────────────────────────────────────────────

// POST /api/wh/movements — příjem/výdej/transfer
router.post('/movements', async (req, res, next) => {
  try {
    const movement = await prisma.inventoryMovement.create({
      data: {
        ...req.body,
        created_by: req.user.person?.id || null,
      },
    });

    // Aktualizuj current_stock na materiálu
    const delta = ['receipt', 'adjustment'].includes(movement.type)
      ? parseFloat(movement.quantity)
      : -parseFloat(movement.quantity);

    await prisma.material.update({
      where: { id: movement.material_id },
      data: { current_stock: { increment: delta } },
    });

    const typeLabels = { receipt: 'Příjem', issue: 'Výdej', transfer: 'Transfer', adjustment: 'Korekce' };
    await logAudit({ action: 'create', entity: 'movement', entity_id: movement.id, description: `${typeLabels[movement.type] || movement.type}: ${movement.quantity} ks (materiál #${movement.material_id}, sklad #${movement.warehouse_id})`, snapshot: makeSnapshot(movement), user: req.user });

    res.status(201).json(movement);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/wh/movements/:id — smazat jeden skladový pohyb (jen admin).
// ?revert=1 navíc vrátí stav zásob (příjem → odečte, výdej → přičte; na pozici i na kartě zboží).
// Revert umí jen příjem a výdej; ostatní typy se smažou bez úpravy zásob.
router.delete('/movements/:id', require('../middleware/auth').requireAdmin, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const mv = await prisma.inventoryMovement.findUnique({ where: { id } });
    if (!mv) return res.status(404).json({ error: 'Pohyb nenalezen' });
    const revert = req.query.revert === '1' && ['receipt', 'issue'].includes(mv.type);
    await prisma.$transaction(async (tx) => {
      if (revert) {
        const q = Number(mv.quantity);
        const sign = mv.type === 'receipt' ? -1 : 1; // opačný efekt než původní pohyb
        await tx.material.update({ where: { id: mv.material_id }, data: { current_stock: { increment: sign * q } } });
        const locId = mv.type === 'receipt' ? (mv.to_location_id || mv.location_id) : (mv.from_location_id || mv.location_id);
        if (locId) {
          const st = await tx.stock.findFirst({ where: { material_id: mv.material_id, location_id: locId, lot_id: null } });
          if (st) await tx.stock.update({ where: { id: st.id }, data: { quantity: { increment: sign * q } } });
        }
      }
      await tx.inventoryMovement.delete({ where: { id } });
    });
    await logAudit({ action: 'delete', entity: 'movement', entity_id: id, description: `Smazán skladový pohyb #${id} (${mv.type} ${mv.quantity}, materiál #${mv.material_id})${revert ? ' se vrácením zásob' : ''}`, snapshot: makeSnapshot(mv), user: req.user }).catch(() => {});
    res.json({ ok: true, reverted: revert });
  } catch (err) {
    if (err.code === 'P2003') return res.status(409).json({ error: 'Pohyb nelze smazat — navazují na něj sériová čísla nebo šarže.' });
    next(err);
  }
});

// GET /api/wh/movements
router.get('/movements', async (req, res, next) => {
  try {
    const { material_id, warehouse_id, type } = req.query;
    const where = {};
    if (material_id) where.material_id = parseInt(material_id);
    if (warehouse_id) where.warehouse_id = parseInt(warehouse_id);
    if (type) where.type = type;

    // Pagination: limit 1..2000, offset >= 0. Default 200 (3× původních 100).
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 200, 1), 2000);
    const offset = Math.max(parseInt(req.query.offset) || 0, 0);

    // Řadit podle skutečného data pohybu (factorify_moved_at) primárně, fallback created_at.
    // Faktorify import nastavuje factorify_moved_at na původní datum pohybu z Factorify;
    // u ručně vytvořených pohybů (přes UI/PWA) tohle pole zůstává null a použije se created_at.
    const movements = await prisma.inventoryMovement.findMany({
      where,
      include: {
        material: { select: { id: true, name: true, code: true, unit: true } },
        warehouse: { select: { id: true, name: true } },
        creator: { select: { id: true, first_name: true, last_name: true } },
        // Pozice: kam se naskladnilo / odkud se bralo
        location: { select: { id: true, label: true } },
        from_location: { select: { id: true, label: true } },
        to_location: { select: { id: true, label: true } },
      },
      // Nejnovější pohyby nahoře (i ty z čtečky, které nemají factorify_moved_at);
      // dávka importu z Factorify (stejné created_at) se uvnitř řadí podle skutečného data pohybu.
      orderBy: [
        { created_at: 'desc' },
        { factorify_moved_at: { sort: 'desc', nulls: 'last' } },
      ],
      take: limit,
      skip: offset,
    });
    res.json(movements);
  } catch (err) {
    next(err);
  }
});

// ─── SKLAD STATISTIKY ─────────────────────────────────────────────────────

// GET /api/wh/stats
router.get('/stats', async (req, res, next) => {
  try {
    const [totalMaterials, lowStock, totalCompanies, openOrders, totalValue, warehouseCount] = await Promise.all([
      prisma.material.count({ where: { status: 'active' } }),
      prisma.$queryRaw`
        SELECT COUNT(*)::int as count FROM materials
        WHERE status = 'active' AND min_stock IS NOT NULL AND current_stock <= min_stock
      `,
      prisma.company.count({ where: { active: true } }),
      prisma.order.count({ where: { status: { in: ['new', 'in_progress'] } } }),
      prisma.$queryRaw`
        SELECT COALESCE(SUM(current_stock * COALESCE(NULLIF(weighted_avg_price, 0), unit_price, 0)), 0)::float as value
        FROM materials WHERE status = 'active'
      `,
      prisma.warehouse.count({ where: { active: true } }),
    ]);

    res.json({
      companyCount: totalCompanies,
      activeOrders: openOrders,
      totalMaterials: totalMaterials,
      warehouseCount: warehouseCount,
      lowStock: Number(lowStock[0]?.count || 0),
      totalValue: Number(totalValue[0]?.value || 0),
      total_materials: totalMaterials,
      low_stock_count: Number(lowStock[0]?.count || 0),
      total_companies: totalCompanies,
      open_orders: openOrders,
    });
  } catch (err) {
    next(err);
  }
});

// ─── SKLADOVÉ ZÁSOBY ──────────────────────────────────────────────────────

// GET /api/wh/stock — zásoby zboží podle skladu a pozice
router.get('/stock', async (req, res, next) => {
  try {
    const { warehouse_id, search } = req.query;

    // Načti pohyby s relacemi
    const where = {};
    if (warehouse_id) where.warehouse_id = parseInt(warehouse_id);
    if (search) {
      where.material = {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { code: { contains: search, mode: 'insensitive' } },
        ],
      };
    }

    const movements = await prisma.inventoryMovement.findMany({
      where,
      include: {
        material: { select: { id: true, name: true, code: true, unit: true, unit_price: true, weighted_avg_price: true } },
        warehouse: { select: { id: true, name: true } },
        location: { select: { id: true, label: true, section: true, rack: true, position: true } },
      },
    });

    // Agreguj zásoby podle materiál + sklad + pozice
    const stockMap = {};
    for (const mv of movements) {
      const key = mv.material_id + '-' + mv.warehouse_id + '-' + (mv.location_id || 0);
      if (!stockMap[key]) {
        stockMap[key] = {
          material_id: mv.material.id,
          material_name: mv.material.name,
          material_code: mv.material.code,
          unit: mv.material.unit,
          // Hodnota zásob = vážená nákupní cena × množství (náhradně cena z karty)
          unit_price: Number(mv.material.weighted_avg_price) > 0 ? parseFloat(mv.material.weighted_avg_price) : (mv.material.unit_price ? parseFloat(mv.material.unit_price) : 0),
          price_source: Number(mv.material.weighted_avg_price) > 0 ? 'wap' : 'card',
          warehouse_id: mv.warehouse.id,
          warehouse_name: mv.warehouse.name,
          location_id: mv.location?.id || null,
          location_label: mv.location?.label || null,
          section: mv.location?.section || null,
          rack: mv.location?.rack || null,
          position: mv.location?.position || null,
          qty: 0,
        };
      }
      const delta = ['receipt', 'adjustment'].includes(mv.type)
        ? parseFloat(mv.quantity)
        : -parseFloat(mv.quantity);
      stockMap[key].qty += delta;
    }

    // Vrať jen položky s kladnou zásobou
    const stock = Object.values(stockMap).filter(s => s.qty > 0);
    stock.sort((a, b) => (a.warehouse_name + (a.location_label || '')).localeCompare(b.warehouse_name + (b.location_label || '')));

    res.json(stock);
  } catch (err) {
    next(err);
  }
});

// ─── VÝHLED NÁKUPU (Purchase Forecast) ──────────────────────────────────────
// Kombinuje: aktuální zásoby, otevřené objednávky (nákup/prodej),
// BOM materiálové potřeby produktů a lead-time dodavatelů.
// Vrací seznam materiálů s: aktuální zásobou, plánovanou spotřebou,
// očekávaným příjmem, doporučeným datem objednání a stavem.

router.get('/forecast', async (req, res, next) => {
  try {
    const { horizon_days } = req.query;
    const horizon = parseInt(horizon_days) || 60; // výchozí horizont 60 dní
    const today = new Date();
    const horizonEnd = new Date(today);
    horizonEnd.setDate(horizonEnd.getDate() + horizon);

    // 1) Načti všechny aktivní materiály s dodavatelem
    const materials = await prisma.material.findMany({
      where: { status: 'active' },
      include: {
        supplier: { select: { id: true, name: true } },
      },
      orderBy: { name: 'asc' },
    });

    // 2) Načti otevřené prodejní objednávky (= poptávka / spotřeba)
    const salesOrders = await prisma.order.findMany({
      where: {
        type: 'sales',
        status: { notIn: ['cancelled', 'done', 'delivered'] },
      },
      include: {
        items: {
          where: { status: { not: 'delivered' } },
          include: { material: { select: { id: true } } },
        },
        company: { select: { name: true } },
      },
    });

    // 3) Načti otevřené nákupní objednávky (= příjem / supply)
    const purchaseOrders = await prisma.order.findMany({
      where: {
        type: 'purchase',
        status: { notIn: ['cancelled', 'done', 'delivered'] },
      },
      include: {
        items: {
          where: { status: { not: 'delivered' } },
          include: { material: { select: { id: true } } },
        },
        company: { select: { name: true } },
      },
    });

    // 4) Načti BOM — materiálové potřeby na produkt
    const bomItems = await prisma.operationMaterial.findMany({
      include: {
        material: { select: { id: true } },
        operation: {
          select: {
            product: { select: { id: true, name: true, code: true } },
          },
        },
      },
    });

    // Sestav mapu spotřeby a příjmu podle material_id
    const demandMap = {}; // material_id → [{ qty, date, source }]
    const supplyMap = {}; // material_id → [{ qty, date, source }]

    // Poptávka z prodejních objednávek
    for (const order of salesOrders) {
      const deliveryDate = order.expected_delivery || null;
      for (const item of order.items) {
        if (!item.material_id) continue;
        const remaining = parseFloat(item.quantity) - parseFloat(item.delivered_quantity || 0);
        if (remaining <= 0) continue;
        if (!demandMap[item.material_id]) demandMap[item.material_id] = [];
        demandMap[item.material_id].push({
          qty: remaining,
          date: deliveryDate,
          source: 'Prodej: ' + (order.company?.name || order.order_number),
          order_number: order.order_number,
        });
      }
    }

    // Příjem z nákupních objednávek
    for (const order of purchaseOrders) {
      const deliveryDate = order.expected_delivery || null;
      for (const item of order.items) {
        if (!item.material_id) continue;
        const remaining = parseFloat(item.quantity) - parseFloat(item.delivered_quantity || 0);
        if (remaining <= 0) continue;
        if (!supplyMap[item.material_id]) supplyMap[item.material_id] = [];
        supplyMap[item.material_id].push({
          qty: remaining,
          date: item.expected_delivery || deliveryDate,
          source: 'Nákup: ' + (order.company?.name || order.order_number),
          order_number: order.order_number,
        });
      }
    }

    // BOM potřeby — připravíme přehled kolik materiálu spotřebuje každý produkt
    const bomMap = {}; // material_id → [{ product_name, qty_per_unit }]
    for (const bom of bomItems) {
      if (!bom.material_id) continue;
      const productName = bom.operation?.product?.name || 'Neznámý produkt';
      const productCode = bom.operation?.product?.code || '';
      if (!bomMap[bom.material_id]) bomMap[bom.material_id] = [];
      bomMap[bom.material_id].push({
        product: productName,
        product_code: productCode,
        qty_per_unit: parseFloat(bom.quantity),
      });
    }

    // 5) Sestav výhled pro každý materiál
    const forecast = materials.map(mat => {
      const currentStock = parseFloat(mat.current_stock || 0);
      const minStock = parseFloat(mat.min_stock || 0);
      const leadTime = parseInt(mat.lead_time_days || 0);
      const reorderQty = parseFloat(mat.reorder_quantity || 0);

      const demands = demandMap[mat.id] || [];
      const supplies = supplyMap[mat.id] || [];
      const bom = bomMap[mat.id] || [];

      const totalDemand = demands.reduce((sum, d) => sum + d.qty, 0);
      const totalSupply = supplies.reduce((sum, s) => sum + s.qty, 0);
      const projectedStock = currentStock + totalSupply - totalDemand;

      // Nejbližší datum poptávky
      const demandDates = demands.filter(d => d.date).map(d => new Date(d.date));
      const earliestDemand = demandDates.length > 0
        ? new Date(Math.min(...demandDates.map(d => d.getTime())))
        : null;

      // Datum kdy objednat = nejbližší poptávka - lead time
      let orderByDate = null;
      if (earliestDemand && leadTime > 0) {
        orderByDate = new Date(earliestDemand);
        orderByDate.setDate(orderByDate.getDate() - leadTime);
      }

      // Stav / priorita
      let status = 'ok';
      let statusLabel = 'V pořádku';
      if (currentStock <= 0 && totalDemand > 0) {
        status = 'critical';
        statusLabel = 'Kritické — není skladem';
      } else if (projectedStock < 0) {
        status = 'critical';
        statusLabel = 'Kritické — nedostatek po splnění objednávek';
      } else if (currentStock <= minStock && minStock > 0) {
        status = 'warning';
        statusLabel = 'Pod minimem';
      } else if (projectedStock <= minStock && minStock > 0) {
        status = 'warning';
        statusLabel = 'Bude pod minimem';
      } else if (orderByDate && orderByDate <= today) {
        status = 'warning';
        statusLabel = 'Čas objednat';
      }

      return {
        material_id: mat.id,
        code: mat.code,
        name: mat.name,
        unit: mat.unit,
        supplier: mat.supplier?.name || null,
        supplier_id: mat.supplier?.id || null,
        current_stock: currentStock,
        min_stock: minStock,
        lead_time_days: leadTime,
        reorder_quantity: reorderQty,
        total_demand: totalDemand,
        total_supply: totalSupply,
        projected_stock: projectedStock,
        earliest_demand_date: earliestDemand,
        order_by_date: orderByDate,
        status,
        status_label: statusLabel,
        demands,
        supplies,
        bom_usage: bom,
      };
    });

    // Setřídíme: critical → warning → ok
    const statusOrder = { critical: 0, warning: 1, ok: 2 };
    forecast.sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9));

    // Souhrnná statistika
    const stats = {
      total_materials: forecast.length,
      critical: forecast.filter(f => f.status === 'critical').length,
      warning: forecast.filter(f => f.status === 'warning').length,
      ok: forecast.filter(f => f.status === 'ok').length,
      needs_ordering: forecast.filter(f => f.order_by_date && f.order_by_date <= today).length,
    };

    res.json({ forecast, stats, horizon_days: horizon });
  } catch (err) {
    next(err);
  }
});

// --- PRODEJNI CENIK ---
// Samostatne prodejni polozky (service, zbozi i vyrobky) s cenami v Kc a EUR
// bez DPH. Volitelne propojeni na Product pres product_id.

function parsePrice(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}

// Ceník struktura: povolené hodnoty verze/varianty (prázdné = nezařazeno)
const PRICELIST_VERSIONS = ['L1', 'L2', 'L3', 'L4']; // délka
const PRICELIST_VARIANTS = ['H1', 'H2']; // výška: H1 = nižší, H2 = standard
function normModelVersion(v) {
  const s = String(v || '').trim().toUpperCase();
  return PRICELIST_VERSIONS.includes(s) ? s : null;
}
function normModelVariant(v) {
  const s = String(v || '').trim().toUpperCase();
  return PRICELIST_VARIANTS.includes(s) ? s : null;
}
// Sjednocení rozměru na tvar „písmeno+číslo" (18W18D → W18D18)
function normMachineCode(v) {
  if (!v) return null;
  let s = String(v).trim().toUpperCase().slice(0, 60);
  if (/^\d/.test(s)) s = s.replace(/(\d+)([A-Z])/g, (m, n, c) => c + n);
  return s || null;
}
// Výbava/konfigurace: pole skupin [{name,type:'single'|'multi',required,options:[{name}]}]
function normConfigOptions(v) {
  if (!Array.isArray(v)) return null;
  const groups = [];
  for (const g of v) {
    if (!g || typeof g !== 'object') continue;
    const name = String(g.name || '').trim().slice(0, 100);
    if (!name) continue;
    const type = g.type === 'multi' ? 'multi' : 'single';
    const required = !!g.required;
    const options = [];
    for (const o of (Array.isArray(g.options) ? g.options : [])) {
      const isObj = o && typeof o === 'object';
      const on = String(isObj ? o.name : o || '').trim().slice(0, 120);
      if (!on) continue;
      const pc = isObj && o.price_czk != null && o.price_czk !== '' ? Number(o.price_czk) : null;
      const pe = isObj && o.price_eur != null && o.price_eur !== '' ? Number(o.price_eur) : null;
      options.push({ name: on, price_czk: Number.isFinite(pc) ? pc : null, price_eur: Number.isFinite(pe) ? pe : null });
    }
    groups.push({ name, type, required, options });
  }
  return groups.length ? groups : null;
}
function normKind(v) {
  return String(v || '').trim().toLowerCase() === 'accessory' ? 'accessory' : 'machine';
}
function normCategory(v) {
  const s = String(v == null ? '' : v).trim().slice(0, 80);
  return s || null;
}

// GET /api/wh/pricelist?active=true&search=...&product_id=X
router.get('/pricelist', async (req, res, next) => {
  try {
    const { search, active, product_id, kind, category } = req.query;
    const where = {};
    if (active !== undefined) where.active = active === 'true';
    if (product_id) where.product_id = parseInt(product_id, 10);
    if (kind) where.kind = String(kind);
    if (category) where.category = String(category);
    if (search) {
      where.OR = [
        { name_cs: { contains: search, mode: 'insensitive' } },
        { name_en: { contains: search, mode: 'insensitive' } },
        { machine_code: { contains: search, mode: 'insensitive' } },
      ];
    }
    const items = await prisma.salesPricelistItem.findMany({
      where,
      include: {
        product: { select: { id: true, code: true, name: true, type: true } },
      },
      orderBy: [{ active: 'desc' }, { name_cs: 'asc' }],
    });
    res.json(items);
  } catch (err) { next(err); }
});

// GET /api/wh/pricelist/:id
router.get('/pricelist/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const item = await prisma.salesPricelistItem.findUnique({
      where: { id },
      include: {
        product: { select: { id: true, code: true, name: true, type: true } },
      },
    });
    if (!item) return res.status(404).json({ error: 'Polozka ceniku nenalezena' });
    res.json(item);
  } catch (err) { next(err); }
});

// POST /api/wh/pricelist
router.post('/pricelist', async (req, res, next) => {
  try {
    const { name_cs, name_en, price_czk, price_eur, truck_price_czk, truck_price_eur, truck_capacity, model_version, model_variant, machine_code, config_options, kind, category, product_id, note, active } = req.body || {};
    if (!name_cs || !String(name_cs).trim()) {
      return res.status(400).json({ error: 'Povinny je cesky nazev (name_cs).' });
    }
    // product_id je volitelny — frontend vizualne upozorni pokud chybi
    const created = await prisma.salesPricelistItem.create({
      data: {
        name_cs: String(name_cs).trim(),
        name_en: name_en ? String(name_en).trim() : null,
        price_czk: parsePrice(price_czk),
        price_eur: parsePrice(price_eur),
        truck_price_czk: parsePrice(truck_price_czk),
        truck_price_eur: parsePrice(truck_price_eur),
        truck_capacity: (truck_capacity === undefined || truck_capacity === null || truck_capacity === '') ? null : (parseInt(truck_capacity, 10) || null),
        model_version: normModelVersion(model_version),
        model_variant: normModelVariant(model_variant),
        machine_code: normMachineCode(machine_code),
        config_options: normConfigOptions(config_options),
        kind: normKind(kind),
        category: normCategory(category),
        product_id: product_id ? parseInt(product_id, 10) : null,
        note: note || null,
        active: active === undefined ? true : !!active,
      },
      include: {
        product: { select: { id: true, code: true, name: true, type: true } },
      },
    });
    res.status(201).json(created);
  } catch (err) { next(err); }
});

// POST /api/wh/pricelist/:id/duplicate — rychlá kopie položky (vše stejné, jiný název)
// Body: { name_cs, name_en? } — když chybí, použije se „<původní> (kopie)".
router.post('/pricelist/:id/duplicate', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const src = await prisma.salesPricelistItem.findUnique({ where: { id } });
    if (!src) return res.status(404).json({ error: 'Polozka ceniku nenalezena' });
    const b = req.body || {};
    const name_cs = (b.name_cs && String(b.name_cs).trim()) || (src.name_cs + ' (kopie)');
    const name_en = b.name_en !== undefined ? (b.name_en ? String(b.name_en).trim() : null) : src.name_en;
    const { id: _id, created_at, updated_at, ...rest } = src;
    const created = await prisma.salesPricelistItem.create({
      data: { ...rest, name_cs, name_en, config_options: rest.config_options === null ? undefined : rest.config_options },
      include: { product: { select: { id: true, code: true, name: true, type: true } } },
    });
    res.status(201).json(created);
  } catch (err) { next(err); }
});

// ---- Obrázek položky ceníku (persistent volume data/pricelist-images/pl-<id>.<ext>) ----
const PL_IMAGES_DIR = require('path').join(__dirname, '..', 'data', 'pricelist-images');
const plImageUpload = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const PL_IMAGE_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

// GET /api/wh/pricelist/:id/image
router.get('/pricelist/:id/image', async (req, res, next) => {
  try {
    const fs = require('fs'), path = require('path');
    const id = parseInt(req.params.id, 10);
    const it = await prisma.salesPricelistItem.findUnique({ where: { id }, select: { image_ext: true } });
    if (!it || !it.image_ext) return res.status(404).json({ error: 'Položka nemá obrázek' });
    const file = path.join(PL_IMAGES_DIR, `pl-${id}.${it.image_ext}`);
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'Soubor obrázku chybí' });
    const mime = Object.keys(PL_IMAGE_MIME).find(k => PL_IMAGE_MIME[k] === it.image_ext) || 'application/octet-stream';
    res.set('Content-Type', mime).set('Cache-Control', 'public, max-age=86400');
    fs.createReadStream(file).pipe(res);
  } catch (err) { next(err); }
});

// POST /api/wh/pricelist/:id/image — multipart pole `image` (png/jpg/webp/gif, max 10 MB)
router.post('/pricelist/:id/image', plImageUpload.single('image'), async (req, res, next) => {
  try {
    const fs = require('fs'), path = require('path');
    const id = parseInt(req.params.id, 10);
    if (!req.file) return res.status(400).json({ error: 'Chybí soubor obrázku' });
    const ext = PL_IMAGE_MIME[req.file.mimetype];
    if (!ext) return res.status(400).json({ error: 'Nepodporovaný formát — použij PNG, JPG, WebP nebo GIF' });
    const it = await prisma.salesPricelistItem.findUnique({ where: { id }, select: { id: true, image_ext: true } });
    if (!it) return res.status(404).json({ error: 'Položka nenalezena' });
    fs.mkdirSync(PL_IMAGES_DIR, { recursive: true });
    if (it.image_ext && it.image_ext !== ext) { try { fs.unlinkSync(path.join(PL_IMAGES_DIR, `pl-${id}.${it.image_ext}`)); } catch (e) {} }
    fs.writeFileSync(path.join(PL_IMAGES_DIR, `pl-${id}.${ext}`), req.file.buffer);
    const updated = await prisma.salesPricelistItem.update({ where: { id }, data: { image_ext: ext, image_updated_at: new Date() }, select: { id: true, image_ext: true, image_updated_at: true } });
    res.json(updated);
  } catch (err) { next(err); }
});

// DELETE /api/wh/pricelist/:id/image
router.delete('/pricelist/:id/image', async (req, res, next) => {
  try {
    const fs = require('fs'), path = require('path');
    const id = parseInt(req.params.id, 10);
    const it = await prisma.salesPricelistItem.findUnique({ where: { id }, select: { image_ext: true } });
    if (!it) return res.status(404).json({ error: 'Položka nenalezena' });
    if (it.image_ext) { try { fs.unlinkSync(path.join(PL_IMAGES_DIR, `pl-${id}.${it.image_ext}`)); } catch (e) {} }
    await prisma.salesPricelistItem.update({ where: { id }, data: { image_ext: null, image_updated_at: null } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// PUT /api/wh/pricelist/:id
router.put('/pricelist/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { name_cs, name_en, price_czk, price_eur, truck_price_czk, truck_price_eur, truck_capacity, model_version, model_variant, machine_code, config_options, kind, category, product_id, note, active } = req.body || {};
    const data = {};
    if (name_cs !== undefined) data.name_cs = String(name_cs).trim();
    if (name_en !== undefined) data.name_en = name_en ? String(name_en).trim() : null;
    if (price_czk !== undefined) data.price_czk = parsePrice(price_czk);
    if (price_eur !== undefined) data.price_eur = parsePrice(price_eur);
    if (truck_price_czk !== undefined) data.truck_price_czk = parsePrice(truck_price_czk);
    if (truck_price_eur !== undefined) data.truck_price_eur = parsePrice(truck_price_eur);
    if (truck_capacity !== undefined) data.truck_capacity = (truck_capacity === null || truck_capacity === '') ? null : (parseInt(truck_capacity, 10) || null);
    if (model_version !== undefined) data.model_version = normModelVersion(model_version);
    if (model_variant !== undefined) data.model_variant = normModelVariant(model_variant);
    if (machine_code !== undefined) data.machine_code = normMachineCode(machine_code);
    if (config_options !== undefined) data.config_options = normConfigOptions(config_options);
    if (kind !== undefined) data.kind = normKind(kind);
    if (category !== undefined) data.category = normCategory(category);
    if (product_id !== undefined) data.product_id = product_id ? parseInt(product_id, 10) : null;
    if (note !== undefined) data.note = note || null;
    if (active !== undefined) data.active = !!active;
    const updated = await prisma.salesPricelistItem.update({
      where: { id },
      data,
      include: {
        product: { select: { id: true, code: true, name: true, type: true } },
      },
    });
    res.json(updated);
  } catch (err) { next(err); }
});

// DELETE /api/wh/pricelist/:id
router.delete('/pricelist/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    await prisma.salesPricelistItem.delete({ where: { id } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Společná (výchozí) výbava/konfigurace pro všechny položky ceníku — uložená
// v AppSetting. Položky bez vlastní výbavy dědí tuhle společnou.
const PRICELIST_DEFAULT_CONFIG_KEY = 'sales.pricelist_default_config';

// GET /api/wh/pricelist-config-default
router.get('/pricelist-config-default', async (req, res, next) => {
  try {
    const s = await prisma.appSetting.findUnique({ where: { key: PRICELIST_DEFAULT_CONFIG_KEY } });
    let arr = [];
    if (s && s.value) { try { arr = JSON.parse(s.value); } catch (_) { arr = []; } }
    res.json({ config_options: Array.isArray(arr) ? arr : [] });
  } catch (err) { next(err); }
});

// PUT /api/wh/pricelist-config-default { config_options: [...] }
router.put('/pricelist-config-default', async (req, res, next) => {
  try {
    const groups = normConfigOptions((req.body || {}).config_options) || [];
    const value = JSON.stringify(groups);
    await prisma.appSetting.upsert({
      where: { key: PRICELIST_DEFAULT_CONFIG_KEY },
      create: { key: PRICELIST_DEFAULT_CONFIG_KEY, value, value_type: 'json', scope: 'sales', description: 'Společná výbava/konfigurace pro položky ceníku' },
      update: { value, value_type: 'json' },
    });
    res.json({ config_options: groups });
  } catch (err) { next(err); }
});

// ─── DODACÍ LIST ─────────────────────────────────────────────────────────────
// POST /api/wh/orders/:id/delivery-note — vytvoří dodací list z položek objednávky
router.post('/orders/:id/delivery-note', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({ where: { id }, include: { items: true, company: true } });
    if (!order) return res.status(404).json({ error: 'Objednávka nenalezena' });
    const year = new Date().getFullYear();
    const pfx = 'DL-' + year + '-';
    const last = await prisma.deliveryNote.findFirst({ where: { number: { startsWith: pfx } }, orderBy: { number: 'desc' }, select: { number: true } });
    let seq = 1;
    if (last) { const m = last.number.match(/(\d+)$/); if (m) seq = parseInt(m[1], 10) + 1; }
    const number = pfx + String(seq).padStart(5, '0');
    const items = (order.items || []).map(function (it) {
      return { name: it.name, quantity: Number(it.quantity) || 1, unit: it.unit || 'ks', serial_number: it.serial_number || null };
    });
    const dn = await prisma.deliveryNote.create({
      data: {
        number, order_id: order.id, company_id: order.company_id || null,
        customer_name: order.company ? order.company.name : null,
        items, note: (req.body && req.body.note) ? String(req.body.note).slice(0, 2000) : null,
        created_by_user_id: (req.user && req.user.id) || null,
      },
    });
    res.status(201).json({ id: dn.id, number: dn.number });
  } catch (err) { next(err); }
});

// GET /api/wh/delivery-notes/:id/pdf — PDF dodacího listu
router.get('/delivery-notes/:id/pdf', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const dn = await prisma.deliveryNote.findUnique({ where: { id } });
    if (!dn) return res.status(404).json({ error: 'Dodací list nenalezen' });
    let orderNumber = null;
    if (dn.order_id) { const o = await prisma.order.findUnique({ where: { id: dn.order_id }, select: { order_number: true } }); orderNumber = o && o.order_number; }
    const { generateDeliveryNotePdf } = require('../services/pdf/delivery-note-pdf');
    const buf = await generateDeliveryNotePdf(
      { number: dn.number, date_issued: dn.date_issued, customer_name: dn.customer_name, order_number: orderNumber, note: dn.note, items: dn.items },
      { name: 'Best Series s.r.o.', ico: process.env.BEST_SERIES_ICO || '05643724', dic: process.env.BEST_SERIES_DIC || '' }
    );
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', 'inline; filename="' + dn.number + '.pdf"');
    res.send(buf);
  } catch (err) { next(err); }
});

// ============================================================
// Účetní položky — samostatný ruční seznam (mimo sklad a Material)
// ============================================================
function accountingItemData(b) {
  const s = (v, n) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, n));
  const num = (v) => { const x = parseFloat(String(v).replace(',', '.')); return Number.isFinite(x) ? x : null; };
  const data = {};
  if (b.name !== undefined) data.name = String(b.name || '').trim().slice(0, 255);
  if (b.code !== undefined) data.code = s(b.code, 50);
  if (b.category !== undefined) data.category = s(b.category, 100);
  if (b.unit !== undefined) data.unit = s(b.unit, 20) || 'ks';
  if (b.unit_price !== undefined) data.unit_price = num(b.unit_price) || 0;
  if (b.vat_rate !== undefined) data.vat_rate = b.vat_rate === '' || b.vat_rate === null ? null : num(b.vat_rate);
  if (b.account_no !== undefined) data.account_no = s(b.account_no, 30);
  if (b.supplier !== undefined) data.supplier = s(b.supplier, 255);
  if (b.note !== undefined) data.note = s(b.note, 5000);
  if (b.active !== undefined) data.active = !!b.active;
  return data;
}

// GET /api/wh/accounting-items?search=&active=
router.get('/accounting-items', async (req, res, next) => {
  try {
    const { search, active } = req.query;
    const where = {};
    if (active === 'true') where.active = true; else if (active === 'false') where.active = false;
    if (search) where.OR = ['name', 'code', 'category', 'supplier', 'account_no'].map((f) => ({ [f]: { contains: String(search), mode: 'insensitive' } }));
    res.json(await prisma.accountingItem.findMany({ where, orderBy: [{ name: 'asc' }], take: 2000 }));
  } catch (err) { next(err); }
});

router.post('/accounting-items', async (req, res, next) => {
  try {
    const data = accountingItemData(req.body || {});
    if (!data.name) return res.status(400).json({ error: 'Název účetní položky je povinný' });
    res.status(201).json(await prisma.accountingItem.create({ data }));
  } catch (err) { next(err); }
});

router.put('/accounting-items/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const data = accountingItemData(req.body || {});
    if (data.name !== undefined && !data.name) return res.status(400).json({ error: 'Název účetní položky je povinný' });
    const exists = await prisma.accountingItem.findUnique({ where: { id }, select: { id: true } });
    if (!exists) return res.status(404).json({ error: 'Účetní položka nenalezena' });
    res.json(await prisma.accountingItem.update({ where: { id }, data }));
  } catch (err) { next(err); }
});

router.delete('/accounting-items/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const exists = await prisma.accountingItem.findUnique({ where: { id }, select: { id: true } });
    if (!exists) return res.status(404).json({ error: 'Účetní položka nenalezena' });
    await prisma.accountingItem.delete({ where: { id } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ============================================================
// Číselné řady výrobních čísel strojů (po zemích)
// ============================================================
function formatSerial(fmt, country, n, when) {
  const d = when || new Date();
  return String(fmt || '{CC}-{N:4}')
    .replace(/\{CC\}/gi, String(country || '').toUpperCase())
    .replace(/\{YYYY\}/gi, String(d.getFullYear()))
    .replace(/\{YY\}/gi, String(d.getFullYear()).slice(2))
    .replace(/\{N(?::(\d{1,2}))?\}/gi, (_, w) => String(n).padStart(parseInt(w, 10) || 0, '0'));
}
// Je výrobní číslo už použité u jiné položky? (bez ohledu na velikost písmen a okrajové mezery)
async function serialInUse(serial, exceptItemId) {
  const s = String(serial || '').trim(); if (!s) return null;
  const where = { serial_number: { equals: s, mode: 'insensitive' } };
  if (exceptItemId) where.id = { not: exceptItemId };
  return prisma.orderItem.findFirst({ where, select: { id: true, order_id: true, order: { select: { order_number: true } } } });
}
// Atomicky vydá další číslo z řady (increment v DB) a přeskočí čísla, která už někde existují
async function allocateSerial(series) {
  for (let i = 0; i < 200; i++) {
    const upd = await prisma.productionSerialSeries.update({ where: { id: series.id }, data: { next_number: { increment: 1 }, last_issued_at: new Date() } });
    const cand = formatSerial(series.format, series.country, upd.next_number - 1);
    if (!(await serialInUse(cand))) return cand;
  }
  return null;
}
function serialSeriesView(s) { return Object.assign({}, s, { preview: formatSerial(s.format, s.country, s.next_number) }); }
function serialSeriesData(b) {
  const data = {};
  if (b.country !== undefined) data.country = String(b.country || '').trim().toUpperCase().slice(0, 2);
  if (b.name !== undefined) data.name = String(b.name || '').trim().slice(0, 100) || null;
  if (b.format !== undefined) data.format = String(b.format || '').trim().slice(0, 100) || '{CC}-{N:4}';
  if (b.next_number !== undefined) { const n = parseInt(b.next_number, 10); data.next_number = Number.isFinite(n) && n >= 0 ? n : 1; }
  if (b.note !== undefined) data.note = String(b.note || '').trim().slice(0, 2000) || null;
  if (b.active !== undefined) data.active = !!b.active;
  return data;
}
router.get('/serial-series', async (req, res, next) => {
  try { res.json((await prisma.productionSerialSeries.findMany({ orderBy: [{ country: 'asc' }, { id: 'asc' }] })).map(serialSeriesView)); } catch (err) { next(err); }
});
router.post('/serial-series', async (req, res, next) => {
  try {
    const data = serialSeriesData(req.body || {});
    if (!data.country || data.country.length !== 2) return res.status(400).json({ error: 'Zadej zemi (dvoupísmenný kód, např. CZ, SK, GB)' });
    if (!/\{N(?::\d{1,2})?\}/i.test(data.format || '{CC}-{N:4}')) return res.status(400).json({ error: 'Formát musí obsahovat číslo — {N:4}' });
    res.status(201).json(serialSeriesView(await prisma.productionSerialSeries.create({ data })));
  } catch (err) { next(err); }
});
router.put('/serial-series/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const data = serialSeriesData(req.body || {});
    if (data.country !== undefined && data.country.length !== 2) return res.status(400).json({ error: 'Zadej zemi (dvoupísmenný kód)' });
    if (data.format !== undefined && !/\{N(?::\d{1,2})?\}/i.test(data.format)) return res.status(400).json({ error: 'Formát musí obsahovat číslo — {N:4}' });
    const ex = await prisma.productionSerialSeries.findUnique({ where: { id }, select: { id: true } });
    if (!ex) return res.status(404).json({ error: 'Řada nenalezena' });
    res.json(serialSeriesView(await prisma.productionSerialSeries.update({ where: { id }, data })));
  } catch (err) { next(err); }
});
// Seznam vydaných čísel této řady (podle země určení) a objednávek, ke kterým patří
router.get('/serial-series/:id/issued', async (req, res, next) => {
  try {
    const s = await prisma.productionSerialSeries.findUnique({ where: { id: parseInt(req.params.id, 10) } });
    if (!s) return res.status(404).json({ error: 'Řada nenalezena' });
    const items = await prisma.orderItem.findMany({
      where: { destination_country: s.country, serial_number: { not: null } },
      select: { id: true, name: true, serial_number: true, order_id: true, order: { select: { order_number: true, status: true, company: { select: { name: true } } } } },
      orderBy: { id: 'desc' }, take: 1000,
    });
    res.json(items.map((i) => ({ item_id: i.id, serial_number: i.serial_number, item_name: String(i.name || '').split('\n')[0], order_id: i.order_id, order_number: i.order && i.order.order_number, status: i.order && i.order.status, customer: i.order && i.order.company && i.order.company.name })));
  } catch (err) { next(err); }
});
router.delete('/serial-series/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const ex = await prisma.productionSerialSeries.findUnique({ where: { id }, select: { id: true } });
    if (!ex) return res.status(404).json({ error: 'Řada nenalezena' });
    await prisma.productionSerialSeries.delete({ where: { id } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});
// Přidělí položce objednávky další výrobní číslo z řady (podle země zákazníka, nebo zadané series_id). Atomicky, přeskočí už použitá čísla.
router.post('/orders/:id/items/:itemId/assign-serial', async (req, res, next) => {
  try {
    const orderId = parseInt(req.params.id, 10), itemId = parseInt(req.params.itemId, 10);
    const item = await prisma.orderItem.findFirst({ where: { id: itemId, order_id: orderId }, select: { id: true, serial_number: true } });
    if (!item) return res.status(404).json({ error: 'Položka nenalezena' });
    if (item.serial_number && !req.body.force) return res.status(409).json({ error: 'Položka už má výrobní číslo ' + item.serial_number, code: 'has_serial' });
    let series;
    if (req.body.series_id) {
      series = await prisma.productionSerialSeries.findUnique({ where: { id: parseInt(req.body.series_id, 10) } });
    } else {
      // Země určení (kam jede tento prádlomat) — z požadavku, jinak uložená u položky
      const cur = await prisma.orderItem.findUnique({ where: { id: itemId }, select: { destination_country: true } });
      const cc = String(req.body.country || (cur && cur.destination_country) || '').trim().toUpperCase();
      if (cc.length !== 2) return res.status(400).json({ error: 'Nejdřív vyber zemi, do které prádlomat jede', code: 'no_country' });
      const list = await prisma.productionSerialSeries.findMany({ where: { country: cc, active: true }, orderBy: { id: 'asc' } });
      if (!list.length) return res.status(400).json({ error: 'Pro zemi ' + cc + ' není založená žádná číselná řada (záložka Výrobní čísla)', code: 'no_series' });
      if (list.length > 1) return res.status(409).json({ error: 'Pro zemi ' + cc + ' je víc řad — vyber jednu', code: 'multiple', options: list.map(serialSeriesView) });
      series = list[0];
    }
    if (!series || !series.active) return res.status(400).json({ error: 'Řada není aktivní nebo neexistuje' });
    const serial = await allocateSerial(series);
    if (!serial) return res.status(500).json({ error: 'Nepodařilo se najít volné číslo — zkontroluj počáteční číslo řady' });
    await prisma.orderItem.update({ where: { id: itemId }, data: { serial_number: serial, destination_country: series.country } });
    res.json({ ok: true, serial_number: serial, series_id: series.id, destination_country: series.country });
  } catch (err) { next(err); }
});

// ============================================================
// Služby k prodeji (doprava, instalace…) — kdo platí a kolik stojí
// ============================================================
const SERVICE_PAYERS = ['customer', 'us', 'included', 'third'];
function salesServiceData(b) {
  const s = (v, n) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, n));
  const num = (v) => { if (v === '' || v === null || v === undefined) return null; const x = parseFloat(String(v).replace(/\s/g, '').replace(',', '.')); return Number.isFinite(x) ? x : null; };
  const data = {};
  if (b.name !== undefined) data.name = String(b.name || '').trim().slice(0, 255);
  if (b.category !== undefined) data.category = s(b.category, 100);
  if (b.description !== undefined) data.description = s(b.description, 5000);
  if (b.payer !== undefined) data.payer = SERVICE_PAYERS.includes(b.payer) ? b.payer : 'customer';
  if (b.price_czk !== undefined) data.price_czk = num(b.price_czk);
  if (b.price_eur !== undefined) data.price_eur = num(b.price_eur);
  if (b.unit !== undefined) data.unit = s(b.unit, 20) || 'paušál';
  if (b.recommended !== undefined) data.recommended = !!b.recommended;
  if (b.sort_order !== undefined) data.sort_order = parseInt(b.sort_order, 10) || 0;
  if (b.note !== undefined) data.note = s(b.note, 5000);
  if (b.active !== undefined) data.active = !!b.active;
  return data;
}
router.get('/sales-services', async (req, res, next) => {
  try {
    const { search, active } = req.query; const where = {};
    if (active === 'true') where.active = true; else if (active === 'false') where.active = false;
    if (search) where.OR = ['name', 'category', 'description'].map((f) => ({ [f]: { contains: String(search), mode: 'insensitive' } }));
    res.json(await prisma.salesService.findMany({ where, orderBy: [{ sort_order: 'asc' }, { name: 'asc' }], take: 1000 }));
  } catch (err) { next(err); }
});
router.post('/sales-services', async (req, res, next) => {
  try {
    const data = salesServiceData(req.body || {});
    if (!data.name) return res.status(400).json({ error: 'Název služby je povinný' });
    res.status(201).json(await prisma.salesService.create({ data }));
  } catch (err) { next(err); }
});
router.put('/sales-services/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const data = salesServiceData(req.body || {});
    if (data.name !== undefined && !data.name) return res.status(400).json({ error: 'Název služby je povinný' });
    const exists = await prisma.salesService.findUnique({ where: { id }, select: { id: true } });
    if (!exists) return res.status(404).json({ error: 'Služba nenalezena' });
    res.json(await prisma.salesService.update({ where: { id }, data }));
  } catch (err) { next(err); }
});
router.delete('/sales-services/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const exists = await prisma.salesService.findUnique({ where: { id }, select: { id: true } });
    if (!exists) return res.status(404).json({ error: 'Služba nenalezena' });
    await prisma.salesService.delete({ where: { id } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = router;
