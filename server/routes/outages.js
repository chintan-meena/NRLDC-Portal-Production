const express = require('express');
const router = express.Router();

// Ids in the path are numbers. Anything else is answered as "not found" here,
// rather than reaching the database and coming back as a 500.
router.param('id', (req, res, next, value) => (
  /^\d{1,9}$/.test(String(value)) ? next() : res.status(404).json({ error: 'That record does not exist.' })
));
const pool = require('../db');
const { logEvent } = require('../utils/log');
const { requireAdmin, isAdmin } = require('../middleware/auth');
const { scopeToRegion, crossRegionError } = require('../middleware/region');
const { isSuperAdmin } = require('../middleware/auth');
const { getBoolean } = require('../utils/settings');

/**
 * Refuse every outage request while the page is switched off for this region in
 * System Parameters. Hiding the tab is not enough on its own — the endpoints
 * have to close too, or the page is only cosmetically disabled. Defaults to on
 * when the row is absent, so regions that never touch the setting are unchanged.
 */
async function requireOutagesEnabled(req, res, next) {
  try {
    // The switch is per region. A national account belongs to none and reads
    // every region, so one region's switch does not close the screen for it —
    // falling back to the default region's switch showed it a tab that only
    // ever answered "switched off".
    const enabled = req.auth?.region
      ? await getBoolean('feature_outages', req.auth.region, true)
      : true;
    if (!enabled) {
      return res.status(403).json({ error: 'The Unit Outages feature is currently switched off by the administrator.' });
    }
    next();
  } catch (err) {
    console.error('[OUTAGE FEATURE CHECK]', err);
    res.status(500).json({ error: 'Could not check feature availability.' });
  }
}

router.use(requireOutagesEnabled);

/**
 * Refuse an admin acting on an outage filed in another region. An outage has
 * no region column — it belongs to whichever region its filer does — so this
 * resolves it through the account.
 */
async function requireOutageInRegion(req, res, next) {
  if (isSuperAdmin(req)) return next();
  try {
    const result = await pool.query(
      `SELECT u.region FROM outages o JOIN users u ON o.username = u.username WHERE o.id = $1`,
      [req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Outage filing not found.' });
    }
    if (result.rows[0].region !== req.auth.region) {
      return res.status(403).json(crossRegionError(req));
    }
    next();
  } catch (err) {
    console.error('[OUTAGE REGION GUARD]', err);
    res.status(500).json({ error: 'Could not check which region this filing belongs to.' });
  }
}

// Helper to format Date Objects to DD-MM-YYYY HH:MM
function formatDateDMYHM(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}


// GET /api/outages — Fetch outages list
router.get('/', async (req, res) => {
  const { fromDate, toDate } = req.query;
  // Non-admins are pinned to their own filings regardless of the query string.
  const username = isAdmin(req) ? req.query.username : req.auth.username;
  try {
    let query = `SELECT o.id, o.username, o.generator_name, o.unit_number, o.outage_type,
                        o.outage_from, o.outage_to, o.reason, o.status, o.created_at, o.files,
                        u.region, u.energy_category
                   FROM outages o
                   JOIN users u ON o.username = u.username`;
    const params = [];
    const conditions = [];

    if (username) {
      params.push(username);
      conditions.push(`o.username = $${params.length}`);
    }

    // An outage belongs to whichever region its filer does.
    if (isAdmin(req)) scopeToRegion(req, 'u.region', conditions, params);

    if (fromDate) {
      params.push(fromDate);
      conditions.push(`o.outage_from >= $${params.length}`);
    }

    if (toDate) {
      // Add 23:59:59 to include full end day
      params.push(toDate + ' 23:59:59');
      conditions.push(`o.outage_from <= $${params.length}`);
    }

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }

    query += ' ORDER BY o.created_at DESC';

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error('[OUTAGES GET]', err);
    res.status(500).json({ error: 'Failed to fetch outages.' });
  }
});

