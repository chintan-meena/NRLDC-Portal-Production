import { useState } from 'react';
import { decideConsent, recordOfflineConsent, resolveUnmannedCorrector, uploadFiles, downloadFile } from '../services/db';
import { consentSummary, isTrade } from '../utils/trade';
import { originalFilename } from '../utils/filenames';
import { ACCEPT_ATTRIBUTE, MAX_UPLOAD_MB, validateFiles } from '../utils/uploads';
import { Handshake, Clock, XCircle, PhoneOutgoing, Paperclip, ArrowRight } from 'lucide-react';
import { formatDateDMYHM } from '../utils/format';
import { Banner } from './Feedback';

/**
 * ConsentPanel — the step where two regions have to agree.
 *
 * Shown on any discrepancy raised against a trade. It has to answer three
 * questions at a glance, because the reader may be either region or neither:
 * what the trade was, where the consent has got to, and whether the person
 * looking at it is the one holding it up.
 *
 * The three states are the consenting region deciding, having denied, and
 * having consented. Only the first has actions, and which actions depend on who
 * is looking. Which region consents and which corrects is decided on the server
 * from the seller's category and carried on the row.
 */
export default function ConsentPanel({ request, currentUser, onDone, notify }) {
  const [mode, setMode] = useState(null);      // 'refuse' | 'offline'
  const [remark, setRemark] = useState('');
  const [proof, setProof] = useState([]);
  const [busy, setBusy] = useState(false);
  // Errors from a consent action show here, inside the panel, not on the
  // page-top banner that sits behind the open discrepancy modal.
  const [panelError, setPanelError] = useState('');

  if (!isTrade(request)) return null;

  const viewerRegion = currentUser.region;
  const isNational = currentUser.role === 'SUPERADMIN';
  const summary = consentSummary(request, viewerRegion);

  // An intra-regional trade carries no consent state at all: there is nobody
  // to ask. The route is still worth showing, so the reader can see why a
  // filing from a trader names two entities.
  if (!summary) {
    return (
      <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '10px' }}>
        <span style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', display: 'block', marginBottom: '6px' }}>
          Trade
        </span>
        <span className="trade-route">
          <span className="mono">{request.seller_wbes_acronym}</span>
          <ArrowRight size={13} />
          <span className="mono">{request.buyer_wbes_acronym}</span>
          <span className="region-badge">{request.buyer_region}</span>
        </span>
        <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: '6px 0 0' }}>
          Both ends are inside {request.buyer_region}, so no other region has to consent.
        </p>
      </div>
    );
  }

  const awaiting = request.consent_state === 'Awaiting';
  const iAmConsenter = viewerRegion === request.consenting_region;
  const iAmCorrector = viewerRegion === request.correcting_region;
  // The consenting region approves on the portal. The correcting region may
  // bypass that whenever the trade is still awaiting consent — whether the
  // consenter has no account here or simply has not answered. National may too.
  const consenterCanAnswer = request.consenter_on_portal !== false;
  const mayRecordOffline = awaiting && (isNational || iAmCorrector);
  // The mirror of the offline bypass: the correcting region has no admin here,
  // so it cannot apply the fix and close the ticket itself. Once consent is on
  // record, the consenting region (or national) closes it on its behalf.
  const correctorCanAnswer = request.corrector_on_portal !== false;
  const mayResolveForCorrector = request.consent_state === 'Consented'
    && !['Resolved', 'Rejected'].includes(request.status)
    && !correctorCanAnswer
    && (isNational || iAmConsenter);

  const Icon = summary.tone === 'pending' ? Clock : summary.tone === 'rejected' ? XCircle : Handshake;

  const run = async (fn, success) => {
    setBusy(true);
    setPanelError('');
    try {
      await fn();
      notify('success', success);
      setMode(null); setRemark(''); setProof([]);
      await onDone();
    } catch (err) {
      setPanelError(err.message || 'Could not record that.');
    } finally {
      setBusy(false);
    }
  };

  const submitOffline = async () => {
    setPanelError('');
    if (!remark.trim()) { setPanelError('Record who agreed, and when. This is the only evidence the ticket will carry.'); return; }
    const badFile = validateFiles(proof);   // returns the message, or null
    if (badFile) { setPanelError(badFile); return; }

    let names = [];
    if (proof.length > 0) {
      const form = new FormData();
      proof.forEach(f => form.append('files', f));
      const res = await uploadFiles(form);
      if (res.success) names = res.filenames;
    }
    await run(
      () => recordOfflineConsent(request.req_no, remark.trim(), names),
      `${request.consenting_region}’s consent bypassed and the discrepancy resolved.`
    );
  };

  const submitResolveForCorrector = async () => {
    setPanelError('');
    if (!remark.trim()) { setPanelError('Name who applied the fix and when. This is the only evidence the ticket will carry.'); return; }
    const badFile = validateFiles(proof);   // returns the message, or null
    if (badFile) { setPanelError(badFile); return; }

    let names = [];
    if (proof.length > 0) {
      const form = new FormData();
      proof.forEach(f => form.append('files', f));
      const res = await uploadFiles(form);
      if (res.success) names = res.filenames;
    }
    await run(
      () => resolveUnmannedCorrector(request.req_no, remark.trim(), names),
      `Trade resolved on behalf of ${request.correcting_region}.`
    );
  };

  return (
    <div className={`consent-panel ${summary.tone}`}>
      <Icon size={17} />
      <div style={{ flex: 1 }}>
        <strong>
          {summary.label}
          {request.consent_mode === 'offline' && (
            <span className="consent-offline-mark"><PhoneOutgoing size={10} /> off-portal</span>
          )}
        </strong>
        <p>{summary.detail}</p>

        <p style={{ marginTop: '8px' }}>
          <span className="trade-route">
            <span style={{ color: 'var(--text-muted)' }}>Seller</span>
            <span className="mono">{request.seller_wbes_acronym}</span>
            <span className="region-badge">{request.seller_region}</span>
            <ArrowRight size={13} />
            <span style={{ color: 'var(--text-muted)' }}>Buyer</span>
            <span className="mono">{request.buyer_wbes_acronym}</span>
            <span className="region-badge">{request.buyer_region}</span>
          </span>
        </p>
        {request.gna_tgna_number && (
          <p style={{ marginTop: '4px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            Approval: <strong>{request.gna_tgna_type}</strong> · {request.gna_tgna_number}
          </p>
        )}

        {/* What was actually agreed, once it has been. Kept visible after the
            ticket moves on, because by then the status says only "Pending". */}
        {request.consent_state !== 'Awaiting' && request.consent_remark && (
          <p style={{ marginTop: '8px' }}>
            <span style={{ color: 'var(--text-muted)' }}>
              {request.consent_by} · {formatDateDMYHM(request.consent_at)}
            </span>
            <br />“{request.consent_remark}”
          </p>
        )}

        {request.consent_files?.length > 0 && (
          <p style={{ marginTop: '6px', display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
            {request.consent_files.map((f, i) => (
              <button key={i} type="button" className="btn btn-secondary" style={{ fontSize: '0.75rem', padding: '4px 8px' }}
                onClick={() => downloadFile(`/upload/${encodeURIComponent(f)}`, originalFilename(f)).catch(() => {})}>
                <Paperclip size={11} /> {originalFilename(f)}
              </button>
            ))}
          </p>
        )}

        {panelError && (
          <div style={{ marginTop: '10px' }}>
            <Banner type="error" message={panelError} />
          </div>
        )}

        {/* ── The consenting region's decision ──────────────────────────── */}
        {awaiting && (iAmConsenter || isNational) && mode !== 'offline' && (
          mode === 'refuse' ? (
            <div style={{ marginTop: '11px' }}>
              <label htmlFor="consent-refuse-why" style={{ fontSize: '0.8rem' }}>
                Why is consent being denied?
              </label>
              <textarea id="consent-refuse-why" className="form-control" rows={2} value={remark}
                placeholder="The filer reads this, and the ticket closes on it."
                onChange={(e) => setRemark(e.target.value)} />
              <div className="consent-actions">
                <button type="button" className="btn btn-danger" disabled={busy || !remark.trim()}
                  onClick={() => run(
                    () => decideConsent(request.req_no, 'refuse', remark.trim()),
                    'Consent denied. The ticket is closed and the filer has been told why.'
                  )}>
                  {busy ? 'Recording…' : 'Confirm — deny consent'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => { setMode(null); setRemark(''); }}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="consent-actions">
              <button type="button" className="btn btn-primary" disabled={busy}
                onClick={() => run(
                  () => decideConsent(request.req_no, 'consent', remark.trim()),
                  `Consent recorded. ${request.correcting_region} can now apply the fix.`
                )}>
                <Handshake size={14} /> Consented for correction
              </button>
              <button type="button" className="btn btn-danger" onClick={() => setMode('refuse')}>
                <XCircle size={14} /> Deny consent
              </button>
            </div>
          )
        )}

        {/* ── The correcting region, when the consenter is not here to ask ── */}
        {mayRecordOffline && mode !== 'refuse' && (
          mode === 'offline' ? (
            <div style={{ marginTop: '11px' }}>
              <label htmlFor="consent-offline-remark" style={{ fontSize: '0.8rem' }}>
                How was consent obtained? <span style={{ color: 'var(--danger-text)' }}>*</span>
              </label>
              <textarea id="consent-offline-remark" className="form-control" rows={2} value={remark}
                placeholder="e.g. Consented by John Doe, XRLDC, by telephone on 02-09-2026 at 11:40."
                onChange={(e) => setRemark(e.target.value)} />
              <span className="settings-field-hint">
                Name who agreed and when. This bypasses {request.consenting_region}’s on-portal
                approval and resolves the discrepancy in one step, so it is the only record
                that consent was ever given.
              </span>

              <label htmlFor="consent-offline-proof" style={{ fontSize: '0.8rem', marginTop: '10px', display: 'block' }}>
                Proof (optional)
              </label>
              <input id="consent-offline-proof" type="file" className="form-control" multiple
                accept={ACCEPT_ATTRIBUTE}
                onChange={(e) => setProof(Array.from(e.target.files || []))} />
              <span className="settings-field-hint">
                An email or a screenshot, up to {MAX_UPLOAD_MB}MB each. Better evidence than a
                sentence, but a sentence is enough.
              </span>

              <div className="consent-actions">
                <button type="button" className="btn btn-primary" disabled={busy || !remark.trim()}
                  onClick={submitOffline}>
                  {busy ? 'Recording…' : 'Record consent and resolve'}
                </button>
                <button type="button" className="btn btn-secondary"
                  onClick={() => { setMode(null); setRemark(''); setProof([]); }}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="consent-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setMode('offline')}>
                <PhoneOutgoing size={14} /> Bypass with offline consent
              </button>
            </div>
          )
        )}

        {/* ── Mirror: the consenting region closes a consented trade whose
            CORRECTING region has no admin here to apply the fix ──────────── */}
        {mayResolveForCorrector && mode !== 'refuse' && mode !== 'offline' && (
          mode === 'resolvecorr' ? (
            <div style={{ marginTop: '11px' }}>
              <label htmlFor="consent-resolvecorr-remark" style={{ fontSize: '0.8rem' }}>
                How was the correction coordinated with {request.correcting_region}? <span style={{ color: 'var(--danger-text)' }}>*</span>
              </label>
              <textarea id="consent-resolvecorr-remark" className="form-control" rows={2} value={remark}
                placeholder={`e.g. ${request.correcting_region} applied the schedule fix and confirmed by telephone.`}
                onChange={(e) => setRemark(e.target.value)} />
              <span className="settings-field-hint">
                {request.correcting_region} has no administrator on the portal, so it cannot close
                this itself. Name who applied the fix and when — this resolves the discrepancy and
                is its only record.
              </span>

              <label htmlFor="consent-resolvecorr-proof" style={{ fontSize: '0.8rem', marginTop: '10px', display: 'block' }}>
                Proof (optional)
              </label>
              <input id="consent-resolvecorr-proof" type="file" className="form-control" multiple
                accept={ACCEPT_ATTRIBUTE}
                onChange={(e) => setProof(Array.from(e.target.files || []))} />
              <span className="settings-field-hint">
                An email or a screenshot, up to {MAX_UPLOAD_MB}MB each. Better evidence than a
                sentence, but a sentence is enough.
              </span>

              <div className="consent-actions">
                <button type="button" className="btn btn-primary" disabled={busy || !remark.trim()}
                  onClick={submitResolveForCorrector}>
                  {busy ? 'Resolving…' : 'Resolve on their behalf'}
                </button>
                <button type="button" className="btn btn-secondary"
                  onClick={() => { setMode(null); setRemark(''); setProof([]); }}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="consent-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setMode('resolvecorr')}>
                <PhoneOutgoing size={14} /> Resolve — {request.correcting_region} is off-portal
              </button>
            </div>
          )
        )}

        {/* The correcting region, when the consenter can still answer on the
            portal: approval there is the normal path, and the bypass above is
            the escape hatch for when the consenter is unavailable. */}
        {awaiting && iAmCorrector && !isNational && consenterCanAnswer && mode !== 'offline' && (
          <p style={{ marginTop: '9px', color: 'var(--text-muted)' }}>
            {request.consenting_region} can consent to this on the portal. If they are
            unavailable or have not answered, use “Bypass with offline consent” above and
            document how their consent was obtained.
          </p>
        )}
      </div>
    </div>
  );
}
