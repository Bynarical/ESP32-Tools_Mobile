/**
 * A whole Bluetooth upload: attempts, RESUME across lost links, probation.
 *
 * Mirrors `upload()`, `holds_upload()` and `forget_held()` in the desktop
 * app's `bleota.py`. One attempt - connect, settings, `OtaSession.run()` - is
 * the caller's, because the app and the web page connect differently; what
 * happens between attempts is here, so both follow the same rules:
 *
 *   - A link failure gets `retries` more tries, two seconds apart, as before.
 *   - Firmware from ESP32 Tools 1.7.0 on holds a transfer whose link was lost
 *     for a minute. The next attempt asks it to RESUME and carries on from the
 *     board's own count instead of starting over, and an attempt that moved
 *     the image at least RESUME_PROGRESS_MIN does not use up a retry (at most
 *     RESUME_EXTRA_MAX times) - over a link that drops every few minutes,
 *     nothing else finishes.
 *   - A board that just got new firmware takes no other update for 30 s. It
 *     says so (0x16, with the time left) and is waited for, at most twice;
 *     older firmware says "could not erase" (0x03) instead, which gets one
 *     31 s wait and one more try before it counts as final.
 *   - An upload that broke off is remembered for HELD_GUESS_MS, so uploading
 *     the same image to the same board again soon after starts with RESUME.
 *
 * Free of React Native imports, so the counting is tested in plain node.
 */
import {
  HELD_GUESS_MS,
  OLD_PROBATION_WAIT_MS,
  PROBATION_WAITS_MAX,
  RESUME_EXTRA_MAX,
  RESUME_PROGRESS_MIN,
  RETRY_DELAY_MS,
  UPLOAD_RETRIES,
  isFatalDeviceCode,
} from './protocol';
import type { Attempt } from './retry';
import type { OtaOutcome, Phase, TransferState } from './session';

/** One attempt's outcome, plus the caller's own reason to stop: settings refused. */
export type UploadStep = OtaOutcome & { stopped?: boolean };

