/**
 * routes/auth.js — Login (Step 1 credentials) and OTP verification
 * POST /api/auth/login        → validates username/password, returns OTP session
 * POST /api/auth/verify-otp   → validates OTP, returns user object
 * POST /api/auth/register     → queues a registration for an admin to approve
 * POST /api/auth/forgot-password → emails a reset code (rate-limited by design)
 * POST /api/auth/reset-password  → completes a reset with that code
 * POST /api/auth/request-password-reset → queues a reset for an admin to approve
 * GET  /api/auth/challenge    → public key and nonce for sealing a password
 * GET  /api/auth/captcha      → a CAPTCHA picture for the public forms
 * GET  /api/auth/session      → who the session cookie belongs to (signed in)
 *
 * A successful sign-in opens a server-side session (auth/sessions.js) and sets
 * it as an HttpOnly cookie; no token ever appears in a response body, so no
 * page script can read it.
 *
 * Every password in a request body arrives sealed (see auth/sealing.js) and is
 * opened by unsealPasswords() before the handler sees it. Routes that take a
 * username are also held per username after repeated failures
 * (middleware/loginThrottle.js), on top of the per-address limit.
 *
 * Mail is the scarce resource here — the plan allows a few hundred messages a
 * day — so both code-sending paths are deliberately frugal. A login code is
 * only needed once per browser per week (see auth/devices.js), and a reset code
 * is not re-sent while an unexpired one is still outstanding.
 */

const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const pool = require('../db');
const { logEvent } = require('../utils/log');
const { sessionSecret } = require('../auth/tokens');
const { validatePassword, isLegacyDefault } = require('../utils/password');
const { issueChallenge, unsealPasswords, pruneChallenges } = require('../auth/sealing');
const { loginThrottle, pruneThrottle } = require('../middleware/loginThrottle');
const { disposableEmailError } = require('../utils/disposableEmail');
const { startSession, endSession, endUserSessions, pruneSessions } = require('../auth/sessions');
const { issueCaptcha, requireCaptcha, pruneCaptchas } = require('../auth/captcha');
const { formLimiter } = require('../middleware/rateLimit');
const { reuseError, rememberCurrentPassword } = require('../utils/passwordHistory');
const {
  setSessionCookie, clearSessionCookie, readDeviceCookie, setDeviceCookie,
} = require('../utils/cookies');
const { escapeHtml } = require('../utils/html');
const { usernameFromAcronym } = require('../utils/usernames');
const { isTrader } = require('../utils/trade');
const { getBoolean, getNumber, getSetting } = require('../utils/settings');
const { effectiveLock, minutesUntil, DEFAULT_LOCKOUT_MINUTES } = require('../auth/lockout');
const { parseSignupTypes, deriveSignupType, DEFAULT_SIGNUP_TYPES } = require('../utils/wbesTypes');
const resetAbuse = require('../utils/resetAbuse');

/**
 * Guard a password-recovery endpoint against repeated abuse from one IP. When
 * the source is blocked, answer 429 and stop. Returns true when the request was
 * handled (blocked) and the caller should return immediately.
 */
async function recoveryBlocked(req, res) {
  const { blocked, retryAfterMinutes } = await resetAbuse.isBlocked(req.ip);
  if (!blocked) return false;
  await logEvent('warn', `Password-recovery blocked for IP ${req.ip} — too many failed attempts.`);
  res.locals.authFailed = true;
  res.status(429).json({
    success: false,
    error: `Too many password-recovery attempts from this device. Please try again in about ${Math.ceil((retryAfterMinutes || 60) / 60)} hour(s), or ask an administrator to reset your password.`,
  });
  return true;
}
const { setContextRegion } = require('../utils/requestContext');
const { sendMail, numericConfig } = require('../utils/mailer');
const {
  rememberDevice, isDeviceTrusted, forgetDevices, pruneExpiredDevices, trustDays,
} = require('../auth/devices');

// ─── OTP storage ────────────────────────────────────────────────────────────
// OTPs live in the database, not in process memory: a restart used to strand
// everyone who was mid-login, and an in-memory map is simply wrong once more
// than one server process is running. The code is stored as an HMAC so a
// database dump does not hand over live login codes.

const OTP_TTL_MS = 5 * 60 * 1000;   // 5 minutes for a login code
const OTP_MAX_ATTEMPTS = 5;         // per issued code, then it is burned

// A single wording for every "these credentials do not work" outcome, so a
// wrong password on a real account is indistinguishable from a login for an
// account that does not exist. The old messages differed — "Invalid password.
// Attempt 1 of 3" only ever appeared for a real username — which quietly
// confirmed which accounts exist (and the usernames follow the public WBES
// acronyms). See the dummy-hash compare below for the matching timing fix.
const GENERIC_LOGIN_ERROR = 'Invalid username or password.';

// A real bcrypt hash to compare against when the username does not exist, so an
// unknown account costs the same time as a known one and cannot be told apart
// by how quickly the request returns. Computed once at startup.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('nrldc-timing-equalizer', 10);

/** A fresh 6-digit code from a cryptographic source, never Math.random(). */
function generateOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

/**
 * The purpose is part of the HMAC, so a login code cannot be presented as a
 * password-reset code even though both live in the same table.
 */
function hashOtp(username, otp, purpose) {
  // Keyed with the same validated session secret the tokens use, rather than a
  // separate hard-coded fallback. In production this is the required
  // SESSION_SECRET; the old 'nrldc-otp' default only ever applied in dev, and
  // was a weak key for real HMACs.
  return crypto.createHmac('sha256', sessionSecret())
    .update(`${username.toLowerCase()}:${purpose}:${otp}`)
    .digest('hex');
}

