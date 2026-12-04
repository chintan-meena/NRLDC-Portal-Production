import React, { useState, useEffect } from 'react';
import { getRegions, createRegion, updateRegion, getRegionUsers, toggleUserLock, addRegionAdmin, promoteRegionAdmin, removeRegionAdmin } from '../services/db';
import { validatePassword } from '../utils/password';
import PasswordInput from './PasswordInput';
import { Banner, EmptyState, SkeletonRows } from './Feedback';
import { useFeedback } from '../hooks/useFeedback';
import ConfirmDialog from './ConfirmDialog';
import { Globe2, Plus, Users, ShieldCheck, X, Pause, Play, Unlock, Lock, UserPlus, AlertTriangle } from 'lucide-react';
import { formatDateDMY } from '../utils/format';

/**
 * NationalAdmin — the national level of the hierarchy.
 *
 * This page creates and manages regions and their administrators, and nothing
 * else. Creating ordinary users is deliberately absent: a region's users are
 * its own administrator's responsibility, and putting the control here would
 * blur the level this page sits at. The server refuses it too, so the omission
 * is the interface agreeing with the rule rather than hiding it.
 */
// Mirrors MAX_ADMINS_PER_REGION in server/routes/regions.js — the server is the
// authority, this only shapes the UI.
const MAX_ADMINS = 4;

