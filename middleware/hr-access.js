// HolyOS — Přístupová práva k HR datům (modul lide-hr)
// Úrovně: 'admin' (admin / super admin), 'write', 'read', 'none' — podle oprávnění role osoby na modul lide-hr.
'use strict';
const { prisma } = require('../config/database');

const HR_MODULE = 'lide-hr';

async function hrLevel(user) {
  if (!user) return 'none';
  if (user.isSuperAdmin || user.role === 'admin') return 'admin';
  if (user._hrLevel) return user._hrLevel;
  let level = 'none';
  try {
    const person = await prisma.person.findFirst({
      where: { user_id: user.id },
      select: { role: { select: { permissions: { where: { module_id: HR_MODULE }, select: { access_level: true } } } } },
    });
    const p = person && person.role && person.role.permissions && person.role.permissions[0];
    if (p && p.access_level) level = String(p.access_level);
  } catch (e) { /* none */ }
  user._hrLevel = level;
  return level;
}

// Smí měnit HR data (admin nebo úroveň write)
function requireHrWrite(req, res, next) {
  hrLevel(req.user).then((l) => {
    if (l === 'admin' || l === 'write') return next();
    res.status(403).json({ error: 'Na tuto akci nemáte oprávnění (vyžadována úprava v modulu Lidé a HR).' });
  }).catch(next);
}

// ─── Právo editovat nárok na dovolenou (požadavek #139) ──────────────────────
// Vlastní modul v „Role a oprávnění", aby šlo nárok svěřit jen vybraným rolím.
// Když role nemá pro tento modul nic nastaveného, platí její úroveň na lide-hr —
// stávající role tím o nic nepřijdou.
const LEAVE_MODULE = 'hr-dovolena';

async function canEditLeave(user) {
  if (!user) return false;
  if (user.isSuperAdmin || user.role === 'admin') return true;
  try {
    const person = await prisma.person.findFirst({
      where: { user_id: user.id },
      select: { role: { select: { permissions: { where: { module_id: LEAVE_MODULE }, select: { access_level: true } } } } },
    });
    const p = person && person.role && person.role.permissions && person.role.permissions[0];
    if (p && p.access_level) return p.access_level === 'write';
  } catch (e) { /* spadneme na úroveň lide-hr níž */ }
  const l = await hrLevel(user);
  return l === 'admin' || l === 'write';
}

function requireLeaveEdit(req, res, next) {
  canEditLeave(req.user).then((ok) => {
    if (ok) return next();
    res.status(403).json({ error: 'Na úpravu nároku na dovolenou nemáte oprávnění.' });
  }).catch(next);
}

// ─── Právo přepsat dny celozávodní dovolené (požadavek #142) ─────────────────
// Stejný vzor jako u nároku: vlastní modul v „Role a oprávnění", a když ho role
// nemá nastavený, platí její úroveň na lide-hr (stávající role o nic nepřijdou).
const COMPANY_LEAVE_MODULE = 'hr-celozavodni';

async function canEditCompanyLeave(user) {
  if (!user) return false;
  if (user.isSuperAdmin || user.role === 'admin') return true;
  try {
    const person = await prisma.person.findFirst({
      where: { user_id: user.id },
      select: { role: { select: { permissions: { where: { module_id: COMPANY_LEAVE_MODULE }, select: { access_level: true } } } } },
    });
    const p = person && person.role && person.role.permissions && person.role.permissions[0];
    if (p && p.access_level) return p.access_level === 'write';
  } catch (e) { /* spadneme na úroveň lide-hr níž */ }
  const l = await hrLevel(user);
  return l === 'admin' || l === 'write';
}

function requireCompanyLeaveEdit(req, res, next) {
  canEditCompanyLeave(req.user).then((ok) => {
    if (ok) return next();
    res.status(403).json({ error: 'Na úpravu celozávodní dovolené nemáte oprávnění.' });
  }).catch(next);
}

// ─── Na KOHO právo úpravy dosáhne (požadavek #159) ───────────────────────────
// Role s úrovní „write" na modulu lide-hr smí upravovat kartu osoby včetně
// přihlašovacích údajů a hesla. Dosah se ale liší:
//   • admin / super admin           → na všechny
//   • role na seznamu „bez omezení" → na všechny (výchozí Ředitel, Asistentka)
//   • ostatní role s write          → jen na svou větev org. struktury,
//                                     tj. přímé podřízené i lidi pod nimi
// Seznam rolí bez omezení drží AppSetting, ať přejmenování role nebo přibytí
// další není zásah do kódu.
const UNLIMITED_ROLES_KEY = 'hr.person_edit_unlimited_role_ids';
const UNLIMITED_ROLES_DEFAULT = ['reditel', 'asistentka'];