async function storeOtp(username, otp, purpose, ttlMs) {
  await pool.query(
    `INSERT INTO login_otps (username, purpose, otp_hash, attempts, expires_at)
     VALUES ($1, $2, $3, 0, NOW() + ($4 || ' milliseconds')::interval)
     ON CONFLICT (username, purpose) DO UPDATE
       SET otp_hash = $3, attempts = 0,
           expires_at = NOW() + ($4 || ' milliseconds')::interval, created_at = NOW()`,
    [username, purpose, hashOtp(username, otp, purpose), String(ttlMs)]
  );
}

/**
 * An unexpired code of this purpose, if one is outstanding.
 *
 * This is what stops a user hammering "Forgot password" from spending the
 * day's mail allowance: while a code is still live, no second one is sent.
 */
async function liveOtp(username, purpose) {
  const res = await pool.query(
    `SELECT expires_at FROM login_otps
      WHERE LOWER(username) = LOWER($1) AND purpose = $2 AND expires_at > NOW()`,
    [username, purpose]
  );
  return res.rows[0] || null;
}

/**
 * Check a supplied code. Returns { ok } or { ok: false, error }, and consumes
 * the code on success. Wrong codes count against a five-attempt budget.
 */
async function consumeOtp(username, purpose, supplied) {
  const otpRes = await pool.query(
    'SELECT otp_hash, attempts, expires_at FROM login_otps WHERE LOWER(username) = LOWER($1) AND purpose = $2',
    [username, purpose]
  );
  if (otpRes.rows.length === 0) {
    return { ok: false, error: 'That code has expired or was already used. Please request a new one.' };
  }
  const record = otpRes.rows[0];

  const clear = () => pool.query(
    'DELETE FROM login_otps WHERE LOWER(username) = LOWER($1) AND purpose = $2', [username, purpose]
  );

  if (new Date(record.expires_at).getTime() < Date.now()) {
    await clear();
    return { ok: false, error: 'That code has expired. Please request a new one.' };
  }
  if (record.attempts >= OTP_MAX_ATTEMPTS) {
    await clear();
    return { ok: false, error: 'Too many incorrect codes. Please request a new one.' };
  }

  const expected = Buffer.from(record.otp_hash);
  const provided = Buffer.from(hashOtp(username, String(supplied).trim(), purpose));
  const matches = expected.length === provided.length && crypto.timingSafeEqual(expected, provided);

  if (!matches) {
    const updated = await pool.query(
      `UPDATE login_otps SET attempts = attempts + 1
        WHERE LOWER(username) = LOWER($1) AND purpose = $2 RETURNING attempts`,
      [username, purpose]
    );
    const used = updated.rows[0]?.attempts ?? 0;
    const left = Math.max(0, OTP_MAX_ATTEMPTS - used);
    // Burn it here rather than on the next attempt. A spent code left in the
    // table is unusable but still counts as outstanding, which blocked the
    // user from requesting a fresh one for the rest of its 20 minutes.
    if (left === 0) await clear();
    return {
      ok: false,
      attemptsLeft: left,
      error: left > 0
        ? `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} remaining.`
        : 'Too many incorrect codes. Please request a new one.',
    };
  }

  await clear();      // single use
  return { ok: true };
}

/** Best-effort cleanup of codes, devices and tokens that can no longer be used. */
async function pruneExpired() {
  try {
    await pool.query('DELETE FROM login_otps WHERE expires_at < NOW()');
    await pool.query('DELETE FROM revoked_tokens WHERE expires_at < NOW()');
    await pruneExpiredDevices();
    await pruneChallenges();
    await pruneThrottle();
    await pruneSessions();
    await pruneCaptchas();
  } catch { /* not worth failing a login over */ }
}

/**
 * Is two-factor authentication switched on for this region?
 *
 * Each despatch centre holds its own switch, so one region turning OTP off
 * while its mail is broken does not weaken the others.
 */
async function is2faEnabled(region) {
  return getBoolean('require2FA', region, true);   // default on
}

/**
 * Answer a rejected login, OTP or reset attempt.
 *
 * These are answered with HTTP 200 and { success: false } so the client can
 * show the reason. That reads as a successful request to the rate limiter, so
 * the failure is flagged on res.locals for it to count — see
 * middleware/rateLimit.js. Every failure path goes through here.
 */
function authFailure(res, body) {
  res.locals.authFailed = true;
  return res.json(body);
}

const LOCKED = 'Your account is locked. Please contact the Admin to unlock.';
const LEGACY_DEFAULT_REFUSED = 'That password is no longer accepted. Use "Forgot password?" to set your own with an emailed code, '
  + 'or ask your administrator for a temporary password.';

/** The words a failed-attempt lockout is announced with — real or emulated. */
const lockedForMessage = (minutes) =>
  `Too many attempts — your account is locked for about ${minutes} minutes. Then you can try again, or contact the Admin.`;
const lockedUntilMessage = (minutes) =>
  `Your account is locked after too many attempts. Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}, or contact the Admin.`;

/**
 * The answer an unknown username gets: the same sequence a real account goes
 * through — invalid, invalid, locked — counted from the per-username record
 * loginThrottle keeps anyway. Without this, the attempt that locks a real
 * account said "locked" while an unknown one kept saying "invalid", which told
 * a tester exactly which usernames exist.
 */
