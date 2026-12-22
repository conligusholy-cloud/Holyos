// =============================================================================
// HolyOS — Voice: WebSocket handler pro Twilio ConversationRelay
// =============================================================================
// Navěsí se na HTTP server v app.js:
//   const server = http.createServer(app);
//   require('./services/voice/relay-ws').attach(server);
//
// Podporuje dva režimy (podle query ?target=... v WS url):
//   - inbound  (recepční): volající se dovolá, AI se ptá kdo volá a co chce
//   - outbound (kampaň):   AI volá leadovi a vede rozhovor podle scénáře kampaně
//
// ConversationRelay zprávy: setup / prompt / interrupt. Zpět: { type:'text', token, last }.

const { WebSocketServer } = require('ws');
const { prisma } = require('../../config/database');
const agent = require('./agent');
const aiGuard = require('./ai-guard');
aiGuard.startWatchdog(); // co 15 min test Claude API → upozornění dřív, než zavolá zákazník
const voiceTools = require('./tools');

let getSetting = null;
try {
  ({ getSetting } = require('../settings'));
} catch (_) {
  getSetting = null;
}

const WS_PATH = process.env.VOICE_RELAY_WS_PATH || '/api/voice/relay';
const RELAY_SECRET = process.env.VOICE_RELAY_SECRET || '';

const calls = new Map();

function personalSystem() {
  return (
    'Jsi telefonní asistentka firmy Best Series. Mluvíš česky, stručně a mile. ' +
    'Tvým úkolem je zjistit, KDO volá a CO potřebuje. Kladeš jednu krátkou otázku po druhé. ' +
    'Až máš jméno i důvod hovoru, poděkuj, potvrď že předáš vzkaz, a rozluč se. Nevymýšlej si informace. ' +
    'Pokud volající chce mluvit s živým člověkem, kolegou nebo obchodníkem, neodmítej ho — řekni, že ho přepojíš, a systém přepojení zajistí.'
  );
}

function outboundSystem(script) {
  return (
    'Jsi telefonní obchodní asistent/ka firmy Best Series. VOLÁŠ zákazníkovi. ' +
    'Mluvíš česky, mile a stručně, kladeš jednu otázku po druhé a nasloucháš. ' +
    (script
      ? 'Scénář hovoru, kterým se řiď: ' + script
      : 'Představ se za Best Series, zjisti zájem o prádlomaty a pokus se domluvit další krok (schůzku nebo zaslání informací).') +
    ' Buď přirozený/á, respektuj když člověk nemá zájem, na konci poděkuj a rozluč se.' +
    ' Pokud zákazník chce mluvit s živým člověkem nebo obchodníkem, neodmítej ho — řekni, že ho přepojíš, a systém přepojení zajistí.'
  );
}

// Vícejazyčnost: AI pozná jazyk volajícího a na začátek odpovědi dá značku [[lang:xx]] → relay přepne
// řeč i přepis Twilio ConversationRelay (zpráva type:'language'). Hlas ElevenLabs je vícejazyčný.
const LANGS = { cs: 'cs-CZ', sk: 'sk-SK', en: 'en-US', de: 'de-DE', pl: 'pl-PL', uk: 'uk-UA', ru: 'ru-RU', es: 'es-ES', fr: 'fr-FR', it: 'it-IT', hu: 'hu-HU',
  pt: 'pt-PT', nl: 'nl-NL', sv: 'sv-SE', da: 'da-DK', no: 'nb-NO', fi: 'fi-FI', ro: 'ro-RO', bg: 'bg-BG', hr: 'hr-HR', sr: 'sr-RS', sl: 'sl-SI', el: 'el-GR',
  tr: 'tr-TR', ar: 'ar-SA', he: 'he-IL', hi: 'hi-IN', zh: 'zh-CN', ja: 'ja-JP', ko: 'ko-KR', vi: 'vi-VN', th: 'th-TH', id: 'id-ID', ms: 'ms-MY', tl: 'fil-PH',
  lt: 'lt-LT', lv: 'lv-LV', et: 'et-EE', fa: 'fa-IR', ur: 'ur-PK', bn: 'bn-IN', ta: 'ta-IN', mn: 'mn-MN', kk: 'kk-KZ', be: 'be-BY', ka: 'ka-GE', hy: 'hy-AM', sq: 'sq-AL', mk: 'mk-MK', bs: 'bs-BA' };
const MULTILANG_RULE =
  '=== JAZYK HOVORU === Výchozí jazyk je čeština. Když volající mluví jiným jazykem (nebo o něj požádá), odpovídej plynule v JEHO jazyce ' +
  'a na ÚPLNÝ ZAČÁTEK té odpovědi napiš značku [[lang:xx]], kde xx je dvoupísmenný kód jazyka ISO 639-1 (např. en, de, sk, pl, uk, ru, es, fr, it, vi, zh, ar, tr…). Mluvíš JAKÝMKOLI světovým jazykem. ' +
  'Značku napiš JEN při změně jazyka (ne v každé odpovědi). Přepis řeči je nastavený na aktuální jazyk, takže cizí řeč může přijít zkomolená ' +
  '(např. anglická slova zapsaná česky foneticky: „helou“, „aj em“, „spík ingliš“) — pokud to tak vypadá, přepni na odhadnutý jazyk. ' +
  'Všechna pravidla, zákazy a úkoly platí stejně v každém jazyce. Když se volající vrátí k češtině, přepni zpět značkou [[lang:cs]].';
