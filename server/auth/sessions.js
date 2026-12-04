/**
 * auth/sessions.js — Server-side record of every signed-in session.
 *
 * The session token is signed and carries its own absolute expiry, but a
 * signature cannot express three things the portal needs:
 *
 *   - Inactivity. A session left untouched for SESSION_IDLE_MINUTES (default
 *     30) ends, so an unattended browser does not stay signed in all shift.
 *   - One session per user. Signing in again ends the earlier session, so a
 *     forgotten browser elsewhere is closed the moment its owner signs in
 *     anywhere else. SINGLE_SESSION=false turns this off.
 *   - Ending it. Logout, a password change and a password reset end sessions
 *     here, and the token naming them is refused from then on.
 *
 * The token's jti is the session id; only its hash is stored, so a database
 * dump yields nothing that can be presented as a session.
 */

const crypto = require('crypto');
const pool = require('../db');
const { issueToken, TOKEN_TTL_MS } = require('./tokens');
const { logEvent } = require('../utils/log');

const IDLE_MINUTES = parseInt(process.env.SESSION_IDLE_MINUTES || '30');
const IDLE_MS = IDLE_MINUTES * 60 * 1000;
const SINGLE_SESSION = process.env.SINGLE_SESSION !== 'false';

// last_seen_at is written at most this often, so a busy page does not turn
// every request into a database write. Idle detection is accurate to it.
const TOUCH_EVERY_MS = 60 * 1000;

const hashSid = (sid) => crypto.createHash('sha256').update(String(sid)).digest('hex');

const ENDED_MESSAGES = {
  'signed in elsewhere': 'You were signed out because your account was signed in from another browser.',
  idle: `You were signed out after ${IDLE_MINUTES} minutes of inactivity. Please sign in again.`,
  'password changed': 'Your password was changed, so you were signed out. Please sign in again.',
};

/** Open a session for this user and return the token that names it. */
async function startSession(user, req) {
  const sid = crypto.randomBytes(24).toString('hex');

  if (SINGLE_SESSION) {
    const ended = await pool.query(
      `UPDATE sessions SET ended_at = NOW(), ended_reason = 'signed in elsewhere'
        WHERE LOWER(username) = LOWER($1) AND ended_at IS NULL AND expires_at > NOW()`,
      [user.username]
    );
    if (ended.rowCount > 0) {
      await logEvent('info',
        `User "${user.username}" signed in again; ${ended.rowCount} earlier session(s) were ended.`);
    }
  }

  await pool.query(
    `INSERT INTO sessions (sid_hash, username, expires_at, client)
     VALUES ($1, $2, NOW() + ($3 || ' milliseconds')::interval, $4)`,
    [hashSid(sid), user.username, String(TOKEN_TTL_MS), String(req.get('user-agent') || '').slice(0, 200)]
  );
  return issueToken(user, sid);
}

/**
 * Is the session this token names still open? Returns { ok: true } or
 * { ok: false, error }. A request marked as background polling does not count
 * as activity, so a dashboard left refreshing itself still times out.
 */
async function checkSession(claims, { background = false } = {}) {
  if (!claims.jti) return { ok: false, error: 'Your session has ended. Please sign in again.' };

  const res = await pool.query(
    `SELECT ended_at, ended_reason,
            expires_at <= NOW() AS expired,
            last_seen_at < NOW() - ($2 || ' milliseconds')::interval AS idle,
            last_seen_at < NOW() - ($3 || ' milliseconds')::interval AS stale
       FROM sessions WHERE sid_hash = $1`,
    [hashSid(claims.jti), String(IDLE_MS), String(TOUCH_EVERY_MS)]
  );
  const row = res.rows[0];
  if (!row) return { ok: false, error: 'Your session has ended. Please sign in again.' };
  if (row.ended_at) {
    return { ok: false, error: ENDED_MESSAGES[row.ended_reason] || 'Your session has ended. Please sign in again.' };
  }
  if (row.expired) return { ok: false, error: 'Your session has expired. Please sign in again.' };
  if (row.idle) {
    await endSession(claims.jti, 'idle');
    return { ok: false, error: ENDED_MESSAGES.idle };
  }
  if (row.stale && !background) {
    await pool.query('UPDATE sessions SET last_seen_at = NOW() WHERE sid_hash = $1', [hashSid(claims.jti)]);
  }
  return { ok: true };
}

async function endSession(sid, reason) {
  if (!sid) return;
  await pool.query(
    'UPDATE sessions SET ended_at = NOW(), ended_reason = $2 WHERE sid_hash = $1 AND ended_at IS NULL',
    [hashSid(sid), reason]
  );
}

/** End every open session for a user, optionally sparing one (the caller's). */
async function endUserSessions(username, reason, exceptSid = null) {
  const res = await pool.query(
    `UPDATE sessions SET ended_at = NOW(), ended_reason = $2
      WHERE LOWER(username) = LOWER($1) AND ended_at IS NULL
        AND ($3::text IS NULL OR sid_hash <> $3)`,
    [username, reason, exceptSid ? hashSid(exceptSid) : null]
  );
  return res.rowCount;
}

async function pruneSessions() {
  await pool.query(`DELETE FROM sessions WHERE expires_at < NOW() - INTERVAL '1 day'`);
}

module.exports = { startSession, checkSession, endSession, endUserSessions, pruneSessions, IDLE_MINUTES };
