// =============================================================================
// HolyOS — Planning routes (BomSnapshot, MRP, weekly/daily plan)
// =============================================================================
//
// Plánovací API. Zatím jen F2.5 BomSnapshot, později se sem přidá:
//   - F3 weekly-plan, daily-plan
//   - F4 mrp-run
//   - F5 slot-health-score

const express = require('express');
const { requireAuthOrKiosk } = require('../middleware/auth');
const router = express.Router();
// Plánování výroby: jen přihlášení uživatelé; kiosk na hale smí jen nahlásit problém s operací
router.use(requireAuthOrKiosk((req) => req.method === 'POST' && /^\/batch-operations\/\d+\/problem\/?$/.test(req.path)));
const { prisma } = require('../config/database');
const { generateBatchOperationsForBatch } = require('../services/planning/batch-operations');
const { computeMrpForBatch } = require('../services/planning/mrp');
const { computePrePickForBatch } = require('../services/planning/pre-pick');
const { computePurchaseReport } = require('../services/planning/purchase-report');
const { computeOpMaterialStatus } = require('../services/planning/op-material-status');
const { checkAndCloseBatch } = require('../services/planning/batch-state');
const { scheduleBatch, scheduleBatchSmart, scheduleAllActive } = require('../services/planning/scheduler');
const { syncBatchToVelin } = require('../services/planning/velin-bridge');
const { autoAssignBatch } = require('../services/planning/mistr-dispatcher');

// =============================================================================
// BOM SNAPSHOTS — zamražený kusovník pro plánování dávky
// =============================================================================

// POST /api/planning/snapshot-bom
//   body: { product_id (povinné), variant_key?, source? ('computed'|'factorify_pull'|'manual'),
//           source_ref?, note? }
//   Vyrobí nový BomSnapshot + BomSnapshotItem z aktuálních ProductOperation/OperationMaterial.
//   Snapshot je nezávislý na pozdějších změnách BOM — plánovač ho použije jako frozen view.
//
//   POZN: Pro V1 generuje flat snapshot (depth=0) z přímých OperationMaterial.
//   Rekurze přes sub-produkty (polotovary → materiály) je TODO (F4 MRP rozšíření).
router.post('/snapshot-bom', async (req, res, next) => {
  try {
    const { product_id, variant_key, source, source_ref, note } = req.body || {};
    const productId = parseInt(product_id, 10);
    if (isNaN(productId)) return res.status(400).json({ error: 'product_id je povinné' });
    const effectiveSource = source || 'computed';

    // Ověř produkt — pro factorify_pull potřebujeme i factorify_id
    const product = await prisma.product.findUnique({
      where: { id: productId },
      select: { id: true, code: true, name: true, factorify_id: true },
    });
    if (!product) return res.status(404).json({ error: 'Produkt nenalezen' });

    let items = [];
    let extraStats = null;
    let warnings = [];

    if (effectiveSource === 'factorify_pull') {
      // F2.5+ — pull BOM z Factorify (Tomášův buildBomTree)
      if (!product.factorify_id) {
        return res.status(400).json({ error: `Produkt ${product.code} nemá factorify_id — nelze pull z Factorify` });
      }
      try {
        const { buildBomItemsFromFactorify } = require('../services/planning/bom-from-factorify');
        const result = await buildBomItemsFromFactorify(product, prisma);
        items = result.items;
        extraStats = result.stats;
        warnings = result.warnings;
      } catch (e) {
        return res.status(502).json({ error: `Factorify BOM selhal: ${e.message}` });
      }
      if (items.length === 0) {
        return res.status(400).json({
          error: 'Factorify BOM vrátil 0 mapovaných materiálů',
          warnings,
          stats: extraStats,
        });
      }
    } else {
      // 'computed' / 'manual' — fallback na ProductOperation × OperationMaterial (původní logika)
      const operations = await prisma.productOperation.findMany({
        where: { product_id: productId, is_staging: false, variant_of_id: null }, // staging z FY importu ani varianty do BOM snapshotu nepatří
        include: { materials: true },
        orderBy: { step_number: 'asc' },
      });
      if (operations.length === 0) {
        return res.status(400).json({ error: 'Produkt nemá žádné operace — BOM nelze sestavit' });
      }
      for (const op of operations) {
        for (const om of op.materials) {
          items.push({
            material_id: om.material_id,
            source_operation_id: op.id,
            quantity: om.quantity,
            unit: om.unit || 'ks',
            depth: 0,
          });
        }
      }
      extraStats = { operations_processed: operations.length, items_count: items.length };
    }

    // Vytvoř snapshot + items v jedné transakci
    const snapshot = await prisma.$transaction(async (tx) => {
      const snap = await tx.bomSnapshot.create({
        data: {
          product_id: productId,
          variant_key: variant_key || null,
          source: effectiveSource,
          source_ref: source_ref || null,
          note: note || null,
        },
      });
      if (items.length > 0) {
        await tx.bomSnapshotItem.createMany({
          data: items.map(it => ({ ...it, snapshot_id: snap.id })),
        });
      }
      return snap;
    });

    // Vrátíme snapshot s items pro UI
    const full = await prisma.bomSnapshot.findUnique({
      where: { id: snapshot.id },
      include: {
        product: { select: { id: true, code: true, name: true } },
        items: {
          include: {
            material: { select: { id: true, code: true, name: true, unit: true } },
            source_operation: { select: { id: true, name: true, step_number: true } },
          },
        },
      },
    });

    res.status(201).json({
      ...full,
      stats: extraStats || { items_count: items.length },
      warnings: warnings && warnings.length > 0 ? warnings : undefined,
    });
  } catch (err) { next(err); }
});

// GET /api/planning/snapshot-bom — seznam snapshotů
//   ?product_id=N
router.get('/snapshot-bom', async (req, res, next) => {
  try {
    const where = {};
    if (req.query.product_id) where.product_id = parseInt(req.query.product_id, 10);

    const list = await prisma.bomSnapshot.findMany({
      where,
      include: {
        product: { select: { id: true, code: true, name: true } },
        _count: { select: { items: true, batches: true } },
      },
      orderBy: { snapshot_at: 'desc' },
    });
    res.json(list);
  } catch (err) { next(err); }
});

