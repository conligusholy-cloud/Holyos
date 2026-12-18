// =============================================================================
// HolyOS — Voice agent: Twilio webhooky (REST)
// =============================================================================
// Mount v app.js:  app.use('/api/voice', require('./routes/voice-agent.routes'));
// Endpointy jsou volané Twiliem (ne prohlížečem), proto bez requireAuth.
// Bezpečnost: v produkci ověřovat X-Twilio-Signature (twilio.validateRequest)
// — doplní se, až budou TWILIO_* creds (Fáze 0).

const express = require('express');
const router = express.Router();
const { prisma } = require('../config/database');
const shiftWindow = require('../services/voice/shift-window'); // pásma rozpisu infolinky (Europe/Prague)
const { requireAuth } = require('../middleware/auth');
const { z } = require('zod');

let settings = null;
try {
  settings = require('../services/settings');
} catch (_) {
  settings = null;
}

const WS_URL = process.env.VOICE_RELAY_WS_URL || 'wss://app.holyos.cz/api/voice/relay';
const TTS_PROVIDER = process.env.VOICE_TTS_PROVIDER || 'ElevenLabs';
const STT_PROVIDER = process.env.VOICE_STT_PROVIDER || 'Deepgram';
const RELAY_SECRET = process.env.VOICE_RELAY_SECRET || '';
// Veřejná adresa serveru (pro action URL TwiML). Z WS_URL odvodíme https host.
const PUBLIC_BASE = process.env.PUBLIC_BASE_URL
  || (WS_URL.replace(/^wss?:\/\//, 'https://').replace(/\/api\/voice\/relay.*$/, ''))
  || 'https://app.holyos.cz';
const VOICE_DEFAULT_FROM = process.env.VOICE_DEFAULT_FROM || '';

// ─── Příchozí linky ──────────────────────────────────────────────────────────
// Systém rozlišuje víc příchozích „linek" podle VOLANÉHO čísla (Twilio „To"/„Called").
// 'obchod'  = původní recepční (Prodejní objednávky). Config klíče beze změny (legacy
//             voice.<base>), aby stávající linka jela dál bez migrace.
// 'infolinka' = samostatná linka v modulu Servis. Config klíče voice.infolinka.<base>.
// Mapa volané číslo → linka je v AppSetting voice.line_numbers = { "+420…":"infolinka" }.
function normLine(l) {
  const s = String(l || '').toLowerCase();
  if (s === 'infolinka') return 'infolinka';
  if (/^osobni-\d+$/.test(s)) return s; // osobní AI asistent Velína (per-uživatelská linka)
  return 'obchod';
}
// Klíč nastavení pro danou linku. Obchod = legacy (voice.<base>), ostatní = voice.<line>.<base>.
function cfgKey(line, base) {
  return normLine(line) === 'obchod' ? 'voice.' + base : 'voice.' + normLine(line) + '.' + base;
}
// Z volaného čísla urči linku (default 'obchod', ať se nic nerozbije u neznámých čísel).
async function lineFromCalledNumber(to) {
  try {
    const get = settings ? settings.getSetting : null;
    if (!get) return 'obchod';
    let map = await get('voice.line_numbers');
    if (typeof map === 'string') { try { map = JSON.parse(map); } catch (_) { map = null; } }
    if (map && typeof map === 'object') {
      const t = e164(to);
      if (t && map[t]) return normLine(map[t]);
      const tail = String(to || '').replace(/\D/g, '').slice(-9);
      if (tail) {
        for (const k of Object.keys(map)) {
          if (String(k).replace(/\D/g, '').slice(-9) === tail) return normLine(map[k]);
        }
      }
    }
  } catch (_) { /* default níže */ }
  return 'obchod';
}

// WS url + sdílené tajemství (+ volitelně další query, např. target pro outbound)
function relayUrl(extra) {
  let url = WS_URL;
  const params = [];
  if (RELAY_SECRET) params.push('key=' + encodeURIComponent(RELAY_SECRET));
  if (extra) params.push(extra);
  if (params.length) url += (url.includes('?') ? '&' : '?') + params.join('&');
  return url;
}

// XML-escape hodnoty do atributu (hlavně & → &amp;, jinak „Document parse failure").
function xmlAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// XML-escape textu (obsah <Say>) — bez toho shodí „&" celé TwiML.
function xmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// TwiML pro spojení hovoru s ConversationRelay. actionUrl = kam Twilio zavolá,
// až AI relace skončí (buď zákazník zavěsí, nebo AI pošle {type:'end'} kvůli
// přepojení na živého člověka). Bez action by hovor po konci relace jen spadl.
function twimlConnect(wsUrl, actionUrl, welcomeGreeting, voiceId) {
  const u = xmlAttr(wsUrl);
  const act = actionUrl ? ` action="${xmlAttr(actionUrl)}" method="POST"` : '';
  // Úvodní věta jako welcomeGreeting → Twilio ji řekne stejným hlasem (ElevenLabs)
  // a s welcomeGreetingInterruptible="none" ji NELZE přerušit.
  const wg = welcomeGreeting && String(welcomeGreeting).trim()
    ? ` welcomeGreeting="${xmlAttr(String(welcomeGreeting).trim())}" welcomeGreetingInterruptible="none"`
    : '';
  // Konkrétní hlas (mužský/ženský) — ElevenLabs voice ID. Prázdné → default hlas.
  const vc = voiceId && String(voiceId).trim() ? ` voice="${xmlAttr(String(voiceId).trim())}"` : '';
  // interruptible="none" → AI NEjde přerušit řečí ani po celou dobu hovoru: vždy
  // dořekne větu a teprve pak nechá prostor druhé straně (žádné skákání do řeči).
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<Response>\n' +
    `  <Connect${act}>\n` +
    `    <ConversationRelay url="${u}" language="cs-CZ" ` +
    `ttsProvider="${TTS_PROVIDER}"${vc} transcriptionProvider="${STT_PROVIDER}" interruptible="none"${wg} />\n` +
    '  </Connect>\n' +
    '</Response>'
  );
}
// ElevenLabs voice ID podle pohlaví (mužský/ženský hlas asistenta). Konfigurovatelné
// přes env; prázdné → Twilio použije výchozí hlas providera.
const TTS_VOICE_FEMALE = process.env.VOICE_TTS_VOICE_FEMALE || '';
const TTS_VOICE_MALE = process.env.VOICE_TTS_VOICE_MALE || '';
// Vrať jen PLATNÉ ElevenLabs voice ID (alfanumerické). Prázdné, placeholder
// („<…>") nebo cokoliv s mezerami/závorkami → '' = default hlas providera.
// (Neplatná hodnota by jinak shodila hovor: Twilio error 64101 „Invalid tts settings".)
function ttsVoiceId(gender) {
  const v = String((gender === 'male' ? TTS_VOICE_MALE : TTS_VOICE_FEMALE) || '').trim();
  return /^[A-Za-z0-9]{6,64}$/.test(v) ? v : '';
}

// E.164 normalizace (české 9místné → +420…, 00… → +…).
function e164(num) {
  num = (num || '').replace(/[\s\-()]/g, '');
  if (!num) return '';
  if (num.startsWith('+')) return num;
  if (num.startsWith('00')) return '+' + num.slice(2);
  if (/^\d{9}$/.test(num)) return '+420' + num;
  return num;
}
// ─── Kredit telefonního čísla (Infolinka) ────────────────────────────────────
// Kredit se páruje podle POSLEDNÍCH 9 ČÍSLIC, ať je jedno, jestli číslo dorazí
// jako +420777123456, 00420777123456 nebo 777 123 456.
function phoneTail(num) {
  const d = String(num || '').replace(/\D/g, '');
  return d.length >= 6 ? d.slice(-9) : '';
}
// Načte kredity pro seznam čísel → mapa { tail: {amount, currency, note, ...} }.
async function creditMapFor(numbers) {
  const map = {};
  try {
    if (!prisma.phoneCredit) return map;
    const tails = [...new Set((numbers || []).map(phoneTail).filter(Boolean))];
    if (!tails.length) return map;
    const rows = await prisma.phoneCredit.findMany({ where: { phone_tail: { in: tails } } });
    rows.forEach((r) => {
      map[r.phone_tail] = {
        phone: r.phone,
        phone_tail: r.phone_tail,
        amount: Number(r.amount),
        currency: r.currency,
        note: r.note || null,
        updated_at: r.updated_at,
      };
    });
  } catch (e) { console.warn('[voice] creditMapFor:', e.message); }
  return map;
}

function encList(arr) {
  return Buffer.from(JSON.stringify(arr || []), 'utf8').toString('base64');
}
function decList(s) {
  try { return JSON.parse(Buffer.from(String(s || ''), 'base64').toString('utf8')) || []; }
  catch (_) { return []; }
}

// Omluvná zpráva + zavěšení, když se nikoho nepodařilo zastihnout.
// Infolinka má vlastní znění: operátoři nejsou „nezastižitelní", ale vyřizují
// jiné hovory — zákazník má vědět, že se jen nedostalo na něj (požadavek #127).
const APOLOGY_INFOLINKA =
  'Omlouvám se, všichni naši operátoři právě vyřizují jiné hovory a řeší jiné požadavky. ' +
  'Zkuste to prosím za chvíli znovu. Na shledanou.';
const APOLOGY_DEFAULT =
  'Omlouvám se, teď se nedaří nikoho zastihnout. Ozveme se vám co nejdříve. Na shledanou.';

function twimlApology(line) {
  const text = normLine(line) === 'infolinka' ? APOLOGY_INFOLINKA : APOLOGY_DEFAULT;
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<Response>\n' +
    '  <Say voice="Polly.Jitka" language="cs-CZ">' + xmlEsc(text) + '</Say>\n' +
    '  <Hangup/>\n' +
    '</Response>'
  );
}

// TwiML, které postupně vytáčí čísla ze seznamu (fronta už obsahuje i opakování
// koleček). Po skončení každého <Dial> Twilio zavolá action s tailem — když se
// nikdo nezvedl, zkusí se další; když zvedl, hovor běží a po zavěšení dostane
// action completed → zavěsíme. ctx = {mode, target} se veze dál kvůli notifikaci
// do Velína, když se nikoho nepodaří zastihnout.
// Vlastní telefonní číslo dané linky (z mapy voice.line_numbers: číslo → linka).
// Pro Infolinku vrátí číslo Infolinky, aby se z něj volalo při přepojení.
async function numberForLine(line) {
  try {
    const get = settings && settings.getSetting; if (!get) return '';
    let map = await get('voice.line_numbers');
    if (typeof map === 'string') { try { map = JSON.parse(map); } catch (_) { map = null; } }
    if (map && typeof map === 'object') {
      for (const k of Object.keys(map)) { if (normLine(map[k]) === normLine(line)) return k; }
    }
  } catch (_) { /* fallback níže */ }
  return '';
}

function twimlDial(numbers, timeout, ctx) {
  const list = (numbers || []).map(e164).filter(Boolean);
  const t = Math.max(8, Math.min(60, parseInt(timeout, 10) || 20));
  if (!list.length) return twimlApology((ctx || {}).line);
  const first = xmlAttr(list[0]);
  const tail = encList(list.slice(1));
  const c = ctx || {};
  const cidNum = e164((c.callerId || VOICE_DEFAULT_FROM || ''));   // volající číslo = číslo linky (Infolinky)
  const callerId = cidNum ? ` callerId="${xmlAttr(cidNum)}"` : '';
  const q = [`q=${tail}`, `t=${t}`];
  if (c.mode) q.push('m=' + encodeURIComponent(c.mode));
  if (c.target) q.push('tg=' + encodeURIComponent(c.target));
  if (c.line) q.push('li=' + encodeURIComponent(c.line));
  if (cidNum) q.push('cid=' + encodeURIComponent(cidNum));
  if (list[0]) q.push('cur=' + encodeURIComponent(list[0])); // číslo vytáčené TÍMTO <Dial> → /transfer podle DialCallStatus zaloguje výsledek
  const action = xmlAttr(`${PUBLIC_BASE}/api/voice/transfer?${q.join('&')}`);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<Response>\n' +
    `  <Dial timeout="${t}"${callerId} action="${action}" method="POST">\n` +
    `    <Number>${first}</Number>\n` +
    '  </Dial>\n' +
    '</Response>'
  );
}

// Rozbalí uložený seznam kontaktů (JSON pořadí obchodníků/čísel, nebo legacy CSV)
// na telefonní čísla v pořadí. Obchodníci se přeloží na Person.phone.
async function fallbackNumbersFromStored(stored) {
  const s = String(stored || '').trim();
  if (!s) return [];
  let entries = null;
  try { const p = JSON.parse(s); if (Array.isArray(p)) entries = p; } catch (_) { entries = null; }
  if (!entries) {
    // legacy: čísla oddělená čárkou / středníkem / novým řádkem
    return s.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
  }
  const out = [];
  for (const e of entries) {
    if (e == null) continue;
    if (typeof e === 'string') { out.push(e); continue; }
    if (e.v || e.number) { out.push(String(e.v || e.number)); continue; }
    const pid = parseInt(e.id || e.person_id, 10);
    if (pid) {
      try {
        const p = await prisma.person.findUnique({ where: { id: pid }, select: { phone: true, active: true } });
        if (p && p.active !== false && p.phone) out.push(p.phone);
      } catch (_) { /* přeskoč */ }
    }
  }
  return out;
}

