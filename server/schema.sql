-- NRLDC Schedule Discrepancy Portal — PostgreSQL Schema
-- Run this file to create all tables (idempotent)

-- Users table (roles: ADMIN or USER only)
-- ─── Regions ────────────────────────────────────────────────────────────────
-- The load despatch centres this deployment serves. A region is created by the
-- national administrator and is the organisational namespace everything else
-- hangs off.
--
-- The acronym is the primary key rather than a surrogate integer. It is a
-- natural key that is already the namespace users are named in
-- (<name>@<acronym>), it already appears as a VARCHAR in five tables, and using
-- it means existing rows need no renumbering — an integer id would have meant
-- rewriting every region column in the database for no gain in meaning.
CREATE TABLE IF NOT EXISTS regions (
  acronym VARCHAR(10) PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Suspended')),
  created_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The five Indian RLDCs plus the national NLDC, so an existing deployment keeps
-- working unchanged. NLDC is the registration home for nationally-scoped
-- entities such as inter-state traders; their trades are still corrected at the
-- RLDCs through the inter-regional consent workflow (see utils/trade.js), so
-- NLDC never becomes the resolving region. Further regions are created through
-- the portal, not here.
INSERT INTO regions (acronym, name) VALUES
  ('NRLDC',  'Northern Regional Load Despatch Centre'),
  ('ERLDC',  'Eastern Regional Load Despatch Centre'),
  ('WRLDC',  'Western Regional Load Despatch Centre'),
  ('SRLDC',  'Southern Regional Load Despatch Centre'),
  ('NERLDC', 'North Eastern Regional Load Despatch Centre'),
  ('NLDC',   'National Load Despatch Centre')
ON CONFLICT (acronym) DO NOTHING;

CREATE TABLE IF NOT EXISTS wbes_entities (
  wbes_acronym VARCHAR(50) PRIMARY KEY,
  -- The region that despatches this plant. Acronyms are unique nationally, so
  -- this decides which admin administers it, not which name it may hold.
  region VARCHAR(10) NOT NULL DEFAULT 'NRLDC' REFERENCES regions(acronym) ON UPDATE CASCADE,
  name VARCHAR(200) NOT NULL,
  -- A plant's energy category is a property of the plant itself, not of
  -- whichever user currently holds the acronym. QCA management is permitted
  -- for RE plants only, so this column is what that rule is enforced against.
  energy_category VARCHAR(20) NOT NULL DEFAULT 'RE' CHECK (energy_category IN ('ISGS', 'RE', 'States', 'Traders')),
  -- A blocked acronym is frozen rather than removed. Deleting one that anything
  -- references would cascade away assignment history and detach filed
  -- discrepancies, so an acronym that turns out to be unwanted but is already in
  -- use is blocked instead: nobody may claim it, and whoever holds it may no
  -- longer file against it. Past records keep naming it. Reversible.
  blocked BOOLEAN NOT NULL DEFAULT FALSE,
  blocked_reason TEXT NOT NULL DEFAULT '',
  blocked_by VARCHAR(100),
  blocked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username VARCHAR(100) UNIQUE NOT NULL,
  name VARCHAR(200) NOT NULL,
  role VARCHAR(20) NOT NULL CHECK (role IN ('SUPERADMIN', 'ADMIN', 'USER', 'QCA')),
  -- Which load despatch centre this account belongs to. An ADMIN administers
  -- exactly this region; a USER or QCA is a station within it. A SUPERADMIN
  -- sees every region, and its own value here is only a home label.
  -- NULL for the national administrator, which belongs to no single region.
  region VARCHAR(10) REFERENCES regions(acronym) ON UPDATE CASCADE,
  email VARCHAR(200) NOT NULL,
  email2 VARCHAR(200),
  email3 VARCHAR(200),
  mobile VARCHAR(20),
  password_hash VARCHAR(200) NOT NULL,
  energy_category VARCHAR(20) NOT NULL DEFAULT 'ISGS' CHECK (energy_category IN ('ISGS', 'RE', 'States', 'Traders')),
  locked BOOLEAN NOT NULL DEFAULT FALSE,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  -- When a failed-attempt lockout was applied, so it can expire on its own after
  -- a cooldown (see auth/lockout.js). NULL for an account that is not locked, and
  -- for a deliberate admin lock — which must NOT auto-expire.
  locked_at TIMESTAMPTZ,
  preferred_landing VARCHAR(20) DEFAULT 'both',
  bypass_2fa BOOLEAN NOT NULL DEFAULT FALSE,
  can_upload_cycle_data BOOLEAN NOT NULL DEFAULT FALSE,
  wbes_acronym VARCHAR(50) NOT NULL DEFAULT '',
  qca_name VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- QCAs coordinate Renewable Energy plants only.
  CONSTRAINT qca_is_renewable_only CHECK (role <> 'QCA' OR energy_category = 'RE')
);

-- Discrepancies table
CREATE TABLE IF NOT EXISTS discrepancies (
  req_no SERIAL PRIMARY KEY,
  -- Set by the RLDC when rejecting, to mark a filer repeatedly raising the
  -- same thing. Never inferred — see the migration block below.
  flagged BOOLEAN NOT NULL DEFAULT FALSE,
  flag_note TEXT NOT NULL DEFAULT '',
  -- Stamped when the record is filed rather than derived from the filer's
  -- account. A user moving between regions must not drag their filing history
  -- with them: the record belongs to the region that despatched it.
  region VARCHAR(10) NOT NULL DEFAULT 'NRLDC',
  request_by VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE,
  request_date DATE NOT NULL DEFAULT CURRENT_DATE,
  correction_for_date DATE NOT NULL,
  days_diff INTEGER NOT NULL DEFAULT 0,
  time_blocks TEXT NOT NULL,
  request_content TEXT NOT NULL,
  discrepancy_type TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Resolved', 'Rejected', 'Returned', 'Awaiting Consent')),
  energy_category VARCHAR(20) NOT NULL DEFAULT 'ISGS',
  files JSONB NOT NULL DEFAULT '[]',
  admin_comment TEXT NOT NULL DEFAULT '',
  admin_files JSONB NOT NULL DEFAULT '[]',
  rejection_reason TEXT NOT NULL DEFAULT '',
  resolved_time TIMESTAMPTZ,
  reraise_count INTEGER NOT NULL DEFAULT 0,
  wbes_acronym VARCHAR(50) REFERENCES wbes_entities(wbes_acronym) ON UPDATE CASCADE ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- User-Plant Assignments table
CREATE TABLE IF NOT EXISTS user_plant_assignments (
  id SERIAL PRIMARY KEY,
  username VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE,
  wbes_acronym VARCHAR(50) NOT NULL REFERENCES wbes_entities(wbes_acronym) ON UPDATE CASCADE ON DELETE CASCADE,
  from_date DATE NOT NULL,
  to_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_user_plant_period UNIQUE (username, wbes_acronym, from_date)
);

-- Transfer Requests table
CREATE TABLE IF NOT EXISTS transfer_requests (
  id SERIAL PRIMARY KEY,
  wbes_acronym VARCHAR(50) NOT NULL REFERENCES wbes_entities(wbes_acronym) ON UPDATE CASCADE ON DELETE CASCADE,
  from_username VARCHAR(100) REFERENCES users(username) ON UPDATE CASCADE ON DELETE SET NULL,
  to_username VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE,
  effective_date DATE NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected')),
  requested_by VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Outages table
CREATE TABLE IF NOT EXISTS outages (
  id SERIAL PRIMARY KEY,
  username VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE,
  generator_name VARCHAR(200) NOT NULL,
  -- Nullable: renewable (RE) plants have no dischargeable "unit", so they file
  -- an outage without one and this stays NULL. Conventional/ISGS filers still
  -- supply it (enforced in routes/outages.js, not by the column).
  unit_number VARCHAR(50),
  outage_type VARCHAR(50) NOT NULL,
  outage_from TIMESTAMPTZ NOT NULL,
  outage_to TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected')),
  -- Optional supporting attachments (e.g. the PDF of the outage-intimation
  -- email). Stored names, same convention as discrepancies.files; kept alive by
  -- utils/uploadSweep.js so the orphan sweep does not delete them.
  files JSONB NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Cycle data uploads table
CREATE TABLE IF NOT EXISTS cycle_data_uploads (
  id SERIAL PRIMARY KEY,
  username VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  filename VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- System logs table
-- Region is nullable here: an event that belongs to no single region (a
-- failed login for an unknown username, an SMTP failure) is visible only to a
-- super-admin, which NULL expresses better than a guess.
CREATE TABLE IF NOT EXISTS system_logs (
  region VARCHAR(10),
  id BIGSERIAL PRIMARY KEY,
  type VARCHAR(20) NOT NULL DEFAULT 'info' CHECK (type IN ('info', 'success', 'warn', 'error')),
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Config table (key-value store)
-- Settings, per region.
--
-- Most settings belong to one region: each despatch centre sets its own filing
-- window, re-raise limits and lockout threshold. A few cannot be regional
-- because there is only one of the underlying thing — one Brevo account, one
-- daily mail allowance — and those live under the reserved region 'GLOBAL',
-- writable only by a super-admin. See GLOBAL_KEYS in routes/config.js.
CREATE TABLE IF NOT EXISTS config (
  key VARCHAR(100) NOT NULL,
  region VARCHAR(10) NOT NULL DEFAULT 'NRLDC',
  value TEXT NOT NULL,
  PRIMARY KEY (key, region)
);

-- Login OTPs. Stored in the database rather than in process memory so that a
-- server restart does not strand everyone mid-login, and so more than one
-- server process can verify a code. The code itself is kept as an HMAC, never
-- in the clear.
-- A code is now tagged with what it is for ('login' or 'reset'), so one user
-- can hold a live login code and a live password-reset code at once. Codes are
-- transient — the longest lives 20 minutes — so a database that predates the
-- column is simply rebuilt rather than migrated, losing nothing but codes that
-- were about to expire anyway.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = 'public' AND table_name = 'login_otps')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'login_otps'
                AND column_name = 'purpose') THEN
    DROP TABLE login_otps;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS login_otps (
  username VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE,
  purpose VARCHAR(20) NOT NULL DEFAULT 'login' CHECK (purpose IN ('login', 'reset')),
  otp_hash VARCHAR(128) NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (username, purpose)
);

-- Devices a user has already proved themselves on with an OTP.
--
-- The portal's mail allowance is 300 messages a day, so asking for a code at
-- every login is not affordable: 200 users signing in twice a day would need
-- 400. Verifying a code instead registers that browser as trusted for a while
-- (otpTrustDays, default 7), and logins from it skip the code entirely. That
-- turns "an OTP per login" into "an OTP per user per week".
--
-- The trust is bound to a random secret held by that one browser, not to the
-- account, so knowing the password is still not enough to log in from anywhere
-- else. Only the hash is stored, so a database dump does not yield usable
-- device tokens.
CREATE TABLE IF NOT EXISTS trusted_devices (
  id SERIAL PRIMARY KEY,
  username VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE,
  token_hash VARCHAR(128) NOT NULL UNIQUE,
  label VARCHAR(200) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

-- How much of today's mail allowance has been used.
--
-- Running out of mail silently is the failure that matters: users stop
-- receiving codes and nothing says why. One row per day, counting what was
-- sent and what was held back once the cap was reached, so the admin can see
-- the usage and the log can explain a refusal.
CREATE TABLE IF NOT EXISTS mail_quota (
  day DATE PRIMARY KEY,
  sent INTEGER NOT NULL DEFAULT 0,
  suppressed INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Revoked session tokens. Tokens are stateless and signed, so logging out has
-- to record the token id until its natural expiry; the middleware refuses any
-- token listed here. Rows are pruned once they can no longer be presented.
CREATE TABLE IF NOT EXISTS revoked_tokens (
  jti VARCHAR(64) PRIMARY KEY,
  username VARCHAR(100) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The key pair passwords are sealed with in the browser (see auth/sealing.js).
-- TLS already protects them in transit, but the security audit asked that a
-- password never appear in a request body as typed. One row, shared by every
-- process behind the load balancer: a key generated per process would only
-- decrypt the passwords sent to that one process.
CREATE TABLE IF NOT EXISTS auth_keys (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Single-use challenges sealed in with each password, so a captured request
-- cannot be replayed. Only the hash is kept, as with OTPs.
CREATE TABLE IF NOT EXISTS auth_challenges (
  nonce_hash VARCHAR(64) PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);

-- Hit counters for the sign-in rate limiter. These lived in process memory,
-- which behind a load balancer meant each node kept its own count and an
-- attacker got every node's allowance in turn. In the database they are shared.
CREATE TABLE IF NOT EXISTS rate_limit_hits (
  key VARCHAR(200) PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 0,
  reset_at TIMESTAMPTZ NOT NULL
);

-- Signed-in sessions. The session token (an HttpOnly cookie) names one of
-- these, so the server can end a session on logout, after a period of
-- inactivity, or when the same user signs in elsewhere — none of which a
-- self-contained token can do on its own. Only the hash of the id is stored.
CREATE TABLE IF NOT EXISTS sessions (
  sid_hash VARCHAR(64) PRIMARY KEY,
  username VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  ended_reason VARCHAR(40),
  client VARCHAR(200) NOT NULL DEFAULT ''
);

-- Previous password hashes, so a password change cannot simply go back to one
-- used recently. Only bcrypt hashes, as in users.password_hash.
CREATE TABLE IF NOT EXISTS password_history (
  id SERIAL PRIMARY KEY,
  username VARCHAR(100) NOT NULL REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- CAPTCHA challenges awaiting use (see auth/captcha.js). Single use and
-- short-lived; only hashes of the answer and of the proof of work are kept.
CREATE TABLE IF NOT EXISTS captchas (
  id_hash VARCHAR(64) PRIMARY KEY,
  answer_hash VARCHAR(64) NOT NULL,
  pow_salt VARCHAR(32),
  pow_hash VARCHAR(64),
  expires_at TIMESTAMPTZ NOT NULL
);
-- Added with the proof of work, for a database that already has the table.
ALTER TABLE captchas ADD COLUMN IF NOT EXISTS pow_salt VARCHAR(32);
ALTER TABLE captchas ADD COLUMN IF NOT EXISTS pow_hash VARCHAR(64);

-- Failed sign-ins per username, including usernames that do not exist, so
-- guessing against one account is cut off whatever address it comes from.
-- Separate from users.locked: that is the permanent, admin-cleared lock on a
-- real account; this is a temporary hold that lifts by itself.
CREATE TABLE IF NOT EXISTS login_throttle (
  key VARCHAR(200) PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ
);

-- Password-recovery abuse throttle. The recovery endpoints (forgot-password,
-- reset-password, request-password-reset) have no account to lock, so a source
-- that hammers them with junk is throttled by IP: after `resetAbuseThreshold`
-- failed attempts within the window, that IP is blocked from the recovery flow
-- until `blocked_until` (default 24h, both configurable at the national level).
-- DB-backed so a block survives a restart. See utils/resetAbuse.js.
CREATE TABLE IF NOT EXISTS password_reset_abuse (
  ip VARCHAR(64) PRIMARY KEY,
  failed_count INTEGER NOT NULL DEFAULT 0,
  first_failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  blocked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Self-service registration requests. Someone signing up does not become a
-- user: the request waits here until an administrator approves it, and only
-- then is an account created. Their chosen password is carried across as a
-- hash, so nobody — including the admin — ever sees it.
--
-- The row keeps what the applicant actually submitted, unedited. An admin can
-- correct details at the moment of approval (a plant that typed RE when it is
-- ISGS, or misspelt its acronym); the corrections go into the account and are
-- recorded in review_note, so the application and the decision stay separable.
CREATE TABLE IF NOT EXISTS registration_requests (
  id SERIAL PRIMARY KEY,
  region VARCHAR(10) NOT NULL DEFAULT 'NRLDC' REFERENCES regions(acronym) ON UPDATE CASCADE,
  username VARCHAR(100) NOT NULL,
  name VARCHAR(200) NOT NULL,
  role VARCHAR(20) NOT NULL CHECK (role IN ('USER', 'QCA')),
  email VARCHAR(200) NOT NULL,
  mobile VARCHAR(20),
  password_hash VARCHAR(200) NOT NULL,
  energy_category VARCHAR(20) NOT NULL CHECK (energy_category IN ('ISGS', 'RE', 'States', 'Traders')),
  wbes_acronym VARCHAR(50) NOT NULL,
  qca_name VARCHAR(100),
  status VARCHAR(20) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_by VARCHAR(100),
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The QCA/RE rule applies before the account exists, not just after.
  CONSTRAINT qca_registration_is_renewable CHECK (role <> 'QCA' OR energy_category = 'RE')
);

-- Password reset requests. The portal already emails a temporary password, but
-- that is useless when mail delivery is the thing that is broken — which is
-- exactly when someone is locked out. This is the offline path: the user asks,
-- an administrator approves, and the account goes back to the known default
-- password, which the user is told to change once they are in.
CREATE TABLE IF NOT EXISTS password_reset_requests (
  id SERIAL PRIMARY KEY,
  username VARCHAR(100) NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_by VARCHAR(100),
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Migrations for pre-existing databases ──────────────────────────────────

-- ─── Flagged filing ────────────────────────────────────────────────────────
-- Marked by the RLDC at the moment of rejection, not inferred by the system.
-- The judgement of whether a filer is repeatedly raising the same thing is the
-- despatch centre's to make; the portal counts what they marked, and reports
-- the proportion against a per-region threshold.
ALTER TABLE discrepancies ADD COLUMN IF NOT EXISTS flagged BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE discrepancies ADD COLUMN IF NOT EXISTS flag_note TEXT NOT NULL DEFAULT '';

-- ─── Unit-less outages for renewables ──────────────────────────────────────
-- RE plants have no generating "unit" to name, so they file outages without
-- one. Drop the NOT NULL that older databases carried; the requirement is now
-- per-category and enforced in routes/outages.js (mandatory for non-RE only).
ALTER TABLE outages ALTER COLUMN unit_number DROP NOT NULL;

-- Optional supporting attachments on an outage (the PDF of the intimation
-- email, typically). Referenced by utils/uploadSweep.js so they survive the
-- orphan sweep.
ALTER TABLE outages ADD COLUMN IF NOT EXISTS files JSONB NOT NULL DEFAULT '[]';

-- ─── An administrator has no plant energy category ─────────────────────────
-- RLDC/national accounts are not plants; older databases defaulted their
-- energy_category to 'ISGS', misclassifying them. Make the column nullable and
-- clear it for every administrator so nothing reads them as an ISGS filer.
-- Ordinary (USER/QCA) accounts keep their real category. routes/users.js and
-- init_fresh.js create administrators with NULL from now on.
ALTER TABLE users ALTER COLUMN energy_category DROP NOT NULL;
UPDATE users SET energy_category = NULL WHERE role IN ('ADMIN', 'SUPERADMIN') AND energy_category IS NOT NULL;

-- ─── WBES entity classification ────────────────────────────────────────────
-- The finer type the national WBES list carries, captured so self-registration
-- can be gated on it (EMBEDDED_IN_STATE kept off the sign-up screen) and so
-- energy_category is derived from real data rather than defaulted to 'RE'.
-- Nullable: acronyms typed into the grid, or uploaded before this existed, have
-- none until an administrator sets one. See utils/wbesTypes.js.
ALTER TABLE wbes_entities ADD COLUMN IF NOT EXISTS utility_type   VARCHAR(30);
ALTER TABLE wbes_entities ADD COLUMN IF NOT EXISTS generator_type VARCHAR(20);

-- The rest of the shared WBES_Utility.xlsx format, captured so the registry
-- matches the national list column-for-column. All descriptive and nullable —
-- none is gated on. generator_subtype is a finer split of generator_type
-- (SOLAR / COAL / ROR …); from_date and date_of_commissioning are the plant's
-- own dates, distinct from a QCA assignment's from_date.
ALTER TABLE wbes_entities ADD COLUMN IF NOT EXISTS generator_subtype     VARCHAR(30);
ALTER TABLE wbes_entities ADD COLUMN IF NOT EXISTS from_date             DATE;
ALTER TABLE wbes_entities ADD COLUMN IF NOT EXISTS date_of_commissioning DATE;

-- ─── New-acronym requests ──────────────────────────────────────────────────
-- A plant not yet on the register asks to be added and to be placed under a
-- chosen QCA. Modelled on registration_requests: nothing takes effect until an
-- RLDC admin approves, at which point the wbes_entities row is created and the
-- QCA assignment opened. Kept separate from transfer_requests because that row
-- cannot carry a new acronym's name, region and classification.
CREATE TABLE IF NOT EXISTS new_acronym_requests (
  id SERIAL PRIMARY KEY,
  region VARCHAR(10) NOT NULL DEFAULT 'NRLDC' REFERENCES regions(acronym) ON UPDATE CASCADE,
  wbes_acronym VARCHAR(50) NOT NULL,
  name VARCHAR(200) NOT NULL,
  utility_type VARCHAR(30),
  generator_type VARCHAR(20),
  generator_subtype VARCHAR(30),
  from_date DATE,
  date_of_commissioning DATE,
  -- The QCA the requester wants this plant placed under. Optional: an admin can
  -- register the acronym without an assignment and let a QCA claim it later.
  requested_qca_username VARCHAR(100) REFERENCES users(username) ON UPDATE CASCADE ON DELETE SET NULL,
  effective_date DATE,
  requested_by VARCHAR(100),
  status VARCHAR(20) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_by VARCHAR(100),
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one pending request per acronym, so two people cannot queue the same
-- new id. Approved/rejected rows stay as history and do not block a re-request.
CREATE UNIQUE INDEX IF NOT EXISTS idx_new_acronym_pending
  ON new_acronym_requests (UPPER(wbes_acronym)) WHERE status = 'Pending';

-- The tracker counts marked rejections per filer over a rolling window.
CREATE INDEX IF NOT EXISTS idx_disc_flagged
  ON discrepancies (region, flagged, resolved_time DESC) WHERE flagged;

-- ─── Temporary lockouts ─────────────────────────────────────────────────────
-- A failed-attempt lockout now records when it happened, so it can lift on its
-- own after a cooldown instead of needing an admin. A deliberate admin lock
-- leaves this NULL and stays permanent. See auth/lockout.js.
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;

-- ─── The national role is not a region ──────────────────────────────────────
-- SUPERADMIN sits above the regions, so it belongs to none of them. Its region
-- is NULL, and the constraint below makes that the only valid shape: a
-- national account cannot carry a region, and every other account must.
--
-- This was previously conflated — the NRLDC administrator had been promoted to
-- SUPERADMIN, which made one region's admin silently national.
ALTER TABLE users ALTER COLUMN region DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'national_role_has_no_region') THEN
    ALTER TABLE users ADD CONSTRAINT national_role_has_no_region CHECK (
      (role = 'SUPERADMIN' AND region IS NULL) OR
      (role <> 'SUPERADMIN' AND region IS NOT NULL)
    ) NOT VALID;
  END IF;
END $$;

-- ─── Regions become a table ─────────────────────────────────────────────────
-- Regions used to be a CHECK constraint listing five fixed values, so adding
-- one meant a schema change. They are rows now, created through the portal.
--
-- Every step below is additive and safe to re-run. The CHECK constraints are
-- replaced by foreign keys, which say the same thing but against live data.

CREATE TABLE IF NOT EXISTS regions (
  acronym VARCHAR(10) PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Suspended')),
  created_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO regions (acronym, name) VALUES
  ('NRLDC',  'Northern Regional Load Despatch Centre'),
  ('ERLDC',  'Eastern Regional Load Despatch Centre'),
  ('WRLDC',  'Western Regional Load Despatch Centre'),
  ('SRLDC',  'Southern Regional Load Despatch Centre'),
  ('NERLDC', 'North Eastern Regional Load Despatch Centre'),
  ('NLDC',   'National Load Despatch Centre')
ON CONFLICT (acronym) DO NOTHING;

-- Any region already referenced by data but missing from the table is adopted
-- rather than rejected, so a deployment that added one by hand still migrates.
INSERT INTO regions (acronym, name)
SELECT DISTINCT region, region || ' Regional Load Despatch Centre'
  FROM users WHERE region IS NOT NULL
ON CONFLICT (acronym) DO NOTHING;

-- Discrepancies gain their own region, backfilled from whoever filed them.
ALTER TABLE discrepancies ADD COLUMN IF NOT EXISTS region VARCHAR(10);
UPDATE discrepancies d
   SET region = u.region
  FROM users u
 WHERE d.request_by = u.username AND d.region IS DISTINCT FROM u.region;
UPDATE discrepancies SET region = 'NRLDC' WHERE region IS NULL;
ALTER TABLE discrepancies ALTER COLUMN region SET NOT NULL;
ALTER TABLE discrepancies ALTER COLUMN region SET DEFAULT 'NRLDC';

-- Swap the fixed CHECK constraints for foreign keys.
DO $$
DECLARE
  c text;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE contype = 'c'
       AND conrelid IN ('users'::regclass, 'wbes_entities'::regclass, 'registration_requests'::regclass)
       AND pg_get_constraintdef(oid) LIKE '%NERLDC%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I',
      (SELECT conrelid::regclass FROM pg_constraint WHERE conname = c LIMIT 1), c);
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_region_fkey') THEN
    ALTER TABLE users ADD CONSTRAINT users_region_fkey
      FOREIGN KEY (region) REFERENCES regions(acronym) ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wbes_entities_region_fkey') THEN
    ALTER TABLE wbes_entities ADD CONSTRAINT wbes_entities_region_fkey
      FOREIGN KEY (region) REFERENCES regions(acronym) ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'registration_requests_region_fkey') THEN
    ALTER TABLE registration_requests ADD CONSTRAINT registration_requests_region_fkey
      FOREIGN KEY (region) REFERENCES regions(acronym) ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discrepancies_region_fkey') THEN
    ALTER TABLE discrepancies ADD CONSTRAINT discrepancies_region_fkey
      FOREIGN KEY (region) REFERENCES regions(acronym) ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_disc_region ON discrepancies (region);

-- ─── Regions ────────────────────────────────────────────────────────────────
-- Everything that existed before regions belongs to NRLDC, which is what the
-- defaults below say. Nothing here loses data: each step is additive, and the
-- backfill names the region every existing row already implicitly had.

ALTER TABLE users            ADD COLUMN IF NOT EXISTS region VARCHAR(10) NOT NULL DEFAULT 'NRLDC';

-- Set when someone other than the user chose the password (an admin creating,
-- resetting or overriding it), or when it is still the shared default. The
-- user can do nothing but choose their own until it is cleared.
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE wbes_entities    ADD COLUMN IF NOT EXISTS region VARCHAR(10) NOT NULL DEFAULT 'NRLDC';
ALTER TABLE system_logs      ADD COLUMN IF NOT EXISTS region VARCHAR(10);
ALTER TABLE registration_requests ADD COLUMN IF NOT EXISTS region VARCHAR(10) NOT NULL DEFAULT 'NRLDC';

-- The fixed-list CHECKs that used to live here are gone: regions are rows now,
-- and the foreign keys added above enforce the same thing against live data.
-- Re-adding them would undo that and make a sixth region impossible.
DO $$
BEGIN
  ALTER TABLE users DROP CONSTRAINT IF EXISTS users_region_check;
  ALTER TABLE wbes_entities DROP CONSTRAINT IF EXISTS wbes_entities_region_check;
  ALTER TABLE registration_requests DROP CONSTRAINT IF EXISTS registration_requests_region_check;
END $$;

-- SUPERADMIN did not exist before, so the role constraint has to be replaced
-- rather than added to.
DO $$
DECLARE
  con text;
BEGIN
  SELECT conname INTO con FROM pg_constraint
   WHERE conrelid = 'users'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%role%ADMIN%'
     AND pg_get_constraintdef(oid) NOT LIKE '%SUPERADMIN%'
   LIMIT 1;
  IF con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT %I', con);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_role_check_v2') THEN
    ALTER TABLE users ADD CONSTRAINT users_role_check_v2
      CHECK (role IN ('SUPERADMIN', 'ADMIN', 'USER', 'QCA'));
  END IF;
END $$;

-- A plant's region follows its registered user where one exists, so an
-- existing multi-region import stays consistent.
--
-- The national administrator is excluded, and must be: it belongs to no region,
-- so users.region is NULL for it, while it does hold an acronym (NLDC) that is a
-- real row here. Without the guard this UPDATE drives that row's NOT NULL region
-- to NULL and the whole migration aborts — which it did on every database that
-- had a national admin, i.e. every one created since the national role was
-- separated from NRLDC.
UPDATE wbes_entities w
   SET region = u.region
  FROM users u
 WHERE UPPER(u.wbes_acronym) = UPPER(w.wbes_acronym)
   AND u.region IS NOT NULL
   AND w.region IS DISTINCT FROM u.region;

-- ─── Settings become per-region ─────────────────────────────────────────────
-- The config table was keyed on `key` alone. It gains a region, the handful of
-- settings that cannot be regional move to the reserved 'GLOBAL' region, and
-- the primary key widens to match.
ALTER TABLE config ADD COLUMN IF NOT EXISTS region VARCHAR(10) NOT NULL DEFAULT 'NRLDC';

UPDATE config
   SET region = 'GLOBAL'
 WHERE region <> 'GLOBAL'
   AND (key LIKE 'smtp%' OR key IN ('mailDailyCap', 'otpTrustDays', 'resetOtpMinutes'));

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'config'::regclass AND contype = 'p'
       AND array_length(conkey, 1) = 1
  ) THEN
    ALTER TABLE config DROP CONSTRAINT config_pkey;
    ALTER TABLE config ADD PRIMARY KEY (key, region);
  END IF;
END $$;

-- Add the plant energy category, backfilling from the plant's registered user
-- where one exists (plants with no user default to RE, matching prior behaviour).
ALTER TABLE wbes_entities
  ADD COLUMN IF NOT EXISTS energy_category VARCHAR(20) NOT NULL DEFAULT 'RE';

-- Blocking an acronym. See the comment on the CREATE TABLE above: this is the
-- answer for an unwanted acronym that cannot be deleted because something
-- already references it.
ALTER TABLE wbes_entities
  ADD COLUMN IF NOT EXISTS blocked        BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS blocked_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS blocked_by     VARCHAR(100),
  ADD COLUMN IF NOT EXISTS blocked_at     TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'wbes_entities_energy_category_check'
  ) THEN
    ALTER TABLE wbes_entities
      ADD CONSTRAINT wbes_entities_energy_category_check
      CHECK (energy_category IN ('ISGS', 'RE', 'States', 'Traders'));
  END IF;
END $$;

UPDATE wbes_entities w
   SET energy_category = u.energy_category
  FROM users u
 WHERE UPPER(u.wbes_acronym) = UPPER(w.wbes_acronym)
   AND u.role = 'USER'
   AND w.energy_category <> u.energy_category;

-- Any QCA account sitting on a non-RE category predates the rule; correct it.
UPDATE users SET energy_category = 'RE' WHERE role = 'QCA' AND energy_category <> 'RE';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'qca_is_renewable_only'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT qca_is_renewable_only
      CHECK (role <> 'QCA' OR energy_category = 'RE');
  END IF;
END $$;

-- ─── Indexes ────────────────────────────────────────────────────────────────
-- Every column below is one the portal filters, sorts or joins on. Without
-- these, each dashboard load is a sequential scan of the whole table.

-- Discrepancy list: filtered by date range, status, category and owner, and
-- always ordered by req_no.
CREATE INDEX IF NOT EXISTS idx_disc_correction_date ON discrepancies (correction_for_date DESC);
CREATE INDEX IF NOT EXISTS idx_disc_status          ON discrepancies (status);
CREATE INDEX IF NOT EXISTS idx_disc_request_by      ON discrepancies (LOWER(request_by));
CREATE INDEX IF NOT EXISTS idx_disc_wbes            ON discrepancies (wbes_acronym);
CREATE INDEX IF NOT EXISTS idx_disc_category        ON discrepancies (energy_category);
CREATE INDEX IF NOT EXISTS idx_disc_request_date    ON discrepancies (request_date DESC);
-- The common admin view: a date window narrowed by status.
CREATE INDEX IF NOT EXISTS idx_disc_date_status     ON discrepancies (correction_for_date DESC, status);

-- Plant assignments are looked up by plant and by holder, both date-bounded.
CREATE INDEX IF NOT EXISTS idx_upa_acronym  ON user_plant_assignments (wbes_acronym, from_date DESC);
CREATE INDEX IF NOT EXISTS idx_upa_username ON user_plant_assignments (LOWER(username), from_date DESC);

-- Transfer requests: the admin queue plus each user's own requests.
CREATE INDEX IF NOT EXISTS idx_tr_status   ON transfer_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tr_parties  ON transfer_requests (LOWER(requested_by), LOWER(to_username));

-- At most one transfer/claim in flight per plant. A plant has one owner, so two
-- QCAs must not both hold a pending claim on it — approving both corrupts
-- ownership. The app guard (pendingTransferFor in routes/users.js) enforces this;
-- this index is the backstop against two concurrent submissions racing past that
-- check before either inserts. Mirrors idx_new_acronym_pending above.
--
-- The DO block first heals any pre-existing competing pendings — legacy rows from
-- before the app guard shipped — by rejecting all but the most recent per plant,
-- so the unique index below can always be created and `migrate` never fails on
-- them. On a database that already satisfies the rule this touches no rows.
DO $$
DECLARE healed int;
BEGIN
  UPDATE transfer_requests t SET status = 'Rejected'
   WHERE status = 'Pending'
     AND EXISTS (SELECT 1 FROM transfer_requests o
                  WHERE o.status = 'Pending'
                    AND UPPER(o.wbes_acronym) = UPPER(t.wbes_acronym)
                    AND (o.created_at > t.created_at
                         OR (o.created_at = t.created_at AND o.id > t.id)));
  GET DIAGNOSTICS healed = ROW_COUNT;
  IF healed > 0 THEN
    RAISE NOTICE 'Rejected % older competing pending transfer(s) so one-per-plant can be enforced.', healed;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_transfer_pending_per_plant
  ON transfer_requests (UPPER(wbes_acronym)) WHERE status = 'Pending';

-- Outages and cycle uploads are listed per user and per date window.
CREATE INDEX IF NOT EXISTS idx_outages_user  ON outages (username, outage_from DESC);
CREATE INDEX IF NOT EXISTS idx_outages_from  ON outages (outage_from DESC);
CREATE INDEX IF NOT EXISTS idx_cycle_user    ON cycle_data_uploads (username, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cycle_range   ON cycle_data_uploads (start_date, end_date);

-- Users are looked up case-insensitively at every login, and by plant.
CREATE INDEX IF NOT EXISTS idx_users_lower_username ON users (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_wbes           ON users (UPPER(wbes_acronym));
CREATE INDEX IF NOT EXISTS idx_users_role_category  ON users (role, energy_category);

-- Registration queue: the admin list, plus the guards that stop two people
-- claiming the same username or plant while a request is still pending.
-- Partial, so a rejected request does not block a corrected re-application.
CREATE INDEX IF NOT EXISTS idx_regreq_status ON registration_requests (status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_regreq_pending_username
  ON registration_requests (LOWER(username)) WHERE status = 'Pending';
CREATE UNIQUE INDEX IF NOT EXISTS idx_regreq_pending_acronym
  ON registration_requests (UPPER(wbes_acronym)) WHERE status = 'Pending';

-- Password reset queue. The unique index is partial so one user cannot pile up
-- pending requests, while still being able to ask again after a decision.
CREATE INDEX IF NOT EXISTS idx_pwreset_status ON password_reset_requests (status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pwreset_pending_username
  ON password_reset_requests (LOWER(username)) WHERE status = 'Pending';

-- Log tail and token/OTP expiry sweeps.
CREATE INDEX IF NOT EXISTS idx_logs_created   ON system_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_revoked_expiry ON revoked_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_otp_expiry     ON login_otps (expires_at);
CREATE INDEX IF NOT EXISTS idx_challenge_expiry ON auth_challenges (expires_at);
CREATE INDEX IF NOT EXISTS idx_ratelimit_reset  ON rate_limit_hits (reset_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user    ON sessions (LOWER(username)) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_expiry  ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_pwhistory_user   ON password_history (LOWER(username), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_captcha_expiry   ON captchas (expires_at);
CREATE INDEX IF NOT EXISTS idx_device_user   ON trusted_devices (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_device_expiry ON trusted_devices (expires_at);

-- Region scoping. Every admin listing filters on one of these.
CREATE INDEX IF NOT EXISTS idx_users_region     ON users (region);
CREATE INDEX IF NOT EXISTS idx_entities_region  ON wbes_entities (region);
CREATE INDEX IF NOT EXISTS idx_logs_region      ON system_logs (region, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_regreq_region    ON registration_requests (region, status);

-- Substring search across the free-text discrepancy fields. A trigram index is
-- what makes "... LIKE '%text%'" fast; it needs the pg_trgm extension, which
-- requires elevated rights. If that is unavailable the search still works, just
-- with a scan, so the failure is deliberately non-fatal.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX IF NOT EXISTS idx_disc_content_trgm ON discrepancies USING gin (request_content gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS idx_disc_type_trgm    ON discrepancies USING gin (discrepancy_type gin_trgm_ops);
  -- The list search now runs only over these columns (plus req_no exact), so
  -- give each the trigram index a leading-wildcard ILIKE needs to stay fast.
  CREATE INDEX IF NOT EXISTS idx_disc_requestby_trgm ON discrepancies USING gin (request_by gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS idx_disc_acronym_trgm   ON discrepancies USING gin (wbes_acronym gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS idx_users_name_trgm     ON users USING gin (name gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm unavailable (%) — text search will work without a trigram index.', SQLERRM;
END $$;

-- ─── Default settings ───────────────────────────────────────────────────────

-- Regional settings: one row per region, so each despatch centre can diverge.
-- The cross join means adding a region to the list below is all it takes to
-- give it a full set of defaults.
INSERT INTO config (key, region, value)
SELECT d.key, r.region, d.value
  FROM (VALUES
    ('maxDays', '5'),
    ('lockoutAttempts', '3'),
    -- How long a failed-attempt lockout lasts before it lifts on its own, in
    -- minutes. Stops an attacker permanently locking accounts (whose usernames
    -- follow the public WBES acronyms) with a few wrong passwords. A deliberate
    -- admin lock ignores this and stays until an admin unlocks it.
    ('lockoutMinutes', '60'),
    ('allowExtended', 'true'),
    ('extendedMaxDays', '15'),
    ('reraiseWindow', '45'),
    ('reraiseLimit', '2'),
    ('outage_ISGS', 'true'),
    ('outage_RE', 'true'),
    ('outage_States', 'false'),
    -- Master two-factor switch for this region. When 'false', OTP is skipped
    -- and login completes on the password alone. An operational escape hatch
    -- for when mail delivery breaks; see also each user's bypass_2fa flag.
    ('require2FA', 'true'),
    -- Cycle Data upload/download. Switch off to hide the feature entirely
    -- without deleting anything already uploaded.
    ('feature_cycle_data', 'true'),
    -- The day of the *following* month after which a correction period closes
    -- for good. 15 means "the 15th of the month after". Absolute: nothing may
    -- be filed for that period afterwards, whatever the day count allows.
    ('postFactoCutoffDay', '15'),
    -- What share of a filer's discrepancies being marked flagged by the RLDC
    -- flags them in the tracker. 40 = 40%.
    ('flaggedThresholdPercent', '40'),
    -- Require ISGS / RE filers to attach the WBES Net Schedule Report Summary
    -- (.xlsx) when filing a discrepancy. Other supporting files stay optional
    -- and unrestricted. Off leaves attachments entirely optional.
    ('requireNetScheduleFile', 'true')
  ) AS d(key, value)
  CROSS JOIN (VALUES ('NRLDC'), ('ERLDC'), ('WRLDC'), ('SRLDC'), ('NERLDC'), ('NLDC')) AS r(region)
ON CONFLICT (key, region) DO NOTHING;

-- Global settings: there is one mail account and one daily allowance, so these
-- cannot be regional. Only a super-admin may change them.
INSERT INTO config (key, region, value) VALUES
  -- How long a browser stays trusted after its user verifies an OTP. The
  -- single biggest control on mail usage: at 7 days, 200 users cost about 29
  -- codes a day instead of one per login. Set to '0' to demand one every time.
  ('otpTrustDays', 'GLOBAL', '7'),
  -- How long an emailed password-reset code stays valid. No second code is
  -- sent while one is live, so a user hammering "forgot password" cannot
  -- drain the day's allowance.
  ('resetOtpMinutes', 'GLOBAL', '20'),
  -- Messages the portal will send in a day before it stops. Deliberately below
  -- the provider's real limit, so the portal refuses on its own terms with a
  -- log entry rather than having the provider reject mail silently.
  ('mailDailyCap', 'GLOBAL', '280')
ON CONFLICT (key, region) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────────
-- Traders, and the inter-regional consent workflow.
--
-- A trader buys power in one region and sells it in another, so a discrepancy
-- they raise is not one region's business alone: the region that has to change
-- a schedule is not always the region that can confirm the trade happened.
-- That is what the consent step is for, and it is the first thing in this
-- portal that two regions touch.
--
-- The columns below are all nullable and all unused by an ordinary filing. A
-- discrepancy raised by a station carries NULL in every one of them and moves
-- through exactly the states it always did.
-- ─────────────────────────────────────────────────────────────────────────────

-- Existing databases: widen the category constraints in place. Dropping and
-- re-adding is the only way to change a CHECK, and it is safe here because the
-- new set is a superset of the old — no existing row can fail it.
DO $$
DECLARE
  t TEXT;
  c TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['users', 'wbes_entities', 'registration_requests'] LOOP
    c := t || '_energy_category_check';
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = c) THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', t, c);
    END IF;
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I CHECK (energy_category IN (''ISGS'', ''RE'', ''States'', ''Traders''))',
      t, c);
  END LOOP;
END $$;

-- The consent state. 'Awaiting Consent' is a discrepancy sitting with the
-- seller's region, which has not yet said whether the trade is theirs.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discrepancies_status_check') THEN
    ALTER TABLE discrepancies DROP CONSTRAINT discrepancies_status_check;
  END IF;
  ALTER TABLE discrepancies ADD CONSTRAINT discrepancies_status_check
    CHECK (status IN ('Pending', 'Resolved', 'Rejected', 'Returned', 'Awaiting Consent'));
END $$;

-- Who traded with whom. Free of foreign keys on purpose: a counterpart region
-- that does not use this portal still has to be nameable, and a region row may
-- not exist for it. The application validates against the region registry and
-- falls back to the five RLDC codes, which are fixed by the grid, not by us.
ALTER TABLE discrepancies
  ADD COLUMN IF NOT EXISTS buyer_region         VARCHAR(10),
  ADD COLUMN IF NOT EXISTS seller_region        VARCHAR(10),
  ADD COLUMN IF NOT EXISTS buyer_wbes_acronym   VARCHAR(50),
  ADD COLUMN IF NOT EXISTS seller_wbes_acronym  VARCHAR(50);

-- The trade's regulatory approval, and the routing decision taken at filing
-- time. The routing is stored (not re-derived) because the seller acronym may
-- live in a region that is not on this portal, so the correcting/consenting
-- split must be settled once, when the seller's category is known.
--   gna_tgna_type      'GNA' | 'T-GNA'
--   correcting_region  the region that applies the fix and resolves the ticket
--   consenting_region  the other region, which must consent first
--                      (NULL for an intra-regional trade — nobody to ask)
-- Routing rule:  seller is RE  -> seller region corrects, buyer consents
--                seller non-RE -> buyer  region corrects, seller consents
ALTER TABLE discrepancies
  ADD COLUMN IF NOT EXISTS gna_tgna_type      VARCHAR(10),
  ADD COLUMN IF NOT EXISTS gna_tgna_number    VARCHAR(50),
  ADD COLUMN IF NOT EXISTS correcting_region  VARCHAR(10),
  ADD COLUMN IF NOT EXISTS consenting_region  VARCHAR(10);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discrepancies_gna_tgna_type_check') THEN
    ALTER TABLE discrepancies ADD CONSTRAINT discrepancies_gna_tgna_type_check
      CHECK (gna_tgna_type IS NULL OR gna_tgna_type IN ('GNA', 'T-GNA'));
  END IF;
END $$;

-- An append-only thread of remarks, so a returned filing keeps every round
-- rather than overwriting the last one. Each entry is
-- { by, role, kind, text, at }; kinds: filed, returned, rejected, resolved,
-- consented, denied, reraised. Neither the filer nor the RLDC edits a past
-- entry — the UI renders it read-only. request_content still holds the latest
-- filer remark for the list view.
ALTER TABLE discrepancies
  ADD COLUMN IF NOT EXISTS remark_history JSONB NOT NULL DEFAULT '[]';

-- The consent trail. Kept separate from `status` so it survives the ticket
-- moving on: once the seller has consented the status becomes 'Pending', and
-- without these columns there would be nothing left to show that consent was
-- ever given, by whom, or on what evidence.
--
--   consent_state  NULL | 'Awaiting' | 'Consented' | 'Refused'
--   consent_mode   'portal'  — the consenting region's administrator answered here
--                  'offline' — the correcting region recorded consent obtained
--                              elsewhere (phone/message) on the other's behalf
ALTER TABLE discrepancies
  ADD COLUMN IF NOT EXISTS consent_state   VARCHAR(12),
  ADD COLUMN IF NOT EXISTS consent_mode    VARCHAR(10),
  ADD COLUMN IF NOT EXISTS consent_by      VARCHAR(100),
  ADD COLUMN IF NOT EXISTS consent_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS consent_remark  TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS consent_files   JSONB NOT NULL DEFAULT '[]';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discrepancies_consent_state_check') THEN
    ALTER TABLE discrepancies ADD CONSTRAINT discrepancies_consent_state_check
      CHECK (consent_state IS NULL OR consent_state IN ('Awaiting', 'Consented', 'Refused'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discrepancies_consent_mode_check') THEN
    ALTER TABLE discrepancies ADD CONSTRAINT discrepancies_consent_mode_check
      CHECK (consent_mode IS NULL OR consent_mode IN ('portal', 'offline'));
  END IF;
  -- Offline consent without a remark is an unexplained override. The whole
  -- point of the offline path is that it leaves a record of who agreed to
  -- what, so an empty one is refused by the database and not merely by a form.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discrepancies_offline_consent_remark_check') THEN
    ALTER TABLE discrepancies ADD CONSTRAINT discrepancies_offline_consent_remark_check
      CHECK (consent_mode <> 'offline' OR length(trim(consent_remark)) > 0);
  END IF;
END $$;

-- Both regions of a trade list the ticket, so both ends are indexed.
CREATE INDEX IF NOT EXISTS idx_disc_buyer_region  ON discrepancies (buyer_region)  WHERE buyer_region IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_disc_seller_region ON discrepancies (seller_region) WHERE seller_region IS NOT NULL;

-- The national administrator despatches nothing itself, but it is an account
-- in the WBES sense and NLDC is its acronym.
INSERT INTO wbes_entities (wbes_acronym, region, name, energy_category)
SELECT 'NLDC', r.acronym, 'National Load Despatch Centre', 'ISGS'
  FROM regions r WHERE r.acronym = 'NLDC'
ON CONFLICT (wbes_acronym) DO NOTHING;

UPDATE users SET wbes_acronym = 'NLDC'
 WHERE role = 'SUPERADMIN' AND COALESCE(NULLIF(TRIM(wbes_acronym), ''), '') = '';
