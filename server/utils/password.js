/**
 * utils/password.js — Password policy (server side).
 *
 * These are the rules the profile form has always advertised to users; they
 * are now enforced here so the promise is real. Keep this in sync with the
 * client-side mirror in src/utils/password.js.
 */

const crypto = require('crypto');

// The shared password accounts used to start with. It was printed in the
// frontend bundle and the docs, so it is public knowledge: it is refused as a
// new password and no longer accepted at sign-in (routes/auth.js). Every
// initial or reset password is now typed by the administrator who sets it, and
// the user must replace it at first sign-in. Kept server-side only, to
// recognise it; never send it to the browser.
const LEGACY_DEFAULT_PASSWORD = 'Password@123';

/** True for the old shared default, whatever the letter case. */
function isLegacyDefault(password) {
  return typeof password === 'string' && password.trim().toLowerCase() === LEGACY_DEFAULT_PASSWORD.toLowerCase();
}

const MIN_LENGTH = 8;

const RULES = [
  { label: `Minimum ${MIN_LENGTH} characters`, test: (p) => p.length >= MIN_LENGTH },
  { label: 'At least 1 uppercase letter',      test: (p) => /[A-Z]/.test(p) },
  { label: 'At least 1 lowercase letter',      test: (p) => /[a-z]/.test(p) },
  { label: 'At least 1 number',                test: (p) => /[0-9]/.test(p) },
  { label: 'At least 1 special character',     test: (p) => /[^a-zA-Z0-9]/.test(p) },
];

// bcrypt reads only the first 72 bytes, and a sealed password must fit one
// RSA block (see auth/sealing.js); nothing longer is useful.
const MAX_LENGTH = 64;

/** True when the password contains the username, or its part before the "@". */
function containsUsername(password, username) {
  if (!username) return false;
  const lower = password.toLowerCase();
  const name = String(username).toLowerCase();
  const local = name.split('@')[0];
  return lower.includes(name) || (local.length >= 3 && lower.includes(local));
}

/**
 * Returns an error string when the password fails the policy, or null when it
 * passes. Pass the account's username to also refuse a password built from it.
 */
function validatePassword(password, username = null) {
  if (typeof password !== 'string' || password.length === 0) {
    return 'A password is required.';
  }
  if (password.length > MAX_LENGTH) {
    return `Password must be at most ${MAX_LENGTH} characters.`;
  }
  const failed = RULES.filter(r => !r.test(password)).map(r => r.label.toLowerCase());
  if (failed.length > 0) return `Password does not meet the requirements: ${failed.join(', ')}.`;
  if (containsUsername(password, username)) return 'Password must not contain your username.';
  if (isLegacyDefault(password)) return 'That password was the old shared default and is publicly known. Choose another.';
  return null;
}

/**
 * Generate a random password that satisfies the policy — used for the
 * one-off password `./nrldc.sh national` and `./nrldc.sh set-password` print,
 * and by the seed scripts. One character is drawn from
 * each required class, the remainder from the full set, then the whole thing is
 * shuffled so the classes are not in a predictable position.
 */
function generateCompliantPassword(length = 14) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';   // no I/O — easily misread in email
  const lower = 'abcdefghijkmnopqrstuvwxyz';  // no l
  const digits = '23456789';                  // no 0/1
  const special = '@#$%&*!?';
  const all = upper + lower + digits + special;

  const pick = (set) => set[crypto.randomInt(set.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(special)];
  while (chars.length < Math.max(length, MIN_LENGTH)) chars.push(pick(all));

  // Fisher-Yates with a cryptographic source.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

module.exports = { LEGACY_DEFAULT_PASSWORD, isLegacyDefault, MIN_LENGTH, MAX_LENGTH, RULES, validatePassword, generateCompliantPassword };