async function answerForUnknownUser(username) {
  const lockoutAttempts = await getNumber('lockoutAttempts', 'NRLDC', 3);
  const lockoutMinutes = await getNumber('lockoutMinutes', 'NRLDC', DEFAULT_LOCKOUT_MINUTES);
  const key = `/login:${String(username).trim().toLowerCase().slice(0, 150)}`;
  const res = await pool.query(
    `SELECT failures FROM login_throttle
      WHERE key = $1 AND window_started >= NOW() - INTERVAL '15 minutes'`, [key]
  );
  const attempt = (res.rows[0]?.failures || 0) + 1;
  if (attempt === lockoutAttempts) return { locked: true, error: lockedForMessage(lockoutMinutes) };
  if (attempt > lockoutAttempts) return { locked: true, error: lockedUntilMessage(lockoutMinutes) };
  return { error: GENERIC_LOGIN_ERROR };
}

/** j***@example.in — enough for the owner to recognise, not enough to harvest. */
function maskEmail(email) {
  const [local, domain] = String(email || '').split('@');
  if (!domain) return '';
  return `${local.slice(0, 2)}${'*'.repeat(Math.max(3, local.length - 2))}@${domain}`;
}

// What the browser is told about the signed-in account. Nothing else from the
// users row leaves the server.
const PUBLIC_USER_COLUMNS = `id, username, name, role, region, email, email2, email3, mobile,
  energy_category, locked, preferred_landing, bypass_2fa, can_upload_cycle_data, wbes_acronym,
  qca_name, must_change_password`;

async function loadPublicUser(username) {
  const res = await pool.query(`SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE username = $1`, [username]);
  return res.rows[0] || null;
}

/**
 * Open a session, hand the browser its cookie, and answer with the account.
 * The session token travels only in the HttpOnly cookie, never in the body.
 */
async function signIn(req, res, user, extra = {}) {
  const token = await startSession(user, req);
  setSessionCookie(res, token);
  return res.json({ success: true, requiresOTP: false, user: await loadPublicUser(user.username), ...extra });
}

// GET /api/auth/captcha — a fresh picture for a public form.
router.get('/captcha', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await issueCaptcha());
  } catch (err) {
    console.error('[AUTH /captcha]', err);
    res.status(500).json({ error: 'Could not prepare the form. Please try again.' });
  }
});

// GET /api/auth/session — who is signed in. Mounted behind requireAuth in
// index.js; a page reload uses it to pick up where it was, so nothing about the
// account needs to be kept in the browser's storage.
router.get('/session', async (req, res) => {
  try {
    const user = await loadPublicUser(req.auth.username);
    if (!user) return res.status(401).json({ error: 'Please sign in to continue.' });
    res.json({ user });
  } catch (err) {
    console.error('[AUTH /session]', err);
    res.status(500).json({ error: 'Could not load your session.' });
  }
});

// GET /api/auth/challenge — what the browser seals the next password with.
// Each one is single use, so it must never be served from a cache.
router.get('/challenge', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await issueChallenge());
  } catch (err) {
    console.error('[AUTH /challenge]', err);
    res.status(500).json({ error: 'Could not prepare the sign-in form. Please try again.' });
  }
});


