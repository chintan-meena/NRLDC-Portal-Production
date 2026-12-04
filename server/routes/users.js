/**
 * routes/users.js — User management endpoints
 * GET    /api/users                  → list all users
 * POST   /api/users                  → register new user
 * POST   /api/users/:username/lock   → toggle lock
 * POST   /api/users/:username/profile → update profile details (name, email, email2, email3, mobile) OR password
 * POST   /api/users/:username/landing → update preferred landing
 * POST   /api/users/wbes-entities        → register one WBES acronym (regional)
 * POST   /api/users/wbes-entities/batch  → register up to 10 typed/pasted at once
 * POST   /api/users/wbes-entities/bulk   → register many from an .xlsx (national)
 * POST   /api/users/wbes-entities/:acronym/delete → remove one nothing references
 * POST   /api/users/wbes-entities/:acronym/block  → freeze/unfreeze one in use
 * POST   /api/users/wbes-entities/:acronym/update → correct its type or details
 * POST   /api/users/:username/reset-password → Admin sets a temporary password they type
 * GET    /api/users/registrations    → self-service registrations awaiting a decision
 * POST   /api/users/registrations/:id/process → approve (optionally with corrections) or reject
 * GET    /api/users/password-resets  → password reset requests awaiting a decision
 * POST   /api/users/password-resets/:id/process → approve or reject a reset
 *
 * Only GET, HEAD and POST reach the API (see index.js), so every change is a
 * POST to a path that names the action.
 */

const express = require('express');
const router = express.Router();

// Ids in the path are numbers. Anything else is answered as "not found" here,
// rather than reaching the database and coming back as a 500.
router.param('id', (req, res, next, value) => (
  /^\d{1,9}$/.test(String(value)) ? next() : res.status(404).json({ error: 'That record does not exist.' })
));
const bcrypt = require('bcryptjs');
const pool = require('../db');
const { logEvent } = require('../utils/log');
const { withTransaction } = require('../db');
const { requireAdmin, requireSuperAdmin, requireSelfOrAdmin, isAdmin, isSuperAdmin } = require('../middleware/auth');
const {
  requireSameRegion, scopeToRegion, regionForNewRow, regionForNewAccount,
  canActOnRegion, crossRegionError,
} = require('../middleware/region');
const { regionExists } = require('../utils/regionRegistry');
const { previousDayString } = require('../utils/dates');
const { validatePassword } = require('../utils/password');
const { usernameForRegion } = require('../utils/usernames');
const { getBoolean, getNumber } = require('../utils/settings');
const { findTransferConflicts, transferConflictMessage } = require('../utils/transferConflicts');
const { FILING_CATEGORIES } = require('../utils/trade');
const {
  UTILITY_TYPES, GENERATOR_TYPES, GENERATOR_SUBTYPES,
  normalizeUtilityType, normalizeGeneratorType, normalizeGeneratorSubType, deriveEnergyCategory,
} = require('../utils/wbesTypes');
const { sendMail } = require('../utils/mailer');
const { forgetDevices, listDevices } = require('../auth/devices');
const { unsealPasswords } = require('../auth/sealing');
const { endUserSessions } = require('../auth/sessions');
const { reuseError, rememberCurrentPassword } = require('../utils/passwordHistory');
const { disposableEmailError } = require('../utils/disposableEmail');
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const { createUploader } = require('../config/uploads');

const HASH_ROUNDS = 10;

// Spreadsheet uploads (the WBES acronym registry) land in the same upload
// folder every other attachment does, and are read then deleted.
const uploadsDir = path.join(__dirname, '../upload');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
const { upload: sheetUpload, handleUploadErrors: handleSheetUploadErrors } = createUploader(uploadsDir);

/**
 * A WBES acronym that can be stored and named after: 1–50 characters, letters
 * and digits with dots, hyphens or underscores between them. Wider than the
 * region-namespace rule because plant acronyms genuinely carry underscores
 * (BIKANER_RE3), and the column is VARCHAR(50).
 */
const WBES_ACRONYM_RULE = /^[A-Z0-9][A-Z0-9._-]{0,49}$/;

/**
 * How many acronyms a single typed/pasted batch may carry.
 *
 * A regional administrator fills the register a handful at a time through the
 * grid in the UI, which bounds the damage a compromised or careless admin
 * account can do in one action. The national administrator's uncapped path is
 * the spreadsheet upload, which is deliberately the only bulk route and is
 * reserved for that one account.
 */
const MAX_BATCH = 10;

/**
 * Insert a prepared set of acronyms in chunks inside one transaction.
 *
 * `rows` is [{ acronym, name, region, utility_type?, generator_type?,
 * generator_subtype?, from_date?, date_of_commissioning? }] — already validated
 * and de-duplicated by the caller. The type fields are optional; when a Utility
 * Type is given the energy category is derived from it, otherwise the column
 * keeps its neutral 'RE' default (an uncategorised acronym, classified later).
 * Returns the set of acronyms actually written; anything missing from it lost a
 * race with an existing row and was left alone by the ON CONFLICT, which the
 * caller reports as "already registered".
 *
 * The whole file goes in as a handful of multi-row INSERTs rather than one
 * statement per row: the national register is over four thousand entries, and a
 * round trip each would take minutes and leave a half-loaded register behind if
 * it failed in the middle.
 */
const INSERT_CHUNK = 500;

async function insertWbesRows(rows) {
  const written = new Set();
  if (rows.length === 0) return written;

  const COLS = 9;
  await withTransaction(async (client) => {
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      const chunk = rows.slice(i, i + INSERT_CHUNK);
      const params = [];
      const values = chunk.map((r, n) => {
        const b = n * COLS;
        const utility_type = r.utility_type || null;
        const energy_category = utility_type ? deriveEnergyCategory(utility_type, r.generator_type) : 'RE';
        params.push(
          r.acronym, r.name, r.region,
          utility_type, r.generator_type || null, r.generator_subtype || null,
          r.from_date || null, r.date_of_commissioning || null, energy_category,
        );
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9})`;
      });
      const res = await client.query(
        `INSERT INTO wbes_entities
           (wbes_acronym, name, region, utility_type, generator_type, generator_subtype, from_date, date_of_commissioning, energy_category)
         VALUES ${values.join(', ')}
         ON CONFLICT (wbes_acronym) DO NOTHING
         RETURNING wbes_acronym`,
        params
      );
      for (const row of res.rows) written.add(row.wbes_acronym);
    }
  });

  return written;
}

/**
 * Insert or re-classify rows that carry a type, for the national upload.
 *
 * Unlike insertWbesRows, an acronym already on the register is *updated* rather
 * than skipped: re-uploading the national file is how the 4,000-odd rows that
 * predate the type columns get classified. COALESCE keeps an existing value
 * when the incoming cell is blank, so a re-upload with a missing Utility Type
 * column never wipes a type an administrator has set by hand. `inserted` uses
 * Postgres's xmax=0 to tell a fresh row from a refreshed one.
 */
async function upsertWbesTypedRows(rows) {
  const inserted = new Set();
  const updated = new Set();
  if (rows.length === 0) return { inserted, updated };

  await withTransaction(async (client) => {
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      const chunk = rows.slice(i, i + INSERT_CHUNK);
      const COLS = 9;
      const params = [];
      const values = chunk.map((r, n) => {
        const b = n * COLS;
        params.push(
          r.acronym, r.name, r.region,
          r.utility_type, r.generator_type, r.generator_subtype || null,
          r.from_date || null, r.date_of_commissioning || null, r.energy_category,
        );
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9})`;
      });
      const res = await client.query(
        `INSERT INTO wbes_entities
           (wbes_acronym, name, region, utility_type, generator_type, generator_subtype, from_date, date_of_commissioning, energy_category)
         VALUES ${values.join(', ')}
         ON CONFLICT (wbes_acronym) DO UPDATE SET
           utility_type      = COALESCE(EXCLUDED.utility_type,      wbes_entities.utility_type),
           generator_type    = COALESCE(EXCLUDED.generator_type,    wbes_entities.generator_type),
           generator_subtype = COALESCE(EXCLUDED.generator_subtype, wbes_entities.generator_subtype),
           from_date             = COALESCE(EXCLUDED.from_date,             wbes_entities.from_date),
           date_of_commissioning = COALESCE(EXCLUDED.date_of_commissioning, wbes_entities.date_of_commissioning),
           -- Only re-derive the category when this upload actually carried a
           -- type; a blank Utility Type cell must not reset it to the default.
           energy_category = CASE WHEN EXCLUDED.utility_type IS NOT NULL
                                  THEN EXCLUDED.energy_category
                                  ELSE wbes_entities.energy_category END
         RETURNING wbes_acronym, (xmax = 0) AS inserted`,
        params
      );
      for (const row of res.rows) (row.inserted ? inserted : updated).add(row.wbes_acronym);
    }
  });

  return { inserted, updated };
}

/**
 * Look up a plant's energy category. QCA coordination is permitted for
 * Renewable Energy plants only, so this is the gate for every QCA linkage.
 */
async function getPlantCategory(acronym) {
  const res = await pool.query(
    'SELECT energy_category FROM wbes_entities WHERE UPPER(wbes_acronym) = UPPER($1)',
    [acronym]
  );
  return res.rows.length > 0 ? res.rows[0].energy_category : null;
}

// The pending transfer/claim for this plant, if any — to ANY target.
//
// A plant has one owner, so it may have at most one transfer in flight. Guarding
// per-plant (not per-plant-and-target, as this once did) stops two QCAs raising
// competing claims on the same plant: approving both would corrupt ownership
// (the second approval closes the first owner at effective−1, leaving a
// backwards, zero-length assignment, and its stale from_username skips the
// discrepancy-conflict check). One in flight at a time; the admin decides it
// before another can be raised.
async function pendingTransferFor(acronym, db = pool) {
  const res = await db.query(
    `SELECT to_username FROM transfer_requests
      WHERE UPPER(wbes_acronym) = UPPER($1) AND status = 'Pending'
      ORDER BY created_at LIMIT 1`,
    [acronym]
  );
  return res.rows[0] || null;
}

/** The 409 message for a plant that already has a transfer in flight. */
function pendingTransferConflict(pending, targetUsername, acronym) {
  const sameTarget = String(pending.to_username).toLowerCase() === String(targetUsername).toLowerCase();
  return sameTarget
    ? `A transfer of "${acronym}" to ${targetUsername} is already awaiting RLDC Admin approval.`
    : `"${acronym}" already has a transfer request awaiting RLDC Admin approval (to ${pending.to_username}). `
      + `It must be approved or rejected before another can be raised.`;
}

/**
 * Validate a role/category pair. QCA accounts must sit in the RE category —
 * ISGS and States plants are handled by their own users, never by a QCA.
 * Returns an error string, or null when the combination is allowed.
 */
function validateQcaCategory(role, energy_category, qca_name) {
  if (role !== 'QCA') return null;
  if (energy_category !== 'RE') {
    return 'QCA accounts are permitted for Renewable Energy (RE) plants only. Set the energy category to RE, or choose a different role.';
  }
  if (!qca_name || !qca_name.trim()) {
    return 'QCA Name is required for QCA accounts.';
  }
  return null;
}


async function checkUniqueness(username, emails, mobile, wbes_acronym) {
  const errors = [];

  // Throwaway addresses receive login codes no better than no address at all.
  const disposable = disposableEmailError(...emails);
  if (disposable) errors.push(disposable);

  // Check emails
  if (emails.length > 0) {
    const placeholders = emails.map((_, i) => `$${i + 2}`).join(', ');
    const query = `
      SELECT username FROM users 
      WHERE (
        LOWER(email) IN (${placeholders}) OR 
        LOWER(email2) IN (${placeholders}) OR 
        LOWER(email3) IN (${placeholders})
      ) AND LOWER(username) != LOWER($1)
    `;
    const res = await pool.query(query, [username, ...emails.map(e => e.toLowerCase())]);
    if (res.rows.length > 0) {
      errors.push('One or more of the specified email addresses are already associated with another account.');
    }
  }

  // Check mobile
  if (mobile && mobile.trim() !== '') {
    const res = await pool.query(
      `SELECT username FROM users WHERE TRIM(mobile) = $1 AND LOWER(username) != LOWER($2)`,
      [mobile.trim(), username]
    );
    if (res.rows.length > 0) {
      errors.push('The specified mobile number is already associated with another account.');
    }
  }

  // Check WBES Acronym
  if (wbes_acronym && wbes_acronym.trim() !== '') {
    const res = await pool.query(
      `SELECT username FROM users WHERE UPPER(TRIM(wbes_acronym)) = UPPER($1) AND LOWER(username) != LOWER($2)`,
      [wbes_acronym.trim().toUpperCase(), username]
    );
    if (res.rows.length > 0) {
      errors.push('The specified WBES Acronym is already associated with another account.');
    }
  }

  return errors;
}

