import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import PasswordInput from './PasswordInput';
import { validatePassword, RULES as PASSWORD_RULES } from '../utils/password';

/**
 * ConfirmDialog — in-app replacement for window.confirm().
 *
 * Native confirm() blocks the whole browser, cannot be styled, and reads as a
 * browser chrome dialog rather than part of the portal. This uses the app's
 * existing modal styling, traps initial focus on the confirm button, and
 * closes on Escape.
 *
 * Render it unconditionally and drive it with `open` so the exit stays mounted.
 *
 * With `passwordFor` (a username), the dialog also asks for a password for
 * that account — the temporary password an administrator sets — checks it
 * against the policy, and hands it to onConfirm(password).
 */
export default function ConfirmDialog({
  open,
  title = 'Please confirm',
  message,
  details,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'danger',          // 'danger' | 'warn'
  busy = false,
  onConfirm,
  onCancel,
  passwordFor = null,
  focusCancel = false,      // start on Cancel, so Enter takes the safe way out
}) {
  const confirmRef = useRef(null);
  const cancelRef = useRef(null);
  const passwordRef = useRef('');
  const [passwordError, setPasswordError] = useState('');

  // No stale error, and a fresh box (it remounts by key), each time it opens.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setPasswordError('');
  }
  useEffect(() => {
    if (open) passwordRef.current = '';
  }, [open]);

  const confirm = () => {
    if (!passwordFor) return onConfirm?.();
    const value = passwordRef.current;
    const problem = validatePassword(value, passwordFor);
    if (problem) { setPasswordError(problem); return undefined; }
    return onConfirm?.(value);
  };

  useEffect(() => {
    if (!open) return undefined;
    if (passwordFor) document.getElementById('confirm-dialog-password')?.focus();
    else if (focusCancel) cancelRef.current?.focus();
    else confirmRef.current?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape' && !busy) onCancel?.();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, busy, onCancel, passwordFor, focusCancel]);

  if (!open) return null;

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onCancel?.(); }}
    >
      <div className="glass-panel modal-content modal-confirm">
        <div className="modal-header">
          <h3 id="confirm-dialog-title" className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: '9px' }}>
            <AlertTriangle size={18} className={tone === 'warn' ? 'modal-icon-warn' : 'modal-icon-danger'} />
            {title}
          </h3>
          <button type="button" className="modal-close" onClick={onCancel} disabled={busy}>
            <X size={18} />
            <span className="sr-only">Close</span>
          </button>
        </div>

        <p className="modal-message">{message}</p>

        {/* A confirmation that only asks "are you sure?" gives the reader
            nothing to be sure about. Where an action has specifics, they are
            shown here — above the checkbox, not behind a tooltip. */}
        {Array.isArray(details) && details.length > 0 && (
          <dl className="confirm-details">
            {details.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        )}

        {passwordFor && (
          <div className="form-group" style={{ marginTop: '12px' }}>
            <label htmlFor="confirm-dialog-password">Temporary password</label>
            <PasswordInput key={String(open)} id="confirm-dialog-password" className="form-control"
              disabled={busy}
              onChange={(v) => { passwordRef.current = v; if (passwordError) setPasswordError(''); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); confirm(); } }} />
            <span className="settings-field-hint">
              {PASSWORD_RULES.map(r => r.label).join(' · ')}. Not the username. Give it to the user
              yourself — it is not emailed — and they will choose their own when they sign in.
            </span>
            {passwordError && <p className="field-error" role="alert">{passwordError}</p>}
          </div>
        )}

        <div className="modal-actions">
          <button ref={cancelRef} type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={tone === 'warn' ? 'btn btn-warning' : 'btn btn-danger'}
            onClick={confirm}
            disabled={busy}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