function normRole(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

// ID rolí, které smí na všechny. Dokud se seznam nenastaví, platí výchozí
// podle názvu role (Ředitel / Asistentka) — po uložení rozhoduje jen seznam.
async function unlimitedRoleIds() {
  let ulozene = null;
  try {
    const v = await require('../services/settings').getSetting(UNLIMITED_ROLES_KEY, { type: 'json', defaultValue: null });
    if (Array.isArray(v)) ulozene = v.map(Number).filter(Number.isFinite);
  } catch (e) { /* spadneme na výchozí podle názvu */ }
  if (ulozene) return ulozene;
  try {
    const role = await prisma.role.findMany({ select: { id: true, name: true } });
    return role.filter((r) => UNLIMITED_ROLES_DEFAULT.includes(normRole(r.name))).map((r) => r.id);
  } catch (e) { return []; }
}

// Celá větev pod osobou — přímí podřízení i lidé pod nimi. Pojistka proti
// zacyklení (A je nadřízený B a B zároveň A) i proti nesmyslné hloubce.
async function podrizeniVsech(personId) {
  const out = new Set();
  let vrstva = [Number(personId)];
  for (let i = 0; i < 20 && vrstva.length; i++) {
    let dalsi = [];
    try {
      dalsi = await prisma.person.findMany({ where: { supervisor_id: { in: vrstva } }, select: { id: true } });
    } catch (e) { break; }
    vrstva = [];
    for (const d of dalsi) {
      if (out.has(d.id)) continue;
      out.add(d.id);
      vrstva.push(d.id);
    }
  }
  return out;
}

/**
 * Smí `user` upravovat kartu osoby `targetPersonId`?
 * Vrací { ok: true } nebo { ok: false, error: '<hláška pro uživatele>' }.
 */
async function canEditPerson(user, targetPersonId) {
  const cil = Number(targetPersonId);
  if (!user) return { ok: false, error: 'Nepřihlášen.' };
  if (user.isSuperAdmin || user.role === 'admin') return { ok: true };

  const level = await hrLevel(user);
  if (level !== 'write') {
    return { ok: false, error: 'Na úpravu karty zaměstnance nemáte oprávnění (vyžadována úroveň Úprava v modulu Lidé a HR).' };
  }

  const me = user.person;
  if (!me || !me.id) {
    return { ok: false, error: 'Váš účet nemá navázanou osobu v HR, kartu zaměstnance proto upravit nelze.' };
  }
  // Vlastní kartu si člověk s právem úpravy editovat smí.
  if (Number.isFinite(cil) && cil === me.id) return { ok: true };

  const bezOmezeni = await unlimitedRoleIds();
  if (me.role_id && bezOmezeni.includes(Number(me.role_id))) return { ok: true };

  if (!Number.isFinite(cil)) return { ok: false, error: 'Neplatná osoba.' };
  const moji = await podrizeniVsech(me.id);
  if (moji.has(cil)) return { ok: true };
  return { ok: false, error: 'Upravovat můžete jen své podřízené. Tahle osoba pod vás nespadá.' };
}

// Middleware pro routy s :id osoby.
function requirePersonEdit(req, res, next) {
  canEditPerson(req.user, parseInt(req.params.id, 10))
    .then((r) => { if (r.ok) return next(); res.status(403).json({ error: r.error }); })
    .catch(next);
}

// Citlivé údaje osoby (rodné číslo, OP, účet, mzda) — jen admin, HR s právem úpravy, nebo osoba sama
const SENSITIVE_PERSON_FIELDS = ['birth_number', 'id_card_number', 'bank_account', 'hourly_rate', 'monthly_salary', 'birth_date'];
function stripSensitive(person) {
  if (!person) return person;
  const o = Object.assign({}, person);
  for (const f of SENSITIVE_PERSON_FIELDS) if (f in o) delete o[f];
  return o;
}
async function canSeeSensitive(user, personId) {
  const l = await hrLevel(user);
  if (l === 'admin' || l === 'write') return true;
  return !!(user && user.person && personId && user.person.id === personId);
}

module.exports = {
  hrLevel, requireHrWrite, stripSensitive, canSeeSensitive, SENSITIVE_PERSON_FIELDS,
  canEditPerson, requirePersonEdit, unlimitedRoleIds, UNLIMITED_ROLES_KEY, UNLIMITED_ROLES_DEFAULT, normRole,
  canEditLeave, requireLeaveEdit, LEAVE_MODULE,
  canEditCompanyLeave, requireCompanyLeaveEdit, COMPANY_LEAVE_MODULE,
};
