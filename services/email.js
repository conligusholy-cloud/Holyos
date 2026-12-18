// =============================================================================
// HolyOS — Email servis (nodemailer, odesílání notifikačních emailů)
// =============================================================================
// Konfigurace přes env proměnné:
//   SMTP_HOST          — např. smtp.gmail.com, smtp.seznam.cz
//   SMTP_PORT          — 465 (TLS) nebo 587 (STARTTLS)
//   SMTP_SECURE        — 'true' pro port 465, jinak 'false'
//   SMTP_USER          — uživatelské jméno
//   SMTP_PASS          — heslo (u Gmailu "app password")
//   SMTP_FROM          — odesílatel (např. "HolyOS <noreply@firma.cz>")
//   APP_URL            — URL aplikace pro absolutní odkazy (např. https://holyos.cz)
//   EMAIL_DISABLED     — 'true' = vypne odesílání (dev bez SMTP)
//
// Pokud SMTP_HOST chybí, emailové notifikace jsou tiše vypnuté.
// =============================================================================

let transporter = null;
let initialized = false;

function getTransporter() {
  if (initialized) return transporter;
  initialized = true;

  if (process.env.EMAIL_DISABLED === 'true') {
    console.log('[Email] EMAIL_DISABLED=true — emaily se neodesílají');
    return null;
  }

  const host = process.env.SMTP_HOST;
  if (!host) {
    console.log('[Email] SMTP_HOST není nastaven — emaily se neodesílají (přidej SMTP_HOST do .env)');
    return null;
  }

  try {
    const nodemailer = require('nodemailer');
    transporter = nodemailer.createTransport({
      host,
      port: parseInt(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true',
      auth: (process.env.SMTP_USER && process.env.SMTP_PASS)
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        : undefined,
      tls: { rejectUnauthorized: false }, // pro samopodepsané certifikáty na internal SMTP
    });
    console.log(`[Email] Transporter připraven (${host}:${process.env.SMTP_PORT || 587})`);
    return transporter;
  } catch (e) {
    console.error('[Email] Chyba inicializace transporteru:', e.message);
    return null;
  }
}

// ── SMTP brána nastavitelná v Centru reklamy (AppSetting ads_center.smtp): { host, port, user, pass, from, from_name, secure } ──
const GATEWAY_KEY = 'ads_center.smtp';
let _gw = { at: 0, cfg: null };
function parseAddrLite(s) { const m = /^\s*(?:"?([^"<]*)"?\s*)?<([^>]+)>\s*$/.exec(String(s || '')); return m ? { name: (m[1] || '').trim(), address: m[2].trim() } : { name: '', address: String(s || '').trim() }; }
function sameAddr(a, b) { return parseAddrLite(a).address.toLowerCase() === parseAddrLite(b).address.toLowerCase(); }
async function getGateway(force) { if (!force && _gw.cfg !== null && Date.now() - _gw.at < 60000) return _gw.cfg; try { const { getSetting } = require('./settings'); const v = await getSetting(GATEWAY_KEY, { type: 'json', defaultValue: null }); _gw = { at: Date.now(), cfg: v && typeof v === 'object' && v.host ? v : false }; } catch (e) { _gw = { at: Date.now(), cfg: false }; } return _gw.cfg; }
function gatewayTransport(cfg) { const nodemailer = require('nodemailer'); const port = parseInt(cfg.port, 10) || 587; return nodemailer.createTransport({ host: String(cfg.host).trim(), port, secure: !!cfg.secure || port === 465, auth: cfg.user ? { user: String(cfg.user).trim(), pass: String(cfg.pass || '') } : undefined, tls: { rejectUnauthorized: false }, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 }); }
async function sendViaGateway(cfg, { to, cc, subject, body, link, linkLabel, preheader, noLink, attachments, brand, replyTo, trackingPixel, flyerUrl, rawHtml, buttons, fromName }) {
  try { const tx = gatewayTransport(cfg); const fa = parseAddrLite(cfg.from); const name = fromName || fa.name || cfg.from_name || ''; const fromHeader = name ? '"' + name.replace(/"/g, '') + '" <' + fa.address + '>' : fa.address;
    const info = await tx.sendMail({ from: fromHeader, to, cc: cc || undefined, replyTo: replyTo || undefined, subject: subject || 'Zpráva', text: body ? body + (link ? `\n\n${link}` : '') : '', html: renderEmailHtml({ title: subject, body, link, linkLabel, preheader, noLink, brand, trackingPixel, flyerUrl, rawHtml, buttons, stitek, poznamka }), attachments: Array.isArray(attachments) && attachments.length ? attachments : undefined });
    console.log(`[Email] odesláno přes SMTP bránu (${cfg.host}) → ${to} (from ${fa.address})`); return { sent: true, via: 'smtp-gateway', from: fa.address, messageId: info.messageId };
  } catch (e) { return { sent: false, error: e.message }; }
}
async function testGateway(cfg, to) { try { const tx = gatewayTransport(cfg); await tx.verify(); } catch (e) { return { ok: false, error: 'Připojení k SMTP selhalo: ' + e.message }; } const r = await sendViaGateway(cfg, { to, subject: 'Test e-mailové brány – HolyOS Centrum reklamy', body: 'Testovací e-mail z brány ' + cfg.host + '. Odesílatel: ' + cfg.from + '.', brand: 'bestseries2' }); return r.sent ? { ok: true, messageId: r.messageId } : { ok: false, error: r.error }; }

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// Prádlomaty mimo Česko = značka LAUNDROMATS (laundromats.eu). Texty šablony podle jazyka leadu.
const LAUNDRO_TXT = {
  cs: { sub: 'Samoobslužné prádelny', unsub: 'Odhlásit odběr', open: 'Otevřít' }, // jen pro výslovný brand 'laundromats:cs' (laundroLang vrací pro cs null)
  en: { sub: 'Self-service laundromats', unsub: 'Unsubscribe', open: 'Open' },
  pl: { sub: 'Samoobsługowe pralnie', unsub: 'Wypisz się', open: 'Otwórz' },
  sk: { sub: 'Samoobslužné práčovne', unsub: 'Odhlásiť odber', open: 'Otvoriť' },
  de: { sub: 'Selbstbedienungs-Waschsalons', unsub: 'Abmelden', open: 'Öffnen' },
  hu: { sub: 'Önkiszolgáló mosodák', unsub: 'Leiratkozás', open: 'Megnyitás' },
  ro: { sub: 'Spălătorii self-service', unsub: 'Dezabonare', open: 'Deschide' },
  it: { sub: 'Lavanderie self-service', unsub: 'Annulla iscrizione', open: 'Apri' },
  es: { sub: 'Lavanderías autoservicio', unsub: 'Darse de baja', open: 'Abrir' },
  fr: { sub: 'Laveries libre-service', unsub: 'Se désabonner', open: 'Ouvrir' },
};
// Vrátí jazyk pro LAUNDROMATS, nebo null (= Česko → PRÁDLOMATY). Explicitní lang má přednost; jinak podle domény laundromats.eu (odesílatel / odkaz) + odhad jazyka z textu.
function laundroLang({ lang, from, link, body, subject }) {
  const l = String(lang || '').toLowerCase().slice(0, 2);
  if (l) return l === 'cs' ? null : l;
  if (!/laundromats\.eu/i.test(String(from || '') + ' ' + String(link || ''))) return null;
  const t = String(subject || '') + ' ' + String(body || '');
  if (/[ąęłńśźż]/i.test(t)) return 'pl';
  if (/[ľĺŕô]/i.test(t)) return 'sk';
  if (/[őű]/i.test(t)) return 'hu';
  if (/[äöüß]/i.test(t)) return 'de';
  return 'en';
}

function renderEmailHtml({ title, body, link, linkLabel = 'Otevřít v HolyOS', preheader, noLink, brand, trackingPixel, flyerUrl, rawHtml, buttons, stitek, poznamka }) {
  // Odkaz je v HTML e-mailu jen pod tlačítkem (jednou, malým písmem) – z textu zprávy se vyjme (i s dvojtečkou před ním)
  if (link && body && !rawHtml) {
    const esc = String(link).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    body = String(body).replace(new RegExp('[ \\t]*:?[ \\t]*' + esc, 'g'), '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  // Náhled v seznamu e-mailů (preheader): když není zadaný, vezme se první věta zprávy – ať se v příchozí poště neukazuje hlavička šablony
  if (!preheader && body && !rawHtml) {
    const first = String(body).split('\n').map((s) => s.trim()).filter((s) => s && !/^(dobrý den|dobrý večer|ahoj|dobrý den,)\b[^.!?]{0,40}[,.!]?$/i.test(s) && !/^\{?name\}?,?$/i.test(s))[0] || '';
    preheader = first.replace(/\s+/g, ' ').slice(0, 110);
  }
  const pixelImg = trackingPixel ? `<img src="${escapeHtml(trackingPixel)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;overflow:hidden;">` : '';
  const appUrl = process.env.APP_URL || '';
  const fullLink = noLink ? '' : (link && link.startsWith('http') ? link : (appUrl ? appUrl.replace(/\/$/, '') + link : link));

  // Blok s letákem/prospektem (obrázek). Volitelně proklikne na odkaz (portál).
  // borderColor se liší dle brandu, ať sedí do grafiky.
  function flyerHtml(borderColor, clickUrl) {
    if (!flyerUrl) return '';
    const img = `<img src="${escapeHtml(flyerUrl)}" alt="Prádlomat — leták" style="width:100%;max-width:492px;height:auto;display:block;border-radius:12px;border:1px solid ${borderColor};">`;
    const inner = clickUrl ? `<a href="${escapeHtml(clickUrl)}" style="text-decoration:none;display:block;">${img}</a>` : img;
    return `<div style="margin:20px 0 2px;">${inner}</div>`;
  }

  // ── Elvios Corp a.s. (brand manuál: British Green #003D29, Champagne Gold #B49A50, Ivory Cream #FAF6ED) ──
  // Odolné vůči tmavému režimu Outlooku: barvy přes bgcolor + background-image (gradient se neinvertuje),
  // [data-ogsc]/[data-ogsb] pravidla pro Outlook.com / nový Outlook, logo E|C z buněk tabulky.
  if (brand === 'elvios') {
    const site = process.env.ELVIOS_PUBLIC_URL || 'https://www.elvios-corp.com';
    const eLink = link && link.startsWith('http') ? link : (link ? site + link : '');
    const sans = "Montserrat,'Segoe UI',Helvetica,Arial,sans-serif", text = "Lato,'Segoe UI',Helvetica,Arial,sans-serif", serif = "Merriweather,Georgia,'Times New Roman',serif";
    const G = '#003D29', G3 = '#002a1c', AU = '#B49A50', IV = '#FAF6ED', INK = '#1d2b25', MUT = '#6f7a74', LINE = '#ebe5d6';
    const pevne = (c) => `background-color:${c};background-image:linear-gradient(${c},${c});`;
    const nadpis = title ? String(title).replace(/\s*[—–-]\s*(investorská zóna\s+)?Elvios Corp a\.s\.\s*$/i, '') : '';
    // Štítek nad nadpisem — z parametru, jinak podle předmětu
    const sub = String(title || '').toLowerCase();
    const stit = stitek || (/investorsk|registrac|heslo/.test(sub) ? 'Investorská zóna' : /rezervac/.test(sub) ? 'Rezervace akcií' : /akcionář|akcionar/.test(sub) ? 'Pro akcionáře' : /lokalit/.test(sub) ? 'Nabídka lokality' : 'Elvios Corp a.s.');
    // Tělo: odstavce; poslední odstavec „Pokud jste … nežádali…" přesuneme do bezpečnostní poznámky
    let par = rawHtml ? [] : String(body || '').split(/\n{2,}/).map((x) => x.trim()).filter(Boolean);
    let bezp = poznamka || '';
    if (!bezp && par.length > 1 && /^(Pokud jste|Pokud jste se|Pokud jste o)/.test(par[par.length - 1])) bezp = par.pop();
    const pozdrav = par.length && /^Dobrý den/.test(par[0]) ? par.shift() : '';
    const P = (t, extra) => `<p class="t-ink" style="margin:0 0 16px;font-family:${text};font-size:16px;line-height:1.65;color:${INK};${extra || ''}">${escapeHtml(t).replace(/\n/g, '<br>')}</p>`;
    const bodyHtml = rawHtml ? String(rawHtml) : (pozdrav ? P(pozdrav, 'font-weight:700;') : '') + par.map((t) => P(t)).join('');
    const tlacitko = !eLink || noLink ? '' : (linkLabel === 'Přihlásit se'
      ? `<a href="${escapeHtml(eLink)}" style="text-decoration:none;"><img src="cid:img1" width="220" height="56" alt="Přihlásit se" style="display:block;width:220px;height:56px;border:0;"></a>`
      : `<table cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td bgcolor="${G}" class="e-g" style="${pevne(G)}border-radius:8px;mso-padding-alt:16px 36px;">
<a href="${escapeHtml(eLink)}" class="t-iv" style="display:inline-block;padding:16px 36px;font-family:${sans};font-weight:700;font-size:15px;letter-spacing:.02em;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(linkLabel || 'Otevřít')}&nbsp;&nbsp;&rarr;</a></td></tr></table>`);
    return `<!DOCTYPE html>
<html lang="cs"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@600;700;800&family=Lato:wght@400;700&family=Merriweather:ital@1&display=swap" rel="stylesheet">
<style>
:root{color-scheme:light only;supported-color-schemes:light only}
[data-ogsb] .e-g{background-color:${G}!important}[data-ogsb] .e-g3{background-color:${G3}!important}[data-ogsb] .e-w{background-color:#ffffff!important}[data-ogsb] .e-iv{background-color:${IV}!important}
[data-ogsc] .t-iv{color:#ffffff!important}[data-ogsc] .t-au{color:${AU}!important}[data-ogsc] .t-g{color:${G}!important}[data-ogsc] .t-ink{color:${INK}!important}[data-ogsc] .t-mut{color:${MUT}!important}
@media (prefers-color-scheme:dark){.e-g{background-color:${G}!important}.e-g3{background-color:${G3}!important}.t-iv{color:#ffffff!important}.t-au{color:${AU}!important}}
@media only screen and (max-width:620px){.e-pad{padding-left:24px!important;padding-right:24px!important}.e-h1{font-size:22px!important}}
</style></head>
<body class="e-iv" style="margin:0;padding:0;${pevne(IV)}font-family:${text};color:${INK};-webkit-text-size-adjust:100%;">
  ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}${'&zwnj;&nbsp;'.repeat(70)}</div>` : ''}
  <table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${IV}" class="e-iv" role="presentation" style="${pevne(IV)}"><tr><td align="center" style="padding:28px 10px 36px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="max-width:600px;">
      <tr><td bgcolor="${G}" class="e-g" style="${pevne(G)}padding:0;line-height:0;font-size:0;border-radius:10px 10px 0 0;overflow:hidden;"><img src="cid:img0" width="600" alt="ELVIOS CORP" style="display:block;width:100%;max-width:600px;height:auto;border:0;border-radius:10px 10px 0 0;"></td></tr>
      <tr><td bgcolor="#ffffff" class="e-w e-pad" style="background-color:#ffffff;padding:40px 48px 8px;border-left:1px solid ${LINE};border-right:1px solid ${LINE};">
        <div class="t-au" style="font-family:${sans};font-weight:700;font-size:11px;letter-spacing:.22em;text-transform:uppercase;color:${AU};margin:0 0 12px;">${escapeHtml(stit)}</div>
        ${nadpis ? `<h1 class="t-g e-h1" style="font-family:${sans};font-weight:700;font-size:25px;line-height:1.25;color:${G};margin:0 0 18px;">${escapeHtml(nadpis)}</h1>` : ''}
        <table cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:0 0 26px;"><tr><td bgcolor="${AU}" style="background-color:${AU};width:48px;height:2px;line-height:2px;font-size:0;">&nbsp;</td></tr></table>
        ${bodyHtml}
        ${tlacitko ? `<table cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:14px 0 30px;"><tr><td>${tlacitko}</td></tr></table>` : ''}
        ${eLink && !noLink ? `<p class="t-mut" style="margin:0 0 6px;font-family:${text};font-size:12.5px;line-height:1.6;color:${MUT};">Tlačítko nefunguje? <a href="${escapeHtml(eLink)}" class="t-g" style="color:${G};font-weight:700;text-decoration:underline;">Otevřete tento odkaz</a>.</p>` : ''}
      </td></tr>
      ${bezp ? `<tr><td bgcolor="#ffffff" class="e-w e-pad" style="background-color:#ffffff;padding:12px 48px 8px;border-left:1px solid ${LINE};border-right:1px solid ${LINE};">
        <table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td bgcolor="${IV}" class="e-iv" style="${pevne(IV)}border-left:3px solid ${AU};padding:14px 18px;font-family:${text};font-size:13.5px;line-height:1.6;color:${MUT};" class="t-mut">${escapeHtml(bezp).replace(/\n/g, '<br>')}</td></tr></table></td></tr>` : ''}
      <tr><td bgcolor="#ffffff" class="e-w e-pad" style="background-color:#ffffff;padding:26px 48px 34px;border-left:1px solid ${LINE};border-right:1px solid ${LINE};">
        <p class="t-ink" style="margin:0;font-family:${text};font-size:15px;line-height:1.6;color:${INK};">S pozdravem<br><b class="t-g" style="font-family:${sans};color:${G};">tým ELVIOS CORP</b></p>
        <p class="t-au" style="margin:18px 0 0;padding-top:18px;border-top:1px solid ${LINE};font-family:${serif};font-style:italic;font-size:14px;color:${AU};">Building the future. Creating lasting value.</p>
      </td></tr>
      <tr><td bgcolor="${G}" class="e-g e-pad" style="${pevne(G)}padding:24px 48px;border-radius:0 0 10px 10px;">
        <table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"><tr>
          <td class="t-iv" style="font-family:${text};font-size:12px;line-height:1.7;color:#dfe8e3;"><b class="t-iv" style="font-family:${sans};color:#ffffff;letter-spacing:.06em;">ELVIOS CORP a.s.</b><br>IČO 29791391 · <a href="mailto:info@elvios-corp.com" class="t-iv" style="color:#dfe8e3;text-decoration:none;">info@elvios-corp.com</a><br><a href="${escapeHtml(site)}" class="t-au" style="color:${AU};text-decoration:none;">${escapeHtml(site.replace(/^https?:\/\//, ''))}</a></td>
        </tr></table>
      </td></tr>
      <tr><td align="center" style="padding:16px 20px 0;font-family:${text};font-size:11px;line-height:1.6;color:#9aa39e;" class="t-mut">Tento e-mail byl odeslán automaticky z webu elvios-corp.com. Informace v něm nejsou nabídkou cenných papírů.</td></tr>
    </table>
  </td></tr></table>${pixelImg}
</body></html>`;
  }

  // ── Compounder brand (tmavá grafika webu, zlaté akcenty) ──────────────────
  if (brand === 'compounder') {
    const site = 'https://www.compounder.world';
    const cLink = link && link.startsWith('http') ? link : site + (link || '');
    const bodyHtml = body ? escapeHtml(body).replace(/\n/g, '<br>') : '';
    return `<!DOCTYPE html>
<html lang="cs"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:0;background:#08080a;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#e9e9ec;">
  ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}${"&zwnj;&nbsp;".repeat(70)}</div>` : ''}
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#08080a;padding:32px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#141418;border:1px solid #26262c;border-radius:18px;overflow:hidden;">
        <tr><td style="padding:30px 34px 22px;border-bottom:1px solid #222228;">
          <div style="font-size:21px;font-weight:700;letter-spacing:.14em;color:#f4f4f6;">COMP<span style="color:#c9a24b;">OU</span>NDER</div>
          <div style="font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#8a8a92;margin-top:6px;">Compounder · World</div>
        </td></tr>
        <tr><td style="padding:30px 34px 8px;">
          <div style="font-size:22px;font-weight:600;color:#f4f4f6;line-height:1.3;">${escapeHtml(title || '')}</div>
        </td></tr>
        <tr><td style="padding:14px 34px 4px;">
          ${bodyHtml ? `<div style="font-size:15px;line-height:1.7;color:#b9b9c0;">${bodyHtml}</div>` : ''}
          ${cLink ? `
            <div style="margin:26px 0 8px;">
              <a href="${escapeHtml(cLink)}" style="display:inline-block;padding:14px 26px;background:#c9a24b;color:#0a0a0c;text-decoration:none;border-radius:10px;font-size:14px;font-weight:700;letter-spacing:.01em;">
                ${escapeHtml(linkLabel || 'Otevřít')}
              </a>
            </div>
            <div style="font-size:12px;color:#6f6f78;margin-top:14px;word-break:break-all;">${escapeHtml(cLink)}</div>` : ''}
          ${flyerHtml('#2a2a30', cLink)}
        </td></tr>
        <tr><td style="height:18px;line-height:18px;font-size:0;">&nbsp;</td></tr>
      </table>
    </td></tr>
  </table>
  ${pixelImg}
</body></html>`;
  }

  // ── Laundromat Tycoon (hra) — tmavá grafika, bez odkazu na Best Series ──
  if (brand === 'game' || brand === 'game:en') {
    const gEn = brand === 'game:en';
    const gLink = link && link.startsWith('http') ? link : null;
    const bodyHtml = body ? escapeHtml(body).replace(/\n/g, '<br>') : '';
    return `<!DOCTYPE html>
<html lang="${gEn ? 'en' : 'cs'}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:0;background:#0a0e1a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#eaf2ff;">
  ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}${"&zwnj;&nbsp;".repeat(70)}</div>` : ''}
  <table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0a0e1a" style="background:#0a0e1a;padding:32px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" border="0" bgcolor="#121a30" style="max-width:560px;width:100%;background:#121a30;border:1px solid #243256;border-radius:18px;overflow:hidden;">
        <tr><td bgcolor="#2563eb" style="padding:24px 34px;background:#2563eb;background-image:linear-gradient(135deg,#1d4ed8,#7c3aed);">
          <div style="font-size:22px;font-weight:800;letter-spacing:.04em;color:#ffffff;">🧺 LAUNDROMAT TYCOON</div>
          <div style="font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#dbe8ff;margin-top:6px;">${gEn ? 'Proof of payment' : 'Doklad o platbě'}</div>
        </td></tr>
        <tr><td style="padding:28px 34px 6px;">
          <div style="font-size:22px;font-weight:800;color:#ffffff;line-height:1.3;">${escapeHtml(title || '')}</div>
        </td></tr>
        <tr><td style="padding:10px 34px 8px;">
          ${bodyHtml ? `<div style="font-size:15px;line-height:1.7;color:#b4c2de;">${bodyHtml}</div>` : ''}
          ${gLink ? `<div style="margin:26px 0 8px;"><a href="${escapeHtml(gLink)}" style="display:inline-block;padding:13px 26px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:11px;font-size:14px;font-weight:700;">${escapeHtml(linkLabel || 'Otevřít')} →</a></div>` : ''}
        </td></tr>
        <tr><td style="height:18px;line-height:18px;font-size:0;">&nbsp;</td></tr>
      </table>
    </td></tr>
  </table>
  ${pixelImg}
</body></html>`;
  }

  // ── Best Series 2.0 brand: tmavý design jako web (www.bestseries2.cz) – tmavé pozadí, modro-fialové přechody,
  //    štítek BEST SERIES 2.0, bílý titulek, gradientové tlačítko. Platí pro všechny e-maily odesílané z BS2.
  if (brand === 'bs2') {
    const bLink = noLink ? null : (link && link.startsWith('http') ? link : null);
    const bodyHtml = body ? escapeHtml(body).replace(/\n/g, '<br>') : '';
    return `<!DOCTYPE html>
<html lang="cs"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:0;background:#04060c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#eaf2ff;">
  ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}${"&zwnj;&nbsp;".repeat(70)}</div>` : ''}
  <table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#04060c" style="background:#04060c;padding:32px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" border="0" bgcolor="#0b1222" style="max-width:560px;width:100%;background:#0b1222;border:1px solid #1e2a44;border-radius:18px;overflow:hidden;">
        <tr><td bgcolor="#070b16" style="background:#070b16;padding:22px 34px;">
          <table cellpadding="0" cellspacing="0" border="0"><tr>
            <td style="width:40px;height:40px;background:#3a6cf5;background-image:linear-gradient(135deg,#4fd1ff,#3a6cf5 55%,#7c5cff);border-radius:12px;padding:2px;">
              <div style="width:36px;height:36px;line-height:36px;text-align:center;background:#0d1730;border-radius:10px;color:#4fd1ff;font-size:22px;font-weight:800;font-family:Arial,Helvetica,sans-serif;">B</div>
            </td>
            <td style="padding-left:12px;">
              <div style="font-size:19px;font-weight:800;letter-spacing:-.01em;color:#ffffff;line-height:1.1;">Best Series <span style="color:#7c9cff;">2.0</span></div>
              <div style="font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:#7a8aa6;margin-top:4px;">www.bestseries2.cz</div>
            </td>
          </tr></table>
        </td></tr>
        <tr><td style="height:3px;line-height:3px;font-size:0;background:#3a6cf5;background-image:linear-gradient(90deg,#4fd1ff,#3a6cf5 55%,#7c5cff);">&nbsp;</td></tr>
        <tr><td style="padding:28px 34px 4px;">
          <span style="display:inline-block;padding:4px 11px;border:1px solid #27406a;border-radius:999px;font-size:10px;letter-spacing:.16em;text-transform:uppercase;color:#8ea2c2;background:#0d1730;"><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:#2fe3a0;margin-right:7px;vertical-align:middle;"></span>Best Series 2.0</span>
        </td></tr>
        <tr><td style="padding:14px 34px 6px;">
          <div style="font-size:22px;font-weight:800;color:#ffffff;line-height:1.3;letter-spacing:-.01em;">${escapeHtml(title || '')}</div>
        </td></tr>
        <tr><td style="padding:10px 34px 8px;">
          ${bodyHtml ? `<div style="font-size:15px;line-height:1.7;color:#aebbd6;">${bodyHtml}</div>` : ''}
          ${bLink ? `<div style="margin:26px 0 8px;"><a href="${escapeHtml(bLink)}" style="display:inline-block;padding:13px 26px;background:#3a6cf5;background-image:linear-gradient(90deg,#1e86e0,#3a6cf5 55%,#7c5cff);color:#ffffff;text-decoration:none;border-radius:11px;font-size:14px;font-weight:700;">${escapeHtml(linkLabel || 'Otevřít')} →</a></div>
            <div style="font-size:12px;color:#5f6f8f;margin-top:10px;word-break:break-all;">${escapeHtml(bLink)}</div>` : ''}
          ${flyerHtml('#1e2a44', bLink)}
        </td></tr>
        <tr><td style="height:18px;line-height:18px;font-size:0;">&nbsp;</td></tr>
      </table>
    </td></tr>
  </table>
  ${pixelImg}
</body></html>`;
  }

  // ── Prádlomaty brand (modrá grafika jako stránka specialisty / leták) ─────
  // ── Laundry Unlimited (administrace, partnerský portál): vlastní značka, bez patičky HolyOS ──
  if (brand === 'laundry-unlimited') {
    // Vzhled podle webu laundry-unlimited.com (tmavé pozadí, azurová). Kompatibilní s Outlookem:
    // barvy přes bgcolor (Outlook ignoruje gradienty), tlačítko = buňka tabulky (ne padding na <a>), bez vypsané dlouhé URL.
    const lPath = noLink ? '' : (link && link.startsWith('http') ? link : '');
    const lBody = body ? escapeHtml(body)
      .replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '<a href="$1" style="color:#22d3ee;text-decoration:underline;">$1</a>')
      .replace(/\n/g, '<br>') : '';
    const F = "font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,Roboto,Helvetica,Arial,sans-serif;";
    return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light"></head>
<body style="margin:0;padding:0;background:#04080f;${F}color:#e6edf7;">
  ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}${"&zwnj;&nbsp;".repeat(70)}</div>` : ''}
  <table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#04080f" style="background:#04080f;">
    <tr><td align="center" style="padding:34px 14px;">
      <table width="580" cellpadding="0" cellspacing="0" border="0" bgcolor="#0b1424" style="max-width:580px;width:100%;background:#0b1424;border:1px solid #1f3150;border-radius:20px;">
        <tr><td style="padding:28px 36px 22px;border-bottom:1px solid #1f3150;">
          <table cellpadding="0" cellspacing="0" border="0"><tr>
            <td width="34" height="34" align="center" valign="middle" style="width:34px;height:34px;border:3px solid #22d3ee;border-radius:50%;font-size:0;line-height:0;">&nbsp;</td>
            <td style="padding-left:14px;${F}">
              <div style="font-size:22px;font-weight:300;letter-spacing:.22em;color:#ffffff;line-height:1;">LAUNDRY</div>
              <div style="font-size:9px;font-weight:600;letter-spacing:.62em;color:#8fa3c2;line-height:1;margin-top:5px;">UNLIMITED</div>
            </td>
          </tr></table>
        </td></tr>
        <tr><td style="padding:30px 36px 6px;${F}">
          <div style="font-size:24px;font-weight:300;color:#ffffff;line-height:1.3;">${escapeHtml(title || '')}</div>
        </td></tr>
        <tr><td style="padding:14px 36px 6px;${F}">
          ${lBody ? `<div style="font-size:15px;line-height:1.7;color:#c3cfe3;">${lBody}</div>` : ''}
          ${lPath ? `
            <table cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 10px;"><tr>
              <td align="center" bgcolor="#22d3ee" style="background:#22d3ee;border-radius:999px;padding:15px 34px;">
                <a href="${escapeHtml(lPath)}" target="_blank" style="${F}font-size:16px;font-weight:700;color:#04121f;text-decoration:none;display:inline-block;">${escapeHtml(linkLabel || 'Otevřít')} &rarr;</a>
              </td>
            </tr></table>` : ''}
        </td></tr>
        <tr><td style="padding:26px 36px 28px;${F}">
          <div style="height:1px;line-height:1px;font-size:0;background:#1f3150;">&nbsp;</div>
          <div style="font-size:12px;color:#6f84a6;margin-top:16px;line-height:1.6;"><b style="color:#c3cfe3;">Laundry Unlimited</b> &middot; <a href="https://laundry-unlimited.com" style="color:#22d3ee;text-decoration:none;">laundry-unlimited.com</a></div>
        </td></tr>
      </table>
    </td></tr>
  </table>
  ${pixelImg}
</body></html>`;
  }

  if (brand === 'pradlomaty' || String(brand || '').startsWith('laundromats')) {
    // Mimo Česko (brand 'laundromats:<jazyk>') = značka LAUNDROMATS a texty šablony v jazyce leadu
    const lLang = String(brand).startsWith('laundromats') ? (String(brand).split(':')[1] || 'en') : null;
    const lt = lLang ? (LAUNDRO_TXT[lLang] || LAUNDRO_TXT.en) : null;
    const site = lLang ? 'https://www.laundromats.eu' : 'https://pradlomaty.info';
    const pLink = noLink ? '' : (link && link.startsWith('http') ? link : site + (link || ''));
    const inlineBtn = pLink ? `</div><div style="margin:18px 0 18px;"><a href="${escapeHtml(pLink)}" style="display:inline-block;padding:14px 28px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:10px;font-size:15px;font-weight:700;">${escapeHtml(linkLabel || 'Otevřít')}</a></div><div style="font-size:15px;line-height:1.7;color:#334867;">` : '';
    // [[tlacitko]] v textu zprávy = tlačítko s odkazem na tomto místě (tolerantní k překladu značky)
    const boldMd = (t) => lLang ? t.replace(/(^|[\s(>])\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*(?=$|[\s.,!?:;)<])/g, '$1<strong>$2</strong>').replace(/(^|[\s(>])\*(?!\s)([^*\n]+?)(?<!\s)\*(?=$|[\s.,!?:;)<])/g, '$1<strong>$2</strong>') : t;
    const bodyHtml = body ? boldMd(escapeHtml(body)).replace(/(?:<br>|\n)*\[\[\s*(?:tlacitko|tlačítko|button|przycisk|knopf|gomb|buton|bottone|boton|bouton)\s*\]\](?:<br>|\n)*/gi, inlineBtn).replace(/\n/g, '<br>') : '';
    const brandTitle = lLang ? '💧 LAUNDROMATS 💧' : '💧 PRÁDLOMATY 💧';
    const brandSub = lt ? lt.sub : 'Samoobslužné prádelny';
    return `<!DOCTYPE html>
<html lang="${lLang || 'cs'}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"></head>
<body style="margin:0;padding:0;background:#eaf2ff;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0f2444;">
  ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}${"&zwnj;&nbsp;".repeat(70)}</div>` : ''}
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eaf2ff;padding:32px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #cfe0fb;border-radius:18px;overflow:hidden;">
        <tr><td style="padding:26px 34px;background:linear-gradient(135deg,#1d4ed8,#3b82f6);">
          <div style="font-size:22px;font-weight:800;letter-spacing:.04em;color:#ffffff;">${brandTitle}</div>
          <div style="font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#dbe8ff;margin-top:6px;">${escapeHtml(brandSub)}</div>
        </td></tr>
        <tr><td style="padding:30px 34px 8px;">
          <div style="font-size:22px;font-weight:700;color:#0f2444;line-height:1.3;">${escapeHtml(title || '')}</div>
        </td></tr>
        <tr><td style="padding:14px 34px 4px;">
          ${bodyHtml ? `<div style="font-size:15px;line-height:1.7;color:#334867;">${bodyHtml}</div>` : ''}
          ${pLink ? `
            <div style="margin:26px 0 8px;">
              <a href="${escapeHtml(pLink)}" style="display:inline-block;padding:14px 28px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:10px;font-size:15px;font-weight:700;">
                ${escapeHtml(linkLabel || 'Otevřít')}
              </a>
            </div>
            <div style="font-size:12px;color:#6b7d99;margin-top:14px;word-break:break-all;">${escapeHtml(pLink)}</div>` : ''}
          ${Array.isArray(buttons) && buttons.length ? `<div style="margin:24px 0 6px;">${buttons.filter((b) => b && b.href).map((b) => `<a href="${escapeHtml(b.href)}" style="display:inline-block;margin:0 10px 10px 0;padding:13px 22px;background:${escapeHtml(b.bg || '#2563eb')};color:#ffffff;text-decoration:none;border-radius:10px;font-size:15px;font-weight:700;">${escapeHtml(b.label || 'Otevřít')}</a>`).join('')}</div>` : ''}
          ${flyerHtml('#cfe0fb', pLink)}
        </td></tr>
        <tr><td style="height:18px;line-height:18px;font-size:0;">&nbsp;</td></tr>
      </table>
    </td></tr>
  </table>
  ${pixelImg}
</body></html>`;
  }

  // ── Best Series / Výběry brand (bez HolyOS) ───────────────────────────────
  if (brand === 'vybery' || brand === 'bestseries') {
    // rawHtml = hotový (důvěryhodný) HTML obsah sestavený serverem → neescapuje se.
    const bodyHtml = rawHtml ? String(rawHtml) : (body ? escapeHtml(body).replace(/\n/g, '<br>') : '');
    const subtitle = brand === 'vybery' ? 'Výběry' : '';
    const bLink = noLink ? '' : (link && link.startsWith('http') ? link : (appUrl ? appUrl.replace(/\/$/, '') + (link || '') : link)); // noLink = bez tlačítka a odkazu (zákaznické e-maily)
    return `<!DOCTYPE html>
<html lang="cs"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:0;background:#08080a;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#e9e9ec;">
  ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}${"&zwnj;&nbsp;".repeat(70)}</div>` : ''}
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#08080a;padding:32px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#141418;border:1px solid #26262c;border-radius:18px;overflow:hidden;">
        <tr><td style="padding:28px 34px 20px;border-bottom:1px solid #222228;">
          <div style="display:inline-block;width:34px;height:34px;border-radius:9px;background:linear-gradient(135deg,#e6cf92,#c9a24b);color:#241c05;text-align:center;line-height:34px;font-weight:900;font-size:17px;vertical-align:middle;">B</div>
          <span style="font-size:18px;font-weight:800;letter-spacing:.04em;color:#f4f4f6;margin-left:10px;vertical-align:middle;">BEST SERIES</span>
          ${subtitle ? `<span style="font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#c9a24b;margin-left:8px;vertical-align:middle;">${escapeHtml(subtitle)}</span>` : ''}
        </td></tr>
        <tr><td style="padding:28px 34px 8px;">
          <div style="font-size:22px;font-weight:600;color:#f4f4f6;line-height:1.3;">${escapeHtml(title || '')}</div>
        </td></tr>
        <tr><td style="padding:14px 34px 4px;">
          ${bodyHtml ? `<div style="font-size:15px;line-height:1.7;color:#b9b9c0;">${bodyHtml}</div>` : ''}
          ${bLink ? `
            <div style="margin:26px 0 8px;">
              <a href="${escapeHtml(bLink)}" style="display:inline-block;padding:14px 26px;background:#c9a24b;color:#0a0a0c;text-decoration:none;border-radius:10px;font-size:14px;font-weight:700;">${escapeHtml(linkLabel || 'Otevřít')}</a>
            </div>
            <div style="font-size:12px;color:#6f6f78;margin-top:14px;word-break:break-all;">${escapeHtml(bLink)}</div>` : ''}
        </td></tr>
        <tr><td style="height:18px;line-height:18px;font-size:0;">&nbsp;</td></tr>
      </table>
    </td></tr>
  </table>
  ${pixelImg}
</body></html>`;
  }

  return `<!DOCTYPE html>
<html lang="cs"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;padding:0;background:#f4f4f7;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;color:#333;">
  ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(preheader)}${"&zwnj;&nbsp;".repeat(70)}</div>` : ''}
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f7;padding:24px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,0.05);">
        <tr><td style="background:linear-gradient(135deg,#6c5ce7,#3b82f6);padding:20px 28px;color:#fff;">
          <div style="font-size:12px;opacity:0.85;letter-spacing:1px;text-transform:uppercase;">HolyOS</div>
          <div style="font-size:20px;font-weight:600;margin-top:4px;">${escapeHtml(title || 'Nová notifikace')}</div>
        </td></tr>
        <tr><td style="padding:24px 28px;">
          ${body ? `<div style="font-size:14px;line-height:1.6;color:#444;">${escapeHtml(body).replace(/\n/g, '<br>')}</div>` : ''}
          ${fullLink ? `
            <div style="margin-top:20px;">
              <a href="${escapeHtml(fullLink)}" style="display:inline-block;padding:10px 20px;background:#6c5ce7;color:#fff;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;">
                ${escapeHtml(linkLabel)}
              </a>
            </div>` : ''}
        </td></tr>
        <tr><td style="padding:14px 28px;background:#fafafc;border-top:1px solid #eee;font-size:11px;color:#888;text-align:center;">
          Tento email ti zaslal HolyOS · Řízení výroby · Best Series<br>
          <a href="${escapeHtml(appUrl || '#')}" style="color:#6c5ce7;text-decoration:none;">Otevřít aplikaci</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

