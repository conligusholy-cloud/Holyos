// =============================================================================
// HolyOS — Plánovač: RCCP V2 scheduler (queue + shift + setup + SlotBlock)
// =============================================================================
//
// Pro každou BatchOperation v dávce sekvenčně nastaví planned_start a
// planned_end s ohledem na:
//
//   1. Pořadí v dávce (sequence) — předchozí operace musí skončit dřív.
//   2. Pracovní dobu — operace neběží mimo shift (env SCHEDULER_SHIFT_*).
//      Pokud env chybí, fallback je 24/7 (V1 chování, backward-compat).
//   3. Queue na pracovišti — pokud jiná BatchOperation (status planned/released/
//      in_progress/paused) blokuje WS, nová operace čeká až se uvolní.
//   4. Setup time — ProductOperation.preparation_time se přičítá k duration.
//   5. SlotBlock — pokud dávka má SlotAssignment a slot má SlotBlock překrývající
//      navržený interval, operace se posune za blok.
//
// Volání:
//   scheduleBatch(id)                  — standardní, respektuje frontu jiných dávek
//   scheduleBatch(id, { exclusive: true })  — ignoruje frontu, plánuje "od nuly"
//
// CO V2 NEDĚLÁ (TODO V3):
//   - Per-workstation shift (zatím globální env)
//   - ALAP / backward scheduling z deadline
//   - Capacity > 1 na pracoviště (paralelní výroba)
//   - Feeder dependencies (jedna dávka čeká na výstup druhé)
//   - Multi-resource (lidi × stroj × materiál)
//   - WorkstationBlock model (per-stroj údržba)
// =============================================================================

const { prisma: defaultPrisma } = require('../../config/database');
const { getShiftConfig, loadShiftConfig, consumeShift, nextShiftStart } = require('./shift-calendar');
const { loadApprovedAbsences, isAway, zamestnanWhere } = require('./absence');

const ACTIVE_BATCH_STATUSES = ['planned', 'released', 'in_progress', 'paused'];

function operationMinutes(op, quantity) {
  const d = op.duration || 0;
  const u = op.duration_unit || 'MINUTE';
  const perKs = u === 'HOUR' ? d * 60 : u === 'SECOND' ? d / 60 : d;
  return perKs * (quantity || 1);
}

function findQueueConflictEnd(queueByWs, workstationId, start, end) {
  if (!workstationId) return null;
  const queue = queueByWs.get(workstationId);
  if (!queue || queue.length === 0) return null;
  let maxConflictEnd = null;
  for (const slot of queue) {
    if (slot.start < end && slot.end > start) {
      if (!maxConflictEnd || slot.end > maxConflictEnd) {
        maxConflictEnd = slot.end;
      }
    }
  }
  return maxConflictEnd;
}

async function loadQueueByWorkstation(tx, batchId, workstationIds, exclusive) {
  if (exclusive || workstationIds.length === 0) return new Map();
  const others = await tx.batchOperation.findMany({
    where: {
      workstation_id: { in: workstationIds },
      batch_id: { not: batchId },
      planned_start: { not: null },
      planned_end: { not: null },
      batch: { status: { in: ACTIVE_BATCH_STATUSES } },
      status: { notIn: ['done', 'cancelled'] },
    },
    select: {
      id: true,
      batch_id: true,
      workstation_id: true,
      planned_start: true,
      planned_end: true,
    },
  });
  // PRAVIDLO: na pracovišti se vyrábí v jednu chvíli jen JEDEN výrobek (dávka). Výrobek pracoviště
  // drží po celou dobu, co na něm je — od začátku své první operace do konce poslední — včetně
  // mezer mezi operacemi. Proto se operace jiných dávek slučují per (pracoviště, dávka) do jednoho
  // obsazeného úseku; jiná dávka se do mezery nevejde.
  const spans = new Map(); // key ws|batch → { start, end, batch_id, op_id }
  for (const o of others) {
    const key = o.workstation_id + '|' + o.batch_id;
    const st = new Date(o.planned_start), en = new Date(o.planned_end);
    const cur = spans.get(key);
    if (!cur) spans.set(key, { ws: o.workstation_id, start: st, end: en, batch_id: o.batch_id, op_id: o.id, ops: 1 });
    else { if (st < cur.start) cur.start = st; if (en > cur.end) cur.end = en; cur.ops++; }
  }
  const map = new Map();
  for (const sp of spans.values()) {
    if (!map.has(sp.ws)) map.set(sp.ws, []);
    map.get(sp.ws).push({ start: sp.start, end: sp.end, batch_id: sp.batch_id, op_id: sp.op_id, whole_batch: true, ops: sp.ops });
  }
  for (const arr of map.values()) {
    arr.sort((a, b) => a.start - b.start);
  }
  return map;
}

/**
 * Resource assignment — vybere doporučeného pracovníka pro operaci.
 *
 * Heuristika:
 *  1. Pokud má ProductOperation required_competencies → najdi pracovníky, kteří
 *     mají VŠECHNY tyto kompetence s min_level. Z nich preferuj is_primary na
 *     daném workstation, jinak první podle abecedy.
 *  2. Jinak fallback na WorkstationWorker pro daný workstation (is_primary first).
 *  3. Jinak null (žádný doporučený).
 *
 * Předpoklady — všechny lookup tabulky pre-loaded (žádné N+1).
 */