// GET /api/users — admin only (full registry, including lock state)
router.get('/', requireAdmin, async (req, res) => {
  try {
    // An admin sees their own region's accounts. A super-admin sees every
    // region, or one in particular with ?region=ERLDC.
    const params = [];
    const conditions = [];
    scopeToRegion(req, 'region', conditions, params);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await pool.query(
      `SELECT id, username, name, role, region, email, email2, email3, mobile, energy_category,
              locked, failed_attempts, preferred_landing, bypass_2fa, can_upload_cycle_data,
              wbes_acronym, qca_name
         FROM users ${where} ORDER BY id ASC`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[USERS GET]', err);
    res.status(500).json({ error: 'Failed to fetch users.' });
  }
});

// POST /api/users — Register new user (admin only)
router.post('/', requireAdmin, unsealPasswords('password'), async (req, res) => {
  const { username, name, role, email, email2, email3, mobile, password, energy_category, bypass_2fa, can_upload_cycle_data, wbes_acronym, qca_name } = req.body;

  if (!username || !name || !email || !role || !wbes_acronym) {
    return res.status(400).json({ error: 'username, name, role, email, and wbes_acronym are required.' });
  }

  // Validate role
  if (!['SUPERADMIN', 'ADMIN', 'USER', 'QCA'].includes(role)) {
    return res.status(400).json({ error: 'Role must be ADMIN, USER, or QCA.' });
  }

  // Who may create what, and where. See regionForNewAccount: the national
  // administrator creates administrators in any region and no ordinary users;
  // a regional administrator creates ordinary users in its own region and no
  // administrators.
  const placement = regionForNewAccount(req, role, req.body.region);
  if (!placement.ok) {
    return res.status(403).json({ error: placement.error });
  }
  const newRegion = placement.region;

  // The account is named inside its region's namespace, whatever was typed.
  // An NRLDC administrator sending "user1@erldc" gets "user1@nrldc" — there is
  // no input that produces an account named for a region it does not belong to.
  const namespacedUsername = usernameForRegion(username, newRegion);
  if (!namespacedUsername) {
    return res.status(400).json({ error: 'That username cannot be used. Use letters, digits, dots or hyphens.' });
  }

  // An administrator is not a plant: it has no energy category. Ordinary
  // (USER/QCA) accounts keep a real one, defaulting to ISGS when unspecified.
  const isAdminRole = role === 'ADMIN' || role === 'SUPERADMIN';
  const category = isAdminRole
    ? null
    : (FILING_CATEGORIES.includes(energy_category) ? energy_category : 'ISGS');

  // QCAs are RE-only — reject rather than silently rewriting the category.
  const qcaError = validateQcaCategory(role, category, qca_name);
  if (qcaError) {
    return res.status(400).json({ error: qcaError });
  }

  // There is no default: the administrator types the initial password and
  // gives it to the user, who must replace it at first sign-in.
  if (!password) {
    return res.status(400).json({ error: 'Type an initial password for this account.' });
  }
  const rawPassword = password;
  const passwordError = validatePassword(rawPassword, namespacedUsername);
  if (passwordError) {
    return res.status(400).json({ error: passwordError });
  }

  // Perform uniqueness checks
  const emailsToCheck = [email, email2, email3].filter(Boolean).map(e => e.trim());
  const uniqueErrors = await checkUniqueness(namespacedUsername, emailsToCheck, mobile, wbes_acronym);
  if (uniqueErrors.length > 0) {
    return res.status(400).json({ error: uniqueErrors.join(' ') });
  }

  try {
    const hash = await bcrypt.hash(rawPassword, HASH_ROUNDS);
    const result = await pool.query(
      // An admin chose this password, so the user must replace it at first sign-in.
      `INSERT INTO users (username, name, role, region, email, email2, email3, mobile, password_hash, energy_category, locked, failed_attempts, bypass_2fa, can_upload_cycle_data, wbes_acronym, qca_name, must_change_password)
       VALUES ($1, $2, $3, $14, $4, $5, $6, $7, $8, $9, FALSE, 0, $10, $11, $12, $13, TRUE)
       RETURNING id, username, name, role, region, email, email2, email3, mobile, energy_category, locked, bypass_2fa, can_upload_cycle_data, wbes_acronym, qca_name`,
      [
        namespacedUsername,
        name.trim(), 
        role, 
        email.trim(), 
        email2 ? email2.trim() : null, 
        email3 ? email3.trim() : null, 
        mobile ? mobile.trim() : null, 
        hash, 
        category, 
        !!bypass_2fa,
        !!can_upload_cycle_data,
        wbes_acronym.trim().toUpperCase(),
        qca_name ? qca_name.trim() : null,
        newRegion
      ]
    );

    // A new plant joins its creator's region too, so the register and the
    // account cannot disagree about who despatches it.
    await pool.query(
      `INSERT INTO wbes_entities (wbes_acronym, name, energy_category, region)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (wbes_acronym) DO NOTHING`,
      // The entities column is NOT NULL; an administrator's acronym has no real
      // category, so fall back to a valid placeholder for the register row only.
      [wbes_acronym.trim().toUpperCase(), name.trim(), category || 'ISGS', newRegion]
    );

    await logEvent('success', `New user registered: ${namespacedUsername} (${newRegion}, ${category || 'no'} category, role: ${role}, wbes: ${wbes_acronym}, qca: ${qca_name || 'None'})`, newRegion);
    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Username already exists.' });
    }
    console.error('[USERS POST]', err);
    res.status(500).json({ error: 'Failed to register user.' });
  }
});

// POST /api/users/:username/bypass-2fa — Toggle OTP exemption for one account
// The operational escape hatch: when a user cannot receive their code, an admin
// can let that one account in without waiting on anybody else.
router.post('/:username/bypass-2fa', requireAdmin, requireSameRegion(), async (req, res) => {
  const { username } = req.params;
  try {
    const current = await pool.query('SELECT bypass_2fa FROM users WHERE LOWER(username) = LOWER($1)', [username]);
    if (current.rows.length === 0) return res.status(404).json({ error: 'User not found.' });

    const newValue = !current.rows[0].bypass_2fa;
    await pool.query('UPDATE users SET bypass_2fa = $1 WHERE LOWER(username) = LOWER($2)', [newValue, username]);

    await logEvent(newValue ? 'warn' : 'info',
      `Admin "${req.auth.username}" ${newValue ? 'DISABLED' : 'enabled'} two-factor authentication for user "${username}".`);
    res.json({ success: true, bypass_2fa: newValue });
  } catch (err) {
    console.error('[USERS BYPASS 2FA]', err);
    res.status(500).json({ error: 'Failed to update two-factor setting.' });
  }
});

// POST /api/users/:username/lock — Toggle lock
router.post('/:username/lock', requireAdmin, requireSameRegion(), async (req, res) => {
  const { username } = req.params;
  try {
    const current = await pool.query('SELECT locked FROM users WHERE LOWER(username) = LOWER($1)', [username]);
    if (current.rows.length === 0) return res.status(404).json({ error: 'User not found.' });

    const newLocked = !current.rows[0].locked;
    // locked_at stays NULL for a manual lock: an admin lock is deliberate and
    // must not auto-expire the way a failed-attempt lockout does (auth/lockout.js).
    await pool.query(
      'UPDATE users SET locked = $1, failed_attempts = 0, locked_at = NULL WHERE LOWER(username) = LOWER($2)',
      [newLocked, username]
    );
    await logEvent(newLocked ? 'warn' : 'success', `User "${username}" status manually changed to ${newLocked ? 'LOCKED' : 'UNLOCKED'}`);
    res.json({ success: true, locked: newLocked });
  } catch (err) {
    console.error('[USERS LOCK]', err);
    res.status(500).json({ error: 'Failed to toggle lock.' });
  }
});