/**
 * Pošle email. Vrací { sent: bool, skipped: string? }.
 * Nikdy nevyhodí chybu — chyba se jen zaloguje.
 *
 * Pořadí cest:
 *   1) Pokud je předán `from` a Microsoft Graph je nakonfigurovaný (Azure App z Fáze 3
 *      s permission Mail.Send), použij Graph send-as jménem `from`. Tj. e-mail
 *      odejde z mailboxu té osoby (s Sent Items v jejím Outlooku).
 *   2) Jinak SMTP (nodemailer s SMTP_HOST/USER/PASS z .env).
 *
 * @param {Object} args
 * @param {string} args.to
 * @param {string} args.subject
 * @param {string} args.body            Plain text body (HTML se vyrenderuje šablonou)
 * @param {string} [args.from]          UPN odesílatele (pro Graph send-as). Když chybí,
 *                                      použije se SMTP_FROM/SMTP_USER.
 * @param {string} [args.link]          Volitelný odkaz na akci v UI
 * @param {string} [args.linkLabel]
 * @param {string} [args.preheader]
 * @param {Array}  [args.attachments]   Pole attachments [{ filename, content, contentType }]
 *                                      Použito mj. pro PDF fakturu (Fáze 6).
 */
// Pojistka: AppSetting customer_emails_paused = 'true' → e-maily zákazníkům (objednávky, doklady,
// faktury, upomínky) se NEODEŠLOU. Volající musí předat audience: 'customer'. Interní/Compounder e-maily nejsou dotčeny.
const CUSTOMER_MAIL_PAUSE_KEY = 'customer_emails_paused';
async function isCustomerMailPaused() {
  try { const { getSetting } = require('./settings'); return (await getSetting(CUSTOMER_MAIL_PAUSE_KEY, { type: 'boolean', defaultValue: false })) === true; } catch (e) { return false; }
}