// Připomenutí na konci instrukcí: scénář má vždy přednost před podklady i obecným stylem.
const SCENARIO_REMINDER =
  '=== ZÁVAZNÉ PŘIPOMENUTÍ (platí nad vším výše) === ' +
  'Postupuj PŘESNĚ podle scénáře a pravidel na začátku těchto instrukcí: dodrž pořadí kroků, doslovné formulace tam, kde jsou předepsané, ' +
  'a všechny zákazy. Znalostní podklady a obecný styl slouží jen jako doplněk — při rozporu vždy vyhrává scénář. ' +
  'Před každou odpovědí si v duchu ověř, že neporušuješ žádné pravidlo scénáře. Nevymýšlej si nic mimo scénář a podklady. ' +
  'Mluv krátce: jedna až dvě věty a nejvýš jedna otázka.';

// Pravidla pro práci s evidovanými závadami. Jsou napevno v kódu (ne v
// editovatelném scénáři linky), protože jde o ochranu před špatnou informací
// zákazníkovi — scénář se mění často a tohle se nesmí omylem smazat.
const RESTRICTIONS_RULES =
  '=== AKTUÁLNÍ OMEZENÍ PROVOZU (závazné) === ' +
  'Máš nástroj zjisti_omezeni_provozu, který ti řekne, jaké závady jsou na daném prádlomatu právě evidované. ' +
  'KDY HO VOLAT: jakmile z hovoru víš město a lokalitu prádlomatu, a VŽDY dřív, než začneš zákazníkovi radit, co má zkusit. ' +
  'Když si potřebuješ stav během hovoru ověřit znovu, zavolej nástroj znovu — data jsou vždy aktuální. ' +
  'JAK ODPOVÍDAT: ' +
  '1) Když je celý prádlomat mimo provoz, řekni to zákazníkovi hned na začátku. ' +
  '2) Když je mimo provoz konkrétní zařízení, ověř, jestli mluví právě o něm. ' +
  '3) Když je jeho závada už evidovaná, nevysvětluj mu postupy, které ji nemůžou odstranit — rovnou mu řekni, že o tom víme a servis to řeší. ' +
  '4) Nabídni jen takovou náhradu, která podle dat není omezená (jiná pračka, jiná platba). ' +
  '5) Když hlásí něco jiného, než co je evidované, pokračuj běžným postupem podle znalostních podkladů. ' +
  'CO NESMÍŠ: ' +
  'Netvrď, že zařízení funguje, jen proto, že u něj není evidovaná závada — evidence nemusí být úplná. ' +
  'A NAOPAK: NIKDY neříkej, že je prádlomat nebo zařízení „mimo provoz", „v opravě" nebo že „na něm pracuje servis", ' +
  'pokud ti to v TOMTO hovoru nevrátil nástroj zjisti_omezeni_provozu PRÁVĚ PRO TUHLE LOKALITU ' +
  '(cely_pradlomat_mimo_provoz nebo položka v omezeni). ' +
  'Omezení platí vždy jen pro tu jednu provozovnu, kterou nástroj vrátil v poli „lokalita" — ' +
  'závadu z jednoho prádlomatu NIKDY nepřenášej na jiný, ani když zní podobně. ' +
  'Když se hovor přesune na jinou lokalitu, zavolej nástroj znovu pro ni. ' +
  'Když nástroj vrátí „Žádné evidované omezení", je to jednoznačná odpověď: na té lokalitě nic evidované není. ' +
  'Znalostní podklady, web ani tvoje vlastní povědomí NEJSOU důkaz — evidence omezení je jediný platný zdroj. ' +
  'Platí to i u obecných dotazů typu „kde je nejbližší prádlomat": lokalitu klidně doporuč, ale o jejím omezení mlč, ' +
  'dokud ji v evidenci nevidíš. ' +
  'Závadu, kterou hlásí zákazník (např. zaseknutá mince), sám neprohlašuj za „mimo provoz" — sepiš ji, slib předání servisu a nabídni dostupné řešení. ' +
  'Nezaměň zařízení ani lokalitu; když si nejsi jistá, kterého prádlomatu se dotaz týká, zeptej se na město. ' +
  'Neslibuj termín opravy — ten neznáš. Nedoporuč použít zařízení označené jako mimo provoz. ' +
  'Nečti nahlas interní servisní poznámky ani jména techniků. ' +
  'Když nástroj vrátí dostupnost „nedostupne", NEŘÍKEJ, že žádná závada není evidovaná — pokračuj běžným postupem. ' +
  'Když zákazník chce mluvit s člověkem, přepoj ho okamžitě a už nediagnostikuj.';

function send(ws, obj) {
  try {
    ws.send(JSON.stringify(obj));
  } catch (_) {
    /* socket zavřený */
  }
}

// Terminální / uzavřené stavy, které automatika z hovoru NEPŘEPISUJE.
const TERMINAL_KEEP = new Set(['converted', 'smlouva_odeslat', 'smlouva_odeslana', 'nelze_pouzit']);

function appendLog(existing, note) {
  const stamp = new Date().toLocaleString('cs-CZ');
  return (existing ? (existing + '\n') : '') + '[' + stamp + '] ' + note;
}

