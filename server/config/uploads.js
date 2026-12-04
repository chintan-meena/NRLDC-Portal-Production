const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

/**
 * config/uploads.js — What may be uploaded to the portal.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 *  ┌─────────────────────────────────────────────────────────────────────┐
 *  │  TO ALLOW A NEW FILE TYPE, ADD ONE LINE TO THE LIST BELOW.          │
 *  │  Nothing else needs changing — the server and the browser file       │
 *  │  picker both read this list.                                         │
 *  └─────────────────────────────────────────────────────────────────────┘
 *
 * Each entry needs three things:
 *
 *   ext    the file extension, lower-case, with the dot. THIS is what decides
 *          whether a file is accepted.
 *   mime   the MIME type(s) browsers send for it. Used only as a fallback for
 *          files uploaded with no extension at all, because browsers and
 *          operating systems report these inconsistently.
 *   label  what to call it in error messages and the file picker.
 *
 * To find the MIME type of a file on a Mac:
 *     file --mime-type -b yourfile.docx
 *
 * Example — to also allow Word documents, add:
 *
 *   { ext: '.docx', label: 'Word',
 *     mime: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'] },
 *
 * After editing, restart the backend (Ctrl+C then ./start.sh). No database
 * change and no frontend change is needed.
 */

const ALLOWED_UPLOAD_TYPES = [
  {
    ext: '.pdf',
    label: 'PDF',
    mime: ['application/pdf'],
  },
  {
    ext: '.xlsx',
    label: 'Excel workbook',
    mime: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  },
  {
    ext: '.xls',
    label: 'Excel 97-2003 workbook',
    mime: ['application/vnd.ms-excel', 'application/excel', 'application/x-excel'],
  },
  // NOTE: .xlsm (macro-enabled) and .csv are deliberately NOT accepted.
  // Macro-enabled workbooks can carry executable VBA, so they are refused for
  // everyone — plant users and RLDC admins alike (both upload paths share this
  // one filter). The rule is uniform: only PDF and plain Excel (.xlsx/.xls).
];

/**
 * Largest single file accepted, in megabytes. WBES schedule exports are small;
 * this is generous. Raise it here if a legitimate upload is ever refused.
 */
const MAX_UPLOAD_MB = 25;

// ─── Everything below is derived — you should not need to edit it ───────────

const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

/** e.g. ".pdf, .xlsx, .xls, .xlsm, .csv" — for the browser's file picker. */
const ACCEPT_ATTRIBUTE = ALLOWED_UPLOAD_TYPES.map(t => t.ext).join(',');

/** e.g. "PDF, Excel workbook, ..." — for messages shown to people. */
const ALLOWED_DESCRIPTION = ALLOWED_UPLOAD_TYPES
  .map(t => `${t.label} (${t.ext})`)
  .join(', ');

function extensionOf(filename) {
  const i = String(filename).lastIndexOf('.');
  return i === -1 ? '' : String(filename).slice(i).toLowerCase();
}

/**
 * True when the file is one of the types listed above.
 *
 * The extension is authoritative: it is what determines how the file will be
 * opened by whoever downloads it, and matching on MIME as well would let a
 * .txt through simply because CSV shares text/plain. A file with no extension
 * at all falls back to its MIME type so a legitimate upload is not blocked
 * outright.
 */
function isAllowedUpload(originalname, mimetype) {
  const ext = extensionOf(originalname);
  if (ext) {
    return ALLOWED_UPLOAD_TYPES.some(t => t.ext === ext);
  }
  const mime = String(mimetype || '').toLowerCase();
  return ALLOWED_UPLOAD_TYPES.some(t => t.mime.includes(mime));
}

/** A multer fileFilter that rejects anything not in the list. */
function uploadFileFilter(req, file, cb) {
  if (isAllowedUpload(file.originalname, file.mimetype)) return cb(null, true);

  const err = new Error(
    `"${file.originalname}" is not an accepted file type. Allowed types: ${ALLOWED_DESCRIPTION}.`
  );
  err.code = 'UNSUPPORTED_FILE_TYPE';
  cb(err);
}

/**
 * Build a configured multer instance plus an error wrapper for a destination
 * directory. Both upload routes use this so the rules cannot drift apart.
 */
