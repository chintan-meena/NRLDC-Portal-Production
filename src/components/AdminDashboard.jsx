import { useState, useEffect } from 'react';
import PasswordInput from './PasswordInput';
import { 
  getDiscrepancies, processDiscrepancy, getConfig, updateConfig, updateAdminPreference, 
  uploadFiles, testSMTPSettings, getOutages, getAdminCycleUploads, processOutageAdmin,
  getTransferRequests, processTransferRequest, updateOutageAdmin, deleteOutageAdmin,
  downloadFile, getMailUsage, changeProfileSettings
} from '../services/db';
import {
  BarChart3, FileText, LayoutDashboard, Search,
  CheckCircle2, XCircle, Download, Check, Save, Zap, Undo2,
  Edit, Trash2, Mail, Repeat
} from 'lucide-react';
import UserManagement from './UserManagement';
import NationalAdmin from './NationalAdmin';
import FlaggedTracker from './FlaggedTracker';
import QcaStatus from './QcaStatus';
import SimulationScreen from './SimulationScreen';
import { isNational, regionLabel } from '../utils/regions';
import ConfirmDialog from './ConfirmDialog';
import { Banner, EmptyState, SkeletonRows } from './Feedback';
import { categoryLabel, categoryShort, CATEGORIES } from '../utils/categories';
import { CategoryIcon, DiscrepancyTypeIcon } from '../utils/typeIcons';
import { SIGNUP_TYPES, signupTypeLabel, parseSignupTypes } from '../utils/wbesTypes';
import ConsentPanel from './ConsentPanel';
import RemarkThread from './RemarkThread';
import { isTrade, consentBadge } from '../utils/trade';
import { validateFiles } from '../utils/uploads';
import { useFeedback } from '../hooks/useFeedback';
import { useModalDismiss } from '../hooks/useModalDismiss';
import { originalFilename } from '../utils/filenames';
import { FILTERABLE_TYPES } from '../utils/discrepancyTypes';
import { formatDateDMY, formatDateDMYHM, getStatusPriority, statusClass, todayISO, daysAgoISO, shiftDaysISO, nowDatetimeLocal } from '../utils/format';
import { fyWeekRange, fyWeekForDate, fyForDate, weeksInFY, fyLabel } from '../utils/financialYear';
import { RULES as PASSWORD_RULES, validatePassword } from '../utils/password';


