/**
 * routes/discrepancies.js — Discrepancy CRUD endpoints
 * GET   /api/discrepancies                → list all (admin) or by user
 * POST  /api/discrepancies                → create new
 * POST  /api/discrepancies/:reqNo/process → resolve or reject (admin)
 * POST  /api/discrepancies/:reqNo/reraise → re-raise rejected/resolved
 *
 * And, for trades that cross a regional boundary:
 * POST  /api/discrepancies/:reqNo/consent         → seller's region agrees or refuses
 * POST  /api/discrepancies/:reqNo/offline-consent → buyer records consent got elsewhere
 * POST  /api/discrepancies/:reqNo/resolve-unmanned-corrector → close for an unmanned corrector
 *
 * Only GET, HEAD and POST reach the API (see index.js), so every change is a
 * POST to a path that names the action.
 */

const express = require('express');
const router = express.Router();

// Ids in the path are numbers. Anything else is answered as "not found" here,
// rather than reaching the database and coming back as a 500.
router.param('reqNo', (req, res, next, value) => (
  /^\d{1,9}$/.test(String(value)) ? next() : res.status(404).json({ error: 'That record does not exist.' })
));
const pool = require('../db');
const { logEvent } = require('../utils/log');
const { getSettings, getBoolean } = require('../utils/settings');
const { checkFilingWindow, categoriesFor, extractTypes } = require('../utils/filingWindow');
const { originalFilename, isNetScheduleSummary } = require('../utils/filenames');
const { requireAdmin, isAdmin, isSuperAdmin } = require('../middleware/auth');
const { scopeToRegion, scopeToRegionOrTradeParty, canActOnRegion, crossRegionError } = require('../middleware/region');
const { canAccessDiscrepancy } = require('../auth/fileAccess');
const { toDateString, daysSince } = require('../utils/dates');
const { parseTimeBlocks } = require('../utils/timeBlocks');
const { clampPagination } = require('../utils/pagination');
const { typeMatchPattern } = require('../utils/discrepancyTypes');
const {
  isTradeCapable, validateTrade, isInterRegional, openingState, resolveRouting,
  isSellerRegion, isBuyerRegion,
  mayConsent, mayRecordOfflineConsent, mayResolveTrade, mayResolveForUnmannedCorrector,
  isProcessable, isReraiseable, PROCESSABLE_STATUSES, RERAISEABLE_STATUSES,
} = require('../utils/trade');
const { regionCodes } = require('../utils/regionRegistry');
const path = require('path');
const fs = require('fs');
const { createUploader } = require('../config/uploads');
const ExcelJS = require('exceljs');

// Ensure upload folder exists
const uploadsDir = path.join(__dirname, '../upload');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// One entry in a discrepancy's append-only remark thread. Never edits a past
// entry — callers concatenate it onto remark_history. See schema.sql.
function remarkEntry(by, role, kind, text) {
  return { by, role, kind, text: String(text || ''), at: new Date().toISOString() };
}

// Upload rules (accepted types, size cap, cleanup) live in config/uploads.js
const { upload, handleUploadErrors } = createUploader(uploadsDir);


// canAccessDiscrepancy lives in auth/fileAccess.js, shared with the download route.

// Whole days between the correction date and today, computed in local time.
const daysDiff = daysSince;

