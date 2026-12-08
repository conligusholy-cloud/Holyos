// =============================================================================
// HolyOS — Autentizace middleware (JWT)
// =============================================================================

const jwt = require('jsonwebtoken');
const { prisma } = require('../config/database');

const JWT_SECRET = require('../config/secrets').jwtSecret();
const JWT_EXPIRY = process.env.JWT_EXPIRY || '24h';

/**
 * Vygeneruje JWT token pro uživatele
 */
function generateToken(user, extra) {
  return jwt.sign(
    Object.assign({
      id: user.id,
      username: user.username,
      display_name: user.display_name || user.username,
      role: user.role,
      is_super_admin: user.is_super_admin,
      tv: user.token_version || 0, // verze tokenu — po zvýšení u uživatele token přestane platit
    }, extra || {}),
    JWT_SECRET,
    { expiresIn: JWT_EXPIRY }
  );
}

/**
 * Přečte a ověří JWT z cookie/headeru bez DB dotazu. Vrací payload nebo null.
 * Používá se pro lehký "sales gate" middleware.
 */
function peekToken(req) {
  try {
    let token = null;
    const auth = req.headers && req.headers.authorization;
    if (auth && auth.startsWith('Bearer ')) token = auth.slice(7);
    else if (req.cookies && req.cookies.token) token = req.cookies.token;
    if (!token) return null;
    return jwt.verify(token, JWT_SECRET);
  } catch (e) { return null; }
}

/**
 * Middleware — vyžaduje platný JWT token
 */
async function requireAuth(req, res, next) {
  try {
    // Získej token z Authorization header nebo cookie
    let token = null;

    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    } else if (req.cookies && req.cookies.token) {
      token = req.cookies.token;
    }

    if (!token) {
      return res.status(401).json({ error: 'Nepřihlášen — chybí token' });
    }

    // Ověř token
    const decoded = jwt.verify(token, JWT_SECRET);

    // Načti uživatele z DB
    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      include: { person: true },
    });

    if (!user) {
      return res.status(401).json({ error: 'Uživatel neexistuje' });
    }
    // Token vydaný před změnou hesla / role / „odhlásit všude" už neplatí (staré tokeny bez tv = verze 0)
    if ((decoded.tv || 0) !== (user.token_version || 0)) {
      return res.status(401).json({ error: 'Přihlášení vypršelo — přihlaste se znovu' });
    }

    // Povinné 2FA: po odkladu smí uživatel bez 2FA jen na /api/auth/* (nastavení 2FA, odhlášení, /me)
    try {
      const tf = await require('../services/two-factor-policy').statusFor(user);
      if (tf.enforced && !String(req.originalUrl || '').startsWith('/api/auth/')) {
        return res.status(403).json({ error: 'Zapněte si dvoufaktorové ověření (Zabezpečení účtu), jinak nelze pokračovat.', code: '2FA_REQUIRED' });
      }
    } catch (e) { /* politika nesmí shodit přihlášení */ }

    // Přidej uživatele do requestu
    req.user = {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role,
      isSuperAdmin: user.is_super_admin || (user.person && user.person.is_super_admin),
      person: user.person,
    };
    try { require('../services/audit-context').setUser(req.user); } catch (e) { /* audit je best-effort */ }

    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token vypršel' });
    }
    if (err.name === 'JsonWebTokenError') {
      return res.status(401).json({ error: 'Neplatný token' });
    }
    next(err);
  }
}

/**
 * Middleware — vyžaduje admin roli
 */
function requireAdmin(req, res, next) {
  if (!req.user || (req.user.role !== 'admin' && !req.user.isSuperAdmin)) {
    return res.status(403).json({ error: 'Přístup odmítnut — vyžadována role admin' });
  }
  next();
}

/**
 * Middleware — vyžaduje super admin oprávnění.
 */
function requireSuperAdmin(req, res, next) {
  if (!req.user || !req.user.isSuperAdmin) {
    return res.status(403).json({ error: 'Přístup odmítnut — vyžadováno oprávnění super admin' });
  }
  next();
}

/**
 * Middleware — přístup pro externí integrace přes statický API klíč
 * NEBO standardní JWT (cookie / Bearer).
 *
 * Klíč se nastavuje v env proměnné SLOT_CALENDAR_API_KEY. Kolega ho posílá
 * v hlavičce X-API-Key. Pokud klíč sedí, nastaví se req.user s isApiKey: true.
 */
async function requireAuthOrApiKey(req, res, next) {
  const validApiKey = process.env.SLOT_CALENDAR_API_KEY;
  const providedKey = req.headers['x-api-key'];

  if (validApiKey && providedKey && require('../config/secrets').safeEqual(providedKey, validApiKey)) {
    req.user = {
      id: null,
      username: 'api-key',
      displayName: 'External API consumer',
      role: 'api',
      isApiKey: true,
    };
    return next();
  }

  // Fallback na standardní JWT auth
  return requireAuth(req, res, next);
}

/**
 * Middleware — volitelná autentizace (nepřeruší pokud chybí token)
 */
async function optionalAuth(req, res, next) {
  try {
    let token = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    } else if (req.cookies && req.cookies.token) {
      token = req.cookies.token;
    }

    if (token) {
      const decoded = jwt.verify(token, JWT_SECRET);
      const user = await prisma.user.findUnique({ where: { id: decoded.id }, include: { person: true } });
      if (user && (decoded.tv || 0) === (user.token_version || 0)) {
        req.user = {
          id: user.id,
          username: user.username,
          displayName: user.display_name,
          role: user.role,
          isSuperAdmin: user.is_super_admin || (user.person && user.person.is_super_admin),
        };
      }
    }
  } catch {
    // Token neplatný — pokračujeme bez usera
  }
  next();
}

// ─── Kiosk zařízení (tablety na hale) ────────────────────────────────────────
// Kiosk nemá přihlášeného uživatele — pracovník se hlásí čipem. Aby API výroby nemusela
// zůstat otevřená všem, dostane tablet od admina dlouhodobý klíč (cookie kiosk_token,
// JWT s kiosk:true, platnost 1 rok). Klíč pustí JEN na vyjmenované kioskové adresy.
// Zneplatnění všech klíčů najednou: zvýšit env KIOSK_KEY_VERSION (výchozí 1).
const KIOSK_DAYS = 365;
const kioskVersion = () => String(process.env.KIOSK_KEY_VERSION || '1');
function generateKioskToken(by) {
  return jwt.sign({ kiosk: true, kv: kioskVersion(), by: by || null }, JWT_SECRET, { expiresIn: KIOSK_DAYS + 'd' });
}
function peekKiosk(req) {
  try {
    const t = req.cookies && req.cookies.kiosk_token;
    if (!t) return null;
    const p = jwt.verify(t, JWT_SECRET);
    return p && p.kiosk && String(p.kv) === kioskVersion() ? p : null;
  } catch (e) { return null; }
}
/**
 * Middleware — přihlášený uživatel, NEBO kiosk zařízení na povolené adrese.
 * isKioskPath(req) → true pro adresy, které kiosk smí volat.
 */
function requireAuthOrKiosk(isKioskPath) {
  return function (req, res, next) {
    if (!peekToken(req) && isKioskPath(req) && peekKiosk(req)) { req.kiosk = true; return next(); }
    return requireAuth(req, res, next);
  };
}

module.exports = {
  generateToken,
  generateKioskToken,
  peekKiosk,
  requireAuthOrKiosk,
  KIOSK_DAYS,
  peekToken,
  requireAuth,
  requireAuthOrApiKey,
  requireAdmin,
  requireSuperAdmin,
  optionalAuth,
  JWT_SECRET,
};