// POST /api/users/:username/reset-password — Admin sets a temporary password
//
// The administrator types it (it arrives sealed) and passes it on to the user
// themselves; it is never emailed or echoed back. The user must replace it at
// their next sign-in.
router.post('/:username/reset-password', requireAdmin, requireSameRegion(), unsealPasswords('password'), async (req, res) => {
  const { username } = req.params;
  const { password } = req.body || {};
  if (!password) {
    return res.status(400).json({ error: 'Type the temporary password to give this user.' });
  }
  const passwordError = validatePassword(password, username);
  if (passwordError) return res.status(400).json({ error: passwordError });
  try {
    const hash = await bcrypt.hash(password, HASH_ROUNDS);
    await rememberCurrentPassword(username);
    const result = await pool.query(
      'UPDATE users SET password_hash = $1, must_change_password = TRUE WHERE LOWER(username) = LOWER($2) RETURNING id',
      [hash, username]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    await endUserSessions(username, 'password changed');
    // A reset must also cut off browsers that were trusted to skip the OTP,
    // or whoever the reset is protecting against keeps a way straight in.
    const dropped = await forgetDevices(username);
    await logEvent('info', `Admin "${req.auth.username}" set a temporary password for user "${username}".`
      + (dropped ? ` ${dropped} trusted device(s) were signed out.` : ''));
    res.json({
      success: true,
      message: `Temporary password set for "${username}". Give it to them yourself; they will be asked to choose their own when they sign in.`,
    });
  } catch (err) {
    console.error('[USERS RESET PASSWORD]', err);
    res.status(500).json({ error: 'Failed to reset password.' });
  }
});

// POST /api/users/:username/profile — Update profile contact details OR update password
router.post('/:username/profile', requireSelfOrAdmin('username'), requireSameRegion(), unsealPasswords('password', 'currentPassword'), async (req, res) => {
  const { username } = req.params;
  const { name, email, email2, email3, mobile, password, currentPassword } = req.body;

  try {
    if (password) {
      // Password update flow.
      //
      // Changing your own password requires proving you know the current one,
      // so a walked-away-from session or a stolen token cannot be used to lock
      // the real owner out of their account. An admin resetting someone else's
      // password is a separate, deliberate act and does not need it.
      const isSelfChange = req.auth.username.toLowerCase() === username.toLowerCase();

      if (isSelfChange) {
        if (!currentPassword) {
          return res.status(400).json({ error: 'Enter your current password to set a new one.' });
        }

        const currentRes = await pool.query(
          'SELECT password_hash FROM users WHERE LOWER(username) = LOWER($1)',
          [username]
        );
        if (currentRes.rows.length === 0) {
          return res.status(404).json({ error: 'User not found.' });
        }

        const matches = await bcrypt.compare(currentPassword, currentRes.rows[0].password_hash);
        if (!matches) {
          // Guessing the current password from a hijacked session is guessing a
          // password, so it counts toward the same lockout as a failed sign-in.
          const lockoutAttempts = await getNumber('lockoutAttempts', req.auth.region, 3);
          const failed = await pool.query(
            // A failed-attempt lock carries locked_at, so it lifts by itself
            // after the region's cooldown (auth/lockout.js), as at sign-in.
            `UPDATE users SET failed_attempts = failed_attempts + 1,
                              locked = (failed_attempts + 1 >= $2),
                              locked_at = CASE WHEN failed_attempts + 1 >= $2 THEN NOW() ELSE locked_at END
              WHERE LOWER(username) = LOWER($1) RETURNING locked`,
            [username, lockoutAttempts]
          );
          if (failed.rows[0]?.locked) {
            await endUserSessions(username, 'locked');
            await logEvent('error', `User "${username}" locked after repeated wrong current passwords on the password-change form.`);
            return res.status(401).json({ error: 'Too many incorrect attempts. Your account is temporarily locked. Please try again later or contact the Admin.' });
          }
          await logEvent('warn', `Password change REJECTED for "${username}": current password incorrect.`);
          return res.status(403).json({ error: 'Your current password is incorrect.' });
        }

        if (currentPassword === password) {
          return res.status(400).json({ error: 'Your new password must be different from your current password.' });
        }
      }

      const policyError = validatePassword(password, username);
      if (policyError) {
        return res.status(400).json({ error: policyError });
      }
      if (isSelfChange) {
        const reused = await reuseError(username, password);
        if (reused) return res.status(400).json({ error: reused });
      }

      const hash = await bcrypt.hash(password, HASH_ROUNDS);
      await rememberCurrentPassword(username);
      // A password the user chose clears the forced change; one an admin chose
      // sets it.
      const updated = await pool.query(
        `UPDATE users SET password_hash = $1, must_change_password = $3, failed_attempts = 0
          WHERE LOWER(username) = LOWER($2) RETURNING username`,
        [hash, username, !isSelfChange]
      );
      if (updated.rows.length === 0) {
        return res.status(404).json({ error: 'User not found.' });
      }

      // Every other session ends: the caller's own survives a self-change.
      await endUserSessions(username, 'password changed', isSelfChange ? req.token.jti : null);
      const dropped = await forgetDevices(username);
      await logEvent('info', (isSelfChange
        ? `User "${username}" changed their own password.`
        : `Admin "${req.auth.username}" set a new password for user "${username}".`)
        + (dropped ? ` ${dropped} trusted device(s) were signed out.` : ''));
      return res.json({ success: true });
    }

    // Contact info update flow
    if (email === '') {
      return res.status(400).json({ error: 'Primary email address is mandatory.' });
    }

    // Perform uniqueness checks for profile update
    const emailsToCheck = [email, email2, email3].filter(Boolean).map(e => e.trim());
    const uniqueErrors = await checkUniqueness(username, emailsToCheck, mobile, null);
    if (uniqueErrors.length > 0) {
      return res.status(400).json({ error: uniqueErrors.join(' ') });
    }

    const updates = [];
    const values = [];
    let idx = 1;

    if (name !== undefined) {
      updates.push(`name = $${idx++}`);
      values.push(name.trim());
    }
    if (email !== undefined) {
      updates.push(`email = $${idx++}`);
      values.push(email.trim());
    }
    if (email2 !== undefined) {
      updates.push(`email2 = $${idx++}`);
      values.push(email2 && email2.trim() ? email2.trim() : null);
    }
    if (email3 !== undefined) {
      updates.push(`email3 = $${idx++}`);
      values.push(email3 && email3.trim() ? email3.trim() : null);
    }
    if (mobile !== undefined) {
      updates.push(`mobile = $${idx++}`);
      values.push(mobile && mobile.trim() ? mobile.trim() : null);
    }

    if (updates.length > 0) {
      values.push(username);
      await pool.query(`UPDATE users SET ${updates.join(', ')} WHERE username = $${idx}`, values);
      await logEvent('info', `User "${username}" updated profile settings`);
    }

    const result = await pool.query(
      'SELECT id, username, name, role, email, email2, email3, mobile, energy_category, locked, preferred_landing, bypass_2fa, can_upload_cycle_data, wbes_acronym, qca_name FROM users WHERE username = $1',
      [username]
    );
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('[USERS PROFILE]', err);
    res.status(500).json({ error: 'Failed to update profile.' });
  }
});

// POST /api/users/:username/landing — Update preferred landing
router.post('/:username/landing', requireSelfOrAdmin('username'), requireSameRegion(), async (req, res) => {
  const { username } = req.params;
  const { preferredLanding } = req.body;

  try {
    await pool.query('UPDATE users SET preferred_landing = $1 WHERE username = $2', [preferredLanding, username]);
    await logEvent('info', `Admin "${username}" updated landing preference to "${preferredLanding}"`);
    res.json({ success: true });
  } catch (err) {
    console.error('[USERS LANDING]', err);
    res.status(500).json({ error: 'Failed to update landing preference.' });
  }
});

// POST /api/users/:username/update — Admin update user details (with custom password option)
router.post('/:username/update', requireAdmin, requireSameRegion(), unsealPasswords('password'), async (req, res) => {
  const { username } = req.params;
  const { name, email, email2, email3, mobile, role, energy_category, bypass_2fa, can_upload_cycle_data, wbes_acronym, password, qca_name } = req.body;

  // Perform uniqueness checks
  const emailsToCheck = [email, email2, email3].filter(Boolean).map(e => e.trim());
  const uniqueErrors = await checkUniqueness(username, emailsToCheck, mobile, wbes_acronym);
  if (uniqueErrors.length > 0) {
    return res.status(400).json({ error: uniqueErrors.join(' ') });
  }

  try {
    // Merge the requested changes over the stored row so the QCA/RE rule is
    // checked against the account's resulting state, not just the fields sent.
    const currentRes = await pool.query(
      `SELECT name, email, email2, email3, mobile, role, energy_category,
              bypass_2fa, can_upload_cycle_data, wbes_acronym, qca_name
         FROM users WHERE username = $1`,
      [username]
    );
    if (currentRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    const current = currentRes.rows[0];
    const effectiveRole = role !== undefined ? role : current.role;
    const effectiveCategory = energy_category !== undefined ? energy_category : current.energy_category;
    const effectiveQcaName = qca_name !== undefined ? qca_name : current.qca_name;

    const qcaError = validateQcaCategory(effectiveRole, effectiveCategory, effectiveQcaName);
    if (qcaError) {
      return res.status(400).json({ error: qcaError });
    }

    const updates = [];
    const values = [];
    let idx = 1;

    if (name !== undefined) {
      updates.push(`name = $${idx++}`);
      values.push(name.trim());
    }
    if (email !== undefined) {
      updates.push(`email = $${idx++}`);
      values.push(email.trim());
    }
    if (email2 !== undefined) {
      updates.push(`email2 = $${idx++}`);
      values.push(email2 && email2.trim() ? email2.trim() : null);
    }
    if (email3 !== undefined) {
      updates.push(`email3 = $${idx++}`);
      values.push(email3 && email3.trim() ? email3.trim() : null);
    }
    if (mobile !== undefined) {
      updates.push(`mobile = $${idx++}`);
      values.push(mobile && mobile.trim() ? mobile.trim() : null);
    }
    if (role !== undefined) {
      if (!['ADMIN', 'USER', 'QCA'].includes(role)) {
        return res.status(400).json({ error: 'Role must be ADMIN, USER, or QCA.' });
      }
      updates.push(`role = $${idx++}`);
      values.push(role);
    }
    // An administrator carries no energy category. Force it null whatever the
    // form sent (including when a user is promoted to admin); only USER/QCA
    // accounts take a real category.
    const effectiveIsAdmin = effectiveRole === 'ADMIN' || effectiveRole === 'SUPERADMIN';
    if (effectiveIsAdmin) {
      if (current.energy_category !== null) {
        updates.push(`energy_category = $${idx++}`);
        values.push(null);
      }
    } else if (energy_category !== undefined) {
      if (!FILING_CATEGORIES.includes(energy_category)) {
        return res.status(400).json({ error: `Invalid energy category. Choose one of: ${FILING_CATEGORIES.join(', ')}.` });
      }
      updates.push(`energy_category = $${idx++}`);
      values.push(energy_category);
    }
    if (bypass_2fa !== undefined) {
      updates.push(`bypass_2fa = $${idx++}`);
      values.push(!!bypass_2fa);
    }
    if (can_upload_cycle_data !== undefined) {
      updates.push(`can_upload_cycle_data = $${idx++}`);
      values.push(!!can_upload_cycle_data);
    }
    if (wbes_acronym !== undefined) {
      updates.push(`wbes_acronym = $${idx++}`);
      values.push(wbes_acronym.trim().toUpperCase());
    }
    if (qca_name !== undefined) {
      updates.push(`qca_name = $${idx++}`);
      values.push(qca_name && qca_name.trim() ? qca_name.trim() : null);
    }
    if (password && password.trim() !== '') {
      const passwordError = validatePassword(password, username);
      if (passwordError) {
        return res.status(400).json({ error: passwordError });
      }
      const hash = await bcrypt.hash(password, HASH_ROUNDS);
      await rememberCurrentPassword(username);
      updates.push(`password_hash = $${idx++}`);
      values.push(hash);
      // The admin chose it, so the user replaces it at their next sign-in.
      updates.push('must_change_password = TRUE');
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update.' });
    }

    values.push(username);
    const query = `UPDATE users SET ${updates.join(', ')} WHERE username = $${idx} RETURNING id, username, name, role, email, email2, email3, mobile, energy_category, locked, bypass_2fa, can_upload_cycle_data, wbes_acronym, qca_name`;
    const result = await pool.query(query, values);
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }

    // Log what genuinely changed, and never the body: it carries the new
    // password when an admin sets one, and system_logs is not the place for
    // that. The edit form submits every field whether or not it was touched,
    // so comparing against the stored row is the only way to make this entry
    // mean anything.
    const submitted = {
      name, email, email2, email3, mobile, role, energy_category,
      bypass_2fa, can_upload_cycle_data, wbes_acronym, qca_name,
    };
    const norm = (v) => (v === null || v === undefined || v === '' ? '' : typeof v === 'boolean' ? String(v) : String(v).trim());
    const realChanges = Object.entries(submitted)
      .filter(([field, value]) => value !== undefined && norm(value) !== norm(current[field]))
      .map(([field, value]) => `${field}: ${norm(current[field]) || '—'} → ${norm(value) || '—'}`);
    if (password && password.trim() !== '') realChanges.push('password reset');
    const changedFields = realChanges.length ? realChanges.join('; ') : 'no field values changed';
    let deviceNote = '';
    if (password && password.trim() !== '') {
      await endUserSessions(username, 'password changed');
      const dropped = await forgetDevices(username);
      deviceNote = dropped ? ` ${dropped} trusted device(s) were signed out.` : '';
    }
    await logEvent('info',
      `Admin "${req.auth.username}" updated user "${username}" — ${changedFields}.${deviceNote}`);
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('[USERS PATCH ADMIN]', err);
    res.status(500).json({ error: 'Failed to update user details.' });
  }
});

// GET /api/users/wbes-directory — plant acronyms across every region.
//
// The region-scoped register below is right for a station: it picks from the
// plants its own centre despatches and has no business seeing the rest. A
// trader is the exception. Trading power out of NRLDC into ERLDC means naming
// an ERLDC entity, and a lookup that stopped at the trader's own region would
// make the buyer/seller fields unfillable.
//
// So this is deliberately the thinnest possible cross-region read: an acronym,
// a name, a region and a category. No owner, no coordinator, no filing, no
// count — nothing that would tell a trader anything about how another region
// is running. Restricted to traders and administrators, and it requires a
// search term, so it cannot be used to page out the national plant register.
router.get('/wbes-directory', async (req, res) => {
  const { search, region } = req.query;

  const mayLookUp = isAdmin(req) || req.auth.energy_category === 'Traders';
  if (!mayLookUp) {
    return res.status(403).json({ error: 'Only traders and administrators look up entities outside their own region.' });
  }

  const term = String(search || '').trim();
  if (term.length < 2) {
    return res.json([]);   // Not an error: an empty box is the normal state.
  }

  const params = [`%${term.toLowerCase()}%`];
  // A blocked acronym is never offered as a trade counterpart.
  const conditions = ['(LOWER(w.wbes_acronym) LIKE $1 OR LOWER(w.name) LIKE $1)', 'w.blocked = FALSE'];

  // Narrowing to one region is what the form does once a region is chosen, so
  // the suggestions match the side of the trade being filled in.
  if (region && String(region).trim()) {
    params.push(String(region).trim().toUpperCase());
    conditions.push(`w.region = $${params.length}`);
  }

  try {
    const result = await pool.query(
      `SELECT w.wbes_acronym, w.name, w.region, w.energy_category
         FROM wbes_entities w
        WHERE ${conditions.join(' AND ')}
        ORDER BY
          -- An exact acronym match is almost always the one being typed, so it
          -- leads regardless of alphabetical order.
          (LOWER(w.wbes_acronym) = $${params.length + 1}) DESC,
          w.wbes_acronym ASC
        LIMIT 25`,
      [...params, term.toLowerCase()]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[WBES DIRECTORY GET]', err);
    res.status(500).json({ error: 'Failed to search the entity register.' });
  }
});

// GET /api/users/wbes-entities — Search WBES plants
// A QCA caller only ever sees RE plants, since QCA coordination is limited to
// Renewable Energy. Admins and plant users see the whole register.
//
// Blocked acronyms are left out by default, because every caller but one is
// picking something to use. The exception is the registry tab in User
// Management, which passes includeBlocked=1: an administrator has to be able to
// see a blocked acronym in order to unblock it. Only an admin may ask.
router.get('/wbes-entities', async (req, res) => {
  const { search, category } = req.query;

  const conditions = [];
  const params = [];

  const includeBlocked = isAdmin(req)
    && (req.query.includeBlocked === '1' || req.query.includeBlocked === 'true');
  if (!includeBlocked) conditions.push('w.blocked = FALSE');

  if (search && search.trim()) {
    params.push(`%${search.trim().toLowerCase()}%`);
    conditions.push(`(LOWER(w.wbes_acronym) LIKE $${params.length} OR LOWER(w.name) LIKE $${params.length})`);
  }

  // QCAs are restricted to RE regardless of what they ask for.
  const effectiveCategory = req.auth.role === 'QCA' ? 'RE' : (category && category !== 'ALL' ? category : null);
  if (effectiveCategory) {
    params.push(effectiveCategory);
    conditions.push(`w.energy_category = $${params.length}`);
  }

  // The plant register is per region: a station only ever picks from plants
  // its own despatch centre operates.
  scopeToRegion(req, 'w.region', conditions, params);

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const result = await pool.query(
      `SELECT
         w.wbes_acronym,
         w.name,
         w.name AS plant_name,
         w.region,
         w.energy_category,
         w.utility_type,
         w.generator_type,
         w.generator_subtype,
         w.from_date,
         w.date_of_commissioning,
         w.blocked,
         w.blocked_reason,
         w.blocked_by,
         w.blocked_at,
         owner.username AS current_owner,
         owner.qca_name AS current_owner_qca
       FROM wbes_entities w
       LEFT JOIN LATERAL (
         SELECT upa.username, u.qca_name
         FROM user_plant_assignments upa
         JOIN users u ON upa.username = u.username
         WHERE upa.wbes_acronym = w.wbes_acronym AND (upa.to_date IS NULL OR upa.to_date >= CURRENT_DATE)
         ORDER BY upa.from_date DESC
         LIMIT 1
       ) owner ON TRUE
       ${where}
       ORDER BY w.wbes_acronym ASC`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[WBES ENTITIES GET]', err);
    res.status(500).json({ error: 'Failed to fetch plant list.' });
  }
});

// POST /api/users/wbes-entities — register one WBES acronym.
//
// The plant register used to grow only as a side effect of creating a user.
// Now that users self-register against acronyms that already exist, the
// register is filled first: a region's administrator adds the acronyms their
// stations will register against, one here or many through the bulk upload.
// It belongs to one region — the administrator's own — and no account is
// created with it.
router.post('/wbes-entities', requireAdmin, async (req, res) => {
  const region = regionForNewRow(req);
  if (!region) {
    return res.status(400).json({
      error: 'Registering a WBES acronym belongs to one region. Sign in as that region’s administrator.',
    });
  }

  const acronym = String(req.body.wbes_acronym || '').trim().toUpperCase();
  const name = String(req.body.name || req.body.display_name || '').trim();

  if (!WBES_ACRONYM_RULE.test(acronym)) {
    return res.status(400).json({ error: 'The WBES acronym must be 1–50 characters: letters and digits, with dots, hyphens or underscores.' });
  }
  if (!name) return res.status(400).json({ error: 'Give the entity a display name.' });

  // The full WBES_Utility format — all optional. When a Utility Type is given
  // the energy category is derived from it; otherwise the column keeps its
  // neutral 'RE' default and an admin can classify the row later.
  const utility_type = normalizeUtilityType(req.body.utility_type);
  const generator_type = normalizeGeneratorType(req.body.generator_type);
  const generator_subtype = normalizeGeneratorSubType(req.body.generator_subtype);
  const isoDate = (v) => { const s = String(v || '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
  const from_date = isoDate(req.body.from_date);
  const date_of_commissioning = isoDate(req.body.date_of_commissioning);
  const energy_category = utility_type ? deriveEnergyCategory(utility_type, generator_type) : 'RE';

  try {
    const clash = await pool.query('SELECT region FROM wbes_entities WHERE UPPER(wbes_acronym) = $1', [acronym]);
    if (clash.rows.length > 0) {
      return res.status(409).json({ error: `WBES acronym "${acronym}" is already registered (${clash.rows[0].region}).` });
    }

    const result = await pool.query(
      `INSERT INTO wbes_entities
         (wbes_acronym, name, region, utility_type, generator_type, generator_subtype, from_date, date_of_commissioning, energy_category)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING wbes_acronym, name, region, utility_type, generator_type, generator_subtype, from_date, date_of_commissioning, energy_category, created_at`,
      [acronym, name, region, utility_type, generator_type, generator_subtype, from_date, date_of_commissioning, energy_category]
    );

    await logEvent('success',
      `WBES acronym ${acronym} ("${name}") registered by "${req.auth.username}".`, region);
    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: `WBES acronym "${acronym}" is already registered.` });
    }
    console.error('[WBES ENTITY POST]', err);
    res.status(500).json({ error: 'Failed to register the WBES acronym.' });
  }
});

// GET /api/users/wbes-entities/template — the sample .xlsx to fill in and upload.
//
// So the national administrator never has to guess the format. Sheet one is the
// exact header row the bulk parser matches, with worked examples; sheet two
// documents the vocabulary. Extra columns are ignored on upload, so the real
// WBES export can be pasted straight in.
router.get('/wbes-entities/template', requireSuperAdmin, async (req, res) => {
  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Entities');
    ws.columns = [
      { header: 'Display Name', key: 'name', width: 44 },
      { header: 'WBES Acronym', key: 'acr', width: 22 },
      { header: 'Utility Type', key: 'util', width: 20 },
      { header: 'Region', key: 'region', width: 12 },
      { header: 'Generator Type', key: 'gen', width: 18 },
      { header: 'Generator SubType', key: 'sub', width: 20 },
      { header: 'From Date', key: 'from', width: 14 },
      { header: 'Date of Commissioning', key: 'com', width: 20 },
    ];
    ws.getRow(1).font = { bold: true };
    ws.addRow({ name: 'Example Solar Park Pvt Ltd', acr: 'EXAMPLE_SOLAR', util: 'REGIONAL_ENTITY', region: 'NRLDC', gen: 'RENEWABLE', sub: 'SOLAR', from: '2023-04-01', com: '2022-11-15' });
    ws.addRow({ name: 'Example Thermal Power Station', acr: 'EXAMPLE_TPS', util: 'ISGS', region: 'NRLDC', gen: 'THERMAL', sub: 'COAL', from: '', com: '' });
    ws.addRow({ name: 'Example Captive Consumer HTSC 0001', acr: 'EXAMPLE_HTSC', util: 'EMBEDDED_IN_STATE', region: 'NRLDC', gen: '', sub: '', from: '', com: '' });

    const legend = wb.addWorksheet('Allowed values');
    legend.columns = [{ header: 'Column', key: 'c', width: 20 }, { header: 'Allowed values', key: 'v', width: 74 }];
    legend.getRow(1).font = { bold: true };
    legend.addRow({ c: 'Utility Type', v: UTILITY_TYPES.join(', ') });
    legend.addRow({ c: 'Generator Type', v: GENERATOR_TYPES.join(', ') + '  (leave blank for non-generators)' });
    legend.addRow({ c: 'Generator SubType', v: GENERATOR_SUBTYPES.join(', ') + '  (optional)' });
    legend.addRow({ c: 'From Date', v: 'YYYY-MM-DD (optional)' });
    legend.addRow({ c: 'Date of Commissioning', v: 'YYYY-MM-DD (optional)' });
    legend.addRow({ c: 'Region', v: 'The despatch-centre acronym the entity belongs to (e.g. NRLDC, ERLDC, WRLDC, SRLDC, NERLDC; use NLDC for nationally-registered entities such as inter-state traders)' });
    legend.addRow({ c: 'Note', v: 'Display Name, WBES Acronym and Region are required. Everything else is optional but recommended — without a Utility Type an acronym is uncategorised until an admin sets its type.' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="WBES_Upload_Template.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('[WBES TEMPLATE]', err);
    res.status(500).json({ error: 'Failed to build the template.' });
  }
});

// POST /api/users/wbes-entities/bulk — load the national register from a sheet.
//
// The file is matched by header name, in any order: Display Name, WBES Acronym
// and Region are required; Utility Type and Generator Type are read when present
// and used to classify the row and derive its energy category. Each row lands in
// the region its OWN Region column names, so one upload of the national WBES list
// fills all five regions at once, including any that has no administrator yet.
// Re-uploading re-classifies rows already on the register.
//
// That is why this is the national administrator's route alone. A regional admin
// uploading a file scoped to itself was the old behaviour, and it made the
// national list unusable: uploading it as the NRLDC admin imported the 1,344
// NRLDC rows and discarded the other 2,842. Letting a regional admin keep the
// upload but honour the Region column would instead hand every admin a way to
// plant acronyms in regions they do not run, so regional admins get the capped
// /batch route below and this one is reserved.
router.post('/wbes-entities/bulk', requireSuperAdmin, handleSheetUploadErrors(sheetUpload.single('file')), async (req, res) => {
  const cleanup = () => { try { if (req.file?.path) fs.unlinkSync(req.file.path); } catch { /* already gone */ } };

  if (!req.file) return res.status(400).json({ error: 'Please upload an .xlsx file.' });

  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(req.file.path);
    const ws = workbook.worksheets[0];
    if (!ws || ws.rowCount < 2) {
      cleanup();
      return res.status(400).json({ error: 'The sheet has no data rows.' });
    }

    // Locate the columns by header (row 1), tolerant to order and casing.
    const headers = [];
    ws.getRow(1).eachCell((cell, col) => { headers[col] = String(cell.value ?? '').trim().toLowerCase(); });
    const findCol = (needles) => headers.findIndex(h => h && needles.some(n => h.includes(n)));
    const nameCol = findCol(['display name', 'name']);
    const acrCol  = findCol(['wbes', 'acronym']);
    const regCol  = findCol(['region', 'rldc']);
    // Optional — present in the real WBES export, absent from a hand-made sheet.
    // When absent, a row simply carries no type (energy_category defaults to RE)
    // and an administrator can classify it later.
    const utilCol = findCol(['utility type', 'utility']);
    const genCol  = findCol(['generator type', 'generator']);
    // The rest of the WBES_Utility format — descriptive, read when present.
    // findCol matches on `includes`, so search 'sub' before the bare 'generator'
    // match above cannot shadow it: findCol returns the first header containing
    // the needle, and 'generator subtype' contains 'generator' too, so we look
    // for the sub-type by its own distinctive word.
    const subCol  = findCol(['subtype', 'sub type', 'sub-type']);
    const fromCol = findCol(['from date']);
    const comCol  = findCol(['date of commissioning', 'commissioning']);
    if (nameCol === -1 || acrCol === -1 || regCol === -1) {
      cleanup();
      return res.status(400).json({ error: 'The file needs Display Name, WBES Acronym and Region columns.' });
    }

    const text = (row, col) => {
      const v = row.getCell(col).value;
      if (v && typeof v === 'object' && 'text' in v) return String(v.text).trim(); // rich text / hyperlink
      return String(v ?? '').trim();
    };

    // A sheet date cell may be a JS Date, an ISO string, or a display string.
    // Keep only a clean YYYY-MM-DD; anything else becomes null rather than a
    // bad DATE that would abort the whole upload.
    const sheetDate = (row, col) => {
      if (col <= 0) return null;
      const v = row.getCell(col).value;
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      const s = String(v ?? '').trim();
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
    };

    // The regions a row may name, read once. Asking the registry per row would
    // be four thousand round trips for an answer that cannot change mid-upload.
    const regionRes = await pool.query('SELECT acronym FROM regions WHERE status = $1', ['Active']);
    const validRegions = new Set(regionRes.rows.map(r => r.acronym));

    const skipped = [];   // one human-readable line per row not imported
    const candidates = [];
    const rowOf = new Map();   // acronym → sheet row, for the skip lines below
    const seen = new Set();    // the file itself repeats acronyms

    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const name = text(row, nameCol);
      const acronym = text(row, acrCol).toUpperCase();
      const rowRegion = text(row, regCol).toUpperCase();
      if (!name && !acronym && !rowRegion) continue;   // genuinely blank row

      if (!WBES_ACRONYM_RULE.test(acronym)) { skipped.push(`Row ${r}: invalid acronym “${acronym || '(blank)'}”.`); continue; }
      if (!name) { skipped.push(`Row ${r}: ${acronym} has no display name.`); continue; }
      // The region must be one this portal knows. Checked against the regions
      // table rather than a hard-coded list, so a region opened later needs no
      // change here — and a typo in the column is reported, not silently obeyed.
      if (!validRegions.has(rowRegion)) {
        skipped.push(`Row ${r}: ${acronym} names region “${rowRegion || '(blank)'}”, which does not exist.`);
        continue;
      }
      if (seen.has(acronym)) { skipped.push(`Row ${r}: ${acronym} appears more than once in this file.`); continue; }

      const utility_type = utilCol > 0 ? normalizeUtilityType(text(row, utilCol)) : null;
      const generator_type = genCol > 0 ? normalizeGeneratorType(text(row, genCol)) : null;
      const generator_subtype = subCol > 0 ? normalizeGeneratorSubType(text(row, subCol)) : null;
      const from_date = sheetDate(row, fromCol);
      const date_of_commissioning = sheetDate(row, comCol);
      const energy_category = deriveEnergyCategory(utility_type, generator_type);

      seen.add(acronym);
      rowOf.set(acronym, r);
      candidates.push({ acronym, name, region: rowRegion, utility_type, generator_type, generator_subtype, from_date, date_of_commissioning, energy_category });
    }

    // A re-upload re-classifies rows already on the register rather than
    // skipping them — that is how the type reaches rows loaded before it existed.
    const { inserted, updated } = await upsertWbesTypedRows(candidates);

    const byRegion = {};
    for (const c of candidates) {
      if (inserted.has(c.acronym)) byRegion[c.region] = (byRegion[c.region] || 0) + 1;
    }

    cleanup();
    const summary = Object.keys(byRegion).sort().map(k => `${k} ${byRegion[k]}`).join(', ') || 'none';
    await logEvent('success',
      `WBES national upload by "${req.auth.username}": ${inserted.size} added (${summary}), `
      + `${updated.size} re-classified, ${skipped.length} skipped.`,
      null);
    res.json({
      importedCount: inserted.size,
      updatedCount: updated.size,
      skippedCount: skipped.length,
      skipped: skipped.slice(0, 100),
      byRegion,
    });
  } catch (err) {
    cleanup();
    console.error('[WBES BULK]', err);
    res.status(500).json({ error: 'Failed to process the WBES upload. Check that the file is a valid .xlsx workbook.' });
  }
});

