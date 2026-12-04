/**
 * index.js — NRLDC Express Server entry point
 * Port: 8102 (proxied from Vite frontend at /api)
 */

require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { apiLimiter, authLimiter } = require('./middleware/rateLimit');
const { requestContext } = require('./utils/requestContext');
const { refresh: refreshRegions } = require('./utils/regionRegistry');
const pool = require('./db');
const { requireAuth, requireAdmin, requireSuperAdmin } = require('./middleware/auth');
const { checkSchema, reportSchemaProblem } = require('./schemaCheck');
const { originalFilename } = require('./utils/filenames');
const { canDownloadUpload } = require('./auth/fileAccess');
const { sweepOrphanUploads } = require('./utils/uploadSweep');

const authRoutes          = require('./routes/auth');
const usersRoutes         = require('./routes/users');
const discrepanciesRoutes = require('./routes/discrepancies');
const outagesRoutes       = require('./routes/outages');
const cycleDataRoutes     = require('./routes/cycleData');
const configRoutes        = require('./routes/config');
const logsRoutes          = require('./routes/logs');
const regionsRoutes       = require('./routes/regions');
const simulationRoutes    = require('./routes/simulation');

const app = express();
const PORT = process.env.PORT || 8102;

// Behind a reverse proxy (nginx, a load balancer) Express needs to be told how
// many hops to trust before req.ip is meaningful. 0 means "no proxy".
app.set('trust proxy', parseInt(process.env.TRUST_PROXY_HOPS || '1'));

// Middleware
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// In production the API and the app are served from the same origin, so no
// cross-origin requests happen at all. In development Vite runs on its own
// port, so those origins have to be allowed. Set CORS_ORIGINS (comma
// separated) to serve the frontend from somewhere else.
const corsOrigins = (process.env.CORS_ORIGINS || '')
  .split(',').map(o => o.trim()).filter(Boolean);
const devOrigins = ['http://localhost:5173', 'http://localhost:5174', 'http://localhost:5175'];
const allowedOrigins = corsOrigins.length > 0 ? corsOrigins : (IS_PRODUCTION ? [] : devOrigins);

// Is this deployment actually reached over HTTPS? Being in production mode is
// not the same question: the app runs in production mode over plain HTTP on a
// developer's machine and, until TLS is terminated in front of it, on the
// server too.
//
// It matters because HSTS and upgrade-insecure-requests are not inert over
// HTTP — they are sticky instructions to never speak HTTP to this host again.
// Chrome hard-codes an exemption for localhost and ignores them; Safari does
// not, so it upgrades http://localhost:PORT to https://, finds nothing
// listening, and the app never loads. Worse, HSTS is stored per host and
// ignores the port, so one such response makes Safari refuse *every* plain
// HTTP localhost project on that machine until its HSTS entry is cleared.
//
// Set BEHIND_TLS=true once TLS is terminated in front of this process.
const BEHIND_TLS = process.env.BEHIND_TLS === 'true';

app.use(helmet({
  // The built frontend is plain static assets served from this origin; the
  // default CSP would block its own stylesheet and Google Fonts.
  //
  // No 'unsafe-inline' anywhere (VAPT finding 9). The build emits no inline
  // scripts or <style> blocks, and React applies `style` props through the
  // CSSOM, which CSP does not govern. The same policy is also written into the
  // built index.html (see vite.config.js), because in production the page
  // itself may be served by the reverse proxy rather than by this process.
  contentSecurityPolicy: IS_PRODUCTION ? {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:'],
      scriptSrc: ["'self'"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      // helmet sets this by default. Asking a browser to upgrade requests to
      // a scheme this deployment does not answer on just breaks it.
      upgradeInsecureRequests: BEHIND_TLS ? [] : null,
    },
  } : false,
  hsts: IS_PRODUCTION && BEHIND_TLS,
  // helmet sends "X-XSS-Protection: 0". Current browsers ignore the header
  // either way, but the security audit (VAPT finding 4) asks for the filter on.
  xXssFilter: false,
  // Agrees with frame-ancestors 'none' for browsers that only read this one.
  frameguard: { action: 'deny' },
}));

app.use((req, res, next) => {
  res.setHeader('X-XSS-Protection', '1; mode=block');
  // Nothing the portal does needs these; saying so stops an injected script
  // from asking for them (VAPT finding 7).
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  next();
});