export default function NationalAdmin({ currentUser }) {
  const { notice, notify, clearNotice, askConfirm, confirmProps } = useFeedback();
  const [regions, setRegions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [showCreate, setShowCreate] = useState(false);
  const [acronym, setAcronym] = useState('');
  const [name, setName] = useState('');
  const [adminUsername, setAdminUsername] = useState('admin');
  const [adminName, setAdminName] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  // The administrator's first password, typed here; there is no default.
  const [adminPassword, setAdminPassword] = useState('');
  const [adminPasswordKey, setAdminPasswordKey] = useState(0);
  const [formError, setFormError] = useState('');
  const [creating, setCreating] = useState(false);

  // The region whose users are open beneath its row.
  const [openRegion, setOpenRegion] = useState(null);
  const [regionUsers, setRegionUsers] = useState([]);
  const [usersLoading, setUsersLoading] = useState(false);

  // The region being given an administrator, and the form for it.
  const [adminFor, setAdminFor] = useState(null);
  const [newAdmin, setNewAdmin] = useState({ username: 'admin', name: '', email: '', password: '' });
  const [adminError, setAdminError] = useState('');
  const [addingAdmin, setAddingAdmin] = useState(false);

  // The region's own USER/QCA accounts, for promoting one of them to admin, and
  // which is selected. Loaded when the admin panel opens.
  const [promotable, setPromotable] = useState([]);
  const [promoteChoice, setPromoteChoice] = useState('');
  const [promoting, setPromoting] = useState(false);

  async function load() {
    setLoadError('');
    setLoading(true);
    try {
      setRegions(await getRegions());
    } catch (e) {
      setLoadError(e.message || 'Could not load the regions.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { Promise.resolve().then(() => load()); }, []);

  const previewUsername = acronym.trim()
    ? `${(adminUsername || 'admin').trim().split('@')[0].toLowerCase() || 'admin'}@${acronym.trim().toLowerCase()}`
    : '';

  const handleCreate = async (e) => {
    e.preventDefault();
    setFormError('');
    if (!/^[A-Za-z0-9]{2,10}$/.test(acronym.trim())) {
      setFormError('The acronym must be 2–10 letters or digits — it becomes the namespace this region’s users are named in.');
      return;
    }
    if (!name.trim()) { setFormError('Give the region its full name.'); return; }
    if (!adminName.trim() || !adminEmail.trim()) {
      setFormError('A region needs an administrator: give a name and an email address.');
      return;
    }
    if (!adminPassword) {
      setFormError('Type a first password for the administrator. Give it to them yourself; they choose their own at first sign-in.');
      return;
    }
    const pwError = validatePassword(adminPassword, previewUsername);
    if (pwError) { setFormError(pwError); return; }
    setCreating(true);
    try {
      const res = await createRegion({
        acronym: acronym.trim().toUpperCase(),
        name: name.trim(),
        adminUsername: adminUsername.trim(),
        adminName: adminName.trim(),
        adminEmail: adminEmail.trim(),
        adminPassword,
      });
      setShowCreate(false);
      setAcronym(''); setName(''); setAdminUsername('admin'); setAdminName(''); setAdminEmail('');
      setAdminPassword(''); setAdminPasswordKey(k => k + 1);
      await load();
      notify('success', `${res.message} Give them the password you typed; they will choose their own at first sign-in.`);
    } catch (err) {
      setFormError(err.message || 'Could not create the region.');
    } finally {
      setCreating(false);
    }
  };

  const handleToggleStatus = (region) => {
    const suspending = region.status === 'Active';
    askConfirm({
      title: suspending ? 'Suspend this region' : 'Reactivate this region',
      message: suspending
        ? `Suspend ${region.acronym}?\n\nIts data is kept and nothing is deleted, but no new accounts can be created in it.`
        : `Reactivate ${region.acronym}?`,
      confirmLabel: suspending ? 'Suspend region' : 'Reactivate',
      tone: suspending ? 'danger' : 'warn',
      action: async () => {
        await updateRegion(region.acronym, { status: suspending ? 'Suspended' : 'Active' });
        await load();
        notify(suspending ? 'warn' : 'success', `${region.acronym} is now ${suspending ? 'suspended' : 'active'}.`);
      },
    });
  };

  /**
   * Unlock a region's administrator.
   *
   * The one thing only this account can do for a region it does not otherwise
   * touch: a locked admin cannot unlock themselves, and nobody inside their
   * region outranks them, so without this the region is stuck.
   */
  const handleUnlockAdmin = (username, region) => {
    askConfirm({
      title: 'Unlock this administrator',
      message: `Let "${username}" sign in again?`,
      details: [
        ['Account', username],
        ['Region', region],
        ['Currently', 'Locked out after too many failed sign-ins'],
      ],
      confirmLabel: 'Unlock',
      tone: 'warn',
      action: async () => {
        await toggleUserLock(username);
        await load();
        notify('success', `"${username}" can sign in again. Their failed-attempt count is reset.`);
      },
    });
  };

  /**
   * Open — or close — the form that gives a region an administrator.
   *
   * A region with none is stuck: its users can only be created from inside it,
   * and nobody can sign in. This account is the only one that can reach in.
   */
  const openAdminForm = async (acronym) => {
    setAdminError('');
    if (adminFor === acronym) { setAdminFor(null); return; }
    setNewAdmin({ username: 'admin', name: '', email: '', password: '' });
    setPromoteChoice('');
    setPromotable([]);
    setAdminFor(acronym);
    setOpenRegion(null);
    // The region's own accounts are the only ones that may be promoted, so this
    // is where the choice for an existing-account assignment comes from.
    try {
      const users = await getRegionUsers(acronym);
      setPromotable(users.filter(u => u.role === 'USER' || u.role === 'QCA'));
    } catch { /* the create form below still works without the list */ }
  };

  const handlePromote = async (e, acronym) => {
    e.preventDefault();
    setAdminError('');
    if (!promoteChoice) { setAdminError('Choose an account to make an administrator.'); return; }
    setPromoting(true);
    try {
      const res = await promoteRegionAdmin(acronym, promoteChoice);
      setAdminFor(null);
      await load();
      notify('success', res.message);
    } catch (err) {
      setAdminError(err.message || 'Could not promote the account.');
    } finally {
      setPromoting(false);
    }
  };

  const handleRemoveAdmin = (username, region, isOnly) => {
    askConfirm({
      title: `Remove ${username} as administrator?`,
      message: isOnly
        ? `${username} is the only administrator of ${region}. Removing them leaves ${region} `
          + 'unmanaged until you give it another — nobody will be able to sign in to it.'
        : `${username} becomes a regular user of ${region} and can no longer administer it.`,
      details: [['Account', username], ['Region', region]],
      confirmLabel: 'Remove',
      tone: isOnly ? 'danger' : 'warn',
      action: async () => {
        const res = await removeRegionAdmin(region, username);
        await load();
        notify('success', res.message);
      },
    });
  };

  const handleAddAdmin = async (e, acronym) => {
    e.preventDefault();
    setAdminError('');
    if (!newAdmin.name.trim() || !newAdmin.email.trim()) {
      setAdminError('An administrator needs a name and an email address.');
      return;
    }
    const adminUser = `${(newAdmin.username || 'admin').trim().split('@')[0].toLowerCase() || 'admin'}@${acronym.toLowerCase()}`;
    if (!newAdmin.password) {
      setAdminError('Type a first password for the administrator.');
      return;
    }
    const pwError = validatePassword(newAdmin.password, adminUser);
    if (pwError) { setAdminError(pwError); return; }
    setAddingAdmin(true);
    try {
      const res = await addRegionAdmin(acronym, {
        adminUsername: newAdmin.username.trim(),
        adminName: newAdmin.name.trim(),
        adminEmail: newAdmin.email.trim(),
        adminPassword: newAdmin.password,
      });
      setAdminFor(null);
      await load();
      notify('success', `${res.message} Give them the password you typed; they will choose their own at first sign-in.`);
    } catch (err) {
      setAdminError(err.message || 'Could not create the administrator.');
    } finally {
      setAddingAdmin(false);
    }
  };

  const handleViewUsers = async (region) => {
    if (openRegion === region.acronym) { setOpenRegion(null); return; }
    setAdminFor(null);
    setOpenRegion(region.acronym);
    setUsersLoading(true);
    try {
      setRegionUsers(await getRegionUsers(region.acronym));
    } catch (err) {
      notify('error', err.message || 'Could not load that region’s users.');
      setOpenRegion(null);
    } finally {
      setUsersLoading(false);
    }
  };

  // Regions nobody can sign in to. The acute case this page has to surface.
  const unmanaged = regions.filter(r => !r.administrators);

  const totals = regions.reduce((acc, r) => ({
    users: acc.users + (r.user_count || 0),
    admins: acc.admins + (r.admin_count || 0),
    discrepancies: acc.discrepancies + (r.discrepancy_count || 0),
  }), { users: 0, admins: 0, discrepancies: 0 });

  return (
    <div className="dashboard-layout">
      {notice && <Banner type={notice.type} message={notice.message} onDismiss={clearNotice} />}
      <Banner type="error" message={loadError} onRetry={load} />
      <ConfirmDialog {...confirmProps} />

      <div className="flex-row-between">
        <div>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Globe2 />
            <span>National Administration</span>
          </h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '4px' }}>
            Create and manage load despatch centres and their administrators.
            Each region’s own users are created by its administrator.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setShowCreate(v => !v)}>
          {showCreate ? <><X size={16} /> Cancel</> : <><Plus size={16} /> Create Region</>}
        </button>
      </div>

      {regions.length > 0 && (
        <div className="national-totals">
          <div><strong>{regions.length}</strong><span>region{regions.length === 1 ? '' : 's'}</span></div>
          <div><strong>{totals.admins}</strong><span>administrator{totals.admins === 1 ? '' : 's'}</span></div>
          <div><strong>{totals.users}</strong><span>users</span></div>
          <div><strong>{totals.discrepancies.toLocaleString()}</strong><span>discrepancies</span></div>
        </div>
      )}

      {unmanaged.length > 0 && (
        <div className="locked-admins unmanaged-regions">
          <AlertTriangle size={16} />
          <div>
            <strong>
              {unmanaged.length} region{unmanaged.length === 1 ? ' has' : 's have'} no administrator
            </strong>
            <p>
              Nobody can sign in to {unmanaged.length === 1 ? 'it' : 'them'}, and a region’s users
              are only ever created from inside it — so {unmanaged.length === 1 ? 'it' : 'they'} cannot
              be fixed from within. Give {unmanaged.length === 1 ? 'it' : 'each'} an administrator to open
              {unmanaged.length === 1 ? ' it' : ' them'} up.
            </p>
            <div className="locked-admin-list">
              {unmanaged.map(r => (
                <button key={r.acronym} type="button" className="btn btn-secondary"
                  onClick={() => openAdminForm(r.acronym)}>
                  <UserPlus size={13} /> Add administrator
                  <span className="region-badge">{r.acronym}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {regions.some(r => r.locked_admins) && (
        <div className="locked-admins">
          <Lock size={16} />
          <div>
            <strong>Administrators locked out</strong>
            <p>
              A locked region administrator cannot unlock themselves, and nobody inside
              their region outranks them. Unlocking is yours to do.
            </p>
            <div className="locked-admin-list">
              {regions.filter(r => r.locked_admins).flatMap(r =>
                r.locked_admins.split(', ').map(u => (
                  <button key={u} type="button" className="btn btn-secondary"
                    onClick={() => handleUnlockAdmin(u, r.acronym)}>
                    <Unlock size={13} /> {u}
                    <span className="region-badge">{r.acronym}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {showCreate && (
        <div className="glass-panel" style={{ padding: '20px' }}>
          <h3 style={{ fontSize: '1rem', marginBottom: '4px' }}>Create a region</h3>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', marginBottom: '16px' }}>
            The region and its first administrator are created together — a region with
            no administrator is one nobody can manage, since users are created regionally.
          </p>
          <Banner type="error" message={formError} />
          <form onSubmit={handleCreate}>
            <div className="review-grid">
              <div className="form-group">
                <label htmlFor="na-acronym">Acronym</label>
                <input id="na-acronym" className="form-control mono" value={acronym}
                  placeholder="e.g. XRLDC" maxLength={10}
                  style={{ textTransform: 'uppercase' }}
                  onChange={(e) => setAcronym(e.target.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase())} />
                <span className="settings-field-hint">
                  Permanent. It becomes the namespace this region’s users are named in.
                </span>
              </div>
              <div className="form-group">
                <label htmlFor="na-name">Region name</label>
                <input id="na-name" className="form-control" value={name}
                  placeholder="e.g. Example Regional Load Despatch Centre"
                  onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="form-group">
                <label htmlFor="na-admin-user">Administrator username</label>
                <input id="na-admin-user" className="form-control mono" value={adminUsername}
                  onChange={(e) => setAdminUsername(e.target.value)} />
                <span className="settings-field-hint">
                  {previewUsername
                    ? <>Will be created as <strong className="mono">{previewUsername}</strong></>
                    : 'Enter an acronym to see the full username.'}
                </span>
              </div>
              <div className="form-group">
                <label htmlFor="na-admin-name">Administrator name</label>
                <input id="na-admin-name" className="form-control" value={adminName}
                  placeholder="e.g. John Doe" onChange={(e) => setAdminName(e.target.value)} />
              </div>
              <div className="form-group">
                <label htmlFor="na-admin-email">Administrator email</label>
                <input id="na-admin-email" type="email" className="form-control" value={adminEmail}
                  placeholder="name@example.com" onChange={(e) => setAdminEmail(e.target.value)} />
              </div>
              <div className="form-group">
                <label htmlFor="na-admin-password">First password</label>
                <PasswordInput key={adminPasswordKey} id="na-admin-password" className="form-control"
                  placeholder="Type a temporary password" onChange={setAdminPassword} />
                <span className="settings-field-hint">
                  Give it to them yourself. At first sign-in they are asked for an OTP and must
                  choose their own password.
                </span>
              </div>
            </div>
            <button type="submit" className="btn btn-primary" style={{ marginTop: '14px' }} disabled={creating}>
              {creating ? 'Creating…' : 'Create region and administrator'}
            </button>
          </form>
        </div>
      )}

      <div className="table-container" style={{ maxHeight: 'none' }}>
        <table className="custom-table">
          <thead>
            <tr>
              <th scope="col">Region</th>
              <th scope="col">Acronym</th>
              <th scope="col">Administrator</th>
              <th scope="col" style={{ textAlign: 'right' }}>Users</th>
              <th scope="col" style={{ textAlign: 'right' }}>Plants</th>
              <th scope="col" style={{ textAlign: 'right' }}>Discrepancies</th>
              <th scope="col">Status</th>
              <th scope="col" style={{ textAlign: 'center' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading && regions.length === 0 ? (
              <SkeletonRows rows={4} columns={8} />
            ) : regions.length === 0 ? (
              <tr><td colSpan="8">
                <EmptyState title="No regions yet" hint="Create the first load despatch centre to begin." icon={Globe2} />
              </td></tr>
            ) : regions.map((r) => (
              <React.Fragment key={r.acronym}>
                <tr>
                  <td style={{ fontWeight: 500 }}>{r.name}</td>
                  <td><span className="region-badge">{r.acronym}</span></td>
                  <td className="mono" style={{ fontSize: '0.78rem' }}>
                    {r.administrators ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        {r.administrators.split(', ').map((u) => (
                          <span key={u} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                            {u}
                            <button type="button"
                              onClick={() => handleRemoveAdmin(u, r.acronym, r.administrators.split(', ').length === 1)}
                              title={`Remove ${u} as administrator of ${r.acronym}`}
                              style={{ border: 'none', background: 'transparent', cursor: 'pointer',
                                       color: 'var(--danger-text)', padding: 0, lineHeight: 0, display: 'inline-flex' }}>
                              <X size={12} />
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span style={{ color: 'var(--danger-text)' }}>none — unmanaged</span>
                    )}
                    {r.locked_admins && (
                      <div style={{ marginTop: '3px' }}>
                        <span className="status-badge rejected" style={{ fontSize: '0.68rem' }}>
                          <Lock size={10} /> {r.locked_admins} locked
                        </span>
                      </div>
                    )}
                  </td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{r.user_count}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{r.plant_count}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{r.discrepancy_count.toLocaleString()}</td>
                  <td>
                    <span className={`status-badge ${r.status === 'Active' ? 'resolved' : 'pending'}`}>{r.status}</span>
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: '6px', justifyContent: 'center' }}>
                      <button type="button" className="btn btn-secondary" style={{ fontSize: '0.72rem', padding: '4px 9px' }}
                        onClick={() => handleViewUsers(r)}>
                        <Users size={13} /> {openRegion === r.acronym ? 'Hide' : 'View users'}
                      </button>
                      <button type="button"
                        className={`btn ${r.administrators ? 'btn-secondary' : 'btn-primary'}`}
                        style={{ fontSize: '0.72rem', padding: '4px 9px' }}
                        onClick={() => openAdminForm(r.acronym)}
                        title={r.administrators
                          ? `Add another administrator to ${r.acronym}`
                          : `${r.acronym} has no administrator — nobody can sign in to it`}>
                        <UserPlus size={13} /> {adminFor === r.acronym ? 'Cancel' : 'Add admin'}
                      </button>
                      <button type="button" className="btn btn-secondary" style={{ fontSize: '0.72rem', padding: '4px 9px' }}
                        onClick={() => handleToggleStatus(r)}
                        title={r.status === 'Active' ? 'Suspend this region' : 'Reactivate this region'}>
                        {r.status === 'Active' ? <Pause size={13} /> : <Play size={13} />}
                      </button>
                    </div>
                  </td>
                </tr>

                {adminFor === r.acronym && (
                  <tr className="review-row">
                    <td colSpan="8">
                      <div className="review-panel">
                        <div className="review-panel-head">
                          <h4>Give {r.acronym} an administrator</h4>
                          <p>
                            {r.administrators
                              ? `${r.acronym} already has ${r.administrators}. Another administrator shares the same powers within the region.`
                              : `${r.acronym} has nobody who can sign in. Its administrator runs the region from here on — this page does not create its users.`}
                            {' '}<strong>{r.admin_count} / {MAX_ADMINS} administrator{r.admin_count === 1 ? '' : 's'}.</strong>
                          </p>
                        </div>
                        <Banner type="error" message={adminError} />

                        {r.admin_count >= MAX_ADMINS ? (
                          <p style={{ color: 'var(--text-secondary)', fontSize: '0.83rem' }}>
                            {r.acronym} already has the maximum of {MAX_ADMINS} administrators. Remove one before adding another.
                          </p>
                        ) : (<>

                        {/* Assign an existing account — the recovery path. Only this
                            region's own accounts appear, so isolation is never crossed. */}
                        {promotable.length > 0 ? (
                          <form onSubmit={(e) => handlePromote(e, r.acronym)} style={{ marginBottom: '18px' }}>
                            <div className="form-group" style={{ maxWidth: '460px', marginBottom: 0 }}>
                              <label htmlFor={`na-promote-${r.acronym}`}>Assign an existing account</label>
                              <div style={{ display: 'flex', gap: '8px' }}>
                                <select id={`na-promote-${r.acronym}`} className="form-control"
                                  value={promoteChoice} onChange={(e) => setPromoteChoice(e.target.value)}>
                                  <option value="">Choose an account in {r.acronym}…</option>
                                  {promotable.map(u => (
                                    <option key={u.username} value={u.username}>{u.username} — {u.name} ({u.role})</option>
                                  ))}
                                </select>
                                <button type="submit" className="btn btn-primary" disabled={promoting || !promoteChoice}>
                                  <UserPlus size={15} /> {promoting ? 'Assigning…' : 'Assign'}
                                </button>
                              </div>
                              <span className="settings-field-hint">
                                Raises one of {r.acronym}’s own users to administer it. Only this region’s accounts appear here.
                              </span>
                            </div>
                          </form>
                        ) : (
                          <p style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginBottom: '14px' }}>
                            No existing accounts in {r.acronym} to promote — create one below.
                          </p>
                        )}

                        <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', textTransform: 'uppercase',
                                      letterSpacing: '0.04em', margin: '4px 0 12px' }}>
                          or create a new administrator
                        </div>

                        <form onSubmit={(e) => handleAddAdmin(e, r.acronym)}>
                          <div className="review-grid">
                            <div className="form-group">
                              <label htmlFor={`na-au-${r.acronym}`}>Username</label>
                              <input id={`na-au-${r.acronym}`} className="form-control mono"
                                value={newAdmin.username}
                                onChange={(e) => setNewAdmin(a => ({ ...a, username: e.target.value }))} />
                              <span className="settings-field-hint">
                                Will be created as{' '}
                                <strong className="mono">
                                  {`${(newAdmin.username || 'admin').trim().split('@')[0].toLowerCase() || 'admin'}@${r.acronym.toLowerCase()}`}
                                </strong>
                              </span>
                            </div>
                            <div className="form-group">
                              <label htmlFor={`na-an-${r.acronym}`}>Name</label>
                              <input id={`na-an-${r.acronym}`} className="form-control"
                                value={newAdmin.name} placeholder="e.g. John Doe"
                                onChange={(e) => setNewAdmin(a => ({ ...a, name: e.target.value }))} />
                            </div>
                            <div className="form-group">
                              <label htmlFor={`na-ae-${r.acronym}`}>Email</label>
                              <input id={`na-ae-${r.acronym}`} type="email" className="form-control"
                                value={newAdmin.email} placeholder="name@example.com"
                                onChange={(e) => setNewAdmin(a => ({ ...a, email: e.target.value }))} />
                            </div>
                            <div className="form-group">
                              <label htmlFor={`na-ap-${r.acronym}`}>First password</label>
                              <PasswordInput key={`${r.acronym}-${adminFor}`} id={`na-ap-${r.acronym}`}
                                className="form-control" placeholder="Type a temporary password"
                                onChange={(v) => setNewAdmin(a => ({ ...a, password: v }))} />
                              <span className="settings-field-hint">
                                Give it to them yourself. They must choose their own at first sign-in.
                              </span>
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: '8px', marginTop: '14px' }}>
                            <button type="submit" className="btn btn-primary" disabled={addingAdmin}>
                              {addingAdmin ? 'Creating…' : `Create administrator for ${r.acronym}`}
                            </button>
                            <button type="button" className="btn btn-secondary" onClick={() => setAdminFor(null)}>
                              Cancel
                            </button>
                          </div>
                        </form>
                        </>)}
                      </div>
                    </td>
                  </tr>
                )}

                {openRegion === r.acronym && (
                  <tr className="review-row">
                    <td colSpan="8">
                      <div className="review-panel">
                        <div className="review-panel-head">
                          <h4>{r.acronym} accounts</h4>
                          <p>
                            Read-only here. Users are created and managed by {r.acronym}’s own
                            administrator — see the permission model in the README.
                          </p>
                        </div>
                        {usersLoading ? (
                          <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>Loading…</p>
                        ) : regionUsers.length === 0 ? (
                          <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>No accounts in this region yet.</p>
                        ) : (
                          <div className="table-container" style={{ maxHeight: '320px' }}>
                            <table className="custom-table">
                              <thead><tr><th scope="col">Username</th><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Category</th><th scope="col">Created</th></tr></thead>
                              <tbody>
                                {regionUsers.map(u => (
                                  <tr key={u.username}>
                                    <td className="mono" style={{ fontSize: '0.78rem' }}>{u.username}</td>
                                    <td>{u.name}</td>
                                    <td>
                                      <span className={`energy-badge ${['ADMIN', 'SUPERADMIN'].includes(u.role) ? 'admin' : u.energy_category}`}>
                                        {u.role === 'SUPERADMIN' ? 'National' : u.role === 'ADMIN' ? 'Admin' : u.role}
                                      </span>
                                    </td>
                                    <td>{u.energy_category}</td>
                                    <td style={{ fontSize: '0.78rem' }}>{formatDateDMY(u.created_at)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>

      <p style={{ color: 'var(--text-muted)', fontSize: '0.78rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
        <ShieldCheck size={14} />
        Signed in as <strong className="mono">{currentUser.username}</strong> — national administrator.
        Regions are isolated from one another; this page is the only view across them.
      </p>
    </div>
  );
}