// POST /api/users/wbes-entities/batch — register up to MAX_BATCH acronyms typed
// or pasted into the grid in the UI.
//
// This is how a regional administrator fills its register. There is no file and
// no header matching, which is the point: the format rules of a spreadsheet were
// the thing regional admins got wrong, and a small typed batch cannot become a
// bulk load of somebody else's region.
//
// Who may name the region is the whole security boundary here. A regional admin
// cannot: theirs comes from the account making the request, so there is no field
// to tamper with — the same rule regionForNewAccount applies to accounts. The
// national administrator must name one, which is what lets it add a handful of
// acronyms to a region that has no administrator of its own yet.
router.post('/wbes-entities/batch', requireAdmin, async (req, res) => {
  const entries = Array.isArray(req.body.entries) ? req.body.entries : null;
  if (!entries || entries.length === 0) {
    return res.status(400).json({ error: 'Add at least one acronym.' });
  }
  if (entries.length > MAX_BATCH) {
    return res.status(400).json({
      error: `Register at most ${MAX_BATCH} acronyms at a time. You sent ${entries.length}.`,
    });
  }

  let region;
  if (isSuperAdmin(req)) {
    region = String(req.body.region || '').trim().toUpperCase();
    if (!region) {
      return res.status(400).json({ error: 'Choose the region these acronyms belong to.' });
    }
    if (!(await regionExists(region))) {
      return res.status(400).json({ error: `“${region}” is not a region this portal knows.` });
    }
  } else {
    region = regionForNewRow(req);
    if (!region) {
      return res.status(400).json({ error: 'Registering a WBES acronym belongs to one region.' });
    }
  }

  const skipped = [];
  const candidates = [];
  const seen = new Set();

  const cleanDate = (v) => {
    const s = String(v || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;   // the grid sends ISO dates
  };

  entries.forEach((entry, i) => {
    const label = `Row ${i + 1}`;
    const acronym = String(entry?.wbes_acronym || '').trim().toUpperCase();
    const name = String(entry?.name || '').trim();
    if (!acronym && !name) return;   // an untouched row in the grid

    if (!WBES_ACRONYM_RULE.test(acronym)) { skipped.push(`${label}: invalid acronym “${acronym || '(blank)'}”.`); return; }
    if (!name) { skipped.push(`${label}: ${acronym} has no display name.`); return; }
    if (seen.has(acronym)) { skipped.push(`${label}: ${acronym} is repeated in this batch.`); return; }

    // The full WBES_Utility format — all optional, normalised so a typo becomes
    // "no type" rather than a bad value, and the energy category is derived in
    // insertWbesRows from the utility type.
    const utility_type = normalizeUtilityType(entry?.utility_type);
    const generator_type = normalizeGeneratorType(entry?.generator_type);
    const generator_subtype = normalizeGeneratorSubType(entry?.generator_subtype);
    const from_date = cleanDate(entry?.from_date);
    const date_of_commissioning = cleanDate(entry?.date_of_commissioning);

    seen.add(acronym);
    candidates.push({ acronym, name, region, utility_type, generator_type, generator_subtype, from_date, date_of_commissioning, label });
  });

  if (candidates.length === 0 && skipped.length === 0) {
    return res.status(400).json({ error: 'Every row was blank. Fill in at least one.' });
  }

  try {
    const written = await insertWbesRows(candidates);
    for (const c of candidates) {
      if (!written.has(c.acronym)) skipped.push(`${c.label}: ${c.acronym} is already registered.`);
    }

    await logEvent('success',
      `WBES batch by "${req.auth.username}": ${written.size} added to ${region}, ${skipped.length} skipped.`, region);
    res.json({ importedCount: written.size, skippedCount: skipped.length, skipped, region });
  } catch (err) {
    console.error('[WBES BATCH]', err);
    res.status(500).json({ error: 'Failed to register the acronyms.' });
  }
});

/**
 * Everything that would be damaged by deleting an acronym.
 *
 * The foreign keys as they stand would go quietly: user_plant_assignments and
 * transfer_requests are ON DELETE CASCADE, and discrepancies.wbes_acronym is ON
 * DELETE SET NULL — so a blind DELETE would erase assignment history and detach
 * filed discrepancies from the plant they were filed for. Two more columns hold
 * an acronym with no foreign key at all (users.wbes_acronym, and the trade
 * counterpart columns), so the database would not even notice those.
 *
 * Returns [{ label, count }] for whatever is non-zero.
 */
async function wbesReferences(acronym) {
  const checks = [
    ['account holding it', 'SELECT COUNT(*)::int AS n FROM users WHERE UPPER(TRIM(wbes_acronym)) = $1'],
    ['plant assignment', 'SELECT COUNT(*)::int AS n FROM user_plant_assignments WHERE UPPER(wbes_acronym) = $1'],
    ['transfer request', 'SELECT COUNT(*)::int AS n FROM transfer_requests WHERE UPPER(wbes_acronym) = $1'],
    ['filed discrepancy', `SELECT COUNT(*)::int AS n FROM discrepancies
                            WHERE UPPER(wbes_acronym) = $1
                               OR UPPER(buyer_wbes_acronym) = $1
                               OR UPPER(seller_wbes_acronym) = $1`],
    ['pending registration', `SELECT COUNT(*)::int AS n FROM registration_requests
                               WHERE UPPER(TRIM(wbes_acronym)) = $1 AND status = 'Pending'`],
  ];

  const found = [];
  for (const [label, sql] of checks) {
    const res = await pool.query(sql, [acronym]);
    if (res.rows[0].n > 0) found.push({ label, count: res.rows[0].n });
  }
  return found;
}

/** Load an acronym and check the caller may act on its region. */
async function loadWbesForAdmin(req, res) {
  const acronym = String(req.params.acronym || '').trim().toUpperCase();
  const found = await pool.query(
    `SELECT wbes_acronym, name, region, blocked, utility_type, generator_type,
            generator_subtype, from_date, date_of_commissioning
       FROM wbes_entities WHERE UPPER(wbes_acronym) = $1`,
    [acronym]
  );
  if (found.rows.length === 0) {
    res.status(404).json({ error: `“${acronym}” is not in the register.` });
    return null;
  }
  const entity = found.rows[0];
  if (!canActOnRegion(req, entity.region)) {
    res.status(403).json(crossRegionError(req));
    return null;
  }
  return entity;
}

// POST /api/users/wbes-entities/:acronym/delete — remove an acronym nothing uses.
//
// Deletion is for an acronym entered by mistake. One that is genuinely in use is
// refused and blocked instead: see wbesReferences above for what "in use" costs
// if it is ignored.
router.post('/wbes-entities/:acronym/delete', requireAdmin, async (req, res) => {
  try {
    const entity = await loadWbesForAdmin(req, res);
    if (!entity) return;

    const refs = await wbesReferences(entity.wbes_acronym.toUpperCase());
    if (refs.length > 0) {
      const detail = refs.map(r => `${r.count} ${r.label}${r.count === 1 ? '' : 's'}`).join(', ');
      return res.status(409).json({
        error: `${entity.wbes_acronym} is in use (${detail}), so deleting it would take that history with it. `
             + 'Block it instead — it stays on record but can no longer be claimed or filed against.',
        references: refs,
      });
    }

    await pool.query('DELETE FROM wbes_entities WHERE wbes_acronym = $1', [entity.wbes_acronym]);
    await logEvent('success',
      `WBES acronym ${entity.wbes_acronym} ("${entity.name}") deleted by "${req.auth.username}".`, entity.region);
    res.json({ deleted: entity.wbes_acronym });
  } catch (err) {
    console.error('[WBES DELETE]', err);
    res.status(500).json({ error: 'Failed to delete the acronym.' });
  }
});

// POST /api/users/wbes-entities/:acronym/block — freeze or unfreeze an acronym.
//
// A blocked acronym is frozen completely: it disappears from the sign-up lookup,
// the assignment picker and the trade directory, and whoever already holds it
// can no longer file against it. What it does NOT do is rewrite history — past
// discrepancies still name it, which is why blocking is the safe answer for an
// acronym that cannot be deleted. Reversible; see the enforcement points marked
// "blocked" across this file, routes/auth.js and routes/discrepancies.js.
router.post('/wbes-entities/:acronym/block', requireAdmin, async (req, res) => {
  const blocked = req.body.blocked === true || req.body.blocked === 'true';
  const reason = String(req.body.reason || '').trim();

  try {
    const entity = await loadWbesForAdmin(req, res);
    if (!entity) return;

    const result = await pool.query(
      `UPDATE wbes_entities
          SET blocked = $2,
              blocked_reason = $3,
              blocked_by = $4,
              blocked_at = $5
        WHERE wbes_acronym = $1
        RETURNING wbes_acronym, name, region, blocked, blocked_reason, blocked_by, blocked_at`,
      [entity.wbes_acronym, blocked, blocked ? reason : '', blocked ? req.auth.username : null, blocked ? new Date() : null]
    );

    await logEvent('warning',
      `WBES acronym ${entity.wbes_acronym} ${blocked ? 'blocked' : 'unblocked'} by "${req.auth.username}"`
      + `${blocked && reason ? `: ${reason}` : '.'}`, entity.region);
    res.json(result.rows[0]);
  } catch (err) {
    console.error('[WBES BLOCK]', err);
    res.status(500).json({ error: 'Failed to update the acronym.' });
  }
});

// POST /api/users/wbes-entities/:acronym/update — correct a mis-imported classification.
//
// The type comes from the national upload, which now and then has a row wrong.
// The RLDC that owns the acronym (or the national account) fixes it here.
// Changing the Utility Type re-derives the working energy_category in one edit,
// so the sign-up gate and the filing rules stay consistent with the correction.
router.post('/wbes-entities/:acronym/update', requireAdmin, async (req, res) => {
  const { utility_type, generator_type, generator_subtype, from_date, date_of_commissioning, name } = req.body || {};

  if (utility_type !== undefined && utility_type !== null && utility_type !== ''
      && !UTILITY_TYPES.includes(String(utility_type).toUpperCase())) {
    return res.status(400).json({ error: `Utility type must be one of: ${UTILITY_TYPES.join(', ')}.` });
  }

  try {
    const entity = await loadWbesForAdmin(req, res);
    if (!entity) return;

    // Absent field → keep what is there; blank → clear it.
    const newUtility = utility_type === undefined ? entity.utility_type
                     : (utility_type ? String(utility_type).toUpperCase() : null);
    const newGenerator = generator_type === undefined ? entity.generator_type
                       : (generator_type ? normalizeGeneratorType(generator_type) : null);
    const newSubtype = generator_subtype === undefined ? entity.generator_subtype
                     : (generator_subtype ? normalizeGeneratorSubType(generator_subtype) : null);
    const isoOrKeep = (v, current) => v === undefined ? current
                     : (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '').trim()) ? String(v).trim() : null);
    const newFrom = isoOrKeep(from_date, entity.from_date);
    const newCommission = isoOrKeep(date_of_commissioning, entity.date_of_commissioning);
    const newName = (name !== undefined && String(name).trim()) ? String(name).trim() : entity.name;
    const energy_category = deriveEnergyCategory(newUtility, newGenerator);

    const result = await pool.query(
      `UPDATE wbes_entities
          SET name = $2, utility_type = $3, generator_type = $4, generator_subtype = $5,
              from_date = $6, date_of_commissioning = $7, energy_category = $8
        WHERE wbes_acronym = $1
        RETURNING wbes_acronym, name, region, utility_type, generator_type, generator_subtype,
                  from_date, date_of_commissioning, energy_category, blocked, blocked_reason`,
      [entity.wbes_acronym, newName, newUtility, newGenerator, newSubtype, newFrom, newCommission, energy_category]
    );

    await logEvent('info',
      `WBES acronym ${entity.wbes_acronym} re-classified by "${req.auth.username}": `
      + `utility_type=${newUtility || '—'}, category=${energy_category}.`, entity.region);
    res.json(result.rows[0]);
  } catch (err) {
    console.error('[WBES PATCH]', err);
    res.status(500).json({ error: 'Failed to update the acronym.' });
  }
});