// GET /api/planning/snapshot-bom/:id — detail snapshotu
router.get('/snapshot-bom/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });

    const snap = await prisma.bomSnapshot.findUnique({
      where: { id },
      include: {
        product: { select: { id: true, code: true, name: true } },
        items: {
          include: {
            material: { select: { id: true, code: true, name: true, unit: true } },
            source_operation: { select: { id: true, name: true, step_number: true } },
          },
          orderBy: [{ source_operation: { step_number: 'asc' } }, { material: { code: 'asc' } }],
        },
        batches: {
          select: { id: true, batch_number: true, status: true, quantity: true },
        },
      },
    });
    if (!snap) return res.status(404).json({ error: 'Snapshot nenalezen' });
    res.json(snap);
  } catch (err) { next(err); }
});

// DELETE /api/planning/snapshot-bom/:id — smaže snapshot (cascade na items).
//   Pozor: pokud na snapshot odkazuje ProductionBatch.bom_snapshot_id, FK má SetNull
//   (smazaný snapshot dávku nezruší, jen jí zruší vazbu).
router.delete('/snapshot-bom/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });

    await prisma.bomSnapshot.delete({ where: { id } });
    res.status(204).end();
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Snapshot nenalezen' });
    next(err);
  }
});

// =============================================================================
// PLÁNOVAČ — GENERÁTOR BatchOperation Z PRODUKTOVÉHO POSTUPU (F3.1)
// =============================================================================

// POST /api/planning/batches/:id/generate-operations
//   Vygeneruje BatchOperation pro každou ProductOperation produktu dávky.
//   Idempotentní — pokud už BatchOperation existují, vrátí { skipped: true, existing_count: N }.
//
//   body (volitelné): { initial_status?: 'ready' | 'pending' }  — default 'ready'.
router.post('/batches/:id/generate-operations', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID dávky' });

    const initialStatus = req.body?.initial_status || 'ready';
    if (!['ready', 'pending'].includes(initialStatus)) {
      return res.status(400).json({ error: "initial_status musí být 'ready' nebo 'pending'" });
    }

    const result = await generateBatchOperationsForBatch(id, { initialStatus });
    res.status(result.skipped ? 200 : 201).json(result);
  } catch (err) {
    if (/nenalezena/.test(err.message)) return res.status(404).json({ error: err.message });
    next(err);
  }
});

// =============================================================================
// PLÁNOVAČ — MRP V1 (Material Requirements Planning) (F4)
// =============================================================================

// POST /api/planning/mrp-run
//   body: { batch_id }
//   Vrátí MRP analýzu pro jednu dávku — co potřebuje, co je na skladě,
//   čeho je shortage a návrh nákupních objednávek (po_proposals).
router.post('/mrp-run', async (req, res, next) => {
  try {
    const batchId = parseInt(req.body?.batch_id, 10);
    if (isNaN(batchId)) return res.status(400).json({ error: 'batch_id je povinné' });

    const result = await computeMrpForBatch(batchId);
    res.json(result);
  } catch (err) {
    if (/nenalezena/.test(err.message)) return res.status(404).json({ error: err.message });
    next(err);
  }
});

// =============================================================================
// PLÁNOVAČ — WORKFLOW AKCE (pause / resume / cancel batch)
// =============================================================================

// Helper — bezpečně přepne status dávky podle whitelist of allowed transitions.
async function transitionBatchStatus(id, fromStatuses, toStatus, extraData = {}) {
  const existing = await prisma.productionBatch.findUnique({
    where: { id }, select: { status: true, batch_number: true },
  });
  if (!existing) {
    const err = new Error('Dávka nenalezena');
    err.code = 'NOT_FOUND';
    throw err;
  }
  if (!fromStatuses.includes(existing.status)) {
    const err = new Error(`Nelze přejít ze stavu '${existing.status}' do '${toStatus}'`);
    err.code = 'BAD_TRANSITION';
    throw err;
  }
  return prisma.productionBatch.update({
    where: { id }, data: { status: toStatus, ...extraData },
    include: { product: { select: { code: true, name: true } } },
  });
}

function handleTransitionError(err, res, next) {
  if (err.code === 'NOT_FOUND') return res.status(404).json({ error: err.message });
  if (err.code === 'BAD_TRANSITION') return res.status(409).json({ error: err.message });
  next(err);
}

// POST /api/planning/batches/:id/pause — released | in_progress → paused
router.post('/batches/:id/pause', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const updated = await transitionBatchStatus(id, ['released', 'in_progress'], 'paused');
    res.json(updated);
  } catch (err) { handleTransitionError(err, res, next); }
});

// POST /api/planning/batches/:id/resume — paused → in_progress
router.post('/batches/:id/resume', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const updated = await transitionBatchStatus(id, ['paused'], 'in_progress');
    res.json(updated);
  } catch (err) { handleTransitionError(err, res, next); }
});