// Sestaví plán přepojení: povoleno? + pořadí čísel + doba vyzvánění.
// Odchozí (kampaň): nastavení se bere Z KAMPANĚ (každá může mít jiné). Primární
// cíl je mobil obchodníka přiřazeného k leadu, pak záložní čísla kampaně.
// Příchozí (recepční): globální nastavení (voice.transfer_*).
async function resolveTransferPlan(mode, targetId, line) {
  const get = settings ? settings.getSetting : null;
  const base = [];              // pořadí kontaktů v jednom kolečku
  let enabled = true;
  let timeout = 20;
  let rounds = 2;

  if (mode === 'outbound' && targetId && prisma.voiceCampaignTarget) {
    try {
      const t = await prisma.voiceCampaignTarget.findUnique({
        where: { id: targetId },
        include: { campaign: true },
      });
      const camp = t && t.campaign;
      enabled = camp ? camp.transfer_enabled !== false : true;
      timeout = (camp && camp.transfer_ring_timeout) || 20;
      rounds = (camp && camp.transfer_rounds) || 2;
      // 1) mobil obchodníka přiřazeného k leadu (automaticky)
      if (t && t.phone) {
        const owner = await ownerPhoneForPhone(t.phone);
        if (owner) base.push(owner);
      }
      // 2) nakonfigurované záložní kontakty (obchodníci / čísla) v pořadí
      const fb = await fallbackNumbersFromStored(camp && camp.transfer_fallback_numbers);
      fb.forEach((f) => base.push(f));
    } catch (e) { console.warn('[voice] resolve kampaň přepojení selhal:', e.message); }
  } else {
    // inbound — nastavení dané linky (obchod = legacy klíče, jinak voice.<line>.*)
    const enRaw = get ? await get(cfgKey(line, 'transfer_enabled')) : true;
    enabled = enRaw === undefined || enRaw === null ? true : (enRaw === true || enRaw === 'true' || enRaw === 1 || enRaw === '1');
    timeout = get ? parseInt(await get(cfgKey(line, 'transfer_ring_timeout')), 10) || 20 : 20;
    const roundsRaw = get ? parseInt(await get(cfgKey(line, 'transfer_rounds')), 10) : NaN;
    rounds = roundsRaw || 2;
    // Infolinka: rozpis se projde AŽ TŘIKRÁT (každý z rozpisu zazvoní v každém kolečku znovu).
    // Až když to nikdo nevezme ani ve třetím kolečku, zákazník uslyší hlášku. Hodnota
    // voice.infolinka.transfer_rounds ji může zvýšit (max. 5), nikdy ne snížit pod 3.
    if (normLine(line) === 'infolinka') rounds = Math.max(3, roundsRaw || 3);
    // 0) Aktuální směna z rozpisu — PRIMÁRNÍ zdroj operátorů pro přepojení.
    //    Který řádek rozpisu a které role platí, počítá services/voice/shift-window.js
    //    (pásma Po–Čt / Pá / So / Ne včetně nočních přesahů, vše v Europe/Prague).
    //    Pozor: v úterý ve 2:00 platí PONDĚLNÍ řádek — proto se nelze ptát na „dnešek".
    try {
      let shifts = get ? await get(cfgKey(line, 'shifts')) : {};
      if (typeof shifts === 'string') { try { shifts = JSON.parse(shifts); } catch (_) { shifts = {}; } }
      const win = shiftWindow.resolveShiftWindow(new Date());
      const sh = shifts && shifts[win.rosterDate];
      if (!sh) {
        console.warn('[voice] rozpis pro ' + win.rosterDate + ' (' + win.label + ') není vyplněný → nikdo z rozpisu');
      } else {
        const pushPerson = async (pid, role) => {
          const id = parseInt(pid, 10); if (!id) return;
          try {
            const p = await prisma.person.findUnique({ where: { id }, select: { phone: true, active: true } });
            if (p && p.active !== false && p.phone) base.push(p.phone);
            else console.warn('[voice] rozpis (' + role + '): osoba #' + id + ' přeskočena (' + (!p ? 'neexistuje' : p.active === false ? 'neaktivní' : 'bez telefonu') + ')');
          } catch (_) { /* přeskoč */ }
        };
        // Role se vytáčejí v pořadí daném pásmem (V práci → Hlavní → Záložní,
        // o víkendu a v noci bez „V práci"). Stejná osoba ve dvou rolích se
        // vytočí jen jednou — řeší deduplikace v E.164 níž.
        for (const role of win.roles) await pushPerson(sh[role], role);
        console.log('[voice] rozpis ' + win.rosterDate + ' (' + win.label + '): ' + win.roles.join(' → ') + ' → ' + base.length + ' kontaktů');
      }
    } catch (e) { console.warn('[voice] výběr operátorů z rozpisu selhal:', e.message); }

    // 1) statická čísla (hlavní + záložní) jako další fallback.
    //    Infolinka je ZÁMĚRNĚ nepoužívá — tam je rozpis jediný zdroj a po jeho
    //    vyčerpání se zákazníkovi přehraje hláška (požadavek #127).
    if (normLine(line) !== 'infolinka') {
      const inboundNum = get ? (await get(cfgKey(line, 'transfer_inbound_number'))) || '' : '';
      if (inboundNum) base.push(inboundNum);
      const fb = await fallbackNumbersFromStored(get ? (await get(cfgKey(line, 'transfer_fallback_numbers'))) || '' : '');
      fb.forEach((f) => base.push(f));
    }
  }

  // deduplikace jednoho kolečka v E.164
  const seen = new Set();
  const oneRound = base.map(e164).filter((n) => n && !seen.has(n) && seen.add(n));
  rounds = Math.max(1, Math.min(5, parseInt(rounds, 10) || 2));
  // fronta = seznam zopakovaný „rounds"-krát dokola
  const queue = [];
  for (let i = 0; i < rounds; i++) queue.push(...oneRound);
  // Volající číslo pro přepojení = vlastní číslo linky (Infolinky). Fallback na default.
  let callerId = '';
  if (mode !== 'outbound') { callerId = await numberForLine(line); }
  if (!callerId) callerId = VOICE_DEFAULT_FROM || '';
  return {
    enabled,
    numbers: queue,
    perRound: oneRound.length,
    rounds,
    callerId,
    timeout: Math.max(8, Math.min(60, parseInt(timeout, 10) || 20)),
  };
}

// Kontext pro notifikaci do Velína, když se nikoho nepodaří zastihnout.
async function transferContext(mode, targetId) {
  const ctx = { who: null, phone: null, leadId: null, campaignName: null };
  try {
    if (mode === 'outbound' && targetId && prisma.voiceCampaignTarget) {
      const t = await prisma.voiceCampaignTarget.findUnique({
        where: { id: targetId },
        include: { campaign: true },
      });
      if (t) {
        ctx.who = t.name || t.phone || null;
        ctx.phone = t.phone || null;
        ctx.campaignName = t.campaign && t.campaign.name;
        // dohledej lead_id podle telefonu (kvůli prokliku na kontakt)
        const digits = String(t.phone || '').replace(/\D/g, '');
        if (digits.length >= 6 && prisma.compounderLead) {
          const tail = digits.slice(-9);
          const leads = await prisma.compounderLead.findMany({
            where: { phone: { contains: tail } }, select: { id: true, phone: true, name: true }, take: 5,
          });
          const lead = leads.find((l) => String(l.phone || '').replace(/\D/g, '').slice(-9) === tail);
          if (lead) { ctx.leadId = lead.id; if (!ctx.who) ctx.who = lead.name; }
        }
      }
    }
  } catch (e) { console.warn('[voice] transferContext:', e.message); }
  return ctx;
}

// Pošle do Velína, že zákazník nebyl přepojen na obchodníka.
async function notifyTransferFailed(mode, targetId, attempts, line, callSid) {
  try {
    const notify = require('../services/compounder/notify');
    const ln = normLine(line);
    const c = await transferContext(mode, targetId);
    // Příjemci push/zvonku: pro Infolinku lidé nastavení u Infolinky (notify_person_ids),
    // jinak (obchod) výchozí majitelé.
    let recipientPersonIds;
    try {
      const get = settings ? settings.getSetting : null;
      if (get) {
        let ids = await get(cfgKey(ln, 'notify_person_ids'));
        if (typeof ids === 'string') { try { ids = JSON.parse(ids); } catch (_) { ids = ids.split(',').map((s) => parseInt(s, 10)); } }
        if (Array.isArray(ids)) { ids = ids.filter((n) => Number.isInteger(n) && n > 0); if (ids.length) recipientPersonIds = ids; }
      }
    } catch (e) { console.warn('[voice] notifyTransferFailed příjemci:', e.message); }
    if (notify.notifyTransferFailed) {
      await notify.notifyTransferFailed(prisma, { who: c.who, phone: c.phone, leadId: c.leadId, campaignName: c.campaignName, attempts, line: ln, recipientPersonIds });
    }
    // Infolinka: navíc automatický e-mail lidem ve službě + vedení a zápis do hodnocení.
    if (ln === 'infolinka') {
      await handleUnhandledInfolinka({ line: ln, callSid, attempts });
    }
  } catch (e) { console.warn('[voice] notifyTransferFailed:', e.message); }
}

// Kdo má DNES službu na lince (hlavní + záložní + osoba „v práci" v pracovní době).
// Vrací [{ id, name, email }] jen aktivních lidí (i bez telefonu — kvůli e-mailu a hodnocení).
async function todaysShiftPeople(line) {
  try {
    const get = settings ? settings.getSetting : null; if (!get) return [];
    let shifts = await get(cfgKey(line, 'shifts'));
    if (typeof shifts === 'string') { try { shifts = JSON.parse(shifts); } catch (_) { shifts = {}; } }
    if (!shifts || typeof shifts !== 'object') return [];
    // Kdo je PRÁVĚ TEĎ ve službě — stejná pásma jako přepojování hovorů
    // (services/voice/shift-window.js). V noci je to řádek předchozího dne,
    // o víkendu bez role „V práci".
    const win = shiftWindow.resolveShiftWindow(new Date());
    const sh = shifts[win.rosterDate]; if (!sh) return [];
    const ids = new Set();
    for (const role of win.roles) { const id = parseInt(sh[role], 10); if (id) ids.add(id); }
    if (!ids.size) return [];
    const people = await prisma.person.findMany({ where: { id: { in: Array.from(ids) }, active: { not: false } }, select: { id: true, first_name: true, last_name: true, email: true } });
    return people.map((p) => ({ id: p.id, name: [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || ('#' + p.id), email: (p.work_email || p.email || '').trim() }));
  } catch (e) { console.warn('[voice] todaysShiftPeople:', e.message); return []; }
}

// Vedoucí servisu + ředitel výroby (eskalace nevyřízeného hovoru).
// Override: AppSetting voice.infolinka.escalation_person_ids (pole Person.id). Jinak podle jmen.
async function serviceLeaderPeople() {
  try {
    const get = settings ? settings.getSetting : null;
    let ids = get ? await get('voice.infolinka.escalation_person_ids') : null;
    if (typeof ids === 'string') { try { ids = JSON.parse(ids); } catch (_) { ids = ids.split(',').map((s) => parseInt(s, 10)); } }
    ids = Array.isArray(ids) ? ids.filter((n) => Number.isInteger(n) && n > 0) : [];
    let people;
    if (ids.length) {
      people = await prisma.person.findMany({ where: { id: { in: ids } }, select: { id: true, first_name: true, last_name: true, email: true } });
    } else {
      // Fallback: Radek Tichý (vedoucí servisu) + Radek Bečka (ředitel výroby).
      people = await prisma.person.findMany({
        where: { OR: [
          { AND: [{ first_name: { contains: 'Radek', mode: 'insensitive' } }, { last_name: { contains: 'Tich', mode: 'insensitive' } }] },
          { AND: [{ first_name: { contains: 'Radek', mode: 'insensitive' } }, { last_name: { contains: 'Beč', mode: 'insensitive' } }] },
        ] },
        select: { id: true, first_name: true, last_name: true, email: true },
      });
    }
    return (people || []).map((p) => ({ id: p.id, name: [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || ('#' + p.id), email: (p.work_email || p.email || '').trim() }));
  } catch (e) { console.warn('[voice] serviceLeaderPeople:', e.message); return []; }
}

// Nevyřízený hovor na Infolince: zápis k lidem ve službě (hodnocení) + e-mail
// operátorům ve službě a vedení (vedoucí servisu + ředitel výroby).
async function handleUnhandledInfolinka({ line, callSid, attempts }) {
  try {
    let call = null;
    if (callSid && prisma.voiceCall) {
      call = await prisma.voiceCall.findFirst({ where: { twilio_call_sid: callSid }, select: { id: true, from_number: true, caller_name: true, caller_intent: true, summary: true } });
    }
    const shiftPeople = await todaysShiftPeople(line);
    // 1) Záznam do hodnocení: kdo měl službu a hovor nikdo nevyřídil.
    if (call && shiftPeople.length) {
      try { await prisma.voiceCall.update({ where: { id: call.id }, data: { unhandled_person_ids: shiftPeople.map((p) => p.id) } }); } catch (e) { console.warn('[voice] mark unhandled:', e.message); }
    }
    // 2) E-mail: služba + vedení.
    const leaders = await serviceLeaderPeople();
    const seen = new Set(); const to = [];
    shiftPeople.concat(leaders).forEach((p) => { const e = (p.email || '').toLowerCase(); if (p.email && !seen.has(e)) { seen.add(e); to.push(p.email); } });
    if (!to.length) { console.warn('[voice] unhandled infolinka: žádní příjemci s e-mailem'); return; }
    const { sendMail } = require('../services/email');
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const num = (call && call.from_number) || '';
    const who = (call && call.caller_name) || '';
    const want = (call && (call.caller_intent || call.summary)) || '';
    const when = new Date().toLocaleString('cs-CZ');
    const shiftNames = shiftPeople.map((p) => p.name).join(', ') || '—';
    const bodyHtml = '<p style="font-size:15px;"><b>‼️ Nevyřízený hovor na Infolince</b></p>'
      + '<p>Zákazník volal na Infolinku a <b>nikdo hovor nevyřídil</b>' + (attempts ? (' (' + attempts + ' pokusů o dovolání)') : '') + '.</p>'
      + '<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:14px;">'
      + '<tr><td><b>Volající</b></td><td>' + esc(num || '—') + (who ? (' — ' + esc(who)) : '') + '</td></tr>'
      + (want ? ('<tr><td><b>Co chtěl</b></td><td>' + esc(want) + '</td></tr>') : '')
      + '<tr><td><b>Kdy</b></td><td>' + esc(when) + '</td></tr>'
      + '<tr><td><b>Službu měl(i)</b></td><td>' + esc(shiftNames) + '</td></tr>'
      + '</table>'
      + '<p style="margin-top:14px;font-size:15px;"><b>Zavolejte zákazníkovi obratem zpět' + (num ? (': ' + esc(num)) : '') + '.</b></p>';
    const infolinkaFrom = (process.env.INFOLINKA_MAIL_FROM || 'infolinka@bestseries.cz').trim();
    const candidates = []; [infolinkaFrom, process.env.COMPOUNDER_MAIL_FROM, process.env.SMTP_FROM].forEach((c) => { const v = (c || '').trim(); if (v && candidates.indexOf(v) < 0) candidates.push(v); });
    for (const addr of to) {
      for (const cand of (candidates.length ? candidates : [undefined])) {
        try { const r = await sendMail({ to: addr, from: cand, fromName: 'Infolinka Best Series', replyTo: infolinkaFrom, brand: 'bestseries', subject: '‼️ Nevyřízený hovor na Infolince' + (num ? (' — ' + num) : ''), rawHtml: bodyHtml }); if (r && r.sent) break; } catch (e) { console.warn('[voice] unhandled email', addr, e.message); }
      }
    }
  } catch (e) { console.warn('[voice] handleUnhandledInfolinka:', e.message); }
}

// Najde mobil obchodníka přiřazeného k leadu podle telefonu (posledních 9 číslic).
async function ownerPhoneForPhone(phone) {
  try {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 6) return '';
    const tail = digits.slice(-9);
    const leads = await prisma.compounderLead.findMany({
      where: { phone: { contains: tail } },
      select: { phone: true, owner_person_id: true },
      take: 5,
      orderBy: { updated_at: 'desc' },
    });
    const lead = leads.find((l) => String(l.phone || '').replace(/\D/g, '').slice(-9) === tail && l.owner_person_id);
    if (!lead) return '';
    const p = await prisma.person.findUnique({ where: { id: lead.owner_person_id }, select: { phone: true, active: true } });
    if (p && p.active !== false && p.phone && p.phone.replace(/\D/g, '').length >= 6) return p.phone;
    return '';
  } catch (e) { console.warn('[voice] ownerPhoneForPhone:', e.message); return ''; }
}

// Twilio posílá application/x-www-form-urlencoded
const form = express.urlencoded({ extended: false });

// Spustí nahrávání příchozího hovoru přes REST. Voláno AŽ po odeslání TwiML
// (fire-and-forget) a s opakováním — při webhooku hovor ještě nemusí být
// „in-progress" (Twilio vrací 21220), tak zkusíme znovu za 1,5 a 4 s.
function startInboundRecording(sid, line) {
  if (!sid) return;
  let c;
  try { c = require('../services/voice/outbound').clientFor(line); } catch (e) { c = null; }
  if (!c) { console.warn('[voice] start nahrávky (příchozí): Twilio klient není k dispozici (linka ' + line + ')'); return; }
  const delays = [0, 1500, 4000];
  (function tryOnce(i) {
    if (i >= delays.length) return;
    setTimeout(function () {
      c.calls(sid).recordings.create({
        recordingStatusCallback: `${PUBLIC_BASE}/api/voice/recording`,
        recordingStatusCallbackEvent: ['completed'],
      }).then(function () {
        console.log('[voice] nahrávka spuštěna (příchozí) ' + sid);
      }).catch(function (e) {
        console.warn('[voice] start nahrávky (příchozí) pokus ' + (i + 1) + '/' + delays.length + ':', e && e.message);
        tryOnce(i + 1);
      });
    }, delays[i]);
  })(0);
}

// POST /api/voice/incoming — první webhook příchozího hovoru.
// Vrací TwiML, které předá hovor ConversationRelay (řeč↔text) a napojí ho na náš WS.
router.post('/incoming', form, async (req, res) => {
  // Podle volaného čísla urči linku (obchod = výchozí recepční, infolinka = Servis).
  const calledNumber = (req.body && (req.body.To || req.body.Called)) || '';
  const line = await lineFromCalledNumber(calledNumber);
  const action = `${PUBLIC_BASE}/api/voice/relay-end?mode=inbound&line=${encodeURIComponent(line)}`;
  const sid = req.body && req.body.CallSid;
  let greeting = '';
  let voiceId = '';
  try {
    const get = settings ? settings.getSetting : null;
    greeting = (get ? await get(cfgKey(line, 'inbound_greeting')) : '') || '';
    // Infolinka: dokud není hlas výslovně zvolen, použije se výchozí hlas providera (jako dřív);
    // 'female'/'male' → ElevenLabs voice ID z env. Ostatní linky: výchozí ženský (beze změny).
    const gender = (get ? await get(cfgKey(line, 'tts_voice')) : '') || (line === 'infolinka' ? 'default' : 'female');
    voiceId = gender === 'default' ? '' : ttsVoiceId(gender);
  } catch (_) { greeting = ''; }
  if (!String(greeting).trim()) {
    greeting = 'Dobrý den, dovolali jste se na asistenta. Hovor obsluhuje AI a je nahráván. Jak vám můžu pomoct?';
  }
  // wg=1 → WS ví, že úvod řekne Twilio (welcomeGreeting), takže ho sám neposílá.
  // line=… → WS načte scénář/podklady správné linky a uloží ho k hovoru.
  res.type('text/xml').send(twimlConnect(relayUrl('wg=1&line=' + encodeURIComponent(line)), action, greeting, voiceId));
  // Nahrávání spustíme až teď (po odeslání TwiML) a s opakováním — hovor v tuto
  // chvíli přechází do „in-progress", takže recordings.create už projde.
  startInboundRecording(sid, line);
});

// POST /api/voice/outgoing — TwiML pro odchozí hovor (kampaň). Twilio ho volá
// při spojení; ?target=<id> předáme do WS, aby AI vedla rozhovor podle scénáře.
router.post('/outgoing', form, async (req, res) => {
  const target = req.query.target || (req.body && req.body.target) || '';
  const answeredBy = ((req.body && req.body.AnsweredBy) || '').toLowerCase();
  const isMachine = answeredBy.startsWith('machine') || answeredBy === 'fax';

  // Záznamník / hlasová schránka → ber jako nedovolané: zavěs, no_answer, SMS
  if (isMachine && target && prisma.voiceCampaignTarget) {
    try {
      const t = await prisma.voiceCampaignTarget.findUnique({ where: { id: target } });
      if (t && t.status !== 'done') {
        await prisma.voiceCampaignTarget.update({
          where: { id: t.id },
          data: { status: 'no_answer', result_summary: 'Hlasová schránka / záznamník' },
        });
        try {
          require('../services/voice/sms').maybeSendNoAnswerSms(t);
        } catch (e) {
          console.warn('[voice] SMS (schránka):', e.message);
        }
      }
    } catch (e) {
      console.warn('[voice] AMD handling:', e.message);
    }
    return res
      .type('text/xml')
      .send('<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>');
  }

  // Úvodní věta kampaně jako neinteruptovatelný welcomeGreeting (dořekne se celá).
  let greeting = '';
  if (target && prisma.voiceCampaign && prisma.voiceCampaignTarget) {
    try {
      const t = await prisma.voiceCampaignTarget.findUnique({ where: { id: target }, include: { campaign: true } });
      greeting = (t && t.campaign && t.campaign.greeting) || '';
    } catch (_) { greeting = ''; }
  }
  const parts = [];
  if (target) parts.push('target=' + encodeURIComponent(target));
  if (String(greeting).trim()) parts.push('wg=1');
  const extra = parts.join('&');
  const action = `${PUBLIC_BASE}/api/voice/relay-end?mode=outbound` + (target ? '&target=' + encodeURIComponent(target) : '');
  res.type('text/xml').send(twimlConnect(relayUrl(extra), action, greeting));
});

// POST /api/voice/relay-end — Twilio sem zavolá, když AI relace (ConversationRelay)
// skončí. Když AI poslala {type:'end', handoffData:{transfer:true}} (zákazník chce
// živého člověka), přepojíme hovor přes <Dial>. Jinak hovor zavěsíme.
router.post('/relay-end', form, async (req, res) => {
  try {
    const mode = (req.query.mode || 'inbound') === 'outbound' ? 'outbound' : 'inbound';
    const target = req.query.target || '';
    const line = normLine(req.query.line);
    let handoff = {};
    try { handoff = JSON.parse((req.body && req.body.HandoffData) || '{}'); } catch (_) { handoff = {}; }
    const wantsTransfer = !!(handoff && handoff.transfer);
    console.log('[voice] relay-end: mode=' + mode + ' target=' + target
      + ' sessionStatus=' + ((req.body && req.body.SessionStatus) || '-')
      + ' handoff=' + JSON.stringify((req.body && req.body.HandoffData) || null)
      + ' wantsTransfer=' + wantsTransfer);
    if (!wantsTransfer) {
      return res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>');
    }
    const plan = await resolveTransferPlan(mode, target, line);
    console.log('[voice] relay-end plán: enabled=' + plan.enabled + ' čísla=' + plan.numbers.length
      + ' [' + plan.numbers.map((n) => String(n).replace(/\d(?=\d{3})/g, '•')).join(', ') + ']'
      + ' timeout=' + plan.timeout + ' kolecek=' + plan.rounds);
    if (!plan.enabled) {
      return res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>');
    }
    if (!plan.numbers.length) {
      // Přepojení zapnuto, ale není koho volat → řekni to zákazníkovi + info do Velína.
      console.warn('[voice] relay-end: přepojení chtěné, ale ŽÁDNÉ číslo (obchodník leadu bez telefonu a žádná záložní čísla u kampaně).');
      notifyTransferFailed(mode, target, 0, line, (req.body && req.body.CallSid) || '');
      return res.type('text/xml').send(twimlApology(line));
    }
    // Ochrana: když je v kolečku jen JEDNO číslo (záložní chybí / nemá telefon / není směna),
    // nemá hovor náhradníka → hned upozorni lidi z Infolinky (ať doplní směnu), hovor přesto vytoč.
    if (plan.perRound < 2) {
      console.warn('[voice] relay-end: v plánu přepojení je jen ' + plan.perRound + ' číslo — chybí záložní operátor!');
    }
    return res.type('text/xml').send(twimlDial(plan.numbers, plan.timeout, { mode, target, callerId: plan.callerId, line }));
  } catch (e) {
    console.warn('[voice] relay-end:', e.message);
    return res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>');
  }
});

// Jméno kolegy podle telefonního čísla (Person.phone, shoda na posledních 9 číslic).
async function nameForPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 6) return '';
  const tail = digits.slice(-9);
  try {
    const people = await prisma.person.findMany({ where: { phone: { contains: tail } }, select: { first_name: true, last_name: true, phone: true }, take: 5 });
    const p = people.find((x) => String(x.phone || '').replace(/\D/g, '').slice(-9) === tail);
    if (p) return [p.first_name, p.last_name].filter(Boolean).join(' ').trim();
  } catch (_) { /* neznámý */ }
  return '';
}