// GET /api/discrepancies?username=xxx
router.get('/', async (req, res) => {
  const { fromDate, toDate, page = 1, limit = 50, status, category, search, type } = req.query;

  // A non-admin caller is always scoped to their own account, whatever the
  // query string asks for. Only an admin may look at another user's requests.
  const username = isAdmin(req) ? req.query.username : req.auth.username;

  try {
    // The FROM and the WHERE are built once and shared by the count and the
    // page. They used to be one string, with the count derived by replacing
    // the SELECT list — which silently broke the moment a column was added to
    // it. Keeping them separate removes that whole class of mistake.
    const fromClause = 'FROM discrepancies d JOIN users u ON d.request_by = u.username';
    const params = [];
    const conditions = [];

    // An admin's view stops at their own region; the national administrator
    // has none, and may narrow to one with ?region=. A station's view is
    // already narrower than that — its own rows — so this is the admin's
    // boundary.
    //
    // The filter is on the record's own region rather than the filer's current
    // one: a user moving between regions must not drag their filing history
    // across with them.
    //
    // A trade is the one exception, and it is the feature rather than a hole:
    // an inter-regional filing is listed by both ends, because a seller asked
    // to confirm a trade has to be able to read what they are confirming, and
    // the buyer has to be able to finish it. Both columns are NULL on every
    // ordinary filing, so nothing else widens by a single row.
    if (isAdmin(req)) {
      scopeToRegionOrTradeParty(req, { ownCol: 'd.region', tradeCols: ['d.buyer_region', 'd.seller_region'] }, conditions, params);
    }

    // Role-based visibility
    if (username) {
      const userRes = await pool.query('SELECT role, wbes_acronym, qca_name FROM users WHERE username = $1', [username]);
      if (userRes.rows.length === 0) {
        // An explicit ?username= for an account that does not exist returns
        // nothing, rather than silently falling through to the whole region.
        conditions.push('1 = 0');
      }
      if (userRes.rows.length > 0) {
        const user = userRes.rows[0];
        if (user.role === 'USER' || user.role === 'QCA') {
          if (user.qca_name) {
            params.push(username);
            conditions.push(
              `(LOWER(d.request_by) = LOWER($${params.length}) OR d.wbes_acronym IN (
                SELECT wbes_acronym FROM user_plant_assignments 
                WHERE LOWER(username) = LOWER($${params.length}) 
                  AND d.correction_for_date >= from_date 
                  AND (to_date IS NULL OR d.correction_for_date <= to_date)
              ))`
            );
          } else {
            params.push(username);
            const acronym = user.wbes_acronym || '';
            params.push(acronym);
            conditions.push(`(LOWER(d.request_by) = LOWER($${params.length - 1}) OR d.wbes_acronym = $${params.length})`);
          }
        }
      }
    }

    if (search && search.trim()) {
      const term = search.trim();

      // ILIKE throughout, so searching "transformer" finds "Transformer" — the
      // previous clause compared the free-text columns case-sensitively, which
      // meant a search over remarks almost never matched.
      params.push(`%${term}%`);
      const like = `$${params.length}`;

      // Narrowed to the columns operators actually search, each backed by a
      // trigram index (see schema.sql). The dropped columns — admin_comment,
      // rejection_reason, time_blocks, status, energy_category — forced a
      // full-table scan on every keystroke for matches nobody looked for, and
      // status/category already have their own dedicated filters below.
      const clauses = [
        `d.request_by ILIKE ${like}`,          // station / user account
        `u.name ILIKE ${like}`,                // station display name
        `d.request_content ILIKE ${like}`,     // the remarks themselves
        `d.discrepancy_type ILIKE ${like}`,    // the reason tags
        `d.wbes_acronym ILIKE ${like}`,        // plant acronym
      ];

      // A bare number is almost always a request number, so match it exactly
      // as well — searching "42" should find Req No 42, not just any text
      // containing 42.
      if (/^\d+$/.test(term)) {
        params.push(parseInt(term, 10));
        clauses.push(`d.req_no = $${params.length}`);
      }

      // "#42" is how request numbers are shown in the UI.
      const hashMatch = term.match(/^#\s*(\d+)$/);
      if (hashMatch) {
        params.push(parseInt(hashMatch[1], 10));
        clauses.push(`d.req_no = $${params.length}`);
      }

      conditions.push(`(${clauses.join(' OR ')})`);
    }

    if (fromDate) {
      params.push(fromDate);
      conditions.push(`d.correction_for_date >= $${params.length}`);
    }
    if (toDate) {
      params.push(toDate);
      conditions.push(`d.correction_for_date <= $${params.length}`);
    }

    if (status && status !== 'ALL') {
      params.push(status);
      conditions.push(`d.status = $${params.length}`);
    }

    // Discrepancy type is its own filter. It used to be squeezed through the
    // status parameter on the admin screen, which produced
    // "WHERE status = 'Real-Time Instructions…'" and therefore never matched,
    // and through the free-text search on the user screen, which matched other
    // columns too. Types are stored as <tag> markers, so match on the marker.
    if (type && type !== 'ALL') {
      params.push(typeMatchPattern(type));
      conditions.push(`d.discrepancy_type ILIKE $${params.length}`);
    }

    if (category && category !== 'both') {
      params.push(category);
      conditions.push(`d.energy_category = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';

    // The total is computed alongside the page with a window function, so the
    // list costs one query rather than two. The count and the page used to run
    // the same JOIN + WHERE (including the search scan) separately; COUNT(*)
    // OVER() counts every matching row before LIMIT, so the total is exact.
    //
    // consenter_on_portal / corrector_on_portal answer the one question the
    // screen cannot: whether the region being asked to consent, and the region
    // that must apply the fix, each have anybody who could act here. They are
    // read from the stored consenting_region / correcting_region (not buyer/
    // seller directly — which end is which depends on the seller's category).
    // consenter_on_portal decides whether the correcting region is shown
    // "waiting for ERLDC" or the offline-consent path; corrector_on_portal is
    // its mirror, letting the consenting region close a trade whose correcting
    // region is off the portal. Computing either in the browser is impossible —
    // a regional admin cannot read another region's user list.
    let baseQuery = `SELECT d.*, u.name AS request_by_name,
      COUNT(*) OVER()::int AS total_count,
      CASE WHEN d.consenting_region IS NULL THEN NULL ELSE EXISTS (
        SELECT 1 FROM users su
         WHERE su.region = d.consenting_region AND su.role = 'ADMIN' AND NOT su.locked
      ) END AS consenter_on_portal,
      CASE WHEN d.correcting_region IS NULL THEN NULL ELSE EXISTS (
        SELECT 1 FROM users su
         WHERE su.region = d.correcting_region AND su.role = 'ADMIN' AND NOT su.locked
      ) END AS corrector_on_portal
      ${fromClause}${whereClause}`;
    baseQuery += ` ORDER BY
      CASE d.status
        WHEN 'Awaiting Consent' THEN 0
        WHEN 'Pending' THEN 1
        WHEN 'Returned' THEN 2
        WHEN 'Resolved' THEN 3
        WHEN 'Rejected' THEN 4
        ELSE 5
      END ASC,
      d.req_no DESC`;

    // Bounds enforced in one place: bad/huge/negative page or limit can no
    // longer reach LIMIT/OFFSET as NaN or a negative (see utils/pagination.js).
    const { page: parsedPage, limit: parsedLimit, offset } = clampPagination({ page, limit });

    params.push(parsedLimit);
    baseQuery += ` LIMIT $${params.length}`;
    params.push(offset);
    baseQuery += ` OFFSET $${params.length}`;

    const result = await pool.query(baseQuery, params);
    // total_count is repeated on every row; read it once, then strip it so the
    // payload shape is unchanged.
    const total = result.rows.length > 0 ? result.rows[0].total_count : 0;
    const data = result.rows.map(({ total_count, ...row }) => row);
    res.json({
      data,
      total,
      page: parsedPage,
      limit: parsedLimit
    });
  } catch (err) {
    console.error('[DISC GET]', err);
    res.status(500).json({ error: 'Failed to fetch discrepancies.' });
  }
});

// POST /api/discrepancies/upload — Upload files to server/upload/
router.post('/upload', handleUploadErrors(upload.array('files')), async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.json({ success: true, filenames: [] });
    }
    const filenames = req.files.map(file => file.filename);
    res.json({ success: true, filenames });
  } catch (err) {
    console.error('[UPLOAD ERROR]', err);
    res.status(500).json({ error: 'Failed to upload files.' });
  }
});

// POST /api/discrepancies — Create new
router.post('/', async (req, res) => {
  const {
    correctionDate, timeBlocks, requestContent, discrepancyType, files, wbes_acronym,
    // A trade filing's routing data. Ignored for categories that cannot trade.
    buyerRegion, sellerRegion, buyerAcronym, sellerAcronym, gnaTgnaType, gnaTgnaNumber,
  } = req.body;

  // The filer is whoever holds the token — never a name supplied in the body.
  const username = req.auth.username;

  if (!correctionDate || !timeBlocks || !requestContent) {
    return res.status(400).json({ error: 'correctionDate, timeBlocks, and requestContent are required.' });
  }

  // Only digits, commas and ranges, each block within the 96-block day. The
  // normalised form is what gets stored, so the column stays consistent.
  const parsedBlocks = parseTimeBlocks(timeBlocks);
  if (!parsedBlocks.ok) {
    return res.status(400).json({ error: parsedBlocks.error });
  }

  try {
    // Filing rules belong to the filer's own region.
    const configResult = { rows: Object.entries(
      await getSettings(['maxDays', 'allowExtended', 'extendedMaxDays', 'postFactoCutoffDay'], req.auth.region)
    ).map(([key, value]) => ({ key, value })) };
    const config = {};
    configResult.rows.forEach(row => {
      config[row.key] = row.value;
    });

    const diff = daysDiff(correctionDate);

    // Every filing-window rule in one place: the calendar cutoff, the day
    // limit, and which categories the window admits. See utils/filingWindow.js.
    const windowCheck = checkFilingWindow({
      correctionDate,
      daysOld: diff,
      selectedTypes: discrepancyType || '',
      settings: config,
    });
    if (!windowCheck.ok) {
      await logEvent('error',
        `Discrepancy filing BLOCKED for "${username}" (${correctionDate}, ${diff} days old): ${windowCheck.error}`);
      return res.status(400).json({ error: windowCheck.error });
    }

    const userRes = await pool.query('SELECT role, energy_category, wbes_acronym FROM users WHERE username = $1', [username]);
    if (userRes.rows.length === 0) return res.status(404).json({ error: 'User not found.' });
    const userRole = userRes.rows[0].role;
    let energy_category = userRes.rows[0].energy_category || 'ISGS';
    const defaultAcronym = userRes.rows[0].wbes_acronym || '';

    // Only a QCA chooses the plant, and only among those assigned to it
    // (checked below). Everyone else files for their own registered plant;
    // naming a different one in the request is refused rather than honoured,
    // or a plant could file in another plant's name.
    if (userRole !== 'QCA' && wbes_acronym
        && String(wbes_acronym).trim().toUpperCase() !== defaultAcronym.trim().toUpperCase()) {
      await logEvent('error', `Filing BLOCKED: "${username}" tried to file for plant "${String(wbes_acronym).slice(0, 40)}", which is not their own (${defaultAcronym || 'none'}).`);
      return res.status(403).json({ error: 'You can file only for your own plant.' });
    }
    const targetAcronym = userRole === 'QCA' ? (wbes_acronym || defaultAcronym) : defaultAcronym;

    // A blocked acronym is frozen for its current holder too, not merely closed
    // to new claimants — that is the whole point of blocking one already in use.
    // The check sits here rather than in the QCA branch below because a plain
    // plant user never reaches that branch, and would otherwise keep filing.
    if (targetAcronym) {
      const blockRes = await pool.query(
        'SELECT blocked, blocked_reason FROM wbes_entities WHERE UPPER(wbes_acronym) = UPPER($1)',
        [targetAcronym]
      );
      if (blockRes.rows.length > 0 && blockRes.rows[0].blocked) {
        await logEvent('error', `Filing BLOCKED: "${username}" attempted to file for blocked plant ${targetAcronym}.`);
        return res.status(403).json({
          error: `"${targetAcronym}" has been blocked by its RLDC and cannot be filed against`
               + `${blockRes.rows[0].blocked_reason ? `: ${blockRes.rows[0].blocked_reason}` : '.'}`,
        });
      }
    }

    // An RE plant that a QCA coordinates is filed for by that QCA, not by the
    // plant's own account. When a QCA holds the plant on the correction date the
    // plant user may track those discrepancies here but not raise new ones; a
    // plant nobody coordinates on that date files for itself as before. Only
    // QCA accounts ever hold a user_plant_assignments row, so any active
    // assignment on the acronym means a QCA is managing it. The plant user's UI
    // already hides the form in this case — this is the matching server guard.
    if (userRole !== 'QCA' && targetAcronym) {
      const plantCatRes = await pool.query(
        'SELECT energy_category FROM wbes_entities WHERE UPPER(wbes_acronym) = UPPER($1)',
        [targetAcronym]
      );
      const isRePlant = plantCatRes.rows.length > 0
        ? plantCatRes.rows[0].energy_category === 'RE'
        : energy_category === 'RE';
      if (isRePlant) {
        const coordRes = await pool.query(
          `SELECT 1 FROM user_plant_assignments
            WHERE UPPER(wbes_acronym) = UPPER($1)
              AND $2::date >= from_date
              AND (to_date IS NULL OR $2::date <= to_date)
            LIMIT 1`,
          [targetAcronym, correctionDate]
        );
        if (coordRes.rows.length > 0) {
          await logEvent('error', `Filing BLOCKED: "${username}" attempted to file for QCA-managed plant ${targetAcronym} on ${correctionDate}.`);
          return res.status(403).json({
            error: `Plant "${targetAcronym}" is managed by a QCA on ${correctionDate}. `
                 + `You can track discrepancy status here, but filing is done by your QCA.`,
          });
        }
      }
    }

    if (userRole === 'QCA') {
      if (!targetAcronym) {
        return res.status(400).json({ error: 'Select the plant this discrepancy is being filed for.' });
      }

      // A QCA may only file against an RE plant currently assigned to them.
      const plantRes = await pool.query(
        'SELECT energy_category FROM wbes_entities WHERE UPPER(wbes_acronym) = UPPER($1)',
        [targetAcronym]
      );
      if (plantRes.rows.length === 0) {
        return res.status(400).json({ error: `WBES Acronym "${targetAcronym}" is not registered in the system.` });
      }
      if (plantRes.rows[0].energy_category !== 'RE') {
        await logEvent('error', `Filing BLOCKED: QCA "${username}" attempted to file for non-RE plant ${targetAcronym} (${plantRes.rows[0].energy_category}).`);
        return res.status(403).json({ error: `Plant "${targetAcronym}" is an ${plantRes.rows[0].energy_category} entity. QCAs may file only for Renewable Energy (RE) plants.` });
      }

      const heldRes = await pool.query(
        `SELECT 1 FROM user_plant_assignments
          WHERE LOWER(username) = LOWER($1)
            AND wbes_acronym = $2
            AND $3::date >= from_date
            AND (to_date IS NULL OR $3::date <= to_date)
          LIMIT 1`,
        [username, targetAcronym, correctionDate]
      );
      if (heldRes.rows.length === 0) {
        await logEvent('error', `Filing BLOCKED: QCA "${username}" is not the assigned coordinator for ${targetAcronym} on ${correctionDate}.`);
        return res.status(403).json({ error: `You are not the assigned QCA for plant "${targetAcronym}" on ${correctionDate}.` });
      }

      energy_category = plantRes.rows[0].energy_category;
    }

    // A trade filing (Traders and States) carries the trade with it: who
    // bought, who sold, in which regions, and under which GNA/T-GNA approval.
    // Where the regions differ the record does not go straight to Pending — it
    // waits on the consenting region (see resolveRouting / openingState).
    let trade = null;
    let routing = { correctingRegion: null, consentingRegion: null };
    let opening = { status: 'Pending', consentState: null };
    if (isTradeCapable(energy_category)) {
      const checked = validateTrade(
        { buyerRegion, sellerRegion, buyerAcronym, sellerAcronym, gnaTgnaType, gnaTgnaNumber },
        regionCodes()
      );
      if (!checked.ok) return res.status(400).json({ error: checked.error });
      trade = checked.trade;
      opening = openingState(trade);

      // Which end applies the fix is decided by the SELLER plant's category:
      // an RE seller is corrected in its own (seller) region with the buyer
      // consenting; a non-RE seller is corrected at the buyer's end with the
      // seller consenting. Settled here and stored, since the seller acronym may
      // live in a region that is not on this portal.
      const sellerCatRes = await pool.query(
        'SELECT energy_category FROM wbes_entities WHERE UPPER(wbes_acronym) = UPPER($1)',
        [trade.sellerAcronym]
      );
      const sellerIsRE = sellerCatRes.rows[0]?.energy_category === 'RE';
      routing = resolveRouting({
        sellerIsRE,
        buyerRegion: trade.buyerRegion,
        sellerRegion: trade.sellerRegion,
      });

      // Neither side of a trade may be a blocked acronym. These columns carry no
      // foreign key — a counterpart in a region that does not use this portal
      // still has to be nameable — so a blocked one is only caught here.
      const sides = [trade.buyerAcronym, trade.sellerAcronym].filter(Boolean);
      if (sides.length > 0) {
        const blockedSides = await pool.query(
          `SELECT wbes_acronym, blocked_reason FROM wbes_entities
            WHERE UPPER(wbes_acronym) = ANY($1::text[]) AND blocked = TRUE`,
          [sides.map(s => String(s).toUpperCase())]
        );
        if (blockedSides.rows.length > 0) {
          const b = blockedSides.rows[0];
          return res.status(403).json({
            error: `"${b.wbes_acronym}" has been blocked by its RLDC and cannot be named in a trade`
                 + `${b.blocked_reason ? `: ${b.blocked_reason}` : '.'}`,
          });
        }
      }
    } else if (buyerRegion || sellerRegion || buyerAcronym || sellerAcronym) {
      // Refused rather than ignored: silently dropping the fields would let a
      // station file something that looks like a trade and behaves like an
      // ordinary filing, which is worse than saying no.
      return res.status(400).json({
        error: 'Only a Traders or States account files a discrepancy against a trade.',
      });
    }

    // Net Schedule Report Summary rule (per region). When switched on, an ISGS
    // or RE filing must carry the WBES-downloaded summary; other attachments
    // are unrestricted, and States/Traders are never subject to it. Enforced
    // here as well as in the browser, so it is a real rule and not a hint.
    if (['ISGS', 'RE'].includes(energy_category)
        && await getBoolean('requireNetScheduleFile', req.auth.region, true)) {
      const attached = Array.isArray(files) ? files : [];
      const hasSummary = attached.some(f => isNetScheduleSummary(originalFilename(f)));
      if (!hasSummary) {
        await logEvent('warn',
          `Discrepancy filing BLOCKED for "${username}" (${correctionDate}): Net Schedule Report Summary not attached.`);
        return res.status(400).json({
          error: 'Attach the Net Schedule Report Summary (.xlsx) downloaded from WBES — its name starts with "NetSchdReportSummary@". Other supporting files are optional.',
        });
      }
    }

    const result = await pool.query(
      `INSERT INTO discrepancies (request_by, region, request_date, correction_for_date, days_diff, time_blocks, request_content, discrepancy_type, status, energy_category, files, admin_comment, admin_files, rejection_reason, resolved_time, wbes_acronym,
                                  buyer_region, seller_region, buyer_wbes_acronym, seller_wbes_acronym, consent_state,
                                  gna_tgna_type, gna_tgna_number, correcting_region, consenting_region, remark_history)
       VALUES ($1, $10, CURRENT_DATE, $2, $3, $4, $5, $6, $11, $7, $8::jsonb, '', '[]'::jsonb, '', NULL, $9,
               $12, $13, $14, $15, $16,
               $17, $18, $19, $20, $21::jsonb)
       RETURNING *`,
      [username, correctionDate, diff >= 0 ? diff : 0, parsedBlocks.normalised, requestContent, discrepancyType || '', energy_category, JSON.stringify(files || []), targetAcronym,
       // Stamped from the filer's account at the moment of filing, so the
       // record keeps the region that despatched it.
       req.auth.region,
       opening.status,
       trade?.buyerRegion || null, trade?.sellerRegion || null,
       trade?.buyerAcronym || null, trade?.sellerAcronym || null,
       opening.consentState,
       trade?.gnaTgnaType || null, trade?.gnaTgnaNumber || null,
       routing.correctingRegion, routing.consentingRegion,
       JSON.stringify([remarkEntry(username, userRole, 'filed', requestContent)])]
    );

    await logEvent('success', `Discrepancy raised: Req No ${result.rows[0].req_no} for ${correctionDate} (${energy_category})`);
    if (trade && isInterRegional(trade)) {
      // Logged into both regions' logs: the consenting region, because a ticket
      // has just arrived for it to answer, and the correcting region, because it
      // is theirs to finish afterwards.
      const line = `Inter-regional trade Req No ${result.rows[0].req_no}: `
                 + `${trade.sellerAcronym} (${trade.sellerRegion}) → ${trade.buyerAcronym} (${trade.buyerRegion}). `
                 + `Awaiting ${routing.consentingRegion}'s consent; ${routing.correctingRegion} applies the fix.`;
      await logEvent('info', line, trade.sellerRegion);
      await logEvent('info', line, trade.buyerRegion);
    }
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('[DISC POST]', err);
    res.status(500).json({ error: 'Failed to create discrepancy.' });
  }
});

// POST /api/discrepancies/:reqNo/process — Resolve, Reject, or Return
router.post('/:reqNo/process', requireAdmin, async (req, res) => {
  const { reqNo } = req.params;
  const { status, comment, adminFiles, rejectionReason, flagged, flagNote } = req.body;

  if (!['Resolved', 'Rejected', 'Returned'].includes(status)) {
    return res.status(400).json({ error: 'Status must be Resolved, Rejected, or Returned.' });
  }

  try {
    const discRes = await pool.query('SELECT * FROM discrepancies WHERE req_no = $1', [reqNo]);
    if (discRes.rows.length === 0) return res.status(404).json({ error: 'Discrepancy not found.' });

    const disc = discRes.rows[0];

    // Terminal states are final and Awaiting Consent moves through the consent
    // step, not here. Only a Pending filing — or a Returned one the RLDC is
    // closing out — may be processed. The UI already gates on this; this is the
    // matching server guard so a raw API call cannot flip a closed ticket.
    if (!isProcessable(disc.status)) {
      return res.status(409).json({ error: `This discrepancy is ${disc.status} and can no longer be processed.` });
    }

    // An admin processes their own region's filings only — plus, for a trade,
    // the ones their region is a party to.
    const partyToTrade = isBuyerRegion(disc, req.auth.region) || isSellerRegion(disc, req.auth.region);
    if (!canActOnRegion(req, disc.region) && !partyToTrade) {
      return res.status(403).json(crossRegionError(req));
    }

    // A trade that has not been consented to is not the seller's to close, and
    // one that was refused is already finished. The buyer's region answers
    // through /consent, not here — otherwise the region being asked could
    // resolve the question by resolving the ticket.
    if (disc.consent_state) {
      const allowed = mayResolveTrade({
        isNational: isSuperAdmin(req),
        actingRegion: req.auth.region,
        row: disc,
      });
      if (!allowed.ok) return res.status(409).json({ error: allowed.error });
    }

    // Flagged is a rejection judgement: it says "this filer keeps raising
    // this". Marking it on anything else would make the tracker meaningless,
    // so it is only honoured on a rejection.
    const markFlagged = status === 'Rejected' && flagged === true;

    // Record this decision in the thread: the return/resolution comment, or the
    // rejection reason, attributed to the RLDC and dated.
    const kind = status === 'Resolved' ? 'resolved' : status === 'Returned' ? 'returned' : 'rejected';
    const entryText = status === 'Rejected' ? (rejectionReason || '') : (comment || '');
    const entry = remarkEntry(req.auth.username, req.auth.role, kind, entryText);

    // The status guard is repeated in the WHERE so the transition is atomic: if
    // another request moved the row out of a processable state between the read
    // above and this write, no row matches and we report the conflict rather
    // than overwriting a decision.
    const result = await pool.query(
      `UPDATE discrepancies
          SET status = $1, admin_comment = $2, admin_files = $3::jsonb,
              rejection_reason = $4, resolved_time = NOW(),
              flagged = $6, flag_note = $7,
              remark_history = remark_history || $8::jsonb
        WHERE req_no = $5 AND status = ANY($9::text[]) RETURNING *`,
      [status, comment || '', JSON.stringify(adminFiles || []), rejectionReason || '', reqNo,
       markFlagged, markFlagged ? String(flagNote || '').slice(0, 500) : '',
       JSON.stringify([entry]), PROCESSABLE_STATUSES]
    );
    if (result.rowCount === 0) {
      return res.status(409).json({ error: 'This discrepancy changed status and can no longer be processed. Reload and try again.' });
    }

    if (markFlagged) {
      await logEvent('warn',
        `Req No ${reqNo} rejected by "${req.auth.username}" and marked FLAGGED for "${disc.request_by}".`,
        disc.region);
    }

    await logEvent('success', `Admin "${req.auth.username}" processed discrepancy Req No ${reqNo} as "${status.toUpperCase()}"`);

    // Log simulated email
    const userRes = await pool.query('SELECT email FROM users WHERE username = $1', [disc.request_by]);
    const email = userRes.rows[0]?.email || 'station@utility.in';
    const statusText = status === 'Resolved' ? 'Cleared' : (status === 'Returned' ? 'Returned for Review' : 'Rejected');
    await logEvent('info', `[EMAIL SYSTEM] Dispatched to <${email}>:\nSubject: NRLDC Scheduling Discrepancy Update: Req No ${reqNo}\nBody: The discrepancy status is now: ${statusText}. ${status === 'Returned' ? 'Reason: ' + comment : 'Kindly check and report if discrepancy still exists.'}`);

    res.json(result.rows[0]);
  } catch (err) {
    console.error('[DISC PROCESS]', err);
    res.status(500).json({ error: 'Failed to process discrepancy.' });
  }
});

// POST /api/discrepancies/:reqNo/consent — the consenting region answers.
//
// Consent is not approval of the correction. It says only "yes, this trade was
// ours" — the correcting region (decided by the seller's category; see
// utils/trade.js) still has to judge the discrepancy itself and apply the fix.
// A refusal, on the other hand, ends the ticket: if the trade is disowned there
// is nothing left to correct.
router.post('/:reqNo/consent', requireAdmin, async (req, res) => {
  const { reqNo } = req.params;
  const { decision, remark } = req.body || {};

  if (!['consent', 'refuse'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be "consent" or "refuse".' });
  }
  // A refusal closes someone else's ticket, so it has to say why.
  if (decision === 'refuse' && !String(remark || '').trim()) {
    return res.status(400).json({ error: 'Say why the trade is being refused — the filer sees this.' });
  }

  try {
    const discRes = await pool.query('SELECT * FROM discrepancies WHERE req_no = $1', [reqNo]);
    if (discRes.rows.length === 0) return res.status(404).json({ error: 'Discrepancy not found.' });
    const disc = discRes.rows[0];

    // The consenting region answers (the one NOT applying the fix). The
    // national administrator may answer for it, which is the only way a ticket
    // against an unresponsive centre ever moves.
    const answer = mayConsent({ isNational: isSuperAdmin(req), actingRegion: req.auth.region, row: disc });
    if (!answer.ok) {
      return res.status(answer.error.includes('not waiting') ? 409 : 403).json({ error: answer.error });
    }

    const consented = decision === 'consent';
    const entry = remarkEntry(
      req.auth.username, req.auth.role,
      consented ? 'consented' : 'denied',
      consented ? 'Consented for correction.' : String(remark || '')
    );
    // consent_state is re-checked in the WHERE so two admins answering at once
    // cannot both record a decision — the second finds no Awaiting row.
    const result = await pool.query(
      `UPDATE discrepancies
          SET consent_state = $1, consent_mode = 'portal', consent_by = $2, consent_at = NOW(),
              consent_remark = $3,
              status = $4,
              rejection_reason = CASE WHEN $5::boolean THEN '' ELSE $3 END,
              resolved_time = CASE WHEN $5::boolean THEN resolved_time ELSE NOW() END,
              remark_history = remark_history || $7::jsonb
        WHERE req_no = $6 AND consent_state = 'Awaiting'
      RETURNING *`,
      [consented ? 'Consented' : 'Refused', req.auth.username, String(remark || '').slice(0, 1000),
       consented ? 'Pending' : 'Rejected', consented, reqNo,
       JSON.stringify([entry])]
    );
    if (result.rowCount === 0) {
      return res.status(409).json({ error: 'This trade is no longer awaiting consent. Reload and try again.' });
    }

    const line = consented
      ? `Req No ${reqNo}: ${disc.consenting_region} consented to the trade. ${disc.correcting_region} to apply the fix.`
      : `Req No ${reqNo}: ${disc.consenting_region} refused the trade. Ticket closed.`;
    for (const r of new Set([disc.buyer_region, disc.seller_region].filter(Boolean))) {
      await logEvent(consented ? 'success' : 'warn', line, r);
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('[DISC CONSENT]', err);
    res.status(500).json({ error: 'Failed to record the decision.' });
  }
});

// POST /api/discrepancies/:reqNo/offline-consent — bypass the consenting
// region's on-portal consent.
//
// When the consenting region is unavailable or has not approved on the portal,
// the correcting region records the consent it obtained off the portal — on the
// telephone, or by email — and the ticket is resolved in the same step. This is
// the one action it takes: there is no separate "apply the fix" afterwards,
// because bypassing an unresponsive counterpart and closing the ticket are the
// same decision.
//
// The remark is mandatory, and enforced by the database as well as by this
// handler: a bypass with no explanation is indistinguishable from a region
// quietly consenting to its own trade. The attachment is optional — proof is
// better evidence than a sentence, but a sentence is better than nothing and
// requiring a PDF would make the honest path the hard one.
router.post('/:reqNo/offline-consent', requireAdmin, async (req, res) => {
  const { reqNo } = req.params;
  const { remark, files } = req.body || {};

  const note = String(remark || '').trim();
  if (!note) {
    return res.status(400).json({
      error: 'Record how consent was obtained — who agreed, and when. This is the only evidence the ticket will carry.',
    });
  }

  try {
    const discRes = await pool.query('SELECT * FROM discrepancies WHERE req_no = $1', [reqNo]);
    if (discRes.rows.length === 0) return res.status(404).json({ error: 'Discrepancy not found.' });
    const disc = discRes.rows[0];

    const permitted = mayRecordOfflineConsent({
      isNational: isSuperAdmin(req),
      actingRegion: req.auth.region,
      row: disc,
    });
    if (!permitted.ok) {
      return res.status(permitted.error.includes('not waiting') ? 409 : 403).json({ error: permitted.error });
    }

    // One step: the offline consent is recorded and the discrepancy is
    // resolved together. resolved_time stamps the close, exactly as the
    // ordinary Resolve path does.
    const result = await pool.query(
      `UPDATE discrepancies
          SET consent_state = 'Consented', consent_mode = 'offline', consent_by = $1,
              consent_at = NOW(), consent_remark = $2, consent_files = $3::jsonb,
              status = 'Resolved', resolved_time = NOW()
        WHERE req_no = $4 AND consent_state = 'Awaiting'
      RETURNING *`,
      [req.auth.username, note.slice(0, 1000), JSON.stringify(files || []), reqNo]
    );
    if (result.rowCount === 0) {
      return res.status(409).json({ error: 'This trade is no longer awaiting consent. Reload and try again.' });
    }

    // Recorded at warn level on purpose. It is a legitimate step, but it is
    // one region deciding on another's behalf and closing the ticket on it, so
    // it should be findable in the log without knowing to look for it.
    const line = `Req No ${reqNo}: ${disc.correcting_region} bypassed ${disc.consenting_region}'s consent `
               + `(offline) and resolved the ticket — by "${req.auth.username}", `
               + `${files?.length || 0} attachment(s). Remark: ${note.slice(0, 200)}`;
    for (const r of new Set([disc.buyer_region, disc.seller_region].filter(Boolean))) {
      await logEvent('warn', line, r);
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('[DISC OFFLINE CONSENT]', err);
    res.status(500).json({ error: 'Failed to record the offline consent.' });
  }
});

// POST /api/discrepancies/:reqNo/resolve-unmanned-corrector — the consenting
// region closes a trade whose CORRECTING region has no administrator.
//
// The mirror of /offline-consent. The correcting region normally applies the
// fix and closes the ticket, but when it is off the portal (no unlocked admin)
// nobody but the national account can — the ticket is stranded. This lets the
// consenting region, which IS on the portal, close it on the correcting
// region's behalf once the scheduling fix has been coordinated off the portal.
//
// Gated strictly on the correcting region being unmanned — checked against the
// users table, not a cached flag, because closing a ticket on another region's
// behalf must not run on stale data. The remark is mandatory and the action is
// logged at warn level, exactly like the offline-consent bypass: one region is
// closing a ticket the other owns.
router.post('/:reqNo/resolve-unmanned-corrector', requireAdmin, async (req, res) => {
  const { reqNo } = req.params;
  const { remark, files } = req.body || {};

  const note = String(remark || '').trim();
  if (!note) {
    return res.status(400).json({
      error: 'Record how the correcting region applied the fix off the portal — who, and when. This is the only evidence the ticket will carry.',
    });
  }

  try {
    const discRes = await pool.query('SELECT * FROM discrepancies WHERE req_no = $1', [reqNo]);
    if (discRes.rows.length === 0) return res.status(404).json({ error: 'Discrepancy not found.' });
    const disc = discRes.rows[0];

    // Only inter-regional trades reach this path; everything else resolves the
    // ordinary way through /process.
    if (!disc.consent_state) {
      return res.status(409).json({ error: 'This is not an inter-regional trade; resolve it the usual way.' });
    }

    const adminRes = await pool.query(
      `SELECT EXISTS (
         SELECT 1 FROM users WHERE region = $1 AND role = 'ADMIN' AND NOT locked
       ) AS on_portal`,
      [disc.correcting_region]
    );
    const correctorOnPortal = adminRes.rows[0].on_portal;

    const permitted = mayResolveForUnmannedCorrector({
      isNational: isSuperAdmin(req),
      actingRegion: req.auth.region,
      row: disc,
      correctorOnPortal,
    });
    if (!permitted.ok) {
      return res.status(permitted.error.includes('closed') ? 409 : 403).json({ error: permitted.error });
    }

    const entry = remarkEntry(req.auth.username, req.auth.role, 'resolved', note);

    // Works whether the trade is still Awaiting the consenter's decision (the
    // consenter is acting now, so its consent is recorded in the same step) or
    // already Consented (only the close remains). consent fields are only
    // written on the Awaiting→Consented transition, so a consent already on
    // record is left untouched. A terminal row matches nothing.
    const result = await pool.query(
      `UPDATE discrepancies
          SET status = 'Resolved', resolved_time = NOW(), admin_comment = $2,
              consent_state  = 'Consented',
              consent_mode   = CASE WHEN consent_state = 'Awaiting' THEN 'offline'  ELSE consent_mode   END,
              consent_by     = CASE WHEN consent_state = 'Awaiting' THEN $1         ELSE consent_by     END,
              consent_at     = CASE WHEN consent_state = 'Awaiting' THEN NOW()      ELSE consent_at     END,
              consent_remark = CASE WHEN consent_state = 'Awaiting' THEN $2         ELSE consent_remark END,
              consent_files  = CASE WHEN consent_state = 'Awaiting' THEN $3::jsonb  ELSE consent_files  END,
              remark_history = remark_history || $5::jsonb
        WHERE req_no = $4 AND status IN ('Pending', 'Returned', 'Awaiting Consent')
      RETURNING *`,
      [req.auth.username, note.slice(0, 1000), JSON.stringify(files || []), reqNo, JSON.stringify([entry])]
    );
    if (result.rowCount === 0) {
      return res.status(409).json({ error: 'This trade can no longer be resolved. Reload and try again.' });
    }

    const line = `Req No ${reqNo}: ${disc.consenting_region} resolved the trade on behalf of `
               + `${disc.correcting_region}, which is off the portal — by "${req.auth.username}", `
               + `${files?.length || 0} attachment(s). Remark: ${note.slice(0, 200)}`;
    for (const r of new Set([disc.buyer_region, disc.seller_region].filter(Boolean))) {
      await logEvent('warn', line, r);
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('[DISC RESOLVE UNMANNED CORRECTOR]', err);
    res.status(500).json({ error: 'Failed to resolve the trade.' });
  }
});

// POST /api/discrepancies/:reqNo/reraise — Re-raise
router.post('/:reqNo/reraise', async (req, res) => {
  const { reqNo } = req.params;
  const { requestContent, discrepancyType, files } = req.body;
  const username = req.auth.username;

  try {
    const configResult = { rows: Object.entries(
      await getSettings(['reraiseWindow', 'reraiseLimit', 'maxDays'], req.auth.region)
    ).map(([key, value]) => ({ key, value })) };
    const config = {};
    configResult.rows.forEach(row => {
      config[row.key] = row.value;
    });

    const reraiseWindow = parseInt(config.reraiseWindow || '45');
    const reraiseLimit = parseInt(config.reraiseLimit || '2');
    const maxDays = parseInt(config.maxDays || '5', 10);

    const discRes = await pool.query('SELECT * FROM discrepancies WHERE req_no = $1', [reqNo]);
    if (discRes.rows.length === 0) return res.status(404).json({ error: 'Discrepancy not found.' });

    const disc = discRes.rows[0];

    if (isAdmin(req)) {
      if (!canActOnRegion(req, disc.region)) return res.status(403).json(crossRegionError(req));
    } else if (!(await canAccessDiscrepancy(req, disc))) {
      return res.status(403).json({ error: 'You may only re-raise your own discrepancies.' });
    }

    const diff = daysDiff(disc.correction_for_date);

    if (diff > reraiseWindow) {
      await logEvent('error', `Re-raise BLOCKED: Req No ${reqNo} date ${disc.correction_for_date} is ${diff} days old (reraiseWindow: ${reraiseWindow})`);
      return res.status(400).json({ error: `Cannot re-raise — correction date is older than the configured limit of ${reraiseWindow} days.` });
    }

    if (disc.reraise_count >= reraiseLimit) {
      await logEvent('error', `Re-raise BLOCKED: Req No ${reqNo} count ${disc.reraise_count} has reached limit ${reraiseLimit}`);
      return res.status(400).json({ error: `Cannot re-raise — you have reached the maximum allowed limit of ${reraiseLimit} re-raises for this discrepancy.` });
    }

    // Only a decided filing may be re-raised. A Pending or Awaiting-Consent one
    // is still in play — re-raising it would reset a filing nobody has answered
    // and, for a trade, spin it back through consent needlessly. The UI only
    // offers re-raise on these states; this is the matching server guard.
    if (!isReraiseable(disc.status)) {
      return res.status(409).json({ error: 'Only a returned, rejected or resolved discrepancy can be re-raised.' });
    }

    // A re-raise runs on its own wider window (reraiseWindow), but it must not
    // become a way to slip in a discrepancy type the filing-window category rule
    // would refuse for this filing's age. Beyond maxDays only the restricted
    // categories are admissible — the same gate POST / applies at filing time.
    // The day-limit and calendar-cutoff gates are deliberately NOT re-applied
    // here; the re-raise window governs how old a filing may be re-raised.
    const cats = categoriesFor(diff, maxDays);
    if (!cats.all) {
      const disallowed = extractTypes(discrepancyType).filter(c => !cats.allowed.includes(c));
      if (disallowed.length > 0) {
        const list = (a) => a.map(c => `"${c}"`).join(' or ');
        await logEvent('warn',
          `Re-raise BLOCKED: Req No ${reqNo} (${diff} days old) — type(s) ${disallowed.join(', ')} not allowed beyond ${maxDays} days.`);
        return res.status(400).json({
          error: `This filing is ${diff} days old. Beyond ${maxDays} days only ${list(cats.allowed)} may be re-raised — `
               + `${list(disallowed)} ${disallowed.length === 1 ? 'is' : 'are'} no longer available for this date.`,
        });
      }
    }

    // Merge new files into existing files JSON array
    const existingFiles = Array.isArray(disc.files) ? disc.files : [];
    const newFiles = Array.isArray(files) ? files : [];
    const mergedFiles = [...existingFiles, ...newFiles];

    // A re-raised inter-regional trade must go back through consent — otherwise a
    // filing that was consented (or refused) once would slip straight to Pending
    // and bypass the consenting region on every subsequent round. Reset it to
    // Awaiting and clear the prior consent trail; an ordinary filing just
    // re-opens as Pending. The trade route columns (buyer/seller/correcting/
    // consenting/GNA) are left intact.
    const interRegional = !!(disc.buyer_region && disc.seller_region
      && disc.buyer_region !== disc.seller_region);
    const newStatus = interRegional ? 'Awaiting Consent' : 'Pending';
    const entry = remarkEntry(username, req.auth.role, 'reraised', requestContent);

    const result = await pool.query(
      `UPDATE discrepancies SET
         status = $6,
         request_date = CURRENT_DATE,
         days_diff = $1,
         request_content = $2,
         discrepancy_type = $3,
         files = $4::jsonb,
         rejection_reason = '',
         resolved_time = NULL,
         reraise_count = reraise_count + 1,
         consent_state  = CASE WHEN $7::boolean THEN 'Awaiting'   ELSE consent_state  END,
         consent_mode   = CASE WHEN $7::boolean THEN NULL         ELSE consent_mode   END,
         consent_by     = CASE WHEN $7::boolean THEN NULL         ELSE consent_by     END,
         consent_at     = CASE WHEN $7::boolean THEN NULL         ELSE consent_at     END,
         consent_remark = CASE WHEN $7::boolean THEN ''           ELSE consent_remark END,
         consent_files  = CASE WHEN $7::boolean THEN '[]'::jsonb  ELSE consent_files  END,
         remark_history = remark_history || $8::jsonb
       WHERE req_no = $5 AND status = ANY($9::text[]) RETURNING *`,
      [diff >= 0 ? diff : 0, requestContent, discrepancyType, JSON.stringify(mergedFiles), reqNo,
       newStatus, interRegional, JSON.stringify([entry]), RERAISEABLE_STATUSES]
    );
    if (result.rowCount === 0) {
      return res.status(409).json({ error: 'This discrepancy changed status and can no longer be re-raised. Reload and try again.' });
    }

    await logEvent('success', `Discrepancy Req No ${reqNo} successfully RE-RAISED by user "${username}" (Count: ${result.rows[0].reraise_count}/${reraiseLimit})`);
    res.json(result.rows[0]);
  } catch (err) {
    console.error('[DISC RERAISE]', err);
    res.status(500).json({ error: 'Failed to re-raise discrepancy.' });
  }
});

// GET /api/discrepancies/:reqNo/export-excel — Export discrepancy schedule as standardized Excel
router.get('/:reqNo/export-excel', async (req, res) => {
  const { reqNo } = req.params;
  try {
    const discRes = await pool.query('SELECT * FROM discrepancies WHERE req_no = $1', [reqNo]);
    if (discRes.rows.length === 0) {
      return res.status(404).json({ error: 'Discrepancy not found.' });
    }
    const disc = discRes.rows[0];

    if (isAdmin(req)) {
      if (!canActOnRegion(req, disc.region)) return res.status(403).json(crossRegionError(req));
    } else if (!(await canAccessDiscrepancy(req, disc))) {
      return res.status(403).json({ error: 'You do not have access to this discrepancy.' });
    }

    // Blocks were validated on the way in, so this should always parse; if an
    // older row predates validation, fall back to an empty set rather than
    // failing the export.
    const parsed = parseTimeBlocks(disc.time_blocks);
    const affectedBlocks = new Set(parsed.ok ? parsed.blocks : []);

    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Schedule Discrepancy');

    worksheet.columns = [
      { header: 'Block', key: 'block', width: 8 },
      { header: 'Start Time', key: 'startTime', width: 12 },
      { header: 'End Time', key: 'endTime', width: 12 },
      { header: 'DC (MW)', key: 'dc', width: 12 },
      { header: 'Entitlement (MW)', key: 'entitlement', width: 18 },
      { header: 'Requisition (MW)', key: 'requisition', width: 18 },
      { header: 'SG (Schedule) (MW)', key: 'sg', width: 22 },
      { header: 'SG_Required (Revised) (MW)', key: 'sgRequired', width: 26 },
      { header: 'Deviation (MW)', key: 'deviation', width: 15 },
      { header: 'Type', key: 'type', width: 15 },
      { header: 'Status', key: 'status', width: 12 },
      { header: 'Total (MW)', key: 'total', width: 12 },
      { header: 'User Edits (Col M)', key: 'userEdits', width: 20 },
      { header: 'User Remarks (Col N)', key: 'userRemarks', width: 30 }
    ];

    // Header Meta rows
    worksheet.insertRow(1, ['NRLDC SCHEDULE DISCREPANCY PORTAL REPORT']);
    worksheet.insertRow(2, ['Request Number', `#${disc.req_no}`, 'Station', disc.request_by]);
    worksheet.insertRow(3, ['Correction Date', toDateString(disc.correction_for_date), 'Status', disc.status]);
    worksheet.insertRow(4, ['Remarks', disc.request_content]);
    worksheet.insertRow(5, ['Note', 'Schedule values are not held by this portal — complete columns D to N from your WBES records. Blocks flagged by this request are shaded.']);
    worksheet.insertRow(6, []); // blank row

    worksheet.getRow(1).font = { name: 'Arial', size: 16, bold: true, color: { argb: 'FF1E3A8A' } };
    for (let r = 2; r <= 4; r++) {
      worksheet.getRow(r).font = { name: 'Arial', size: 10, bold: true };
    }
    worksheet.getRow(5).font = { name: 'Arial', size: 9, italic: true, color: { argb: 'FF92400E' } };

    // worksheet.columns wrote its header at row 1; the six inserted meta rows
    // pushed it down to row 7, which is where the real header is written.
    const headerRow = worksheet.getRow(7);
    headerRow.values = [
      'Block', 'Start Time', 'End Time', 'DC (MW)', 'Entitlement (MW)', 'Requisition (MW)', 
      'SG (Schedule) (MW)', 'SG_Required (Revised) (MW)', 'Deviation (MW)', 'Type', 'Status', 'Total (MW)',
      'User Edits (Col M)', 'User Remarks (Col N)'
    ];
    headerRow.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.eachCell(cell => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });

    // Generate all 96 blocks of the day.
    //
    // The portal does not hold DC / entitlement / requisition / schedule
    // values — those live in the WBES scheduling system — so the numeric
    // columns are deliberately left blank for the station to populate from
    // its own records. Only the block timings and which blocks the request
    // flagged are filled in here, because those are the facts we actually
    // have. Never substitute placeholder figures: a report that looks like
    // real schedule data but is not would be worse than an empty one.
    for (let i = 1; i <= 96; i++) {
      const startHour = Math.floor(((i - 1) * 15) / 60);
      const startMin = ((i - 1) * 15) % 60;
      const endHour = Math.floor((i * 15) / 60);
      const endMin = (i * 15) % 60;

      const pad = (n) => String(n).padStart(2, '0');
      const startStr = `${pad(startHour)}:${pad(startMin)}`;
      const endStr = `${pad(endHour)}:${pad(endMin)}`;

      const isAffected = affectedBlocks.has(i);

      const rowData = {
        block: i,
        startTime: startStr,
        endTime: endStr,
        dc: '',
        entitlement: '',
        requisition: '',
        sg: '',
        sgRequired: '',
        deviation: '',
        type: isAffected ? 'Discrepancy' : '',
        status: isAffected ? 'Flagged' : '',
        total: '',
        userEdits: '',
        userRemarks: ''
      };

      const row = worksheet.addRow(rowData);

      // Formatting and protection configuration
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        cell.font = { name: 'Arial', size: 9 };
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
        };

        // Columns A–C (block timings) are reference data and stay locked.
        // Columns D–N are for the station to complete.
        if (colNumber <= 3) {
          cell.protection = { locked: true };
        } else {
          cell.protection = { locked: false };
        }

        // Highlight the blocks this request flagged.
        if (isAffected && colNumber <= 11) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
          if (colNumber === 10 || colNumber === 11) {
            cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFB91C1C' } };
          }
        }
      });
    }

    // Protect worksheet
    await worksheet.protect('nrldc_export_pass', {
      selectLockedCells: true,
      selectUnlockedCells: true
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=discrepancy_report_req_${disc.req_no}.xlsx`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('[EXCEL EXPORT ERROR]', err);
    res.status(500).json({ error: 'Failed to generate the Excel report.' });
  }
});

// GET /api/discrepancies/flagged-tracker — who is repeatedly filing what
//
// The proportion is (filings the RLDC marked flagged when rejecting) over
// (total filings), across a rolling window — 30 days by default. Nothing here
// is inferred: the numerator counts only what a despatch centre actually
// marked, so the report says what the RLDC decided rather than what the portal
// guessed.
//
// Region-scoped like every other admin listing.
router.get('/flagged-tracker', requireAdmin, async (req, res) => {
  const days = Math.min(365, Math.max(1, parseInt(req.query.days || '30', 10) || 30));
  const { fromDate, toDate } = req.query;

  try {
    const region = req.auth.region || null;
    const threshold = parseInt(
      (await getSettings(['flaggedThresholdPercent'], region)).flaggedThresholdPercent || '40', 10
    );

    const params = [];
    const conditions = [];
    scopeToRegion(req, 'd.region', conditions, params);

    // An explicit range wins over the rolling window, for the monthly report.
    if (fromDate && toDate) {
      params.push(fromDate); const f = params.length;
      params.push(toDate);   const t = params.length;
      conditions.push(`d.request_date BETWEEN $${f} AND $${t}`);
    } else {
      params.push(days);
      conditions.push(`d.request_date >= CURRENT_DATE - ($${params.length} || ' days')::interval`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(`
      SELECT d.request_by                                             AS username,
             u.name                                                   AS filer_name,
             u.wbes_acronym,
             u.energy_category,
             d.region,
             count(*)::int                                            AS total_filings,
             count(*) FILTER (WHERE d.flagged)::int                  AS flagged_count,
             count(*) FILTER (WHERE d.status = 'Rejected')::int        AS rejected_count,
             ROUND(100.0 * count(*) FILTER (WHERE d.flagged) / NULLIF(count(*), 0), 1) AS flagged_percent,
             string_agg(DISTINCT d.discrepancy_type, ' | ')
               FILTER (WHERE d.flagged)                              AS flagged_types,
             string_agg(DISTINCT NULLIF(d.flag_note, ''), ' | ')
               FILTER (WHERE d.flagged)                              AS flag_notes,
             max(d.request_date)                                      AS last_filed
        FROM discrepancies d
        JOIN users u ON d.request_by = u.username
        ${where}
       GROUP BY d.request_by, u.name, u.wbes_acronym, u.energy_category, d.region
      HAVING count(*) FILTER (WHERE d.flagged) > 0
       ORDER BY flagged_percent DESC NULLS LAST, flagged_count DESC
    `, params);

    res.json({
      thresholdPercent: threshold,
      windowDays: fromDate && toDate ? null : days,
      from: fromDate || null,
      to: toDate || null,
      rows: result.rows.map(r => ({
        ...r,
        flagged_percent: Number(r.flagged_percent),
        // Flagged is the report's judgement; marking is the RLDC's.
        flagged: Number(r.flagged_percent) >= threshold,
      })),
    });
  } catch (err) {
    console.error('[FLAGGED TRACKER]', err);
    res.status(500).json({ error: 'Failed to build the flagged filing report.' });
  }
});

module.exports = router;