/**
 * Does the file's content match its extension?
 *
 * The extension and the browser's MIME type are both whatever the uploader
 * says they are, so a renamed executable or HTML page would otherwise be
 * stored and handed to an administrator as a "PDF". Each accepted type has a
 * recognisable start: PDF files open with %PDF, .xlsx/.xlsm are ZIP archives,
 * .xls is an OLE compound document, and a CSV is text with no NUL bytes.
 */
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const PDF = [0x25, 0x50, 0x44, 0x46];          // %PDF

const startsWith = (buf, bytes) => bytes.every((b, i) => buf[i] === b);

async function contentMatchesExtension(filePath, originalname) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    switch (extensionOf(originalname)) {
      case '.pdf':  return startsWith(head, PDF);
      case '.xlsx':
      case '.xlsm': return startsWith(head, ZIP);
      case '.xls':  return startsWith(head, OLE);
      case '.csv':  return !head.includes(0) && !startsWith(head, ZIP) && !startsWith(head, PDF);
      default:      return false;
    }
  } finally {
    await handle.close();
  }
}

function createUploader(destinationDir) {
  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, destinationDir),
    filename: (req, file, cb) => {
      // crypto.randomInt, not Math.random: a predictable suffix would let one
      // uploader guess another's stored filename. Kept all-digits so the stored
      // name still matches the <timestamp>-<digits>- prefix that
      // utils/filenames.js strips (and the Net Schedule name check relies on).
      // 64 random bits, so a stored name cannot be guessed.
      const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(8).readBigUInt64BE().toString();
      // Keep the characters the WBES Net Schedule naming convention is built on
      // — '@', '(' and ')' — so a file uploaded as
      //   NetSchdReportSummary@ACR@rev(137)@date.xlsx
      // still reads as one afterwards. Stripping them to '_' (as this did) left
      // an ISGS/RE filer unable to submit: isNetScheduleSummary() no longer
      // matched the stored name, and the mandatory-attachment rule refused the
      // very file they had attached. '/' and every other path- or shell-unsafe
      // character is still replaced; the unique prefix already guarantees the
      // name cannot start with a dot or collide.
      const cleanOriginalName = file.originalname.replace(/[^a-zA-Z0-9.@()_-]/g, '_');
      const finalName = uniqueSuffix + '-' + cleanOriginalName;

      // Remember what we started writing. multer streams to disk as it reads,
      // so a file that later breaches the size limit still leaves a truncated
      // copy behind unless we delete it ourselves.
      req._uploadedPaths = req._uploadedPaths || [];
      req._uploadedPaths.push(path.join(destinationDir, finalName));

      cb(null, finalName);
    },
  });

  const upload = multer({
    storage,
    fileFilter: uploadFileFilter,
    limits: { fileSize: MAX_UPLOAD_BYTES },
  });

  /** Remove anything written for a request that ended up being rejected. */
  function discardPartialUploads(req) {
    for (const p of req._uploadedPaths || []) {
      fs.promises.unlink(p).catch(() => { /* already gone */ });
    }
    req._uploadedPaths = [];
  }

  /**
   * Turn multer's rejections into a clear 400 rather than a generic 500, and
   * make sure nothing is left on disk when a request is refused.
   */
  function handleUploadErrors(handler) {
    return (req, res, next) => {
      handler(req, res, async (err) => {
        if (!err) {
          const files = req.files || (req.file ? [req.file] : []);
          try {
            for (const file of files) {
              if (!(await contentMatchesExtension(file.path, file.originalname))) {
                discardPartialUploads(req);
                return res.status(400).json({
                  error: `"${file.originalname}" does not look like the file type its name says. Allowed types: ${ALLOWED_DESCRIPTION}.`,
                });
              }
            }
          } catch (checkErr) {
            discardPartialUploads(req);
            return next(checkErr);
          }
          return next();
        }

        discardPartialUploads(req);

        if (err.code === 'UNSUPPORTED_FILE_TYPE') {
          return res.status(400).json({ error: err.message });
        }
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: `That file is too large. The limit is ${MAX_UPLOAD_MB} MB per file.` });
        }
        console.error('[UPLOAD ERROR]', err);
        return res.status(400).json({ error: err.message || 'Upload failed.' });
      });
    };
  }

  return { upload, handleUploadErrors, discardPartialUploads };
}

module.exports = {
  createUploader,
  ALLOWED_UPLOAD_TYPES,
  MAX_UPLOAD_MB,
  MAX_UPLOAD_BYTES,
  ACCEPT_ATTRIBUTE,
  ALLOWED_DESCRIPTION,
  isAllowedUpload,
  uploadFileFilter,
};