// Zaznamená pokus o přesměrování k hovoru (koho, kdy, s jakým výsledkem).
async function logTransferAttempt(callSid, entry) {
  if (!callSid || !prisma.voiceCall) return;
  try {
    const call = await prisma.voiceCall.findFirst({ where: { twilio_call_sid: callSid }, select: { id: true, transfer_log: true } });
    if (!call) return;
    const log = Array.isArray(call.transfer_log) ? call.transfer_log.slice() : [];
    log.push(entry);
    await prisma.voiceCall.update({ where: { id: call.id }, data: { transfer_log: log, handoff: true } });
  } catch (e) { console.warn('[voice] logTransferAttempt:', e.message); }
}

// POST /api/voice/transfer — sekvenční vytáčení dalších čísel v pořadí (?q=<base64 zbytek>).
// Twilio sem zavolá po každém <Dial>: když se dovolalo (completed), zavěsíme;
// jinak zkusíme další číslo ze zbytku; když už žádné není, omluvíme se a zavěsíme.
router.post('/transfer', form, (req, res) => {
  try {
    const status = ((req.body && req.body.DialCallStatus) || '').toLowerCase();
    // Zaloguj výsledek právě vytočeného čísla (fire-and-forget, ať nezdržuje TwiML).
    const cur = req.query.cur ? decodeURIComponent(req.query.cur) : '';
    const callSid = req.body && req.body.CallSid;
    const dialDur = parseInt((req.body && req.body.DialCallDuration), 10) || 0; // délka hovoru s operátorem (s)
    if (cur && callSid) {
      nameForPhone(cur).then((nm) => logTransferAttempt(callSid, { number: cur, name: nm || null, status: status || 'unknown', duration: dialDur, at: new Date().toISOString() }));
    }
    if (status === 'completed' || status === 'answered') {
      return res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>');
    }
    const rest = decList(req.query.q);
    const timeout = parseInt(req.query.t, 10) || 20;
    const mode = req.query.m || 'inbound';
    const target = req.query.tg || '';
    const callerId = req.query.cid || '';
    const line = req.query.li || '';
    if (!rest.length) {
      // Vyčerpána všechna čísla i kolečka a nikdo se nedovolal → info do Velína.
      notifyTransferFailed(mode, target, undefined, line, callSid);
      return res.type('text/xml').send(twimlApology(line));
    }
    return res.type('text/xml').send(twimlDial(rest, timeout, { mode, target, callerId, line }));
  } catch (e) {
    console.warn('[voice] transfer:', e.message);
    return res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>');
  }
});

// Vytvoří „stub" záznam hovoru, když pro daný CallSid ještě žádný neexistuje
// (dovolané konverzace ukládá kompletně WS; tohle pokrývá nedovolané atd.).
async function ensureVoiceCallStub(sid, { from, to, durationSec, summary, campaignTargetId }) {
  if (!sid || !prisma.voiceCall) return;
  const existing = await prisma.voiceCall.findFirst({ where: { twilio_call_sid: sid }, select: { id: true } });
  if (existing) return; // WS už uložil kompletní záznam
  const now = new Date();
  await prisma.voiceCall.create({
    data: {
      direction: 'outbound',
      agent_kind: 'campaign',
      from_number: from || '',
      to_number: to || '',
      twilio_call_sid: sid,
      started_at: now,
      ended_at: now,
      duration_sec: durationSec || 0,
      transcript: [],
      summary: summary || null,
      caller_name: null,
      caller_intent: null,
      campaign_target_id: campaignTargetId || null,
    },
  });
}

// POST /api/voice/status — status callback po skončení hovoru.
// Shrnutí + uložení + push řeší WS close v services/voice/relay-ws.js
// (tam máme kompletní přepis). Tady jen potvrdíme příjem.
// POST /api/voice/status — průběžné stavy hovoru z Twilia (ringing/in-progress/…).
// Aktualizuje cíl kampaně v reálném čase (živý stav v UI). Nikdy nepřepíše 'done'.
router.post('/status', form, async (req, res) => {
  try {
    const b = req.body || {};
    const sid = b.CallSid;
    const cs = (b.CallStatus || '').toLowerCase();
    if (sid && cs && prisma.voiceCampaignTarget) {
      const t = await prisma.voiceCampaignTarget.findFirst({ where: { last_call_sid: sid } });
      if (t && t.status !== 'done') {
        let next = null;
        if (cs === 'ringing') next = 'ringing';
        else if (cs === 'in-progress') next = 'in_progress';
        else if (cs === 'busy' || cs === 'no-answer') next = 'no_answer';
        else if (cs === 'failed' || cs === 'canceled') next = 'failed';
        else if (cs === 'completed') {
          // Hovor skončil. Přijatý (prošel in_progress) → WS to zpravidla už označil
          // jako done; pokud ne, done. Jinak (jen vyzvánělo) → bez odpovědi.
          next = t.status === 'in_progress' ? 'done' : t.status === 'ringing' || t.status === 'calling' ? 'no_answer' : null;
        }
        if (next && next !== t.status) {
          await prisma.voiceCampaignTarget.update({ where: { id: t.id }, data: { status: next } });
          if (next === 'no_answer' || next === 'failed') {
            try {
              require('../services/voice/sms').maybeSendNoAnswerSms(t);
            } catch (e) {
              console.warn('[voice] SMS trigger:', e.message);
            }
          }
        }
      }
      // Zaznamenej KAŽDÝ pokus o hovor do Záznamů (i nedovolané/obsazené/záznamník),
      // ať je log kompletní. Pro dovolané konverzace vytvoří kompletní záznam WS —
      // tady jen doplníme stub, když ještě žádný záznam pro tento hovor není.
      const terminal = ['completed', 'no-answer', 'busy', 'failed', 'canceled'];
      if (terminal.indexOf(cs) !== -1) {
        const OUTCOME = { 'no-answer': 'Bez odpovědi', busy: 'Obsazeno', failed: 'Volání selhalo', canceled: 'Zrušeno' };
        await ensureVoiceCallStub(sid, {
          from: b.From, to: b.To,
          durationSec: parseInt(b.CallDuration, 10) || 0,
          summary: OUTCOME[cs] || null,
          campaignTargetId: (typeof t !== 'undefined' && t) ? t.id : null,
        }).catch((e) => console.warn('[voice] stub záznamu:', e.message));
      }
    }
  } catch (e) {
    console.warn('[voice] status callback:', e.message);
  }
  res.sendStatus(204);
});

// POST /api/voice/amd — asynchronní výsledek detekce záznamníku. Přijde na pozadí
// pár vteřin po zvednutí (TwiML/AI už mezitím běží). Když to zvedl záznamník,
// hovor ukončíme (ať AI nemluví do schránky), cíl označíme jako nedovolané + SMS.
router.post('/amd', form, async (req, res) => {
  try {
    const b = req.body || {};
    const sid = b.CallSid;
    const answeredBy = (b.AnsweredBy || '').toLowerCase();
    const isMachine = answeredBy.startsWith('machine') || answeredBy === 'fax';
    if (isMachine && sid) {
      // 1) označ cíl (nejdřív DB, ať to WS close nepřepíše na 'done')
      try {
        if (prisma.voiceCampaignTarget) {
          const t = await prisma.voiceCampaignTarget.findFirst({ where: { last_call_sid: sid } });
          if (t && t.status !== 'done') {
            await prisma.voiceCampaignTarget.update({
              where: { id: t.id },
              data: { status: 'no_answer', result_summary: 'Hlasová schránka / záznamník' },
            });
            try { require('../services/voice/sms').maybeSendNoAnswerSms(t); } catch (e) { console.warn('[voice] amd SMS:', e.message); }
          }
        }
      } catch (e) { console.warn('[voice] amd target:', e.message); }
      // 2) ukonči hovor přes Twilio REST
      try {
        const { client } = require('../services/voice/outbound');
        const c = client && client();
        if (c) await c.calls(sid).update({ status: 'completed' });
      } catch (e) { console.warn('[voice] amd hangup:', e.message); }
    }
  } catch (e) { console.warn('[voice] amd:', e.message); }
  res.sendStatus(204);
});

// POST /api/voice/recording — Twilio pošle URL nahrávky po skončení hovoru.
router.post('/recording', form, async (req, res) => {
  try {
    const b = req.body || {};
    const sid = b.CallSid;
    const url = b.RecordingUrl;
    if (sid && url && prisma.voiceCall) {
      const upd = await prisma.voiceCall.updateMany({ where: { twilio_call_sid: sid }, data: { audio_url: url } });
      // RACE: nahrávka může dorazit DŘÍV, než WS uloží záznam hovoru (u dovolaných).
      // Když ještě žádný záznam není, založíme ho s URL, ať se nahrávka neztratí.
      // WS ho pak jen doplní (upsert podle sid).
      if (!upd.count) {
        try {
          await prisma.voiceCall.create({
            data: {
              direction: 'outbound', agent_kind: 'campaign',
              from_number: b.From || '', to_number: b.To || '',
              twilio_call_sid: sid, started_at: new Date(), ended_at: new Date(),
              duration_sec: parseInt(b.RecordingDuration, 10) || 0,
              transcript: [], audio_url: url,
            },
          });
        } catch (e) { console.warn('[voice] recording pre-create:', e.message); }
      }
      // Předstáhni nahrávku na disk (ať je hned k přehrání). Kompletní Whisper přepis
      // se NEDĚLÁ automaticky (šetříme AI náklady) — spustí se jen na kliknutí v HolyOS.
      try {
        const call = await prisma.voiceCall.findFirst({ where: { twilio_call_sid: sid }, select: { id: true, line: true } });
        if (call) ensureLocalRecording(call.id, url, call.line).catch(() => {});
      } catch (_) { /* nevadí, stáhne se při prvním přehrání */ }
    }
  } catch (e) {
    console.warn('[voice] recording callback:', e.message);
  }
  res.sendStatus(204);
});

