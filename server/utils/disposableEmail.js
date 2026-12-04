/**
 * utils/disposableEmail.js — Refuse throwaway email addresses.
 *
 * Every account's email receives its login codes and password resets, so an
 * address that stops existing in an hour is no address at all. The security
 * audit (VAPT finding 11) registered with one and was let through.
 *
 * No list of these services is ever complete — new ones appear weekly — so
 * this catches the well-known ones, and BLOCKED_EMAIL_DOMAINS in server/.env
 * (comma separated) adds more without a code change. Administrators still
 * approve every registration, which is the real backstop.
 */

const DISPOSABLE_DOMAINS = new Set([
  // Seen in the audit
  'blobapps.com', 'art2mart.com',
  // Widely used throwaway services
  '10minutemail.com', '10minutemail.net', '10minutemail.co.uk', '10minemail.com', '20minutemail.com',
  '33mail.com', 'anonaddy.me', 'anonbox.net', 'anonymbox.com', 'binkmail.com', 'bobmail.info',
  'burnermail.io', 'byom.de', 'chacuo.net', 'clrmail.com', 'cock.li', 'cuvox.de', 'dayrep.com',
  'deadaddress.com', 'despam.it', 'discard.email', 'discardmail.com', 'discardmail.de',
  'disposableaddress.com', 'disposablemail.com', 'dispostable.com', 'dodgit.com', 'dropmail.me',
  'e4ward.com', 'einrot.com', 'email-fake.com', 'emailfake.com', 'emailondeck.com', 'emailsensei.com',
  'emailtemporanea.com', 'emailtemporanea.net', 'emailtemporar.ro', 'emailtemporario.com.br',
  'emailwarden.com', 'emltmp.com', 'emlhub.com', 'emlpro.com', 'ezztt.com', 'fakeinbox.com',
  'fakemail.net', 'fakemailgenerator.com', 'fastacura.com', 'filzmail.com', 'fleckens.hu',
  'getairmail.com', 'getnada.com', 'gishpuppy.com', 'guerrillamail.biz', 'guerrillamail.com',
  'guerrillamail.de', 'guerrillamail.info', 'guerrillamail.net', 'guerrillamail.org',
  'guerrillamailblock.com', 'gustr.com', 'harakirimail.com', 'hide.biz.st', 'hidemail.de',
  'hmamail.com', 'hulapla.de', 'inboxbear.com', 'inboxkitten.com', 'incognitomail.com',
  'incognitomail.org', 'jetable.com', 'jetable.net', 'jetable.org', 'jourrapide.com', 'kasmail.com',
  'killmail.com', 'kurzepost.de', 'laste.ml', 'lroid.com', 'mail-temp.com', 'mail.tm', 'mail7.io',
  'mailcatch.com', 'maildrop.cc', 'maildu.de', 'maileater.com', 'mailexpire.com', 'mailforspam.com',
  'mailfreeonline.com', 'mailinator.com', 'mailinator.net', 'mailinator.org', 'mailinator2.com',
  'mailmetrash.com', 'mailmoat.com', 'mailnesia.com', 'mailnull.com', 'mailpoof.com', 'mailsac.com',
  'mailshell.com', 'mailtemp.info', 'mailtothis.com', 'meltmail.com', 'mintemail.com', 'mohmal.com',
  'moakt.cc', 'moakt.co', 'moakt.com', 'moakt.ws', 'mt2015.com', 'mvrht.com', 'mytemp.email',
  'mytrashmail.com', 'nada.email', 'nomail.xl.cx', 'nowmymail.com', 'nwytg.net', 'objectmail.com',
  'one-time.email', 'oneoffemail.com', 'onewaymail.com', 'owlymail.com', 'pokemail.net',
  'proxymail.eu', 'rcpt.at', 'rhyta.com', 'rmqkr.net', 'rootfest.net', 'safetymail.info',
  'secure-mail.biz', 'sharklasers.com', 'shitmail.me', 'shortmail.net', 'slaskpost.se',
  'sofimail.com', 'spam4.me', 'spamavert.com', 'spambog.com', 'spambog.de', 'spambox.us',
  'spamcero.com', 'spamex.com', 'spamfree24.org', 'spamgourmet.com', 'spamhole.com', 'spaml.com',
  'spammotel.com', 'spamspot.com', 'spamthis.co.uk', 'superrito.com', 'suremail.info', 'teleworm.us',
  'temp-mail.io', 'temp-mail.org', 'temp-mail.ru', 'tempail.com', 'tempe-mail.com', 'tempinbox.com',
  'tempmail.com', 'tempmail.de', 'tempmail.dev', 'tempmail.net', 'tempmail.plus', 'tempmailaddress.com',
  'tempmailer.com', 'tempmailo.com', 'tempmail.us.com', 'tempomail.fr', 'temporarily.de',
  'temporaryemail.net', 'temporaryinbox.com', 'tempr.email', 'tempsky.com', 'thankyou2010.com',
  'thisisnotmyrealemail.com', 'throwam.com', 'throwawayemailaddress.com', 'throwawaymail.com',
  'tmail.ws', 'tmailinator.com', 'tmpbox.net', 'tmpmail.net', 'tmpmail.org', 'tmpeml.com',
  'trash-mail.com', 'trash-mail.de', 'trashmail.at', 'trashmail.com', 'trashmail.de', 'trashmail.io',
  'trashmail.me', 'trashmail.net', 'trashmail.org', 'trashmail.ws', 'trashmailer.com', 'trbvm.com',
  'twzhhq.com', 'uroid.com', 'vomoto.com', 'wegwerfemail.de', 'wegwerfmail.de', 'wegwerfmail.net',
  'wegwerfmail.org', 'wh4f.org', 'yepmail.net', 'yopmail.com', 'yopmail.fr', 'yopmail.net',
  'zetmail.com', 'zippymail.info', 'zoemail.org',
]);

function extraDomains() {
  return (process.env.BLOCKED_EMAIL_DOMAINS || '')
    .split(',').map(d => d.trim().toLowerCase()).filter(Boolean);
}

/** True when the address belongs to a known throwaway service, or a subdomain of one. */
function isDisposableEmail(email) {
  if (typeof email !== 'string') return false;
  const at = email.lastIndexOf('@');
  if (at < 0) return false;
  const domain = email.slice(at + 1).trim().toLowerCase().replace(/\.$/, '');
  if (!domain) return false;

  const extra = extraDomains();
  const parts = domain.split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const candidate = parts.slice(i).join('.');
    if (DISPOSABLE_DOMAINS.has(candidate) || extra.includes(candidate)) return true;
  }
  return false;
}

/** An error message for the first disposable address among these, or null. */
function disposableEmailError(...emails) {
  const bad = emails.find(e => e && isDisposableEmail(e));
  return bad
    ? `"${String(bad).trim()}" is a temporary or disposable email address. Please use a permanent work email.`
    : null;
}

module.exports = { isDisposableEmail, disposableEmailError };