// POST /api/outages — File a new outage
router.post('/', async (req, res) => {
  const { generator_name, unit_number, outage_type, outage_from, outage_to, reason, files } = req.body;
  const username = req.auth.username;

  try {
    // Look up the filer's acronym and category. A renewable (RE) plant has no
    // generating unit to name, so the unit number is omitted for it and stored
    // NULL; every other category must still supply one.
    const userRes = await pool.query('SELECT wbes_acronym, name, energy_category FROM users WHERE username = $1', [username]);
    const acronym = (userRes.rows.length > 0 && userRes.rows[0].wbes_acronym) ? userRes.rows[0].wbes_acronym : generator_name;
    const category = userRes.rows.length > 0 ? userRes.rows[0].energy_category : null;
    const isRenewable = category === 'RE';

    // Per-category filing switch (outage_RE / outage_ISGS / outage_States).
    // Hiding the tab is only cosmetic; a category switched off must be refused
    // at the endpoint too, so a direct call cannot file around it.
    if (['ISGS', 'RE', 'States'].includes(category)) {
      const categoryEnabled = await getBoolean(`outage_${category}`, req.auth.region, true);
      if (!categoryEnabled) {
        return res.status(403).json({ error: 'Unit outage filing is switched off for your energy category by the administrator.' });
      }
    }

    const unit = isRenewable ? null : (unit_number || '').trim();
    const missingUnit = !isRenewable && !unit;
    if (!generator_name || missingUnit || !outage_type || !outage_from || !outage_to || !reason) {
      return res.status(400).json({ error: 'All outage fields are mandatory.' });
    }

    const now = new Date();
    if (new Date(outage_to) > now) {
      return res.status(400).json({ error: 'Outage Date & Time To cannot be in the future.' });
    }
    if (new Date(outage_from) > now) {
      return res.status(400).json({ error: 'Outage Date & Time From cannot be in the future.' });
    }

    const attachments = Array.isArray(files) ? files : [];
    const result = await pool.query(
      `INSERT INTO outages (username, generator_name, unit_number, outage_type, outage_from, outage_to, reason, status, files)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'Pending', $8::jsonb)
       RETURNING *`,
      [username, acronym, unit, outage_type, outage_from, outage_to, reason, JSON.stringify(attachments)]
    );

    await logEvent('success', `Filed unit outage: ${acronym}${unit ? ` Unit ${unit}` : ''} (${outage_type})`);
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('[OUTAGES POST]', err);
    res.status(500).json({ error: 'Failed to file unit outage.' });
  }
});

// POST /api/outages/:id/process — Approve or Reject outage (admin)
router.post('/:id/process', requireAdmin, requireOutageInRegion, async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  if (!['Approved', 'Rejected'].includes(status)) {
    return res.status(400).json({ error: 'Status must be Approved or Rejected.' });
  }

  try {
    const result = await pool.query(
      'UPDATE outages SET status = $1 WHERE id = $2 RETURNING *',
      [status, id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Outage filing not found.' });
    }

    await logEvent('info', `Admin processed outage report #${id}: status set to ${status}`);
    res.json({ success: true, outage: result.rows[0] });
  } catch (err) {
    console.error('[OUTAGE PROCESS]', err);
    res.status(500).json({ error: 'Failed to process outage request.' });
  }
});

// POST /api/outages/:id/update — Admin edit outage entry
router.post('/:id/update', requireAdmin, requireOutageInRegion, async (req, res) => {
  const { id } = req.params;
  const { unit_number, outage_type, outage_from, outage_to, reason, status } = req.body;

  if (outage_to) {
    const now = new Date();
    if (new Date(outage_to) > now) {
      return res.status(400).json({ error: 'Outage Date & Time To cannot be in the future.' });
    }
  }
  if (outage_from) {
    const now = new Date();
    if (new Date(outage_from) > now) {
      return res.status(400).json({ error: 'Outage Date & Time From cannot be in the future.' });
    }
  }

  try {
    const updates = [];
    const values = [];
    let idx = 1;

    if (unit_number !== undefined) {
      updates.push(`unit_number = $${idx++}`);
      values.push(unit_number);
    }
    if (outage_type !== undefined) {
      updates.push(`outage_type = $${idx++}`);
      values.push(outage_type);
    }
    if (outage_from !== undefined) {
      updates.push(`outage_from = $${idx++}`);
      values.push(outage_from);
    }
    if (outage_to !== undefined) {
      updates.push(`outage_to = $${idx++}`);
      values.push(outage_to);
    }
    if (reason !== undefined) {
      updates.push(`reason = $${idx++}`);
      values.push(reason);
    }
    if (status !== undefined) {
      if (!['Pending', 'Approved', 'Rejected'].includes(status)) {
        return res.status(400).json({ error: 'Status must be Pending, Approved, or Rejected.' });
      }
      updates.push(`status = $${idx++}`);
      values.push(status);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update.' });
    }

    values.push(id);
    const result = await pool.query(
      `UPDATE outages SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`,
      values
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Outage filing not found.' });
    }

    await logEvent('info', `Admin updated outage entry #${id}: ${JSON.stringify(req.body)}`);
    res.json({ success: true, outage: result.rows[0] });
  } catch (err) {
    console.error('[OUTAGES PATCH EDIT]', err);
    res.status(500).json({ error: 'Failed to update outage.' });
  }
});