// POST /api/auth/login
//
// The CAPTCHA is checked before the per-username throttle, so only an attempt
// that got past the CAPTCHA counts toward holding a username. The other way
// round, five requests with a made-up CAPTCHA answer — no solving needed —
// held anyone's username for fifteen minutes. The password arrives sealed.
router.post('/login', requireCaptcha, loginThrottle, unsealPasswords('password'), async (req, res) => {
  const { username, password } = req.body;
  // The trusted-browser proof is an HttpOnly cookie, never part of the body.
  const deviceToken = readDeviceCookie(req);
  if (!username || !password || typeof username !== 'string' || username.length > 150) {
    return res.status(400).json({ success: false, error: 'Username and password are required.' });
  }

  // The old shared default password is public, so it opens nothing — not even
  // an account still set to it. Checked before the username is looked up, so
  // the answer is the same whether or not the account exists. Its owner can
  // set a password of their own with an emailed reset code.
  if (isLegacyDefault(password)) {
    await logEvent('warn', `Login refused for "${String(username).slice(0, 150)}": the old shared default password is no longer accepted.`);
    return authFailure(res, { success: false, error: LEGACY_DEFAULT_REFUSED });
  }

  try {
    // Find user first: the lockout threshold is a regional setting, so it
    // cannot be read until we know whose region applies.
    const userRes = await pool.query('SELECT * FROM users WHERE LOWER(username) = LOWER($1)', [username]);
    if (userRes.rows.length === 0) {
      // Spend the same bcrypt time a real account would, so an unknown username
      // cannot be identified by a faster response, and answer exactly as a real
      // account would at the same attempt — including the lockout.
      await bcrypt.compare(String(password), DUMMY_PASSWORD_HASH);
      await logEvent('error', `Login failed: Username "${username}" does not exist`);
      return authFailure(res, { success: false, ...(await answerForUnknownUser(username)) });
    }

    const user = userRes.rows[0];
    // Login is a public route, so the context has no region until now.
    setContextRegion(user.region);
    const lockoutAttempts = await getNumber('lockoutAttempts', user.region, 3);
    const lockoutMinutes = await getNumber('lockoutMinutes', user.region, DEFAULT_LOCKOUT_MINUTES);

    // A failed-attempt lockout expires on its own after the cooldown; a
    // deliberate admin lock (locked_at IS NULL) does not. See auth/lockout.js.
    const lock = effectiveLock(user, lockoutMinutes);
    if (lock.locked) {
      await logEvent('error', `Login blocked: User "${username}" is currently locked out`);
      const mins = minutesUntil(lock.until);
      return authFailure(res, {
        success: false, locked: true,
        error: mins ? lockedUntilMessage(mins) : LOCKED,
      });
    }
    if (lock.expired) {
      // The cooldown has passed — clear the temporary lock and let this attempt
      // proceed as if it were fresh.
      await pool.query(
        'UPDATE users SET locked = FALSE, failed_attempts = 0, locked_at = NULL WHERE username = $1',
        [user.username]
      );
      user.locked = false;
      user.failed_attempts = 0;
      await logEvent('info', `Lockout for "${username}" expired after ${lockoutMinutes} minute(s) — unlocked automatically.`);
    }

    // Verify password
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      const newFailed = (user.failed_attempts || 0) + 1;
      const shouldLock = newFailed >= lockoutAttempts;

      // Stamp locked_at only when this attempt is what locks the account, so the
      // cooldown is measured from the lock — and so the lock is marked as a
      // failed-attempt lock (which expires) rather than an admin lock (which
      // does not).
      await pool.query(
        'UPDATE users SET failed_attempts = $1, locked = $2, locked_at = CASE WHEN $2::boolean THEN NOW() ELSE locked_at END WHERE username = $3',
        [newFailed, shouldLock, user.username]
      );

      if (shouldLock) {
        await logEvent('error', `User "${username}" exceeded max login attempts (${lockoutAttempts}). ACCOUNT LOCKED for ${lockoutMinutes} minute(s).`);
        return authFailure(res, {
          success: false, locked: true,
          error: lockedForMessage(lockoutMinutes),
        });
      }
      // Generic wording, no attempt count: revealing "Attempt N of M" here (only
      // ever for a real username) is exactly what let accounts be enumerated.
      await logEvent('warn', `Failed login attempt ${newFailed}/${lockoutAttempts} for user "${username}"`);
      return authFailure(res, { success: false, error: GENERIC_LOGIN_ERROR });
    }

    // Password correct — reset failed attempts. A password someone else set
    // (users.must_change_password) is replaced before anything else; the auth
    // middleware enforces that.
    await pool.query('UPDATE users SET failed_attempts = 0 WHERE username = $1', [user.username]);

    // Three ways to skip the code:
    //   1. the account is exempt (bypass_2fa),
    //   2. an admin has turned two-factor off for everyone, or
    //   3. this browser already passed a code recently and is still trusted.
    //
    // The third is what makes the mail budget work: a code is needed once per
    // browser per week rather than once per login.
    const twoFactorOn = await is2faEnabled(user.region);
    if (user.bypass_2fa || !twoFactorOn) {
      const why = user.bypass_2fa ? '2FA bypassed for this account' : '2FA disabled system-wide by admin';
      await logEvent('success', `User "${username}" logged in directly (${why}).`);
      return signIn(req, res, user);
    }

    if (await isDeviceTrusted(user.username, deviceToken)) {
      await logEvent('success', `User "${username}" logged in from a device already verified by OTP.`);
      return signIn(req, res, user);
    }

    await pruneExpired();

    const otp = generateOtp();
    await storeOtp(user.username, otp, 'login', OTP_TTL_MS);

    await logEvent('success', `SUCCESS step-1 login for "${username}". Sending OTP...`);

    const mail = await sendMail({
      to: user.email,
      subject: 'NRLDC Portal Login - OTP Verification',
      text: `Hello ${user.name},\n\nYour One-Time Password (OTP) for logging into the NRLDC Schedule Discrepancy Platform is: ${otp}\n\nThis OTP is valid for 5 minutes.\n\nBest regards,\nNRLDC Team`,
      html: `<p>Hello <strong>${escapeHtml(user.name)}</strong>,</p>
             <p>Your One-Time Password (OTP) for logging into the NRLDC Schedule Discrepancy Platform is: <strong style="font-size: 1.2rem; color: #2563eb; letter-spacing: 1px;">${otp}</strong></p>
             <p>This OTP is valid for 5 minutes.</p>
             <p>Best regards,<br/>NRLDC Team</p>`,
    });

    if (mail.sent) {
      await logEvent('info', `[EMAIL SYSTEM] Dispatched Login OTP to <${user.email}>. ${mail.remaining} message(s) left in today's allowance.`);
    } else {
      await logEvent('error', `[EMAIL SYSTEM] Failed to dispatch OTP to <${user.email}>: ${mail.error}`);
    }

    // The password was already correct, so saying the code could not be sent
    // reveals nothing — and leaving the user waiting for mail that will never
    // arrive helps no one.
    return res.json({
      success: true,
      requiresOTP: true,
      username: user.username,
      email: maskEmail(user.email),
      mailFailed: !mail.sent,
      error: mail.sent
        ? undefined
        : mail.reason === 'quota'
          ? "The portal has reached today's email limit, so your code could not be sent. Please ask the NRLDC administrator to let you in."
          : 'Your code could not be emailed. Please ask the NRLDC administrator for help signing in.',
    });
  } catch (err) {
    console.error('[AUTH /login]', err);
    return res.status(500).json({ success: false, error: 'Server error during login.' });
  }
});

