/**
 * api.js — Frontend service layer
 * Replaces the old localStorage-based db.js.
 * All functions call the Express/PostgreSQL backend at /api/*.
 *
 * The session lives in an HttpOnly cookie the server sets at sign-in. This
 * page never sees it, stores it, or sends it by hand — the browser attaches it
 * to same-origin requests — so a script injected into the page has no token to
 * steal. The same goes for the trusted-device proof that lets a browser skip
 * the OTP. Nothing about the session is kept in localStorage.
 */

const BASE = '/api';

// Every request says it comes from this app. The server refuses a POST
// without it, which is what stops another site from submitting a form at the
// API with this browser's cookie (cross-site request forgery).
const APP_HEADERS = { 'X-Requested-With': 'XMLHttpRequest' };

/**
 * The server ended the session — logout elsewhere, inactivity, or a sign-in
 * from another browser. App.jsx listens for this and returns to the sign-in
 * screen with the reason, rather than the page reloading and losing it.
 */
export const SESSION_ENDED_EVENT = 'nrldc:session-ended';
// The account must choose its own password before it can do anything else.
export const PASSWORD_CHANGE_EVENT = 'nrldc:password-change-required';

function handleExpiredSession(message) {
  window.dispatchEvent(new CustomEvent(SESSION_ENDED_EVENT, { detail: message }));
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Read a response as JSON without trusting it to be JSON.
 *
 * A proxy error page or a 405 from something in front of the API is HTML, and
 * res.json() on it threw the browser's own parser error straight onto the
 * login screen ("JSON.parse: expected double-quoted property name…"), which
 * the security audit reported as improper error handling (VAPT finding 6).
 * Anything unreadable now becomes a plain message that names no internals.
 */
async function parseBody(res) {
  try {
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

async function readResponse(res) {
  const data = await parseBody(res);
  if (data === null) {
    throw new Error(res.ok
      ? 'The server sent an unexpected response. Please try again.'
      : `The request could not be completed (error ${res.status}). Please try again.`);
  }
  if (!res.ok) throw new Error(data.error || `The request could not be completed (error ${res.status}).`);
  return data;
}

async function send(url, init) {
  try {
    return await fetch(url, init);
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
}

/**
 * Options beyond fetch's own:
 *   background — this is polling, not the user doing something, so it must
 *                not keep the session alive past its inactivity limit.
 *   quiet401   — a 401 is an answer, not an event (the start-up session check).
 */
async function apiFetch(path, options = {}) {
  const { background, quiet401, headers, body, ...rest } = options;
  const res = await send(`${BASE}${path}`, {
    ...rest,
    credentials: 'same-origin',
    headers: {
      ...APP_HEADERS,
      'Content-Type': 'application/json',
      ...(background ? { 'X-Activity': 'background' } : {}),
      ...(headers || {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return handleStatus(res, { quiet401 });
}

async function handleStatus(res, { quiet401 = false } = {}) {
  if (res.status === 401) {
    const data = await parseBody(res);
    const message = data?.error || 'Your session has expired. Please sign in again.';
    if (!quiet401) handleExpiredSession(message);
    throw new Error(message);
  }
  if (res.status === 403) {
    const data = await parseBody(res);
    if (data?.mustChangePassword) window.dispatchEvent(new CustomEvent(PASSWORD_CHANGE_EVENT));
    throw new Error(data?.error || 'You do not have permission to do that.');
  }
  return readResponse(res);
}

/** A multipart upload: same handling as apiFetch, but the body is FormData. */
async function uploadForm(path, formData) {
  const res = await send(`${BASE}${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { ...APP_HEADERS },   // no Content-Type: the browser sets the multipart boundary
    body: formData,
  });
  return handleStatus(res);
}

// ─── Password sealing ────────────────────────────────────────────────────────
// Passwords never leave the browser as typed (VAPT finding 1). Each one is
// encrypted with the server's public key together with a single-use nonce, so
// what crosses the wire is useless to anyone reading it and cannot be replayed.
// See server/auth/sealing.js for the other half.

const SEALED_PREFIX = 'sealed:v1:';
// RSA-OAEP with a 2048-bit key and SHA-256 carries at most 190 bytes.
const MAX_SEALED_BYTES = 190;

const base64ToBytes = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
const bytesToBase64 = (buffer) => {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/**
 * Seal the non-empty fields of `fields` with one challenge. Returns an object
 * with the same keys, each holding its sealed value; empty fields are left out.
 */
async function sealPasswords(fields) {
  const names = Object.keys(fields).filter(name => fields[name]);
  if (names.length === 0) return {};

  if (!window.crypto?.subtle) {
    throw new Error('This page needs a secure connection. Please open the portal using its https:// address.');
  }

  const challenge = await apiFetch('/auth/challenge', { cache: 'no-store' });
  const key = await window.crypto.subtle.importKey(
    'spki', base64ToBytes(challenge.publicKey),
    { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']
  );

  const sealed = {};
  for (const name of names) {
    const plain = new TextEncoder().encode(JSON.stringify({ p: fields[name], n: challenge.nonce }));
    if (plain.length > MAX_SEALED_BYTES) {
      throw new Error('That password is too long. Please use 64 characters or fewer.');
    }
    const cipher = await window.crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, plain);
    sealed[name] = SEALED_PREFIX + bytesToBase64(cipher);
  }
  return sealed;
}

/** `body` with its password fields replaced by sealed ones. */
async function withSealedPasswords(body, ...fields) {
  const picked = Object.fromEntries(fields.map(f => [f, body[f]]));
  return { ...body, ...(await sealPasswords(picked)) };
}

/**
 * Download a protected file. Browsers cannot attach an Authorization header to
 * a plain <a href> or window.open, so the file is fetched with the token and
 * handed to the user as a blob. This keeps the token out of URLs and server
 * access logs.
 */
export const downloadFile = async (path, fallbackName = 'download') => {
  const res = await send(`${BASE}${path}`, { credentials: 'same-origin', headers: { ...APP_HEADERS } });

  if (res.status === 401) {
    await handleStatus(res);
  }
  if (!res.ok) {
    let message = `Download failed (HTTP ${res.status})`;
    try {
      const data = await res.json();
      if (data.error) message = data.error;
    } catch { /* response was not JSON */ }
    throw new Error(message);
  }

  // Prefer the filename the server put in Content-Disposition.
  let filename = fallbackName;
  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename[^;=\n]*=(?:UTF-8'')?["']?([^"';\n]+)/i);
  if (match && match[1]) filename = decodeURIComponent(match[1].trim());

  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};

// ─── Config ──────────────────────────────────────────────────────────────────

let cachedConfig = null;

export const getConfig = async () => {
  if (cachedConfig) return cachedConfig;
  cachedConfig = await apiFetch('/config');
  return cachedConfig;
};

export const updateConfig = async (newConfig) => {
  cachedConfig = null;
  // smtpPass, when typed, travels sealed; left blank, the server keeps the stored one.
  return apiFetch('/config/update', { method: 'POST', body: await withSealedPasswords(newConfig, 'smtpPass') });
};

export const testSMTPSettings = async (settings) => {
  return apiFetch('/config/test-smtp', { method: 'POST', body: await withSealedPasswords(settings, 'smtpPass') });
};

// ─── Auth ─────────────────────────────────────────────────────────────────────

/** A CAPTCHA picture for one of the public forms: { enabled, captchaId, image }. */
export const getCaptcha = async () => apiFetch('/auth/captcha', { cache: 'no-store' });

/**
 * Who is signed in, from the session cookie — or null. Called once at start-up
 * so a reload carries on where it was without keeping anything in storage.
 */
export const getSession = async () => {
  try {
    const { user } = await apiFetch('/auth/session', { quiet401: true });
    return user || null;
  } catch {
    return null;
  }
};

/**
 * Step one. If this browser holds a still-trusted device cookie, the server
 * completes the sign-in here with no OTP and no email. `captcha` is
 * { captchaId, captcha } from the CAPTCHA on the form.
 */
export const loginStep1 = async (username, password, captcha) => {
  return apiFetch('/auth/login', {
    method: 'POST',
    body: { username, ...(await sealPasswords({ password })), ...captcha },
  });
};

/** Step two. A correct code signs in and, server-side, trusts this browser. */
export const verifyOTP = async (username, otp) => {
  return apiFetch('/auth/verify-otp', { method: 'POST', body: { username, otp } });
};

/**
 * Sign out. Tells the server to revoke this token before discarding it, so a
 * copied token cannot keep being used for the rest of its 8-hour life. The
 * local session is cleared even if that call fails.
 */
/**
 * Submit a self-service registration. Creates a request for an administrator
 * to approve — not an account — so no token is involved.
 */
export const registerAccount = async (payload) => {
  return apiFetch('/auth/register', { method: 'POST', body: await withSealedPasswords(payload, 'password') });
};

/**
 * Public WBES acronym search for the sign-up screen. Returns the registerable
 * entities matching the term — { wbes_acronym, name, region } — so an applicant
 * can pick their plant and have the display name, region and username filled in.
 * No token: the caller is not signed in yet.
 */
export const searchWbesForRegistration = async (search) => {
  const q = new URLSearchParams({ search });
  return apiFetch(`/auth/wbes-lookup?${q.toString()}`);
};

export const getRegistrations = async (status = 'ALL') => {
  return apiFetch(`/users/registrations?status=${encodeURIComponent(status)}`);
};

/**
 * Approve or reject a registration. `edits` carries any corrections the admin
 * made on the approval screen — only the fields they actually changed. The
 * server applies them over the stored application; everything it does not
 * receive comes from the original submission.
 */
export const processRegistration = async (id, status, note = '', edits = null) => {
  return apiFetch(`/users/registrations/${id}/process`, {
    method: 'POST',
    body: edits && Object.keys(edits).length > 0 ? { status, note, edits } : { status, note },
  });
};

/**
 * Ask an administrator to reset a password. Public — the caller is locked out,
 * so there is no token. Nothing changes until an admin approves it.
 */
export const requestPasswordReset = async (username, reason = '', captcha = {}) => {
  return apiFetch('/auth/request-password-reset', {
    method: 'POST',
    body: { username, reason, ...captcha },
  });
};

export const getPasswordResets = async (status = 'ALL') => {
  return apiFetch(`/users/password-resets?status=${encodeURIComponent(status)}`);
};

export const processPasswordReset = async (id, status, note = '', password = '') => {
  return apiFetch(`/users/password-resets/${id}/process`, {
    method: 'POST',
    body: await withSealedPasswords({ status, note, password }, 'password'),
  });
};

export const logout = async () => {
  try {
    await apiFetch('/auth/logout', { method: 'POST', quiet401: true });
  } catch {
    // Already ended, or the network is down — the screen signs out regardless.
  }
};

// ─── Users ───────────────────────────────────────────────────────────────────

export const getUsers = async () => {
  return apiFetch('/users');
};

export const registerUser = async (userData) => {
  return apiFetch('/users', { method: 'POST', body: await withSealedPasswords(userData, 'password') });
};

export const toggleUserLock = async (username) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/lock`, { method: 'POST' });
};

export const changeProfileSettings = async (username, profileDataOrPassword) => {
  const body = typeof profileDataOrPassword === 'string' ? { password: profileDataOrPassword } : profileDataOrPassword;
  return apiFetch(`/users/${encodeURIComponent(username)}/profile`, {
    method: 'POST',
    body: await withSealedPasswords(body, 'password', 'currentPassword'),
  });
};

export const toggleUserBypass2FA = async (username) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/bypass-2fa`, { method: 'POST' });
};

/** Set a temporary password the admin typed; the user replaces it at sign-in. */
export const resetUserPasswordAdmin = async (username, password) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/reset-password`, {
    method: 'POST',
    body: await withSealedPasswords({ password }, 'password'),
  });
};

/** Ask for a reset code by email. No second code is sent while one is live. */
export const forgotPassword = async (username, captcha) => {
  return apiFetch('/auth/forgot-password', {
    method: 'POST',
    body: { username, ...captcha }
  });
};

/**
 * Finish the reset with the emailed code and a password of the user's own
 * choosing. Their trusted devices are dropped server-side, so this browser's
 * stale device token goes too.
 */
export const resetPasswordWithCode = async (username, otp, password) => {
  return apiFetch('/auth/reset-password', {
    method: 'POST',
    body: { username, otp, ...(await sealPasswords({ password })) },
  });
};

// ─── Trusted devices and the mail budget ─────────────────────────────────────

export const getTrustedDevices = async (username) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/devices`);
};

export const revokeTrustedDevices = async (username) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/devices/revoke`, { method: 'POST' });
};

// ─── Trades and consent ─────────────────────────────────────────────────────

// Plant acronyms across every region. A trader naming the other side of a
// trade needs entities their own centre does not despatch, which the
// region-scoped register above deliberately will not return.
export const searchWbesDirectory = async (search, region) => {
  const q = new URLSearchParams({ search });
  if (region) q.set('region', region);
  return apiFetch(`/users/wbes-directory?${q.toString()}`);
};

// The seller's region answers: 'consent' or 'refuse'.
export const decideConsent = async (reqNo, decision, remark) =>
  apiFetch(`/discrepancies/${encodeURIComponent(reqNo)}/consent`, {
    method: 'POST', body: { decision, remark },
  });

// The buyer's region writes down consent obtained off the portal. The remark
// is mandatory — it is the only evidence the ticket will carry.
export const recordOfflineConsent = async (reqNo, remark, files) =>
  apiFetch(`/discrepancies/${encodeURIComponent(reqNo)}/offline-consent`, {
    method: 'POST', body: { remark, files },
  });

// The consenting region closes a trade whose correcting region has no admin on
// the portal — the mirror of recordOfflineConsent. The remark is mandatory; it
// is the only record that the correcting region's fix was coordinated offline.
export const resolveUnmannedCorrector = async (reqNo, remark, files) =>
  apiFetch(`/discrepancies/${encodeURIComponent(reqNo)}/resolve-unmanned-corrector`, {
    method: 'POST', body: { remark, files },
  });

// ─── Regions (national level) ────────────────────────────────────────────────

// ── Simulation (admin, read-only projection; never persists) ──────────────────
export const getSimulationContext = async () => apiFetch('/simulation/context');

export const runSimulation = async (payload) =>
  apiFetch('/simulation/project', { method: 'POST', body: payload });

export const getRegions = async () => apiFetch('/regions');

export const createRegion = async (payload) =>
  apiFetch('/regions', { method: 'POST', body: await withSealedPasswords(payload, 'adminPassword') });

export const updateRegion = async (acronym, changes) =>
  apiFetch(`/regions/${encodeURIComponent(acronym)}/update`, { method: 'POST', body: changes });

export const getRegionUsers = async (acronym) =>
  apiFetch(`/regions/${encodeURIComponent(acronym)}/users`);

// Give a region an administrator it does not have. National-level: a region
// without one cannot create its own users, so nobody inside it can fix it.
export const addRegionAdmin = async (acronym, payload) =>
  apiFetch(`/regions/${encodeURIComponent(acronym)}/admins`, { method: 'POST', body: await withSealedPasswords(payload, 'adminPassword') });

// Raise an account that already belongs to the region to administer it — the
// recovery path when a region has its users but no administrator.
export const promoteRegionAdmin = async (acronym, username) =>
  apiFetch(`/regions/${encodeURIComponent(acronym)}/admins/promote`, { method: 'POST', body: { username } });

// Remove an administrator (demote to a regular user; ?hard deletes an unused
// bootstrap admin outright, falling back to demote if it is referenced).
export const removeRegionAdmin = async (acronym, username, { hard = false } = {}) =>
  apiFetch(`/regions/${encodeURIComponent(acronym)}/admins/${encodeURIComponent(username)}/delete${hard ? '?hard=1' : ''}`,
    { method: 'POST' });

export const getMailUsage = async () => {
  return apiFetch('/config/mail-usage');
};

export const updateUserAdmin = async (username, userData) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/update`, {
    method: 'POST',
    body: await withSealedPasswords(userData, 'password'),
  });
};

export const updateAdminPreference = async (username, preferredLanding) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/landing`, {
    method: 'POST',
    body: { preferredLanding },
  });
};

// ─── Discrepancies ────────────────────────────────────────────────────────────

export const uploadFiles = async (formData) => {
  return uploadForm('/discrepancies/upload', formData);
};

export const getDiscrepancies = async (params = {}) => {
  let queryParts = [];
  if (typeof params === 'string') {
    queryParts.push(`username=${encodeURIComponent(params)}`);
  } else if (params && typeof params === 'object') {
    const { username, fromDate, toDate, page, limit, status, category, search, type } = params;
    if (username) queryParts.push(`username=${encodeURIComponent(username)}`);
    if (fromDate) queryParts.push(`fromDate=${encodeURIComponent(fromDate)}`);
    if (toDate) queryParts.push(`toDate=${encodeURIComponent(toDate)}`);
    if (page) queryParts.push(`page=${page}`);
    if (limit) queryParts.push(`limit=${limit}`);
    if (status) queryParts.push(`status=${encodeURIComponent(status)}`);
    if (category) queryParts.push(`category=${encodeURIComponent(category)}`);
    if (search) queryParts.push(`search=${encodeURIComponent(search)}`);
    if (type) queryParts.push(`type=${encodeURIComponent(type)}`);
  }
  const query = queryParts.length > 0 ? '?' + queryParts.join('&') : '';
  return apiFetch(`/discrepancies${query}`);
};

/**
 * File a discrepancy.
 *
 * `trade` is for a Traders account only — { buyerRegion, sellerRegion,
 * buyerAcronym, sellerAcronym } — and the server refuses it from anyone else
 * rather than ignoring it. Passed as an object rather than four more
 * positional arguments, which at this length would be unreadable at the call
 * site and easy to transpose.
 */
export const createDiscrepancy = async (username, correctionDate, timeBlocks, requestContent, discrepancyType, files, wbes_acronym = null, trade = null) => {
  return apiFetch('/discrepancies', {
    method: 'POST',
    body: { username, correctionDate, timeBlocks, requestContent, discrepancyType, files, wbes_acronym, ...(trade || {}) },
  });
};

/**
 * Decide a filing. `flagged` is honoured only on a rejection — it records the
 * RLDC's judgement that this filer keeps raising the same thing, and feeds the
 * flagged tracker.
 */
export const processDiscrepancy = async (reqNo, status, comment, adminFiles, rejectionReason, flagged = false, flagNote = '') => {
  return apiFetch(`/discrepancies/${reqNo}/process`, {
    method: 'POST',
    body: { status, comment, adminFiles, rejectionReason, flagged, flagNote },
  });
};

/** Filers the RLDC has repeatedly marked, over a rolling window or a month. */
export const getFlaggedTracker = async ({ days = 30, fromDate, toDate } = {}) => {
  const q = fromDate && toDate
    ? `fromDate=${encodeURIComponent(fromDate)}&toDate=${encodeURIComponent(toDate)}`
    : `days=${days}`;
  return apiFetch(`/discrepancies/flagged-tracker?${q}`);
};

export const reRaiseDiscrepancy = async (reqNo, username, requestContent, discrepancyType, files) => {
  return apiFetch(`/discrepancies/${reqNo}/reraise`, {
    method: 'POST',
    body: { username, requestContent, discrepancyType, files },
  });
};

// ─── Logs ─────────────────────────────────────────────────────────────────────

/** `background` for the automatic refresh, so watching logs is not activity. */
export const getLogs = async ({ background = false } = {}) => {
  return apiFetch('/logs', { background });
};

export const clearLogs = async () => {
  await apiFetch('/logs/clear', { method: 'POST' });
  return [];
};

// logEvent is a no-op on the frontend — the backend logs all events internally.
// This stub is kept so old imports don't break.
export const logEvent = (type, message) => {
  // Events are logged by the backend automatically on every API call.
  console.debug(`[LOG stub] ${type}: ${message}`);
};

// initDB is a no-op — PostgreSQL is initialized via seed.js
export const initDB = () => {
  // No-op: DB is managed by the backend.
};

// ─── Outages ──────────────────────────────────────────────────────────────────

export const getOutages = async (username = null, fromDate = null, toDate = null) => {
  let query = '';
  const params = [];
  if (username) params.push(`username=${encodeURIComponent(username)}`);
  if (fromDate) params.push(`fromDate=${encodeURIComponent(fromDate)}`);
  if (toDate) params.push(`toDate=${encodeURIComponent(toDate)}`);
  if (params.length > 0) query = '?' + params.join('&');
  return apiFetch(`/outages${query}`);
};

export const createOutage = async (outageData) => {
  return apiFetch('/outages', { method: 'POST', body: outageData });
};

export const processOutageAdmin = async (id, status) => {
  return apiFetch(`/outages/${id}/process`, {
    method: 'POST',
    body: { status }
  });
};

export const updateOutageAdmin = async (id, outageData) => {
  return apiFetch(`/outages/${id}/update`, {
    method: 'POST',
    body: outageData
  });
};

export const deleteOutageAdmin = async (id) => {
  return apiFetch(`/outages/${id}/delete`, {
    method: 'POST'
  });
};

// ─── Cycle Data ───────────────────────────────────────────────────────────────

export const uploadCycleData = async (formData) => {
  return uploadForm('/cycle-data/upload', formData);
};

// The backend scopes this to the authenticated caller; the argument is kept
// for call-site compatibility and is no longer sent.
export const getMyCycleUploads = async () => {
  return apiFetch('/cycle-data/my-uploads');
};

export const getAdminCycleUploads = async (fromDate = null, toDate = null) => {
  let query = '';
  const params = [];
  if (fromDate) params.push(`fromDate=${encodeURIComponent(fromDate)}`);
  if (toDate) params.push(`toDate=${encodeURIComponent(toDate)}`);
  if (params.length > 0) query = '?' + params.join('&');
  return apiFetch(`/cycle-data/admin-list${query}`);
};

// ─── QCA & Plant Assignments ───────────────────────────────────────────────

/**
 * The entity register.
 *
 * `region` narrows to one region and is honoured for a national caller only —
 * everyone else is already confined to their own. `includeBlocked` is for the
 * registry tab in User Management, which has to show blocked acronyms so an
 * administrator can unblock them; every other caller is picking something to
 * use and gets the usable ones.
 */
export const getWbesEntities = async (search = '', { region, includeBlocked } = {}) => {
  const q = new URLSearchParams();
  if (search) q.set('search', search);
  if (region) q.set('region', region);
  if (includeBlocked) q.set('includeBlocked', '1');
  const query = q.toString();
  return apiFetch(`/users/wbes-entities${query ? `?${query}` : ''}`);
};

// Register one WBES acronym in the caller's region. { wbes_acronym, name, energy_category }
export const registerWbesEntity = async (payload) => {
  return apiFetch('/users/wbes-entities', { method: 'POST', body: payload });
};

/**
 * Register up to ten acronyms typed or pasted into the grid.
 *
 * `entries` is [{ name, wbes_acronym }]. `region` is required of a national
 * caller and ignored for a regional one, whose region comes from their account.
 */
export const batchRegisterWbesEntities = async (entries, region = null) => {
  return apiFetch('/users/wbes-entities/batch', {
    method: 'POST',
    body: region ? { entries, region } : { entries },
  });
};

/** Remove an acronym. Refused with 409 if anything references it. */
export const deleteWbesEntity = async (acronym) => {
  return apiFetch(`/users/wbes-entities/${encodeURIComponent(acronym)}/delete`, { method: 'POST' });
};

/** Freeze or unfreeze an acronym. */
export const setWbesEntityBlocked = async (acronym, blocked, reason = '') => {
  return apiFetch(`/users/wbes-entities/${encodeURIComponent(acronym)}/block`, {
    method: 'POST',
    body: { blocked, reason },
  });
};

/**
 * Correct a mis-imported acronym's classification. `changes` may carry
 * utility_type, generator_type and/or name; the server re-derives the working
 * energy_category from the type.
 */
export const updateWbesEntity = async (acronym, changes) => {
  return apiFetch(`/users/wbes-entities/${encodeURIComponent(acronym)}/update`, {
    method: 'POST',
    body: changes,
  });
};

// Load the national register from an uploaded .xlsx — national administrator
// only. Pass a FormData carrying the file under "file". Each row lands in the
// region its own Region column names.
export const bulkUploadWbesEntities = async (formData) => {
  return uploadForm('/users/wbes-entities/bulk', formData);
};

export const getUserAssignments = async (username) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/assignments`);
};

export const createUserAssignment = async (username, wbes_acronym, from_date, to_date = null) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/assignments`, {
    method: 'POST',
    body: { wbes_acronym, from_date, to_date }
  });
};

export const updateUserAssignment = async (id, from_date, to_date = null) => {
  return apiFetch(`/users/assignments/${id}/update`, {
    method: 'POST',
    body: { from_date, to_date }
  });
};

export const getTransferRequests = async () => {
  return apiFetch('/users/transfer-requests');
};

export const createTransferRequest = async (wbes_acronym, to_username, effective_date, requested_by) => {
  return apiFetch('/users/transfer-requests', {
    method: 'POST',
    body: { wbes_acronym, to_username, effective_date, requested_by }
  });
};

export const processTransferRequest = async (id, status) => {
  return apiFetch(`/users/transfer-requests/${id}/process`, {
    method: 'POST',
    body: { status }
  });
};

export const getQcaAssociation = async (username) => {
  return apiFetch(`/users/${encodeURIComponent(username)}/qca-association`);
};

export const getQcas = async () => {
  return apiFetch('/users/qcas');
};

/** The QCA Status page: every QCA in the region with the plants under it. */
export const getQcaStatus = async () => {
  return apiFetch('/users/qca-status');
};