// Adresář pro lokální kopie nahrávek (perzistentní volume /app/data).
function recordingsDir() {
  const path = require('path');
  return path.join(__dirname, '..', 'data', 'voice-recordings');
}
// Stáhne nahrávku z Twilia jednou na disk (pokud tam ještě není) a vrátí lokální
// cestu. Servírování z lokálního souboru přes res.sendFile pak spolehlivě
// podporuje převíjení (Range) — proxy stream z Twilia přehrávač usekával.
// Zjistí skutečnou velikost nahrávky u Twilia (přes Range 0-0 → Content-Range total).
async function remoteRecordingSize(mediaUrl, auth) {
  try {
    const r = await fetch(mediaUrl, { headers: { Authorization: auth, Range: 'bytes=0-0' } });
    const cr = r.headers.get('content-range'); // "bytes 0-0/123456"
    if (cr) { const m = /\/(\d+)\s*$/.exec(cr); if (m) return parseInt(m[1], 10); }
    const cl = r.headers.get('content-length');
    if (r.status === 200 && cl) return parseInt(cl, 10);
    return 0;
  } catch (_) { return 0; }
}

async function ensureLocalRecording(callId, audioUrl, line) {
  const fs = require('fs');
  const path = require('path');
  const dir = recordingsDir();
  const file = path.join(dir, String(callId).replace(/[^a-zA-Z0-9._-]/g, '_') + '.mp3');
  // Údaje dle linky — Infolinka může být na jiném Twilio účtu (jinak by 401/403).
  let creds = { sid: process.env.TWILIO_ACCOUNT_SID, token: process.env.TWILIO_AUTH_TOKEN };
  try { creds = require('../services/voice/outbound').credsFor(line) || creds; } catch (_) { /* default */ }
  if (!creds.sid || !creds.token) throw new Error('Twilio není nakonfigurováno');
  const mediaUrl = audioUrl.endsWith('.mp3') ? audioUrl : audioUrl + '.mp3';
  const auth = 'Basic ' + Buffer.from(creds.sid + ':' + creds.token).toString('base64');

  const localSize = (fs.existsSync(file) ? fs.statSync(file).size : 0);
  // Při každém přehrání posunout čas souboru → často přehrávaná nahrávka se nepřesune do archivu
  if (localSize > 0) { try { const t = new Date(); fs.utimesSync(file, t, t); } catch (_) { /* */ } }
  // Ověř skutečnou velikost u Twilia — když je lokální kopie menší (uřízlá /
  // stažená dřív, než byla nahrávka hotová), stáhneme ji znovu celou.
  const remoteSize = await remoteRecordingSize(mediaUrl, auth);
  if (localSize > 0 && (remoteSize === 0 || localSize >= remoteSize)) return file;

  const r = await fetch(mediaUrl, { headers: { Authorization: auth } });
  if (!r.ok) {
    if (localSize > 0) return file; // radši starší kopie než nic
    // Starší nahrávky se přesouvají do archivu R2 (services/voice/recordings-cleanup-worker.js) — zkusit odtud
    const arch = await require('../services/voice/recordings-cleanup-worker').archiveGet(path.basename(file)).catch(() => null);
    if (arch && arch.length) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, arch); return file; }
    throw new Error('Nahrávku nelze načíst (' + r.status + ')');
  }
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.part';
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
  console.log('[voice] nahrávka ' + callId + ' stažena: ' + buf.length + ' B (remote ' + remoteSize + ', lokálně bylo ' + localSize + ')');
  return file;
}

// Přepíše celou nahrávku hovoru přes Whisper a uloží do full_transcript.
// force=false → přeskočí, pokud přepis už existuje. Non-fatal.
async function transcribeCall(callId, { force = false } = {}) {
  if (!prisma.voiceCall) return null;
  let whisper;
  try { whisper = require('../services/voice/whisper'); } catch (_) { return null; }
  if (!whisper.isConfigured()) return null;
  const call = await prisma.voiceCall.findUnique({ where: { id: callId }, select: { id: true, audio_url: true, line: true, full_transcript: true } });
  if (!call || !call.audio_url) return null;
  if (call.full_transcript && !force) return call.full_transcript;
  const file = await ensureLocalRecording(call.id, call.audio_url, call.line);
  const raw = await whisper.transcribeFile(file, { language: 'cs' });
  // Whisper vrací souvislý text bez mluvčích → AI krok (Claude) ho rozdělí a označí
  // kdo mluví: AI / Zákazník / Technik. Když selže, uložíme aspoň surový text.
  let out = raw;
  try {
    if (raw && raw.trim()) {
      const agent = require('../services/voice/agent');
      const sys = 'Dostaneš surový přepis (řeč→text) telefonního hovoru na AI technickou podporu samoobslužných prádlomatů Best Series. '
        + 'Rozděl ho na jednotlivé repliky a označ mluvčí. Na začátku spolu mluví AI asistent a Zákazník; pokud během hovoru došlo k přepojení na živého člověka, další část vede Technik se Zákazníkem. '
        + 'Každou repliku dej na NOVÝ ŘÁDEK přesně ve tvaru "AI:", "Zákazník:" nebo "Technik:" a za tím text repliky. '
        + 'Zachovej obsah i pořadí, jen rozděl na mluvčí a oprav zjevné přeřeky a interpunkci. Když si nejsi jistý mluvčím, odhadni ho podle kontextu. '
        + 'Nic nepřidávej, nekomentuj, vrať jen samotný dialog.';
      const r = await agent.runTurn({ system: sys, history: [], userText: raw, maxTokens: 4000 });
      if (r && r.text && r.text.trim()) out = r.text.trim();
    }
  } catch (e) { console.warn('[voice] označení mluvčích selhalo (' + callId + '):', e.message); }
  await prisma.voiceCall.update({ where: { id: call.id }, data: { full_transcript: out || '', full_transcript_at: new Date() } });
  console.log('[voice] Whisper+mluvčí přepis ' + callId + ': ' + (out ? out.length : 0) + ' znaků');
  return out;
}
async function maybeTranscribeCall(callId) {
  try { await transcribeCall(callId, { force: false }); }
  catch (e) { console.warn('[voice] Whisper přepis selhal (' + callId + '):', e.message); }
}

// GET /api/voice/recording/:callId — nahrávku stáhneme jednou na disk a servírujeme
// s RUČNÍ obsluhou HTTP Range (206) → plynulé přehrávání i převíjení. (res.sendFile
// za některými proxy/kompresí neposlal Content-Length/Range a přehrávač se sekal.)
// Podepsaný odkaz na nahrávku (bez hlavičky Authorization — pro přehrávač v aplikaci Velín):
// /api/voice/recording-signed/<callId>?exp=<unix>&sig=<hmac>. Platnost omezená (výchozí 6 h).
function recordingSecret() { return process.env.JWT_SECRET || process.env.SESSION_SECRET || require('../config/secrets').jwtSecret(); }
function signRecording(callId, ttlSec) {
  const exp = Math.floor(Date.now() / 1000) + (ttlSec || 6 * 3600);
  const sig = require('crypto').createHmac('sha256', recordingSecret()).update(String(callId) + '.' + exp).digest('base64url').slice(0, 32);
  return '/api/voice/recording-signed/' + encodeURIComponent(callId) + '?exp=' + exp + '&sig=' + sig;
}
function verifyRecordingSig(callId, exp, sig) {
  if (!exp || !sig || Number(exp) < Math.floor(Date.now() / 1000)) return false;
  const good = require('crypto').createHmac('sha256', recordingSecret()).update(String(callId) + '.' + exp).digest('base64url').slice(0, 32);
  return good.length === String(sig).length && require('crypto').timingSafeEqual(Buffer.from(good), Buffer.from(String(sig)));
}
router.get('/recording-signed/:callId', async (req, res, next) => {
  if (!verifyRecordingSig(req.params.callId, req.query.exp, req.query.sig)) return res.status(403).send('Odkaz vypršel');
  return serveRecording(req, res);
});
router.get('/recording/:callId', requireAuth, (req, res) => serveRecording(req, res));
async function serveRecording(req, res) {
  try {
    if (!prisma.voiceCall) return res.status(404).send('Bez nahrávky');
    const call = await prisma.voiceCall.findUnique({
      where: { id: req.params.callId },
      select: { audio_url: true, line: true },
    });
    if (!call || !call.audio_url) return res.status(404).send('Bez nahrávky');
    const file = await ensureLocalRecording(req.params.callId, call.audio_url, call.line);
    const fs = require('fs');
    const size = fs.statSync(file).size;
    res.set('Accept-Ranges', 'bytes');
    res.set('Content-Type', 'audio/mpeg');
    res.set('Cache-Control', 'private, max-age=86400');
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : size - 1;
      if (isNaN(start)) start = 0;
      if (isNaN(end) || end >= size) end = size - 1;
      if (start > end || start >= size) {
        res.status(416).set('Content-Range', 'bytes */' + size).end();
        return;
      }
      res.status(206);
      res.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
      res.set('Content-Length', String(end - start + 1));
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.set('Content-Length', String(size));
      fs.createReadStream(file).pipe(res);
    }
  } catch (err) {
    console.warn('[voice] recording serve:', err.message);
    if (!res.headersSent) return res.status(502).send('Nahrávku nelze načíst');
  }
}

// GET /api/voice/calls — seznam odbavených hovorů (pro obrazovku Hovory ve Velíně).
// Chráněno HolyOS JWT (requireAuth). Volá se s Bearer/cookie tokenem.
router.get('/calls', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.voiceCall) return res.json([]);
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    // Filtr dle linky (příchozí): 'infolinka' = jen infolinka; 'obchod' = obchod + staré
    // hovory bez linky (null) + odchozí kampaně (line=null). Bez parametru = vše.
    let where = undefined;
    if (req.query.line !== undefined) {
      const line = normLine(req.query.line);
      where = (line === 'infolinka')
        ? { line: 'infolinka' }
        : { OR: [{ line: 'obchod' }, { line: null }] };
    }
    // Hovory osobních asistentů (linka osobni-<id>) vidí jen jejich majitel — ne ostatní v přehledu hovorů.
    let myPid = null; try { const u = req.user && req.user.id ? await prisma.user.findUnique({ where: { id: req.user.id }, select: { person: { select: { id: true } } } }) : null; myPid = u && u.person ? u.person.id : null; } catch (_) { myPid = null; }
    const privacy = { OR: [{ line: null }, { NOT: { line: { startsWith: 'osobni-' } } }].concat(myPid ? [{ line: 'osobni-' + myPid }] : []) };
    where = where ? { AND: [where, privacy] } : privacy;
    const calls = await prisma.voiceCall.findMany({
      where,
      orderBy: { started_at: 'desc' },
      take: limit,
      select: {
        id: true,
        direction: true,
        agent_kind: true,
        line: true,
        from_number: true,
        to_number: true,
        started_at: true,
        ended_at: true,
        duration_sec: true,
        caller_name: true,
        caller_intent: true,
        location: true,
        summary: true,
        transcript: true,
        campaign_target_id: true,
        audio_url: true,
        handoff: true,
        transfer_log: true,
        sms_log: true,
        callback_log: true,
        manual_sms_log: true,
        full_transcript: true,
        full_transcript_at: true,
        restrictions_log: true, // co AI zjišťovala o omezeních provozu (technický log, požadavek #130)
      },
    });
    // PŘÍMÁ vazba: servisní požadavek založený tlačítkem „Servisní požadavek" u hovoru
    // (ServiceRequest.voice_call_id == call.id) — nejsilnější signál, přebíjí heuristiku.
    try {
      if (prisma.serviceRequest && calls.length) {
        const ids = calls.map((c) => c.id);
        const linked = await prisma.serviceRequest.findMany({
          where: { voice_call_id: { in: ids } },
          select: { id: true, voice_call_id: true },
          orderBy: { created_at: 'desc' },
        });
        const byCall = {};
        linked.forEach((r) => { if (!byCall[r.voice_call_id]) byCall[r.voice_call_id] = r.id; });
        calls.forEach((c) => { if (byCall[c.id]) c.service_request_id = byCall[c.id]; });
      }
    } catch (e) { console.warn('[voice] linked service req:', e.message); }
    // Kontrola servisních požadavků: z hovoru pozná, že měl vzniknout servisní
    // požadavek (technická porucha/reklamace…) a ověří, že do konce hovoru + 5 min
    // nějaký požadavek reálně vznikl. Když ne → alarm (vykřičníky).
    try {
      const SERVICE_RE = /(poruch|nefunguj|nespust|nenapoušt|nevypoušt|zasek|chyba|závad|zavad|rozbi|teče|neto[cč]í|reklamac|mincovn|nejde|vrácení pen|vraceni pen|technik|servis|oprav)/i;
      const needs = (c) => SERVICE_RE.test(((c.caller_intent || '') + ' ' + (c.summary || '')));
      const tail = (p) => String(p || '').replace(/\D/g, '').slice(-9);
      const flagged = calls.filter((c) => c.ended_at && needs(c));
      let reqs = [];
      if (flagged.length && prisma.serviceRequest) {
        const times = flagged.map((c) => new Date(c.ended_at).getTime());
        // Širší okno kvůli párování podle telefonu (přesné) i časového fallbacku.
        const lo = new Date(Math.min.apply(null, times) - 60000);
        const hi = new Date(Math.max.apply(null, times) + 31 * 60000);
        reqs = await prisma.serviceRequest.findMany({ where: { created_at: { gte: lo, lte: hi } }, select: { created_at: true, phone: true } });
      }
      const reqs2 = reqs.map((r) => ({ t: new Date(r.created_at).getTime(), tail: tail(r.phone) }));
      calls.forEach((c) => {
        // Přímá vazba (tlačítko u hovoru) vyhrává nad heuristikou.
        if (c.service_request_id) { c.service_needed = true; c.service_created = true; c.service_matched_by = 'link'; return; }
        if (!(c.ended_at && needs(c))) { c.service_needed = false; c.service_created = null; c.service_matched_by = null; return; }
        c.service_needed = true;
        const end = new Date(c.ended_at).getTime();
        const callTail = tail(c.from_number);
        // 1) Přesné párování podle telefonu (okno konec −1 min … +30 min).
        if (callTail && reqs2.some((r) => r.tail && r.tail === callTail && r.t >= end - 60000 && r.t <= end + 30 * 60000)) {
          c.service_created = true; c.service_matched_by = 'phone'; return;
        }
        // 2) Fallback: časové okno konec −1 min … +5 min (bez telefonu).
        c.service_created = reqs2.some((r) => r.t >= end - 60000 && r.t <= end + 5 * 60000);
        c.service_matched_by = c.service_created ? 'time' : null;
      });
    } catch (e) { console.warn('[voice] service check:', e.message); }
    // Kredit přiřazený volajícímu číslu — ať ho operátor vidí u hovoru.
    // Když číslo kredit nemá, pole zůstane null a v UI se nic nezobrazuje.
    try {
      const credits = await creditMapFor(calls.map((c) => c.from_number));
      calls.forEach((c) => { c.credit = credits[phoneTail(c.from_number)] || null; });
    } catch (e) { console.warn('[voice] credit join:', e.message); }
    res.json(calls);
  } catch (err) {
    next(err);
  }
});