// ─── HTTP methods ───────────────────────────────────────────────────────────
// GET, HEAD and POST only (VAPT finding 5). Every change the API makes —
// edits and deletions included — is a POST to a path that names the action
// (…/update, …/delete, …/process), so nothing needs PATCH, PUT or DELETE.
// Everything else is refused here with a plain JSON 405 rather than reaching a
// route or Express's automatic OPTIONS reply, which advertised what each path
// accepts. OPTIONS stays allowed only when a cross-origin frontend is
// configured, because CORS preflights need it; in production nothing is
// cross-origin.
const ALLOWED_METHODS = ['GET', 'HEAD', 'POST'];
if (allowedOrigins.length > 0) ALLOWED_METHODS.push('OPTIONS');

app.use((req, res, next) => {
  if (ALLOWED_METHODS.includes(req.method)) return next();
  res.setHeader('Allow', ALLOWED_METHODS.join(', '));
  return res.status(405).json({ error: 'Method not allowed.' });
});

app.use(cors({
  origin: allowedOrigins.length > 0 ? allowedOrigins : false,
  methods: ['GET', 'HEAD', 'POST'],
  credentials: allowedOrigins.length > 0,
}));

// ─── Cross-site request forgery ─────────────────────────────────────────────
// The session is a cookie, so a page on another site could try to make the
// browser POST to the API with it. SameSite=Strict already stops the cookie
// travelling with such a request; this is the second lock. Every POST from the
// app carries X-Requested-With, which a cross-site form cannot set and a
// cross-site script cannot set without a CORS preflight this server refuses.
app.use('/api', (req, res, next) => {
  if (req.method !== 'POST' || req.get('x-requested-with') === 'XMLHttpRequest') return next();
  return res.status(403).json({ error: 'This request was refused. Please reload the page and try again.' });
});

app.use(express.json({ limit: '1mb' }));

// Query parameters are single values. A repeated or bracketed one
// (?status=a&status=b, ?status[]=a, ?status[x]=a) arrives as an array or
// object, which routes do not expect and which ended in a 500. Keep the last
// plain value of an array and drop anything nested.
app.use('/api', (req, res, next) => {
  for (const [key, value] of Object.entries(req.query || {})) {
    if (Array.isArray(value)) {
      const last = value[value.length - 1];
      if (typeof last === 'string') req.query[key] = last;
      else delete req.query[key];
    } else if (value !== null && typeof value === 'object') {
      delete req.query[key];
    }
  }
  // Dates go into SQL as dates and paging into LIMIT/OFFSET; a malformed one
  // is answered here, not discovered by the database as a 500.
  for (const [key, value] of Object.entries(req.query)) {
    if (value === '') continue;
    if (/date$/i.test(key) && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return res.status(400).json({ error: 'Dates must be in YYYY-MM-DD form.' });
    }
    if ((key === 'page' || key === 'limit') && !/^\d{1,6}$/.test(value)) delete req.query[key];
  }
  next();
});
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// A body that is not valid JSON is the caller's mistake, not ours. Without
// this the parser's SyntaxError fell through to the global handler and became
// a 500 — which says "the server broke" to whoever is watching the error rate,
// and is trivially triggerable by anyone who can reach the API.
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'The request body is not valid JSON.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That request is too large.' });
  }
  return next(err);
});

// ─── Which backend served this? ─────────────────────────────────────────────
// Behind a load balancer, a response is anonymous: nothing in it says which
// node produced it, so an uneven distribution, a single sick node, or a
// session that breaks when the client is moved are all invisible. Setting
// EXPOSE_NODE_ID=true stamps every response with the node's hostname and pid,
// so any request can be attributed during a load test or an incident.
//
// It is off by default: the security audit (VAPT finding 8) read the server's
// hostname out of this header, and a hostname is exactly the kind of detail
// that helps an outsider aim. Requests from this machine itself still get the
// full identity from /api/health.
const os = require('os');
const NODE_ID = `${os.hostname()}/${process.pid}`;
const EXPOSE_NODE_ID = process.env.EXPOSE_NODE_ID === 'true';

if (EXPOSE_NODE_ID) {
  app.use((req, res, next) => {
    res.setHeader('X-Served-By', NODE_ID);
    next();
  });
}

/** Is the caller on this machine? req.ip already accounts for TRUST_PROXY_HOPS. */
function isLocalCaller(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip);
}

