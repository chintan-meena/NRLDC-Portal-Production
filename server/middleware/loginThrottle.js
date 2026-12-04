/**
 * middleware/loginThrottle.js — A temporary hold on one username after
 * repeated failed attempts, wherever they come from.
 *
 * The IP limiter (middleware/rateLimit.js) cannot stop guessing against one
 * account from many addresses, and the permanent lock on users.locked only
 * exists for real accounts — the security audit (VAPT finding 2) sent hundreds
 * of passwords for a username that does not exist and never met either. This
 * counts failures per username, real or not, and refuses further attempts for
 * a while once there are too many.
 *
 * The count lives in the database so all processes behind the load balancer
 * share it.
 */

const pool = require('../db');
const { logEvent } = require('../utils/log');

const MAX_FAILURES = parseInt(process.env.LOGIN_MAX_FAILURES || '5');
const WINDOW_MS = 15 * 60 * 1000;
const HOLD_MS = parseInt(process.env.LOGIN_HOLD_MINUTES || '15') * 60 * 1000;

/** Did this response reject the attempt? See authFailure() in routes/auth.js. */
function attemptFailed(res) {
  if (res.locals.authFailed === true) return true;
  return res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429;
}

async function record(key, username, failed) {
  if (!failed) {
    await pool.query('DELETE FROM login_throttle WHERE key = $1', [key]);
    return;
  }
  const res = await pool.query(
    `INSERT INTO login_throttle (key, failures, window_started)
     VALUES ($1, 1, NOW())
     ON CONFLICT (key) DO UPDATE SET
       failures = CASE WHEN login_throttle.window_started < NOW() - ($2 || ' milliseconds')::interval
                       THEN 1 ELSE login_throttle.failures + 1 END,
       window_started = CASE WHEN login_throttle.window_started < NOW() - ($2 || ' milliseconds')::interval
                       THEN NOW() ELSE login_throttle.window_started END
     RETURNING failures`,
    [key, String(WINDOW_MS)]
  );
  if (res.rows[0].failures >= MAX_FAILURES) {
    await pool.query(
      `UPDATE login_throttle
          SET locked_until = NOW() + ($2 || ' milliseconds')::interval, failures = 0, window_started = NOW()
        WHERE key = $1`,
      [key, String(HOLD_MS)]
    );
    await logEvent('warn',
      `Sign-in attempts for "${username}" held for ${HOLD_MS / 60000} minutes after ${MAX_FAILURES} failures.`);
  }
}

/**
 * Throttle one route by the username in the body. The route's path is part of
 * the key, so failed OTPs and failed passwords are counted separately.
 */
function loginThrottle(req, res, next) {
  const raw = req.body && typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
  if (!raw) return next();
  const username = raw.slice(0, 150);
  const key = `${req.path}:${username}`;

  pool.query(
    `SELECT CEIL(EXTRACT(EPOCH FROM (locked_until - NOW())) / 60)::int AS minutes
       FROM login_throttle WHERE key = $1 AND locked_until > NOW()`,
    [key]
  ).then((held) => {
    if (held.rows.length > 0) {
      const minutes = Math.max(1, held.rows[0].minutes);
      return res.status(429).json({
        success: false,
        error: `Too many failed attempts for this account. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      });
    }
    res.on('finish', () => {
      record(key, username, attemptFailed(res)).catch((err) => {
        console.error('[LOGIN THROTTLE]', err.message);
      });
    });
    return next();
  }).catch(next);
}

async function pruneThrottle() {
  await pool.query(
    `DELETE FROM login_throttle
      WHERE (locked_until IS NULL OR locked_until < NOW())
        AND window_started < NOW() - ($1 || ' milliseconds')::interval`,
    [String(WINDOW_MS)]
  );
  await pool.query('DELETE FROM rate_limit_hits WHERE reset_at < NOW()');
}

module.exports = { loginThrottle, pruneThrottle };