// POST /api/planning/batches/:id/schedule
//   RCCP V2 scheduling: nastaví planned_start/planned_end pro každou BatchOperation
//   s ohledem na shift (env SCHEDULER_SHIFT_*), queue na pracovišti a SlotBlock.
//   Body (optional): { exclusive: true } — ignoruje frontu jiných dávek (re-plán od nuly).
router.post('/batches/:id/schedule', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const body = req.body || {};
    const exclusive = body.exclusive === true;
    // Defaultně po každém schedule pošli operace do Velína. Lze vypnout
    // přes body.syncVelin = false (např. při testech / dry-run).
    const syncVelin = body.syncVelin !== false;
    // S termínem (due_date) plánuje zpětně od termínu (nejpozdější start), bez termínu dopředu od teď
    // Polotovary s vlastním postupem → dílčí dávky (idempotentní; založí jen chybějící)
    let feedersCreated = null;
    try { feedersCreated = await require('../services/planning/feeders').createFeederBatches(id); } catch (e) { console.warn('[planning] createFeederBatches selhal:', e.message); }
    const result = await scheduleBatchSmart(id, { exclusive, forward: body.forward === true });
    if (feedersCreated) result.feeders_created = feedersCreated;

    if (syncVelin) {
      try {
        const feederIds = (result.feeders || []).map(f => f.id);
        for (const fid of feederIds) { try { await syncBatchToVelin(fid); } catch (e) { console.warn('[planning] syncBatchToVelin (feeder) selhal:', e.message); } }
        const velinResults = await syncBatchToVelin(id);
        const created = velinResults.filter(r => r.created).length;
        const updated = velinResults.filter(r => r.task && !r.created).length;
        const skipped = velinResults.filter(r => r.skipped).length;
        const errored = velinResults.filter(r => r.error).length;
        result.velin_sync = { created, updated, skipped, errored };
      } catch (e) {
        console.warn('[planning] syncBatchToVelin selhal:', e.message);
        result.velin_sync = { error: e.message };
      }

      // Mistr dispečer — autonomní přiřazení nepřiřazených operací
      // (Fáze 5 Krok E). Disable přes body.mistrAuto = false.
      const mistrAuto = body.mistrAuto !== false;
      if (mistrAuto) {
        try {
          const mistr = await autoAssignBatch(id);
          result.mistr_auto = {
            assigned: mistr.assigned.length,
            skipped: mistr.skipped.length,
            details: mistr.assigned.map(a => ({
              op_id: a.op_id,
              op_name: a.op_name,
              person_id: a.person_id,
              person_name: a.person_name,
              score: a.score,
              reason: (a.reasons || []).slice(0, 2).join('; '),
            })),
          };
          // Re-sync — Mistr přiřadil → musíme nově poslat do Velína
          if (mistr.assigned.length > 0) {
            try {
              const reSync = await syncBatchToVelin(id);
              result.velin_sync.created += reSync.filter(r => r.created).length;
              result.velin_sync.updated += reSync.filter(r => r.task && !r.created).length;
            } catch {}
          }
        } catch (e) {
          console.warn('[planning] mistr autoAssign selhal:', e.message);
          result.mistr_auto = { error: e.message };
        }
      }
    }

    res.json(result);
  } catch (err) {
    if (/nenalezena/.test(err.message)) return res.status(404).json({ error: err.message });
    next(err);
  }
});

// POST /api/planning/schedule-all
//   Bulk re-plán všech aktivních dávek (planned/released/paused).
//   Před spuštěním promaže planned_start/end u non-started operací,
//   pak řadí dávky podle priority DESC, planned_end ASC a postupně volá scheduleBatch.
//   Vrací souhrn { total, ok, failed, results: [...] }.
router.post('/schedule-all', async (req, res, next) => {
  try {
    const result = await scheduleAllActive();

    // Po bulk re-plánu pošli všechny úspěšně naplánované dávky do Velína.
    // Disable přes ?syncVelin=false nebo body { syncVelin: false }.
    const syncVelin =
      (req.body || {}).syncVelin !== false && req.query.syncVelin !== 'false';
    if (syncVelin) {
      const velinAgg = { created: 0, updated: 0, skipped: 0, errored: 0 };
      for (const r of result.results || []) {
        if (!r.ok) continue;
        try {
          const velinResults = await syncBatchToVelin(r.batch_id);
          velinAgg.created += velinResults.filter(x => x.created).length;
          velinAgg.updated += velinResults.filter(x => x.task && !x.created).length;
          velinAgg.skipped += velinResults.filter(x => x.skipped).length;
          velinAgg.errored += velinResults.filter(x => x.error).length;
        } catch (e) {
          console.warn(`[planning] syncBatchToVelin(${r.batch_id}) selhal:`, e.message);
          velinAgg.errored++;
        }
      }
      result.velin_sync = velinAgg;
    }

    // Mistr dispečer — autonomně přiřaď unassigned operace ve všech úspěšně
    // naplánovaných dávkách (Fáze 5 Krok E).
    const mistrAuto =
      (req.body || {}).mistrAuto !== false && req.query.mistrAuto !== 'false';
    if (mistrAuto) {
      const mistrAgg = { assigned: 0, skipped: 0 };
      for (const r of result.results || []) {
        if (!r.ok) continue;
        try {
          const m = await autoAssignBatch(r.batch_id);
          mistrAgg.assigned += m.assigned.length;
          mistrAgg.skipped += m.skipped.length;
        } catch (e) {
          console.warn(`[planning] mistr autoAssign(${r.batch_id}) selhal:`, e.message);
        }
      }
      result.mistr_auto = mistrAgg;
    }

    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/planning/batches/:id/auto-assign
//   Manuální tlačítko v UI plánovače — spustí Mistra na konkrétní dávce
//   bez re-plánu. Užitečné když přibyly nové Velín-kolegové nebo někdo zrušil
//   assignee a chceme to autonomně doplnit.
router.post('/batches/:id/auto-assign', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const dryRun = (req.body || {}).dryRun === true || req.query.dryRun === 'true';
    const result = await autoAssignBatch(id, { dryRun });
    res.json({ batch_id: id, dryRun, ...result });
  } catch (err) {
    next(err);
  }
});

// POST /api/planning/batches/:id/push-to-velin
//   Manuální tlačítko v UI plánovače — pošle všechny operace dávky do Velína
//   bez nutnosti re-scheduluje (užitečné, když se mění assignee nebo
//   priorita beze změny plánu). Idempotentní.
//   Vrací { count: { created, updated, skipped, errored }, results }.
router.post('/batches/:id/push-to-velin', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });

    const results = await syncBatchToVelin(id);
    const count = {
      created: results.filter(r => r.created).length,
      updated: results.filter(r => r.task && !r.created).length,
      skipped: results.filter(r => r.skipped).length,
      errored: results.filter(r => r.error).length,
    };
    res.json({ batch_id: id, count, results });
  } catch (err) {
    next(err);
  }
});

// POST /api/planning/batches/:id/check-completion
//   Auto-close: pokud všechny BatchOperation jsou done/cancelled, přepne batch
//   na 'done' (nebo 'cancelled' pokud žádná není done) a nastaví actual_end.
//   Idempotentní — vrací action: noop_* / auto_closed / auto_cancelled.
router.post('/batches/:id/check-completion', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const result = await checkAndCloseBatch(id);
    res.json(result);
  } catch (err) {
    if (/nenalezena/.test(err.message)) return res.status(404).json({ error: err.message });
    next(err);
  }
});