export interface UploadPolicy {
  /** The board, as the transport names it - the key of what is held. */
  id: string;
  firmware: Uint8Array;
  /** Further attempts after the first. */
  retries?: number;
  delayMs?: number;
  onLog?: (msg: string, level?: 'info' | 'warn' | 'error') => void;
  onPhase?: (phase: Phase, text?: string) => void;
  /** Checked during the waits between attempts. */
  cancelled?: () => boolean;
  /** Injectable, so tests do not sit out real seconds. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------ what is held
// An upload that broke off on a lost link, which the board may still hold for
// a RESUME: board -> (the image, when it was given up). The image itself
// rather than a digest - the app holds it anyway, and comparing it is exact.

const held = new Map<string, { image: Uint8Array; at: number }>();

const sameImage = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/**
 * Whether the board may still hold a broken-off upload of this image.
 *
 * Over Wi-Fi it would start from nothing, and the board lets go of the held
 * transfer to make way for it; over Bluetooth it carries on from where it
 * stopped.
 */
export function holdsUpload(
  id: string | null | undefined,
  firmware: Uint8Array,
  now: number = Date.now()
): boolean {
  const h = id ? held.get(id) : undefined;
  return !!h && now - h.at < HELD_GUESS_MS && sameImage(h.image, firmware);
}

/** The board took an image another way: nothing of the old one is held. */
export function forgetHeld(id: string | null | undefined): void {
  if (id) held.delete(id);
}

/** For tests: what is remembered, and a way to start clean. */
export const heldUploads = {
  size: (): number => held.size,
  has: (id: string): boolean => held.has(id),
  clear: (): void => held.clear(),
  /** Age an entry, as if it had been given up `ms` earlier. */
  age: (id: string, ms: number): void => {
    const h = held.get(id);
    if (h) h.at -= ms;
  },
};

// ------------------------------------------------------------------ upload

const describe = (o: Attempt<UploadStep>): string => {
  if (o.ok) return o.value.error ?? 'the board did not finish';
  const e = o.error;
  return e instanceof Error ? e.message || e.name : String(e);
};

/**
 * Run attempts until one succeeds, one is final, or the budget is spent.
 *
 * `attempt(n, state)` connects and runs one `OtaSession` with `state` in its
 * options. The last outcome is what the caller gets: an attempt's returned
 * value, or its error rethrown - nothing is swallowed, as with `retrying()`.
 */
export async function uploadWithRetries(
  attempt: (n: number, state: TransferState) => Promise<UploadStep>,
  policy: UploadPolicy
): Promise<UploadStep> {
  const log = policy.onLog ?? (() => {});
  const sleep = policy.sleep ?? realSleep;
  const now = policy.now ?? (() => Date.now());
  const isCancelled = policy.cancelled ?? (() => false);
  const delayMs = policy.delayMs ?? RETRY_DELAY_MS;
  const retries = Math.max(0, Math.floor(policy.retries ?? UPLOAD_RETRIES));
  const cancelledStep = (): UploadStep => ({ ok: false, cancelled: true, error: 'Cancelled.' });

  // Sleep, but give up the moment the user cancels. Counted in steps rather
  // than against the clock, so an injected sleep needs no injected clock.
  const waitOrCancel = async (ms: number): Promise<boolean> => {
    for (let left = ms; left > 0; left -= 250) {
      if (isCancelled()) return false;
      await sleep(Math.min(250, left));
    }
    return !isCancelled();
  };

  const state: TransferState = {};
  // Used up either way: it either continues now, or is remembered afresh
  // below if this upload breaks off too.
  const prior = policy.id ? held.get(policy.id) : undefined;
  if (policy.id) held.delete(policy.id);
  if (prior && now() - prior.at < HELD_GUESS_MS && sameImage(prior.image, policy.firmware)) {
    log(
      'the last upload of this image to this board broke off - trying to ' +
        'continue it where the board stopped'
    );
    state.resume = true;
  }

  let n = 0;
  let budget = retries + 1;
  let mark = 0; // bytes committed when the last attempt ended
  let extra = 0;
  let probationWaits = 0;
  let oldProbationWaited = false;
  let last: Attempt<UploadStep> | null = null;

  while (n < budget) {
    n += 1;
    if (n > 1) {
      if (state.resume) {
        log(`reconnecting to continue the upload (${n - 1} of ${budget - 1})`, 'warn');
      } else {
        log(`retry ${n - 1} of ${budget - 1}`, 'warn');
      }
      if (!(await waitOrCancel(delayMs))) return cancelledStep();
    }

    // What this attempt leaves behind, and nothing from the one before.
    state.committed = 0;
    state.aborted = false;
    state.probationMs = null;

    let outcome: Attempt<UploadStep>;
    try {
      outcome = { ok: true, value: await attempt(n, state) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    if (outcome.ok) {
      const v = outcome.value;
      // Success, and the verdicts no other attempt changes.
      if (v.ok || v.cancelled || v.noOta || v.stopped) return v;
    }
    last = outcome;
    log(`attempt ${n} failed: ${describe(outcome)}`, 'error');

    // The link went, not the board: firmware that holds the transfer lets the
    // next attempt carry on instead of starting over. One that keeps moving
    // the image does not use up the retries.
    state.resume = !!state.resumable && !state.aborted;
    if (state.resume) {
      const got = state.committed ?? 0;
      if (got - mark >= RESUME_PROGRESS_MIN && extra < RESUME_EXTRA_MAX) {
        extra += 1;
        budget += 1;
      }
      mark = got;
    }

    const waitMs = state.probationMs;
    state.probationMs = null;
    if (waitMs != null && probationWaits < PROBATION_WAITS_MAX) {
      probationWaits += 1;
      log(
        'the board is still checking the firmware it got last and takes a new ' +
          `upload in ${Math.round(waitMs / 1000)} s - waiting`,
        'warn'
      );
      policy.onPhase?.('probation', `${Math.round(waitMs / 1000)} s`);
      if (!(await waitOrCancel(waitMs + 1000))) return cancelledStep();
      budget += 1; // not a failed try
      continue;
    }

    const code = outcome.ok ? outcome.value.deviceCode : undefined;
    if (code === 0x03 && !oldProbationWaited) {
      oldProbationWaited = true;
      log(
        'the board would not prepare its update slot. OTA firmware from ESP32 ' +
          'Tools 1.6.1 and earlier says that during the first 30 s after an ' +
          `update as well - waiting ${Math.round(OLD_PROBATION_WAIT_MS / 1000)} s, ` +
          'then trying once more',
        'warn'
      );
      policy.onPhase?.('probation', `${Math.round(OLD_PROBATION_WAIT_MS / 1000)} s`);
      if (!(await waitOrCancel(OLD_PROBATION_WAIT_MS))) return cancelledStep();
      budget = Math.max(budget, n + 1);
      continue;
    }
    if (isFatalDeviceCode(code)) break;
  }

  if (state.resume && policy.id) {
    held.set(policy.id, { image: policy.firmware, at: now() });
  }
  if (!last) return { ok: false, error: 'upload failed' };
  if (last.ok) return last.value;
  throw last.error;
}
