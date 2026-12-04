/**
 * utils/cookies.js — Read and write the two cookies the portal uses.
 *
 *   nrldc_session  the signed session token. HttpOnly, so page scripts — and
 *                  anything injected into the page — cannot read it. A browser
 *                  session cookie (no expiry), so closing the browser ends it.
 *   nrldc_device   proof that this browser passed an OTP recently. HttpOnly,
 *                  scoped to /api/auth, and kept for the trust window.
 *
 * Both are SameSite=Strict, so no other site can make the browser send them,
 * and Secure once the deployment is reached over HTTPS (BEHIND_TLS=true).
 * Small enough that a dependency for it is not worth having.
 */

const SESSION_COOKIE = 'nrldc_session';
const DEVICE_COOKIE = 'nrldc_device';

const SECURE = process.env.BEHIND_TLS === 'true';

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function serialize(name, value, { path = '/', maxAgeSeconds = null } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, 'HttpOnly', 'SameSite=Strict'];
  if (SECURE) parts.push('Secure');
  if (maxAgeSeconds !== null) parts.push(`Max-Age=${maxAgeSeconds}`);
  return parts.join('; ');
}

function appendCookie(res, cookie) {
  const existing = res.getHeader('Set-Cookie');
  const list = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
  res.setHeader('Set-Cookie', [...list, cookie]);
}

const setSessionCookie = (res, token) => appendCookie(res, serialize(SESSION_COOKIE, token));
const clearSessionCookie = (res) => appendCookie(res, serialize(SESSION_COOKIE, '', { maxAgeSeconds: 0 }));

const setDeviceCookie = (res, token, days) =>
  appendCookie(res, serialize(DEVICE_COOKIE, token, { path: '/api/auth', maxAgeSeconds: Math.round(days * 86400) }));
const clearDeviceCookie = (res) =>
  appendCookie(res, serialize(DEVICE_COOKIE, '', { path: '/api/auth', maxAgeSeconds: 0 }));

const readSessionCookie = (req) => readCookie(req, SESSION_COOKIE);
const readDeviceCookie = (req) => readCookie(req, DEVICE_COOKIE);

module.exports = {
  setSessionCookie, clearSessionCookie, readSessionCookie,
  setDeviceCookie, clearDeviceCookie, readDeviceCookie,
};