// POST /api/planning/batches/:id/cancel — planned | released | paused → cancelled
//   in_progress nelze rovnou cancel (musí se nejdřív paused, vědomé rozhodnutí).
router.post('/batches/:id/cancel', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const updated = await transitionBatchStatus(id, ['planned', 'released', 'paused'], 'cancelled');
    res.json(updated);
  } catch (err) { handleTransitionError(err, res, next); }
});

// =============================================================================
// PLÁNOVAČ — PROBLEM REPORTING (z kiosku)
// =============================================================================

// POST /api/planning/batch-operations/:id/problem
//   body: { person_id, note }
//   Pracovník hlásí problém s úkolem (chybí materiál, špatný výkres, ...).
//   Akce: BatchOperation.status → 'blocked', BatchOperationLog action='problem' + note.
//   Foreman pak v audit logu uvidí.
router.post('/batch-operations/:id/problem', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });

    const personId = req.body?.person_id ? parseInt(req.body.person_id, 10) : null;
    const note = (req.body?.note || '').trim();
    if (!note) return res.status(400).json({ error: 'note je povinná — popiš problém' });

    const existing = await prisma.batchOperation.findUnique({
      where: { id }, select: { status: true },
    });
    if (!existing) return res.status(404).json({ error: 'Operace nenalezena' });

    const result = await prisma.$transaction(async (tx) => {
      const op = await tx.batchOperation.update({
        where: { id },
        data: { status: 'blocked' },
      });
      await tx.batchOperationLog.create({
        data: { batch_operation_id: id, person_id: personId, action: 'problem', note },
      });
      return op;
    });

    res.json({ batch_operation: result, status_before: existing.status, action_logged: 'problem' });
  } catch (err) {
    if (err.code === 'P2003') return res.status(400).json({ error: 'Person neexistuje' });
    next(err);
  }
});

// POST /api/planning/batch-operations/:id/unblock
//   Foreman/admin uvolní zablokovanou operaci po vyřešení problému.
//   blocked → ready (defaultně) nebo zachová původní status, pokud je v body.
router.post('/batch-operations/:id/unblock', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });

    const targetStatus = req.body?.target_status || 'ready';
    if (!['ready', 'pending', 'in_progress'].includes(targetStatus)) {
      return res.status(400).json({ error: "target_status musí být 'ready', 'pending' nebo 'in_progress'" });
    }
    const note = (req.body?.note || '').trim() || null;
    const personId = req.body?.person_id ? parseInt(req.body.person_id, 10) : null;

    const existing = await prisma.batchOperation.findUnique({
      where: { id }, select: { status: true },
    });
    if (!existing) return res.status(404).json({ error: 'Operace nenalezena' });
    if (existing.status !== 'blocked') {
      return res.status(409).json({ error: `Nelze unblockovat ze stavu '${existing.status}', musí být 'blocked'` });
    }

    const result = await prisma.$transaction(async (tx) => {
      const op = await tx.batchOperation.update({
        where: { id }, data: { status: targetStatus },
      });
      await tx.batchOperationLog.create({
        data: { batch_operation_id: id, person_id: personId, action: 'comment',
          note: `Unblock → ${targetStatus}` + (note ? ': ' + note : '') },
      });
      return op;
    });

    res.json({ batch_operation: result, status_before: 'blocked', status_after: targetStatus });
  } catch (err) { next(err); }
});

// =============================================================================
// PLÁNOVAČ — AUDIT LOG (BatchOperationLog query)
// =============================================================================

// GET /api/planning/audit-log
//   ?from=YYYY-MM-DD&to=YYYY-MM-DD       (default: dnes)
//   ?person_id=N&batch_id=N&action=start|pause|resume|done|problem|comment
//   ?limit=200 (default 200, max 1000)
//   Vrátí seznam akcí v kioscích — pro mzdy / audit / debug.
// POST /api/planning/simulate — dry-run: kdy nejdřív bude výrobek hotový (nic se neukládá)
router.post('/simulate', async (req, res, next) => {
  try {
    const { simulateProduction } = require('../services/planning/simulate');
    const body = Object.assign({}, req.body || {});
    // Výbava → volby variant (stejně jako při vytvoření dávky)
    if (Array.isArray(body.equipment_ids) && body.equipment_ids.length) {
      const { resolveEquipment } = require('./production.routes');
      const r = await resolveEquipment(parseInt(body.product_id, 10), body.equipment_ids, null);
      body.variant_choices = Object.assign({}, r.choices, body.variant_choices || {});
    }
    const r = await simulateProduction(body);
    res.json(r);
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); if (/nenalezen|nemá pracovní postup/.test(err.message)) return res.status(400).json({ error: err.message }); next(err); }
});

// GET /api/planning/work-plan?from=&to= — Plán práce: naplánované operace (BatchOperation) v období
// s člověkem, pracovištěm, dávkou a výrobkem. Frontend seskupí podle lidí (časový harmonogram).
router.get('/work-plan', async (req, res, next) => {
  try {
    const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 86400000);
    const to = req.query.to ? new Date(req.query.to) : new Date(Date.now() + 14 * 86400000);
    const ops = await prisma.batchOperation.findMany({
      where: { planned_start: { not: null }, planned_end: { gte: from }, planned_start: { lte: to }, status: { notIn: ['cancelled'] }, batch: { status: { notIn: ['cancelled'] } } },
      select: {
        id: true, sequence: true, status: true, planned_start: true, planned_end: true, started_at: true, finished_at: true,
        assigned_person: { select: { id: true, first_name: true, last_name: true } },
        workers: { select: { slot: true, person: { select: { id: true, first_name: true, last_name: true } } }, orderBy: { slot: 'asc' } },
        workstation: { select: { id: true, name: true, code: true, input_warehouse_id: true } },
        operation: { select: { id: true, name: true, step_number: true, is_parallel: true, duration: true, duration_unit: true, workers_count: true, variant_name: true, variant_code: true } },
        batch: { select: { id: true, batch_number: true, quantity: true, config_code: true, status: true, priority: true, planned_start: true, planned_end: true, product: { select: { id: true, code: true, name: true } } } },
      },
      orderBy: [{ planned_start: 'asc' }, { sequence: 'asc' }],
      take: 2000,
    });
    // Semafor materiálu per operace (na pracovišti / skladem / objednáno / chybí)
    let matStatus = new Map();
    try { matStatus = await computeOpMaterialStatus(ops); } catch (e) { console.warn('[work-plan] material status:', e.message); }
    res.json({ from, to, operations: ops.map(o => ({ ...o, material: matStatus.get(o.id) || { level: 'none', materials: [] } })) });
  } catch (err) { next(err); }
});