// GET /api/voice/ai-report?line=infolinka&from=YYYY-MM-DD&to=YYYY-MM-DD
// Vyhodnocení výkonu AI recepční: kolik hovorů vyřídí AI sama vs. kolik předá
// živému člověku, kolik času, kolik SMS, callbacky, top důvody a rozpad po dnech.
router.get('/ai-report', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.voiceCall) return res.json({ ok: false, error: 'voiceCall nedostupné' });
    const line = normLine(req.query.line);
    const where = (line === 'infolinka') ? { line: 'infolinka' } : { OR: [{ line: 'obchod' }, { line: null }] };
    // Období (výchozí: aktuální měsíc)
    const now = new Date();
    const from = req.query.from ? new Date(req.query.from + 'T00:00:00') : new Date(now.getFullYear(), now.getMonth(), 1);
    const to = req.query.to ? new Date(req.query.to + 'T23:59:59.999') : new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    where.started_at = { gte: from, lte: to };
    const calls = await prisma.voiceCall.findMany({
      where,
      orderBy: { started_at: 'asc' },
      select: {
        id: true, started_at: true, duration_sec: true, handoff: true,
        transfer_log: true, sms_log: true, manual_sms_log: true, callback_log: true,
        caller_intent: true, location: true,
      },
    });
    const isCompleted = (a) => { const s = String((a && a.status) || '').toLowerCase(); return s === 'completed' || s === 'answered'; };
    let total = calls.length;
    let aiOnly = 0;          // AI vyřídila bez předání
    let transferAttempt = 0; // AI zkusila předat člověku
    let humanConnected = 0;  // hovor se skutečně spojil s člověkem
    let totalDur = 0, aiOnlyDur = 0, transferredDur = 0;
    let smsSent = 0, smsDelivered = 0, smsFailed = 0, manualSms = 0;
    let callbacks = 0;
    const byIntent = {}; const byLocation = {}; const byDay = {};
    for (const c of calls) {
      const dur = c.duration_sec || 0; totalDur += dur;
      const tlog = Array.isArray(c.transfer_log) ? c.transfer_log : [];
      const attempted = c.handoff === true || tlog.length > 0;
      const connected = tlog.some(isCompleted);
      if (attempted) { transferAttempt++; transferredDur += dur; } else { aiOnly++; aiOnlyDur += dur; }
      if (connected) humanConnected++;
      // SMS s odkazem na formulář
      const slog = Array.isArray(c.sms_log) ? c.sms_log : [];
      for (const s of slog) {
        const st = String((s && s.status) || '').toLowerCase();
        if (st === 'failed') smsFailed++; else smsSent++;
        if (st === 'delivered') smsDelivered++;
      }
      // Ruční SMS z hovoru
      const mlog = Array.isArray(c.manual_sms_log) ? c.manual_sms_log : [];
      manualSms += mlog.length;
      // Callbacky
      const clog = Array.isArray(c.callback_log) ? c.callback_log : [];
      callbacks += clog.length;
      // Top důvody
      const intent = (c.caller_intent || '').trim(); if (intent) byIntent[intent] = (byIntent[intent] || 0) + 1;
      const loc = (c.location || '').trim(); if (loc) byLocation[loc] = (byLocation[loc] || 0) + 1;
      // Po dnech
      const d = new Date(c.started_at);
      const dk = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      if (!byDay[dk]) byDay[dk] = { day: dk, total: 0, ai: 0, transfer: 0 };
      byDay[dk].total++; if (attempted) byDay[dk].transfer++; else byDay[dk].ai++;
    }
    const topN = (obj, n) => Object.entries(obj).map(([k, v]) => ({ label: k, count: v })).sort((a, b) => b.count - a.count).slice(0, n);
    const pct = (a, b) => b > 0 ? Math.round((a / b) * 1000) / 10 : 0;
    res.json({
      ok: true,
      range: { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) },
      total,
      aiOnly, transferAttempt, humanConnected,
      transferNoAnswer: transferAttempt - humanConnected,
      aiResolutionPct: pct(aiOnly, total),
      transferPct: pct(transferAttempt, total),
      humanConnectedPct: pct(humanConnected, total),
      duration: {
        totalSec: totalDur, avgSec: total > 0 ? Math.round(totalDur / total) : 0,
        aiOnlySec: aiOnlyDur, transferredSec: transferredDur,
        avgAiSec: aiOnly > 0 ? Math.round(aiOnlyDur / aiOnly) : 0,
      },
      sms: { sent: smsSent, delivered: smsDelivered, failed: smsFailed, manual: manualSms },
      callbacks,
      topIntents: topN(byIntent, 10),
      topLocations: topN(byLocation, 10),
      byDay: Object.values(byDay).sort((a, b) => a.day.localeCompare(b.day)),
    });
  } catch (err) { next(err); }
});

// POST /api/voice/calls/:id/callback — technik zaznamenal, že volá kontaktu zpět
// (přes tlačítko „Zavolat zpět" v mobilním přehledu). Přidá záznam do callback_log.
router.post('/calls/:id/callback', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.voiceCall) return res.status(404).json({ error: 'Nedostupné' });
    const call = await prisma.voiceCall.findUnique({ where: { id: req.params.id }, select: { id: true, callback_log: true } });
    if (!call) return res.status(404).json({ error: 'Hovor nenalezen' });
    let pid = null;
    try {
      const per = (req.user && req.user.person) || null;
      if (per && per.id) pid = per.id;
    } catch (_) { /* nevadí */ }
    const name = (req.user && (req.user.displayName || req.user.username)) || 'Neznámý';
    const log = Array.isArray(call.callback_log) ? call.callback_log.slice() : [];
    log.push({ name, person_id: pid, at: new Date().toISOString() });
    await prisma.voiceCall.update({ where: { id: call.id }, data: { callback_log: log } });
    res.json({ ok: true, callback_log: log });
  } catch (err) { next(err); }
});

// POST /api/voice/calls/:id/manual-sms — technik zaznamenal, že poslal volajícímu SMS
// s odkazem z vlastního telefonu (přes tlačítko „SMS s odkazem").
router.post('/calls/:id/manual-sms', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.voiceCall) return res.status(404).json({ error: 'Nedostupné' });
    const call = await prisma.voiceCall.findUnique({ where: { id: req.params.id }, select: { id: true, manual_sms_log: true } });
    if (!call) return res.status(404).json({ error: 'Hovor nenalezen' });
    let pid = null;
    try { const per = (req.user && req.user.person) || null; if (per && per.id) pid = per.id; } catch (_) {}
    const name = (req.user && (req.user.displayName || req.user.username)) || 'Neznámý';
    const log = Array.isArray(call.manual_sms_log) ? call.manual_sms_log.slice() : [];
    log.push({ name, person_id: pid, at: new Date().toISOString() });
    await prisma.voiceCall.update({ where: { id: call.id }, data: { manual_sms_log: log } });
    res.json({ ok: true, manual_sms_log: log });
  } catch (err) { next(err); }
});

// POST /api/voice/calls/:id/transcribe — přepíše celou nahrávku (Whisper) na text.
// Použije se pro doplnění přepisu u starších hovorů nebo když auto-přepis selhal.
router.post('/calls/:id/transcribe', requireAuth, async (req, res, next) => {
  try {
    let whisper; try { whisper = require('../services/voice/whisper'); } catch (_) { whisper = null; }
    if (!whisper || !whisper.isConfigured()) return res.status(400).json({ error: 'Přepis není nastavený (chybí OPENAI_API_KEY v Railway).' });
    const force = String((req.query && req.query.force) || '') === '1';
    const text = await transcribeCall(req.params.id, { force });
    if (text == null) return res.status(404).json({ error: 'Hovor nemá nahrávku k přepisu.' });
    res.json({ ok: true, full_transcript: text });
  } catch (err) {
    res.status(500).json({ error: (err && err.message) || 'Přepis selhal' });
  }
});

// POST /api/voice/calls/backfill-locations?line=infolinka — dopočítá „místo" (lokalitu
// prádlomatu) u starších hovorů z uloženého (bezplatného) přepisu. Cheap AI shrnutí.
router.post('/calls/backfill-locations', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.voiceCall) return res.json({ ok: true, fixed: 0 });
    const where = { location: null };
    if (req.query.line !== undefined) {
      const line = normLine(req.query.line);
      if (line === 'infolinka') where.line = 'infolinka';
      else where.OR = [{ line: 'obchod' }, { line: null }];
    }
    const calls = await prisma.voiceCall.findMany({
      where, orderBy: { started_at: 'desc' }, take: Math.min(parseInt(req.query.limit, 10) || 60, 150),
      select: { id: true, transcript: true },
    });
    const agent = require('../services/voice/agent');
    let fixed = 0, checked = 0;
    for (const c of calls) {
      const tr = Array.isArray(c.transcript) ? c.transcript : [];
      if (!tr.some((t) => t && t.role === 'caller')) continue;
      checked++;
      try {
        const s = await agent.summarizeStructured(tr, { now: new Date() });
        if (s && s.location) { await prisma.voiceCall.update({ where: { id: c.id }, data: { location: s.location } }); fixed++; }
      } catch (e) { console.warn('[voice] backfill location', c.id, e.message); }
    }
    res.json({ ok: true, fixed, checked });
  } catch (err) { next(err); }
});

// ═══ KREDIT TELEFONNÍHO ČÍSLA (Infolinka) ════════════════════════════════════
// Operátor přiřadí číslu, které už volalo, kredit (výši volí sám). Při dalším
// hovoru z téhož čísla se kredit ukáže na jeho obrazovce. Změna i smazání jsou
// v tomtéž seznamu volajících čísel.

// GET /api/voice/phone-credits — všechny přiřazené kredity (pro správu).
// Vrací i to, odkud kredit vznikl a kdo ho zadal — kvůli zpětné kontrole
// ručně přidaných kreditů v Reklamacích praní. (Požadavek #161)
router.get('/phone-credits', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.phoneCredit) return res.json([]);
    const rows = await prisma.phoneCredit.findMany({ orderBy: { updated_at: 'desc' }, take: 500 });
    // Jména lidí jedním dotazem — model PhoneCredit nemá relaci na User, takže
    // se ID posbírají a dotáhnou najednou (žádné N+1).
    const userIds = [...new Set(
      rows.flatMap((r) => [r.created_by_user_id, r.updated_by_user_id]).filter((x) => x != null)
    )];
    const users = userIds.length
      ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, display_name: true, username: true } })
      : [];
    const jmeno = new Map(users.map((u) => [u.id, u.display_name || u.username]));
    res.json(rows.map((r) => ({
      phone: r.phone,
      phone_tail: r.phone_tail,
      amount: Number(r.amount),
      currency: r.currency,
      note: r.note || null,
      source: r.source || 'call',
      created_at: r.created_at,
      updated_at: r.updated_at,
      created_by: jmeno.get(r.created_by_user_id) || null,
      updated_by: jmeno.get(r.updated_by_user_id) || null,
    })));
  } catch (err) { next(err); }
});

// PUT /api/voice/phone-credits — vytvoří nebo změní kredit u čísla (upsert).
// Tělo: { phone, amount, currency?, note? }
router.put('/phone-credits', requireAuth, express.json(), async (req, res, next) => {
  try {
    if (!prisma.phoneCredit) return res.status(503).json({ error: 'Kredity nejsou dostupné.' });
    // Částku bereme i s desetinnou čárkou („150,5") — operátoři ji tak píšou.
    const amountIn = z.preprocess(
      (v) => (typeof v === 'string' ? Number(v.replace(',', '.').trim()) : v),
      z.number({ error: 'Zadej platnou částku.' }).refine(Number.isFinite, 'Zadej platnou částku.')
    );
    const schema = z.object({
      phone: z.string().min(6, 'Zadej telefonní číslo.'),
      amount: amountIn,
      currency: z.string().trim().min(1).max(8).optional(),
      note: z.string().max(2000).optional().nullable(),
      // Odkud kredit vznikl — ručně zadaný v Reklamacích, nebo z hovoru. (#161)
      source: z.enum(['call', 'manual']).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join(' ') });
    }
    const { phone, amount, currency, note, source } = parsed.data;
    const tail = phoneTail(phone);
    if (!tail) return res.status(400).json({ error: 'Telefonní číslo není platné.' });
    const userId = (req.user && req.user.id) || null;
    const data = {
      phone: e164(phone) || String(phone),
      amount,
      currency: (currency || 'CZK').toUpperCase(),
      note: note ? String(note).trim() : null,
      updated_by_user_id: userId,
    };
    // Zdroj se přepisuje jen tehdy, když ho volající pošle. Jinak by úprava
    // kreditu z tabulky hovorů přeznačila ručně zadaný kredit na 'call'. (#161)
    if (source) data.source = source;
    const row = await prisma.phoneCredit.upsert({
      where: { phone_tail: tail },
      update: data,
      create: Object.assign({ phone_tail: tail, source: source || 'call', created_by_user_id: userId }, data),
    });
    res.json({
      ok: true,
      credit: {
        phone: row.phone,
        phone_tail: row.phone_tail,
        amount: Number(row.amount),
        currency: row.currency,
        note: row.note || null,
        source: row.source || 'call',
        created_at: row.created_at,
        updated_at: row.updated_at,
      },
    });
  } catch (err) { next(err); }
});

// DELETE /api/voice/phone-credits/:phone — smaže kredit u čísla.
// Po smazání se u čísla nic nezobrazuje (jako by kredit nikdy nemělo).
router.delete('/phone-credits/:phone', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.phoneCredit) return res.status(503).json({ error: 'Kredity nejsou dostupné.' });
    const tail = phoneTail(req.params.phone);
    if (!tail) return res.status(400).json({ error: 'Telefonní číslo není platné.' });
    await prisma.phoneCredit.deleteMany({ where: { phone_tail: tail } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /api/voice/active?line=infolinka — hovory, které PRÁVĚ TEĎ běží (AI je na
// lince). Bere se živý stav z ConversationRelay WS. Operátor díky tomu vidí
// kredit volajícího ještě během hovoru, než se hovor uloží do záznamů.
router.get('/active', requireAuth, async (req, res, next) => {
  try {
    let live = null;
    try { live = require('../services/voice/relay-ws').calls; } catch (_) { live = null; }
    if (!live || typeof live.forEach !== 'function') return res.json([]);
    const wantLine = req.query.line !== undefined ? normLine(req.query.line) : null;
    const out = [];
    live.forEach((st, sid) => {
      if (!st || st.mode === 'outbound') return;
      const stLine = normLine(st.line);
      if (wantLine && stLine !== wantLine) return;
      out.push({
        call_sid: sid,
        line: stLine,
        from_number: st.from || '',
        to_number: st.to || '',
        started_at: st.startedAt || null,
      });
    });
    const credits = await creditMapFor(out.map((c) => c.from_number));
    out.forEach((c) => { c.credit = credits[phoneTail(c.from_number)] || null; });
    out.sort((a, b) => new Date(b.started_at || 0) - new Date(a.started_at || 0));
    res.json(out);
  } catch (err) { next(err); }
});

// POST /api/voice/sms-incoming — Twilio Messaging webhook: příchozí SMS na naše číslo.
// VEŘEJNÉ (volá Twilio). Uloží SMS do inbound_sms podle linky (dle volaného čísla).
router.post('/sms-incoming', form, async (req, res) => {
  try {
    const b = req.body || {};
    const from = b.From || '', to = b.To || '', body = b.Body || '', sid = b.MessageSid || b.SmsSid || null;
    if (from && to && prisma.inboundSms) {
      const line = await lineFromCalledNumber(to);
      try {
        await prisma.inboundSms.create({ data: { line, from_number: from, to_number: to, body: body || null, message_sid: sid } });
        console.log('[voice] příchozí SMS ' + line + ' od ' + from);
      } catch (e) {
        if (!/unique|duplicate/i.test(e.message || '')) console.warn('[voice] inbound sms uložení:', e.message);
      }
    }
  } catch (e) { console.warn('[voice] sms-incoming:', e.message); }
  res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<Response></Response>');
});

// GET /api/voice/sms-inbound?line=infolinka — přehled příchozích SMS (pro čtení v adminu).
router.get('/sms-inbound', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.inboundSms) return res.json({ items: [], unread: 0 });
    let where = undefined;
    if (req.query.line !== undefined) {
      const line = normLine(req.query.line);
      where = (line === 'infolinka') ? { line: 'infolinka' } : { OR: [{ line: 'obchod' }, { line: null }] };
    }
    const items = await prisma.inboundSms.findMany({ where, orderBy: { created_at: 'desc' }, take: Math.min(parseInt(req.query.limit, 10) || 100, 300) });
    const unread = items.filter((i) => !i.read_at).length;
    res.json({ items, unread });
  } catch (err) { next(err); }
});

