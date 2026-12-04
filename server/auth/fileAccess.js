/**
 * auth/fileAccess.js — Who may see a discrepancy, and so who may download a file.
 *
 * Downloads used to need only a signed-in session: anyone holding a filename —
 * from their own screen, a colleague, a log — could fetch an attachment that
 * belonged to another plant or another region. An upload is now served only
 * to a caller who could see a record that lists it: a discrepancy, an outage,
 * or a cycle-data upload (the same places utils/uploadSweep.js keeps alive).
 */

const pool = require('../db');
const { isAdmin } = require('../middleware/auth');
const { canActOnRegion } = require('../middleware/region');
const { isBuyerRegion, isSellerRegion } = require('../utils/trade');

/**
 * True when the caller owns the discrepancy, or is the QCA holding the plant
 * it was raised against for the relevant date.
 */
async function canAccessDiscrepancy(req, disc) {
  // A record from another region is not theirs whatever else matches.
  if (disc.region && req.auth.region && disc.region !== req.auth.region) return false;
  const me = req.auth.username.toLowerCase();
  if (disc.request_by.toLowerCase() === me) return true;

  if (req.auth.qca_name && disc.wbes_acronym) {
    const res = await pool.query(
      `SELECT 1 FROM user_plant_assignments
        WHERE LOWER(username) = LOWER($1)
          AND wbes_acronym = $2
          AND $3::date >= from_date
          AND (to_date IS NULL OR $3::date <= to_date)
        LIMIT 1`,
      [req.auth.username, disc.wbes_acronym, disc.correction_for_date]
    );
    if (res.rows.length > 0) return true;
  }

  // A plant user can see requests raised against their own plant.
  if (req.auth.wbes_acronym && disc.wbes_acronym === req.auth.wbes_acronym) return true;

  return false;
}

/** May an administrator see this discrepancy? Their region's, or a trade it is party to. */
function adminCanSeeDiscrepancy(req, disc) {
  return canActOnRegion(req, disc.region)
    || isBuyerRegion(disc, req.auth.region)
    || isSellerRegion(disc, req.auth.region);
}

/** May this caller download the stored upload `filename`? */
async function canDownloadUpload(req, filename) {
  const discs = await pool.query(
    `SELECT request_by, region, wbes_acronym, correction_for_date, buyer_region, seller_region
       FROM discrepancies
      WHERE files ? $1 OR admin_files ? $1 OR consent_files ? $1`,
    [filename]
  );
  for (const disc of discs.rows) {
    if (isAdmin(req) ? adminCanSeeDiscrepancy(req, disc) : await canAccessDiscrepancy(req, disc)) return true;
  }

  // Outage attachments (e.g. the outage-intimation PDF): the plant that filed
  // the outage, and its region's administrators.
  const outages = await pool.query(
    `SELECT o.username, u.region
       FROM outages o JOIN users u ON u.username = o.username
      WHERE o.files ? $1`,
    [filename]
  );
  for (const row of outages.rows) {
    if (row.username.toLowerCase() === req.auth.username.toLowerCase()) return true;
    if (isAdmin(req) && canActOnRegion(req, row.region)) return true;
  }

  const cycles = await pool.query(
    `SELECT c.username, u.region
       FROM cycle_data_uploads c JOIN users u ON u.username = c.username
      WHERE c.filename = $1`,
    [filename]
  );
  for (const row of cycles.rows) {
    if (row.username.toLowerCase() === req.auth.username.toLowerCase()) return true;
    if (isAdmin(req) && canActOnRegion(req, row.region)) return true;
  }
  return false;
}

module.exports = { canAccessDiscrepancy, canDownloadUpload };
