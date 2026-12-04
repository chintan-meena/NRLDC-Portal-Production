#!/usr/bin/env node
/**
 * scripts/set-password.js — Give one account a fresh one-off password.
 *
 *   node server/scripts/set-password.js <username>
 *
 * The way back in for an account that is not on a password anyone knows —
 * including one still on the old shared default, which sign-in now refuses.
 * Works the same on Windows and Linux (./nrldc.sh set-password does the same
 * from bash).
 *
 * The password is random, printed once, and must be replaced at the next
 * sign-in. The account is unlocked, its open sessions are ended, and browsers
 * trusted to skip the OTP are forgotten, exactly as an admin reset does.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const bcrypt = require('bcryptjs');
const pool = require('../db');
const { withTransaction } = require('../db');
const { generateCompliantPassword } = require('../utils/password');

async function main() {
  const username = String(process.argv[2] || '').trim();
  if (!username) {
    console.error('Which account? e.g.  node server/scripts/set-password.js admin@nrldc');
    process.exitCode = 1;
    return;
  }

  const password = generateCompliantPassword(16);
  const hash = await bcrypt.hash(password, 10);

  const found = await withTransaction(async (client) => {
    const user = await client.query('SELECT username FROM users WHERE LOWER(username) = LOWER($1)', [username]);
    if (user.rows.length === 0) return null;
    const name = user.rows[0].username;
    await client.query(
      'INSERT INTO password_history (username, password_hash) SELECT username, password_hash FROM users WHERE username = $1',
      [name]
    );
    await client.query(
      `UPDATE sessions SET ended_at = NOW(), ended_reason = 'password changed'
        WHERE username = $1 AND ended_at IS NULL`, [name]
    );
    await client.query('DELETE FROM trusted_devices WHERE username = $1', [name]);
    await client.query(
      `UPDATE users SET password_hash = $1, must_change_password = TRUE, locked = FALSE,
                        locked_at = NULL, failed_attempts = 0
        WHERE username = $2`,
      [hash, name]
    );
    await client.query(
      'INSERT INTO system_logs (type, message) VALUES ($1, $2)',
      ['warn', `A one-off password was set for "${name}" from the server console (set-password).`]
    );
    return name;
  });

  if (!found) {
    console.error(`No account called "${username}".`);
    process.exitCode = 1;
    return;
  }

  console.log('');
  console.log(`  username  ${found}`);
  console.log(`  password  ${password}`);
  console.log('');
  console.log('  Shown once. The account must choose its own password at its next sign-in.');
}

main()
  .catch((err) => {
    console.error('Could not set the password:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
