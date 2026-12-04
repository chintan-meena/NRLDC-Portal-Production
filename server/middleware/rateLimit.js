/**
 * middleware/rateLimit.js — Request throttling.
 *
 * The previous setup was a single 200-requests-per-15-minutes limit keyed on
 * IP address. Two things made that unusable in an office:
 *
 *   - `trust proxy` is on and everyone sits behind one corporate NAT address,
 *     so the whole building shared one 200-request budget.
 *   - The Server Logs tab polls every 3 seconds, which is 300 requests per
 *     window on its own. An admin watching logs locked everyone out in about
 *     ten minutes.
 *
 * Limits are now keyed on the signed-in user where a token is present, and
 * split by how expensive the request is. The IP only identifies callers who
 * have not signed in yet, which is exactly the traffic worth throttling
 * tightly.
 */

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { verifyToken } = require('../auth/tokens');
const { readSessionCookie } = require('../utils/cookies');
const pool = require('../db');

const WINDOW_MS = 15 * 60 * 1000;

/**
 * Hit counters kept in PostgreSQL rather than process memory.
 *
 * The default store is per process. Behind the three-node load balancer that
 * gave an attacker each node's allowance in turn, and the security audit
 * (VAPT finding 2) got well past 150 failed logins without a single 429. The
 * sign-in limiter is low-volume, so a database round trip per attempt is cheap
 * and makes the count shared. The read and write limiters stay in memory:
 * they see every request, and a per-node allowance is harmless there.
 */
class PgStore {
  constructor(prefix) {
    this.prefix = prefix;
    this.localKeys = false;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  async get(key) {
    const res = await pool.query(
      'SELECT hits, reset_at FROM rate_limit_hits WHERE key = $1 AND reset_at > NOW()',
      [this.prefix + key]
    );
    if (res.rows.length === 0) return undefined;
    return { totalHits: res.rows[0].hits, resetTime: new Date(res.rows[0].reset_at) };
  }

  async increment(key) {
    // A window that has run out starts again at one.
    const res = await pool.query(
      `INSERT INTO rate_limit_hits (key, hits, reset_at)
       VALUES ($1, 1, NOW() + ($2 || ' milliseconds')::interval)
       ON CONFLICT (key) DO UPDATE SET
         hits     = CASE WHEN rate_limit_hits.reset_at <= NOW() THEN 1 ELSE rate_limit_hits.hits + 1 END,
         reset_at = CASE WHEN rate_limit_hits.reset_at <= NOW() THEN EXCLUDED.reset_at ELSE rate_limit_hits.reset_at END
       RETURNING hits, reset_at`,
      [this.prefix + key, String(this.windowMs)]
    );
    return { totalHits: res.rows[0].hits, resetTime: new Date(res.rows[0].reset_at) };
  }

  async decrement(key) {
    await pool.query(
      'UPDATE rate_limit_hits SET hits = GREATEST(hits - 1, 0) WHERE key = $1',
      [this.prefix + key]
    );
  }

  async resetKey(key) {
    await pool.query('DELETE FROM rate_limit_hits WHERE key = $1', [this.prefix + key]);
  }
}

/**
 * Identify the caller. The token is only signature-checked here — that is
 * enough to attribute a request, and it costs no database round trip. Callers
 * without a valid token fall back to their IP.
 */
function callerKey(req) {
  const token = readSessionCookie(req);
  const claims = token ? verifyToken(token) : null;
  if (claims) return `user:${claims.username.toLowerCase()}`;
  // ipKeyGenerator normalises IPv6 addresses to a subnet, so a single client
  // cannot rotate through addresses in its own /64.
  return `ip:${ipKeyGenerator(req.ip)}`;
}

function makeLimiter({ max, message, skipSuccessfulRequests = false, store, windowMs = WINDOW_MS, skip }) {
  return rateLimit({
    windowMs,
    max,
    store,
    ...(skip ? { skip } : {}),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: callerKey,
    skipSuccessfulRequests,
    // A rejected login is answered with HTTP 200 and { success: false } — the
    // client needs the reason, not a bare status code. The limiter's own idea
    // of success is "status below 400", so without this every failed login
    // looked successful and skipSuccessfulRequests threw it away: passwords
    // could be sprayed across accounts without ever meeting a 429. Routes mark
    // a genuine auth failure on res.locals, and that is what counts here.
    requestWasSuccessful: (req, res) => res.statusCode < 400 && res.locals.authFailed !== true,
    message: { error: message },
  });
}

/**
 * Reads. Generous, because the dashboards poll: the log tab alone is 300
 * requests per window, and several people share a dashboard.
 */
const readLimiter = makeLimiter({
  max: parseInt(process.env.RATE_LIMIT_READ || '3000'),
  message: 'Too many requests. Please wait a moment and try again.',
});

/**
 * Writes. Far lower, since no human files thousands of discrepancies an hour,
 * but still well clear of normal use.
 */
const writeLimiter = makeLimiter({
  max: parseInt(process.env.RATE_LIMIT_WRITE || '600'),
  message: 'Too many changes submitted. Please wait a moment and try again.',
});

/**
 * Login, OTP and password recovery. Deliberately tight, and only failed
 * attempts count — signing in successfully should never push you toward a
 * lockout.
 */
const authLimiter = makeLimiter({
  max: parseInt(process.env.RATE_LIMIT_AUTH || '20'),
  message: 'Too many login attempts. Please try again in 15 minutes.',
  skipSuccessfulRequests: true,
  store: new PgStore('auth:'),
  // Only attempts count: a POST that tries a password, code or reset. The
  // GETs a signed-out page makes on every load — "am I signed in?" (a 401
  // when not), a CAPTCHA, a sealing key — are not attempts, and neither is
  // signing out of a session that has already ended. Counted, the 401s alone
  // used up an address's allowance after about twenty page loads, and behind
  // an office NAT that shut everyone out of signing in. The read limiter
  // still covers those GETs.
  skip: (req) => req.method !== 'POST' || req.path === '/logout',
});

/**
 * Registration and both password-recovery forms. Every submission counts,
 * successful or not: a script filing hundreds of registrations or reset
 * requests succeeds at each one, so counting only failures would never stop
 * it. An hour's window, shared across processes.
 */
const formLimiter = makeLimiter({
  max: parseInt(process.env.RATE_LIMIT_FORMS || '20'),
  message: 'Too many requests from this network. Please try again in an hour.',
  windowMs: 60 * 60 * 1000,
  store: new PgStore('forms:'),
});

/** Picks the read or write limiter based on the HTTP method. */
function apiLimiter(req, res, next) {
  const isRead = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
  return isRead ? readLimiter(req, res, next) : writeLimiter(req, res, next);
}

module.exports = { apiLimiter, authLimiter, formLimiter, readLimiter, writeLimiter };