// POST /api/voice/sms-inbound/read?line=infolinka — označí příchozí SMS jako přečtené.
router.post('/sms-inbound/read', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.inboundSms) return res.json({ ok: true });
    const where = { read_at: null };
    if (req.query.line !== undefined) {
      const line = normLine(req.query.line);
      if (line === 'infolinka') where.line = 'infolinka'; else where.OR = [{ line: 'obchod' }, { line: null }];
    }
    await prisma.inboundSms.updateMany({ where, data: { read_at: new Date() } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /api/voice/sms/form-log — přehled odeslaných SMS s odkazem na formulář (context=form_link).
router.get('/sms/form-log', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.smsLog) return res.json({ items: [], total: 0, sent: 0, delivered: 0, undelivered: 0, failed: 0 });
    // Nejdřív dotáhni aktuální stavy doručení z GoSMS (doručeno/nedoručeno) pro nedávné zprávy.
    try { const sms = require('../services/voice/sms'); if (sms.refreshSmsLogStatuses) await sms.refreshSmsLogStatuses(60); } catch (_) { /* neblokuj */ }
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const rows = await prisma.smsLog.findMany({
      where: { context: 'form_link' },
      orderBy: { created_at: 'desc' },
      take: limit,
      select: { id: true, to_number: true, status: true, delivered: true, error: true, created_at: true, status_checked_at: true },
    });
    const total = await prisma.smsLog.count({ where: { context: 'form_link' } });
    const delivered = rows.filter((r) => r.status === 'delivered').length;
    const undelivered = rows.filter((r) => r.status === 'undelivered').length;
    const failed = rows.filter((r) => r.status === 'failed').length;
    const sent = rows.length - failed; // odesláno = vše, co neselhalo při odeslání
    res.json({ items: rows, total, sent, delivered, undelivered, failed });
  } catch (err) {
    next(err);
  }
});

// GET /api/voice/operator-stats?line=infolinka&from&to — hodnocení operátorů.
// Agreguje pokusy o přepojení (VoiceCall.transfer_log) na živé lidi za období.
router.get('/operator-stats', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.voiceCall) return res.json({ operators: [], totals: {} });
    const where = { handoff: true };
    if (req.query.line !== undefined) {
      const line = normLine(req.query.line);
      if (line === 'infolinka') where.line = 'infolinka';
      else where.OR = [{ line: 'obchod' }, { line: null }];
    }
    if (req.query.from || req.query.to) {
      where.started_at = {};
      if (req.query.from) where.started_at.gte = new Date(String(req.query.from).slice(0, 10) + 'T00:00:00');
      if (req.query.to) where.started_at.lte = new Date(String(req.query.to).slice(0, 10) + 'T23:59:59');
    }
    const calls = await prisma.voiceCall.findMany({ where, select: { transfer_log: true, unhandled_person_ids: true }, take: 8000 });
    const tail = (p) => String(p || '').replace(/\D/g, '').slice(-9);
    const agg = {};
    const missedByPid = {}; // personId → počet hovorů, které nikdo ve službě nevyřídil
    calls.forEach((c) => {
      (Array.isArray(c.transfer_log) ? c.transfer_log : []).forEach((e) => {
        const key = tail(e.number); if (!key) return;
        const a = agg[key] || (agg[key] = { number: e.number, name: e.name || null, accepted: 0, unavailable: 0, declined: 0, failed: 0, talk_sec: 0, attempts: 0, missed: 0 });
        if (e.name && !a.name) a.name = e.name;
        a.attempts++;
        const s = String(e.status || '').toLowerCase();
        if (s === 'completed' || s === 'answered') { a.accepted++; a.talk_sec += parseInt(e.duration, 10) || 0; }
        else if (s === 'no-answer' || s === 'noanswer') { a.unavailable++; }
        else if (s === 'busy') { a.declined++; }
        else if (s === 'failed' || s === 'canceled') { a.failed++; }
      });
      (Array.isArray(c.unhandled_person_ids) ? c.unhandled_person_ids : []).forEach((pid) => {
        const id = parseInt(pid, 10); if (id) missedByPid[id] = (missedByPid[id] || 0) + 1;
      });
    });
    const rows = Object.keys(agg).map((k) => agg[k]);
    // Nevyřízené hovory (nikdo ve službě je nevzal) přiřaď lidem — přes Person podle telefonu.
    const missedPids = Object.keys(missedByPid).map((n) => parseInt(n, 10)).filter(Boolean);
    if (missedPids.length) {
      try {
        const mp = await prisma.person.findMany({ where: { id: { in: missedPids } }, select: { id: true, first_name: true, last_name: true, phone: true } });
        mp.forEach((p) => {
          const nm = [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || ('#' + p.id);
          const t = tail(p.phone);
          let row = t ? rows.find((r) => tail(r.number) === t) : null;
          if (!row) { row = { number: p.phone || nm, name: nm, accepted: 0, unavailable: 0, declined: 0, failed: 0, talk_sec: 0, attempts: 0, missed: 0 }; rows.push(row); }
          if (!row.name) row.name = nm;
          row.missed = (row.missed || 0) + (missedByPid[p.id] || 0);
        });
      } catch (e) { console.warn('[voice] operator-stats missed:', e.message); }
    }
    rows.forEach((r) => { if (r.missed == null) r.missed = 0; });
    // Doplň jména podle Person.phone tam, kde chybí.
    const missing = rows.filter((r) => !r.name);
    if (missing.length) {
      try {
        const people = await prisma.person.findMany({ where: { phone: { not: null } }, select: { first_name: true, last_name: true, phone: true } });
        const byTail = {}; people.forEach((p) => { const t = tail(p.phone); if (t) byTail[t] = [p.first_name, p.last_name].filter(Boolean).join(' ').trim(); });
        missing.forEach((r) => { const nm = byTail[tail(r.number)]; if (nm) r.name = nm; });
      } catch (_) { /* nevadí */ }
    }
    rows.forEach((r) => { if (!r.name) r.name = r.number; r.avg_sec = r.accepted ? Math.round(r.talk_sec / r.accepted) : 0; });
    rows.sort((x, y) => y.accepted - x.accepted || y.attempts - x.attempts);
    const totals = rows.reduce((t, r) => ({
      accepted: t.accepted + r.accepted, unavailable: t.unavailable + r.unavailable,
      declined: t.declined + r.declined, failed: t.failed + r.failed, talk_sec: t.talk_sec + r.talk_sec, attempts: t.attempts + r.attempts,
      missed: t.missed + (r.missed || 0),
    }), { accepted: 0, unavailable: 0, declined: 0, failed: 0, talk_sec: 0, attempts: 0, missed: 0 });
    res.json({ operators: rows, totals });
  } catch (err) { next(err); }
});

// ─── Nastavení příchozí recepční ───────────────────────────────────────────
router.get('/config', requireAuth, async (req, res, next) => {
  try {
    const get = settings ? settings.getSetting : null;
    const line = normLine(req.query.line);
    const inbound_prompt = get ? (await get(cfgKey(line, 'inbound_prompt'))) || '' : '';
    const inbound_greeting = get ? (await get(cfgKey(line, 'inbound_greeting'))) || '' : '';
    let notify_person_ids = get ? await get(cfgKey(line, 'notify_person_ids')) : [];
    if (typeof notify_person_ids === 'string') {
      try {
        notify_person_ids = JSON.parse(notify_person_ids);
      } catch (_) {
        notify_person_ids = notify_person_ids.split(',').map((s) => parseInt(s, 10)).filter(Boolean);
      }
    }
    // Operátoři linky (tým, který linku obsluhuje) — pole Person.id.
    let operator_ids = get ? await get(cfgKey(line, 'operator_ids')) : [];
    if (typeof operator_ids === 'string') { try { operator_ids = JSON.parse(operator_ids); } catch (_) { operator_ids = operator_ids.split(',').map((s) => parseInt(s, 10)).filter(Boolean); } }
    if (!Array.isArray(operator_ids)) operator_ids = [];
    // Rozpis směn: { "YYYY-MM-DD": { main: personId, backup: personId } }
    let shifts = get ? await get(cfgKey(line, 'shifts')) : {};
    if (typeof shifts === 'string') { try { shifts = JSON.parse(shifts); } catch (_) { shifts = {}; } }
    if (!shifts || typeof shifts !== 'object') shifts = {};
    // Přednostní osoba „v práci" + pracovní doba (v ní se volá jako první).
    const work_from = get ? (await get(cfgKey(line, 'work_from'))) || '' : '';
    const work_to = get ? (await get(cfgKey(line, 'work_to'))) || '' : '';
    let work_person_id = get ? await get(cfgKey(line, 'work_person_id')) : null;
    work_person_id = parseInt(work_person_id, 10) || null;
    const default_from = get ? (await get('voice.default_from')) || '' : '';
    const smsRaw = get ? await get('voice.sms_on_no_answer') : false;
    const sms_on_no_answer = smsRaw === true || smsRaw === 'true' || smsRaw === 1 || smsRaw === '1';
    const sms_text = get ? (await get('voice.sms_text')) || '' : '';
    // Brána SMS (provider + kanál/odesílatel), včetně readiness klíčů (bez tajných hodnot)
    let sms_gateway = { provider: 'twilio', gosms_channel: '', twilio_sms_from: '', gosms_ready: false, twilio_ready: false };
    try { sms_gateway = await require('../services/voice/sms').getSmsConfigView(); } catch (_) { /* fallback */ }
    // Přepojení na živého člověka (per linka)
    const trRaw = get ? await get(cfgKey(line, 'transfer_enabled')) : true;
    const transfer_enabled = trRaw === undefined || trRaw === null ? true : (trRaw === true || trRaw === 'true' || trRaw === 1 || trRaw === '1');
    const transfer_fallback_numbers = get ? (await get(cfgKey(line, 'transfer_fallback_numbers'))) || '' : '';
    const transfer_inbound_number = get ? (await get(cfgKey(line, 'transfer_inbound_number'))) || '' : '';
    const transfer_ring_timeout = get ? parseInt(await get(cfgKey(line, 'transfer_ring_timeout')), 10) || 20 : 20;
    const transfer_rounds = get ? parseInt(await get(cfgKey(line, 'transfer_rounds')), 10) || 2 : 2;
    // SMS s odkazem na formulář (posílá AI při hovoru přes GoSMS)
    const sms_form_text = get ? (await get(cfgKey(line, 'sms_form_text'))) || '' : '';
    const sms_form_link = get ? (await get(cfgKey(line, 'sms_form_link'))) || '' : '';
    // Volané číslo mapované na tuto linku (z voice.line_numbers) — pro UI Infolinky.
    let line_number = '';
    try {
      let map = get ? await get('voice.line_numbers') : null;
      if (typeof map === 'string') { try { map = JSON.parse(map); } catch (_) { map = null; } }
      if (map && typeof map === 'object') {
        for (const k of Object.keys(map)) { if (normLine(map[k]) === line) { line_number = k; break; } }
      }
    } catch (_) { /* ignore */ }
    const tts_voice = get ? (await get(cfgKey(line, 'tts_voice'))) || (line === 'infolinka' ? 'default' : 'female') : 'default';
    res.json({ line, line_number, tts_voice, inbound_prompt, inbound_greeting, notify_person_ids: notify_person_ids || [], operator_ids, shifts, work_from, work_to, work_person_id, default_from, sms_on_no_answer, sms_text, sms_gateway,
      transfer_enabled, transfer_fallback_numbers, transfer_inbound_number, transfer_ring_timeout, transfer_rounds,
      sms_form_text, sms_form_link });
  } catch (err) {
    next(err);
  }
});

