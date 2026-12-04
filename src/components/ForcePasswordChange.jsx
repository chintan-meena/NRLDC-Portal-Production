import { useState } from 'react';
import { KeyRound, LogOut } from 'lucide-react';
import { changeProfileSettings } from '../services/db';
import { RULES as PASSWORD_RULES, validatePassword } from '../utils/password';
import PasswordInput from './PasswordInput';
import { Banner } from './Feedback';

/**
 * Shown instead of the portal while the account still has a password someone
 * else chose — the shared default, or one an administrator set. The server
 * refuses everything else until it is replaced (see middleware/auth.js), so
 * this is the only screen that can do anything.
 */
export default function ForcePasswordChange({ user, onDone, onLogout }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (!currentPassword) { setError('Enter the password you signed in with.'); return; }
    const policyError = validatePassword(password, user.username);
    if (policyError) { setError(policyError); return; }
    if (password !== confirmPassword) { setError('The two new passwords do not match.'); return; }

    setSaving(true);
    try {
      await changeProfileSettings(user.username, { currentPassword, password });
      setCurrentPassword(''); setPassword(''); setConfirmPassword('');
      onDone({ ...user, must_change_password: false });
    } catch (err) {
      setError(err.message || 'Could not change your password.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="login-container">
      <div className="login-card glass-panel">
        <div style={{ textAlign: 'center', marginBottom: '20px' }}>
          <KeyRound size={36} style={{ color: 'var(--accent-blue)' }} />
          <h2 style={{ fontSize: '1.3rem', fontFamily: 'var(--font-display)', fontWeight: 800, marginTop: '10px' }}>
            Choose your own password
          </h2>
          <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginTop: '6px' }}>
            The password on <strong className="mono">{user.username}</strong> was set for you. Replace it
            with one only you know before continuing.
          </p>
        </div>

        <Banner type="error" message={error} />

        <form onSubmit={handleSubmit} autoComplete="off">
          <div className="form-group">
            <label htmlFor="fpc-current">Current password</label>
            <PasswordInput id="fpc-current" className="form-control" onChange={setCurrentPassword} disabled={saving} required />
          </div>

          <div className="form-group">
            <label htmlFor="fpc-new">New password</label>
            <PasswordInput id="fpc-new" className="form-control" onChange={setPassword} disabled={saving} required />
            {password && (
              <ul className="password-rules">
                {PASSWORD_RULES.map(rule => {
                  const met = rule.test(password);
                  return (
                    <li key={rule.label} className={met ? 'met' : ''}>
                      <span aria-hidden="true">{met ? '✓' : '○'}</span> {rule.label}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="form-group">
            <label htmlFor="fpc-confirm">Confirm new password</label>
            <PasswordInput id="fpc-confirm" className="form-control" onChange={setConfirmPassword} disabled={saving} required />
            {confirmPassword && password !== confirmPassword && (
              <small style={{ color: 'var(--danger-text)', fontSize: '0.75rem' }}>The two passwords do not match.</small>
            )}
          </div>

          <button type="submit" className="btn btn-primary" style={{ width: '100%', padding: '12px', marginBottom: '12px' }} disabled={saving}>
            {saving ? 'Saving…' : 'Set password and continue'}
          </button>
          <button type="button" className="btn btn-secondary" style={{ width: '100%', padding: '10px' }} onClick={onLogout} disabled={saving}>
            <LogOut size={14} /> Sign out
          </button>
        </form>
      </div>
    </div>
  );
}
