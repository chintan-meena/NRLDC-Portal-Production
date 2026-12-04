import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { getCaptcha } from '../services/db';

/**
 * Find the number n (0…max) with SHA-256(salt + n) = challenge — the proof of
 * work that comes with each picture (see server/auth/captcha.js). Hashes run
 * in batches so the page stays responsive; `cancelled()` stops a search whose
 * picture has been replaced. Resolves to n, or null if cancelled or not found.
 */
async function solveProofOfWork({ salt, challenge, max }, cancelled) {
  const target = new Uint8Array(challenge.match(/../g).map((h) => parseInt(h, 16)));
  const encoder = new TextEncoder();
  const BATCH = 500;
  for (let start = 0; start <= max; start += BATCH) {
    if (cancelled()) return null;
    const end = Math.min(start + BATCH - 1, max);
    const jobs = [];
    for (let n = start; n <= end; n++) {
      jobs.push(crypto.subtle.digest('SHA-256', encoder.encode(salt + n)));
    }
    const hashes = await Promise.all(jobs);
    for (let i = 0; i < hashes.length; i++) {
      const bytes = new Uint8Array(hashes[i]);
      let same = true;
      for (let k = 0; k < bytes.length; k++) {
        if (bytes[k] !== target[k]) { same = false; break; }
      }
      if (same) return start + i;
    }
  }
  return null;
}

/**
 * The CAPTCHA on the public forms: a picture and a box to type it into, plus
 * a proof of work the browser solves on its own while the person types.
 *
 * Each picture is good for one submission, so the parent asks for a fresh one
 * after every attempt, whatever the outcome. Through `ref`:
 *   await ref.current.answer() → { captchaId, captcha, pow } to send with the form
 *   ref.current.refresh()      → load a new picture and clear the box
 *
 * answer() waits for the proof of work if it is still running, which is only
 * noticeable if someone submits within a second of the picture appearing.
 *
 * When the server has CAPTCHA switched off, nothing is shown and answer()
 * returns an empty object.
 */
export default function Captcha({ ref, id = 'captcha', disabled = false }) {
  const [picture, setPicture] = useState(null);
  const [text, setText] = useState('');
  const [loadError, setLoadError] = useState('');
  // The running proof-of-work search for the current picture, and a counter
  // that tells an older search its picture has gone.
  const work = useRef(null);
  const generation = useRef(0);

  const load = useCallback(() => getCaptcha()
    .then((next) => {
      const mine = ++generation.current;
      work.current = next?.enabled && next.pow
        ? solveProofOfWork(next.pow, () => generation.current !== mine).catch(() => null)
        : Promise.resolve(null);
      setPicture(next);
      setLoadError('');
    })
    .catch((err) => setLoadError(err.message || 'Could not load the picture.')), []);

  const refresh = useCallback(() => {
    setText('');
    return load();
  }, [load]);

  useEffect(() => {
    load();
    // Unmounting stops any search still running.
    return () => { generation.current += 1; };
  }, [load]);

  useImperativeHandle(ref, () => ({
    answer: async () => {
      if (!picture?.enabled) return {};
      const pow = await work.current;
      if (pow === null || pow === undefined) {
        throw new Error('This browser could not complete the security check. Please press the refresh button next to the picture and try again.');
      }
      return { captchaId: picture.captchaId, captcha: text.trim(), pow };
    },
    refresh,
  }), [picture, text, refresh]);

  if (picture && !picture.enabled) return null;

  return (
    <div className="form-group">
      <label htmlFor={id}>Type the characters shown</label>
      <div className="captcha-row">
        {picture?.image
          ? <img className="captcha-image" src={picture.image} width="240" height="80"
              alt="CAPTCHA — six characters to type. Use the refresh button for a different picture." />
          : <div className="captcha-image captcha-placeholder">{loadError || 'Loading…'}</div>}
        <button type="button" className="btn btn-secondary captcha-refresh" onClick={refresh}
          disabled={disabled} aria-label="Show a different picture" title="Show a different picture">
          <RefreshCw size={16} />
        </button>
      </div>
      <input
        id={id}
        type="text"
        className="form-control"
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={disabled}
        maxLength={10}
        placeholder="Not case-sensitive"
        autoComplete="off"
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        required
      />
    </div>
  );
}