// POST /api/auth/verify-otp
//
// A correct code both signs the user in and registers this browser as trusted,
// so the next login within the trust window needs no code — and no email.
router.post('/verify-otp', loginThrottle, async (req, res) => {
  const { username, otp } = req.body;
  if (!username || !otp) {
    return res.json({ success: false, error: 'Username and OTP are required.' });
  }

  try {
    // Look up the real username so the HMAC matches regardless of typed case.
    const userRes = await pool.query(
      'SELECT username, role, region, locked FROM users WHERE LOWER(username) = LOWER($1)',
      [username]
    );
    if (userRes.rows.length === 0) {
      // Same wording as a code that has run out, so this confirms nothing.
      return authFailure(res, { success: false, error: 'That code has expired or was already used. Please request a new one.' });
    }
    const user = userRes.rows[0];
    setContextRegion(user.region);

    const check = await consumeOtp(user.username, 'login', otp);
    if (!check.ok) {
      await logEvent('error', `OTP verification failed for "${user.username}": ${check.error}`);
      return authFailure(res, { success: false, error: check.error });
    }

    if (user.locked) {
      return authFailure(res, { success: false, error: LOCKED });
    }

    // Trust this browser from here on, so the next sign-in costs no email.
    // The proof lives in an HttpOnly cookie the page cannot read.
    const deviceToken = await rememberDevice(user.username, req.get('user-agent'));
    const days = await trustDays();
    if (deviceToken) setDeviceCookie(res, deviceToken, days);

    await logEvent('success',
      `OTP verified! User "${user.username}" successfully logged in.`
      + (deviceToken ? ` This device is trusted for ${days} day(s).` : ''));

    return signIn(req, res, user, { deviceTrustDays: deviceToken ? days : 0 });
  } catch (err) {
    console.error('[AUTH /verify-otp]', err);
    return res.status(500).json({ success: false, error: 'Server error during OTP verification.' });
  }
});

// POST /api/auth/forgot-password — email a reset code
//
// This used to email a freshly generated password, which meant a working
// password sat in an inbox forever and anyone could force one to be sent. It
// now emails a short-lived code that does nothing on its own; the caller
// proves they received it at /reset-password and chooses their own password.
//
// Two things protect the mail allowance. While a code is still unexpired no
// second one is sent, so repeatedly pressing the button costs nothing. And the
// reply is identical whether or not the account exists, so the endpoint cannot
// be used to enumerate usernames — or to make the portal send mail to an
// address the caller picked.
router.post('/forgot-password', formLimiter, requireCaptcha, async (req, res) => {
  const { username } = req.body;
  if (!username) {
    return res.status(400).json({ success: false, error: 'Username is required.' });
  }
  if (await recoveryBlocked(req, res)) return;

  const minutes = await numericConfig('resetOtpMinutes', 20);
  const GENERIC_REPLY = {
    success: true,
    codeSent: true,
    expiresInMinutes: minutes,
    message: `If that account exists, a ${minutes}-minute reset code has been emailed to its registered address. Enter it below to choose a new password.`,
  };

  try {
    const userRes = await pool.query(
      'SELECT username, name, email FROM users WHERE LOWER(username) = LOWER($1)', [username]
    );
    if (userRes.rows.length === 0) {
      // Junk usernames are the signature of an automated sweep — count it toward
      // the per-IP throttle, while still answering the same generic reply so the
      // endpoint never confirms whether an account exists.
      await resetAbuse.recordFailure(req.ip);
      await logEvent('warn', `Password recovery requested for unknown username "${username}"`);
      return res.json(GENERIC_REPLY);
    }
    const user = userRes.rows[0];

    // A code is already outstanding — say the same thing, send nothing.
    const outstanding = await liveOtp(user.username, 'reset');
    if (outstanding) {
      await logEvent('info',
        `Password reset code re-requested by "${user.username}" while one was still valid — no second email sent.`);
      return res.json(GENERIC_REPLY);
    }

    const otp = generateOtp();
    await storeOtp(user.username, otp, 'reset', minutes * 60 * 1000);

    const mail = await sendMail({
      to: user.email,
      subject: 'NRLDC Portal - Password Reset Code',
      text: `Hello ${user.name},\n\nYour password reset code for the NRLDC Schedule Discrepancy Portal is: ${otp}\n\nEnter it on the sign-in screen within ${minutes} minutes to choose a new password.\n\nIf you did not request this, you can ignore this email — the code alone cannot change anything, and your current password still works.\n\nBest regards,\nNRLDC Team`,
      html: `<p>Hello <strong>${escapeHtml(user.name)}</strong>,</p>
             <p>Your password reset code for the NRLDC Schedule Discrepancy Portal is: <strong style="font-size: 1.2rem; color: #2563eb; letter-spacing: 1px;">${otp}</strong></p>
             <p>Enter it on the sign-in screen within <strong>${minutes} minutes</strong> to choose a new password.</p>
             <p>If you did not request this, you can ignore this email — the code alone cannot change anything, and your current password still works.</p>
             <p>Best regards,<br/>NRLDC Team</p>`,
    });

    if (mail.sent) {
      await logEvent('info', `[EMAIL SYSTEM] Password reset code sent to <${user.email}>. ${mail.remaining} message(s) left in today's allowance.`);
    } else {
      // Drop the code we cannot deliver, so the user is not blocked from
      // trying again by a cooldown protecting an email that never went out.
      await pool.query(
        "DELETE FROM login_otps WHERE LOWER(username) = LOWER($1) AND purpose = 'reset'", [user.username]
      );
      await logEvent('error', `[EMAIL SYSTEM] Failed to send reset code to <${user.email}>: ${mail.error}`);
      if (mail.reason === 'quota') {
        return res.json({
          success: true,
          codeSent: false,
          message: "The portal has reached today's email limit. Please use \u201cAsk an administrator to reset it\u201d instead.",
        });
      }
    }

    return res.json(GENERIC_REPLY);
  } catch (err) {
    console.error('[AUTH /forgot-password]', err);
    return res.status(500).json({ success: false, error: 'Server error during password recovery.' });
  }
});