// Zpracuje záměry z hovoru u Compounder leadu (spárovaného podle telefonu):
//  - nemá zájem  → stav „Nemá zájem"
//  - schůzka     → stav „Domluvena schůzka" + událost do kalendáře obchodníka
//  - zavolat jindy → stav „Volat příště" + událost (hovor) do kalendáře obchodníka
async function applyVoiceIntents(phone, s, summary) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 6 || !s) return;
  const tail = digits.slice(-9);
  const leads = await prisma.compounderLead.findMany({
    where: { phone: { contains: tail } },
    select: { id: true, phone: true, status: true, activity_log: true, name: true, owner_person_id: true },
    take: 5,
    orderBy: { updated_at: 'desc' },
  });
  const lead = leads.find((l) => String(l.phone || '').replace(/\D/g, '').slice(-9) === tail);
  if (!lead) return false;
  if (TERMINAL_KEEP.has(lead.status)) return true; // neklobrč uzavřený obchod

  const sumTxt = summary ? String(summary).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  const who = lead.name || phone;

  // 1) Nezájem má přednost
  if (s.no_interest) {
    await prisma.compounderLead.update({
      where: { id: lead.id },
      data: { status: 'nezajem', activity_log: appendLog(lead.activity_log, 'AI hovor: zákazník nemá zájem / nepřeje si kontakt → „Nemá zájem". ' + sumTxt) },
    });
    return true;
  }

  let salesEvents = null;
  try { salesEvents = require('../sales/events'); } catch (_) { salesEvents = null; }
  let notify = null;
  try { notify = require('../compounder/notify'); } catch (_) { notify = null; }

  // 2) Schůzka
  if (s.meeting) {
    const at = validDate(s.meeting_at) || nextDay(10);
    const desc = 'Automaticky z AI hovoru.' + (s.when_text ? (' Domluveno: ' + s.when_text + '.') : '') + (sumTxt ? (' ' + sumTxt) : '');
    if (salesEvents) {
      await salesEvents.createLeadCalendarEvent({
        leadId: lead.id, organizerId: lead.owner_person_id || null,
        title: '🤝 Schůzka (AI): ' + who, description: desc,
        startAt: at, endAt: new Date(at.getTime() + 60 * 60000), eventType: 'meeting',
      });
    }
    await prisma.compounderLead.update({
      where: { id: lead.id },
      data: { status: 'schuzka', activity_log: appendLog(lead.activity_log, 'AI hovor: domluvena schůzka' + (s.when_text ? (' (' + s.when_text + ')') : '') + '. ' + sumTxt) },
    });
    if (notify && notify.notifyMeetingRequest) {
      notify.notifyMeetingRequest(prisma, { lead: { id: lead.id, name: lead.name, phone }, terms: s.when_text || (s.meeting_at || ''), note: 'Analýza hovoru: ' + sumTxt, source: 'hovor' }).catch(() => {});
    }
    return true;
  }

  // 3) Zavolat jindy
  if (s.callback) {
    const at = validDate(s.callback_at) || nextDay(9);
    const desc = 'Automaticky z AI hovoru — zákazník chce zavolat jindy.' + (s.when_text ? (' Domluveno: ' + s.when_text + '.') : '') + (sumTxt ? (' ' + sumTxt) : '');
    if (salesEvents) {
      await salesEvents.createLeadCalendarEvent({
        leadId: lead.id, organizerId: lead.owner_person_id || null,
        title: '📞 Domluvený hovor (AI): ' + who, description: desc,
        startAt: at, endAt: new Date(at.getTime() + 15 * 60000), eventType: 'call',
      });
    }
    await prisma.compounderLead.update({
      where: { id: lead.id },
      data: { status: 'volat_pristi', activity_log: appendLog(lead.activity_log, 'AI hovor: zavolat jindy' + (s.when_text ? (' (' + s.when_text + ')') : '') + '. ' + sumTxt) },
    });
    if (notify && notify.notifyCallbackRequest) {
      notify.notifyCallbackRequest(prisma, { lead: { id: lead.id, name: lead.name, phone }, when: s.when_text || (s.callback_at || ''), note: 'Analýza hovoru: ' + sumTxt, source: 'hovor' }).catch(() => {});
    }
    return true;
  }
  return true;
}

// Bezpečně převede ISO řetězec na Date (nebo null).
function validDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}
// Fallback: zítra v danou hodinu (přibližně, když AI neurčila přesný čas).
function nextDay(hour) {
  const d = new Date(Date.now() + 24 * 3600000);
  d.setHours(hour, 0, 0, 0);
  return d;
}

// Rozpozná, že volající chce mluvit s živým člověkem (aby ho AI přepojila).
// Bez diakritiky, malá písmena. Volíme spíš konzervativně, ať to nemíří omylem.
function wantsHuman(text) {
  const t = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
  if (!t) return false;
  // přímé žádosti o přepojení / spojení / operátora / obchodníka / kolegu
  if (/(prepoj|prepni|spoj|spojit|spojte|preda|predejte|prepojte)/.test(t) &&
      /(me|mne|nas|na |k |s )?(operator\w*|obchodnik\w*|koleg\w*|clovek\w*|osob\w*|zive\w*|nekoho|nekym|někým)?/.test(t)) return true;
  // „chci/můžu/potřebuju … (mluvit) … člověk/živý/operátor/obchodník/kolega/někdo živý"
  if (/(chci|chtel|chtela|chtěl|potrebuj\w*|muzu|mohu|dejte|da se|slo by|slo|bych)/.test(t) &&
      /(clovek\w*|zive?ho|zivou|zivym|zivy|realn\w*|skutecn\w*|operator\w*|obchodnik\w*|koleg\w*|nekym zivym|nekoho zivyho|s nekym|na nekoho)/.test(t)) return true;
  // samotné „operátor / živého člověka / obchodníka" jako reakce
  if (/(zive?ho|zivou)\s+(clovek\w*|osob\w*)/.test(t)) return true;
  if (/\boperator\w*/.test(t)) return true;
  if (/(s |se )?(clovek\w*|osob\w*),?\s*(ne|nikoliv|nechci)\s+(robot|ai|automat)/.test(t)) return true;
  // odmítnutí robota/AI se žádostí o člověka
  if (/(nechci|nebudu|nemluvim)\s+(s )?(robot\w*|ai|umel\w*|automat\w*)/.test(t)) return true;
  return false;
}