// API responses are per-user data; no browser or proxy should keep a copy.
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Health first: uptime monitors poll it and must never be throttled. It is
// also the load test's probe, so it reports enough to tell the nodes apart
// and to show what the proxy in front is passing through.
app.get('/api/health', async (req, res) => {
  // Outsiders learn whether it is up, and nothing about what it runs on.
  if (!EXPOSE_NODE_ID && !isLocalCaller(req)) {
    try {
      await pool.query('SELECT 1');
      return res.json({ status: 'ok' });
    } catch {
      return res.status(503).json({ status: 'error' });
    }
  }

  const identity = {
    node: NODE_ID,
    host: os.hostname(),
    pid: process.pid,
    uptimeSeconds: Math.round(process.uptime()),
    // What the app believes the caller's address is, and what the proxy said.
    // If these disagree, TRUST_PROXY_HOPS is wrong and the rate limiter is
    // throttling the proxy rather than the client.
    clientIp: req.ip,
    forwardedFor: req.get('x-forwarded-for') || null,
    trustProxyHops: parseInt(process.env.TRUST_PROXY_HOPS || '1'),
    // Whether *this process* has the production hardening on. Already
    // observable from the CSP and HSTS headers, and it lets the readiness
    // check report on the running server rather than on its own shell.
    production: IS_PRODUCTION,
  };
  try {
    const started = Date.now();
    await pool.query('SELECT 1');
    res.json({
      status: 'ok',
      db: 'connected',
      dbLatencyMs: Date.now() - started,
      ...identity,
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({ status: 'error', db: 'disconnected', error: 'database unreachable', ...identity });
  }
});

// Login and password recovery are throttled hard; everything else is keyed
// on the signed-in user, so one busy dashboard cannot lock out a colleague.
app.use('/api/auth', authLimiter);
app.use('/api', apiLimiter);

// ─── Secure file downloads ───────────────────────────────────────────────────
// Filenames are reduced to their basename and the resolved path is verified to
// stay inside the upload directory, so "../" traversal cannot escape it. The
// caller must also be able to see a record that lists the file
// (auth/fileAccess.js); otherwise the answer is the same 404 a missing file
// gets, so a guessed name confirms nothing.
const fs = require('fs');
const uploadDir = path.join(__dirname, 'upload');

async function sendUpload(req, res, next) {
  const safeName = path.basename(String(req.params.filename || ''));
  if (!safeName || safeName === '.' || safeName === '..') {
    return res.status(400).json({ error: 'Invalid filename.' });
  }

  const filePath = path.resolve(uploadDir, safeName);
  if (filePath !== path.join(uploadDir, safeName) || !filePath.startsWith(uploadDir + path.sep)) {
    return res.status(400).json({ error: 'Invalid filename.' });
  }
  try {
    if (!fs.existsSync(filePath) || !(await canDownloadUpload(req, safeName))) {
      return res.status(404).json({ error: 'File not found.' });
    }
  } catch (err) {
    return next(err);
  }

  // Hand back the name the uploader chose, not the stored unique one.
  res.download(filePath, originalFilename(safeName));
}

app.get('/api/upload/:filename', requireAuth, sendUpload);
app.get('/api/uploads/:filename', requireAuth, sendUpload);

// Routes
// Only /api/auth/logout and /session need an identity; the rest (login, verify-otp,
// forgot-password) must stay reachable to signed-out users.
// Carries the caller's region for the rest of the request, so log entries can
// be attributed without every writer being handed it. Annotation only —
// authorisation always reads req.auth. See utils/requestContext.js.
app.use('/api', requestContext);

app.use('/api/auth/logout',   requireAuth);
app.use('/api/auth/session',  requireAuth);
app.use('/api/auth',          authRoutes);                       // public (rate-limited)
app.use('/api/users',         requireAuth, usersRoutes);
app.use('/api/discrepancies', requireAuth, discrepanciesRoutes);
app.use('/api/outages',       requireAuth, outagesRoutes);
app.use('/api/cycle-data',    requireAuth, cycleDataRoutes);
app.use('/api/config',        requireAuth, configRoutes);
app.use('/api/logs',          requireAuth, requireAdmin, logsRoutes);
app.use('/api/regions',       requireAuth, regionsRoutes);   // national level only
app.use('/api/simulation',    requireAuth, requireSuperAdmin, simulationRoutes);   // national level only

// ─── Serving the built frontend ─────────────────────────────────────────────
// In production this process serves the app as well as the API, from one
// origin and one port — no Vite, no CORS, nothing else to deploy. Build it
// with `npm run build` in the project root first.
const distDir = path.join(__dirname, '..', 'dist');
const hasBuild = fs.existsSync(path.join(distDir, 'index.html'));

if (hasBuild) {
  // Hashed asset filenames can be cached hard; index.html must not be, or
  // browsers keep loading the previous release after a deploy.
  app.use(express.static(distDir, {
    index: false,
    maxAge: '1y',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  }));
}

// Anything unmatched under /api is a genuine 404.
app.use('/api', (req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found.` });
});

if (hasBuild) {
  // The app has no router, but a refresh on any path should still load it.
  // index.html must always be revalidated, or browsers keep serving the
  // previous release's asset references after a deploy.
  app.get('*', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else {
  app.use((req, res) => {
    res.status(404).json({
      error: 'No frontend build found. Run "npm run build" in the project root, or use the Vite dev server.',
    });
  });
}

// Global error handler. Express recognises an error handler by its four-argument
// arity, so `_next` must be declared even though it is not called.
app.use((err, req, res, _next) => {
  console.error('[SERVER ERROR]', err);
  res.status(500).json({ error: 'Internal server error.' });
});

/**
 * Top up any setting that has no row yet.
 *
 * Settings are keyed on (key, region): the SMTP ones live under the reserved
 * GLOBAL region because one mail account serves everybody, and the rest belong
 * to each region separately. This used to insert with ON CONFLICT (key), which
 * stopped matching an index the moment the key widened — and because the error
 * was logged rather than thrown, nothing said so.
 */
async function ensureDefaultConfig() {
  const globalDefaults = {
    smtpHost: process.env.SMTP_HOST || 'smtp-relay.brevo.com',
    smtpPort: process.env.SMTP_PORT || '587',
    smtpSecure: process.env.SMTP_SECURE || 'false',
    smtpUser: process.env.SMTP_USER || '',
    smtpPass: process.env.SMTP_PASS || '',
    smtpFrom: process.env.SMTP_FROM || 'NRLDC Schedule Portal <noreply@example.invalid>',
    // Password-recovery abuse throttle (national policy). See utils/resetAbuse.js.
    resetAbuseEnabled: 'true',
    resetAbuseThreshold: '5',
    resetAbuseBlockHours: '24',
  };
  const regionalDefaults = {
    maxDays: '5',
    lockoutAttempts: '3',
    // How long a failed-attempt lockout lasts before it lifts on its own. See
    // auth/lockout.js — a deliberate admin lock ignores this and stays put.
    lockoutMinutes: '60',
    // Which WBES types may self-register in this region. Everything but
    // EMBEDDED_IN_STATE by default — renewable regional entities (RENEWABLE)
    // register alongside conventional ones, and QCA coordinating agencies
    // register as QCA accounts; a region widens or narrows it in System
    // Parameters. See utils/wbesTypes.js (DEFAULT_SIGNUP_TYPES).
    signupUtilityTypes: 'ISGS,REGIONAL_ENTITY,RENEWABLE,TRADER,PARENT_STATE,QCA',
  };

  try {
    for (const [key, value] of Object.entries(globalDefaults)) {
      await pool.query(
        `INSERT INTO config (key, region, value) VALUES ($1, 'GLOBAL', $2)
         ON CONFLICT (key, region) DO NOTHING`, [key, value]
      );
    }
    // Every region gets its own row, including any created after this ran last.
    for (const [key, value] of Object.entries(regionalDefaults)) {
      await pool.query(
        `INSERT INTO config (key, region, value)
         SELECT $1, r.acronym, $2 FROM regions r
         ON CONFLICT (key, region) DO NOTHING`, [key, value]
      );
    }
    // Renewable regional entities used to be admitted implicitly, as part of
    // REGIONAL_ENTITY. Now that RENEWABLE is a signup type of its own, grandfather
    // any existing row so those plants keep registering exactly as before. Idempotent.
    await pool.query(
      `UPDATE config SET value = value || ',RENEWABLE'
        WHERE key = 'signupUtilityTypes'
          AND value LIKE '%REGIONAL_ENTITY%'
          AND value NOT LIKE '%RENEWABLE%'`
    );
    // QCA became a signup type of its own (a QCA-classified acronym registers as
    // a QCA account). Grandfather any existing row so QCAs can self-register
    // without an admin having to re-open System Parameters. Idempotent.
    await pool.query(
      `UPDATE config SET value = value || ',QCA'
        WHERE key = 'signupUtilityTypes'
          AND value NOT LIKE '%QCA%'`
    );
    console.log('[CONFIG] Default system and SMTP parameters verified in DB.');
  } catch (err) {
    console.error('[CONFIG ERROR] Failed to ensure default configs:', err.message);
  }
}
let server;

/**
 * Verify the database schema, then start listening.
 *
 * Starting against an out-of-date schema produced an opaque 500 on every
 * authenticated request; failing here instead says exactly what to run.
 */
async function start() {
  try {
    const result = await checkSchema();
    if (!result.ok) {
      reportSchemaProblem(result);
      process.exit(1);
    }
  } catch (err) {
    console.error('');
    console.error('  Could not reach the database to verify the schema.');
    console.error(`  ${err.message}`);
    console.error('');
    console.error('  Check that PostgreSQL is running and that server/.env is correct.');
    console.error('');
    process.exit(1);
  }

  await ensureDefaultConfig();
  // The region list is consulted on nearly every request. The foreign keys are
  // what enforce it; this is the cache that validation and menus read.
  await refreshRegions();

  // Sweep abandoned uploads (files written but never attached to a saved
  // record) once a day, plus once shortly after startup. The grace period keeps
  // a file that is mid-filing safe; see utils/uploadSweep.js. Best-effort, and
  // unref'd so it never holds the process open during shutdown.
  const UPLOAD_SWEEP_DIR = path.join(__dirname, 'upload');
  const UPLOAD_GRACE_DAYS = parseInt(process.env.UPLOAD_GRACE_DAYS || '5', 10);
  const runSweep = () => sweepOrphanUploads(pool, UPLOAD_SWEEP_DIR, UPLOAD_GRACE_DAYS);
  setTimeout(runSweep, 60 * 1000).unref();
  setInterval(runSweep, 24 * 60 * 60 * 1000).unref();

  server = app.listen(PORT, () => {
    console.log('');
    console.log('  NRLDC Schedule Discrepancy Portal — backend');
    console.log(`  mode        : ${IS_PRODUCTION ? 'production' : 'development'}`);
    console.log(`  transport   : ${BEHIND_TLS ? 'behind TLS (HSTS on)' : 'plain HTTP (HSTS off)'}`);
    console.log(`  listening   : http://localhost:${PORT}`);
    console.log(`  database    : ${process.env.PGHOST}:${process.env.PGPORT}/${process.env.PGDATABASE}`);
    console.log(`  frontend    : ${hasBuild ? `served from ${path.relative(process.cwd(), distDir)}` : 'not built (use the Vite dev server)'}`);
    if (!IS_PRODUCTION && allowedOrigins.length) {
      console.log(`  cors origins: ${allowedOrigins.join(', ')}`);
    }
    console.log('');
  });
}

start();

/**
 * Shut down cleanly: stop accepting connections, let in-flight requests
 * finish, then close the database pool. Without this a restart can cut a
 * request off mid-write and leaves pool connections for Postgres to reap.
 */
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[SERVER] ${signal} received — finishing in-flight requests...`);

  if (!server) {          // signalled before the listener was created
    process.exit(0);
  }

  const forceExit = setTimeout(() => {
    console.error('[SERVER] Shutdown timed out after 10s — exiting anyway.');
    process.exit(1);
  }, 10000);
  forceExit.unref();

  server.close(async () => {
    try {
      await pool.end();
      console.log('[SERVER] Database pool closed. Goodbye.');
    } catch (err) {
      console.error('[SERVER] Error closing the pool:', err.message);
    }
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  console.error('[SERVER] Unhandled promise rejection:', reason);
});

// An uncaught synchronous throw leaves the process in an undefined state: its
// event loop may still be running, but any invariant could now be broken, so
// the only safe response is to log and exit rather than serve corrupt state. A
// process supervisor (systemd Restart=always, or pm2) then brings a clean
// process straight back — see the sample unit in deploy/nrldc-portal.service
// and DEPLOYMENT.md §8. Without a supervisor the portal stays down here, which
// is exactly why one is required in production.
process.on('uncaughtException', (err) => {
  console.error('[SERVER] Uncaught exception — exiting for a clean restart:', err);
  process.exit(1);
});

module.exports = app;
