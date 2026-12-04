/**
 * middleware/auth.js — Request authentication and authorisation.
 *
 * Every /api route except the public auth endpoints and the health check
 * requires a signed-in session. The session token travels only in the
 * HttpOnly nrldc_session cookie (utils/cookies.js), never in page-readable
 * storage, and names a row in the sessions table (auth/sessions.js) that must
 * still be open. Routes read the caller's identity from `req.auth` — never
 * from a client-supplied `username` field.
 */

const pool = require('../db');
const { verifyToken } = require('../auth/tokens');
const { checkSession } = require('../auth/sessions');
const { readSessionCookie, clearSessionCookie } = require('../utils/cookies');

/**
 * While an account still has a password someone else chose, these are all it
 * may do: find out who it is, choose its own password, and sign out.
 */
function allowedWhilePasswordChangeDue(req, username) {
  const path = req.originalUrl.split('?')[0].toLowerCase();
  return path === '/api/auth/session'
    || path === '/api/auth/logout'
    || path === `/api/users/${encodeURIComponent(username).toLowerCase()}/profile`
    || path === `/api/users/${username.toLowerCase()}/profile`;
}

/** Rejects the request unless it belongs to an open, unexpired session. */
async function requireAuth(req, res, next) {
  const token = readSessionCookie(req);
  const claims = token ? verifyToken(token) : null;
  if (!claims) {
    return res.status(401).json({ error: 'Please sign in to continue.' });
  }

  try {
    const session = await checkSession(claims, { background: req.get('x-activity') === 'background' });
    if (!session.ok) {
      clearSessionCookie(res);
      return res.status(401).json({ error: session.error });
    }

    // Re-read the account so a locked, deleted or demoted user cannot keep
    // using a session that was opened before the change.
    const result = await pool.query(
      `SELECT username, role, region, locked, energy_category, wbes_acronym, qca_name, must_change_password
         FROM users WHERE username = $1`,
      [claims.username]
    );
    if (result.rows.length === 0) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Please sign in to continue.' });
    }
    const user = result.rows[0];
    if (user.locked) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Your account is locked. Please contact the Admin.' });
    }
    if (user.must_change_password && !allowedWhilePasswordChangeDue(req, user.username)) {
      return res.status(403).json({
        error: 'You must choose a new password before continuing.',
        mustChangePassword: true,
      });
    }
    req.auth = user;
    req.token = claims;      // carries the session id (jti), used by logout
    next();
  } catch (err) {
    console.error('[AUTH MIDDLEWARE]', err);
    // 42P01 is "relation does not exist" — the schema is behind the code, and
    // the fix is a migration rather than anything the user can do.
    if (err.code === '42P01') {
      console.error('[AUTH MIDDLEWARE] The database schema is out of date. Run: ./nrldc.sh migrate');
      return res.status(503).json({
        error: 'The portal is being updated. Please try again shortly.',
      });
    }
    res.status(500).json({ error: 'Authentication check failed.' });
  }
}

/**
 * Rejects the request unless the caller administers something.
 *
 * A SUPERADMIN passes every check an ADMIN passes. The two see exactly the
 * same data — their own region's — and differ only in being able to create an
 * administrator for another region. See middleware/region.js.
 */
function requireAdmin(req, res, next) {
  if (!req.auth || !['ADMIN', 'SUPERADMIN'].includes(req.auth.role)) {
    return res.status(403).json({ error: 'Administrator privileges are required for this action.' });
  }
  next();
}

/**
 * Rejects the request unless the caller is the national administrator.
 *
 * Reserved for the two things that are not one region's business: opening a
 * new region with its first admin, and the settings shared by all of them.
 */
function requireSuperAdmin(req, res, next) {
  if (!req.auth || req.auth.role !== 'SUPERADMIN') {
    return res.status(403).json({
      error: 'This affects more than your own region, so it is reserved for a national administrator.',
    });
  }
  next();
}

/**
 * Rejects the request unless the caller is an ADMIN or is acting on their own
 * account. Reads the target username from `req.params[param]`.
 */
function requireSelfOrAdmin(param = 'username') {
  return (req, res, next) => {
    const target = req.params[param];
    if (!req.auth) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (['ADMIN', 'SUPERADMIN'].includes(req.auth.role)) return next();
    if (target && target.toLowerCase() === req.auth.username.toLowerCase()) return next();
    return res.status(403).json({ error: 'You may only act on your own account.' });
  };
}

/** True when the caller administers a region. */
function isAdmin(req) {
  return !!req.auth && ['ADMIN', 'SUPERADMIN'].includes(req.auth.role);
}

/**
 * True when the caller is the national administrator — the only role that can
 * create an admin for another region. It confers no extra visibility.
 */
function isSuperAdmin(req) {
  return !!req.auth && req.auth.role === 'SUPERADMIN';
}

module.exports = {
  requireAuth, requireAdmin, requireSuperAdmin, requireSelfOrAdmin, isAdmin, isSuperAdmin,
};