// Rozpozná, že AI ve své odpovědi slíbila přepojení na živého člověka.
//
// POZOR, tohle je kritické místo: když se slib nerozpozná, relace neskončí,
// Twilio nedostane <Dial> a zákazník zůstane viset na lince s větou typu
// „nezavěšujte, váš hovor bude spojen" — a operátorovi nikdy nezazvoní telefon.
// Přesně to se stalo 22. 12. 2026: AI slíbila spojení v TRPNÉM rodě („bude
// spojen"), původní vzor uměl jen činné tvary v první osobě, takže linka
// vypadala jako zaseknutá. Proto se sem přidávají i trpné a opisné tvary
// a na konci je ještě široká pojistka.
function aiPromisesTransfer(text) {
  const t = String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (!t) return false;

  // 1) Činné tvary: „přepojím vás", „spojím vás", „předám vás", „přepojuji".
  if (/(prepoj[ií]m|prepoj[ií]|prepojuji|prepojuj|preda[mv]\w*|predam|predavam|spoj[ií]m|spojuji|prepojit vas|spojit vas)/.test(t)) return true;

  // 2) Trpné a budoucí tvary: „budete přepojen", „váš hovor bude spojen",
  //    „bude přepojen na kolegu", „hovor přepojujeme".
  if (/(bude|budete|budes|bud\w*)\s+(ihned\s+|hned\s+|nyni\s+|za chvili\s+)?(prepojen\w*|spojen\w*|preda\w*)/.test(t)) return true;
  if (/(hovor|vas hovor|volani)\s+\w*\s*(prepoj\w*|spoj\w*)/.test(t)) return true;

  // 3) Pojistka na tvary, které nikdo nepředvídal: věta drží zákazníka na lince
  //    („nezavěšujte", „vydržte", „zůstaňte na lince", „moment") A zároveň mluví
  //    o spojení/předání nebo o živém člověku. Radši přepojit navíc, než nechat
  //    zákazníka viset — nepřepojený hovor je horší chyba než přepojený brzy.
  const drziNaLince = /(nezaves\w*|nezavesujte|vydrzte|vydrz|zustante na lince|zustan na lince|moment|momentik|chvilku strpeni|chvili strpeni|strpeni)/.test(t);
  const oSpojeni = /(spoj\w*|prepoj\w*|preda\w*|koleg\w*|operator\w*|technik\w*|zivy\w*|ziveho clovek\w*)/.test(t);
  if (drziNaLince && oSpojeni) return true;

  return false;
}

// Rozpozná, že AI ve své odpovědi slíbila odeslat SMS s odkazem na formulář.
function aiPromisesFormSms(text) {
  const t = String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (!t) return false;
  // Musí zaznít akce poslání/odeslání SMS/odkazu/formuláře.
  const send = /(posl[ií]?u|posil[aá]m|odesl[ií]?u|odesil[aá]m|zasl[ií]?u|zas[ií]l[aá]m|dostanete|obdrz[ií]te|prijde vam|prislu vam)/;
  const obj = /(sms|odkaz|link|formular|formulari)/;
  return send.test(t) && obj.test(t);
}

// Sestaví text SMS z šablony a odkazu ({odkaz} placeholder, jinak odkaz na konec).
function composeFormSms(tpl, link) {
  const t = String(tpl || '').trim();
  const l = String(link || '').trim();
  if (!t) return l || null;
  if (t.includes('{odkaz}')) return t.replace(/\{odkaz\}/g, l).trim();
  return l ? (t + ' ' + l) : t;
}