// Vrátí seřazené kandidáty (nejlepší první) — pickAssignee bere prvního, pickAssignees prvních N volných.
function rankCandidates(op, ctx) {
  const required = ctx.requiredByOp.get(op.operation_id) || [];
  let candidates = null;
  // 0. Explicitní seznam „kdo smí operaci dělat" má přednost — vybírá se z těchto variant (podle priority,
  //    přednost má ten, kdo je kmenový na daném pracovišti).
  const allowed = ctx.allowedByOp.get(op.operation_id) || [];
  if (allowed.length > 0) {
    const wsW = op.workstation_id ? (ctx.workersByWs.get(op.workstation_id) || []) : [];
    const prim = new Set(wsW.filter(w => w.is_primary).map(w => w.person_id));
    const onWs = new Set(wsW.map(w => w.person_id));
    const sorted = allowed.slice().sort((a, b) => (prim.has(b.person.id) - prim.has(a.person.id)) || (onWs.has(b.person.id) - onWs.has(a.person.id)) || (a.priority - b.priority));
    return sorted.map(a => a.person);
  }
  if (required.length > 0) {
    // Najdi pracovníky, kteří mají VŠECHNY required kompetence s min_level
    const setsPerComp = required.map(r => {
      const arr = ctx.personsByComp.get(r.competency_id) || [];
      return new Map(arr.filter(p => p.level >= r.min_level).map(p => [p.person_id, p.person]));
    });
    if (setsPerComp.length === 0 || setsPerComp.some(m => m.size === 0)) return null;
    // intersection
    let intersection = setsPerComp[0];
    for (let i = 1; i < setsPerComp.length; i++) {
      const next = new Map();
      for (const [k, v] of intersection) if (setsPerComp[i].has(k)) next.set(k, v);
      intersection = next;
    }
    candidates = [...intersection.values()];
  }

  // Sort: is_primary na daném WS → alphabetical
  const wsWorkers = op.workstation_id ? (ctx.workersByWs.get(op.workstation_id) || []) : [];
  const primaryIds = new Set(wsWorkers.filter(w => w.is_primary).map(w => w.person_id));
  const onWsIds = new Set(wsWorkers.map(w => w.person_id));

  if (!candidates) {
    // Fallback na WorkstationWorker pro daný WS
    candidates = wsWorkers.map(w => w.person);
  }
  if (candidates.length === 0) return [];

  candidates.sort((a, b) => {
    const aPrim = primaryIds.has(a.id) ? 0 : 1;
    const bPrim = primaryIds.has(b.id) ? 0 : 1;
    if (aPrim !== bPrim) return aPrim - bPrim;
    const aOnWs = onWsIds.has(a.id) ? 0 : 1;
    const bOnWs = onWsIds.has(b.id) ? 0 : 1;
    if (aOnWs !== bOnWs) return aOnWs - bOnWs;
    return (a.last_name || '').localeCompare(b.last_name || '');
  });
  return candidates;
}
function pickAssignee(op, ctx) { const c = rankCandidates(op, ctx); return c.length ? c[0] : null; }

/**
 * Vybere N lidí (workers_count) pro operaci. Přednost mají ti, kdo jsou v daném čase volní
 * (personBusy = Map person_id → [{start,end}] z tohoto plánování + už naplánovaných operací jiných dávek).
 * Když volných není dost, doplní obsazené a vrátí warning person_busy.
 */
function pickAssignees(op, ctx, n, start, end, personBusy, absences) {
  const rankedAll = rankCandidates(op, ctx);
  // Schválená dovolená/nemoc je TVRDÁ překážka — na rozdíl od „obsazenosti" jinou
  // dávkou se takový člověk nenabídne ani jako nouzová varianta, protože v práci
  // prostě nebude. (Požadavek #136)
  const ranked = absences ? rankedAll.filter(p => !isAway(absences, p.id, start, end)) : rankedAll;
  const awaySkipped = rankedAll.length - ranked.length;
  const isFree = (pid) => !(personBusy.get(pid) || []).some(iv => iv.start < end && iv.end > start);
  const free = ranked.filter(p => isFree(p.id));
  const busy = ranked.filter(p => !isFree(p.id));
  const chosen = free.slice(0, n);
  let busyUsed = 0;
  for (const p of busy) { if (chosen.length >= n) break; chosen.push(p); busyUsed++; }
  return { people: chosen, short: Math.max(0, n - chosen.length), busyUsed, awaySkipped };
}

/**
 * Pre-load všech dat potřebných pro assignment v 1 batchi (3 queries místo N+1).
 */