// POST /api/auth/reset-password — finish the reset with the emailed code
//
// The code proves the caller reads the account's mailbox; the password they
// choose here is their own, so nothing usable is ever sent by email. Every
// trusted device for the account is dropped: whoever the reset is protecting
// against must not keep a browser that skips the OTP.
router.post('/reset-password', loginThrottle, unsealPasswords('password'), async (req, res) => {
  const { username, otp, password } = req.body || {};
  if (!username || !otp || !password) {
    return res.status(400).json({ success: false, error: 'Username, code and new password are all required.' });
  }

  const policyError = validatePassword(password, username);
  if (policyError) {
    return res.status(400).json({ success: false, error: policyError });
  }
  if (await recoveryBlocked(req, res)) return;

  try {
    const userRes = await pool.query(
      'SELECT username, name FROM users WHERE LOWER(username) = LOWER($1)', [username]
    );
    if (userRes.rows.length === 0) {
      // Same wording a wrong code gets, so this cannot confirm an account.
      await resetAbuse.recordFailure(req.ip);
      return authFailure(res, { success: false, error: 'That code has expired or was already used. Please request a new one.' });
    }
    const user = userRes.rows[0];

    const check = await consumeOtp(user.username, 'reset', otp);
    if (!check.ok) {
      await resetAbuse.recordFailure(req.ip);
      await logEvent('warn', `Password reset code rejected for "${user.username}": ${check.error}`);
      return authFailure(res, { success: false, error: check.error });
    }

    // The code is spent either way; a reused password just means choosing again.
    const reused = await reuseError(user.username, password);
    if (reused) return res.status(400).json({ success: false, error: `${reused} Please request a new code and try again.` });

    const hash = await bcrypt.hash(password, 10);
    await rememberCurrentPassword(user.username);
    await pool.query(
      `UPDATE users SET password_hash = $1, failed_attempts = 0, locked = FALSE, locked_at = NULL,
                        must_change_password = FALSE
        WHERE username = $2`,
      [hash, user.username]
    );
    await endUserSessions(user.username, 'password changed');
    const dropped = await forgetDevices(user.username);
    await resetAbuse.clearOnSuccess(req.ip);   // an honest reset lifts the counter

    await logEvent('success',
      `User "${user.username}" reset their own password with an emailed code.`
      + (dropped ? ` ${dropped} trusted device(s) were signed out.` : ''));

    return res.json({
      success: true,
      message: 'Your password has been changed. Please sign in with it.',
    });
  } catch (err) {
    console.error('[AUTH /reset-password]', err);
    return res.status(500).json({ success: false, error: 'Server error while resetting your password.' });
  }
});

// POST /api/auth/logout — end the caller's session
// The session row is closed, so the token naming it is refused from now on
// even if a copy survives somewhere, and the cookie is cleared. Mounted with
// requireAuth in index.js so req.token is populated.
router.post('/logout', async (req, res) => {
  clearSessionCookie(res);
  try {
    await endSession(req.token?.jti, 'signed out');
    await logEvent('info', `User "${req.auth.username}" signed out; session ended.`);
    await pruneExpired();
  } catch (err) {
    console.error('[AUTH /logout]', err);
  }
  // Never block a sign-out.
  res.json({ success: true });
});