// GET /api/planning/batches-plan — Naplánované výrobní dávky (s časem) + počet operací a lidí
router.get('/batches-plan', async (req, res, next) => {
  try {
    const status = req.query.status ? String(req.query.status).split(',') : ['planned', 'released', 'in_progress', 'paused'];
    const batches = await prisma.productionBatch.findMany({
      where: { status: { in: status } },
      select: {
        id: true, batch_number: true, quantity: true, status: true, priority: true, planned_start: true, planned_end: true, original_planned_start: true, original_planned_end: true, actual_start: true, actual_end: true, variant_label: true, config_code: true, due_date: true, is_test: true, ignore_stock: true, note: true, created_at: true,
        batch_type: true, parent_batch_id: true, parent_batch: { select: { id: true, batch_number: true } },
        product: { select: { id: true, code: true, name: true } },
        batch_operations: { select: { id: true, status: true, planned_start: true, planned_end: true, started_at: true, finished_at: true, assigned_person: { select: { id: true, first_name: true, last_name: true } }, workers: { select: { person: { select: { id: true, first_name: true, last_name: true } } } }, workstation: { select: { id: true, name: true } } }, orderBy: { sequence: 'asc' } },
      },
      orderBy: [{ planned_start: 'asc' }, { priority: 'desc' }, { id: 'desc' }],
      take: 500,
    });
    const now = Date.now();
    res.json(batches.map(b => {
      // Skutečnost: start = první zahájená operace; konec = když jsou všechny hotové. Předpoklad konce = plán + zpoždění
      // z dosud odvedených / rozpracovaných operací (dokončeno později než plán → posun).
      const ops = b.batch_operations;
      const started = ops.filter(o => o.started_at).map(o => new Date(o.started_at).getTime());
      const actual_start = b.actual_start || (started.length ? new Date(Math.min(...started)) : null);
      const allDone = ops.length && ops.every(o => o.status === 'done' || o.status === 'cancelled');
      const finished = ops.filter(o => o.finished_at).map(o => new Date(o.finished_at).getTime());
      const actual_end = b.actual_end || (allDone && finished.length ? new Date(Math.max(...finished)) : null);
      let delayMs = 0;
      for (const o of ops) {
        if (!o.planned_end) continue;
        if (o.status === 'done' && o.finished_at) delayMs = Math.max(delayMs, new Date(o.finished_at) - new Date(o.planned_end));
        else if (o.status === 'in_progress') delayMs = Math.max(delayMs, now - new Date(o.planned_end));
        else if (o.planned_start && new Date(o.planned_start).getTime() < now && !o.started_at && b.status !== 'planned') delayMs = Math.max(delayMs, now - new Date(o.planned_start));
      }
      const forecast_end = actual_end ? null : (b.planned_end ? new Date(new Date(b.planned_end).getTime() + Math.max(0, delayMs)) : null);
      return {
      ...b,
      actual_start, actual_end, forecast_end, delay_minutes: Math.round(Math.max(0, delayMs) / 60000),
      ops_total: b.batch_operations.length,
      ops_done: b.batch_operations.filter(o => o.status === 'done').length,
      ops_planned: b.batch_operations.filter(o => o.planned_start).length,
      people: [...new Map(b.batch_operations.flatMap(o => (o.workers && o.workers.length ? o.workers.map(w => w.person) : (o.assigned_person ? [o.assigned_person] : []))).map(p => [p.id, p])).values()],
      workstations: [...new Map(b.batch_operations.filter(o => o.workstation).map(o => [o.workstation.id, o.workstation])).values()],
    }; }));
  } catch (err) { next(err); }
});

// GET /api/planning/material-tasks?from=&to= — pokyny pro skladníka/čtečku: materiál na pracoviště + přesuny WIP
router.get('/material-tasks', async (req, res, next) => {
  try {
    const { computeMaterialTasks } = require('../services/planning/material-tasks');
    res.json(await computeMaterialTasks({ from: req.query.from, to: req.query.to }));
  } catch (err) { next(err); }
});

// POST /api/planning/material-tasks/done — skladník označil úkol přípravy jako „připraveno".
// Body: { key } nebo { kind, batch_operation_id, material_id?, qty?, note? }. key = kind|opId|matId.
router.post('/material-tasks/done', async (req, res, next) => {
  try {
    const b = req.body || {};
    let kind = b.kind, opId = b.batch_operation_id, matId = b.material_id;
    if (b.key && typeof b.key === 'string') { const p = b.key.split('|'); kind = p[0]; opId = parseInt(p[1], 10); matId = parseInt(p[2], 10) || 0; }
    opId = parseInt(opId, 10); matId = parseInt(matId, 10) || 0;
    if (!['material', 'wip'].includes(kind) || !opId) return res.status(400).json({ error: 'Chybí kind / batch_operation_id' });
    const personId = (req.user && req.user.person && req.user.person.id) || null;
    const row = await prisma.materialPrepDone.upsert({
      where: { kind_batch_operation_id_material_id: { kind, batch_operation_id: opId, material_id: matId } },
      update: { done_at: new Date(), done_by_person_id: personId, qty: b.qty != null ? Number(b.qty) : undefined, note: b.note || undefined },
      create: { kind, batch_operation_id: opId, material_id: matId, done_by_person_id: personId, qty: b.qty != null ? Number(b.qty) : null, note: b.note || null },
    });
    // Automaticky: jakmile je pro operaci připraveno vše, zkus ji posunout na dřívější termín
    // (jen když má pracoviště i přiřazení lidé volno — jinak zůstane, kde je).
    let pulled = null;
    try {
      const { pullOperationEarlier } = require('../services/planning/pull-earlier');
      pulled = await pullOperationEarlier(opId);
    } catch (e) { pulled = { ok: false, moved: false, reason: e.message }; }
    res.status(201).json({ ok: true, done: row, pulled });
  } catch (err) { next(err); }
});

