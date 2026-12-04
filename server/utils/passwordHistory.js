/**
 * utils/passwordHistory.js — No going back to a recent password.
 *
 * A password change that lands on the password it replaced — or the one
 * before — protects nothing. Before a user's own change is accepted, the new
 * password is compared against the current hash and the last few kept here.
 * Only bcrypt hashes are stored, exactly as in users.password_hash.
 *
 * Admin-set passwords skip the check: the user is forced to replace them at
 * their next sign-in anyway (users.must_change_password).
 */

const bcrypt = require('bcryptjs');
const pool = require('../db');

// The current password plus this many before it are refused.
const HISTORY_DEPTH = 3;
// How many old hashes to keep per user.
const KEEP = 10;

/** An error message when `password` matches a recent one, else null. */
async function reuseError(username, password, db = pool) {
  const current = await db.query('SELECT password_hash FROM users WHERE LOWER(username) = LOWER($1)', [username]);
  const history = await db.query(
    `SELECT password_hash FROM password_history
      WHERE LOWER(username) = LOWER($1) ORDER BY created_at DESC LIMIT $2`,
    [username, HISTORY_DEPTH]
  );
  const hashes = [...current.rows, ...history.rows].map(r => r.password_hash).filter(Boolean);
  for (const hash of hashes) {
    if (await bcrypt.compare(password, hash)) {
      return `Choose a password you have not used recently — it must differ from your last ${HISTORY_DEPTH + 1}.`;
    }
  }
  return null;
}

/** Keep the hash about to be replaced. Call before updating users.password_hash. */
async function rememberCurrentPassword(username, db = pool) {
  await db.query(
    `INSERT INTO password_history (username, password_hash)
     SELECT username, password_hash FROM users WHERE LOWER(username) = LOWER($1)`,
    [username]
  );
  await db.query(
    `DELETE FROM password_history
      WHERE LOWER(username) = LOWER($1)
        AND id NOT IN (SELECT id FROM password_history WHERE LOWER(username) = LOWER($1)
                        ORDER BY created_at DESC LIMIT $2)`,
    [username, KEEP]
  );
}

module.exports = { reuseError, rememberCurrentPassword };