function attach(server) {
  const wss = new WebSocketServer({ server, path: WS_PATH });

  wss.on('connection', async (ws, req) => {
    let q = {};
    try {
      q = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
    } catch (_) {
      q = {};
    }
    if (RELAY_SECRET && q.key !== RELAY_SECRET) {
      try {
        ws.close(1008, 'unauthorized');
      } catch (_) {
        /* noop */
      }
      return;
    }

    // KEEPALIVE: při tichu v hovoru neteče přes WS žádný provoz a proxy (Railway)
    // nečinné spojení po ~minutě zavře → hovor spadne. Posíláme proto ping frame
    // každých 20 s, aby spojení zůstalo živé po celou dobu hovoru.
    const pingTimer = setInterval(() => {
      try { if (ws.readyState === ws.OPEN) ws.ping(); } catch (_) { /* noop */ }
    }, 20000);
    // Bez listeneru na 'error' vyhodí Node u WS chyby výjimku (a shodí spojení/proces).
    ws.on('error', (e) => { console.warn('[voice] WS error:', (e && e.message) || e); });

    const targetId = q.target || null;
    const mode = targetId ? 'outbound' : 'inbound';
    // Příchozí linka (dle volaného čísla): 'obchod' (výchozí) | 'infolinka' |
    // 'osobni-<personId>' (osobní AI asistent Velína).
    const line = (q.line === 'infolinka')
      ? 'infolinka'
      : (/^osobni-\d+$/.test(String(q.line || '')) ? String(q.line) : 'obchod');
    // Klíč nastavení pro tuto linku (obchod = legacy voice.<base>, jinak voice.<line>.<base>).
    const lineKey = (base) => (line === 'obchod') ? ('voice.' + base) : ('voice.' + line + '.' + base);
    // Úvod řekne Twilio přes welcomeGreeting (neinteruptovatelně) → WS ho sám neposílá.
    const welcomeByTwilio = q.wg === '1';

    const state = {
      callSid: null,
      from: null,
      to: null,
      transcript: [],
      history: [],
      welcomeByTwilio,
      startedAt: new Date(),
      mode,
      line, // příchozí linka (obchod | infolinka) — kvůli přehledu právě běžících hovorů
      handedOff: false,
      formSmsSent: false,
      smsLog: [],
      restrictionsLog: [], // technický log dotazů na omezení provozu (co AI žádala a co dostala)
      targetId,
      target: null,
      campaign: null,
      system: mode === 'outbound' ? outboundSystem(null) : personalSystem(),
      toolset: null, // nastaví se níž podle linky (infolinka má nástroje)
      greeting:
        'Dobrý den, dovolali jste se na asistenta. Hovor obsluhuje AI a je nahráván. Jak vám můžu pomoct?',
    };

    // Outbound: načti cíl + kampaň a nastav scénář
    if (mode === 'outbound' && targetId) {
      try {
        const t = await prisma.voiceCampaignTarget.findUnique({
          where: { id: targetId },
          include: { campaign: true },
        });
        if (t) {
          state.target = t;
          state.campaign = t.campaign;
          state.system = outboundSystem(t.campaign && t.campaign.script);
        }
      } catch (e) {
        console.warn('[voice] outbound target load selhal:', e.message);
      }
    }

    // Inbound: scénář + úvodní věta z nastavení dané linky, jinak default
    if (mode === 'inbound' && getSetting) {
      try {
        const p = await getSetting(lineKey('inbound_prompt'));
        if (p && String(p).trim()) state.system = String(p);
        const g = await getSetting(lineKey('inbound_greeting'));
        if (g && String(g).trim()) state.greeting = String(g);
      } catch (_) {
        /* default */
      }
    }

    // Sjednocení s AI specialistou: doplň pojistky proti vymýšlení + přesnou matematiku
    // + ZÁVAZNÉ firemní podklady (stejná znalostní báze) + mluvený styl. Neblokuje hovor.
    try {
      const aic = require('../compounder/ai-context');
      const scope = (mode === 'outbound')
        ? (state.campaign && state.campaign.id ? ('outbound:' + state.campaign.id) : 'outbound')
        : (line === 'obchod' ? 'inbound' : ('inbound:' + line));
      let knowledge = true;
      if (/^osobni-/.test(String(line || '')) && getSetting) { try { const v = await getSetting(lineKey('use_knowledge')); if (v === false || v === 'false') knowledge = false; } catch (_) { /* default */ } }
      state.system = await aic.augmentSystem(state.system, { voice: true, scope, knowledge });
      // Infolinka prádlomatů: AI dostane nástroj na aktuální omezení provozu.
      // Toolset s logováním — ke každému dotazu na omezení si uložíme, jakou lokalitu
      // AI zadala, co HolyOS načetl a co AI dostala (požadavek #130).
      if (mode === 'inbound' && line === 'infolinka') {
        state.toolset = voiceTools.createInfolinkaToolset
          ? voiceTools.createInfolinkaToolset((e) => { if (state.restrictionsLog.length < 50) state.restrictionsLog.push(e); })
          : voiceTools.infolinkaToolset;
      }
      // Znalostní podklady jsou na konci dlouhé → zopakuj prioritu scénáře úplně nakonec (nejblíže odpovědi).
      state.system += '\n\n' + SCENARIO_REMINDER;
      // Vícejazyčnost linky (voice.<linka>.multilang)
      state.lang = 'cs';
      if (mode === 'inbound' && getSetting) { try { const ml = await getSetting(lineKey('multilang')); state.multilang = ml === true || ml === 'true'; } catch (_) { state.multilang = false; } }
      if (state.multilang) state.system += '\n\n' + MULTILANG_RULE;
      // Pravidla k omezením provozu jdou ÚPLNĚ NAKONEC — jsou to pojistky proti
      // špatné informaci zákazníkovi a nesmí je přebít připomenutí scénáře výš.
      if (state.toolset) state.system += '\n\n' + RESTRICTIONS_RULES;
      // Pravidlo, odkud se omezení berou. Seznam závad ze VŠECH prádlomatů se do
      // instrukcí záměrně NEVKLÁDÁ — AI si z něj brala cizí závadu (hovor ze Svitav
      // dostal odstávku z Uherského Brodu, požadavek #130). Data si musí vyžádat
      // nástrojem pro konkrétní lokalitu.
      if (state.toolset && voiceTools.buildRestrictionsBlock) {
        try {
          state.system += '\n\n' + (await voiceTools.buildRestrictionsBlock());
        } catch (e) {
          console.warn('[voice] snímek omezení se nepodařilo sestavit:', e.message);
        }
      }
      // Rod komunikace podle jména leada (muž/žena) — u odchozích hovorů známe cíl.
      if (mode === 'outbound' && state.target) {
        let first = null, last = null, full = state.target.name || null;
        try {
          const tail = String(state.target.phone || '').replace(/\D/g, '').slice(-9);
          if (tail.length >= 6) {
            const leads = await prisma.compounderLead.findMany({
              where: { phone: { contains: tail } },
              select: { phone: true, first_name: true, last_name: true, name: true },
              take: 5, orderBy: { updated_at: 'desc' },
            });
            const lead = leads.find((l) => String(l.phone || '').replace(/\D/g, '').slice(-9) === tail);
            if (lead) { first = lead.first_name; last = lead.last_name; full = lead.name || full; }
          }
        } catch (_) { /* fallback na jméno z cíle */ }
        const g = aic.detectGenderCz(first, last, full);
        if (g) state.system += '\n\n' + aic.genderInstruction(g);
      }
    } catch (e) {
      console.warn('[voice] augment systému selhal:', e.message);
    }

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'setup') {
        state.callSid = msg.callSid || msg.callSID || null;
        state.from = msg.from || null;
        state.to = msg.to || null;
        if (state.callSid) calls.set(state.callSid, state);

        // Časový limit hovoru (příchozí linky, voice.<linka>.max_call_sec): po uplynutí se asistent omluví a hovor ukončí.
        if (mode === 'inbound' && getSetting && !state.limitTimer) {
          try {
            const lim = Number(await getSetting(lineKey('max_call_sec')));
            if (Number.isFinite(lim) && lim >= 30) {
              const bye = String((await getSetting(lineKey('timeout_message'))) || '').trim() || 'Omlouvám se, ale hovor teď musím ukončit. Všechno jsem si poznamenala a předám to. Na shledanou.';
              state.limitTimer = setTimeout(() => {
                if (state.handedOff || state.ended) return;
                state.ended = true;
                const line2 = state.lang && state.lang !== 'cs' ? "I'm sorry, I have to end the call now. I have noted everything and will pass it on. Goodbye." : bye;
                state.transcript.push({ role: 'agent', text: line2, ts: Date.now() });
                send(ws, { type: 'text', token: line2, last: true });
                console.log('[voice] časový limit ' + lim + ' s → ukončuji hovor ' + state.callSid);
                const delay = Math.min(12000, Math.max(3500, line2.length * 75));
                setTimeout(() => { try { send(ws, { type: 'end', handoffData: JSON.stringify({ reason: 'time_limit' }) }); } catch (_) { /* spojení už zavřené */ } }, delay);
              }, lim * 1000);
            }
          } catch (e) { console.warn('[voice] časový limit:', e.message); }
        }

        if (mode === 'outbound') {
          const fixedGreeting =
            state.campaign && state.campaign.greeting && String(state.campaign.greeting).trim();
          if (state.welcomeByTwilio && fixedGreeting) {
            // Úvod řekne Twilio (welcomeGreeting, neinteruptovatelně) → jen si ho
            // vložíme do historie, ať AI ví, že se už představila. Nic neposíláme.
            state.history = [{ role: 'assistant', content: fixedGreeting }];
            state.transcript.push({ role: 'agent', text: fixedGreeting, ts: Date.now() });
          } else if (fixedGreeting) {
            // Pevná úvodní věta z kampaně (AI ji řekne přesně takto)
            state.history = [{ role: 'assistant', content: fixedGreeting }];
            state.transcript.push({ role: 'agent', text: fixedGreeting, ts: Date.now() });
            send(ws, { type: 'text', token: fixedGreeting, last: true });
          } else {
            // AI zahájí hovor sama podle scénáře
            try {
              const { text, messages } = await agent.runTurn({
                system: state.system,
                history: [],
                userText: '(Hovor byl spojen, druhá strana zvedla. Zahaj rozhovor krátkým pozdravem a představením podle scénáře.)',
                maxTokens: 200,
              });
              state.history = messages;
              state.transcript.push({ role: 'agent', text, ts: Date.now() });
              send(ws, { type: 'text', token: text, last: true });
            } catch (e) {
              send(ws, {
                type: 'text',
                token: 'Dobrý den, volám z firmy Best Series. Máte chviličku?',
                last: true,
              });
            }
          }
        } else if (state.welcomeByTwilio) {
          // Příchozí: úvod řekne Twilio → jen ho zaznamenáme do historie.
          state.history = [{ role: 'assistant', content: state.greeting }];
          state.transcript.push({ role: 'agent', text: state.greeting, ts: Date.now() });
        } else {
          send(ws, { type: 'text', token: state.greeting, last: true });
        }
        return;
      }

      if (msg.type === 'prompt') {
        const userText = (msg.voicePrompt || '').trim();
        if (!userText) return;
        state.transcript.push({ role: 'caller', text: userText, ts: Date.now() });

        // Je přepojení pro tento hovor povolené?
        let transferAllowed = true;
        try {
          if (mode === 'outbound') transferAllowed = state.campaign ? state.campaign.transfer_enabled !== false : true;
          else if (getSetting) { const v = await getSetting(lineKey('transfer_enabled')); transferAllowed = v === undefined || v === null ? true : (v === true || v === 'true' || v === 1 || v === '1'); }
        } catch (_) { transferAllowed = true; }

        // Spustí přepojení: (volitelně) doříkne větu, pak ukončí relaci s handoffem.
        const startHandoff = (spokenLine) => {
          state.handedOff = true;
          const delay = spokenLine ? Math.min(9000, Math.max(2600, spokenLine.length * 75)) : 800;
          console.log('[voice] HANDOFF (' + mode + ') callSid=' + state.callSid + ' delay=' + delay);
          setTimeout(() => {
            send(ws, { type: 'end', handoffData: JSON.stringify({ transfer: true, reason: 'caller_requested_human' }) });
          }, delay);
        };

        // 1) Rychlá cesta: zákazník jasně chce člověka → krátká věta + přepojení.
        if (!state.handedOff && transferAllowed && wantsHuman(userText)) {
          const line = 'Přepojím vás na kolegu, moment prosím.';
          state.transcript.push({ role: 'agent', text: line, ts: Date.now() });
          send(ws, { type: 'text', token: line, last: true });
          startHandoff(line);
          return;
        }

        try {
          const turn = (hist) => agent.runTurn({
            system: state.system,
            history: hist,
            userText,
            toolset: state.toolset,
            maxTokens: 300,
            temperature: 0.2, // přesnější dodržování scénáře (méně improvizace)
          });
          let res;
          try { res = await turn(state.history); }
          catch (e1) {
            // Pojistka proti zacyklení: zkus to hned znovu s očištěnou a zkrácenou historií (posledních pár výměn)
            console.warn('[voice] runTurn selhal (1. pokus, zkouším s kratší historií):', e1 && (e1.status || '') , e1 && e1.message);
            const short = agent.sanitizeHistory ? agent.sanitizeHistory(state.history).slice(-6) : [];
            res = await turn(short);
          }
          const { text, messages } = res;
          state.failCount = 0;
          state.history = messages;
          // Značka jazyka [[lang:xx]] → přepnout řeč + přepis, značku z textu odstranit
          let outText = String(text || '');
          if (state.multilang) {
            const lm = outText.match(/\[\[lang:([a-z]{2,3})\]\]/i);
            if (lm) { const code = lm[1].toLowerCase(); if (code !== state.lang) state.langName = code; if (LANGS[code] && code !== state.lang) { state.lang = code; send(ws, { type: 'language', ttsLanguage: LANGS[code], transcriptionLanguage: LANGS[code] }); console.log('[voice] jazyk hovoru → ' + LANGS[code]); } }
          }
          outText = outText.replace(/\[\[lang:[a-z]{2,3}\]\]\s*/gi, '').trim();
          state.transcript.push({ role: 'agent', text: outText, ts: Date.now() });
          send(ws, { type: 'text', token: outText, last: true });
          // 2) Pojistka: když AI sama v odpovědi slíbí přepojení, spusť ho po doříkání.
          if (!state.handedOff && transferAllowed && aiPromisesTransfer(text)) {
            console.log('[voice] AI slíbila přepojení → handoff po doříkání.');
            startHandoff(text);
          }
          // 3) SMS s odkazem na formulář: když AI slíbí poslat SMS/odkaz, odešli ji
          //    volajícímu přes GoSMS (jednou za hovor). Neblokuje hovor.
          if (!state.formSmsSent && state.from && aiPromisesFormSms(text)) {
            state.formSmsSent = true;
            (async () => {
              try {
                let tpl = '', link = '';
                if (getSetting) {
                  tpl = (await getSetting(lineKey('sms_form_text'))) || '';
                  link = (await getSetting(lineKey('sms_form_link'))) || '';
                }
                const body = composeFormSms(tpl, link);
                if (!body) { state.formSmsSent = false; console.warn('[voice] SMS formulář: prázdný text i odkaz → nic neposílám.'); return; }
                await require('./sms').sendSms(state.from, body, { context: 'form_link', callSid: state.callSid, line });
                state.smsLog.push({ context: 'form_link', to: state.from, status: 'sent', at: new Date().toISOString() });
                console.log('[voice] SMS s odkazem na formulář odeslána na ' + state.from);
              } catch (e) {
                state.formSmsSent = false; // dovol další pokus, pokud selhalo
                state.smsLog.push({ context: 'form_link', to: state.from, status: 'failed', at: new Date().toISOString(), error: (e && e.message) || String(e) });
                console.warn('[voice] odeslání SMS s formulářem selhalo:', e.message);
              }
            })();
          }
        } catch (e) {
          state.failCount = (state.failCount || 0) + 1;
          console.warn('[voice] runTurn selhal (' + state.failCount + '× za sebou):', e && (e.status || ''), e && e.message);
          const why = aiGuard.callFailed(e, { line: mode === 'outbound' ? 'kampaň' : line, from: state.from }); // push Tomášovi a Janovi
          (state.aiErrors = state.aiErrors || []).push({ at: new Date().toISOString(), kind: why.kind, text: why.text });
          // Dvakrát za sebou nic → nezacyklit se v omlouvání: přepojit na člověka, jinak slušně ukončit.
          if (state.failCount >= 2 && !state.handedOff && !state.ended) {
            if (transferAllowed) {
              const line2 = 'Omlouvám se, mám teď technický problém. Přepojím vás na kolegu, moment prosím.';
              state.transcript.push({ role: 'agent', text: line2, ts: Date.now() });
              send(ws, { type: 'text', token: line2, last: true });
              startHandoff(line2);
            } else {
              state.ended = true;
              const line2 = 'Omlouvám se, mám teď technický problém. Zavolejte nám prosím za chvíli znovu. Na shledanou.';
              state.transcript.push({ role: 'agent', text: line2, ts: Date.now() });
              send(ws, { type: 'text', token: line2, last: true });
              setTimeout(() => { try { send(ws, { type: 'end', handoffData: JSON.stringify({ reason: 'ai_error' }) }); } catch (_) { /* zavřeno */ } }, 6000);
            }
            return;
          }
          const sorry = 'Omlouvám se, můžete to prosím zopakovat?';
          state.transcript.push({ role: 'agent', text: sorry, ts: Date.now() });
          send(ws, { type: 'text', token: sorry, last: true });
        }
        return;
      }
    });

    ws.on('close', async () => {
      if (state.limitTimer) { clearTimeout(state.limitTimer); state.limitTimer = null; }
      try { clearInterval(pingTimer); } catch (_) { /* noop */ }
      if (!state.callSid && mode !== 'outbound') return;
      const endedAt = new Date();
      const durationSec = Math.max(0, Math.round((endedAt - state.startedAt) / 1000));

      let summary = null;
      let callerName = null;
      let callerIntent = null;
      let intents = null;
      try {
        if (state.transcript.some((t) => t.role === 'caller')) {
          const s = await agent.summarizeStructured(state.transcript, { now: new Date() });
          summary = s.summary || null;
          callerName = s.caller_name || null;
          callerIntent = s.caller_intent || null;
          intents = s;
        }
      } catch (e) {
        console.warn('[voice] shrnutí selhalo:', e.message);
        (state.aiErrors = state.aiErrors || []).push({ at: new Date().toISOString(), kind: aiGuard.classify(e).kind, text: 'shrnutí: ' + aiGuard.classify(e).text });
      }
      // Když AI během hovoru selhala, ať je v přehledu hovorů vidět proč (místo „bez shrnutí")
      if (state.aiErrors && state.aiErrors.length && !summary) summary = '⚠ AI během hovoru selhala: ' + state.aiErrors[0].text;

      let saved = null;
      try {
        if (prisma.voiceCall) {
          const data = {
            direction: mode,
            agent_kind: mode === 'outbound' ? 'campaign' : (line === 'infolinka' ? 'infoline' : 'personal'),
            line: (mode === 'outbound') ? null : line,
            from_number: state.from || '',
            to_number: state.to || '',
            twilio_call_sid: state.callSid || 'local-' + Date.now(),
            started_at: state.startedAt,
            ended_at: endedAt,
            duration_sec: durationSec,
            transcript: state.transcript,
            summary,
            caller_name: callerName,
            caller_intent: callerIntent,
            location: (intents && intents.location) || null,
            campaign_target_id: state.targetId || null,
            sms_log: state.smsLog && state.smsLog.length ? state.smsLog : undefined,
            restrictions_log: state.restrictionsLog && state.restrictionsLog.length ? state.restrictionsLog : undefined,
          };
          // Osobní asistent (linka osobni-<personId>) → přiřaď majitele hovoru.
          const _paM = /^osobni-(\d+)$/.exec(String(line || ''));
          if (_paM) data.owner_person_id = parseInt(_paM[1], 10);
          // UPSERT podle callSid: nahrávka mohla dorazit dřív a záznam už existuje
          // (jen s audio_url) → doplníme ho, ať nevznikne duplikát a nepřijdeme o nahrávku.
          let existing = null;
          if (state.callSid) {
            existing = await prisma.voiceCall.findFirst({ where: { twilio_call_sid: state.callSid }, select: { id: true } }).catch(() => null);
          }
          if (existing) {
            saved = await prisma.voiceCall.update({ where: { id: existing.id }, data });
          } else {
            saved = await prisma.voiceCall.create({ data });
          }
        }
      } catch (e) {
        console.warn('[voice] uložení hovoru selhalo:', e.message);
      }

      // Osobní asistent: nový vzkaz → push + zvoneček majiteli (do Velína/HolyOS).
      try {
        if (saved && saved.agent_kind === 'personal' && saved.owner_person_id) {
          const who = saved.caller_name || saved.from_number || 'Neznámý volající';
          const what = saved.caller_intent || saved.summary || 'Nový vzkaz od asistenta';
          const title = saved.handoff ? '📞 Přepojený hovor' : '📩 Nový vzkaz asistenta';
          const bodyTxt = who + ': ' + String(what).slice(0, 140);
          let notifyPerson = null, createNotification = null;
          try { notifyPerson = require('../push/expo-push').notifyPerson; } catch (_) {}
          try { createNotification = require('../../routes/notifications.routes').createNotification; } catch (_) {}
          if (notifyPerson) Promise.resolve(notifyPerson(prisma, saved.owner_person_id, { title, body: bodyTxt, data: { type: 'assistant_call', call_id: String(saved.id), link: '/modules/velin/index.html' }, sound: 'default' })).catch(() => {});
          if (createNotification) {
            const p = await prisma.person.findUnique({ where: { id: saved.owner_person_id }, select: { user_id: true } }).catch(() => null);
            if (p && p.user_id) createNotification({ userId: p.user_id, type: 'system', title, body: bodyTxt, link: '/modules/velin/index.html' }).catch(() => {});
          }
        }
      } catch (e) { console.warn('[voice] notifikace osobního asistenta selhala:', e.message); }

      if (mode === 'outbound' && state.target) {
        // Aktualizuj cíl kampaně. Pozor: pokud AMD mezitím označil záznamník
        // (no_answer/failed), neklobrč to na 'done'.
        try {
          let cur = null;
          try { cur = await prisma.voiceCampaignTarget.findUnique({ where: { id: state.target.id }, select: { status: true } }); } catch (_) { cur = null; }
          const keep = cur && (cur.status === 'no_answer' || cur.status === 'failed');
          await prisma.voiceCampaignTarget.update({
            where: { id: state.target.id },
            data: {
              status: keep ? cur.status : 'done',
              result_summary: summary || callerIntent || null,
              voice_call_id: saved && saved.id,
            },
          });
        } catch (e) {
          console.warn('[voice] update cíle kampaně selhal:', e.message);
        }
      } else if (!/^osobni-\d+$/.test(String(line || ''))) {
        // Inbound: push do Velína (obecné zmeškání/odbavení). Osobní asistent (osobni-<id>) sem NEpatří —
        // jeho vzkazy dostává výhradně majitel linky (blok „Osobní asistent" výše), nikdo jiný.
        try {
          const notify = require('./notify');
          await notify.notifyCall({
            toNumber: state.to,
            fromNumber: state.from,
            callerName,
            callerIntent,
            summary,
            callId: saved && saved.id,
            line,
          });
        } catch (e) {
          console.warn('[voice] notifikace selhala:', e.message);
        }
      }

      // Záměry z hovoru (schůzka / zavolat jindy / nezájem) — pro OBA směry.
      // Spáruje kontakt podle telefonu → nastaví stav, založí událost do kalendáře
      // obchodníka a pošle do Velína notifikaci s ANALÝZOU hovoru. Když kontakt
      // není v databázi (typicky neznámý příchozí), pošle aspoň notifikaci s analýzou.
      try {
        const intentPhone = (mode === 'outbound' && state.target) ? state.target.phone : state.from;
        if (intents && intentPhone && (intents.meeting || intents.callback || intents.no_interest)) {
          const handled = await applyVoiceIntents(intentPhone, intents, summary);
          if (!handled && (intents.meeting || intents.callback)) {
            const cnotify = require('../compounder/notify');
            const leadish = { id: null, name: callerName || null, phone: intentPhone };
            const note = 'Analýza hovoru (' + (mode === 'outbound' ? 'odchozí' : 'příchozí') + '): ' + (summary ? String(summary).replace(/\s+/g, ' ').trim().slice(0, 300) : '(bez shrnutí)');
            if (intents.meeting && cnotify.notifyMeetingRequest) {
              cnotify.notifyMeetingRequest(prisma, { lead: leadish, terms: intents.when_text || intents.meeting_at || '', note, source: 'hovor' }).catch(() => {});
            } else if (intents.callback && cnotify.notifyCallbackRequest) {
              cnotify.notifyCallbackRequest(prisma, { lead: leadish, when: intents.when_text || intents.callback_at || '', note, source: 'hovor' }).catch(() => {});
            }
          }
        }
      } catch (e) {
        console.warn('[voice] zpracování záměrů selhalo:', e.message);
      }

      if (state.callSid) calls.delete(state.callSid);
    });
  });

  console.log('  Voice WS: ' + WS_PATH);
  return wss;
}

module.exports = { attach, WS_PATH, calls, wantsHuman, RESTRICTIONS_RULES };