async function loadAssignmentContext(tx, operationIds, workstationIds) {
  // Kdo u nás ještě pracuje. Dřív stačilo `active: true`, jenže to je měkké
  // smazání osoby — člověk s ukončeným pracovním poměrem zůstává aktivní a
  // plánovač ho dál nabízel do výroby. (Požadavek #173)
  const lideVePraci = zamestnanWhere();
  const requiredByOp = new Map();
  const personsByComp = new Map();
  const workersByWs = new Map();
  const allowedByOp = new Map();

  if (operationIds.length > 0) {
    const allowed = await tx.operationAllowedPerson.findMany({
      where: { operation_id: { in: operationIds }, person: lideVePraci },
      select: { operation_id: true, priority: true, person: { select: { id: true, first_name: true, last_name: true } } },
      orderBy: { priority: 'asc' },
    });
    for (const a of allowed) { if (!allowedByOp.has(a.operation_id)) allowedByOp.set(a.operation_id, []); allowedByOp.get(a.operation_id).push(a); }
  }

  if (operationIds.length > 0) {
    const reqs = await tx.operationRequiredCompetency.findMany({
      where: { operation_id: { in: operationIds } },
      select: { operation_id: true, competency_id: true, min_level: true },
    });
    for (const r of reqs) {
      if (!requiredByOp.has(r.operation_id)) requiredByOp.set(r.operation_id, []);
      requiredByOp.get(r.operation_id).push({ competency_id: r.competency_id, min_level: r.min_level });
    }
    const allCompIds = [...new Set(reqs.map(r => r.competency_id))];
    if (allCompIds.length > 0) {
      const wcs = await tx.workerCompetency.findMany({
        where: { competency_id: { in: allCompIds }, person: lideVePraci },
        select: {
          competency_id: true,
          level: true,
          person: { select: { id: true, first_name: true, last_name: true } },
        },
      });
      for (const w of wcs) {
        if (!personsByComp.has(w.competency_id)) personsByComp.set(w.competency_id, []);
        personsByComp.get(w.competency_id).push({
          person_id: w.person.id,
          level: w.level,
          person: w.person,
        });
      }
    }
  }

  if (workstationIds.length > 0) {
    const wws = await tx.workstationWorker.findMany({
      where: { workstation_id: { in: workstationIds }, person: lideVePraci },
      select: {
        workstation_id: true,
        is_primary: true,
        person: { select: { id: true, first_name: true, last_name: true } },
      },
      orderBy: [{ is_primary: 'desc' }],
    });
    for (const w of wws) {
      if (!workersByWs.has(w.workstation_id)) workersByWs.set(w.workstation_id, []);
      workersByWs.get(w.workstation_id).push({
        person_id: w.person.id,
        is_primary: w.is_primary,
        person: w.person,
      });
    }
  }

  return { requiredByOp, personsByComp, workersByWs, allowedByOp };
}

function pushPastSlotBlock(date, blocks) {
  if (!blocks || blocks.length === 0) return { date, blocked: null };
  for (const b of blocks) {
    const blockStart = new Date(b.start_date);
    blockStart.setHours(0, 0, 0, 0);
    const blockEnd = new Date(b.end_date);
    blockEnd.setHours(23, 59, 59, 999);
    if (date >= blockStart && date <= blockEnd) {
      const afterBlock = new Date(blockEnd);
      afterBlock.setDate(afterBlock.getDate() + 1);
      afterBlock.setHours(0, 0, 0, 0);
      return { date: afterBlock, blocked: b.reason || 'block' };
    }
  }
  return { date, blocked: null };
}