async function sendMail({ to, cc, subject, body, from, fromName, link, linkLabel, preheader, noLink, attachments, brand, replyTo, trackingPixel, flyerUrl, rawHtml, buttons, stitek, poznamka, deliveryReceipt, audience, leadId, campaignId, unsubscribe, lang, onlySes, manual }) {
  if (!to) return { sent: false, skipped: 'no-recipient' };
  // Hra: anglický hráč dostane anglickou hlavičku e-mailu
  if (brand === 'game' && String(lang || '').toLowerCase().slice(0, 2) === 'en') brand = 'game:en';
  // Prádlomaty mimo Česko → značka LAUNDROMATS (hlavička šablony i jméno odesílatele)
  let unsubLabel = 'Odhlásit odběr';
  if (String(brand || '').startsWith('laundromats:')) unsubLabel = (LAUNDRO_TXT[String(brand).split(':')[1]] || LAUNDRO_TXT.en).unsub;
  if (brand === 'pradlomaty') { const ll = laundroLang({ lang, from, link, body, subject }); if (ll) { brand = 'laundromats:' + ll; unsubLabel = (LAUNDRO_TXT[ll] || LAUNDRO_TXT.en).unsub; if (!fromName || /PR[ÁA]DLOMATY/i.test(fromName)) fromName = '💧 LAUNDROMATS 💧'; } }
  // manual: true = ruční odeslání tlačítkem uživatele (např. IT dotazník / Nayax v detailu objednávky) → pauza se neuplatní
  if (audience === 'customer' && !manual && await isCustomerMailPaused()) {
    console.warn(`[Email] POZASTAVENO (customer_emails_paused) — neodesláno → ${to}: ${subject}`);
    return { sent: false, skipped: 'customer-emails-paused', error: 'E-maily zákazníkům jsou pozastaveny (přepínač v Prodejních objednávkách)' };
  }

  // 00) Amazon SES brána (env SMTP_* + SES_CONFIGURATION_SET, src/mailer.js): jen e-maily od adresy SMTP_FROM
  try { const M = require('./ses/mailer'); if (M.isConfigured()) { const sesS = from ? await M.sesSenderFor(from) : null; const sf = sesS ? sesS.raw : M.smtpConf().from; const useSes = !!sesS; // SES jen pro odesílatele SES (SMTP_FROM + další v Nastavení) – ostatní cesty (M365 Graph) beze změny
    if (useSes) {
      const EL = require('./ses/email-log');
      // unsubscribe: false = bez patičky, string s https = vlastní odhlašovací odkaz (rozesílky BS2 mají svůj seznam vyřazených)
      const unsubUrl = unsubscribe === false ? null : (typeof unsubscribe === 'string' && /^https:\/\//.test(unsubscribe) ? unsubscribe : EL.unsubscribeUrl(to));
      let html = renderEmailHtml({ title: subject, body, link, linkLabel, preheader, noLink, brand, trackingPixel, flyerUrl, rawHtml, buttons, stitek, poznamka });
      if (unsubUrl) html = html.replace(/<\/body>/i, '<div style="text-align:center;font-size:11px;color:#6b7d99;padding:10px 0 18px"><a href="' + unsubUrl + '" style="color:#6b7d99;text-decoration:underline">' + escapeHtml(unsubLabel) + '</a></div></body>');
      const fa = parseAddrLite(sf); const fromHeader = fromName ? '"' + String(fromName).replace(/"/g, '') + '" <' + fa.address + '>' : sf;
      const r = await M.sendEmail({ to, subject, html, from: fromHeader, replyTo, inlineImages: brand === 'elvios' ? [{ path: require('path').join(__dirname, 'email-assets', 'elvios-hlavicka.png'), filename: 'elvios-corp.png' }].concat(/cid:img1/.test(html) ? [{ path: require('path').join(__dirname, 'email-assets', 'elvios-tlacitko-prihlasit.png'), filename: 'prihlasit.png' }] : []) : [], attachments }); await EL.logMessage(r, { to, subject, campaignId: campaignId || (brand ? 'brand:' + brand : null), leadId });
      if (r.ok) { console.log('[Email] odesláno přes Amazon SES → ' + to + (r.simulated ? ' (simulace)' : '')); return { sent: true, via: 'ses', from: fa.address, messageId: r.messageId, sesMessageId: r.sesMessageId, simulated: !!r.simulated }; }
      console.error('[Email] SES odeslání selhalo:', r.error);
      // onlySes = hromadná rozesílka: nesmí se tiše přelít do M365 ani SMTP zálohy (jiná cesta = jiný
      // odesílatel, žádné sledování a rozbité odhlašování) a volající musí vidět SKUTEČNOU chybu SES,
      // ne až „535" ze záložního SMTP, které ji dřív přebíjelo.
      if (onlySes) return { sent: false, via: 'ses', error: 'Amazon SES: ' + (r.error || 'odeslání selhalo') };
    } else if (onlySes) { return { sent: false, error: 'Odesílatel ' + (from || '—') + ' není mezi odesílateli Amazon SES.' }; } } else if (onlySes) { return { sent: false, error: 'Amazon SES není nastavené.' }; } } catch (e) { console.error('[Email] SES:', e.message); if (onlySes) return { sent: false, error: 'Amazon SES: ' + e.message }; }

  // 0) SMTP brána z Centra reklamy (Brevo / Amazon SES / M365 SMTP) – pokud je `from` její adresa (nebo from chybí a brána je výchozí)
  try { const gw = await getGateway(); if (gw && gw.host && gw.from && (!from || sameAddr(from, gw.from) || (gw.default_for_all && !from))) { const r = await sendViaGateway(gw, { to, cc, subject, body, link, linkLabel, preheader, noLink, attachments, brand, replyTo, trackingPixel, flyerUrl, rawHtml, buttons, fromName }); if (r.sent) return r; console.error('[Email] SMTP brána selhala, zkouším další cestu:', r.error); } } catch (e) { console.error('[Email] SMTP brána:', e.message); }

  // 1) Microsoft Graph send-as (preferovaná cesta pokud je `from` zadán a Graph
  //    je nakonfigurovaný — tedy Azure App z Fáze 3 s Mail.Send permission)
  let graphError = null;
  let graphConfigured = false;
  if (from) {
    try {
      const msGraph = require('./ms-graph-client');
      if (msGraph.isConfigured && msGraph.isConfigured()) {
        graphConfigured = true;
        const html = renderEmailHtml({ title: subject, body, link, linkLabel, preheader, noLink, brand, trackingPixel, flyerUrl, rawHtml, buttons, stitek, poznamka });
        await msGraph.sendMailAs(from, {
          to,
          cc: cc || undefined,
          subject: subject || 'HolyOS — notifikace',
          textBody: body ? body + (link ? `\n\n${link}` : '') : '',
          htmlBody: html,
          attachments: Array.isArray(attachments) ? attachments : undefined,
          fromName: fromName || undefined,
          replyTo: replyTo || undefined,
          deliveryReceipt: !!deliveryReceipt,
        });
        console.log(`[Email] odesláno přes Graph → ${to} (from ${from}${fromName ? ' / ' + fromName : ''})`);
        return { sent: true, via: 'graph', from };
      }
    } catch (e) {
      graphError = (e && e.message) || String(e);
      console.error('[Email] Graph sendMailAs selhal (from ' + from + '):', graphError);
      // Spadnout dolů na SMTP
    }
  }

  // 2) SMTP fallback
  const tx = getTransporter();
  if (!tx) {
    // Vrať skutečnou příčinu: buď chyba Graphu (schránka není autorizovaná / neexistuje),
    // nebo že Graph není nakonfigurovaný a SMTP chybí.
    const why = graphError
      ? ('Graph odmítl odeslat z ' + from + ': ' + graphError)
      : (from && !graphConfigured ? 'Graph není nakonfigurovaný a SMTP chybí'
        : (!from ? 'Chybí odesílatel (from) a SMTP není nastavený' : 'SMTP není nastavený'));
    return { sent: false, skipped: 'no-transporter', error: why };
  }

  var baseFrom = from || process.env.SMTP_FROM || process.env.SMTP_USER || 'holyos@localhost';
  // Když je zadané jméno odesílatele a adresa není už ve formátu "Jméno <adresa>", slož ho.
  const fromHeader = (fromName && baseFrom.indexOf('<') < 0) ? `"${fromName}" <${baseFrom}>` : baseFrom;

  try {
    const mailOpts = {
      from: fromHeader,
      to,
      cc: cc || undefined,
      replyTo: replyTo || undefined,
      subject: subject || 'HolyOS — notifikace',
      text: body ? body + (link ? `\n\n${link}` : '') : '',
      html: renderEmailHtml({ title: subject, body, link, linkLabel, preheader, noLink, brand, trackingPixel, flyerUrl, rawHtml, buttons, stitek, poznamka }),
    };
    if (Array.isArray(attachments) && attachments.length > 0) {
      mailOpts.attachments = attachments;
    }
    const info = await tx.sendMail(mailOpts);
    return { sent: true, via: 'smtp', messageId: info.messageId };
  } catch (e) {
    console.error('[Email] SMTP odeslání na', to, 'selhalo:', e.message);
    return { sent: false, skipped: 'send-failed', error: e.message };
  }
}

module.exports = { sendMail, renderEmailHtml, LAUNDRO_TXT, isCustomerMailPaused, CUSTOMER_MAIL_PAUSE_KEY, getGateway, testGateway, GATEWAY_KEY };