// DELETE /api/planning/material-tasks/done — vrátit „připraveno" zpět. Body stejné jako POST.
router.delete('/material-tasks/done', async (req, res, next) => {
  try {
    const b = req.body || {};
    let kind = b.kind, opId = b.batch_operation_id, matId = b.material_id;
    if (b.key && typeof b.key === 'string') { const p = b.key.split('|'); kind = p[0]; opId = parseInt(p[1], 10); matId = parseInt(p[2], 10) || 0; }
    opId = parseInt(opId, 10); matId = parseInt(matId, 10) || 0;
    if (!kind || !opId) return res.status(400).json({ error: 'Chybí kind / batch_operation_id' });
    await prisma.materialPrepDone.deleteMany({ where: { kind, batch_operation_id: opId, material_id: matId } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// POST /api/planning/batch-operations/:id/pull-earlier — posunout operaci na dřívější termín
// (jen když je vše připraveno a pracoviště i přiřazení lidé mají volno). Vrací { moved, reason, to_start, to_end }.
router.post('/batch-operations/:id(\\d+)/pull-earlier', async (req, res, next) => {
  try {
    const { pullOperationEarlier } = require('../services/planning/pull-earlier');
    const r = await pullOperationEarlier(parseInt(req.params.id, 10));
    res.status(r.ok ? 200 : 400).json(r);
  } catch (err) { next(err); }
});

// GET /api/planning/material-moves — (starší) pre-pick přes aktivní dávky
router.get('/material-moves', async (req, res, next) => {
  try {
    const batches = await prisma.productionBatch.findMany({
      where: { status: { in: ['planned', 'released', 'in_progress', 'paused'] }, ignore_stock: false },
      select: { id: true, batch_number: true, planned_start: true, status: true, product: { select: { code: true, name: true } } },
      orderBy: [{ planned_start: 'asc' }, { id: 'asc' }], take: 200,
    });
    const moves = [];
    for (const b of batches) {
      let pp; try { pp = await computePrePickForBatch(b.id); } catch (e) { continue; }
      for (const g of pp.by_workstation || []) {
        for (const t of g.transfers || []) {
          if (t.no_transfer_needed) continue;
          moves.push({
            batch: { id: b.id, batch_number: b.batch_number, status: b.status, product: b.product },
            due: b.planned_start,
            workstation: g.workstation ? { id: g.workstation.id, name: g.workstation.name } : null,
            material: t.material, needed: t.needed, unit: t.unit,
            source_warehouse: t.source_warehouse ? { id: t.source_warehouse.id, name: t.source_warehouse.name } : null,
            source_location: t.source_location ? { id: t.source_location.id, label: t.source_location.label } : null,
            target_location: t.target_location ? { id: t.target_location.id, label: t.target_location.label } : null,
            available_at_source: t.available_at_source, action: t.action,
          });
        }
      }
    }
    moves.sort((x, y) => (new Date(x.due || 8640000000000000) - new Date(y.due || 8640000000000000)) || ((x.workstation?.name || '').localeCompare(y.workstation?.name || '')));
    res.json({ batches_processed: batches.length, moves });
  } catch (err) { next(err); }
});

router.get('/audit-log', async (req, res, next) => {
  try {
    const { from, to, person_id, batch_id, action } = req.query;
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 1000);

    const where = {};
    if (action) where.action = action;
    if (person_id) where.person_id = parseInt(person_id, 10);
    if (batch_id) where.batch_operation = { batch_id: parseInt(batch_id, 10) };

    if (from || to) {
      where.created_at = {};
      if (from) where.created_at.gte = new Date(from + 'T00:00:00');
      if (to) where.created_at.lte = new Date(to + 'T23:59:59');
    } else {
      // default: dnes
      const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(); dayEnd.setHours(23, 59, 59, 999);
      where.created_at = { gte: dayStart, lte: dayEnd };
    }

    const logs = await prisma.batchOperationLog.findMany({
      where,
      take: limit,
      include: {
        person: { select: { first_name: true, last_name: true } },
        batch_operation: {
          select: {
            id: true, sequence: true, duration_minutes: true,
            operation: { select: { name: true } },
            workstation: { select: { name: true } },
            batch: { select: { id: true, batch_number: true,
              product: { select: { code: true, name: true } } } },
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    // Agregát per person + per action — užitečný pro mzdy
    const byPerson = new Map();
    const byAction = {};
    for (const l of logs) {
      byAction[l.action] = (byAction[l.action] || 0) + 1;
      if (!l.person) continue;
      const key = l.person.first_name + ' ' + l.person.last_name;
      const cur = byPerson.get(key) || { name: key, actions: 0, done_count: 0, total_minutes: 0 };
      cur.actions++;
      if (l.action === 'done') {
        cur.done_count++;
        cur.total_minutes += (l.batch_operation?.duration_minutes || 0);
      }
      byPerson.set(key, cur);
    }

    if (req.query.format === 'csv') {
      const esc = v => {
        if (v == null) return '';
        const s = String(v);
        return /[",;\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const csvLines = [
        ['Čas', 'Akce', 'Pracovník', 'Dávka', 'Produkt', 'Operace', 'Pracoviště', 'Trvání (min)', 'Poznámka'].join(';'),
      ];
      for (const l of logs) {
        const time = new Date(l.created_at).toLocaleString('cs-CZ', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
        csvLines.push([
          esc(time),
          esc(l.action),
          esc(l.person ? l.person.first_name + ' ' + l.person.last_name : ''),
          esc(l.batch_operation?.batch?.batch_number || ''),
          esc(l.batch_operation?.batch?.product ? l.batch_operation.batch.product.code + ' ' + l.batch_operation.batch.product.name : ''),
          esc(l.batch_operation?.operation?.name || ''),
          esc(l.batch_operation?.workstation?.name || ''),
          esc(l.batch_operation?.duration_minutes != null ? l.batch_operation.duration_minutes : ''),
          esc(l.note || ''),
        ].join(';'));
      }
      const csv = '﻿' + csvLines.join('\r\n');
      const dateLabel = (from && to) ? `${from}_${to}` : (from || to || new Date().toISOString().slice(0, 10));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="audit-log-${dateLabel}.csv"`);
      return res.send(csv);
    }

    res.json({
      filter: { from: from || null, to: to || null, person_id: person_id || null, batch_id: batch_id || null, action: action || null },
      summary: {
        total: logs.length,
        by_action: byAction,
        by_person: Array.from(byPerson.values()).sort((a, b) => b.done_count - a.done_count),
      },
      logs: logs.map(l => ({
        id: l.id,
        created_at: l.created_at,
        action: l.action,
        person: l.person ? `${l.person.first_name} ${l.person.last_name}` : null,
        batch_number: l.batch_operation?.batch?.batch_number || null,
        product: l.batch_operation?.batch?.product
          ? `${l.batch_operation.batch.product.code} ${l.batch_operation.batch.product.name}`
          : null,
        operation: l.batch_operation?.operation?.name || null,
        workstation: l.batch_operation?.workstation?.name || null,
        duration_minutes: l.batch_operation?.duration_minutes || null,
        note: l.note,
      })),
    });
  } catch (err) { next(err); }
});

// =============================================================================
// PLÁNOVAČ — VÝKON PRACOVNÍKA (today / per date)
// =============================================================================

// GET /api/planning/persons/:id/performance?date=YYYY-MM-DD
//   Co pracovník daný den udělal — kolik BatchOperation dokončil, kolik minut.
//   Default date = dnes.
router.get('/persons/:id/performance', async (req, res, next) => {
  try {
    const personId = parseInt(req.params.id, 10);
    if (isNaN(personId)) return res.status(400).json({ error: 'Neplatné ID' });

    const dateStr = req.query.date || new Date().toISOString().slice(0, 10);
    const dayStart = new Date(dateStr + 'T00:00:00');
    const dayEnd = new Date(dateStr + 'T23:59:59');
    if (isNaN(dayStart.getTime())) return res.status(400).json({ error: 'Neplatné datum' });

    const person = await prisma.person.findUnique({
      where: { id: personId },
      select: { id: true, first_name: true, last_name: true, employee_number: true },
    });
    if (!person) return res.status(404).json({ error: 'Pracovník nenalezen' });

    // Dokončené BatchOperation, kde pracovník byl assigned (nezáleží na logu —
    // BatchOperation.assigned_person_id + finished_at je zdroj pravdy).
    const completed = await prisma.batchOperation.findMany({
      where: {
        assigned_person_id: personId,
        finished_at: { gte: dayStart, lte: dayEnd },
        status: 'done',
      },
      include: {
        operation: { select: { name: true, step_number: true } },
        workstation: { select: { name: true } },
        batch: { select: { batch_number: true,
          product: { select: { code: true, name: true } } } },
      },
      orderBy: { finished_at: 'asc' },
    });

    // Rozpracované, které pracovník začal a stále jede
    const inProgress = await prisma.batchOperation.findMany({
      where: { assigned_person_id: personId, status: 'in_progress' },
      include: {
        operation: { select: { name: true } },
        workstation: { select: { name: true } },
        batch: { select: { batch_number: true,
          product: { select: { code: true, name: true } } } },
      },
    });

    const totalMinutes = completed.reduce((s, op) => s + (op.duration_minutes || 0), 0);

    res.json({
      person,
      date: dateStr,
      summary: {
        completed_count: completed.length,
        in_progress_count: inProgress.length,
        total_minutes: totalMinutes,
        total_hours: +(totalMinutes / 60).toFixed(2),
        avg_minutes_per_operation: completed.length > 0 ? +(totalMinutes / completed.length).toFixed(1) : 0,
      },
      completed: completed.map(op => ({
        id: op.id,
        batch_number: op.batch?.batch_number,
        product: op.batch?.product ? `${op.batch.product.code} ${op.batch.product.name}` : null,
        operation: op.operation?.name,
        step: op.operation?.step_number,
        workstation: op.workstation?.name,
        started_at: op.started_at,
        finished_at: op.finished_at,
        duration_minutes: op.duration_minutes,
      })),
      in_progress: inProgress.map(op => ({
        id: op.id,
        batch_number: op.batch?.batch_number,
        product: op.batch?.product ? `${op.batch.product.code} ${op.batch.product.name}` : null,
        operation: op.operation?.name,
        workstation: op.workstation?.name,
        started_at: op.started_at,
      })),
    });
  } catch (err) { next(err); }
});

// =============================================================================
// PLÁNOVAČ — VYTÍŽENÍ PRACOVIŠŤ (queue summary)
// =============================================================================

// GET /api/planning/workstation-queue
//   Per pracoviště: počty pending/ready/in_progress/done_today + total planned minutes
//   pro nezpracované (operation.duration × batch.quantity), oldest waiting (kolik
//   dní BatchOperation visí ve frontě).
router.get('/workstation-queue', async (req, res, next) => {
  try {
    // Načti všechny aktivní BatchOperation (kromě done starší než dnes a cancelled)
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);

    const ops = await prisma.batchOperation.findMany({
      where: {
        OR: [
          { status: { in: ['pending', 'ready', 'in_progress'] } },
          { AND: [{ status: 'done' }, { finished_at: { gte: todayStart } }] },
        ],
      },
      select: {
        id: true, workstation_id: true, status: true, created_at: true, finished_at: true,
        batch: { select: { quantity: true } },
        operation: { select: { duration: true, duration_unit: true } },
      },
    });

    // Načti pracoviště pro lookup (jen ty s nějakou operací — buď v ops nebo i ostatní)
    const wsIds = Array.from(new Set(ops.map(o => o.workstation_id).filter(Boolean)));
    const wsAll = await prisma.workstation.findMany({
      where: wsIds.length > 0 ? { id: { in: wsIds } } : undefined,
      select: { id: true, name: true, code: true, flow_type: true,
        hall: { select: { name: true } } },
    });

    const wsMap = new Map(wsAll.map(w => [w.id, w]));

    // Helpér — operation.duration v minutách
    function opMinutes(op) {
      const d = op.operation?.duration || 0;
      const u = op.operation?.duration_unit || 'MINUTE';
      const qty = op.batch?.quantity || 1;
      const perKs = u === 'HOUR' ? d * 60 : u === 'SECOND' ? d / 60 : d;
      return perKs * qty;
    }

    // Group by workstation
    const groups = new Map(); // ws_id || 'null' → counters
    for (const o of ops) {
      const key = o.workstation_id || 'null';
      const cur = groups.get(key) || {
        workstation: o.workstation_id ? wsMap.get(o.workstation_id) : null,
        pending: 0, ready: 0, in_progress: 0, done_today: 0,
        planned_minutes: 0, oldest_waiting_at: null,
      };
      if (o.status === 'pending') {
        cur.pending++;
        cur.planned_minutes += opMinutes(o);
        if (!cur.oldest_waiting_at || o.created_at < cur.oldest_waiting_at) cur.oldest_waiting_at = o.created_at;
      } else if (o.status === 'ready') {
        cur.ready++;
        cur.planned_minutes += opMinutes(o);
        if (!cur.oldest_waiting_at || o.created_at < cur.oldest_waiting_at) cur.oldest_waiting_at = o.created_at;
      } else if (o.status === 'in_progress') {
        cur.in_progress++;
      } else if (o.status === 'done') {
        cur.done_today++;
      }
      groups.set(key, cur);
    }

    const now = Date.now();
    const result = Array.from(groups.values()).map(g => ({
      workstation: g.workstation || null,
      pending: g.pending,
      ready: g.ready,
      in_progress: g.in_progress,
      done_today: g.done_today,
      queue_total: g.pending + g.ready,
      planned_minutes: Math.round(g.planned_minutes),
      planned_hours: +(g.planned_minutes / 60).toFixed(1),
      oldest_waiting_days: g.oldest_waiting_at ? +((now - new Date(g.oldest_waiting_at).getTime()) / 86400000).toFixed(1) : null,
    }));

    // Sort: nejvyšší fronta první
    result.sort((a, b) => b.queue_total - a.queue_total || b.planned_minutes - a.planned_minutes);

    res.json({
      generated_at: new Date().toISOString(),
      workstations_count: result.length,
      summary: {
        total_pending: result.reduce((s, r) => s + r.pending, 0),
        total_ready: result.reduce((s, r) => s + r.ready, 0),
        total_in_progress: result.reduce((s, r) => s + r.in_progress, 0),
        total_done_today: result.reduce((s, r) => s + r.done_today, 0),
        total_planned_hours: +result.reduce((s, r) => s + r.planned_hours, 0).toFixed(1),
      },
      workstations: result,
    });
  } catch (err) { next(err); }
});

// =============================================================================
// PLÁNOVAČ — KONSOLIDOVANÝ NÁKUPNÍ REPORT (F4.5)
// =============================================================================

// GET /api/planning/purchase-report
//   ?statuses=planned,released,in_progress  (CSV — default je všech aktivních)
//   ?format=csv  → vrátí text/csv (jinak JSON).
//   Vrátí materiály, které je třeba objednat napříč všemi dávkami.
router.get('/purchase-report', async (req, res, next) => {
  try {
    const statuses = req.query.statuses ? String(req.query.statuses).split(',').map(s => s.trim()).filter(Boolean) : null;
    const result = await computePurchaseReport({ statuses });

    if (req.query.format === 'csv') {
      // CSV s BOM (Excel je očekává pro UTF-8 v české diakritice)
      const esc = v => {
        if (v == null) return '';
        const s = String(v);
        return /[",;\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const lines = [
        ['Kód', 'Název', 'Objednat', 'Jednotka', 'Dodavatel', 'Lead time (dní)', 'Očekávané dodání', 'Pokrývá dávek'].join(';'),
      ];
      for (const it of result.items) {
        lines.push([
          esc(it.material?.code),
          esc(it.material?.name),
          esc(it.total_shortage),
          esc(it.unit),
          esc(it.supplier?.name || ''),
          esc(it.lead_time_days != null ? it.lead_time_days : ''),
          esc(it.expected_delivery || ''),
          esc(it.contributors.length),
        ].join(';'));
      }
      const csv = '﻿' + lines.join('\r\n');
      const filename = `nakupni-report-${new Date().toISOString().slice(0, 10)}.csv`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(csv);
    }

    res.json(result);
  } catch (err) { next(err); }
});

// =============================================================================
// PLÁNOVAČ — PRE-PICK V1 (F3.4) — návrh transferů na pracoviště
// =============================================================================

// POST /api/planning/batches/:id/pre-pick — spočítá návrh transferů.
// Volitelně GET pro lazy-load v UI.
router.post('/batches/:id/pre-pick', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const result = await computePrePickForBatch(id);
    res.json(result);
  } catch (err) {
    if (/nenalezena/.test(err.message)) return res.status(404).json({ error: err.message });
    next(err);
  }
});

router.get('/batches/:id/pre-pick', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Neplatné ID' });
    const result = await computePrePickForBatch(id);
    res.json(result);
  } catch (err) {
    if (/nenalezena/.test(err.message)) return res.status(404).json({ error: err.message });
    next(err);
  }
});

// GET /api/planning/batches/:id/mrp — kratší zápis pro UI lazy-load.
router.get('/batches/:id/mrp', async (req, res, next) => {
  try {
    const batchId = parseInt(req.params.id, 10);
    if (isNaN(batchId)) return res.status(400).json({ error: 'Neplatné ID' });

    const result = await computeMrpForBatch(batchId);
    res.json(result);
  } catch (err) {
    if (/nenalezena/.test(err.message)) return res.status(404).json({ error: err.message });
    next(err);
  }
});

module.exports = router;