async function scheduleBatch(batchId, opts = {}) {
  const tx = opts.tx || defaultPrisma;
  const exclusive = opts.exclusive === true;
  const id = parseInt(batchId, 10);
  if (isNaN(id)) throw new Error('Neplatné batchId');

  const cfg = await loadShiftConfig(); // směna + přestávky z ⚙️ Nastavení výroby (fallback env / 5:30–14:00)

  const batch = await tx.productionBatch.findUnique({
    where: { id },
    select: {
      id: true,
      batch_number: true,
      quantity: true,
      planned_start: true,
      batch_operations: {
        select: {
          id: true,
          sequence: true,
          status: true,
          workstation_id: true,
          workstation_group_id: true,
          operation_id: true,
          assigned_person_id: true,
          planned_start: true, planned_end: true, finished_at: true,
          operation: { select: { duration: true, duration_unit: true, preparation_time: true, is_parallel: true, parallel_from: true, parallel_to: true, step_number: true, workers_count: true, materials: { select: { material_id: true, product_id: true } } } },
          workstation: { select: { id: true, is_external: true, coop_lead_days: true, name: true } },
          workers: { select: { person_id: true, slot: true } },
        },
        orderBy: { sequence: 'asc' },
      },
      slot_assignments: {
        select: {
          slot: { select: { blocks: { select: { start_date: true, end_date: true, reason: true } } } },
        },
      },
    },
  });

  if (!batch) throw new Error(`Dávka id=${id} nenalezena`);
  if (batch.batch_operations.length === 0) {
    return {
      batch_number: batch.batch_number,
      operations_scheduled: 0,
      warning: 'Dávka nemá BatchOperation — nelze plánovat',
    };
  }

  const slotBlocks = [];
  for (const sa of batch.slot_assignments || []) {
    if (sa.slot && sa.slot.blocks) {
      for (const b of sa.slot.blocks) slotBlocks.push(b);
    }
  }

  // Skupiny pracovišť — operace se skupinou bez konkrétního pracoviště: plánovač vybere kterékoli volné ve skupině
  const groupIds = [...new Set(
    batch.batch_operations.map(o => o.workstation_group_id).filter(g => g != null)
  )];
  const membersByGroup = new Map();
  if (groupIds.length > 0) {
    const members = await tx.workstation.findMany({
      where: { group_id: { in: groupIds } },
      select: { id: true, group_id: true },
      orderBy: { id: 'asc' },
    });
    for (const m of members) {
      if (!membersByGroup.has(m.group_id)) membersByGroup.set(m.group_id, []);
      membersByGroup.get(m.group_id).push(m.id);
    }
  }

  const wsIds = [...new Set([
    ...batch.batch_operations.map(o => o.workstation_id).filter(wsid => wsid != null),
    ...[...membersByGroup.values()].flat(),
  ])];
  const opIds = [...new Set(batch.batch_operations.map(o => o.operation_id).filter(Boolean))];
  const queueByWs = await loadQueueByWorkstation(tx, id, wsIds, exclusive);
  const assignCtx = await loadAssignmentContext(tx, opIds, wsIds);

  // Obsazenost lidí: už naplánované operace JINÝCH aktivních dávek (každý člověk dělá v jednu chvíli jen jednu věc)
  // Pravidlo: člověk nedělá na dvou dávkách najednou. Jeho obsazenost jinou dávkou platí za CELOU
  // dávku — od jeho první do poslední operace na ní (včetně hotových), ne jen za jednotlivé operace.
  // Mezery mezi jeho operacemi na rozdělané dávce se tedy nevyplňují jinou dávkou.
  const personBusy = new Map();
  if (!exclusive) {
    const others = await tx.batchOperationWorker.findMany({
      where: { batch_operation: { batch_id: { not: id }, planned_start: { not: null }, status: { notIn: ['cancelled'] }, batch: { status: { in: ['planned', 'released', 'in_progress', 'paused'] } } } },
      select: { person_id: true, batch_operation: { select: { batch_id: true, planned_start: true, planned_end: true, status: true } } },
    });
    const spans = new Map(); // person|batch → { start, end }
    for (const w of others) {
      const bo = w.batch_operation;
      const st = new Date(bo.planned_start), en = new Date(bo.planned_end || bo.planned_start);
      const k = w.person_id + '|' + bo.batch_id;
      const cur = spans.get(k);
      if (!cur) spans.set(k, { person_id: w.person_id, start: st, end: en });
      else { if (st < cur.start) cur.start = st; if (en > cur.end) cur.end = en; }
    }
    const nowTs = Date.now();
    for (const s of spans.values()) {
      if (s.end.getTime() < nowTs) continue; // dávka, kterou má člověk celou za sebou, už neblokuje
      if (!personBusy.has(s.person_id)) personBusy.set(s.person_id, []);
      personBusy.get(s.person_id).push({ start: s.start, end: s.end });
    }
  }

  // Schválené žádosti o volno — kdo má dovolenou/nemoc, toho plánovač v těch dnech
  // nikomu nenabídne. Platí i v exclusive režimu: absence není „jiná dávka", ale
  // nepřítomnost člověka v práci. (Požadavek #136)
  const absences = await loadApprovedAbsences(tx);

  const anchor = opts.anchor ? new Date(opts.anchor) : (batch.planned_start ? new Date(batch.planned_start) : new Date());
  // Příprava materiálu: od TEĎ musí skladník stihnout rezervu (pracovních minut) → dřív nemůže žádná operace začít.
  // (Když je dávka naplánovaná do budoucna, nic to neposune.)
  // Výchozí režim „lidé bez prodlev": rezerva začátek NEodsouvá — práce navazuje hned a plán přípravy
  // materiálu se přizpůsobí (úkol dostane termín v minulosti → skladník vidí „⚡ připravit ihned").
  // Jen když je zapnuto production.material_lead_blocks_start, čeká se na rezervu jako dřív.
  let materialLeadMin = 60, leadBlocksStart = false;
  try {
    const { getSetting } = require('../settings');
    const v = await getSetting('production.material_lead_min', { type: 'number', defaultValue: 60 }); if (Number.isFinite(Number(v))) materialLeadMin = Number(v);
    leadBlocksStart = !!(await getSetting('production.material_lead_blocks_start', { type: 'boolean', defaultValue: false }));
  } catch (e) { /* default */ }
  const prepReadyAt = consumeShift(new Date(), materialLeadMin, cfg).end;
  // Dílčí dávky (polotovary s vlastním postupem): operace, která díl spotřebovává, začne až po dokončení dílčí dávky
  const feeders = await tx.productionBatch.findMany({ where: { parent_batch_id: id, status: { notIn: ['cancelled', 'canceled'] } }, select: { id: true, product_id: true, planned_end: true, actual_end: true, status: true, product: { select: { material_id: true } } } });
  const feederReadyAt = (op) => {
    let t = null;
    for (const m of (op.operation && op.operation.materials) || []) {
      for (const f of feeders) {
        if (!(f.product_id === m.product_id || (f.product && f.product.material_id && f.product.material_id === m.material_id))) continue;
        const end = (f.status === 'done' || f.status === 'completed') ? (f.actual_end || f.planned_end) : f.planned_end;
        if (end && (!t || new Date(end) > t)) t = new Date(end);
      }
    }
    return t;
  };
  let prevEnd = new Date(anchor);
  const updates = [];
  const opWarnings = [];
  let totalWork = 0;
  let totalWait = 0;

  // Hlavní linie se plánuje za sebou; paralelní (plovoucí) operace až potom — do okna
  // mezi koncem hlavní operace před parallel_from a startem hlavní operace za parallel_to.
  const mainOps = batch.batch_operations.filter(o => !(o.operation && o.operation.is_parallel));
  const parallelOps = batch.batch_operations.filter(o => o.operation && o.operation.is_parallel);
  const mainByStep = new Map(); // step_number → { start, end }
  const orderedOps = mainOps.concat(parallelOps);
  const batchWsUsed = new Set(); // pracoviště, kde už tato dávka má operaci (výrobek na něm zůstává)

  const now = new Date();
  for (const op of orderedOps) {
    const isParallel = !!(op.operation && op.operation.is_parallel);
    if (op.status === 'cancelled') continue;
    if (op.status === 'done' || op.status === 'in_progress') {
      // Hotová / rozpracovaná operace se nepřeplánovává, ale další linie na ni navazuje
      const en = op.finished_at || op.planned_end;
      if (!isParallel && en && new Date(en) > prevEnd) prevEnd = new Date(en);
      if (!isParallel && op.operation && op.planned_start) mainByStep.set(op.operation.step_number, { start: new Date(op.planned_start), end: new Date(en || op.planned_end), wsId: op.workstation_id });
      if (op.workstation_id) batchWsUsed.add(op.workstation_id);
      continue;
    }

    const warnings = [];
    let candidateStart;
    if (isParallel) {
      // okno: od konce hlavní operace s krokem (parallel_from − 1), jinak od začátku dávky
      const from = op.operation.parallel_from;
      let winStart = anchor.getTime();
      if (from != null) { const prevMain = [...mainByStep.entries()].filter(([st]) => st < from).sort((a, b) => b[0] - a[0])[0]; if (prevMain) winStart = prevMain[1].end.getTime(); }
      candidateStart = new Date(Math.max(winStart, anchor.getTime()));
      warnings.push('parallel');
    } else {
      candidateStart = new Date(Math.max(prevEnd.getTime(), anchor.getTime()));
    }
    // Nezačatá operace se nedá naplánovat do minulosti (např. při přeplánování staré dávky)
    if (candidateStart < now) candidateStart = new Date(now);

    if (candidateStart < prepReadyAt) {
      if (leadBlocksStart) { warnings.push('material_prep_lead'); candidateStart = new Date(prepReadyAt); }
      else warnings.push('material_prep_urgent'); // materiál se musí připravit hned, výroba na něj nečeká
    }
    const feederEnd = feederReadyAt(op);
    if (feederEnd && candidateStart < feederEnd) { warnings.push('waits_for_feeder'); candidateStart = new Date(feederEnd); }

    const blockCheck = pushPastSlotBlock(candidateStart, slotBlocks);
    if (blockCheck.blocked) {
      warnings.push(`crossed_slot_block:${blockCheck.blocked}`);
      candidateStart = blockCheck.date;
    }

    candidateStart = nextShiftStart(candidateStart, cfg);

    const prepMin = op.operation?.preparation_time || 0;
    const runMin = operationMinutes(op.operation || {}, batch.quantity);
    const totalMin = prepMin + runMin;

    // Výběr pracoviště ze skupiny: to, které je v kandidátním čase volné (nebo se uvolní nejdřív)
    let pickedWsId = null;
    if (isParallel) {
      // Plovoucí pracoviště: paralelní operace se dělá tam, kde je výrobek — převezme pracoviště
      // hlavní operace, u které okno začíná (resp. nejbližší hlavní operace v okně).
      const from = op.operation.parallel_from;
      const cands = [...mainByStep.entries()].filter(([st]) => from == null || st >= from).sort((a, b) => a[0] - b[0]);
      const host = cands[0] || [...mainByStep.entries()].sort((a, b) => b[0] - a[0])[0];
      if (host && host[1].wsId) { pickedWsId = host[1].wsId; warnings.push('floating_ws:ws' + pickedWsId + '@step' + host[0]); }
      else warnings.push('floating_ws_unknown');
    } else if (!op.workstation_id && op.workstation_group_id) {
      const members = membersByGroup.get(op.workstation_group_id) || [];
      if (members.length === 0) {
        warnings.push('group_has_no_workstations');
      } else {
        const probe = consumeShift(candidateStart, totalMin, cfg);
        // Přednost má pracoviště, kde už tato dávka je (výrobek se nestěhuje); jinak první volné,
        // jinak to, které se uvolní nejdřív. Volné = žádný JINÝ výrobek ho v okně nedrží.
        const ordered = members.slice().sort((x, y) => (batchWsUsed.has(y) ? 1 : 0) - (batchWsUsed.has(x) ? 1 : 0));
        let best = null;
        for (const wsid of ordered) {
          const ce = findQueueConflictEnd(queueByWs, wsid, candidateStart, probe.end);
          if (!ce) { best = { wsid, free: candidateStart.getTime() }; break; }
          if (!best || ce.getTime() < best.free) best = { wsid, free: ce.getTime() };
        }
        pickedWsId = best.wsid;
        warnings.push(`picked_from_group:ws${pickedWsId}`);
        if (best.free > candidateStart.getTime()) warnings.push('group_all_busy_waiting');
      }
    }
    const wsId = op.workstation_id || pickedWsId;
    if (!wsId) warnings.push('no_workstation_assigned');

    // Lidé: člověk dělá v jednu chvíli jen jednu věc. Když v kandidátním čase není dost volných
    // kandidátů, operace se posune na okamžik, kdy se někdo uvolní (místo dvojího obsazení).
    const needPeople = Math.max(1, parseInt(op.operation && op.operation.workers_count, 10) || 1);
    const fixedPeople = op.assigned_person_id ? (op.workers && op.workers.length ? op.workers.map(w => w.person_id) : [op.assigned_person_id]) : [];
    const peopleConflictEnd = (st, en) => {
      // vrátí nejbližší konec obsazení, po kterém může být dost lidí volných; null = už teď je dost volných
      const busyOf = (pid) => (personBusy.get(pid) || []).filter(iv => iv.start < en && iv.end > st);
      let pool;
      if (fixedPeople.length) pool = fixedPeople; // ručně přiřazení musí být volní všichni
      else {
        const ranked = rankCandidates({ ...op, workstation_id: wsId }, assignCtx);
        if (!ranked || ranked.length < needPeople) return null; // kandidátů není dost ani teoreticky → řeší se warningem níž
        pool = ranked.map(p => p.id);
      }
      const free = pool.filter(pid => busyOf(pid).length === 0);
      if (free.length >= (fixedPeople.length ? pool.length : needPeople)) return null;
      const ends = pool.flatMap(pid => busyOf(pid).map(iv => iv.end.getTime()));
      return ends.length ? new Date(Math.min(...ends)) : null;
    };

    // KOOPERACE (externí pracoviště): operaci dělá dodavatel. Trvá coop_lead_days KALENDÁŘNÍCH dnů
    // (vč. dopravy tam a zpět), neřeší se směny, fronta pracoviště ani naši lidé. Když průběžná doba
    // není nastavená, bere se doba operace z postupu přepočtená na dny.
    const extWs = op.workstation && op.workstation.is_external ? op.workstation : null;
    if (extWs) {
      const days = extWs.coop_lead_days != null ? Number(extWs.coop_lead_days) : Math.max(1, Math.ceil(totalMin / 1440));
      const start = candidateStart;
      const end = new Date(start.getTime() + days * 86400000);
      warnings.push('external_cooperation:' + days + 'd');
      totalWait += days * 1440;
      updates.push({ id: op.id, planned_start: start, planned_end: end, minutes: +totalMin.toFixed(1), warnings, workstation_id: undefined, assigned_person_id: undefined, assigned_person_name: null, worker_ids: [], workers_needed: 0 });
      if (!isParallel) { mainByStep.set(op.operation && op.operation.step_number != null ? op.operation.step_number : op.sequence, { start, end, wsId }); prevEnd = end; }
      if (warnings.length > 0) opWarnings.push({ op_id: op.id, sequence: op.sequence, warnings });
      continue;
    }

    let consumed;
    for (let i = 0; i < 80; i++) {
      consumed = consumeShift(candidateStart, totalMin, cfg);
      if (!isParallel) { // plovoucí: pracoviště drží hlavní operace, paralelní ho neblokuje ani nečeká
        const conflictEnd = findQueueConflictEnd(queueByWs, wsId, candidateStart, consumed.end);
        if (conflictEnd) {
          const conflictedBy = Math.round((conflictEnd.getTime() - candidateStart.getTime()) / 60000);
          warnings.push(`pushed_by_queue:+${conflictedBy}min`);
          candidateStart = nextShiftStart(conflictEnd, cfg);
          continue;
        }
      }
      const pEnd = peopleConflictEnd(candidateStart, consumed.end);
      if (pEnd && pEnd > candidateStart) {
        warnings.push(`pushed_by_people:+${Math.round((pEnd.getTime() - candidateStart.getTime()) / 60000)}min`);
        candidateStart = nextShiftStart(pEnd, cfg);
        continue;
      }
      break;
    }

    const start = candidateStart;
    const end = consumed.end;
    totalWork += runMin + prepMin;
    totalWait += consumed.wait_minutes || 0;

    // Resource assignment — jen pokud operace zatím nemá assigned (nepřepíšeme manuální volbu)
    // Lidé: operace potřebuje workers_count lidí NAJEDNOU → přiřadíme N (volných v tom čase)
    let assignedPerson = null;
    let workerIds;
    if (!op.assigned_person_id) {
      const pick = pickAssignees({ ...op, workstation_id: wsId }, assignCtx, needPeople, start, end, personBusy, absences);
      if (pick.awaySkipped) warnings.push(`person_on_leave:${pick.awaySkipped}`);
      if (!pick.people.length) warnings.push('no_assignee_found');
      else {
        assignedPerson = pick.people[0];
        workerIds = pick.people.map(p => p.id);
        if (pick.short) warnings.push(`people_short:${pick.short}of${needPeople}`);
        if (pick.busyUsed) warnings.push(`person_busy:${pick.busyUsed}`);
        for (const pid of workerIds) { if (!personBusy.has(pid)) personBusy.set(pid, []); personBusy.get(pid).push({ start, end }); }
      }
    } else {
      // ručně přiřazený člověk zůstává; dopočítej zbytek do N
      const keep = (op.workers && op.workers.length ? op.workers.map(w => w.person_id) : [op.assigned_person_id]);
      // Ruční volbu nepřepisujeme ani kvůli dovolené — jen na ni upozorníme,
      // ať to plánovač vidí a může přeobsadit. (Požadavek #136)
      const keepAway = keep.filter(pid => isAway(absences, pid, start, end)).length;
      if (keepAway) warnings.push(`assigned_on_leave:${keepAway}`);
      if (keep.length < needPeople) {
        const pick = pickAssignees({ ...op, workstation_id: wsId }, assignCtx, needPeople, start, end, personBusy, absences);
        if (pick.awaySkipped) warnings.push(`person_on_leave:${pick.awaySkipped}`);
        const extra = pick.people.map(p => p.id).filter(pid => !keep.includes(pid)).slice(0, needPeople - keep.length);
        workerIds = keep.concat(extra);
      } else workerIds = keep;
      for (const pid of workerIds) { if (!personBusy.has(pid)) personBusy.set(pid, []); personBusy.get(pid).push({ start, end }); }
    }

    updates.push({
      id: op.id,
      planned_start: start,
      planned_end: end,
      minutes: +totalMin.toFixed(1),
      warnings,
      workstation_id: pickedWsId || undefined,
      assigned_person_id: assignedPerson ? assignedPerson.id : undefined,
      assigned_person_name: assignedPerson ? `${assignedPerson.first_name} ${assignedPerson.last_name}` : null,
      worker_ids: workerIds,
      workers_needed: needPeople,
    });

    if (wsId && !isParallel) {
      batchWsUsed.add(wsId);
      if (!queueByWs.has(wsId)) queueByWs.set(wsId, []);
      queueByWs.get(wsId).push({
        start, end, batch_id: id, op_id: op.id,
      });
    }

    if (isParallel) {
      // Přesah za okno (start hlavní operace za parallel_to) → jen varování, hlavní linii to neposouvá
      const to = op.operation.parallel_to;
      if (to != null) { const nextMain = [...mainByStep.entries()].filter(([st]) => st > to).sort((a, b) => a[0] - b[0])[0]; if (nextMain && end.getTime() > nextMain[1].start.getTime()) warnings.push('parallel_overflow:' + Math.round((end.getTime() - nextMain[1].start.getTime()) / 60000) + 'min'); }
    } else {
      mainByStep.set(op.operation && op.operation.step_number != null ? op.operation.step_number : op.sequence, { start, end, wsId });
      prevEnd = end;
    }
    if (warnings.length > 0) opWarnings.push({ op_id: op.id, sequence: op.sequence, warnings });
  }

  if (updates.length === 0) {
    return {
      batch_number: batch.batch_number,
      operations_scheduled: 0,
      warning: 'Všechny operace jsou done/cancelled',
    };
  }

  // Když už běžíme uvnitř interaktivní transakce (simulace), $transaction není k dispozici → zapisuj přímo přes tx
  const runTx = typeof tx.$transaction === 'function' ? (fn) => tx.$transaction(fn) : (fn) => fn(tx);
  await runTx(async (txx) => {
    for (const u of updates) {
      const data = { planned_start: u.planned_start, planned_end: u.planned_end };
      if (u.assigned_person_id !== undefined) data.assigned_person_id = u.assigned_person_id;
      if (u.workstation_id !== undefined) data.workstation_id = u.workstation_id; // vybráno ze skupiny
      await txx.batchOperation.update({ where: { id: u.id }, data });
      if (Array.isArray(u.worker_ids)) {
        await txx.batchOperationWorker.deleteMany({ where: { batch_operation_id: u.id } });
        if (u.worker_ids.length) await txx.batchOperationWorker.createMany({ data: u.worker_ids.map((pid, i) => ({ batch_operation_id: u.id, person_id: pid, slot: i + 1 })), skipDuplicates: true });
      }
    }
    // Paralelní operace jsou na konci pole → začátek/konec dávky počítej z min/max
    const firstStart = new Date(Math.min(...updates.map(u => u.planned_start.getTime())));
    const lastEnd = new Date(Math.max(...updates.map(u => u.planned_end.getTime())));
    // První naplánování si zapamatujeme jako „původní termín" — další přeplánování se s ním porovnává
    const cur = await txx.productionBatch.findUnique({ where: { id }, select: { original_planned_start: true, original_planned_end: true } });
    await txx.productionBatch.update({
      where: { id },
      data: { planned_start: firstStart, planned_end: lastEnd,
        ...(cur && !cur.original_planned_start && !opts.probe ? { original_planned_start: firstStart } : {}),
        ...(cur && !cur.original_planned_end && !opts.probe ? { original_planned_end: lastEnd } : {}) },
    });
  });

  const work = +totalWork.toFixed(1);
  const wait = +totalWait.toFixed(1);
  const total = work + wait;
  return {
    batch_number: batch.batch_number,
    operations_scheduled: updates.length,
    plan_start: new Date(Math.min(...updates.map(u => u.planned_start.getTime()))).toISOString(),
    anchor: anchor.toISOString(),
    plan_end: new Date(Math.max(...updates.map(u => u.planned_end.getTime()))).toISOString(),
    work_minutes: work,
    wait_minutes: wait,
    idle_pct: total > 0 ? +((wait / total) * 100).toFixed(1) : 0,
    shift_config: cfg.enabled
      ? { enabled: true, start: cfg.start, end: cfg.end, work_days: cfg.workDays, breaks: (cfg.breaks || []).map(b => b.s + '–' + b.e) }
      : { enabled: false, mode: '24/7' },
    exclusive_mode: exclusive,
    operations: updates.map(u => ({
      batch_operation_id: u.id,
      planned_start: u.planned_start,
      planned_end: u.planned_end,
      minutes: u.minutes,
      warnings: u.warnings,
      assigned_person_name: u.assigned_person_name,
      workers: u.worker_ids ? u.worker_ids.length : (u.assigned_person_id ? 1 : 0),
      workers_needed: u.workers_needed,
    })),
    op_warnings: opWarnings,
    assignees_assigned: updates.filter(u => u.assigned_person_id).length,
    assignees_total: updates.length,
  };
}

