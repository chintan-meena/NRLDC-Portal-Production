import { useState, useEffect, lazy, Suspense } from 'react';
import { initDB, logout, getSession, SESSION_ENDED_EVENT, PASSWORD_CHANGE_EVENT } from './services/db';
import Login from './components/Login';
import ForcePasswordChange from './components/ForcePasswordChange';
import Navbar from './components/Navbar';

// The three heavy screens are code-split so they load on demand rather than
// riding in the initial bundle. A plant user never downloads the admin
// dashboards, and vice versa; the login screen paints without any of them.
const UserDashboard = lazy(() => import('./components/UserDashboard'));
const AdminDashboard = lazy(() => import('./components/AdminDashboard'));
const SystemLogs = lazy(() => import('./components/SystemLogs'));

// Shown for the moment a lazy screen's chunk is being fetched. Deliberately
// quiet — a couple of shimmer lines rather than a spinner that flashes and goes.
function ScreenFallback() {
  return (
    <div className="dashboard-layout" aria-busy="true">
      <div className="skeleton-line" style={{ width: '40%', height: '18px' }} />
      <div className="skeleton-line" style={{ width: '100%', height: '120px' }} />
      <div className="skeleton-line" style={{ width: '100%', height: '240px' }} />
    </div>
  );
}

// Both administer; they differ in reach, not in which screens they get.
const ADMIN_ROLES = ['ADMIN', 'SUPERADMIN'];

// The browser tab. This SPA has no router — the active screen is `activeTab`
// state — so nothing ever updated document.title and every screen showed the
// same static title. Wording mirrors the Navbar labels so the tab names the
// screen you are actually on. Two tabs read differently by role.
const BASE_TITLE = 'NRLDC Portal';
const SCREEN_TITLES = {
  national: 'National Administration',
  requests: 'Discrepancy Requests',
  outages: 'Unit Outages',
  cycle_downloads: 'Cycle Data',
  cycle_upload: 'Cycle Data Upload',
  users: 'User Registry',
  transfers: 'Transfer Requests',
  simulation: 'Simulation',
  qca_status: 'QCA Status',
  logs: 'Server Logs',
  raise_request: 'File Discrepancy',
  my_plants: 'My Plants',
};

function screenTitle(activeTab, role) {
  const isAdmin = ADMIN_ROLES.includes(role);
  if (activeTab === 'dashboard') return isAdmin ? 'Overview' : 'Discrepancy Requests';
  if (activeTab === 'settings') return isAdmin ? 'System Parameters' : 'Profile Settings';
  return SCREEN_TITLES[activeTab] || null;
}

export default function App() {
  const [currentUser, setCurrentUser] = useState(null);
  const [activeTab, setActiveTab] = useState('dashboard');
  const [, setDbInitialized] = useState(false);
  // Until the session check answers, nothing is shown — not the login screen
  // flashing up for someone who is in fact signed in.
  const [checkingSession, setCheckingSession] = useState(true);
  // Why the last session ended, shown on the sign-in screen.
  const [sessionNotice, setSessionNotice] = useState('');

  const enterPortal = (user) => {
    setCurrentUser(user);
    setActiveTab(ADMIN_ROLES.includes(user.role) ? 'requests' : 'dashboard');
  };

  useEffect(() => {
    // No-op now (DB is managed by backend), but kept for compatibility
    initDB();
    Promise.resolve().then(() => setDbInitialized(true));

    // Copies left by the old token-in-storage sign-in mean nothing any more.
    try {
      localStorage.removeItem('nrldc_session_user');
      localStorage.removeItem('nrldc_session_token');
    } catch { /* storage unavailable */ }

    // The session is an HttpOnly cookie this page cannot read, so ask the
    // server whose it is. Nothing about it is kept in the browser's storage.
    getSession()
      .then(user => { if (user) enterPortal(user); })
      .finally(() => setCheckingSession(false));

    const onSessionEnded = (e) => {
      setCurrentUser(null);
      setSessionNotice(e.detail || 'Your session has ended. Please sign in again.');
    };
    const onPasswordChangeDue = () => {
      setCurrentUser(u => (u ? { ...u, must_change_password: true } : u));
    };
    window.addEventListener(SESSION_ENDED_EVENT, onSessionEnded);
    window.addEventListener(PASSWORD_CHANGE_EVENT, onPasswordChangeDue);
    return () => {
      window.removeEventListener(SESSION_ENDED_EVENT, onSessionEnded);
      window.removeEventListener(PASSWORD_CHANGE_EVENT, onPasswordChangeDue);
    };
  }, []);

  // Keep the browser tab's title in step with the screen the user is on.
  useEffect(() => {
    const screen = currentUser ? screenTitle(activeTab, currentUser.role) : 'Sign in';
    document.title = screen ? `${screen} · ${BASE_TITLE}` : BASE_TITLE;
  }, [activeTab, currentUser]);

  const handleLoginSuccess = (user) => {
    setSessionNotice('');
    enterPortal(user);
  };

  const handleLogout = async () => {
    // End the session server-side, which also clears the cookie.
    await logout();
    setCurrentUser(null);
    setSessionNotice('');
    setActiveTab('dashboard');
  };

  if (checkingSession) return <div className="app-container" />;

  return (
    <div className="app-container">
      {!currentUser ? (
        <Login key={sessionNotice} notice={sessionNotice} onLoginSuccess={handleLoginSuccess} />
      ) : currentUser.must_change_password ? (
        <ForcePasswordChange user={currentUser} onDone={setCurrentUser} onLogout={handleLogout} />
      ) : (
        <>
          <Navbar
            currentUser={currentUser}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            onLogout={handleLogout}
          />
          <main className="main-content">
            <Suspense fallback={<ScreenFallback />}>
              {ADMIN_ROLES.includes(currentUser.role) ? (
                <>
                  {activeTab === 'logs' ? (
                    <div className="dashboard-layout">
                      <SystemLogs />
                    </div>
                  ) : (
                    <AdminDashboard
                      currentUser={currentUser}
                      onUserUpdate={setCurrentUser}
                      activeTab={activeTab}
                      setActiveTab={setActiveTab}
                    />
                  )}
                </>
              ) : (
                // User views
                <UserDashboard
                  currentUser={currentUser}
                  onUserUpdate={setCurrentUser}
                  activeTab={activeTab}
                  setActiveTab={setActiveTab}
                />
              )}
            </Suspense>
          </main>
        </>
      )}
    </div>
  );
}