// GET /api/users/qca-status — the QCA Status page.
//
// Every QCA in the admin's region with the plants under it, current and past,
// so an administrator can see who coordinates what and correct an assignment's
// active dates (via PATCH /assignments/:id). Scoped on the QCA account's own
// region so a QCA with no plants yet still appears (a LEFT JOIN leaves the plant
// columns NULL). A QCA and the plants it coordinates share a region.
router.get('/qca-status', requireAdmin, async (req, res) => {
  try {
    // The page can be switched off per region in System Parameters; when off the
    // tab is hidden and this endpoint refuses too. Defaults to on when absent.
    // The switch is per region. A national account belongs to none and reads
    // every region, so one region's switch does not close the screen for it —
    // falling back to the default region's switch showed it a tab that only
    // ever answered "switched off".
    const enabled = req.auth?.region
      ? await getBoolean('feature_qca_status', req.auth.region, true)
      : true;
    if (!enabled) {
      return res.status(403).json({ error: 'The QCA Status page is currently switched off by the administrator.' });
    }
    const params = [];
    const conditions = ["u.role = 'QCA'"];
    scopeToRegion(req, 'u.region', conditions, params);
    const where = `WHERE ${conditions.join(' AND ')}`;

    const result = await pool.query(
      `SELECT a.id AS assignment_id, a.from_date, a.to_date, a.created_at,
              u.username AS qca_username, u.name AS qca_full_name, u.qca_name,
              u.region AS qca_region, u.locked AS qca_locked,
              w.wbes_acronym, w.name AS plant_name, w.region AS plant_region,
              w.energy_category, w.blocked,
              (a.to_date IS NULL OR a.to_date >= CURRENT_DATE) AS is_active
         FROM users u
         LEFT JOIN user_plant_assignments a ON LOWER(a.username) = LOWER(u.username)
         LEFT JOIN wbes_entities w ON UPPER(w.wbes_acronym) = UPPER(a.wbes_acronym)
         ${where}
        ORDER BY u.username ASC, a.from_date DESC NULLS LAST`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[QCA STATUS GET]', err);
    res.status(500).json({ error: 'Failed to fetch QCA status.' });
  }
});

// GET /api/users/:username/assignments — Fetch user plant assignments
router.get('/:username/assignments', requireSelfOrAdmin('username'), requireSameRegion(), async (req, res) => {
  const { username } = req.params;
  try {
    const result = await pool.query(
      `SELECT u.id, u.username, u.wbes_acronym, u.from_date, u.to_date, p.name as plant_name
       FROM user_plant_assignments u
       JOIN wbes_entities p ON u.wbes_acronym = p.wbes_acronym
       WHERE LOWER(u.username) = LOWER($1)
       ORDER BY u.from_date DESC`,
      [username]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[ASSIGNMENTS GET]', err);
    res.status(500).json({ error: 'Failed to fetch assignments.' });
  }
});

// POST /api/users/:username/assignments — Create a plant assignment or trigger transfer request
router.post('/:username/assignments', requireSelfOrAdmin('username'), requireSameRegion(), async (req, res) => {
  const { username } = req.params;
  const { wbes_acronym, from_date, to_date } = req.body;

  if (!wbes_acronym || !from_date) {
    return res.status(400).json({ error: 'WBES Acronym and From Date are required.' });
  }

  const acronym = wbes_acronym.trim().toUpperCase();

  try {
    const plantRes = await pool.query(
      'SELECT name, region, energy_category, blocked, blocked_reason FROM wbes_entities WHERE wbes_acronym = $1',
      [acronym]
    );
    if (plantRes.rows.length === 0) {
      return res.status(400).json({ error: `WBES Acronym "${acronym}" is not registered in the system.` });
    }

    // A plant belongs to one region, and only that region's admin (or the
    // national administrator) may assign or transfer it. Without this guard a
    // regional admin could reference a plant from another region — the target
    // QCA is already confined to the caller's region by requireSameRegion, but
    // the plant was not — and silently move or claim it across the boundary,
    // invisibly to the region that actually owns the plant.
    if (!isSuperAdmin(req) && plantRes.rows[0].region !== req.auth.region) {
      return res.status(403).json({ error: `"${acronym}" belongs to ${plantRes.rows[0].region} and can only be managed by that region.` });
    }
    // A blocked acronym cannot be newly claimed.
    if (plantRes.rows[0].blocked) {
      return res.status(403).json({
        error: `"${acronym}" is blocked by its RLDC and cannot be assigned`
             + `${plantRes.rows[0].blocked_reason ? `: ${plantRes.rows[0].blocked_reason}` : '.'}`,
      });
    }

    // Plant assignments are the QCA mechanism: the holder must be a QCA, and
    // only RE plants may be placed under one.
    const targetRes = await pool.query('SELECT role FROM users WHERE LOWER(username) = LOWER($1)', [username]);
    if (targetRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    if (targetRes.rows[0].role !== 'QCA') {
      return res.status(403).json({ error: 'Plant assignments apply to QCA accounts only.' });
    }
    if (plantRes.rows[0].energy_category !== 'RE') {
      await logEvent('warn', `Assignment BLOCKED: QCA "${username}" attempted to claim non-RE plant ${acronym} (${plantRes.rows[0].energy_category}).`);
      return res.status(400).json({ error: `Plant "${acronym}" is an ${plantRes.rows[0].energy_category} entity. QCA management is available for Renewable Energy (RE) plants only.` });
    }

    const activeRes = await pool.query(
      `SELECT * FROM user_plant_assignments 
       WHERE wbes_acronym = $1 AND (to_date IS NULL OR to_date >= $2)
       ORDER BY from_date DESC LIMIT 1`,
      [acronym, from_date]
    );

    if (activeRes.rows.length > 0) {
      const activeOwner = activeRes.rows[0];
      if (activeOwner.username.toLowerCase() !== username.toLowerCase()) {
        const pending = await pendingTransferFor(acronym);
        if (pending) {
          return res.status(409).json({ error: pendingTransferConflict(pending, username, acronym) });
        }
        await pool.query(
          `INSERT INTO transfer_requests (wbes_acronym, from_username, to_username, effective_date, status, requested_by)
           VALUES ($1, $2, $3, $4, 'Pending', $5)`,
          [acronym, activeOwner.username, username, from_date, username]
        );
        await logEvent('info', `Transfer request submitted for plant ${acronym} from user ${activeOwner.username} to ${username} effective ${from_date}`);
        return res.json({ success: true, status: 'TransferPending', message: `Plant "${acronym}" is currently assigned to user "${activeOwner.username}". A transfer request has been submitted for RLDC Admin approval.` });
      } else {
        return res.status(400).json({ error: `Plant "${acronym}" is already assigned to you for this period.` });
      }
    }

    // The plant is unowned for this date. Who may make it live depends on who is
    // asking. An admin IS the approving authority, so an admin assigns directly.
    // A QCA claiming a plant — even one nobody holds, even for the first time —
    // no longer takes effect on its own word: it raises a claim request
    // (a transfer with no outgoing party) for an RLDC admin to approve, exactly
    // like claiming an owned plant. Until approved there is no active assignment,
    // so the discrepancy filing gate keeps the QCA from filing against it.
    if (!isAdmin(req)) {
      const pending = await pendingTransferFor(acronym);
      if (pending) {
        return res.status(409).json({ error: pendingTransferConflict(pending, username, acronym) });
      }
      await pool.query(
        `INSERT INTO transfer_requests (wbes_acronym, from_username, to_username, effective_date, status, requested_by)
         VALUES ($1, NULL, $2, $3, 'Pending', $4)`,
        [acronym, username, from_date, username]
      );
      await logEvent('info', `Plant claim request submitted for unassigned plant ${acronym} by QCA ${username} effective ${from_date}`);
      return res.json({
        success: true,
        status: 'ClaimPending',
        message: `Your request to manage "${acronym}" has been submitted for RLDC Admin approval. You can file against it once it is approved.`,
      });
    }

    const result = await pool.query(
      `INSERT INTO user_plant_assignments (username, wbes_acronym, from_date, to_date)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [username, acronym, from_date, to_date || null]
    );
    await logEvent('success', `Direct plant assignment by admin "${req.auth.username}": ${acronym} assigned to user ${username} from ${from_date}`);
    res.status(201).json({
      success: true,
      status: 'Assigned',
      assignment: result.rows[0],
      message: `Plant "${acronym}" has been successfully assigned to ${username}.`
    });
  } catch (err) {
    // The one-pending-per-plant index tripped: two submissions raced past the
    // app guard. Report it the same way the guard does rather than as a 500.
    if (err.code === '23505') {
      return res.status(409).json({ error: `"${acronym}" already has a transfer request awaiting RLDC Admin approval.` });
    }
    console.error('[ASSIGNMENT CREATE]', err);
    res.status(500).json({ error: 'Failed to create plant assignment.' });
  }
});

// GET /api/users/transfer-requests — Fetch transfer requests
// Admins see every request; everyone else sees only the ones they raised or
// are a party to.
router.get('/transfer-requests', async (req, res) => {
  try {
    const baseQuery = `SELECT tr.*, p.name AS plant_name, p.energy_category, p.region,
              f.qca_name AS from_qca_name, f.name AS from_qca_full_name,
              t.qca_name AS to_qca_name,   t.name AS to_qca_full_name,
              rq.name AS requested_by_name
       FROM transfer_requests tr
       JOIN wbes_entities p ON tr.wbes_acronym = p.wbes_acronym
       LEFT JOIN users f  ON LOWER(f.username)  = LOWER(tr.from_username)
       LEFT JOIN users t  ON LOWER(t.username)  = LOWER(tr.to_username)
       LEFT JOIN users rq ON LOWER(rq.username) = LOWER(tr.requested_by)`;

    // An admin sees the transfers for plants in their own region.
    const adminParams = [];
    const adminConditions = [];
    scopeToRegion(req, 'p.region', adminConditions, adminParams);
    const adminWhere = adminConditions.length ? `WHERE ${adminConditions.join(' AND ')}` : '';

    const result = isAdmin(req)
      ? await pool.query(`${baseQuery} ${adminWhere} ORDER BY tr.created_at DESC`, adminParams)
      : await pool.query(
          `${baseQuery}
           WHERE LOWER(tr.requested_by) = LOWER($1)
              OR LOWER(tr.from_username) = LOWER($1)
              OR LOWER(tr.to_username) = LOWER($1)
           ORDER BY tr.created_at DESC`,
          [req.auth.username]
        );
    res.json(result.rows);
  } catch (err) {
    console.error('[TRANSFER REQUESTS GET]', err);
    res.status(500).json({ error: 'Failed to fetch transfer requests.' });
  }
});

// POST /api/users/transfer-requests — Submit a transfer request directly
router.post('/transfer-requests', async (req, res) => {
  const { wbes_acronym, to_username, effective_date, requested_by } = req.body;
  if (!wbes_acronym || !to_username || !effective_date || !requested_by) {
    return res.status(400).json({ error: 'All fields are required.' });
  }
  const acronym = wbes_acronym.trim().toUpperCase();

  // A user may only raise a transfer in their own name.
  if (!isAdmin(req) && requested_by.toLowerCase() !== req.auth.username.toLowerCase()) {
    return res.status(403).json({ error: 'You may only raise a transfer request in your own name.' });
  }

  try {
    // QCA transfers apply to RE plants handed to a QCA account — nothing else.
    const plantCategory = await getPlantCategory(acronym);
    if (plantCategory === null) {
      return res.status(400).json({ error: `WBES Acronym "${acronym}" is not registered in the system.` });
    }
    if (plantCategory !== 'RE') {
      await logEvent('warn', `Transfer BLOCKED: non-RE plant ${acronym} (${plantCategory}) cannot be placed under a QCA.`);
      return res.status(400).json({ error: `Plant "${acronym}" is an ${plantCategory} entity. QCA transfers apply to Renewable Energy (RE) plants only.` });
    }

    // A plant is transferred only by its own region (or the national admin) —
    // the same boundary the assignment route enforces.
    const plantRegionRes = await pool.query('SELECT region FROM wbes_entities WHERE UPPER(wbes_acronym) = UPPER($1)', [acronym]);
    if (!isSuperAdmin(req) && plantRegionRes.rows[0]?.region !== req.auth.region) {
      return res.status(403).json({ error: `"${acronym}" belongs to ${plantRegionRes.rows[0]?.region} and can only be managed by that region.` });
    }

    const targetRes = await pool.query(
      "SELECT role FROM users WHERE LOWER(username) = LOWER($1)",
      [to_username]
    );
    if (targetRes.rows.length === 0 || targetRes.rows[0].role !== 'QCA') {
      return res.status(400).json({ error: 'The selected transfer target is not a registered QCA account.' });
    }

    const ownerRes = await pool.query(
      `SELECT username FROM user_plant_assignments 
       WHERE wbes_acronym = $1 AND (to_date IS NULL OR to_date >= $2) 
       ORDER BY from_date DESC LIMIT 1`,
      [acronym, effective_date]
    );
    const from_username = ownerRes.rows[0]?.username || null;

    // A QCA may only transfer a plant it actually holds on the effective date.
    // The RE-plant-user "change my QCA" flow is exempt: there the requester is
    // the plant account, not the owner.
    if (req.auth.role === 'QCA'
        && (!from_username || from_username.toLowerCase() !== req.auth.username.toLowerCase())) {
      return res.status(403).json({ error: 'You can only transfer a plant that is currently assigned to you on the effective date.' });
    }

    // Refuse early if the outgoing QCA has already filed for this plant on or
    // after the effective date — approving it would strand that discrepancy in
    // the receiving QCA's window. Re-checked authoritatively at approval.
    const conflicts = await findTransferConflicts(pool, { fromUsername: from_username, acronym, effectiveDate: effective_date });
    if (conflicts.length > 0) {
      return res.status(409).json({ error: transferConflictMessage(conflicts) });
    }

    // One transfer in flight per plant (to any target): a second submission —
    // whether an identical resubmission or a competing claim by another QCA —
    // is refused until the pending one is decided. See pendingTransferFor.
    const pending = await pendingTransferFor(acronym);
    if (pending) {
      return res.status(409).json({ error: pendingTransferConflict(pending, to_username, acronym) });
    }

    const result = await pool.query(
      `INSERT INTO transfer_requests (wbes_acronym, from_username, to_username, effective_date, status, requested_by)
       VALUES ($1, $2, $3, $4, 'Pending', $5) RETURNING *`,
      [acronym, from_username, to_username, effective_date, requested_by]
    );
    await logEvent('info', `Plant user submitted transfer request for ${acronym} to user ${to_username} effective ${effective_date}`);
    res.status(201).json({ success: true, request: result.rows[0] });
  } catch (err) {
    // A foreign-key violation means a named account or plant does not exist —
    // the caller's mistake, so a 400 rather than a 500 (which reads as "the
    // server broke" to whoever is watching the error rate).
    if (err.code === '23503') {
      return res.status(400).json({ error: 'One of the accounts or plants named in this request does not exist.' });
    }
    // The one-pending-per-plant index tripped: a concurrent submission won the
    // race. Same 409 the app guard returns.
    if (err.code === '23505') {
      return res.status(409).json({ error: `"${acronym}" already has a transfer request awaiting RLDC Admin approval.` });
    }
    console.error('[TRANSFER CREATE]', err);
    res.status(500).json({ error: 'Failed to submit transfer request.' });
  }
});

// POST /api/users/transfer-requests/:id/process — Process transfer request approval
router.post('/transfer-requests/:id/process', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  if (!['Approved', 'Rejected'].includes(status)) {
    return res.status(400).json({ error: 'Status must be Approved or Rejected.' });
  }

  try {
    // Closing the outgoing assignment, opening the incoming one and marking
    // the request processed must all land together — a half-applied transfer
    // would leave a plant with two owners or none.
    const outcome = await withTransaction(async (client) => {
      // FOR UPDATE so two admins clicking at once cannot both process it.
      const trRes = await client.query('SELECT * FROM transfer_requests WHERE id = $1 FOR UPDATE', [id]);
      if (trRes.rows.length === 0) {
        return { status: 404, body: { error: 'Transfer request not found.' } };
      }
      // A transfer belongs to the region of the plant being transferred.
      const plantRegion = await client.query(
        'SELECT region FROM wbes_entities WHERE UPPER(wbes_acronym) = UPPER($1)',
        [trRes.rows[0].wbes_acronym]
      );
      if (!canActOnRegion(req, plantRegion.rows[0]?.region)) {
        return { status: 403, body: crossRegionError(req) };
      }

      const tr = trRes.rows[0];
      if (tr.status !== 'Pending') {
        return { status: 400, body: { error: 'This transfer request has already been processed.' } };
      }

      if (status === 'Approved') {
        // Authoritative conflict re-check: a discrepancy may have been filed
        // between the request and this approval. If moving the plant would
        // strand one of the outgoing QCA's filings in the new QCA's window,
        // refuse — returning here rolls the whole transaction back, so no
        // assignment is opened or closed (nothing is partially applied).
        const conflicts = await findTransferConflicts(client, {
          fromUsername: tr.from_username, acronym: tr.wbes_acronym, effectiveDate: tr.effective_date,
        });
        if (conflicts.length > 0) {
          return { status: 409, body: { error: transferConflictMessage(conflicts) } };
        }

        // Close the outgoing assignment the day before the transfer takes
        // effect. Local-time formatting keeps the boundary on the intended day.
        const prevDayStr = previousDayString(tr.effective_date);

        await client.query(
          `UPDATE user_plant_assignments
           SET to_date = $1
           WHERE wbes_acronym = $2 AND (to_date IS NULL OR to_date >= $3)`,
          [prevDayStr, tr.wbes_acronym, tr.effective_date]
        );

        await client.query(
          `INSERT INTO user_plant_assignments (username, wbes_acronym, from_date, to_date)
           VALUES ($1, $2, $3, NULL)
           ON CONFLICT (username, wbes_acronym, from_date)
           DO UPDATE SET to_date = NULL`,
          [tr.to_username, tr.wbes_acronym, tr.effective_date]
        );
      }

      await client.query('UPDATE transfer_requests SET status = $1 WHERE id = $2', [status, id]);
      return { status: 200, tr };
    });

    if (outcome.status !== 200) {
      return res.status(outcome.status).json(outcome.body);
    }

    // Logged after the commit, so the audit trail only records what actually
    // took effect.
    const tr = outcome.tr;
    if (status === 'Approved') {
      await logEvent('success', `Admin "${req.auth.username}" APPROVED transfer of plant ${tr.wbes_acronym} to ${tr.to_username} effective ${tr.effective_date}`);
    } else {
      await logEvent('warn', `Admin "${req.auth.username}" REJECTED transfer of plant ${tr.wbes_acronym} to ${tr.to_username}`);
    }

    res.json({ success: true, message: `Transfer request processed as ${status}.` });
  } catch (err) {
    console.error('[TRANSFER PROCESS]', err);
    res.status(500).json({ error: 'Failed to process transfer request.' });
  }
});

// POST /api/users/assignments/:id/update — Modify historical effective date
router.post('/assignments/:id/update', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { from_date, to_date } = req.body;
  try {
    // An assignment belongs to the region of the plant it covers.
    const owning = await pool.query(
      `SELECT w.region FROM user_plant_assignments a
         JOIN wbes_entities w ON UPPER(a.wbes_acronym) = UPPER(w.wbes_acronym)
        WHERE a.id = $1`,
      [id]
    );
    if (owning.rows.length === 0) {
      return res.status(404).json({ error: 'Assignment not found.' });
    }
    if (!canActOnRegion(req, owning.rows[0].region)) {
      return res.status(403).json(crossRegionError(req));
    }

    const result = await pool.query(
      `UPDATE user_plant_assignments 
       SET from_date = $1, to_date = $2 
       WHERE id = $3 RETURNING *`,
      [from_date, to_date || null, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Assignment not found.' });
    }
    await logEvent('info', `Admin modified assignment ID ${id}: from ${from_date} to ${to_date || 'NULL'}`);
    res.json({ success: true, assignment: result.rows[0] });
  } catch (err) {
    console.error('[ASSIGNMENT UPDATE]', err);
    res.status(500).json({ error: 'Failed to update assignment.' });
  }
});

// GET /api/users/:username/qca-association — Check if plant is managed by QCA
// Only RE plants can be under a QCA, so an ISGS or States user always gets
// { assignedToQCA: false, qcaEligible: false } and the portal hides every QCA
// control for them.
router.get('/:username/qca-association', requireSelfOrAdmin('username'), requireSameRegion(), async (req, res) => {
  const { username } = req.params;
  try {
    const userRes = await pool.query(
      'SELECT wbes_acronym, energy_category, role FROM users WHERE username = $1',
      [username]
    );
    if (userRes.rows.length === 0) {
      return res.json({ assignedToQCA: false, qcaEligible: false });
    }
    const { wbes_acronym: acronym, energy_category } = userRes.rows[0];

    if (!acronym) {
      return res.json({ assignedToQCA: false, qcaEligible: false });
    }

    // The plant register is authoritative; fall back to the user's own
    // category for plants that predate the wbes_entities column.
    const plantCategory = (await getPlantCategory(acronym)) || energy_category;
    if (plantCategory !== 'RE') {
      return res.json({ assignedToQCA: false, qcaEligible: false, energyCategory: plantCategory });
    }

    const assignRes = await pool.query(
      `SELECT u.qca_name, u.username as qca_username 
       FROM user_plant_assignments upa
       JOIN users u ON upa.username = u.username
       WHERE upa.wbes_acronym = $1 AND (upa.to_date IS NULL OR upa.to_date >= CURRENT_DATE)
       LIMIT 1`,
      [acronym]
    );

    if (assignRes.rows.length > 0) {
      res.json({
        assignedToQCA: true,
        qcaEligible: true,
        energyCategory: plantCategory,
        qcaName: assignRes.rows[0].qca_name,
        qcaUsername: assignRes.rows[0].qca_username
      });
    } else {
      res.json({ assignedToQCA: false, qcaEligible: true, energyCategory: plantCategory });
    }
  } catch (err) {
    console.error('[QCA ASSOCIATION GET]', err);
    res.status(500).json({ error: 'Failed to fetch QCA association.' });
  }
});

// GET /api/users/qcas — Retrieve all active QCA users
router.get('/qcas', async (req, res) => {
  try {
    // A station can only be coordinated by a QCA in its own region.
    const params = [];
    const conditions = ["role = 'QCA'", 'locked = FALSE'];
    scopeToRegion(req, 'region', conditions, params);
    const result = await pool.query(
      `SELECT username, name, qca_name
         FROM users
        WHERE ${conditions.join(' AND ')}
        ORDER BY qca_name ASC`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[QCAS GET]', err);
    res.status(500).json({ error: 'Failed to fetch QCA users.' });
  }
});

// ─── Self-service registration queue (admin only) ───────────────────────────

// GET /api/users/registrations?status=Pending
router.get('/registrations', requireAdmin, async (req, res) => {
  const { status } = req.query;
  try {
    const params = [];
    const conditions = [];
    if (status && status !== 'ALL') {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }
    scopeToRegion(req, 'region', conditions, params);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await pool.query(
      `SELECT id, username, name, role, region, email, mobile, energy_category, wbes_acronym,
              qca_name, status, review_note, reviewed_by, reviewed_at, created_at
         FROM registration_requests
         ${where}
         ORDER BY CASE status WHEN 'Pending' THEN 0 ELSE 1 END, created_at DESC`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[REGISTRATIONS GET]', err);
    res.status(500).json({ error: 'Failed to fetch registration requests.' });
  }
});

// POST /api/users/registrations/:id/process — approve or reject
//
// An administrator may correct the submitted details at the moment of approval
// — a plant that picked RE when it is really ISGS, or fat-fingered its WBES
// acronym — by sending an `edits` object. Only the fields present in `edits`
// override the application; everything else is taken from the stored request,
// never from the request body, so nothing can be smuggled in by naming a
// column at the top level. The corrections are recorded in the review note,
// and the request row itself keeps what the applicant actually submitted.
//
// The applicant's password hash is never editable here: whatever they chose at
// registration is what they sign in with.
const REGISTRATION_EDITABLE = [
  'username', 'name', 'email', 'mobile', 'role', 'energy_category', 'wbes_acronym', 'qca_name',
];

router.post('/registrations/:id/process', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { status, note, edits } = req.body || {};

  if (!/^\d+$/.test(String(id))) {
    return res.status(404).json({ error: 'That registration request does not exist.' });
  }

  if (!['Approved', 'Rejected'].includes(status)) {
    return res.status(400).json({ error: 'Status must be Approved or Rejected.' });
  }
  if (status === 'Rejected' && (!note || !note.trim())) {
    return res.status(400).json({ error: 'Give a reason for the rejection so the applicant knows what to correct.' });
  }

  try {
    const outcome = await withTransaction(async (client) => {
      // FOR UPDATE so two admins cannot both process the same request.
      const reqRes = await client.query(
        'SELECT * FROM registration_requests WHERE id = $1 FOR UPDATE', [id]
      );
      if (reqRes.rows.length === 0) {
        return { status: 404, body: { error: 'Registration request not found.' } };
      }
      const reg = reqRes.rows[0];
      if (reg.status !== 'Pending') {
        return { status: 400, body: { error: `This request was already ${reg.status.toLowerCase()}.` } };
      }
      // An admin decides their own region's applications only.
      if (!canActOnRegion(req, reg.region)) {
        return { status: 403, body: crossRegionError(req) };
      }

      if (status === 'Rejected') {
        await client.query(
          `UPDATE registration_requests
              SET status = 'Rejected', review_note = $1, reviewed_by = $2, reviewed_at = NOW()
            WHERE id = $3`,
          [note.trim(), req.auth.username, id]
        );
        return { status: 200, reg, decision: 'Rejected' };
      }

      // ── Apply the admin's corrections on top of the application ──────────
      const final = { ...reg };
      const changes = [];
      for (const field of REGISTRATION_EDITABLE) {
        if (!edits || !Object.prototype.hasOwnProperty.call(edits, field)) continue;
        const raw = edits[field];
        let value = raw === null || raw === undefined ? null : String(raw).trim();
        if (field === 'wbes_acronym' && value) value = value.toUpperCase();
        if (value === '') value = field === 'mobile' || field === 'qca_name' ? null : '';
        if ((value || '') === (reg[field] || '')) continue;   // not actually a change
        changes.push(`${field}: "${reg[field] || '—'}" → "${value || '—'}"`);
        final[field] = value;
      }

      for (const field of ['username', 'name', 'email', 'wbes_acronym']) {
        if (!final[field] || !String(final[field]).trim()) {
          return { status: 400, body: { error: `${field.replace(/_/g, ' ')} cannot be blank.` } };
        }
      }
      const emailError = disposableEmailError(final.email);
      if (emailError) {
        return { status: 400, body: { error: emailError } };
      }
      if (!['USER', 'QCA'].includes(final.role)) {
        return { status: 400, body: { error: 'Role must be USER or QCA.' } };
      }
      if (!FILING_CATEGORIES.includes(final.energy_category)) {
        return { status: 400, body: { error: `Energy category must be one of: ${FILING_CATEGORIES.join(', ')}.` } };
      }
      // The same QCA/RE rule the rest of the portal enforces — a correction
      // cannot be used to route around it.
      const qcaError = validateQcaCategory(final.role, final.energy_category, final.qca_name);
      if (qcaError) {
        return { status: 400, body: { error: qcaError } };
      }
      if (final.role !== 'QCA') final.qca_name = null;

      // Re-check clashes against the corrected values: someone may have taken
      // the name or plant while this request sat in the queue, and the admin
      // may just have retyped it to something already in use.
      const clash = await client.query(
        `SELECT
           (SELECT count(*) FROM users WHERE LOWER(username) = LOWER($1))        AS username_taken,
           (SELECT count(*) FROM users WHERE UPPER(TRIM(wbes_acronym)) = $2)     AS acronym_taken,
           (SELECT count(*) FROM users WHERE LOWER(email) = LOWER($3))           AS email_taken`,
        [final.username, final.wbes_acronym, final.email]
      );
      const c = clash.rows[0];
      if (Number(c.username_taken) > 0) {
        return { status: 409, body: { error: `Username "${final.username}" is already in use. Edit it before approving, or reject this request.` } };
      }
      if (Number(c.acronym_taken) > 0) {
        return { status: 409, body: { error: `WBES acronym "${final.wbes_acronym}" already belongs to another account. Edit it before approving, or reject this request.` } };
      }
      if (Number(c.email_taken) > 0) {
        return { status: 409, body: { error: `Email "${final.email}" already belongs to another account.` } };
      }

      // The plant may not be on the register yet — a new station signing up.
      //
      // If it is already there under a different category the two must not be
      // left disagreeing: wbes_entities.energy_category is what gates QCA
      // assignment, so an account filed as RE against an ISGS entity would be
      // silently unassignable. The approval is the admin's explicit decision
      // on this plant, so the register follows it — but the reclassification
      // is recorded rather than done quietly.
      const existing = await client.query(
        'SELECT energy_category, blocked FROM wbes_entities WHERE UPPER(wbes_acronym) = UPPER($1)',
        [final.wbes_acronym]
      );
      // The acronym may have been blocked while this application sat in the
      // queue. Approving would hand it to an account the block was meant to
      // keep it away from, and the upsert below would not notice.
      if (existing.rows.length > 0 && existing.rows[0].blocked) {
        return { status: 409, body: {
          error: `WBES acronym "${final.wbes_acronym}" has been blocked and cannot be granted. `
               + 'Unblock it first, edit this request to a different acronym, or reject it.',
        } };
      }
      if (existing.rows.length > 0 && existing.rows[0].energy_category !== final.energy_category) {
        changes.push(`WBES register: plant ${final.wbes_acronym} reclassified ${existing.rows[0].energy_category} → ${final.energy_category}`);
      }
      await client.query(
        `INSERT INTO wbes_entities (wbes_acronym, name, energy_category, region)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (wbes_acronym) DO UPDATE
           SET energy_category = EXCLUDED.energy_category, region = EXCLUDED.region`,
        [final.wbes_acronym, final.name, final.energy_category, reg.region]
      );

      // The account is created with the password the applicant chose, carried
      // across as a hash — there is no temporary password to communicate.
      await client.query(
        `INSERT INTO users (username, name, role, region, email, mobile, password_hash, energy_category,
                            locked, failed_attempts, bypass_2fa, can_upload_cycle_data, wbes_acronym, qca_name)
         VALUES ($1,$2,$3,$10,$4,$5,$6,$7, FALSE, 0, FALSE, FALSE, $8, $9)`,
        [final.username, final.name, final.role, final.email, final.mobile, reg.password_hash,
         final.energy_category, final.wbes_acronym, final.qca_name, reg.region]
      );

      // Keep the application as submitted; record the corrections beside it.
      const auditNote = [
        note ? note.trim() : '',
        changes.length ? `Approved with corrections — ${changes.join('; ')}` : '',
      ].filter(Boolean).join(' | ');

      await client.query(
        `UPDATE registration_requests
            SET status = 'Approved', review_note = $1, reviewed_by = $2, reviewed_at = NOW()
          WHERE id = $3`,
        [auditNote, req.auth.username, id]
      );

      return { status: 200, reg, final, changes, decision: 'Approved' };
    });

    if (outcome.status !== 200) {
      return res.status(outcome.status).json(outcome.body);
    }

    const { reg, final, changes, decision } = outcome;
    const account = final || reg;
    await logEvent(decision === 'Approved' ? 'success' : 'warn',
      `Admin "${req.auth.username}" ${decision.toUpperCase()} registration #${id} for "${account.username}" (${account.role}, WBES ${account.wbes_acronym}).`
      + (changes && changes.length ? ` Corrected before approval — ${changes.join('; ')}.` : ''));

    // Best effort — the decision stands whether or not the mail gets out.
    const mail = decision === 'Approved'
      ? {
          subject: 'NRLDC Portal — your registration has been approved',
          text: `Hello ${account.name},\n\nYour registration for the NRLDC Schedule Discrepancy Portal has been approved.\n\nUsername: ${account.username}\nWBES Acronym: ${account.wbes_acronym}\n\nSign in with the password you chose when registering.`
            + (changes && changes.length
              ? `\n\nThe administrator corrected some details before approving, so please use the username and acronym exactly as shown above.`
              : '')
            + `\n\nNRLDC Team`,
        }
      : {
          subject: 'NRLDC Portal — your registration could not be approved',
          text: `Hello ${reg.name},\n\nYour registration for the NRLDC Schedule Discrepancy Portal was not approved.\n\nReason: ${note.trim()}\n\nYou may register again with corrected details.\n\nNRLDC Team`,
        };
    const sent = await sendMail({ to: account.email, ...mail });
    await logEvent(sent.sent ? 'info' : 'warn',
      `[EMAIL SYSTEM] Registration ${decision.toLowerCase()} notice to <${account.email}>: ${sent.sent ? 'sent' : 'FAILED — ' + sent.error}`);

    res.json({
      success: true,
      message: decision === 'Approved'
        ? `Account created for "${account.username}". They can sign in with the password they chose.`
          + (changes && changes.length ? ` ${changes.length} detail${changes.length === 1 ? '' : 's'} corrected before approval.` : '')
        : `Registration for "${reg.username}" was rejected.`,
      emailed: sent.sent,
      corrections: changes || [],
    });
  } catch (err) {
    console.error('[REGISTRATION PROCESS]', err);
    res.status(500).json({ error: 'Failed to process the registration request.' });
  }
});

// ─── Password reset queue (admin only) ──────────────────────────────────────
//
// Users who cannot receive the emailed temporary password ask here instead;
// approving sets a temporary password the admin types, and clears any
// lockout, so the admin never has to wait on mail or on anyone else.

// GET /api/users/password-resets?status=Pending
router.get('/password-resets', requireAdmin, async (req, res) => {
  const { status } = req.query;
  try {
    const params = [];
    const conditions = [];
    if (status && status !== 'ALL') {
      params.push(status);
      conditions.push(`r.status = $${params.length}`);
    }
    // The join is what carries the region: a reset request belongs to whichever
    // region its account does. The join stays LEFT so a request whose account
    // was since deleted is not lost — it has no region, so only a super-admin
    // sees it, which is the right home for an orphan.
    scopeToRegion(req, 'u.region', conditions, params);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await pool.query(
      `SELECT r.id, r.username, r.reason, r.status, r.review_note, r.reviewed_by,
              r.reviewed_at, r.created_at,
              u.name, u.email, u.locked, u.wbes_acronym, u.energy_category, u.region
         FROM password_reset_requests r
         LEFT JOIN users u ON LOWER(u.username) = LOWER(r.username)
         ${where}
         ORDER BY CASE r.status WHEN 'Pending' THEN 0 ELSE 1 END, r.created_at DESC`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[PASSWORD RESETS GET]', err);
    res.status(500).json({ error: 'Failed to fetch password reset requests.' });
  }
});

// POST /api/users/password-resets/:id/process — approve or reject
//
// Approving sets a temporary password the administrator types and unlocks the
// account: a user asking for a reset has usually locked themselves out trying,
// and resetting the password while leaving the lock on would not let them in.
// The temporary password is never emailed — the administrator passes it on
// themselves — and the user must replace it at their next sign-in.
router.post('/password-resets/:id/process', requireAdmin, unsealPasswords('password'), async (req, res) => {
  const { id } = req.params;
  const { status, note, password } = req.body || {};

  if (!/^\d+$/.test(String(id))) {
    return res.status(404).json({ error: 'That password reset request does not exist.' });
  }

  if (!['Approved', 'Rejected'].includes(status)) {
    return res.status(400).json({ error: 'Status must be Approved or Rejected.' });
  }
  if (status === 'Rejected' && (!note || !note.trim())) {
    return res.status(400).json({ error: 'Give a reason for the rejection so the user knows why.' });
  }
  if (status === 'Approved' && !password) {
    return res.status(400).json({ error: 'Type the temporary password to give this user.' });
  }

  try {
    const outcome = await withTransaction(async (client) => {
      const reqRes = await client.query(
        'SELECT * FROM password_reset_requests WHERE id = $1 FOR UPDATE', [id]
      );
      if (reqRes.rows.length === 0) {
        return { status: 404, body: { error: 'Password reset request not found.' } };
      }
      const reset = reqRes.rows[0];
      if (reset.status !== 'Pending') {
        return { status: 400, body: { error: `This request was already ${reset.status.toLowerCase()}.` } };
      }

      const userRes = await client.query(
        'SELECT username, name, email, region FROM users WHERE LOWER(username) = LOWER($1)', [reset.username]
      );
      if (userRes.rows.length === 0) {
        return { status: 404, body: { error: `The account "${reset.username}" no longer exists.` } };
      }
      const user = userRes.rows[0];
      if (!canActOnRegion(req, user.region)) {
        return { status: 403, body: crossRegionError(req) };
      }

      if (status === 'Approved') {
        const passwordError = validatePassword(password, reset.username);
        if (passwordError) return { status: 400, body: { error: passwordError } };
        const hash = await bcrypt.hash(password, HASH_ROUNDS);
        await rememberCurrentPassword(reset.username, client);
        await client.query(
          `UPDATE users SET password_hash = $1, failed_attempts = 0, locked = FALSE, locked_at = NULL, must_change_password = TRUE
            WHERE LOWER(username) = LOWER($2)`,
          [hash, reset.username]
        );
        await client.query(
          `UPDATE sessions SET ended_at = NOW(), ended_reason = 'password changed'
            WHERE LOWER(username) = LOWER($1) AND ended_at IS NULL`, [reset.username]
        );
        // Trusted browsers must not survive a reset — see auth/devices.js.
        await client.query(
          'DELETE FROM trusted_devices WHERE LOWER(username) = LOWER($1)', [reset.username]
        );
      }

      await client.query(
        `UPDATE password_reset_requests
            SET status = $1, review_note = $2, reviewed_by = $3, reviewed_at = NOW()
          WHERE id = $4`,
        [status, note ? note.trim() : '', req.auth.username, id]
      );

      return { status: 200, user, decision: status };
    });

    if (outcome.status !== 200) {
      return res.status(outcome.status).json(outcome.body);
    }

    const { user, decision } = outcome;
    await logEvent(decision === 'Approved' ? 'warn' : 'info',
      `Admin "${req.auth.username}" ${decision.toUpperCase()} the password reset request #${id} for "${user.username}".`
      + (decision === 'Approved' ? ' A temporary password was set and the account unlocked.' : ''));

    const mail = decision === 'Approved'
      ? {
          subject: 'NRLDC Portal — your password has been reset',
          // The password itself is never put in an email.
          text: `Hello ${user.name},\n\nAn NRLDC administrator has reset your portal password for ${user.username}.\n\nThe administrator will give you the temporary password directly. When you sign in with it you will be asked to choose your own.\n\nIf you did not ask for this, contact the NRLDC administrator.\n\nNRLDC Team`,
        }
      : {
          subject: 'NRLDC Portal — password reset request declined',
          text: `Hello ${user.name},\n\nYour password reset request was not approved.\n\nReason: ${note.trim()}\n\nNRLDC Team`,
        };
    const sent = await sendMail({ to: user.email, ...mail });

    res.json({
      success: true,
      message: decision === 'Approved'
        ? `Temporary password set for "${user.username}" and the account unlocked. Give it to them yourself — it is not emailed. They will choose their own when they sign in.`
        : `Password reset request for "${user.username}" was declined.`,
      emailed: sent.sent,
    });
  } catch (err) {
    console.error('[PASSWORD RESET PROCESS]', err);
    res.status(500).json({ error: 'Failed to process the password reset request.' });
  }
});

// ─── Trusted devices ────────────────────────────────────────────────────────
//
// A browser that has passed an OTP is trusted for a while so the portal does
// not have to email a code at every login. These endpoints make that visible
// and reversible — a user can see where they are signed in, and an admin can
// cut off a lost or shared machine without touching the password.

// GET /api/users/:username/devices
router.get('/:username/devices', requireSelfOrAdmin('username'), requireSameRegion(), async (req, res) => {
  try {
    res.json(await listDevices(req.params.username));
  } catch (err) {
    console.error('[DEVICES GET]', err);
    res.status(500).json({ error: 'Could not list trusted devices.' });
  }
});

// POST /api/users/:username/devices/revoke — stop trusting every browser
router.post('/:username/devices/revoke', requireSelfOrAdmin('username'), requireSameRegion(), async (req, res) => {
  const { username } = req.params;
  try {
    const dropped = await forgetDevices(username);
    await logEvent('warn',
      `${isAdmin(req) && req.auth.username.toLowerCase() !== username.toLowerCase()
        ? `Admin "${req.auth.username}"` : `User "${username}"`}`
      + ` signed out ${dropped} trusted device(s) for "${username}". Each will need a fresh OTP.`);
    res.json({ success: true, dropped, message: dropped
      ? `${dropped} device(s) will need a fresh code at the next sign-in.`
      : 'There were no trusted devices to sign out.' });
  } catch (err) {
    console.error('[DEVICES DELETE]', err);
    res.status(500).json({ error: 'Could not sign out the trusted devices.' });
  }
});

module.exports = router;
// Exposed for tests: the per-plant pending-transfer guard and its message.
module.exports.pendingTransferFor = pendingTransferFor;
module.exports.pendingTransferConflict = pendingTransferConflict;