// POST /api/auth/register — self-service registration
//
// This does NOT create an account. It records a request that an administrator
// must approve; until then the applicant cannot sign in. The password they
// choose is hashed immediately and carried across on approval, so it is never
// stored or transmitted in the clear and no temporary password is needed.
//
// The WBES acronym given here is final — it identifies the plant, and neither
// the applicant nor the approving admin can change it afterwards.
router.post('/register', formLimiter, requireCaptcha, unsealPasswords('password'), async (req, res) => {
  const { name, role, email, mobile, password, wbes_acronym, qca_name } = req.body || {};

  // The acronym is the anchor: it must be one the RLDC has already registered,
  // and it decides the region (which despatch centre reviews and administers
  // this), the username, AND the energy category — all derived from the
  // wbes_entities row looked up below. The applicant declares none of them.
  const required = { name, role, email, password, wbes_acronym };
  const missing = Object.entries(required).filter(([, v]) => !v || !String(v).trim()).map(([k]) => k);
  if (missing.length > 0) {
    return res.status(400).json({ error: `These fields are required: ${missing.join(', ')}.` });
  }

  if (!['USER', 'QCA'].includes(role)) {
    return res.status(400).json({ error: 'Choose either a plant user or a QCA account.' });
  }

  // A QCA names its agency up front; whether the plant is actually RE is checked
  // against the register once the acronym resolves.
  if (role === 'QCA' && (!qca_name || !qca_name.trim())) {
    return res.status(400).json({ error: 'Enter the name of your coordinating agency.' });
  }

  const passwordError = validatePassword(password);
  if (passwordError) {
    return res.status(400).json({ error: passwordError });
  }

  const emailError = disposableEmailError(email);
  if (emailError) {
    return res.status(400).json({ error: emailError });
  }

  const cleanAcronym = wbes_acronym.trim().toUpperCase();
  const cleanEmail = email.trim();

  try {
    // The acronym must already be on the register — the RLDC adds it before a
    // station signs up. Its row carries the region and the display name, and
    // the username follows from the acronym and that region (dadri@nrldc,
    // dadri@erldc), so a non-NRLDC applicant is no longer misnamed '@nrldc'.
    const entity = await pool.query(
      'SELECT wbes_acronym, name, region, utility_type, generator_type, energy_category FROM wbes_entities WHERE UPPER(wbes_acronym) = $1',
      [cleanAcronym]
    );
    if (entity.rows.length === 0) {
      return res.status(400).json({
        error: `WBES acronym "${cleanAcronym}" is not registered. Ask your RLDC to add it before signing up.`,
      });
    }
    const region = entity.rows[0].region;
    // The category is the acronym's own — derived from the WBES type at upload,
    // never the applicant's word for it.
    const energyCategory = entity.rows[0].energy_category || 'RE';
    // Traders are named for the national centre rather than an RLDC: a trade is
    // cross-regional by nature, so <acronym>@nldc reads truer than the acronym's
    // own RLDC namespace. The account's region column still records that RLDC —
    // authentication and region scoping read the column, never the username — so
    // only the display name changes here.
    const usernameNamespace = isTrader(energyCategory) ? 'NLDC' : region;
    const cleanUsername = usernameFromAcronym(cleanAcronym, usernameNamespace);
    const finalName = (name && String(name).trim()) ? String(name).trim() : entity.rows[0].name;
    if (!cleanUsername) {
      return res.status(400).json({ error: 'Could not build a username from that acronym.' });
    }
    // The username is known only now; a password built from it is refused.
    const nameError = validatePassword(password, cleanUsername);
    if (nameError) return res.status(400).json({ error: nameError });
    // A renewable regional entity gates as its own type, RENEWABLE — distinct
    // from a conventional regional entity and from an embedded-in-state renewable.
    const signupType = deriveSignupType(entity.rows[0].utility_type, entity.rows[0].generator_type);

    // Who may self-register is the region's choice. A type it does not admit is
    // refused — the acronym would not have appeared in the sign-up search either,
    // so this is the backstop for a hand-crafted request.
    const allowed = parseSignupTypes(await getSetting('signupUtilityTypes', region, DEFAULT_SIGNUP_TYPES.join(',')));
    if (signupType && !allowed.has(signupType)) {
      return res.status(403).json({
        error: `This entity type cannot self-register in ${region}. `
             + 'Contact your RLDC if you believe this is a mistake.',
      });
    }

    // The acronym's own classification decides which kind of account may claim
    // it. A QCA-classified acronym is a coordinating agency and can only become
    // a QCA account; every other acronym is a plant and can only become a plant
    // user. This is the gate behind "an RE plant registers as a plant user, and
    // only a QCA acronym registers as a QCA".
    const isQcaAcronym = signupType === 'QCA';
    if (role === 'QCA' && !isQcaAcronym) {
      return res.status(400).json({
        error: 'This WBES acronym is a plant, not a QCA coordinating agency. Register it as a plant user instead.',
      });
    }
    if (role === 'USER' && isQcaAcronym) {
      return res.status(400).json({
        error: 'This WBES acronym belongs to a QCA coordinating agency. Register it as a QCA account instead.',
      });
    }

    // QCAs coordinate Renewable Energy plants only.
    if (role === 'QCA' && energyCategory !== 'RE') {
      return res.status(400).json({ error: 'QCA accounts are for Renewable Energy (RE) plants only — this acronym is not RE.' });
    }

    // Taken by an existing account?
    const clash = await pool.query(
      `SELECT
         (SELECT count(*) FROM users WHERE LOWER(username) = LOWER($1))                    AS username_taken,
         (SELECT count(*) FROM users WHERE UPPER(TRIM(wbes_acronym)) = $2)                 AS acronym_taken,
         (SELECT count(*) FROM users WHERE LOWER(email) = LOWER($3))                       AS email_taken`,
      [cleanUsername, cleanAcronym, cleanEmail]
    );
    const c = clash.rows[0];
    if (Number(c.username_taken) > 0) {
      return res.status(409).json({ error: 'That username is already registered. Try signing in, or use Forgot Password.' });
    }
    if (Number(c.acronym_taken) > 0) {
      return res.status(409).json({ error: `WBES acronym "${cleanAcronym}" is already registered to an account. Contact the NRLDC Admin if this is your plant.` });
    }
    if (Number(c.email_taken) > 0) {
      return res.status(409).json({ error: 'That email address is already registered to an account.' });
    }

    const hash = await bcrypt.hash(password, 10);

    const result = await pool.query(
      `INSERT INTO registration_requests
         (username, name, role, email, mobile, password_hash, energy_category, wbes_acronym, qca_name, region)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id, created_at`,
      [
        cleanUsername, finalName, role, cleanEmail,
        mobile && mobile.trim() ? mobile.trim() : null,
        hash, energyCategory, cleanAcronym,
        role === 'QCA' ? qca_name.trim() : null,
        region,
      ]
    );

    await logEvent('info',
      `Registration request #${result.rows[0].id} submitted: "${cleanUsername}" (${region}, ${role}, ${energyCategory}, WBES ${cleanAcronym}) — awaiting admin approval.`,
      region);

    return res.status(201).json({
      success: true,
      requestId: result.rows[0].id,
      message: 'Registration submitted. An NRLDC administrator will review it, and you will be able to sign in once it is approved.',
    });
  } catch (err) {
    // A pending request already exists for this username or acronym.
    if (err.code === '23505') {
      return res.status(409).json({
        error: 'A registration for this username or WBES acronym is already awaiting approval.',
      });
    }
    console.error('[AUTH /register]', err);
    return res.status(500).json({ error: 'Server error while submitting your registration.' });
  }
});