async function scheduleAllActive(opts = {}) {
  const tx = opts.tx || defaultPrisma;

  const batches = await tx.productionBatch.findMany({
    where: { status: { in: ['planned', 'released', 'paused'] } },
    select: { id: true, batch_number: true, priority: true, planned_end: true },
    orderBy: [{ priority: 'desc' }, { planned_end: 'asc' }],
  });

  await tx.batchOperation.updateMany({
    where: {
      batch: { status: { in: ['planned', 'released', 'paused'] } },
      status: { notIn: ['in_progress', 'done', 'cancelled'] },
    },
    data: { planned_start: null, planned_end: null },
  });

  // Operace ze skupiny pracovišť: uvolni dříve vybrané pracoviště, ať se při přeplánování vybere znovu
  await tx.batchOperation.updateMany({
    where: {
      batch: { status: { in: ['planned', 'released', 'paused'] } },
      status: { notIn: ['in_progress', 'done', 'cancelled'] },
      workstation_group_id: { not: null },
    },
    data: { workstation_id: null },
  });

  const results = [];
  for (const b of batches) {
    try {
      const r = await scheduleBatch(b.id, { tx });
      results.push({ batch_id: b.id, batch_number: b.batch_number, ok: true, result: r });
    } catch (e) {
      results.push({ batch_id: b.id, batch_number: b.batch_number, ok: false, error: e.message });
    }
  }

  const okCount = results.filter(r => r.ok).length;
  return {
    total: results.length,
    ok: okCount,
    failed: results.length - okCount,
    results,
  };
}

