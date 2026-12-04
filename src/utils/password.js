/**
 * password.js — Password policy (client side).
 *
 * Mirrors server/utils/password.js so the form can give immediate feedback.
 * The server validates independently — this is convenience, not the guard.
 * Keep the two in sync.
 */

// There is no default password: every initial or reset password is typed by
// the administrator setting it. (The old shared one is refused by the server,
// which alone knows it — it must never be shipped to the browser again.)

export const MIN_LENGTH = 8;

export const RULES = [
  { label: `Minimum ${MIN_LENGTH} characters`, test: (p) => p.length >= MIN_LENGTH },
  { label: 'At least 1 uppercase letter',      test: (p) => /[A-Z]/.test(p) },
  { label: 'At least 1 lowercase letter',      test: (p) => /[a-z]/.test(p) },
  { label: 'At least 1 number',                test: (p) => /[0-9]/.test(p) },
  { label: 'At least 1 special character',     test: (p) => /[^a-zA-Z0-9]/.test(p) },
];

export const MAX_LENGTH = 64;

function containsUsername(password, username) {
  if (!username) return false;
  const lower = password.toLowerCase();
  const name = String(username).toLowerCase();
  const local = name.split('@')[0];
  return lower.includes(name) || (local.length >= 3 && lower.includes(local));
}

/**
 * Returns an error string when the password fails the policy, else null. Pass
 * the account's username to also refuse a password built from it.
 */
export function validatePassword(password, username = null) {
  if (!password) return 'A password is required.';
  if (password.length > MAX_LENGTH) return `Password must be at most ${MAX_LENGTH} characters.`;
  const failed = RULES.filter(r => !r.test(password)).map(r => r.label.toLowerCase());
  if (failed.length > 0) return `Password does not meet the requirements: ${failed.join(', ')}.`;
  if (containsUsername(password, username)) return 'Password must not contain your username.';
  return null;
}

/** How many rules the password currently satisfies — drives the strength meter. */
export function passwordScore(password) {
  if (!password) return 0;
  return RULES.filter(r => r.test(password)).length;
}
