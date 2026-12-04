/**
 * auth/captcha.js — The check on the public forms a script would hammer:
 * sign-in, registration and both password-recovery routes.
 *
 * Two parts, both generated and verified here — no third-party service is
 * called from the operational network and nothing in the CSP is loosened:
 *
 *   1. A picture of six characters the person types back. It is a PNG drawn
 *      by auth/captchaImage.js from its own stroke font, warped, crowded and
 *      crossed with lines in the letters' own colours, so there is no vector
 *      structure to parse (the old svg-captcha had one) and plain OCR fails.
 *
 *   2. A proof of work, the scheme the open-source ALTCHA project uses: the
 *      server picks a secret number n up to CAPTCHA_POW_MAX and sends
 *      SHA-256(salt + n) and the salt; the browser finds n by trying every
 *      number. That takes a browser about a second, unseen, while the person
 *      is typing — but every single attempt costs it, so a script that has
 *      learned to read the picture still pays for each guess.
 *
 * Each challenge is single use and lasts five minutes. Only hashes are stored
 * — of the id, the answer and the proof — in the database, so every process
 * behind the load balancer can check them.
 *
 * CAPTCHA=off disables the check, for a load test against a staging server
 * only; ./nrldc.sh harden reports it.
 */

const crypto = require('crypto');
const pool = require('../db');
const { generateCaptcha } = require('./captchaImage');

const TTL_MS = 5 * 60 * 1000;
const ENABLED = process.env.CAPTCHA !== 'off';
// Average work is half of this. 100 000 is about a second in a browser on an
// ordinary office PC; raise it to make each attempt dearer.
const POW_MAX = Math.max(1000, parseInt(process.env.CAPTCHA_POW_MAX || '100000'));

const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
/** Answers are compared without case or spaces. */
const normalise = (answer) => String(answer || '').replace(/\s+/g, '').toUpperCase();

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

async function issueCaptcha() {
  if (!ENABLED) return { enabled: false };
  const { text, png } = generateCaptcha();
  const id = crypto.randomBytes(18).toString('base64url');
  const powSalt = crypto.randomBytes(12).toString('hex');
  const powNumber = crypto.randomInt(0, POW_MAX + 1);
  const powHash = sha256(powSalt + powNumber);
  await pool.query(
    `INSERT INTO captchas (id_hash, answer_hash, pow_salt, pow_hash, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + ($5 || ' milliseconds')::interval)`,
    [sha256(id), sha256(normalise(text)), powSalt, powHash, String(TTL_MS)]
  );
  return {
    enabled: true,
    captchaId: id,
    image: `data:image/png;base64,${png.toString('base64')}`,
    pow: { algorithm: 'SHA-256', salt: powSalt, challenge: powHash, max: POW_MAX },
  };
}

/**
 * Middleware: the request must carry a fresh captchaId, the right characters,
 * and the solved proof of work. The challenge is burned whatever the outcome.
 */
function requireCaptcha(req, res, next) {
  if (!ENABLED) return next();
  const { captchaId, captcha, pow } = req.body || {};
  const refuse = (error) => {
    res.locals.authFailed = true;
    return res.status(400).json({ success: false, captchaFailed: true, error });
  };
  if (!captchaId || !captcha) return refuse('Please type the characters shown in the picture.');

  pool.query(
    `DELETE FROM captchas WHERE id_hash = $1 AND expires_at > NOW()
     RETURNING answer_hash, pow_salt, pow_hash`,
    [sha256(captchaId)]
  ).then((result) => {
    const row = result.rows[0];
    if (!row) return refuse('That picture has expired. Please type the characters in the new one.');

    const powOk = /^\d{1,10}$/.test(String(pow ?? ''))
      && safeEqual(row.pow_hash, sha256(row.pow_salt + String(Number(pow))));
    if (!powOk) return refuse('This browser could not complete the check. Please try again with the new picture.');

    if (!safeEqual(row.answer_hash, sha256(normalise(captcha)))) {
      return refuse('The characters did not match the picture. Please try the new one.');
    }
    return next();
  }).catch(next);
}

async function pruneCaptchas() {
  await pool.query('DELETE FROM captchas WHERE expires_at < NOW()');
}

module.exports = { issueCaptcha, requireCaptcha, pruneCaptchas, CAPTCHA_ENABLED: ENABLED };