// POST /api/auth/request-password-reset — ask an administrator for a reset
//
// This is the path for someone who cannot use /forgot-password because email
// is not reaching them, which is the common case: the portal sits behind an
// IP allow-list on an operational network and mail is the fragile part. No
// password changes here — the request goes into a queue, and an administrator
// approving it sets a temporary password they type and pass on themselves.
//
// The reply is identical whether or not the account exists, so this cannot be
// used to find out which usernames are real.
router.post('/request-password-reset', formLimiter, requireCaptcha, async (req, res) => {
  const { username, reason } = req.body || {};
  if (!username || !String(username).trim()) {
    return res.status(400).json({ success: false, error: 'Username is required.' });
  }
  if (await recoveryBlocked(req, res)) return;

  const GENERIC_REPLY = {
    success: true,
    message: 'Your request has been sent to the NRLDC administrator. You will be contacted once it has been reviewed.',
  };

  const clean = String(username).trim();
  try {
    const userRes = await pool.query(
      'SELECT username, name FROM users WHERE LOWER(username) = LOWER($1)', [clean]
    );
    if (userRes.rows.length === 0) {
      await resetAbuse.recordFailure(req.ip);
      await logEvent('warn', `Password reset requested for unknown username "${clean}"`);
      return res.json(GENERIC_REPLY);
    }
    const user = userRes.rows[0];

    await pool.query(
      `INSERT INTO password_reset_requests (username, reason) VALUES ($1, $2)`,
      [user.username, reason && String(reason).trim() ? String(reason).trim().slice(0, 500) : '']
    );

    await logEvent('warn', `Password reset requested by "${user.username}" — awaiting admin approval.`);
    return res.json(GENERIC_REPLY);
  } catch (err) {
    // A pending request already exists — from the user's point of view their
    // request is in the queue either way, so say the same thing.
    if (err.code === '23505') {
      return res.json(GENERIC_REPLY);
    }
    console.error('[AUTH /request-password-reset]', err);
    return res.status(500).json({ success: false, error: 'Server error while submitting your request.' });
  }
});

// GET /api/auth/wbes-lookup?search=<term> — public lookup for the sign-up screen.
//
// Registration happens before login, so an applicant must be able to find the
// WBES acronym their RLDC registered without a token. This is the thinnest
// possible public read: acronym, display name and region for entities that are
// still registerable — not already held by an account, and not already the
// subject of a pending registration — so the applicant never picks one that
// would be refused at submit. Nothing sensitive lives on wbes_entities, and a
// minimum term length keeps it from paging out the national register. It sits
// under the hard-rate-limited /api/auth router.
router.get('/wbes-lookup', async (req, res) => {
  const term = String(req.query.search || '').trim();
  if (term.length < 2) return res.json([]);

  try {
    const result = await pool.query(
      `SELECT w.wbes_acronym, w.name, w.region, w.utility_type, w.generator_type, w.energy_category
         FROM wbes_entities w
        WHERE (LOWER(w.wbes_acronym) LIKE $1 OR LOWER(w.name) LIKE $1)
          -- A blocked acronym is not registerable, so it never reaches the
          -- sign-up screen. Blocking exists precisely to stop it being claimed.
          AND w.blocked = FALSE
          AND NOT EXISTS (
            SELECT 1 FROM users u WHERE UPPER(TRIM(u.wbes_acronym)) = UPPER(w.wbes_acronym)
          )
          AND NOT EXISTS (
            SELECT 1 FROM registration_requests r
             WHERE UPPER(TRIM(r.wbes_acronym)) = UPPER(w.wbes_acronym) AND r.status = 'Pending'
          )
        ORDER BY (LOWER(w.wbes_acronym) = $2) DESC, w.wbes_acronym ASC
        LIMIT 60`,
      [`%${term.toLowerCase()}%`, term.toLowerCase()]
    );

    // Each region decides which types may self-register. A type the region does
    // not admit — EMBEDDED_IN_STATE by default — is dropped here, so those
    // acronyms never appear on the sign-up screen at all. A renewable regional
    // entity gates as RENEWABLE, so a region can admit or refuse it on its own.
    // An acronym with no type yet has nothing to gate on and is shown. (Over-fetch,
    // then trim to 25, so filtering never starves the list.)
    const cfg = await pool.query(`SELECT region, value FROM config WHERE key = 'signupUtilityTypes'`);
    const allow = new Map(cfg.rows.map(r => [r.region, parseSignupTypes(r.value)]));
    const fallback = new Set(DEFAULT_SIGNUP_TYPES);
    const permitted = (row) => {
      const type = deriveSignupType(row.utility_type, row.generator_type);
      return !type || (allow.get(row.region) || fallback).has(type);
    };

    res.json(result.rows.filter(permitted).slice(0, 25));
  } catch (err) {
    console.error('[AUTH /wbes-lookup]', err);
    res.status(500).json({ error: 'Could not search the WBES register.' });
  }
});

module.exports = router;