router.put('/config', requireAuth, express.json(), async (req, res, next) => {
  try {
    if (!settings) return res.status(500).json({ error: 'settings nedostupné' });
    const { inbound_prompt, notify_person_ids, default_from } = req.body || {};
    const uid = req.user && req.user.id;
    const line = normLine(req.query.line);
    if (inbound_prompt !== undefined)
      await settings.setSetting(cfgKey(line, 'inbound_prompt'), String(inbound_prompt || ''), { type: 'string', userId: uid });
    if (req.body.tts_voice !== undefined)
      await settings.setSetting(cfgKey(line, 'tts_voice'), ['male', 'female'].includes(req.body.tts_voice) ? req.body.tts_voice : 'default', { type: 'string', userId: uid });
    if (req.body.inbound_greeting !== undefined)
      await settings.setSetting(cfgKey(line, 'inbound_greeting'), String(req.body.inbound_greeting || ''), { type: 'string', userId: uid });
    if (notify_person_ids !== undefined) {
      const arr = (Array.isArray(notify_person_ids) ? notify_person_ids : [])
        .map((x) => parseInt(x, 10))
        .filter(Boolean);
      await settings.setSetting(cfgKey(line, 'notify_person_ids'), arr, { type: 'json', userId: uid });
    }
    if (req.body.operator_ids !== undefined) {
      const arr = (Array.isArray(req.body.operator_ids) ? req.body.operator_ids : [])
        .map((x) => parseInt(x, 10)).filter(Boolean);
      await settings.setSetting(cfgKey(line, 'operator_ids'), arr, { type: 'json', userId: uid });
    }
    if (req.body.shifts !== undefined) {
      const s = (req.body.shifts && typeof req.body.shifts === 'object' && !Array.isArray(req.body.shifts)) ? req.body.shifts : {};
      await settings.setSetting(cfgKey(line, 'shifts'), s, { type: 'json', userId: uid });
    }
    if (req.body.work_from !== undefined)
      await settings.setSetting(cfgKey(line, 'work_from'), String(req.body.work_from || '').trim(), { type: 'string', userId: uid });
    if (req.body.work_to !== undefined)
      await settings.setSetting(cfgKey(line, 'work_to'), String(req.body.work_to || '').trim(), { type: 'string', userId: uid });
    if (req.body.work_person_id !== undefined)
      await settings.setSetting(cfgKey(line, 'work_person_id'), parseInt(req.body.work_person_id, 10) || null, { type: 'json', userId: uid });
    // Telefonní číslo linky → mapa voice.line_numbers (číslo → linka). Prázdné = zruš mapování linky.
    if (req.body.line_number !== undefined) {
      let map = await settings.getSetting('voice.line_numbers');
      if (typeof map === 'string') { try { map = JSON.parse(map); } catch (_) { map = null; } }
      if (!map || typeof map !== 'object') map = {};
      // odeber staré číslo(a) této linky
      for (const k of Object.keys(map)) { if (normLine(map[k]) === line) delete map[k]; }
      const num = e164(String(req.body.line_number || '').trim());
      if (num) map[num] = line;
      await settings.setSetting('voice.line_numbers', map, { type: 'json', userId: uid });
    }
    if (default_from !== undefined)
      await settings.setSetting('voice.default_from', String(default_from || ''), { type: 'string', userId: uid });
    const { sms_on_no_answer, sms_text } = req.body || {};
    if (sms_on_no_answer !== undefined)
      await settings.setSetting('voice.sms_on_no_answer', !!sms_on_no_answer, { type: 'boolean', userId: uid });
    if (sms_text !== undefined)
      await settings.setSetting('voice.sms_text', String(sms_text || ''), { type: 'string', userId: uid });
    // Brána SMS — jen NEtajné hodnoty (provider, kanál, odesílatel). Klíče zůstávají v env.
    const { sms_provider, gosms_channel, twilio_sms_from } = req.body || {};
    if (sms_provider !== undefined) {
      const p = String(sms_provider || '').toLowerCase() === 'gosms' ? 'gosms' : 'twilio';
      await settings.setSetting('voice.sms_provider', p, { type: 'string', userId: uid });
    }
    if (gosms_channel !== undefined)
      await settings.setSetting('voice.gosms_channel', String(gosms_channel || '').trim(), { type: 'string', userId: uid });
    if (twilio_sms_from !== undefined)
      await settings.setSetting('voice.twilio_sms_from', String(twilio_sms_from || '').trim(), { type: 'string', userId: uid });
    // Přepojení na živého člověka (per linka)
    const { transfer_enabled, transfer_fallback_numbers, transfer_inbound_number, transfer_ring_timeout } = req.body || {};
    if (transfer_enabled !== undefined)
      await settings.setSetting(cfgKey(line, 'transfer_enabled'), !!transfer_enabled, { type: 'boolean', userId: uid });
    if (transfer_fallback_numbers !== undefined)
      await settings.setSetting(cfgKey(line, 'transfer_fallback_numbers'), String(transfer_fallback_numbers || '').trim(), { type: 'string', userId: uid });
    if (transfer_inbound_number !== undefined)
      await settings.setSetting(cfgKey(line, 'transfer_inbound_number'), String(transfer_inbound_number || '').trim(), { type: 'string', userId: uid });
    if (transfer_ring_timeout !== undefined)
      await settings.setSetting(cfgKey(line, 'transfer_ring_timeout'), String(parseInt(transfer_ring_timeout, 10) || 20), { type: 'string', userId: uid });
    if (req.body.transfer_rounds !== undefined)
      await settings.setSetting(cfgKey(line, 'transfer_rounds'), String(parseInt(req.body.transfer_rounds, 10) || 2), { type: 'string', userId: uid });
    // SMS s odkazem na formulář (posílá AI během hovoru přes GoSMS)
    if (req.body.sms_form_text !== undefined)
      await settings.setSetting(cfgKey(line, 'sms_form_text'), String(req.body.sms_form_text || '').trim(), { type: 'string', userId: uid });
    if (req.body.sms_form_link !== undefined)
      await settings.setSetting(cfgKey(line, 'sms_form_link'), String(req.body.sms_form_link || '').trim(), { type: 'string', userId: uid });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ─── Šablony / snapshoty konfigurace linky ─────────────────────────────────
// Uloží kompletní nastavení recepční (úvod, scénář, přepojení, SMS) + znalostní
// podklady do pojmenovaného snapshotu, ze kterého lze kdykoli obnovit.
const SNAPSHOT_KEYS = [
  'inbound_greeting', 'inbound_prompt', 'notify_person_ids',
  'transfer_enabled', 'transfer_fallback_numbers', 'transfer_inbound_number', 'transfer_ring_timeout', 'transfer_rounds',
  'sms_form_text', 'sms_form_link',
];
// Klíč AppSettingu se znalostními podklady dané linky (scope 'inbound:<line>').
function knowledgeKey(line) {
  try { return require('../services/compounder/ai-context').docsSettingKey('inbound:' + normLine(line)); }
  catch (_) { return 'voice.inbound_docs.' + normLine(line); }
}
async function readKnowledgeDocs(line) {
  const get = settings ? settings.getSetting : null;
  if (!get) return [];
  let docs = await get(knowledgeKey(line));
  if (typeof docs === 'string') { try { docs = JSON.parse(docs); } catch (_) { docs = []; } }
  return Array.isArray(docs) ? docs : [];
}
function snapshotListKey(line) { return cfgKey(line, 'config_snapshots'); }
async function readSnapshots(line) {
  const get = settings ? settings.getSetting : null;
  if (!get) return [];
  let arr = await get(snapshotListKey(line));
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch (_) { arr = []; } }
  return Array.isArray(arr) ? arr : [];
}
async function writeSnapshots(line, arr, uid) {
  await settings.setSetting(snapshotListKey(line), arr, { type: 'json', userId: uid });
}
// Metadata bez objemných dat (text podkladů) — pro seznam v UI.
function snapshotMeta(s) {
  const docs = Array.isArray(s.knowledge) ? s.knowledge : [];
  const chars = docs.reduce((a, d) => a + ((d && d.text) ? d.text.length : 0), 0);
  return { id: s.id, name: s.name, at: s.at, by: s.by || null, fileCount: docs.length, charCount: chars };
}

// GET /api/voice/config/snapshots?line=infolinka — seznam uložených šablon.
router.get('/config/snapshots', requireAuth, async (req, res, next) => {
  try {
    const line = normLine(req.query.line);
    const list = await readSnapshots(line);
    res.json({ items: list.map(snapshotMeta) });
  } catch (err) { next(err); }
});

// POST /api/voice/config/snapshots?line=infolinka { name } — uloží aktuální stav.
router.post('/config/snapshots', requireAuth, express.json(), async (req, res, next) => {
  try {
    if (!settings) return res.status(500).json({ error: 'settings nedostupné' });
    const line = normLine(req.query.line);
    const uid = req.user && req.user.id;
    const name = String((req.body && req.body.name) || '').trim() || ('Šablona ' + new Date().toLocaleString('cs-CZ'));
    const get = settings.getSetting;
    const config = {};
    for (const k of SNAPSHOT_KEYS) { config[k] = await get(cfgKey(line, k)); }
    const knowledge = await readKnowledgeDocs(line);
    const snap = {
      id: 'snap_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name, at: new Date().toISOString(),
      by: (req.user && (req.user.displayName || req.user.username)) || null,
      config, knowledge,
    };
    const list = await readSnapshots(line);
    list.unshift(snap);
    // Rozumný strop, ať AppSetting nebobtná (podklady mohou být velké).
    while (list.length > 20) list.pop();
    await writeSnapshots(line, list, uid);
    res.json({ ok: true, snapshot: snapshotMeta(snap), items: list.map(snapshotMeta) });
  } catch (err) { next(err); }
});

// POST /api/voice/config/snapshots/:id/restore?line=infolinka — obnoví ze šablony.
router.post('/config/snapshots/:id/restore', requireAuth, express.json(), async (req, res, next) => {
  try {
    if (!settings) return res.status(500).json({ error: 'settings nedostupné' });
    const line = normLine(req.query.line);
    const uid = req.user && req.user.id;
    const list = await readSnapshots(line);
    const snap = list.find((s) => s.id === req.params.id);
    if (!snap) return res.status(404).json({ error: 'Šablona nenalezena' });
    // Obnov config klíče
    const cfg = snap.config || {};
    for (const k of SNAPSHOT_KEYS) {
      if (!(k in cfg)) continue;
      const v = cfg[k];
      if (k === 'notify_person_ids') {
        const arr = Array.isArray(v) ? v : (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch (_) { return []; } })() : []);
        await settings.setSetting(cfgKey(line, k), arr, { type: 'json', userId: uid });
      } else if (k === 'transfer_enabled') {
        await settings.setSetting(cfgKey(line, k), (v === true || v === 'true' || v === 1 || v === '1'), { type: 'boolean', userId: uid });
      } else {
        await settings.setSetting(cfgKey(line, k), String(v == null ? '' : v), { type: 'string', userId: uid });
      }
    }
    // Obnov znalostní podklady (kompletně přepíše aktuální — včetně textů)
    const docs = Array.isArray(snap.knowledge) ? snap.knowledge : [];
    await settings.setSetting(knowledgeKey(line), docs, { type: 'json', userId: uid });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// DELETE /api/voice/config/snapshots/:id?line=infolinka — smaže šablonu.
router.delete('/config/snapshots/:id', requireAuth, async (req, res, next) => {
  try {
    if (!settings) return res.status(500).json({ error: 'settings nedostupné' });
    const line = normLine(req.query.line);
    const uid = req.user && req.user.id;
    let list = await readSnapshots(line);
    const before = list.length;
    list = list.filter((s) => s.id !== req.params.id);
    if (list.length === before) return res.status(404).json({ error: 'Šablona nenalezena' });
    await writeSnapshots(line, list, uid);
    res.json({ ok: true, items: list.map(snapshotMeta) });
  } catch (err) { next(err); }
});

// POST /api/voice/shifts/notify — rozešle e-mailem rozpis směn všem operátorům v plánu (14 dní).
router.post('/shifts/notify', requireAuth, express.json(), async (req, res, next) => {
  try {
    const line = normLine(req.query.line);
    const get = settings ? settings.getSetting : null;
    let shifts = get ? await get(cfgKey(line, 'shifts')) : {};
    if (typeof shifts === 'string') { try { shifts = JSON.parse(shifts); } catch (_) { shifts = {}; } }
    if (!shifts || typeof shifts !== 'object') shifts = {};
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const dn = ['Ne', 'Po', 'Út', 'St', 'Čt', 'Pá', 'So'];
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const days = [];
    for (let i = 0; i < 14; i++) {
      const d = new Date(today.getTime() + i * 86400000);
      const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      if (shifts[key]) days.push({ d, sh: shifts[key] });
    }
    const ids = new Set();
    days.forEach((x) => { [x.sh.main, x.sh.backup, x.sh.wperson].forEach((p) => { const id = parseInt(p, 10); if (id) ids.add(id); }); });
    const people = ids.size ? await prisma.person.findMany({ where: { id: { in: Array.from(ids) } }, select: { id: true, first_name: true, last_name: true, email: true } }) : [];
    const pmap = {}; people.forEach((p) => { pmap[p.id] = { name: [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || ('#' + p.id), email: (p.email || '').trim() }; });
    const nm = (id) => { const p = pmap[parseInt(id, 10)]; return p ? p.name : '—'; };
    const rowsHtml = days.map((x) => {
      const d = x.d, sh = x.sh;
      const dl = dn[d.getDay()] + ' ' + d.getDate() + '.' + (d.getMonth() + 1) + '.';
      const work = sh.wperson ? (nm(sh.wperson) + (sh.wfrom && sh.wto ? (' (' + sh.wfrom + '–' + sh.wto + ')') : '')) : '—';
      return '<tr><td>' + esc(dl) + '</td><td>' + esc(work) + '</td><td>' + esc(nm(sh.main)) + '</td><td>' + esc(nm(sh.backup)) + '</td></tr>';
    }).join('');
    const { sendMail } = require('../services/email');
    // Kdo rozpis připravil/odeslal (přihlášený uživatel) — pro atribuci a reply-to.
    const senderName = (req.user && (req.user.displayName || req.user.username)) || 'Best Series';
    let fromUpn = null;
    try {
      // 1) navázaná osoba (User.person), 2) osoba přes user_id, 3) přihlašovací jméno je-li e-mail
      const per = (req.user && req.user.person) || null;
      if (per) fromUpn = (per.work_email || per.email || '').trim() || null;
      if (!fromUpn) {
        const pp = await prisma.person.findFirst({ where: { user_id: req.user && req.user.id }, select: { email: true } });
        if (pp) fromUpn = (pp.work_email || pp.email || '').trim() || null;
      }
      if (!fromUpn && req.user && /@/.test(String(req.user.username || ''))) fromUpn = String(req.user.username).trim();
    } catch (_) { /* fallback níže */ }
    const bodyHtml = '<p>Ahoj, tady je aktuální rozpis směn na Infolince (14 dní dopředu). Prosím počítej se svými směnami.</p>'
      + '<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:14px;">'
      + '<tr><th>Den</th><th>V práci (přednostní)</th><th>Hlavní</th><th>Záložní</th></tr>' + rowsHtml + '</table>'
      + '<p style="color:#8a8a92;font-size:12px;margin-top:14px;">Rozpis připravil: ' + esc(senderName) + '. V případě dotazů odpovězte na tento e-mail.</p>';
    // Kandidáti na odesílatele v pořadí: 1) schránka přihlášeného (kdo uložil),
    // 2) sdílená Best Series schránka INFOLINKA_MAIL_FROM, 3) SMTP_FROM.
    // Zkoušíme je po sobě — když první selže (např. 403 z AppOnly AccessPolicy),
    // automaticky se zkusí další. Reply-to vždy na autora rozpisu.
    // Rozpis má chodit z Best Series (infolinka@) — je autorizovaná. Compounder je až
    // úplně poslední záchrana, aby zpráva odešla i kdyby infolinka@ selhala.
    const infolinkaFrom = (process.env.INFOLINKA_MAIL_FROM || 'infolinka@bestseries.cz').trim();
    const candidates = [];
    [infolinkaFrom, fromUpn, process.env.COMPOUNDER_MAIL_FROM, process.env.SMTP_FROM].forEach((c) => {
      const v = (c || '').trim(); if (v && candidates.indexOf(v) < 0) candidates.push(v);
    });
    const replyTo = fromUpn || infolinkaFrom || candidates[0] || undefined;
    const recipients = []; const failed = []; const missingEmail = [];
    let lastError = null; let usedFrom = null;
    for (const p of people) {
      if (!p.email) { missingEmail.push(pmap[p.id].name); continue; }
      let sentOne = false;
      for (const cand of (candidates.length ? candidates : [undefined])) {
        try {
          const r = await sendMail({ to: p.email, from: cand, fromName: 'Best Series', replyTo, brand: 'bestseries', subject: 'Rozpis směn na Infolince', rawHtml: bodyHtml });
          if (r && r.sent) { sentOne = true; usedFrom = cand; break; }
          lastError = (r && (r.error || r.skipped)) || 'neodesláno';
        } catch (e) { lastError = e.message; console.warn('[voice] shift email', p.email, cand, e.message); }
      }
      if (sentOne) recipients.push(p.email); else failed.push(p.email);
    }
    res.json({ ok: recipients.length > 0, sent: recipients.length, recipients, failed, missingEmail, from: usedFrom || candidates[0] || null, error: recipients.length ? undefined : ('E-mail se nepodařilo odeslat' + (lastError ? (': ' + lastError) : '') + '. Zkontroluj, že infolinka@bestseries.cz je v autorizované skupině (HolyOS Senders) a že se změna propsala (může trvat ~30–60 min).') });
  } catch (err) { next(err); }
});

// POST /api/voice/sms — ruční / testovací odeslání SMS (přes VOICE_SMS_FROM)
router.post('/sms', requireAuth, express.json(), async (req, res) => {
  try {
    const { to, body } = req.body || {};
    if (!to || !String(to).trim()) return res.status(400).json({ error: 'Chybí telefonní číslo' });
    if (!body || !String(body).trim()) return res.status(400).json({ error: 'Chybí text zprávy' });
    const sms = require('../services/voice/sms');
    const sid = await sms.sendSms(String(to).trim(), String(body), { context: 'manual' });
    res.json({ ok: true, sid });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET /api/voice/sms-log — jednotný přehled odeslaných SMS + stav doručení.
// ?refresh=1 → nejdřív dotáhne aktuální stavy z GoSMS (u nedokončených).
router.get('/sms-log', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.smsLog) return res.json({ rows: [] });
    if (req.query.refresh === '1') {
      try { await require('../services/voice/sms').refreshSmsLogStatuses(60); } catch (_) { /* nevadí */ }
    }
    const limit = Math.min(parseInt(req.query.limit, 10) || 150, 400);
    const rows = await prisma.smsLog.findMany({ orderBy: { created_at: 'desc' }, take: limit });
    // Otevření odkazu (proxy „přečteno") u specialistních SMS podle leadu.
    const leadIds = Array.from(new Set(rows.filter((r) => r.lead_id).map((r) => r.lead_id)));
    const leadMap = {};
    if (leadIds.length && prisma.compounderLead) {
      const leads = await prisma.compounderLead.findMany({
        where: { id: { in: leadIds } },
        select: { id: true, name: true, ai_specialist_opened_at: true },
      });
      leads.forEach((l) => { leadMap[l.id] = l; });
    }
    const out = rows.map((r) => {
      const l = r.lead_id ? leadMap[r.lead_id] : null;
      return {
        id: r.id, provider: r.provider, to: r.to_number, body: r.body, context: r.context,
        status: r.status, delivered: r.delivered, error: r.error, created_at: r.created_at,
        lead_id: r.lead_id, name: l ? l.name : null,
        opened: l ? !!l.ai_specialist_opened_at : null,
        opened_at: l ? l.ai_specialist_opened_at : null,
      };
    });
    res.json({ rows: out });
  } catch (err) { next(err); }
});

// ─── Odchozí kampaně ────────────────────────────────────────────────────────
router.get('/campaigns', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.voiceCampaign) return res.json([]);
    const camps = await prisma.voiceCampaign.findMany({ orderBy: { created_at: 'desc' }, take: 100 });
    const withCounts = await Promise.all(
      camps.map(async (c) => {
        const grp = await prisma.voiceCampaignTarget.groupBy({
          by: ['status'],
          where: { campaign_id: c.id },
          _count: { _all: true },
        });
        const counts = {};
        grp.forEach((g) => (counts[g.status] = g._count._all));
        return { ...c, counts };
      })
    );
    res.json(withCounts);
  } catch (err) {
    next(err);
  }
});

router.post('/campaigns', requireAuth, express.json(), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'Chybí název kampaně' });
    const camp = await prisma.voiceCampaign.create({
      data: {
        name: String(b.name).trim(),
        script: b.script ? String(b.script) : null,
        from_number: b.from_number ? String(b.from_number).replace(/[\s\-()]/g, '') : null,
        max_attempts: parseInt(b.max_attempts, 10) || 1,
        call_from: b.call_from || null,
        call_to: b.call_to || null,
        transfer_enabled: b.transfer_enabled === undefined ? true : !!b.transfer_enabled,
        transfer_fallback_numbers: b.transfer_fallback_numbers ? String(b.transfer_fallback_numbers).trim() : null,
        transfer_ring_timeout: b.transfer_ring_timeout != null ? (parseInt(b.transfer_ring_timeout, 10) || null) : null,
        created_by_user_id: req.user && req.user.id,
        status: 'draft',
      },
    });
    res.status(201).json(camp);
  } catch (err) {
    next(err);
  }
});