// POST /api/outages/:id/delete — Admin delete outage entry
router.post('/:id/delete', requireAdmin, requireOutageInRegion, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query('DELETE FROM outages WHERE id = $1 RETURNING *', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Outage filing not found.' });
    }
    await logEvent('warn', `Admin deleted outage entry #${id}: ${JSON.stringify(result.rows[0])}`);
    res.json({ success: true, message: 'Outage entry removed successfully.' });
  } catch (err) {
    console.error('[OUTAGES DELETE]', err);
    res.status(500).json({ error: 'Failed to delete outage.' });
  }
});

// GET /api/outages/download-excel — Download outages as CSV (Excel compatible) for a date range (Only approved entries!)
router.get('/download-excel', requireAdmin, async (req, res) => {
  const { fromDate, toDate, outageType } = req.query;

  if (!fromDate || !toDate) {
    return res.status(400).json({ error: 'From Date and To Date query parameters are mandatory.' });
  }
  // They end up in a SQL parameter and in the download's filename header;
  // anything but a plain date is refused rather than passed along.
  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
  if (!ISO_DATE.test(String(fromDate)) || !ISO_DATE.test(String(toDate))) {
    return res.status(400).json({ error: 'Dates must be in YYYY-MM-DD form.' });
  }

  try {
    // Only approved entries are downloaded!
    let query = `
      SELECT o.created_at, o.generator_name, o.unit_number, o.outage_type,
             o.outage_from, o.outage_to, o.reason
        FROM outages o
        JOIN users u ON o.username = u.username
       WHERE o.status = 'Approved' AND o.outage_from >= $1 AND o.outage_from <= $2
    `;
    const params = [fromDate, toDate + ' 23:59:59'];

    // The export is a listing like any other and stops at the region boundary.
    const exportConditions = [];
    scopeToRegion(req, 'u.region', exportConditions, params);
    if (exportConditions.length) query += ` AND ${exportConditions.join(' AND ')}`;
    if (outageType && outageType !== 'All') {
      params.push(outageType);
      query += ` AND outage_type = $${params.length}`;
    }
    query += ` ORDER BY outage_from ASC`;

    const result = await pool.query(query, params);

    // Construct CSV String
    let csv = '\ufeff'; // UTF-8 BOM for Excel compatibility
    csv += 'Timestamp,Select WBES Acronym of the Generator,Unit number,Type of outage,Outage Date & Time From,Outage Date & Time To,Reason of outage\n';

    result.rows.forEach(row => {
      const timestampStr = formatDateDMYHM(row.created_at);
      const fromStr = formatDateDMYHM(row.outage_from);
      const toStr = formatDateDMYHM(row.outage_to);

      // Escape fields containing commas or quotes. A field that starts like a
      // formula (= + - @, or a tab or carriage return before one) is prefixed
      // with an apostrophe, so a reason typed as =HYPERLINK(...) opens in
      // Excel as text rather than as a live formula (CSV injection).
      const escape = (val) => {
        if (val === null || val === undefined) return '';
        let s = String(val);
        if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
        s = s.replace(/"/g, '""');
        return s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r') ? `"${s}"` : s;
      };

      csv += `${escape(timestampStr)},${escape(row.generator_name)},${escape(row.unit_number)},${escape(row.outage_type)},${escape(fromStr)},${escape(toStr)},${escape(row.reason)}\n`;
    });

    await logEvent('info', `Admin downloaded outages CSV report for range ${fromDate} to ${toDate} (Type: ${outageType || 'All'}, Only Approved rows)`);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=outages_report_${fromDate}_to_${toDate}.csv`);
    res.send(csv);
  } catch (err) {
    console.error('[OUTAGES DOWNLOAD CSV]', err);
    res.status(500).json({ error: 'Failed to generate the outage report.' });
  }
});

module.exports = router;