export default function AdminDashboard({ currentUser, onUserUpdate, activeTab }) {
  const { notice, notify, clearNotice, askConfirm, confirmProps } = useFeedback();

  // A national account administers no region of its own, so the settings page
  // shows it only the shared email settings. Filing rules, security and the
  // feature switches belong to each despatch centre and are set from there.
  const national = isNational(currentUser);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [discrepancies, setDiscrepancies] = useState([]);
  const [config, setConfig] = useState({ maxDays: 5, lockoutAttempts: 3, allowExtended: true, extendedMaxDays: 15, reraiseWindow: 45, reraiseLimit: 2, outage_ISGS: true, outage_RE: true, outage_States: false });

  // Outages & Cycle Upload lists (Admin view)
  const [outagesList, setOutagesList] = useState([]);
  const [cycleList, setCycleList] = useState([]);
  const [outageTypeFilter, setOutageTypeFilter] = useState('All');

  // Editing outage state
  const [editingOutage, setEditingOutage] = useState(null);
  const [editOutageUnitNumber, setEditOutageUnitNumber] = useState('');
  const [editOutageType, setEditOutageType] = useState('Partial Outage');
  const [editOutageFrom, setEditOutageFrom] = useState('');
  const [editOutageTo, setEditOutageTo] = useState('');
  const [editOutageReason, setEditOutageReason] = useState('');
  const [editOutageStatus, setEditOutageStatus] = useState('Pending');
  const [editOutageError, setEditOutageError] = useState('');
  const [editOutageSuccess, setEditOutageSuccess] = useState('');

  // Pagination states
  const [totalRecords, setTotalRecords] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(parseInt(localStorage.getItem('preferredPageSize') || '50'));

  // Transfer request approvals states
  const [transferRequests, setTransferRequests] = useState([]);

  // Filters
  const [categoryFilter, setCategoryFilter] = useState('both');
  // What is typed, and what has actually been applied. They were one value,
  // so every keystroke re-ran the query — typing "singrauli" fired nine
  // requests and the table flickered through nine result sets.
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  // Financial-year week picker. When on, the date range is derived from the
  // FY and week rather than typed.
  const [weekMode, setWeekMode] = useState(false);
  const [fyYear, setFyYear] = useState(() => fyForDate(todayISO()) ?? new Date().getFullYear());
  const [fyWeek, setFyWeek] = useState(() => fyWeekForDate(todayISO())?.week ?? 1);
  const [fromDate, setFromDate] = useState(daysAgoISO(30));
  const [toDate, setToDate] = useState(todayISO());
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');

  // Working Date Mode Filters
  const [workingDateMode, setWorkingDateMode] = useState(false);
  const [workingDate, setWorkingDate] = useState(todayISO());

  // Modal state
  const [selectedRequest, setSelectedRequest] = useState(null);
  const [correctiveAction, setCorrectiveAction] = useState('Approved and Resolved');
  const [rejectionReason, setRejectionReason] = useState('');
  // Errors from an action taken inside the discrepancy modal, shown IN the modal
  // rather than behind it on the page-top banner.
  const [modalError, setModalError] = useState('');
  // The RLDC's judgement that this filer keeps raising the same thing. Set at
  // the moment of rejection, because that is when the reviewer has the
  // evidence in front of them.
  // The tracker is a report about these filings, so it lives on this page
  // rather than taking a ninth nav tab.
  const [showTracker, setShowTracker] = useState(false);
  const [markFlagged, setMarkFlagged] = useState(false);
  const [flagNote, setFlaggedNote] = useState('');
  const [adminAttachments, setAdminAttachments] = useState([]);
  const [modalMode, setModalMode] = useState('');

  // Settings state
  const [maxDays, setMaxDays] = useState(5);
  const [lockoutAttempts, setLockoutAttempts] = useState(3);
  const [allowExtended, setAllowExtended] = useState(true);
  const [extendedMaxDays, setExtendedMaxDays] = useState(15);
  const [reraiseWindow, setReraiseWindow] = useState(45);
  const [reraiseLimit, setReraiseLimit] = useState(2);
  const [require2FA, setRequire2FA] = useState(true);
  const [featureCycleData, setFeatureCycleData] = useState(true);
  // Whole-page switches for this region: when off, the tab is hidden and the
  // page's endpoints refuse. Default on.
  const [featureOutages, setFeatureOutages] = useState(true);
  const [featureQcaStatus, setFeatureQcaStatus] = useState(true);
  const [outageISGS, setOutageISGS] = useState(true);
  const [outageRE, setOutageRE] = useState(true);
  const [outageStates, setOutageStates] = useState(false);
  // Require ISGS / RE filers to attach the WBES Net Schedule Report Summary.
  const [requireNetFile, setRequireNetFile] = useState(true);
  // The day of the following month after which a correction period shuts for
  // good, and the share of flagged discrepancies that puts a filer on the
  // flagged tracker. Both are read per region by routes/discrepancies.js.
  const [postFactoCutoffDay, setPostFactoCutoffDay] = useState(15);
  const [flaggedThreshold, setFlaggedThreshold] = useState(40);
  // Which WBES utility types may self-register in this region. See wbesTypes.js.
  const [signupTypes, setSignupTypes] = useState(['ISGS', 'REGIONAL_ENTITY', 'RENEWABLE', 'TRADER', 'PARENT_STATE']);
  const [landingPref, setLandingPref] = useState('both');
  const [configSuccess, setConfigSuccess] = useState('');

  // This admin's own password change. Kept out of the settings save so a
  // password update is a deliberate act with its own current-password check,
  // exactly as it is for ordinary users.
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  // The three boxes are uncontrolled (PasswordInput), so nothing typed appears
  // in the page; bumping the key empties them.
  const [pwKey, setPwKey] = useState(0);
  const [pwError, setPwError] = useState('');
  const [pwSuccess, setPwSuccess] = useState('');

  // Mail budget. The plan allows a few hundred messages a day, and otpTrustDays
  // is the lever that decides how many the portal actually needs.
  const [otpTrustDays, setOtpTrustDays] = useState(7);
  const [resetOtpMinutes, setResetOtpMinutes] = useState(20);
  const [mailDailyCap, setMailDailyCap] = useState(280);
  const [mailUsage, setMailUsage] = useState(null);

  // Password-recovery abuse throttle (national policy). Blocks a source IP from
  // the recovery flow after too many failed attempts. See utils/resetAbuse.js.
  const [resetAbuseEnabled, setResetAbuseEnabled] = useState(true);
  const [resetAbuseThreshold, setResetAbuseThreshold] = useState(5);
  const [resetAbuseBlockHours, setResetAbuseBlockHours] = useState(24);

  // SMTP States
  const [smtpHost, setSmtpHost] = useState('smtp.gmail.com');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpSecure, setSmtpSecure] = useState(false);
  const [smtpUser, setSmtpUser] = useState('');
  // The SMTP password is write-only: the server says whether one is stored,
  // never what it is. The box is only for typing a replacement; bumping the
  // key empties it.
  const [smtpPass, setSmtpPass] = useState('');
  const [smtpPassSet, setSmtpPassSet] = useState(false);
  const [smtpPassKey, setSmtpPassKey] = useState(0);
  const [smtpFrom, setSmtpFrom] = useState('');

  // SMTP Test States
  const [testRecipient, setTestRecipient] = useState('');
  const [smtpTestSuccess, setSmtpTestSuccess] = useState('');
  const [smtpTestError, setSmtpTestError] = useState('');
  const [isTestingSmtp, setIsTestingSmtp] = useState(false);

  /**
   * Settings, fetched once. These drive the filing rules shown against each
   * request (config.maxDays and friends), not the table contents, so refetching
   * them on every tab switch and every page of results was pure overhead.
   */
  async function loadConfig() {
    try {
      const cfg = await getConfig();
      setConfig(cfg);
      setMaxDays(cfg.maxDays);
      setLockoutAttempts(cfg.lockoutAttempts);
      setAllowExtended(cfg.allowExtended === true || cfg.allowExtended === 'true');
      setExtendedMaxDays(cfg.extendedMaxDays || 15);
      setReraiseWindow(cfg.reraiseWindow || 45);
      setReraiseLimit(cfg.reraiseLimit || 2);
      setRequire2FA(cfg.require2FA !== false && cfg.require2FA !== 'false');
      setFeatureCycleData(cfg.feature_cycle_data !== false && cfg.feature_cycle_data !== 'false');
      setFeatureOutages(cfg.feature_outages !== false && cfg.feature_outages !== 'false');
      setFeatureQcaStatus(cfg.feature_qca_status !== false && cfg.feature_qca_status !== 'false');
      setOutageISGS(cfg.outage_ISGS === true || cfg.outage_ISGS === 'true');
      setOutageRE(cfg.outage_RE === true || cfg.outage_RE === 'true');
      setOutageStates(cfg.outage_States === true || cfg.outage_States === 'true');
      setRequireNetFile(cfg.requireNetScheduleFile !== false && cfg.requireNetScheduleFile !== 'false');
      setPostFactoCutoffDay(cfg.postFactoCutoffDay ?? 15);
      setFlaggedThreshold(cfg.flaggedThresholdPercent ?? 40);
      setSignupTypes(parseSignupTypes(cfg.signupUtilityTypes ?? 'ISGS,REGIONAL_ENTITY,RENEWABLE,TRADER,PARENT_STATE,QCA'));
      setOtpTrustDays(cfg.otpTrustDays ?? 7);
      setResetOtpMinutes(cfg.resetOtpMinutes ?? 20);
      setMailDailyCap(cfg.mailDailyCap ?? 280);
      setResetAbuseEnabled(cfg.resetAbuseEnabled !== 'false' && cfg.resetAbuseEnabled !== false);
      setResetAbuseThreshold(cfg.resetAbuseThreshold ?? 5);
      setResetAbuseBlockHours(cfg.resetAbuseBlockHours ?? 24);
      setSmtpHost(cfg.smtpHost || 'smtp.gmail.com');
      setSmtpPort(cfg.smtpPort || '587');
      setSmtpSecure(cfg.smtpSecure === true || cfg.smtpSecure === 'true');
      setSmtpUser(cfg.smtpUser || '');
      setSmtpPassSet(!!cfg.smtpPassSet);
      setSmtpPass('');
      setSmtpPassKey(k => k + 1);
      setSmtpFrom(cfg.smtpFrom || '');
    } catch (err) {
      console.error('[AdminDashboard] loadConfig error:', err.message);
      setLoadError(err.message || 'Could not load system settings.');
    }
  }

  /** Which tabs actually display the discrepancy list or its statistics. */
  const TABS_NEEDING_DISCREPANCIES = ['requests', 'dashboard'];

  /**
   * Fetch what the current tab shows, and nothing else.
   *
   * This used to fetch the discrepancy list, the settings and the mail usage on
   * every load regardless of tab — so opening Unit Outages made four requests
   * where one was needed, and the slowest of them (the discrepancy query) was
   * for a table that tab does not contain.
   */
  async function loadData() {
    setLoadError('');
    setIsLoading(true);
    try {
      if (TABS_NEEDING_DISCREPANCIES.includes(activeTab)) {
        const discsRes = await getDiscrepancies({
          fromDate: fromDate || undefined,
          toDate: toDate || undefined,
          category: categoryFilter !== 'both' ? categoryFilter : undefined,
          search: searchQuery || undefined,
          status: statusFilter !== 'ALL' ? statusFilter : undefined,
          type: typeFilter !== 'ALL' ? typeFilter : undefined,
          page: currentPage,
          limit: pageSize,
        });
        setDiscrepancies(discsRes.data || []);
        setTotalRecords(discsRes.total || 0);
      }

      if (activeTab === 'outages') {
        setOutagesList(await getOutages(null, fromDate, toDate));
      }
      if (activeTab === 'cycle_downloads') {
        setCycleList(await getAdminCycleUploads(fromDate, toDate));
      }
      if (activeTab === 'transfers') {
        setTransferRequests((await getTransferRequests()) || []);
      }
      if (activeTab === 'settings') {
        // Only the settings page shows the gauge, so only it pays for the call.
        getMailUsage().then(setMailUsage).catch(() => setMailUsage(null));
      }
    } catch (err) {
      // Surface the failure rather than leaving an unexplained empty table.
      console.error('[AdminDashboard] loadData error:', err.message);
      setLoadError(err.message || 'Could not load dashboard data. Please try again.');
    } finally {
      setIsLoading(false);
    }
  }

  useEffect(() => {
    if (currentUser) {
      const adminPref = currentUser.preferred_landing || 'both';
      Promise.resolve().then(() => {
        setCategoryFilter(adminPref);
        setLandingPref(adminPref);
      });
    }
  }, [currentUser]);

  // Settings are fetched once, not on every navigation.
  useEffect(() => {
    Promise.resolve().then(() => loadConfig());
  }, []);

  // Fetch immediately on entry.
  //
  // This was wrapped in a 400ms debounce, which is what produced the
  // "loads, then reloads a moment later" flash: switching tab re-rendered at
  // once with the previous tab's data and isLoading already false, so the page
  // painted as though it were ready — then 400ms later the deferred fetch set
  // isLoading and the table swapped to a skeleton and painted a second time.
  //
  // The debounce was there to stop the old search-as-you-type firing a request
  // per keystroke. Search is now applied by a button, so nothing here changes
  // faster than a click and there is nothing left to debounce.
  useEffect(() => {
    Promise.resolve().then(() => loadData());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, fromDate, toDate, categoryFilter, searchQuery, typeFilter, statusFilter, currentPage, pageSize]);

  // The default text a resolve/return form starts with. Returned filings get an
  // actionable prompt, not the resolution wording.
  const RETURN_DEFAULT = 'Returned, Kindly provide the missing supporting documents or contact RLDC admin';
  const RESOLVE_DEFAULT = 'Approved and Resolved';
  const defaultActionText = (mode) => (mode === 'return' ? RETURN_DEFAULT : RESOLVE_DEFAULT);

  const handleOpenActionModal = (req, mode) => {
    setSelectedRequest(req);
    setModalMode(mode);
    setModalError('');
    setCorrectiveAction(req.admin_comment || defaultActionText(mode));
    setRejectionReason(req.rejection_reason || '');
    setAdminAttachments(req.admin_files || []);
  };

  // Switch the open modal into an action mode (from the detail view). Unlike a
  // bare setModalMode, this seeds the correct default text and clears any prior
  // error, so entering Return no longer shows the "Approved and Resolved" text.
  const enterMode = (mode) => {
    setModalError('');
    if (mode === 'resolve' || mode === 'return') {
      setCorrectiveAction(selectedRequest?.admin_comment || defaultActionText(mode));
    }
    setModalMode(mode);
  };

  const handleCloseModal = () => {
    setMarkFlagged(false);
    setFlaggedNote('');
    setSelectedRequest(null);
    setModalMode('');
    setModalError('');
    setCorrectiveAction('Approved and Resolved');
    setRejectionReason('');
    setAdminAttachments([]);
  };

  const handleResolveSubmit = async (e) => {
    e.preventDefault();
    setModalError('');
    if (!correctiveAction.trim()) { setModalError('Please specify the corrective action taken.'); return; }

    try {
      const existingFilenames = adminAttachments.filter(f => typeof f === 'string');
      const newFiles = adminAttachments.filter(f => typeof f !== 'string');

      let uploadedFilenames = [];
      if (newFiles.length > 0) {
        const formData = new FormData();
        newFiles.forEach(file => {
          formData.append('files', file);
        });
        const uploadRes = await uploadFiles(formData);
        if (uploadRes.success) {
          uploadedFilenames = uploadRes.filenames;
        }
      }

      const finalAttachments = [...existingFilenames, ...uploadedFilenames];
      await processDiscrepancy(selectedRequest.req_no, 'Resolved', correctiveAction, finalAttachments, '');
      await loadData();
      handleCloseModal();
    } catch (err) {
      setModalError(err.message || 'Failed to process resolution.');
    }
  };

  const handleReturnSubmit = async (e) => {
    e.preventDefault();
    setModalError('');
    if (!correctiveAction.trim()) { setModalError('Please specify the return comments / feedback.'); return; }

    try {
      const existingFilenames = adminAttachments.filter(f => typeof f === 'string');
      const newFiles = adminAttachments.filter(f => typeof f !== 'string');

      let uploadedFilenames = [];
      if (newFiles.length > 0) {
        const formData = new FormData();
        newFiles.forEach(file => {
          formData.append('files', file);
        });
        const uploadRes = await uploadFiles(formData);
        if (uploadRes.success) {
          uploadedFilenames = uploadRes.filenames;
        }
      }

      const finalAttachments = [...existingFilenames, ...uploadedFilenames];
      await processDiscrepancy(selectedRequest.req_no, 'Returned', correctiveAction, finalAttachments, '');
      await loadData();
      handleCloseModal();
    } catch (err) {
      setModalError(err.message || 'Failed to process return request.');
    }
  };

  const handleRejectSubmit = async (e) => {
    e.preventDefault();
    setModalError('');
    if (!rejectionReason.trim()) { setModalError('Please specify the rejection reason.'); return; }
    try {
      await processDiscrepancy(selectedRequest.req_no, 'Rejected', '', [], rejectionReason, markFlagged, flagNote);
      await loadData();
      handleCloseModal();
    } catch (err) {
      setModalError(err.message || 'Failed to reject discrepancy.');
    }
  };

  /**
   * Approving a transfer moves a plant between coordinating agencies. The
   * dialog used to ask only "are you sure?", which gives the reader nothing to
   * be sure about — so it now shows what is actually being moved, and from and
   * to whom, above the confirmation.
   */
  const handleProcessTransfer = (tr, status) => {
    const qca = (short, full) => (short && full && short !== full ? `${short} (${full})` : short || full || '—');
    askConfirm({
      title: `${status} plant transfer`,
      message: status === 'Approved'
        ? 'Approving moves this plant to the destination QCA from the effective date. '
          + 'The outgoing assignment is closed and the incoming one opened together.'
        : 'Rejecting leaves the plant with its current QCA. The requester is not notified automatically.',
      details: [
        ['Plant', `${tr.plant_name || '—'} · ${tr.wbes_acronym}`],
        ['Category', tr.energy_category || '—'],
        ['From QCA', tr.from_username ? qca(tr.from_qca_name, tr.from_qca_full_name) : 'Unassigned'],
        ['To QCA', qca(tr.to_qca_name, tr.to_qca_full_name)],
        ['Effective from', formatDateDMY(tr.effective_date)],
        ['Requested by', `${tr.requested_by_name || tr.requested_by}`],
        ['Requested on', formatDateDMY(tr.created_at)],
        ['Region', tr.region || '—'],
      ],
      confirmLabel: status,
      tone: status === 'Approved' ? 'warn' : 'danger',
      action: async () => {
        const res = await processTransferRequest(tr.id, status);
        await loadData();
        if (res.success) notify('success', res.message);
      },
    });
  };

  const handleAdminFileChange = (e) => {
    const files = Array.from(e.target.files);
    // Catch a bad file here so the reason shows in the modal immediately, rather
    // than after a round trip on submit. The server enforces the same rule.
    const bad = validateFiles(files);
    if (bad) { setModalError(bad); e.target.value = ''; return; }
    setModalError('');
    setAdminAttachments(prev => [...prev, ...files]);
  };

  const removeAdminFile = (idx) => {
    setAdminAttachments(prev => prev.filter((_, i) => i !== idx));
  };

  const handleSaveConfig = async (e) => {
    e.preventDefault();
    setConfigSuccess('');
    try {
      // Only what this account actually owns, because the server refuses the
      // rest from either side: the regional keys are written to the caller's
      // own region, which a national account does not have, and the shared
      // email settings are the national administrator's alone. Sending the
      // whole form regardless is what made this page unsaveable for both.
      await updateConfig({
        ...(national ? {
          otpTrustDays: parseInt(otpTrustDays),
          resetOtpMinutes: parseInt(resetOtpMinutes),
          mailDailyCap: parseInt(mailDailyCap),
          resetAbuseEnabled: String(resetAbuseEnabled),
          resetAbuseThreshold: parseInt(resetAbuseThreshold),
          resetAbuseBlockHours: parseInt(resetAbuseBlockHours),
          smtpHost,
          smtpPort,
          smtpSecure: String(smtpSecure),
          smtpUser,
          smtpPass,
          smtpFrom,
        } : {
          maxDays: parseInt(maxDays),
          lockoutAttempts: parseInt(lockoutAttempts),
          allowExtended: String(allowExtended),
          extendedMaxDays: parseInt(extendedMaxDays),
          reraiseWindow: parseInt(reraiseWindow),
          reraiseLimit: parseInt(reraiseLimit),
          require2FA: String(require2FA),
          feature_cycle_data: String(featureCycleData),
          feature_outages: String(featureOutages),
          feature_qca_status: String(featureQcaStatus),
          outage_ISGS: String(outageISGS),
          outage_RE: String(outageRE),
          outage_States: String(outageStates),
          requireNetScheduleFile: String(requireNetFile),
          signupUtilityTypes: signupTypes.join(','),
          postFactoCutoffDay: parseInt(postFactoCutoffDay),
          flaggedThresholdPercent: parseInt(flaggedThreshold),
        }),
      });
      await updateAdminPreference(currentUser.username, landingPref);
      await loadConfig();   // settings are no longer refetched by loadData
      if (onUserUpdate) {
        const updatedUser = { ...currentUser, preferred_landing: landingPref };
        onUserUpdate(updatedUser);
      }
      setConfigSuccess(national
        ? 'Shared email and SMTP settings, and your preferences, updated successfully.'
        : `${currentUser.region} settings and your preferences updated successfully.`);
      await loadData();
    } catch (err) {
      notify('error', err.message || 'Failed to save configuration settings.');
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    setPwError('');
    setPwSuccess('');

    if (!pwCurrent) {
      setPwError('Please enter your current password.');
      return;
    }
    if (!pwNew || !pwConfirm) {
      setPwError('Please fill in both new password fields.');
      return;
    }
    const policyError = validatePassword(pwNew, currentUser.username);
    if (policyError) {
      setPwError(policyError);
      return;
    }
    if (pwNew !== pwConfirm) {
      setPwError('Passwords do not match.');
      return;
    }

    try {
      const res = await changeProfileSettings(currentUser.username, { password: pwNew, currentPassword: pwCurrent });
      if (res.success) {
        setPwSuccess('Password updated successfully!');
        setPwCurrent('');
        setPwNew('');
        setPwConfirm('');
        setPwKey(k => k + 1);
      }
    } catch (err) {
      setPwError(err.message || 'Failed to update password.');
    }
  };

  const handleTestSmtp = async (e) => {
    e.preventDefault();
    setSmtpTestSuccess('');
    setSmtpTestError('');
    if (!testRecipient.trim()) {
      setSmtpTestError('Please enter a recipient email address to send the test message.');
      return;
    }
    setIsTestingSmtp(true);
    try {
      const res = await testSMTPSettings({
        smtpHost,
        smtpPort,
        smtpSecure,
        smtpUser,
        smtpPass,
        smtpFrom,
        testRecipient
      });
      if (res.success) {
        setSmtpTestSuccess(res.message);
      } else {
        setSmtpTestError(res.error || 'SMTP test failed.');
      }
    } catch (err) {
      setSmtpTestError(err.message || 'SMTP test failed.');
    } finally {
      setIsTestingSmtp(false);
    }
  };

  const handleProcessOutage = (id, status) => {
    askConfirm({
      title: `${status} outage report`,
      message: `Set the status of outage report #${id} to ${status}?`,
      confirmLabel: status,
      tone: 'warn',
      action: async () => {
        await processOutageAdmin(id, status);
        await loadData();
        notify('success', `Outage report #${id} marked ${status}.`);
      },
    });
  };

  const handleOpenEditOutage = (out) => {
    setEditingOutage(out);
    setEditOutageUnitNumber(out.unit_number || '');
    setEditOutageType(out.outage_type);
    
    const formatDateTimeLocal = (dateStr) => {
      if (!dateStr) return '';
      const d = new Date(dateStr);
      if (isNaN(d.getTime())) return '';
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    
    setEditOutageFrom(formatDateTimeLocal(out.outage_from));
    setEditOutageTo(formatDateTimeLocal(out.outage_to));
    setEditOutageReason(out.reason);
    setEditOutageStatus(out.status);
    setEditOutageError('');
    setEditOutageSuccess('');
  };

  const handleEditOutageSubmit = async (e) => {
    e.preventDefault();
    setEditOutageError('');
    setEditOutageSuccess('');

    // A renewable filing carries no unit number; only non-RE outages need one.
    const editingRenewable = editingOutage?.energy_category === 'RE';
    if ((!editingRenewable && !editOutageUnitNumber.trim()) || !editOutageFrom || !editOutageTo || !editOutageReason.trim()) {
      setEditOutageError('Please fill in all mandatory fields.');
      return;
    }

    const now = new Date();
    if (new Date(editOutageTo) > now) {
      setEditOutageError('Outage Date & Time To cannot be in the future.');
      return;
    }
    if (new Date(editOutageFrom) > now) {
      setEditOutageError('Outage Date & Time From cannot be in the future.');
      return;
    }

    try {
      await updateOutageAdmin(editingOutage.id, {
        unit_number: editingRenewable ? null : editOutageUnitNumber.trim(),
        outage_type: editOutageType,
        outage_from: editOutageFrom,
        outage_to: editOutageTo,
        reason: editOutageReason.trim(),
        status: editOutageStatus
      });
      setEditOutageSuccess('Outage entry updated successfully!');
      await loadData();
      setTimeout(() => {
        setEditingOutage(null);
      }, 800);
    } catch (err) {
      setEditOutageError(err.message || 'Failed to update outage.');
    }
  };

  const handleDeleteOutage = (id) => {
    askConfirm({
      title: 'Delete outage entry',
      message: `Permanently delete outage entry #${id}?\n\nThis cannot be undone.`,
      confirmLabel: 'Delete permanently',
      tone: 'danger',
      action: async () => {
        await deleteOutageAdmin(id);
        await loadData();
        notify('success', `Outage entry #${id} deleted.`);
      },
    });
  };

  // Working Date Mode Toggle
  const handleToggleWorkingDateMode = (checked) => {
    setWorkingDateMode(checked);
    if (checked) {
      setFromDate(workingDate);
      setToDate(workingDate);
    } else {
      // Revert to wide range default
      setFromDate('2026-06-01');
      setToDate('2026-07-15');
    }
  };

  /**
   * Point the date range at one financial-year week. Week 1 contains 1 April,
   * so it usually starts in March — see utils/financialYear.js.
   */
  const applyFyWeek = (year, week) => {
    const range = fyWeekRange(year, week);
    if (!range) return;
    setFromDate(range.start);
    setToDate(range.end);
    setCurrentPage(1);
  };

  const handleFyYearChange = (year) => {
    const y = Number(year);
    // A 53-week year narrowing to 52 would otherwise leave week 53 selected.
    const week = Math.min(fyWeek, weeksInFY(y));
    setFyYear(y);
    setFyWeek(week);
    applyFyWeek(y, week);
  };

  const handleFyWeekChange = (week) => {
    const w = Number(week);
    setFyWeek(w);
    applyFyWeek(fyYear, w);
  };

  const handleShiftWeek = (delta) => {
    let y = fyYear, w = fyWeek + delta;
    // Stepping past either end rolls into the neighbouring financial year.
    if (w < 1) { y -= 1; w = weeksInFY(y); }
    else if (w > weeksInFY(y)) { y += 1; w = 1; }
    setFyYear(y); setFyWeek(w); applyFyWeek(y, w);
  };

  const handleToggleWeekMode = (on) => {
    setWeekMode(on);
    if (on) {
      setWorkingDateMode(false);
      applyFyWeek(fyYear, fyWeek);
    }
  };

  /** Run the search that has been typed. Nothing queries until this happens. */
  const handleSearch = () => {
    setSearchQuery(searchInput.trim());
    setCurrentPage(1);
  };

  const handleShiftDay = (days) => {
    const newDateStr = shiftDaysISO(workingDate, days);
    setWorkingDate(newDateStr);
    setFromDate(newDateStr);
    setToDate(newDateStr);
  };

  // Escape closes the open modal, and the page behind it stops scrolling.
  useModalDismiss(!!selectedRequest, handleCloseModal);
  useModalDismiss(!!editingOutage, () => setEditingOutage(null));

  // Filter Logic is performed on the server side, but status sorting is client-side
  // Skeletons are for a first load, not a refresh — see the render sites below.
  const showSkeleton = (list) => isLoading && list.length === 0;

  const filteredRequests = [...discrepancies].sort((a, b) => {
    const pA = getStatusPriority(a.status);
    const pB = getStatusPriority(b.status);
    if (pA !== pB) return pA - pB;
    return (b.req_no || 0) - (a.req_no || 0);
  });

  const pendingRequests = discrepancies.filter(r => r.status === 'Pending');
  const totalPending = pendingRequests.length;
  const totalHistorical = discrepancies.filter(r => r.status !== 'Pending').length;

  const getChartData = () => {
    const dates = [];
    for (let i = 6; i >= 0; i--) {
      dates.push(daysAgoISO(i));
    }
    return dates.map(date => ({
      date: date.slice(5),
      conventional: discrepancies.filter(r => r.request_date?.slice(0,10) === date && r.energy_category === 'ISGS').length,
      renewable: discrepancies.filter(r => r.request_date?.slice(0,10) === date && r.energy_category === 'RE').length,
    }));
  };

  const chartData = getChartData();
  const maxChartVal = Math.max(...chartData.map(d => d.conventional + d.renewable), 1);

  // Trigger Outage download CSV
  const handleOutagesDownload = () => {
    downloadFile(`/outages/download-excel?fromDate=${fromDate}&toDate=${toDate}&outageType=${outageTypeFilter}`, 'unit_outages.xlsx')
      .catch(err => notify('error', err.message));
  };

  // Trigger Cycle ZIP download
  const handleCycleDownload = () => {
    downloadFile(`/cycle-data/download-zip?fromDate=${fromDate}&toDate=${toDate}`, 'cycle_data.zip')
      .catch(err => notify('error', err.message));
  };

  return (
    <div className="dashboard-layout">
      <ConfirmDialog {...confirmProps} />

      {notice && (
        <Banner type={notice.type} message={notice.message}>
          <button
            type="button"
            onClick={clearNotice}
            className="btn btn-secondary"
            style={{ padding: '2px 8px', fontSize: '0.7rem', marginLeft: '10px' }}
          >
            Dismiss
          </button>
        </Banner>
      )}

      <Banner type="error" message={loadError} onRetry={loadData} />

      {activeTab === 'dashboard' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <LayoutDashboard />
              <span>Operations Overview Dashboard</span>
            </h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '4px' }}>
              {currentUser.region || 'NLDC'} system status metrics for energy scheduling discrepancies.
            </p>
          </div>

          <div className="stats-grid">
            <div className="glass-panel stat-card" style={{ borderLeft: '4px solid var(--accent-blue)' }}>
              <div><span className="stat-label">Pending Filings</span><div className="stat-value">{totalPending}</div></div>
              <div className="stat-icon-wrapper" style={{ background: 'rgba(59,130,246,0.1)', color: 'var(--accent-blue)' }}><FileText size={24} /></div>
            </div>
            <div className="glass-panel stat-card" style={{ borderLeft: '4px solid #f59e0b' }}>
              <div><span className="stat-label">Historical Requests</span><div className="stat-value">{totalHistorical}</div></div>
              <div className="stat-icon-wrapper" style={{ background: 'rgba(245,158,11,0.1)', color: '#f59e0b' }}><CheckCircle2 size={24} /></div>
            </div>
          </div>

          <div className="chart-container glass-panel">
            <h3 className="chart-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <BarChart3 size={18} style={{ color: 'var(--accent-blue)' }} />
              Schedule Discrepancy Submission Trends (Last 7 Days)
            </h3>
            <div style={{ position: 'relative', height: '220px', width: '100%', marginTop: '10px' }}>
              <svg className="chart-svg" viewBox="0 0 700 200" preserveAspectRatio="none">
                <line x1="40" y1="40" x2="680" y2="40" stroke="rgba(0,0,0,0.05)" strokeWidth="1" />
                <line x1="40" y1="90" x2="680" y2="90" stroke="rgba(0,0,0,0.05)" strokeWidth="1" />
                <line x1="40" y1="140" x2="680" y2="140" stroke="rgba(0,0,0,0.05)" strokeWidth="1" />
                <line x1="40" y1="180" x2="680" y2="180" stroke="rgba(0,0,0,0.08)" strokeWidth="1" />
                {chartData.map((d, index) => {
                  const x = 70 + index * 85;
                  const convHeight = (d.conventional / maxChartVal) * 120;
                  const reHeight = (d.renewable / maxChartVal) * 120;
                  const convY = 180 - convHeight;
                  const reY = convY - reHeight;
                  return (
                    <g key={index}>
                      {d.conventional > 0 && <rect x={x} y={convY} width="35" height={convHeight} fill="url(#blueGrad)" rx="3" />}
                      {d.renewable > 0 && <rect x={x} y={reY} width="35" height={reHeight} fill="url(#tealGrad)" rx="3" />}
                      <text x={x + 17.5} y="195" fill="var(--text-secondary)" fontSize="10" textAnchor="middle">{d.date}</text>
                      {(d.conventional + d.renewable) > 0 && (
                        <text x={x + 17.5} y={reY - 8} fill="var(--text-primary)" fontSize="10" fontWeight="bold" textAnchor="middle">
                          {d.conventional + d.renewable}
                        </text>
                      )}
                    </g>
                  );
                })}
                <defs>
                  <linearGradient id="blueGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#3b82f6" /><stop offset="100%" stopColor="#1d4ed8" />
                  </linearGradient>
                  <linearGradient id="tealGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#10b981" /><stop offset="100%" stopColor="#0f766e" />
                  </linearGradient>
                </defs>
              </svg>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'requests' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div className="flex-row-between">
            <div>
              <h2>Discrepancy Requests</h2>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '4px' }}>
                Manage energy station discrepancy filings, review details, and resolve/reject/return records.
              </p>
            </div>
            {/* The flagged report is about these filings, so it opens here
                rather than taking a ninth tab and breaking the 4 + 4 row. */}
            <button type="button" className={`btn ${showTracker ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setShowTracker(v => !v)}
              title="Filers your reviewers marked as flagged when rejecting">
              <Repeat size={15} /> {showTracker ? 'Hide' : 'Flagged Filing'}
            </button>
            <div className="category-tabs subtabs category-filter">
              {/* Rendered from the shared category list so a category added to
                  the data model cannot be silently missing here — this row had
                  gained States but not Traders. Each tab carries its category's
                  in-house icon, tinted its category colour (see .category-filter
                  in index.css) and turned white on the active tab. */}
              <button className={`category-tab ${categoryFilter === 'both' ? 'active' : ''}`} onClick={() => setCategoryFilter('both')} title="All Categories">
                <CategoryIcon category="both" size={16} /><span className="tab-label">All Categories</span>
              </button>
              {CATEGORIES.map(cat => (
                <button key={cat}
                  className={`category-tab ${categoryFilter === cat ? 'active' : ''}`}
                  onClick={() => setCategoryFilter(cat)} title={categoryLabel(cat)}>
                  <CategoryIcon category={cat} size={16} /><span className="tab-label">{categoryLabel(cat)}</span>
                </button>
              ))}
            </div>
          </div>

          {showTracker && <FlaggedTracker />}

          <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '15px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '16px', alignItems: 'end' }}>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label htmlFor="ad-search-request">Search Request</label>
                <div className="search-field">
                  <div className="search-input-wrap">
                    <input
                      id="ad-search-request"
                      type="text"
                      className="form-control"
                      placeholder="Req No, Station Name..."
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleSearch(); } }}
                    />
                    <Search size={14} className="search-input-icon" />
                  </div>
                  <button type="button" className="btn btn-primary search-go" onClick={handleSearch}>
                    Search
                  </button>
                </div>
                {searchQuery && searchQuery !== searchInput.trim() && (
                  <span className="settings-field-hint">
                    Showing results for &ldquo;{searchQuery}&rdquo; — press Search to update.
                  </span>
                )}
              </div>
              
              {!workingDateMode && !weekMode && (
                <>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label htmlFor="ad-correction-from-date">Correction From Date</label>
                    <input id="ad-correction-from-date" type="date" className="form-control" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label htmlFor="ad-correction-to-date">Correction To Date</label>
                    <input id="ad-correction-to-date" type="date" className="form-control" value={toDate} onChange={(e) => setToDate(e.target.value)} />
                  </div>
                </>
              )}

              {/* Financial-year week. The dates are derived, so they are shown
                  read-only rather than hidden — Week 1 reaching back into March
                  looks like a bug until you can see the actual days. */}
              {weekMode && (
                <>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label htmlFor="ad-fy-year">Financial Year</label>
                    <select id="ad-fy-year" className="form-control" value={fyYear}
                      onChange={(e) => handleFyYearChange(e.target.value)}>
                      {Array.from({ length: 11 }, (_, i) => fyYear - 5 + i).map(y => (
                        <option key={y} value={y}>{fyLabel(y)}</option>
                      ))}
                    </select>
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label htmlFor="ad-fy-week">Week</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <button type="button" className="btn btn-secondary" style={{ padding: '8px 11px' }}
                        onClick={() => handleShiftWeek(-1)} title="Previous week">◀</button>
                      <select id="ad-fy-week" className="form-control" value={fyWeek}
                        onChange={(e) => handleFyWeekChange(e.target.value)}>
                        {Array.from({ length: weeksInFY(fyYear) }, (_, i) => i + 1).map(w => (
                          <option key={w} value={w}>Week {w}</option>
                        ))}
                      </select>
                      <button type="button" className="btn btn-secondary" style={{ padding: '8px 11px' }}
                        onClick={() => handleShiftWeek(1)} title="Next week">▶</button>
                    </div>
                    <span className="settings-field-hint">
                      {formatDateDMY(fromDate)} – {formatDateDMY(toDate)}
                      {' · '}{weeksInFY(fyYear)} weeks in FY {fyLabel(fyYear)}
                    </span>
                  </div>
                </>
              )}

              {workingDateMode && (
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label htmlFor="ad-working-date">Working Date</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input id="ad-working-date" type="date" className="form-control" value={workingDate} onChange={(e) => { setWorkingDate(e.target.value); setFromDate(e.target.value); setToDate(e.target.value); }} />
                    <button className="btn btn-secondary" style={{ padding: '8px 12px' }} onClick={() => handleShiftDay(-1)}>◀</button>
                    <button className="btn btn-secondary" style={{ padding: '8px 12px' }} onClick={() => handleShiftDay(1)}>▶</button>
                  </div>
                </div>
              )}

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label htmlFor="ad-discrepancy-type">Discrepancy Type</label>
                <select id="ad-discrepancy-type" className="form-control" value={typeFilter} onChange={(e) => { setTypeFilter(e.target.value); setCurrentPage(1); }}>
                  <option value="ALL">All Types</option>
                  {FILTERABLE_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label htmlFor="ad-status-filter">Status</label>
                <select id="ad-status-filter" className="form-control" value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setCurrentPage(1); }}>
                  <option value="ALL">All Statuses</option>
                  <option value="Awaiting Consent">Awaiting Consent</option>
                  <option value="Pending">Pending</option>
                  <option value="Returned">Returned</option>
                  <option value="Resolved">Resolved</option>
                  <option value="Rejected">Rejected</option>
                </select>
              </div>
              <button className="btn btn-secondary" style={{ height: '40px' }} onClick={() => { setSearchInput(''); setSearchQuery(''); setFromDate(daysAgoISO(30)); setToDate(todayISO()); setWorkingDate(todayISO()); setWorkingDateMode(false); setWeekMode(false); setTypeFilter('ALL'); setStatusFilter('ALL'); setCurrentPage(1); }}>
                Reset Filters
              </button>
            </div>

            <div className="filter-modes">
              <label className="filter-mode" htmlFor="workingDateCheck">
                <input type="checkbox" id="workingDateCheck" checked={workingDateMode}
                  onChange={(e) => { handleToggleWorkingDateMode(e.target.checked); if (e.target.checked) setWeekMode(false); }} />
                <span>Working Date Mode <span className="filter-mode-hint">— one day at a time</span></span>
              </label>
              <label className="filter-mode" htmlFor="fyWeekCheck">
                <input type="checkbox" id="fyWeekCheck" checked={weekMode}
                  onChange={(e) => handleToggleWeekMode(e.target.checked)} />
                <span>Financial Year Week <span className="filter-mode-hint">— Mon–Sun, Week 1 contains 1 April</span></span>
              </label>
            </div>
          </div>

          <div className="table-container">
            <table className="custom-table">
              <thead>
                <tr>
                  <th scope="col">Req No</th>
                  <th scope="col">Request By</th>
                  <th scope="col">Filed Date</th>
                  <th scope="col">Correction Date</th>
                  <th scope="col">Days Diff</th>
                  <th scope="col">Category</th>
                  <th scope="col">Type of Discrepancy</th>
                  <th scope="col">Time Blocks</th>
                  <th scope="col">Attachments</th>
                  <th scope="col">Status</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {showSkeleton(filteredRequests) ? (
                  <SkeletonRows rows={7} columns={11} />
                ) : filteredRequests.length === 0 ? (
                  <tr>
                    <td colSpan="11">
                      <EmptyState
                        title="No discrepancy records"
                        hint="Nothing matches the current filters. Try widening the date range, clearing the search, or switching the status filter to All."
                      />
                    </td>
                  </tr>
                ) : (
                  filteredRequests.map((req) => (
                    <tr key={req.req_no} className={`${req.energy_category} status-${req.status.toLowerCase()}`} style={{ cursor: 'pointer' }}>
                      <td onClick={() => handleOpenActionModal(req, 'view')} style={{ fontWeight: 'bold' }}>#{req.req_no}</td>
                      <td onClick={() => handleOpenActionModal(req, 'view')} style={{ fontWeight: '500' }}>
                        {req.request_by_name || req.request_by}
                        {req.request_by_name && <span style={{ display: 'block', fontWeight: 400, fontSize: '0.72rem', color: 'var(--text-muted)' }}>{req.request_by}</span>}
                      </td>
                      <td onClick={() => handleOpenActionModal(req, 'view')}>{formatDateDMY(req.request_date)}</td>
                      <td onClick={() => handleOpenActionModal(req, 'view')}>{formatDateDMY(req.correction_for_date)}</td>
                      <td onClick={() => handleOpenActionModal(req, 'view')}>
                        <span style={{ color: req.days_diff > config.maxDays ? 'var(--warn-strong)' : 'var(--text-primary)', fontWeight: req.days_diff > config.maxDays ? 'bold' : 'normal' }}>
                          {req.days_diff} day{req.days_diff !== 1 ? 's' : ''}
                          {req.days_diff > config.maxDays && <span style={{ marginLeft: '4px' }} title={`Beyond regulation limit of ${config.maxDays} days`}>⚠️</span>}
                        </span>
                      </td>
                      <td onClick={() => handleOpenActionModal(req, 'view')}><span className={`energy-badge ${req.energy_category}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}><CategoryIcon category={req.energy_category} size={12} />{categoryShort(req.energy_category)}</span></td>
                      <td onClick={() => handleOpenActionModal(req, 'view')} style={{ maxWidth: '180px' }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                          {req.discrepancy_type ? (
                            req.discrepancy_type.match(/<[^>]+>/g)?.map((tag, idx) => (
                              <span key={idx} style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                                background: 'rgba(59,130,246,0.1)',
                                color: 'var(--link-text)',
                                border: '1px solid rgba(59,130,246,0.2)',
                                borderRadius: '4px',
                                padding: '2px 6px',
                                fontSize: '0.72rem',
                                fontWeight: '600',
                                whiteSpace: 'normal',
                                wordBreak: 'break-word'
                              }}>
                                <DiscrepancyTypeIcon type={tag.slice(1, -1)} size={12} style={{ flexShrink: 0 }} />
                                {tag.slice(1, -1)}
                              </span>
                            ))
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem' }}>General</span>
                          )}
                        </div>
                      </td>
                      <td onClick={() => handleOpenActionModal(req, 'view')} style={{ maxWidth: '120px', wordBreak: 'break-word', whiteSpace: 'normal', fontSize: '0.8rem' }}>{req.time_blocks}</td>
                      <td onClick={() => handleOpenActionModal(req, 'view')}>
                        {req.files && req.files.length > 0 ? (
                          <span style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '0.75rem', color: 'var(--accent-blue)' }}>
                            <FileText size={12} />{req.files.length} attached
                          </span>
                        ) : <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem' }}>None</span>}
                      </td>
                      <td onClick={() => handleOpenActionModal(req, 'view')}>
                        <span className={`status-badge ${statusClass(req.status)}`}>{req.status}</span>
                        {/* Where a trade has got to, without opening it. A row
                            reading "Pending" tells this region nothing about
                            whether the other one has answered yet. */}
                        {consentBadge(req) && (
                          <span className={`status-badge ${consentBadge(req).tone}`}
                            style={{ marginTop: '3px', display: 'inline-flex', fontSize: '0.68rem' }}>
                            {consentBadge(req).text}
                          </span>
                        )}
                      </td>
                      <td>
                        {/* A consented trade is the correcting region's to fix.
                            The consenting region sees Details, not the three
                            action buttons. */}
                        {req.status === 'Pending' && (
                          !isTrade(req) || !req.consent_state
                          || currentUser.role === 'SUPERADMIN'
                          || currentUser.region === req.correcting_region
                        ) ? (
                          <div style={{ display: 'flex', gap: '6px' }}>
                            <button className="btn btn-teal" style={{ padding: '4px 8px', fontSize: '0.75rem' }} onClick={(e) => { e.stopPropagation(); handleOpenActionModal(req, 'resolve'); }}>Resolve</button>
                            <button className="btn btn-warning" style={{ padding: '4px 8px', fontSize: '0.75rem', background: 'var(--warn-strong)', color: 'var(--on-accent)' }} onClick={(e) => { e.stopPropagation(); handleOpenActionModal(req, 'return'); }}>Return</button>
                            <button className="btn btn-danger" style={{ padding: '4px 8px', fontSize: '0.75rem' }} onClick={(e) => { e.stopPropagation(); handleOpenActionModal(req, 'reject'); }}>Reject</button>
                          </div>
                        ) : (
                          <button className="btn btn-secondary" style={{ padding: '4px 8px', fontSize: '0.75rem' }} onClick={(e) => { e.stopPropagation(); handleOpenActionModal(req, 'view'); }}>Details</button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination Controls */}
          {totalRecords > 0 && (
            <div className="flex-row-between" style={{ marginTop: '15px', background: 'var(--bg-secondary)', padding: '12px 20px', borderRadius: '10px', border: '1px solid var(--border-color)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem' }}>
                <span>Show</span>
                <select 
                  className="form-control" 
                  style={{ width: '70px', height: '32px', padding: '0 8px', borderRadius: '6px', cursor: 'pointer' }}
                  value={pageSize}
                  onChange={(e) => {
                    const val = parseInt(e.target.value);
                    setPageSize(val);
                    setCurrentPage(1);
                    localStorage.setItem('preferredPageSize', val);
                  }}
                >
                  <option value="10">10</option>
                  <option value="25">25</option>
                  <option value="50">50</option>
                </select>
                <span style={{ color: 'var(--text-secondary)' }}>records per page (Total: {totalRecords})</span>
              </div>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button 
                  className="btn btn-secondary" 
                  style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                  onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
                  disabled={currentPage === 1}
                >
                  Previous
                </button>
                <span style={{ padding: '6px 12px', fontSize: '0.85rem', fontWeight: 'bold' }}>
                  Page {currentPage} of {Math.ceil(totalRecords / pageSize)}
                </span>
                <button 
                  className="btn btn-secondary" 
                  style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                  onClick={() => setCurrentPage(prev => Math.min(prev + 1, Math.ceil(totalRecords / pageSize)))}
                  disabled={currentPage === Math.ceil(totalRecords / pageSize) || totalRecords === 0}
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Outages list tab */}
      {activeTab === 'outages' && featureOutages && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div className="flex-row-between">
            <div>
              <h2>Generating Unit Outages Logs</h2>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '4px' }}>
                View and download the outages filed by conventional/RE generators.
              </p>
            </div>
            <button className="btn btn-teal" onClick={handleOutagesDownload} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Download size={16} /> Export Outages Report (CSV)
            </button>
          </div>

          {/* Filters Bar */}
          <div className="glass-panel" style={{ padding: '20px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '16px', alignItems: 'end' }}>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label htmlFor="ad-outage-date-from">Outage Date From</label>
              <input id="ad-outage-date-from" type="date" className="form-control" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label htmlFor="ad-outage-date-to">Outage Date To</label>
              <input id="ad-outage-date-to" type="date" className="form-control" value={toDate} onChange={(e) => setToDate(e.target.value)} />
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label htmlFor="ad-outage-type">Outage Type</label>
              <select id="ad-outage-type" className="form-control" value={outageTypeFilter} onChange={(e) => setOutageTypeFilter(e.target.value)}>
                <option value="All">All Outage Types</option>
                <option value="Partial Outage">Partial Outage</option>
                <option value="Forced Outage">Forced Outage</option>
              </select>
            </div>
            <button className="btn btn-secondary" style={{ height: '40px' }} onClick={() => { setFromDate('2026-06-01'); setToDate('2026-07-15'); setOutageTypeFilter('All'); }}>
              Reset Range
            </button>
          </div>

          <div className="table-container">
            <table className="custom-table">
              <thead>
                <tr>
                  <th scope="col">Timestamp</th>
                  <th scope="col">Generator Station</th>
                  <th scope="col">Unit Number</th>
                  <th scope="col">Outage Type</th>
                  <th scope="col">Outage Date From</th>
                  <th scope="col">Outage Date To</th>
                  <th scope="col">Reason of Outage</th>
                  <th scope="col">Attachment</th>
                  <th scope="col">Approval Status</th>
                  <th scope="col" style={{ textAlign: 'center' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {showSkeleton(outagesList) ? (
                  <SkeletonRows rows={5} columns={10} />
                ) : outagesList.filter(o => outageTypeFilter === 'All' || o.outage_type === outageTypeFilter).length === 0 ? (
                  <tr>
                    <td colSpan="10">
                      <EmptyState title="No outage reports" hint="No unit outages have been filed for this date range and type." />
                    </td>
                  </tr>
                ) : (
                  outagesList
                    .filter(o => outageTypeFilter === 'All' || o.outage_type === outageTypeFilter)
                    .map((out) => (
                      <tr key={out.id}>
                        <td>{formatDateDMYHM(out.created_at)}</td>
                        <td style={{ fontWeight: '500' }}>{out.generator_name} ({out.username})</td>
                        <td style={{ fontWeight: '600' }}>{out.unit_number || '—'}</td>
                        <td>
                          <span className={`status-badge ${out.outage_type === 'Forced Outage' ? 'rejected' : 'returned'}`}>
                            {out.outage_type}
                          </span>
                        </td>
                        <td>{formatDateDMYHM(out.outage_from)}</td>
                        <td>{formatDateDMYHM(out.outage_to)}</td>
                        <td>{out.reason}</td>
                        <td>
                          {Array.isArray(out.files) && out.files.length > 0 ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                              {out.files.map((file, idx) => (
                                <button key={idx} type="button" onClick={() => downloadFile(`/upload/${encodeURIComponent(file)}`, file).catch(err => notify('error', err.message))} className="btn btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.72rem', padding: '3px 6px', width: 'fit-content' }}>
                                  <FileText size={12} />{originalFilename(file)}
                                </button>
                              ))}
                            </div>
                          ) : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                        </td>
                        <td>
                          <span className={`status-badge ${out.status === 'Approved' ? 'resolved' : (out.status === 'Rejected' ? 'rejected' : 'pending')}`}>
                            {out.status}
                          </span>
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                            {out.status === 'Pending' && (
                              <>
                                <button
                                  className="btn btn-teal"
                                  style={{ padding: '4px 8px', fontSize: '0.75rem', height: '28px' }}
                                  onClick={() => handleProcessOutage(out.id, 'Approved')}
                                >
                                  Approve
                                </button>
                                <button
                                  className="btn btn-secondary"
                                  style={{ padding: '4px 8px', fontSize: '0.75rem', height: '28px', color: 'var(--danger-text)' }}
                                  onClick={() => handleProcessOutage(out.id, 'Rejected')}
                                >
                                  Reject
                                </button>
                              </>
                            )}
                            {/* A rejected filing stays on record; the RLDC may reconsider and
                                approve it later. The filer cannot re-raise it themselves. */}
                            {out.status === 'Rejected' && (
                              <button
                                className="btn btn-teal"
                                style={{ padding: '4px 8px', fontSize: '0.75rem', height: '28px' }}
                                onClick={() => handleProcessOutage(out.id, 'Approved')}
                              >
                                Approve
                              </button>
                            )}
                            <button
                              className="btn btn-secondary"
                              style={{ padding: '4px 8px', fontSize: '0.75rem', height: '28px', display: 'flex', alignItems: 'center', gap: '4px' }}
                              onClick={() => handleOpenEditOutage(out)}
                            >
                              <Edit size={12} /> Edit
                            </button>
                            <button
                              className="btn btn-secondary"
                              style={{ padding: '4px 8px', fontSize: '0.75rem', height: '28px', display: 'flex', alignItems: 'center', gap: '4px', color: 'var(--danger-text)' }}
                              onClick={() => handleDeleteOutage(out.id)}
                            >
                              <Trash2 size={12} /> Delete
                            </button>
                          </div>
                        </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Cycle Downloads tab */}
      {activeTab === 'cycle_downloads' && featureCycleData && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div className="flex-row-between">
            <div>
              <h2>Open / Closed Cycle Generation Data</h2>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '4px' }}>
                Download cycle operational excel sheets uploaded by select authorized utility stations.
              </p>
            </div>
            <button className="btn btn-teal" onClick={handleCycleDownload} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Download size={16} /> Download Selected Range Files (ZIP)
            </button>
          </div>

          {/* Filters Bar */}
          <div className="glass-panel" style={{ padding: '20px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px', alignItems: 'end' }}>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label htmlFor="ad-cycle-period-from">Cycle Period From</label>
              <input id="ad-cycle-period-from" type="date" className="form-control" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label htmlFor="ad-cycle-period-to">Cycle Period To</label>
              <input id="ad-cycle-period-to" type="date" className="form-control" value={toDate} onChange={(e) => setToDate(e.target.value)} />
            </div>
            <button className="btn btn-secondary" style={{ height: '40px' }} onClick={() => { setFromDate('2026-06-01'); setToDate('2026-07-15'); }}>
              Reset Range
            </button>
          </div>

          <div className="table-container">
            <table className="custom-table">
              <thead>
                <tr>
                  <th scope="col">Upload Timestamp</th>
                  <th scope="col">Generator Utility</th>
                  <th scope="col">Cycle Duration Date Range</th>
                  <th scope="col">Filename</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {showSkeleton(cycleList) ? (
                  <SkeletonRows rows={4} columns={5} />
                ) : cycleList.length === 0 ? (
                  <tr>
                    <td colSpan="5">
                      <EmptyState title="No cycle data uploads" hint="Uploads made by stations in this date range will appear here." />
                    </td>
                  </tr>
                ) : (
                  cycleList.map((c) => {
                    const cleanName = originalFilename(c.filename);
                    return (
                      <tr key={c.id}>
                        <td>{formatDateDMYHM(c.created_at)}</td>
                        <td style={{ fontWeight: '500' }}>{c.username}</td>
                        <td style={{ fontWeight: '600' }}>{formatDateDMY(c.start_date)} to {formatDateDMY(c.end_date)}</td>
                        <td style={{ fontFamily: 'monospace', fontSize: '0.8rem' }}>{cleanName}</td>
                        <td>
                          <button type="button" onClick={() => downloadFile(`/upload/${encodeURIComponent(c.filename)}`, c.filename).catch(err => notify('error', err.message))} className="btn btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.75rem', padding: '4px 8px' }}>
                            <Download size={12} /> Download Excel
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === 'settings' && (
        <div style={{ maxWidth: '1280px', margin: '0 auto', width: '100%' }}>

          {/* Full-width header band — the title, description, save banner and
              scope note span the top so the section cards below can pack the
              whole width instead of leaving a lonely column. */}
          <div style={{ marginBottom: '22px' }}>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' }}>
              <Save /><span>{national ? 'Shared Email Settings' : 'Region Settings'}</span>
            </h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '18px' }}>
              {national
                ? 'Adjust the mail allowance, the SMTP account that delivers login codes, and your default landing preference.'
                : 'Adjust the system lock thresholds, regulation limits, and default landing preferences.'}
            </p>

            <Banner type="success" message={configSuccess} />

            {/* Settings are per region, so say plainly whose are on screen —
                otherwise an admin cannot tell whether a change is local. */}
            <div className="settings-scope">
              <span className="region-badge">{national ? 'NLDC' : currentUser.region}</span>
              <span>
                {national ? (
                  <>
                    These are the <strong>shared</strong> email settings — one mail account serves
                    every despatch centre, and changing them here changes them for all of them.
                    Filing rules, security and feature switches belong to each region and are set
                    by that region&rsquo;s own administrator.
                  </>
                ) : (
                  <>
                    These settings apply to <strong>{regionLabel(currentUser.region)}</strong> only —
                    other despatch centres keep their own.
                  </>
                )}
              </span>
            </div>
          </div>

          {/* Section-card grid — each logical group is its own card. The cards
              flow in CSS columns (masonry-style) so a short card is followed
              straight away by the next one in its column, with no row-alignment
              gaps under uneven heights. */}
          <form onSubmit={handleSaveConfig}>
            <div className="settings-grid">
              {/* Everything down to the end of the self-registration fieldset
                  belongs to one despatch centre. A national account has none, so
                  it is shown none of it — the server would refuse the write. */}
              {!national && (<>
              {/* ── Discrepancy filing rules ─────────────────────────────── */}
              <section className="glass-panel settings-card">
              <h3 className="settings-heading" style={{ marginTop: 0 }}>Discrepancy Filing Rules</h3>
              <p className="settings-hint">How far back stations may file, how often they may re-raise, and when the correction window shuts.</p>

              <div className="form-group">
                <label htmlFor="ad-maximum-discrepancy-filing-limit-days-iegc-6-5-33">Maximum Discrepancy Filing Limit (Days — IEGC 6.5.33)</label>
                <input id="ad-maximum-discrepancy-filing-limit-days-iegc-6-5-33" type="number" className="form-control" value={maxDays} onChange={(e) => setMaxDays(e.target.value)} />
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>How far back users can submit new discrepancies. Default: 5 days.</span>
              </div>

              {/* Extended Filing Toggles */}
              <div className="form-group" style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '15px 0' }}>
                <input type="checkbox" id="allowExtended" checked={allowExtended} onChange={(e) => setAllowExtended(e.target.checked)} style={{ width: '16px', height: '16px', cursor: 'pointer' }} />
                <label htmlFor="allowExtended" style={{ cursor: 'pointer', marginBottom: 0, fontSize: '0.85rem', fontWeight: '500' }}>Allow filing beyond regulation limits (Extended Filing window)</label>
              </div>

              {allowExtended && (
                <div className="form-group" style={{ animation: 'modalFadeIn 0.2s ease-out' }}>
                  <label htmlFor="ad-extended-discrepancy-filing-limit-days">Extended Discrepancy Filing Limit (Days)</label>
                  <input id="ad-extended-discrepancy-filing-limit-days" type="number" className="form-control" value={extendedMaxDays} onChange={(e) => setExtendedMaxDays(e.target.value)} />
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Absolute maximum days back allowed when extended filing is active. Default: 15 days.</span>
                </div>
              )}

              {/* Reraise Window & Limit Parameters */}
              <div className="form-group">
                <label htmlFor="ad-re-raise-filing-window-time-limit-days">Re-Raise Filing Window Time Limit (Days)</label>
                <input id="ad-re-raise-filing-window-time-limit-days" type="number" className="form-control" value={reraiseWindow} onChange={(e) => setReraiseWindow(e.target.value)} />
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>How many days back from correction date users can re-raise. Default: 45 days.</span>
              </div>

              <div className="form-group">
                <label htmlFor="ad-re-raise-count-limit-per-discrepancy">Re-Raise Count Limit (Per Discrepancy)</label>
                <input id="ad-re-raise-count-limit-per-discrepancy" type="number" className="form-control" value={reraiseLimit} onChange={(e) => setReraiseLimit(e.target.value)} />
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>How many times a discrepancy can be re-opened. Default: 2 times.</span>
              </div>

              {/* Both of these were already read per region by the filing and
                  flagged-tracker code, and seeded for every region, but had no
                  field anywhere — the tracker's own caption pointed at this
                  page for a setting that could not be reached. */}
              <div className="form-group">
                <label htmlFor="ad-post-facto-cutoff-day">Post-Facto Correction Closes On Day (Of The Following Month)</label>
                <input id="ad-post-facto-cutoff-day" type="number" min="1" max="28" className="form-control"
                  value={postFactoCutoffDay} onChange={(e) => setPostFactoCutoffDay(e.target.value)} />
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>After this day, the previous month&rsquo;s filing window is shut for good. Default: 15.</span>
              </div>

              <div className="form-group">
                <label htmlFor="ad-flagged-threshold-percent">Flag A Filer At … % Of Discrepancies Marked Flagged</label>
                <input id="ad-flagged-threshold-percent" type="number" min="1" max="100" className="form-control"
                  value={flaggedThreshold} onChange={(e) => setFlaggedThreshold(e.target.value)} />
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>The share that puts an account on the flagged tracker. Default: 40%.</span>
              </div>

              {/* The Net Schedule attachment rule is a filing requirement, so it
                  sits with the other filing rules rather than the feature toggles. */}
              <div className={`settings-toggle-card${requireNetFile ? '' : ' off'}`}>
                <label htmlFor="ad-require-net-file" className="settings-toggle-label">
                  <input
                    id="ad-require-net-file"
                    type="checkbox"
                    checked={requireNetFile}
                    onChange={(e) => setRequireNetFile(e.target.checked)}
                  />
                  <span>Require the WBES Net Schedule Report Summary when filing</span>
                </label>
                <p className="settings-toggle-note">
                  {requireNetFile
                    ? `${categoryLabel('ISGS')} and ${categoryLabel('RE')} filers must attach the "NetSchdReportSummary@…" Excel downloaded from WBES. Other supporting files (PDFs etc.) stay optional and unrestricted.`
                    : 'Switched off. Attachments are entirely optional and no filename is required.'}
                </p>
              </div>
              </section>

              {/* ── Security & access ────────────────────────────────────
                  Login controls. These were previously buried under an
                  "Outage Form Access Controls" heading, which is not what
                  they govern. */}
              <section className="glass-panel settings-card">
              <h3 className="settings-heading">Security &amp; Access</h3>
              <p className="settings-hint">Who can sign in, and what they must present to do so.</p>

              {/* Master OTP switch — the escape hatch when mail delivery fails.
                  Individual accounts can also be exempted from User Management. */}
              <div className={`settings-toggle-card${require2FA ? '' : ' warn'}`}>
                <label htmlFor="ad-require-2fa" className="settings-toggle-label">
                  <input
                    id="ad-require-2fa"
                    type="checkbox"
                    checked={require2FA}
                    onChange={(e) => setRequire2FA(e.target.checked)}
                  />
                  <span>Require OTP (two-factor) at login</span>
                </label>
                <p className="settings-toggle-note" style={{ color: require2FA ? 'var(--text-secondary)' : 'var(--warn-text)' }}>
                  {require2FA
                    ? 'Users receive a one-time code by email at every login. Turn this off if mail delivery breaks and people cannot sign in — everyone will then log in with their password alone.'
                    : 'OTP is OFF for everyone. Anyone with a valid password can sign in without a code. Turn this back on as soon as email delivery is working.'}
                </p>
                <p className="settings-toggle-note muted">
                  To exempt just one person instead, use the OTP column in User Management.
                </p>
              </div>

              <div className="form-group">
                <label htmlFor="ad-login-fail-limit">Login Fail Limit before Account Lockout</label>
                <input id="ad-login-fail-limit" type="number" className="form-control" value={lockoutAttempts} onChange={(e) => setLockoutAttempts(e.target.value)} />
                <span className="settings-field-hint">Wrong passwords allowed before the account locks. Default: 3.</span>
              </div>
              </section>

              {/* ── Feature availability ─────────────────────────────────── */}
              <section className="glass-panel settings-card">
              <h3 className="settings-heading">Feature Availability</h3>
              <p className="settings-hint">Which parts of the portal are switched on, and for whom.</p>

              <div className={`settings-toggle-card${featureCycleData ? '' : ' off'}`}>
                <label htmlFor="ad-feature-cycle-data" className="settings-toggle-label">
                  <input
                    id="ad-feature-cycle-data"
                    type="checkbox"
                    checked={featureCycleData}
                    onChange={(e) => setFeatureCycleData(e.target.checked)}
                  />
                  <span>Cycle Data upload and download</span>
                </label>
                <p className="settings-toggle-note">
                  {featureCycleData
                    ? 'Stations with the permission can upload Open/Closed Cycle sheets, and admins can download them.'
                    : 'Switched off. The Cycle Data tabs are hidden from everyone and the endpoints are closed. Existing uploads are kept and reappear if this is switched back on.'}
                </p>
              </div>

              <div className={`settings-toggle-card${featureOutages ? '' : ' off'}`}>
                <label htmlFor="ad-feature-outages" className="settings-toggle-label">
                  <input
                    id="ad-feature-outages"
                    type="checkbox"
                    checked={featureOutages}
                    onChange={(e) => setFeatureOutages(e.target.checked)}
                  />
                  <span>Unit Outages page</span>
                </label>
                <p className="settings-toggle-note">
                  {featureOutages
                    ? 'The Unit Outages tab is available, and the categories chosen below may file outages.'
                    : 'Switched off. The Unit Outages tab is hidden from everyone and the endpoints are closed. Existing filings are kept and reappear if this is switched back on.'}
                </p>
              </div>

              <div className={`settings-toggle-card${featureQcaStatus ? '' : ' off'}`}>
                <label htmlFor="ad-feature-qca-status" className="settings-toggle-label">
                  <input
                    id="ad-feature-qca-status"
                    type="checkbox"
                    checked={featureQcaStatus}
                    onChange={(e) => setFeatureQcaStatus(e.target.checked)}
                  />
                  <span>QCA Status page</span>
                </label>
                <p className="settings-toggle-note">
                  {featureQcaStatus
                    ? 'The QCA Status tab is available to administrators of this region.'
                    : 'Switched off. The QCA Status tab is hidden and its endpoint is closed. Assignments are unaffected and reappear if this is switched back on.'}
                </p>
              </div>
              </section>

              <section className="glass-panel settings-card">
              <fieldset className="settings-fieldset">
                <legend>Unit outage filing</legend>
                <p className="settings-hint">Which energy categories may submit unit outages.</p>
                <label className="settings-check">
                  <input type="checkbox" checked={outageISGS} onChange={(e) => setOutageISGS(e.target.checked)} />
                  <span>{categoryLabel('ISGS')}</span>
                </label>
                <label className="settings-check">
                  <input type="checkbox" checked={outageRE} onChange={(e) => setOutageRE(e.target.checked)} />
                  <span>{categoryLabel('RE')}</span>
                </label>
                <label className="settings-check">
                  <input type="checkbox" checked={outageStates} onChange={(e) => setOutageStates(e.target.checked)} />
                  <span>States</span>
                </label>
              </fieldset>
              </section>

              <section className="glass-panel settings-card">
              <fieldset className="settings-fieldset">
                <legend>Who may self-register</legend>
                <p className="settings-hint">
                  Which WBES types can create an account for themselves in {currentUser.region}.
                  A renewable regional entity counts as <strong>Renewable</strong>, not Regional Entity,
                  so the two can be admitted separately. An unchecked type is hidden from the sign-up
                  search and refused if requested; accounts an administrator creates are not affected.
                </p>
                {SIGNUP_TYPES.map(t => (
                  <label key={t} className="settings-check">
                    <input type="checkbox" checked={signupTypes.includes(t)}
                      onChange={(e) => setSignupTypes(prev =>
                        e.target.checked ? [...prev, t] : prev.filter(x => x !== t))} />
                    <span>{signupTypeLabel(t)}</span>
                  </label>
                ))}
              </fieldset>
              </section>
              </>)}

              {/* ── Email budget ─────────────────────────────────────────
                  The mail plan is the tightest resource the portal has, and
                  running out of it is invisible from the outside: codes simply
                  stop arriving. These are the controls that decide how much
                  gets used, with today's usage beside them. */}
              <section className="glass-panel settings-card">
              <h3 className="settings-heading">Email Budget</h3>
              <p className="settings-hint">
                How much email the portal is allowed to send, and how hard it works to avoid needing to.
                {' '}One mail account serves every region, so these are <strong>shared</strong>:
                {national
                  ? <> changing them here changes them for every despatch centre.</>
                  : <> they are shown for reference, and only the national administrator can change them.</>}
              </p>

              {mailUsage && (
                <div className={`mail-usage${mailUsage.remaining === 0 ? ' is-spent' : mailUsage.remaining <= mailUsage.cap * 0.2 ? ' is-low' : ''}`}>
                  <div className="mail-usage-head">
                    <Mail size={15} />
                    <strong>{mailUsage.sent} of {mailUsage.cap} messages sent today</strong>
                    <span className="mail-usage-remaining">{mailUsage.remaining} left</span>
                  </div>
                  <div className="mail-usage-bar">
                    <span style={{ width: `${Math.min(100, (mailUsage.sent / Math.max(1, mailUsage.cap)) * 100)}%` }} />
                  </div>
                  <p className="settings-toggle-note muted">
                    {mailUsage.trustedDevices} browser{mailUsage.trustedDevices === 1 ? '' : 's'} currently
                    trusted, so those users need no code for up to {mailUsage.trustDays} day{mailUsage.trustDays === 1 ? '' : 's'}.
                    {mailUsage.suppressed > 0 && (
                      <> <strong style={{ color: 'var(--warn-text)' }}>{mailUsage.suppressed} message(s) were held back today after the cap was reached.</strong></>
                    )}
                  </p>
                </div>
              )}

              <div className="form-group">
                <label htmlFor="ad-otp-trust-days">Ask for an OTP once every … days</label>
                <input id="ad-otp-trust-days" disabled={!national} type="number" min="0" max="90" className="form-control"
                  value={otpTrustDays} onChange={(e) => setOtpTrustDays(e.target.value)} />
                <span className="settings-field-hint">
                  After a user verifies a code, that browser is trusted for this long and signs in
                  without one. This is the single biggest control on email usage — at 7 days, 200
                  users cost roughly 29 codes a day instead of one per login. Set to 0 to demand a
                  code every time.
                </span>
              </div>

              <div className="form-group">
                <label htmlFor="ad-reset-otp-minutes">Password reset code valid for … minutes</label>
                <input id="ad-reset-otp-minutes" disabled={!national} type="number" min="5" max="120" className="form-control"
                  value={resetOtpMinutes} onChange={(e) => setResetOtpMinutes(e.target.value)} />
                <span className="settings-field-hint">
                  No second code is emailed while one is still valid, so repeatedly pressing
                  &ldquo;Forgot password&rdquo; cannot drain the day&rsquo;s allowance. Default: 20 minutes.
                </span>
              </div>

              <div className="form-group">
                <label htmlFor="ad-mail-daily-cap">Daily message limit</label>
                <input id="ad-mail-daily-cap" disabled={!national} type="number" min="0" className="form-control"
                  value={mailDailyCap} onChange={(e) => setMailDailyCap(e.target.value)} />
                <span className="settings-field-hint">
                  The portal stops sending once it reaches this number and writes a log entry saying
                  so. Keep it below the provider&rsquo;s real limit — with a 300-a-day plan, 280 leaves
                  room for anything sent outside the portal.
                </span>
              </div>
              </section>

              {/* ── Password-recovery protection (national only) ──────────── */}
              {national && (
              <section className="glass-panel settings-card">
              <h3 className="settings-heading">Password-recovery protection</h3>
              <p className="settings-hint">
                Blocks a device from the password-recovery pages after too many failed
                attempts — a guard on a public, sign-in-free flow. Applies portal-wide.
              </p>
              <div className="form-group">
                <label htmlFor="ad-reset-abuse-enabled" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <input id="ad-reset-abuse-enabled" type="checkbox" checked={resetAbuseEnabled}
                    onChange={(e) => setResetAbuseEnabled(e.target.checked)} />
                  <span>Throttle repeated failed recovery attempts</span>
                </label>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                <div className="form-group">
                  <label htmlFor="ad-reset-abuse-threshold">Failed attempts before block</label>
                  <input id="ad-reset-abuse-threshold" type="number" min="1" className="form-control"
                    disabled={!resetAbuseEnabled}
                    value={resetAbuseThreshold} onChange={(e) => setResetAbuseThreshold(e.target.value)} />
                  <span className="settings-field-hint">How many failed attempts from one device before it is blocked. Default: 5.</span>
                </div>
                <div className="form-group">
                  <label htmlFor="ad-reset-abuse-hours">Block duration (hours)</label>
                  <input id="ad-reset-abuse-hours" type="number" min="1" className="form-control"
                    disabled={!resetAbuseEnabled}
                    value={resetAbuseBlockHours} onChange={(e) => setResetAbuseBlockHours(e.target.value)} />
                  <span className="settings-field-hint">How long the block lasts. Default: 24 hours.</span>
                </div>
              </div>
              </section>
              )}

              {/* ── SMTP server ──────────────────────────────────────────── */}
              <section className="glass-panel settings-card">
              <h3 className="settings-heading">SMTP Server Settings (2FA)</h3>
              {!national && (
                <p className="settings-hint">
                  The one mail account every region&rsquo;s login codes are sent from. Shown for
                  reference; only the national administrator can change it.
                </p>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: '3fr 1fr', gap: '10px' }}>
                <div className="form-group">
                  <label htmlFor="ad-smtp-host">SMTP Host</label>
                  <input id="ad-smtp-host" type="text" disabled={!national} className="form-control" value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} />
                </div>
                <div className="form-group">
                  <label htmlFor="ad-port">Port</label>
                  <input id="ad-port" type="text" disabled={!national} className="form-control" value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} />
                </div>
              </div>

              <div className="form-group" style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '15px 0' }}>
                <input type="checkbox" id="smtpSecure" disabled={!national} checked={smtpSecure} onChange={(e) => setSmtpSecure(e.target.checked)} />
                <label htmlFor="smtpSecure" style={{ cursor: 'pointer', marginBottom: 0, fontSize: '0.85rem' }}>Use SSL/TLS</label>
              </div>

              <div className="form-group">
                <label htmlFor="ad-smtp-username-email">SMTP Username / Email</label>
                <input id="ad-smtp-username-email" type="email" disabled={!national} className="form-control" value={smtpUser} onChange={(e) => setSmtpUser(e.target.value)} />
              </div>

              <div className="form-group">
                <label htmlFor="ad-smtp-app-password">SMTP App Password</label>
                <div style={{ position: 'relative' }}>
                  <PasswordInput key={smtpPassKey} id="ad-smtp-app-password" className="form-control"
                    disabled={!national}
                    placeholder={smtpPassSet ? 'Stored — type a new one only to replace it' : 'Not set'}
                    onChange={setSmtpPass} />
                </div>
                <span className="settings-field-hint">
                  {smtpPassSet
                    ? 'A password is stored. It is never shown; leave this blank to keep it.'
                    : 'No password is stored yet.'}
                </span>
              </div>

              <div className="form-group">
                <label htmlFor="ad-sender-address-smtp-from">Sender Address (SMTP From)</label>
                <input id="ad-sender-address-smtp-from" type="text" disabled={!national} className="form-control" value={smtpFrom} onChange={(e) => setSmtpFrom(e.target.value)} />
              </div>
              </section>

              {/* ── Verify SMTP ───────────────────────────────────────────
                  Sits with the SMTP settings it exercises. Not a nested form
                  (invalid inside the config form) — the button calls the test
                  handler directly, and the field validates itself. */}
              <section className="glass-panel settings-card">
              <h3 className="settings-heading">Verify SMTP Setup</h3>
              <p className="settings-hint">Send a one-off test message to confirm the settings above actually deliver.</p>

              <Banner type="success" message={smtpTestSuccess} />
              <Banner type="error" message={smtpTestError} />

              <div className="form-group">
                <label htmlFor="ad-test-recipient-email-address">Test Recipient Email Address</label>
                <input id="ad-test-recipient-email-address" type="email" className="form-control" placeholder="recipient@domain.com"
                  value={testRecipient} onChange={(e) => setTestRecipient(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleTestSmtp(e); } }} />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '15px' }}>
                <button type="button" className="btn btn-teal" onClick={handleTestSmtp} disabled={isTestingSmtp}>
                  {isTestingSmtp ? 'Verifying Link...' : 'Test SMTP Connection'}
                </button>
              </div>
              </section>

              {/* ── This admin's own preference, not a system-wide rule ──── */}
              <section className="glass-panel settings-card">
              <h3 className="settings-heading">Your Preferences</h3>
              <p className="settings-hint">Applies to your account only, not to other administrators.</p>

              <div className="form-group">
                <label htmlFor="ad-default-page-landing-view-preference">Default category when you open the portal</label>
                <select id="ad-default-page-landing-view-preference" className="form-control" value={landingPref} onChange={(e) => setLandingPref(e.target.value)}>
                  <option value="both">All Categories</option>
                  {CATEGORIES.map(cat => (
                    <option key={cat} value={cat}>{categoryLabel(cat)} only</option>
                  ))}
                </select>
              </div>
              </section>
            </div>{/* .settings-grid */}

            {/* Action row sits below the columns, spanning the full width. */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '4px' }}>
              <button type="submit" className="btn btn-primary">Save All Settings</button>
            </div>
          </form>

          {/* ── Change your own password ─────────────────────────────────
              A separate form from the settings save above: a password change
              needs the current password and is a deliberate act, so it must not
              ride along with "Save All Settings". */}
          <section className="glass-panel settings-card" style={{ marginTop: '22px' }}>
            <h3 className="settings-heading" style={{ marginTop: 0 }}>Change Your Password</h3>
            <p className="settings-hint">Updates the password for your own account ({currentUser.username}) only.</p>

            <form onSubmit={handleChangePassword}>
              <Banner type="error" message={pwError} />
              <Banner type="success" message={pwSuccess} />

              <div className="form-group">
                <label htmlFor="ad-current-password">Current Password</label>
                <PasswordInput key={`cur-${pwKey}`} id="ad-current-password" className="form-control" placeholder="Enter your current password" onChange={setPwCurrent} required />
              </div>

              <div className="form-group">
                <label htmlFor="ad-new-password">New Password</label>
                <PasswordInput key={`new-${pwKey}`} id="ad-new-password" className="form-control" placeholder="Enter new password" onChange={setPwNew} required />
                {pwNew && (
                  <ul className="password-rules">
                    {PASSWORD_RULES.map(rule => {
                      const met = rule.test(pwNew);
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
                <label htmlFor="ad-confirm-new-password">Confirm New Password</label>
                <PasswordInput key={`conf-${pwKey}`} id="ad-confirm-new-password" className="form-control" placeholder="Verify password" onChange={setPwConfirm} required />
                {pwConfirm && pwNew !== pwConfirm && (
                  <small style={{ color: 'var(--danger-text)', fontSize: '0.75rem' }}>Passwords do not match.</small>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '25px' }}>
                <button type="submit" className="btn btn-teal">Change Password</button>
              </div>
            </form>
          </section>
        </div>
      )}

      {activeTab === 'transfers' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div>
            <h2>QCA Plant Registry Transfer Requests</h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '4px' }}>
              Approve or reject requests raised by QCA coordinators to transfer plant assignments.
            </p>
          </div>

          <div className="glass-panel" style={{ padding: '25px' }}>
            <div className="table-container">
              <table className="custom-table" style={{ fontSize: '0.85rem' }}>
                <thead>
                  <tr>
                    <th scope="col">Req ID</th>
                    <th scope="col">WBES Acronym</th>
                    <th scope="col">Current Owner QCA</th>
                    <th scope="col">New Owner QCA</th>
                    <th scope="col">Effective Date</th>
                    <th scope="col">Filed Date</th>
                    <th scope="col">Status</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {showSkeleton(transferRequests) ? (
                    <SkeletonRows rows={4} columns={8} />
                  ) : transferRequests.length === 0 ? (
                    <tr>
                      <td colSpan="8">
                        <EmptyState title="No transfer requests" hint="QCA plant transfer requests awaiting your approval will appear here." />
                      </td>
                    </tr>
                  ) : (
                    transferRequests.map((tr) => (
                      <tr key={tr.id}>
                        <td>#{tr.id}</td>
                        <td style={{ fontWeight: 'bold' }}>{tr.wbes_acronym}</td>
                        <td>{tr.from_username || 'None (Direct)'}</td>
                        <td>{tr.to_username}</td>
                        <td>{formatDateDMY(tr.effective_date)}</td>
                        <td>{formatDateDMYHM(tr.created_at)}</td>
                        <td>
                          <span className={`status-badge ${tr.status.toLowerCase()}`}>
                            {tr.status}
                          </span>
                        </td>
                        <td>
                          {tr.status === 'Pending' ? (
                            <div style={{ display: 'flex', gap: '6px' }}>
                              <button className="btn btn-teal" style={{ padding: '4px 8px', fontSize: '0.75rem' }} onClick={() => handleProcessTransfer(tr, 'Approved')}>Approve</button>
                              <button className="btn btn-danger" style={{ padding: '4px 8px', fontSize: '0.75rem' }} onClick={() => handleProcessTransfer(tr, 'Rejected')}>Reject</button>
                            </div>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem' }}>Processed</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'qca_status' && featureQcaStatus && (
        <QcaStatus />
      )}

      {/* Simulation is a national-only planning tool. The server restricts
          /api/simulation to SUPERADMIN, so the guard here just avoids showing a
          page that would only 403 for a regional admin. */}
      {activeTab === 'simulation' && currentUser.role === 'SUPERADMIN' && (
        <SimulationScreen />
      )}

      {activeTab === 'users' && (
        <UserManagement currentUser={currentUser} />
      )}

      {/* National level. The server refuses these routes to anyone else, so
          the guard here is about not showing a page that would only 403. */}
      {activeTab === 'national' && currentUser.role === 'SUPERADMIN' && (
        <NationalAdmin currentUser={currentUser} />
      )}


      {/* Action Modal */}
      {selectedRequest && (
        <div className="modal-overlay" role="dialog" aria-modal="true">
          <div className="modal-content glass-panel">
            <div className="modal-header">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <FileText size={18} /><span>Request Detail: Req #{selectedRequest.req_no}</span>
              </h3>
              <button type="button" className="modal-close" onClick={handleCloseModal} aria-label="Close dialog">&times;</button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', marginBottom: '20px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', fontSize: '0.85rem' }}>
                <div><span style={{ color: 'var(--text-secondary)' }}>Filer Station:</span> <strong>{selectedRequest.request_by_name || selectedRequest.request_by}</strong>{selectedRequest.request_by_name && <span style={{ color: 'var(--text-muted)' }}> ({selectedRequest.request_by})</span>}</div>
                <div><span style={{ color: 'var(--text-secondary)' }}>Category:</span> <span className={`energy-badge ${selectedRequest.energy_category}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}><CategoryIcon category={selectedRequest.energy_category} size={13} />{categoryLabel(selectedRequest.energy_category)}</span></div>
                <div><span style={{ color: 'var(--text-secondary)' }}>Request Date:</span> {formatDateDMY(selectedRequest.request_date)}</div>
                <div><span style={{ color: 'var(--text-secondary)' }}>Correction Date:</span> {formatDateDMY(selectedRequest.correction_for_date)}</div>
                <div><span style={{ color: 'var(--text-secondary)' }}>Days Mismatch:</span> <strong style={{ color: selectedRequest.days_diff > config.maxDays ? 'var(--danger-text)' : 'var(--text-primary)' }}>{selectedRequest.days_diff} days</strong></div>
                <div><span style={{ color: 'var(--text-secondary)' }}>Status:</span> <span className={`status-badge ${statusClass(selectedRequest.status)}`}>{selectedRequest.status}</span></div>
              </div>

              {/* A trade is the first thing to read on one of these, because it
                  decides whether this region can act at all. */}
              <ConsentPanel
                request={selectedRequest}
                currentUser={currentUser}
                notify={notify}
                onDone={async () => { await loadData(); handleCloseModal(); }}
              />

              <RemarkThread history={selectedRequest.remark_history} />


              <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '10px' }}>
                <span style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', display: 'block', marginBottom: '4px' }}>Type of Discrepancy Tags:</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {selectedRequest.discrepancy_type ? (
                    selectedRequest.discrepancy_type.match(/<[^>]+>/g)?.map((tag, idx) => (
                      <span key={idx} style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        background: 'rgba(59,130,246,0.1)',
                        color: 'var(--link-text)',
                        border: '1px solid rgba(59,130,246,0.2)',
                        borderRadius: '4px',
                        padding: '3px 8px',
                        fontSize: '0.78rem',
                        fontWeight: '600'
                      }}>
                        <DiscrepancyTypeIcon type={tag.slice(1, -1)} size={13} style={{ flexShrink: 0 }} />
                        {tag.slice(1, -1)}
                      </span>
                    ))
                  ) : (
                    <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>None specified</span>
                  )}
                </div>
              </div>

              <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '10px' }}>
                <span style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', display: 'block', marginBottom: '4px' }}>Time Blocks Affected:</span>
                <div style={{ background: 'var(--bg-tertiary)', padding: '8px 12px', borderRadius: '6px', fontSize: '0.85rem' }}>{selectedRequest.time_blocks}</div>
              </div>

              <div>
                <span style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', display: 'block', marginBottom: '4px' }}>Request Content:</span>
                <div style={{ background: 'var(--bg-tertiary)', padding: '12px', borderRadius: '6px', fontSize: '0.85rem', whiteSpace: 'pre-wrap', maxHeight: '100px', overflowY: 'auto' }}>{selectedRequest.request_content}</div>
              </div>

              {selectedRequest.files && selectedRequest.files.length > 0 && (
                <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '10px' }}>
                  <span style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', display: 'block', marginBottom: '6px' }}>Attached Documents:</span>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {selectedRequest.files.map((file, idx) => {
                      const displayName = originalFilename(file);
                      return (
                        <button key={idx} type="button" onClick={() => downloadFile(`/upload/${encodeURIComponent(file)}`, file).catch(err => notify('error', err.message))} className="btn btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.8rem', padding: '6px 10px', width: 'fit-content' }}>
                          <Download size={12} /> {displayName}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {selectedRequest.status === 'Resolved' && (
                <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '10px' }}>
                  <span style={{ color: 'var(--status-resolved-text)', fontSize: '0.85rem', display: 'block', marginBottom: '4px', fontWeight: 'bold' }}>Corrective Action Taken:</span>
                  <div style={{ background: 'rgba(16,185,129,0.05)', border: '1px solid rgba(16,185,129,0.2)', padding: '10px', borderRadius: '6px', fontSize: '0.85rem', marginBottom: '10px' }}>{selectedRequest.admin_comment}</div>

                  {selectedRequest.admin_files && selectedRequest.admin_files.length > 0 && (
                    <div>
                      <span style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', display: 'block', marginBottom: '6px' }}>Supportive Admin Files:</span>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                        {selectedRequest.admin_files.map((file, idx) => {
                          const displayName = originalFilename(file);
                          return (
                            <button key={idx} type="button" onClick={() => downloadFile(`/upload/${encodeURIComponent(file)}`, file).catch(err => notify('error', err.message))} className="btn btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem', padding: '5px 8px', width: 'fit-content' }}>
                              <Download size={12} /> {displayName}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {selectedRequest.status === 'Returned' && (
                <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '10px' }}>
                  <span style={{ color: 'var(--warn-strong)', fontSize: '0.85rem', display: 'block', marginBottom: '4px', fontWeight: 'bold' }}>Feedback / Return Comments:</span>
                  <div style={{ background: 'rgba(245,158,11,0.05)', border: '1px solid rgba(245,158,11,0.2)', padding: '10px', borderRadius: '6px', fontSize: '0.85rem' }}>{selectedRequest.admin_comment}</div>
                </div>
              )}

              {selectedRequest.status === 'Rejected' && (
                <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '10px' }}>
                  <span style={{ color: 'var(--status-rejected-text)', fontSize: '0.85rem', display: 'block', marginBottom: '4px', fontWeight: 'bold' }}>Rejection Reason:</span>
                  <div style={{ background: 'rgba(239,68,68,0.05)', border: '1px solid rgba(239,68,68,0.2)', padding: '10px', borderRadius: '6px', fontSize: '0.85rem' }}>{selectedRequest.rejection_reason}</div>
                </div>
              )}
            </div>

            {/* Errors from an in-modal action appear here, inside the dialog,
                rather than on the page-top banner hidden behind it. */}
            {modalError && ['resolve', 'return', 'reject'].includes(modalMode) && (
              <div style={{ marginTop: '12px' }}>
                <Banner type="error" message={modalError} />
              </div>
            )}

            {modalMode === 'resolve' && (
              <form onSubmit={handleResolveSubmit} style={{ borderTop: '1px solid var(--border-color)', paddingTop: '15px' }}>
                <div className="form-group">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <label>Corrective Action Taken</label>
                    
                    {/* Template presets */}
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button type="button" className="btn btn-secondary" style={{ padding: '2px 6px', fontSize: '0.65rem' }} onClick={() => setCorrectiveAction('Approved and Resolved')}>
                        Approved &amp; Resolved
                      </button>
                      <button type="button" className="btn btn-secondary" style={{ padding: '2px 6px', fontSize: '0.65rem' }} onClick={() => setCorrectiveAction('Resolved for certain time blocks. Kindly check WBES latest revision.')}>
                        Resolved for Certain Blocks
                      </button>
                    </div>
                  </div>
                  <textarea rows="3" className="form-control" placeholder="Enter details of corrective actions taken on the scheduling server..." value={correctiveAction} onChange={(e) => setCorrectiveAction(e.target.value)} required />
                </div>
                <div className="form-group">
                  <label htmlFor="ad-attach-supportive-file-response-optional">Attach supportive file response (Optional)</label>
                  <input id="ad-attach-supportive-file-response-optional" type="file" multiple className="form-control" onChange={handleAdminFileChange} />
                  {adminAttachments.length > 0 && (
                    <div className="file-list" style={{ marginTop: '8px' }}>
                      {adminAttachments.map((f, i) => (
                        <div key={i} className="file-row">
                          <span>{typeof f === 'string' ? originalFilename(f) : f.name}</span>
                          <button type="button" className="file-remove" onClick={() => removeAdminFile(i)}>Remove</button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px', background: 'rgba(13,148,136,0.05)', border: '1px solid rgba(13,148,136,0.2)', borderRadius: '6px', marginBottom: '15px', fontSize: '0.75rem', color: 'var(--status-resolved-text)' }}>
                  <Check size={14} /><span>Submitting will trigger a notification email stating the issue is Cleared.</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button type="button" className="btn btn-secondary" onClick={() => setModalMode('view')}>← Back</button>
                  <button type="button" className="btn btn-secondary" onClick={handleCloseModal}>Cancel</button>
                  <button type="submit" className="btn btn-teal">Approve &amp; Resolve</button>
                </div>
              </form>
            )}

            {modalMode === 'return' && (
              <form onSubmit={handleReturnSubmit} style={{ borderTop: '1px solid var(--border-color)', paddingTop: '15px' }}>
                <div className="form-group">
                  <label htmlFor="ad-feedback-return-reason-comments">Feedback / Return Reason comments</label>
                  <textarea id="ad-feedback-return-reason-comments" rows="3" className="form-control" placeholder="Enter feedback details for returning..." value={correctiveAction} onChange={(e) => setCorrectiveAction(e.target.value)} required />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px', background: 'rgba(245,158,11,0.05)', border: '1px solid rgba(245,158,11,0.2)', borderRadius: '6px', marginBottom: '15px', fontSize: '0.75rem', color: 'var(--warn-text)' }}>
                  <Undo2 size={14} /><span>Submitting will return this request back to the user to review and correct.</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button type="button" className="btn btn-secondary" onClick={() => setModalMode('view')}>← Back</button>
                  <button type="button" className="btn btn-secondary" onClick={handleCloseModal}>Cancel</button>
                  <button type="submit" className="btn btn-warning" style={{ background: 'var(--warn-strong)', color: 'var(--on-accent)' }}>Return to User</button>
                </div>
              </form>
            )}

            {modalMode === 'reject' && (
              <form onSubmit={handleRejectSubmit} style={{ borderTop: '1px solid var(--border-color)', paddingTop: '15px' }}>
                <div className="form-group">
                  <label htmlFor="ad-rejection-reason">Rejection Reason</label>
                  <textarea id="ad-rejection-reason" rows="3" className="form-control" placeholder="Provide detailed feedback on why this correction was rejected..." value={rejectionReason} onChange={(e) => setRejectionReason(e.target.value)} required />
                </div>
                {/* Marked here rather than inferred: whether a filer is
                    repeatedly raising the same thing is the RLDC's judgement,
                    and this is the moment they have the evidence to hand. */}
                <div className={`flag-mark${markFlagged ? ' is-set' : ''}`}>
                  <label htmlFor="ad-mark-flagged">
                    <input id="ad-mark-flagged" type="checkbox" checked={markFlagged}
                      onChange={(e) => setMarkFlagged(e.target.checked)} />
                    <span>
                      <strong>Mark as flagged</strong> — this filer keeps raising this
                      type of discrepancy
                    </span>
                  </label>
                  {markFlagged && (
                    <>
                      <textarea className="form-control" rows="2" value={flagNote}
                        placeholder="What makes this flagged? e.g. third AVC correction filed this month."
                        onChange={(e) => setFlaggedNote(e.target.value)}
                        style={{ fontSize: '0.8rem', marginTop: '8px' }} />
                      <p className="flag-mark-note">
                        Counts toward this filer&rsquo;s share in the Flagged Filing report,
                        which the RLDC uses for its monthly return.
                      </p>
                    </>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px', background: 'rgba(239,68,68,0.05)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: '6px', marginBottom: '15px', fontSize: '0.75rem', color: 'var(--danger-strong)' }}>
                  <XCircle size={14} /><span>Submitting will trigger a rejection email warning.</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button type="button" className="btn btn-secondary" onClick={() => setModalMode('view')}>← Back</button>
                  <button type="button" className="btn btn-secondary" onClick={handleCloseModal}>Cancel</button>
                  <button type="submit" className="btn btn-danger">Reject Filing</button>
                </div>
              </form>
            )}

            {modalMode === 'view' && (
              <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid var(--border-color)', paddingTop: '15px', gap: '10px' }}>
                {/* Export to Excel is hidden — the feature is incomplete. Kept
                    as an empty slot so the action buttons stay right-aligned. */}
                <div />
                <div style={{ display: 'flex', gap: '10px' }}>
                  {/* On a consented trade the fix belongs to the correcting
                      region alone (decided by the seller's category). The other
                      region only consents, so offering it Resolve would let it
                      answer a question it was only asked to confirm. The server
                      refuses it either way; not drawing the button is so nobody
                      tries. */}
                  {/* Returned is actionable too: if the filer never re-raises,
                      the RLDC can still close the ticket (Reject with a reason)
                      instead of leaving it stuck once the re-raise window lapses. */}
                  {(selectedRequest.status === 'Pending' || selectedRequest.status === 'Returned') && (
                    !isTrade(selectedRequest)
                    || !selectedRequest.consent_state
                    || currentUser.role === 'SUPERADMIN'
                    || currentUser.region === selectedRequest.correcting_region
                  ) && (
                    <>
                      <button className="btn btn-teal" onClick={() => enterMode('resolve')}>Resolve</button>
                      <button className="btn btn-warning" style={{ background: 'var(--warn-strong)', color: 'var(--on-accent)' }} onClick={() => enterMode('return')}>Return</button>
                      <button className="btn btn-danger" onClick={() => enterMode('reject')}>Reject</button>
                    </>
                  )}
                  <button className="btn btn-primary" onClick={handleCloseModal}>Close Details</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Edit Outage Modal */}
      {editingOutage && (
        <div className="modal-overlay" role="dialog" aria-modal="true">
          <div className="modal-content glass-panel" style={{ maxWidth: '500px' }}>
            <div className="modal-header">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Zap size={18} /><span>Edit Outage Entry #{editingOutage.id}</span>
              </h3>
              <button type="button" className="modal-close" onClick={() => setEditingOutage(null)} aria-label="Close dialog">&times;</button>
            </div>
            
            <Banner type="error" message={editOutageError} />

            <Banner type="success" message={editOutageSuccess} />

            <form onSubmit={handleEditOutageSubmit}>
              {/* Renewable filings carry no unit number, so the field is omitted for them. */}
              {editingOutage.energy_category !== 'RE' && (
                <div className="form-group">
                  <label htmlFor="ad-unit-number-affected">Unit Number Affected</label>
                  <input id="ad-unit-number-affected"
                    type="text"
                    className="form-control"
                    value={editOutageUnitNumber}
                    onChange={(e) => setEditOutageUnitNumber(e.target.value)}
                    required
                  />
                </div>
              )}

              <div className="form-group">
                <label htmlFor="ad-type-of-outage">Type of Outage</label>
                <select id="ad-type-of-outage" 
                  className="form-control" 
                  value={editOutageType} 
                  onChange={(e) => setEditOutageType(e.target.value)}
                >
                  <option value="Partial Outage">Partial Outage</option>
                  <option value="Forced Outage">Forced Outage</option>
                </select>
              </div>

              <div className="form-group">
                <label htmlFor="ad-outage-date-amp-time-from">Outage Date &amp; Time From</label>
                <input id="ad-outage-date-amp-time-from" 
                  type="datetime-local" 
                  className="form-control" 
                  value={editOutageFrom} 
                  onChange={(e) => setEditOutageFrom(e.target.value)} 
                  max={nowDatetimeLocal()}
                  required 
                />
              </div>

              <div className="form-group">
                <label htmlFor="ad-outage-date-amp-time-to">Outage Date &amp; Time To</label>
                <input id="ad-outage-date-amp-time-to" 
                  type="datetime-local" 
                  className="form-control" 
                  value={editOutageTo} 
                  onChange={(e) => setEditOutageTo(e.target.value)} 
                  max={nowDatetimeLocal()}
                  required 
                />
              </div>

              <div className="form-group">
                <label htmlFor="ad-reason-of-outage">Reason of Outage</label>
                <textarea id="ad-reason-of-outage" 
                  rows="3" 
                  className="form-control" 
                  value={editOutageReason} 
                  onChange={(e) => setEditOutageReason(e.target.value)} 
                  required 
                />
              </div>

              <div className="form-group">
                <label htmlFor="ad-approval-status">Approval Status</label>
                <select id="ad-approval-status" 
                  className="form-control" 
                  value={editOutageStatus} 
                  onChange={(e) => setEditOutageStatus(e.target.value)}
                >
                  <option value="Pending">Pending</option>
                  <option value="Approved">Approved</option>
                  <option value="Rejected">Rejected</option>
                </select>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '20px' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setEditingOutage(null)}>Cancel</button>
                <button type="submit" className="btn btn-teal">Save Changes</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