// Úprava kampaně (scénář, název, číslo, časové okno)
router.put('/campaigns/:id', requireAuth, express.json(), async (req, res, next) => {
  try {
    const b = req.body || {};
    const data = {};
    if (b.name !== undefined) data.name = String(b.name);
    if (b.script !== undefined) data.script = b.script ? String(b.script) : null;
    if (b.greeting !== undefined) data.greeting = b.greeting ? String(b.greeting) : null;
    if (b.from_number !== undefined) data.from_number = b.from_number ? String(b.from_number).replace(/[\s\-()]/g, '') : null;
    if (b.call_from !== undefined) data.call_from = b.call_from || null;
    if (b.call_to !== undefined) data.call_to = b.call_to || null;
    if (b.transfer_enabled !== undefined) data.transfer_enabled = !!b.transfer_enabled;
    if (b.transfer_fallback_numbers !== undefined) data.transfer_fallback_numbers = b.transfer_fallback_numbers ? String(b.transfer_fallback_numbers).trim() : null;
    if (b.transfer_ring_timeout !== undefined) data.transfer_ring_timeout = b.transfer_ring_timeout != null && b.transfer_ring_timeout !== '' ? (parseInt(b.transfer_ring_timeout, 10) || null) : null;
    const camp = await prisma.voiceCampaign.update({ where: { id: req.params.id }, data });
    res.json(camp);
  } catch (err) {
    next(err);
  }
});

router.get('/campaigns/:id', requireAuth, async (req, res, next) => {
  try {
    const camp = await prisma.voiceCampaign.findUnique({
      where: { id: req.params.id },
      include: { targets: { orderBy: { created_at: 'asc' } } },
    });
    if (!camp) return res.status(404).json({ error: 'Kampaň nenalezena' });

    // Doplň k cílům info o hovoru (kdy voláno, délka, nahrávka)
    const callIds = camp.targets.map((t) => t.voice_call_id).filter(Boolean);
    const callMap = {};
    if (callIds.length && prisma.voiceCall) {
      const cs = await prisma.voiceCall.findMany({
        where: { id: { in: callIds } },
        select: { id: true, started_at: true, duration_sec: true, audio_url: true },
      });
      cs.forEach((c) => (callMap[c.id] = c));
    }
    camp.targets = camp.targets.map((t) => ({
      ...t,
      call: t.voice_call_id && callMap[t.voice_call_id]
        ? {
            id: t.voice_call_id,
            started_at: callMap[t.voice_call_id].started_at,
            duration_sec: callMap[t.voice_call_id].duration_sec,
            has_audio: !!callMap[t.voice_call_id].audio_url,
          }
        : null,
    }));
    res.json(camp);
  } catch (err) {
    next(err);
  }
});

// Přidání cílů: body { targets: [{name, phone}] } NEBO { raw: "Jméno; +420...\n..." }
router.post('/campaigns/:id/targets', requireAuth, express.json(), async (req, res, next) => {
  try {
    const camp = await prisma.voiceCampaign.findUnique({ where: { id: req.params.id } });
    if (!camp) return res.status(404).json({ error: 'Kampaň nenalezena' });

    let items = Array.isArray(req.body && req.body.targets) ? req.body.targets : [];
    if ((!items || !items.length) && req.body && req.body.raw) {
      items = String(req.body.raw)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const parts = line.split(/[;,\t]/).map((s) => s.trim());
          // formát: "Jméno; +420..." nebo jen "+420..."
          if (parts.length >= 2) return { name: parts[0], phone: parts[1] };
          return { name: null, phone: parts[0] };
        });
    }

    const clean = items
      .map((i) => ({ name: i.name ? String(i.name).slice(0, 255) : null, phone: String(i.phone || '').replace(/[\s\-()]/g, '') }))
      .filter((i) => /^\+?\d{6,}$/.test(i.phone));

    if (!clean.length) return res.status(400).json({ error: 'Žádná platná telefonní čísla' });

    const batch = camp.current_batch || 1;
    await prisma.voiceCampaignTarget.createMany({
      data: clean.map((i) => ({ campaign_id: camp.id, name: i.name, phone: i.phone, status: 'pending', batch_no: batch })),
    });
    res.status(201).json({ added: clean.length, batch });
  } catch (err) {
    next(err);
  }
});

// Uzavře aktuální seznam (kolo) a založí nový — kampaň běží dál, staré kolo
// zůstává kvůli statistikám. Nové leady půjdou do nového kola.
router.post('/campaigns/:id/new-batch', requireAuth, async (req, res, next) => {
  try {
    const camp = await prisma.voiceCampaign.findUnique({ where: { id: req.params.id }, select: { current_batch: true } });
    if (!camp) return res.status(404).json({ error: 'Kampaň nenalezena' });
    const next = (camp.current_batch || 1) + 1;
    const updated = await prisma.voiceCampaign.update({ where: { id: req.params.id }, data: { current_batch: next } });
    res.json({ ok: true, current_batch: next, campaign: updated });
  } catch (err) { next(err); }
});

router.post('/campaigns/:id/start', requireAuth, async (req, res, next) => {
  try {
    const camp = await prisma.voiceCampaign.update({ where: { id: req.params.id }, data: { status: 'running' } });
    res.json(camp);
  } catch (err) {
    next(err);
  }
});

router.post('/campaigns/:id/pause', requireAuth, async (req, res, next) => {
  try {
    const camp = await prisma.voiceCampaign.update({ where: { id: req.params.id }, data: { status: 'paused' } });
    res.json(camp);
  } catch (err) {
    next(err);
  }
});

// Volat znovu konkrétní cíl — vrátí ho na pending a rozjede kampaň
router.post('/campaigns/:id/targets/:tid/retry', requireAuth, async (req, res, next) => {
  try {
    const t = await prisma.voiceCampaignTarget.update({
      where: { id: req.params.tid },
      data: { status: 'pending', result_summary: null },
    });
    await prisma.voiceCampaign
      .update({ where: { id: req.params.id }, data: { status: 'running' } })
      .catch(() => {});
    res.json({ ok: true, target: t });
  } catch (err) {
    next(err);
  }
});

// Archivace sady (kvůli statistikám ji necháme, jen ji v UI sbalíme dolů).
router.post('/campaigns/:id/archive', requireAuth, async (req, res, next) => {
  try {
    const camp = await prisma.voiceCampaign.update({ where: { id: req.params.id }, data: { status: 'archived' } });
    res.json(camp);
  } catch (err) { next(err); }
});
router.post('/campaigns/:id/unarchive', requireAuth, async (req, res, next) => {
  try {
    const camp = await prisma.voiceCampaign.update({ where: { id: req.params.id }, data: { status: 'paused' } });
    res.json(camp);
  } catch (err) { next(err); }
});

// Statistika kampaně: celkem + rozpad po kolech (seznamech). Trychtýř dovolání
// + čas hovorů + SMS + výsledky (schůzka/volat/nezájem dle stavu kontaktů).
router.get('/campaigns/:id/stats', requireAuth, async (req, res, next) => {
  try {
    const id = req.params.id;
    const camp = await prisma.voiceCampaign.findUnique({ where: { id }, select: { current_batch: true } });
    const targets = await prisma.voiceCampaignTarget.findMany({
      where: { campaign_id: id },
      select: { status: true, sms_sent: true, phone: true, voice_call_id: true, batch_no: true },
    });
    // Délky hovorů (jeden dotaz).
    const callMap = {};
    const callIds = targets.map((t) => t.voice_call_id).filter(Boolean);
    if (callIds.length && prisma.voiceCall) {
      const calls = await prisma.voiceCall.findMany({ where: { id: { in: callIds } }, select: { id: true, duration_sec: true, audio_url: true, started_at: true, ended_at: true } });
      calls.forEach((c) => { callMap[c.id] = c; });
    }
    // Stavy spárovaných kontaktů (jeden dotaz) → mapa podle posledních 9 číslic.
    const leadByTail = {};
    try {
      if (prisma.compounderLead) {
        const leads = await prisma.compounderLead.findMany({
          where: { status: { in: ['schuzka', 'schuzka_online', 'volat_pristi', 'nezajem'] } },
          select: { phone: true, status: true }, take: 8000,
        });
        leads.forEach((l) => { const tl = String(l.phone || '').replace(/\D/g, '').slice(-9); if (tl.length >= 6) leadByTail[tl] = l.status; });
      }
    } catch (_) { /* best-effort */ }

    const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
    function computeStats(list) {
      const total = list.length;
      const by = {};
      list.forEach((t) => { by[t.status] = (by[t.status] || 0) + 1; });
      const reached = by.done || 0, noAnswer = by.no_answer || 0, failed = by.failed || 0, pending = by.pending || 0;
      const inProgress = (by.calling || 0) + (by.ringing || 0) + (by.in_progress || 0);
      const attempted = total - pending;
      const smsSent = list.filter((t) => t.sms_sent).length;
      let totalSec = 0, withAudio = 0, durs = [];
      let minStart = null, maxEnd = null;
      list.forEach((t) => { const c = t.voice_call_id && callMap[t.voice_call_id]; if (c) {
        totalSec += (c.duration_sec || 0); if (c.audio_url) withAudio++; if (c.duration_sec) durs.push(c.duration_sec);
        const st = c.started_at ? new Date(c.started_at).getTime() : null;
        const en = c.ended_at ? new Date(c.ended_at).getTime() : (st && c.duration_sec ? st + c.duration_sec * 1000 : st);
        if (st && (minStart === null || st < minStart)) minStart = st;
        if (en && (maxEnd === null || en > maxEnd)) maxEnd = en;
      } });
      const avgSec = durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : 0;
      const spanSec = (minStart !== null && maxEnd !== null && maxEnd > minStart) ? Math.round((maxEnd - minStart) / 1000) : 0;
      let meeting = 0, callback = 0, nointerest = 0;
      list.forEach((t) => {
        const tl = String(t.phone || '').replace(/\D/g, '').slice(-9);
        const st = leadByTail[tl]; if (!st) return;
        if (st === 'nezajem') nointerest++; else if (st === 'volat_pristi') callback++; else meeting++;
      });
      return { total, attempted, reached, noAnswer, failed, pending, inProgress, smsSent, totalSec, avgSec, spanSec, withAudio, meeting, callback, nointerest, rates: { reachedOfAttempted: pct(reached, attempted), reachedOfTotal: pct(reached, total) } };
    }

    // Rozpad po kolech.
    const byBatch = {};
    targets.forEach((t) => { const b = t.batch_no || 1; (byBatch[b] = byBatch[b] || []).push(t); });
    const batches = Object.keys(byBatch).map((b) => Object.assign({ batch_no: parseInt(b, 10) }, computeStats(byBatch[b])))
      .sort((a, b) => b.batch_no - a.batch_no);

    res.json(Object.assign({ ok: true, current_batch: (camp && camp.current_batch) || 1, batches }, computeStats(targets)));
  } catch (err) { next(err); }
});

// Dohledá u dovolaných hovorů chybějící nahrávky přímo z Twilia (podle CallSid).
// Řeší starší hovory, u kterých se URL nahrávky kdysi neuložila.
router.post('/campaigns/:id/backfill-recordings', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.voiceCall || !prisma.voiceCampaignTarget) return res.json({ ok: true, fixed: 0 });
    const targets = await prisma.voiceCampaignTarget.findMany({ where: { campaign_id: req.params.id }, select: { voice_call_id: true } });
    const ids = targets.map((t) => t.voice_call_id).filter(Boolean);
    if (!ids.length) return res.json({ ok: true, fixed: 0 });
    const calls = await prisma.voiceCall.findMany({
      where: { id: { in: ids }, audio_url: null },
      select: { id: true, twilio_call_sid: true },
    });
    if (!calls.length) return res.json({ ok: true, fixed: 0 });
    const c = require('../services/voice/outbound').client();
    if (!c) return res.status(500).json({ error: 'Twilio není nakonfigurováno' });
    let fixed = 0;
    for (const call of calls) {
      if (!call.twilio_call_sid || String(call.twilio_call_sid).startsWith('local-')) continue;
      try {
        const recs = await c.recordings.list({ callSid: call.twilio_call_sid, limit: 1 });
        if (recs && recs.length) {
          const uri = String(recs[0].uri || '').replace(/\.json$/, '');
          const url = 'https://api.twilio.com' + uri; // ensureLocalRecording doplní .mp3
          await prisma.voiceCall.update({ where: { id: call.id }, data: { audio_url: url } });
          fixed++;
        }
      } catch (e) { console.warn('[voice] backfill rec', call.twilio_call_sid, ':', e.message); }
    }
    res.json({ ok: true, fixed, checked: calls.length });
  } catch (err) { next(err); }
});

// POST /api/voice/calls/backfill-recordings?line=infolinka — dotáhne chybějící
// nahrávky (audio_url) přímo z Twilia podle CallSid. Pokrývá příchozí linky
// (Infolinka i obchod), kde callback nahrávky nedorazil / nezapsal se.
router.post('/calls/backfill-recordings', requireAuth, async (req, res, next) => {
  try {
    if (!prisma.voiceCall) return res.json({ ok: true, fixed: 0 });
    // twilio_call_sid je povinné pole → nefiltrujeme na not:null (Prisma to nedovolí),
    // 'local-' sidy (bez Twilia) přeskočíme až ve smyčce.
    let where = { audio_url: null };
    if (req.query.line !== undefined) {
      const line = normLine(req.query.line);
      where = (line === 'infolinka')
        ? Object.assign({ line: 'infolinka' }, where)
        : Object.assign({ OR: [{ line: 'obchod' }, { line: null }] }, where);
    }
    const calls = await prisma.voiceCall.findMany({
      where,
      orderBy: { started_at: 'desc' },
      take: Math.min(parseInt(req.query.limit, 10) || 100, 300),
      select: { id: true, twilio_call_sid: true },
    });
    if (!calls.length) return res.json({ ok: true, fixed: 0, checked: 0 });
    const c = require('../services/voice/outbound').clientFor(req.query.line !== undefined ? normLine(req.query.line) : null);
    if (!c) return res.status(500).json({ error: 'Twilio není nakonfigurováno' });
    let fixed = 0;
    for (const call of calls) {
      if (!call.twilio_call_sid || String(call.twilio_call_sid).startsWith('local-')) continue;
      try {
        const recs = await c.recordings.list({ callSid: call.twilio_call_sid, limit: 1 });
        if (recs && recs.length) {
          const uri = String(recs[0].uri || '').replace(/\.json$/, '');
          const url = 'https://api.twilio.com' + uri; // ensureLocalRecording doplní .mp3
          await prisma.voiceCall.update({ where: { id: call.id }, data: { audio_url: url } });
          fixed++;
        }
      } catch (e) { console.warn('[voice] backfill rec', call.twilio_call_sid, ':', e.message); }
    }
    res.json({ ok: true, fixed, checked: calls.length });
  } catch (err) { next(err); }
});

router.delete('/campaigns/:id', requireAuth, async (req, res, next) => {
  try {
    await prisma.voiceCampaign.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.signRecording = signRecording;
// Exportováno kvůli testům výběru operátorů z rozpisu (požadavek #127).
module.exports.resolveTransferPlan = resolveTransferPlan;
module.exports.twimlApology = twimlApology;