/**
 * Plánování podle termínu (zpětně, „just-in-time"):
 *   - dávka BEZ termínu (due_date) → dopředu od teď (resp. od planned_start) = nejdřívější možný průběh
 *   - dávka S termínem → najde NEJPOZDĚJŠÍ start, při kterém je hotovo nejpozději v termínu
 *     (dopředný plánovač je deterministický a konec roste se startem → binární hledání startu mezi teď a termínem).
 *     Když termín nestihne ani start „hned", naplánuje se od teď a vrátí feasible:false + late_minutes.
 * Vrací výsledek scheduleBatch + { mode: 'forward'|'backward', feasible, due_date, latest_start, slack_minutes, late_minutes }.
 */
async function scheduleBatchSmart(batchId, opts = {}) {
  const tx = opts.tx || defaultPrisma;
  const id = parseInt(batchId, 10);
  const batch = await tx.productionBatch.findUnique({ where: { id }, select: { due_date: true, planned_start: true, status: true } });
  if (!batch) throw new Error(`Dávka id=${id} nenalezena`);
  // Nejdřív dílčí dávky (polotovary s vlastním postupem) — rekurzivně, dopředu od teď; rodič pak na ně navazuje
  const feederResults = [];
  {
    const { listFeeders } = require('./feeders');
    const kids = await listFeeders(tx, id);
    for (const k of kids) {
      const r = await scheduleBatchSmart(k.id, { ...opts, forward: true, anchor: undefined });
      feederResults.push({ id: k.id, batch_number: k.batch_number, quantity: k.quantity, product: k.product, plan_start: r.plan_start, plan_end: r.plan_end, operations_scheduled: r.operations_scheduled });
    }
  }
  const withFeeders = (r) => Object.assign(r, { feeders: feederResults });
  const due = batch.due_date ? new Date(batch.due_date) : null;
  if (!due || opts.forward) {
    const r = await scheduleBatch(id, opts);
    return withFeeders(Object.assign(r, { mode: 'forward', feasible: due && r.plan_end ? new Date(r.plan_end) <= due : null, due_date: due }));
  }
  const now = new Date();
  const earliest = await scheduleBatch(id, { ...opts, anchor: now, probe: true });
  if (!earliest.plan_end) return withFeeders(Object.assign(earliest, { mode: 'backward', feasible: false, due_date: due }));
  if (new Date(earliest.plan_end) > due) {
    // Nestíhá ani při okamžitém startu → zůstane nejdřívější plán, ať je vidět, o kolik to ujede
    const r = await scheduleBatch(id, { ...opts, anchor: now });
    return withFeeders(Object.assign(r, { mode: 'backward', feasible: false, due_date: due, latest_start: now, late_minutes: Math.round((new Date(r.plan_end) - due) / 60000) }));
  }
  let lo = now.getTime(), hi = due.getTime();
  for (let i = 0; i < 16 && hi - lo > 15 * 60000; i++) {
    const mid = Math.round((lo + hi) / 2);
    const r = await scheduleBatch(id, { ...opts, anchor: new Date(mid), probe: true });
    if (r.plan_end && new Date(r.plan_end) <= due) lo = mid; else hi = mid;
  }
  const final = await scheduleBatch(id, { ...opts, anchor: new Date(lo) });
  return withFeeders(Object.assign(final, { mode: 'backward', feasible: true, due_date: due, latest_start: new Date(lo), slack_minutes: Math.round((due - new Date(final.plan_end)) / 60000) }));
}

module.exports = { scheduleBatch, scheduleBatchSmart, scheduleAllActive, operationMinutes, findQueueConflictEnd, loadQueueByWorkstation, ACTIVE_BATCH_STATUSES };
