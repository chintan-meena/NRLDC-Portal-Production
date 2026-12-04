import { useCallback, useState } from 'react';

/**
 * useFeedback — in-app replacements for alert() and confirm().
 *
 * `notice` drives a <Banner>; `confirm` drives a <ConfirmDialog>. Both are
 * plain state so the dashboards can render them wherever they belong on the
 * page instead of interrupting the browser.
 */
export function useFeedback() {
  const [notice, setNotice] = useState(null);        // { type, message }
  const [request, setRequest] = useState(null);      // { title, message, confirmLabel, tone, action }
  const [busy, setBusy] = useState(false);

  /** Show an inline message. type: 'error' | 'success' | 'warn' | 'info'. */
  const notify = useCallback((type, message) => {
    if (!message) return;
    setNotice({ type, message });
  }, []);

  const clearNotice = useCallback(() => setNotice(null), []);

  /**
   * Ask the user to confirm before running `action`. The dialog stays open and
   * disabled while the action is in flight, so it cannot be double-submitted.
   */
  const askConfirm = useCallback((opts) => {
    setNotice(null);
    setRequest(opts);
  }, []);

  const cancelConfirm = useCallback(() => {
    setBusy((b) => {
      if (!b) setRequest(null);
      return b;
    });
  }, []);

  // `value` is what the dialog collected — the password, when the request
  // asked for one with passwordFor.
  const acceptConfirm = useCallback(async (value) => {
    if (!request?.action) { setRequest(null); return; }
    setBusy(true);
    try {
      await request.action(value);
      setRequest(null);
    } catch (err) {
      setRequest(null);
      setNotice({ type: 'error', message: err.message || 'The action could not be completed.' });
    } finally {
      setBusy(false);
    }
  }, [request]);

  /** Spread straight onto <ConfirmDialog {...confirmProps} />. */
  const confirmProps = {
    open: !!request,
    title: request?.title,
    message: request?.message,
    details: request?.details,
    confirmLabel: request?.confirmLabel,
    tone: request?.tone,
    passwordFor: request?.passwordFor || null,
    busy,
    onConfirm: acceptConfirm,
    onCancel: cancelConfirm,
  };

  return { notice, notify, clearNotice, askConfirm, confirmProps };
}
