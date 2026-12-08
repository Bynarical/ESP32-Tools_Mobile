/**
 * The BLE OTA transfer, as a state machine over an abstract transport.
 *
 * The transport is an interface rather than a concrete BLE client for one
 * reason: this is the only part of the app that can get the protocol subtly
 * wrong, and against a fake transport it can be tested exhaustively in node.
 * The react-native-ble-plx adapter lives in ../ble/transport.ts.
 *
 * Mirrors `upload_once()`, `_resume()` and `_stream()` in the desktop app's
 * `bleota.py`, including the decisions that look odd until you know why - see
 * the comments. The retry around a whole attempt lives with the caller, as it
 * does there: see `upload.ts`, which reads what this leaves in `TransferState`.
 */
import { readU32LE } from '../lib/bytes';
import { Gate, waitAny } from '../lib/gate';
import {
  DEFAULT_WINDOW,
  DONE_TIMEOUT_MS,
  EV_PROGRESS,
  LINK_TUNE_WAIT_MS,
  NO_OTA,
  NO_OTA_HINT,
  READY_TIMEOUT_MS,
  RESUME_TIMEOUT_MS,
  STALL_TIMEOUT_MS,
  STAT_POLL_MS,
  StatusEvent,
  decodeStatus,
  encodeAbort,
  encodeEnd,
  encodeResume,
  encodeStart,
  fitWindow,
  isFatalDeviceCode,
} from './protocol';

export interface OtaIo {
  /** Write to the control characteristic, always with a response. */
  writeCtrl(bytes: Uint8Array): Promise<void>;
  /** Write one firmware chunk to the data characteristic. */
  writeData(bytes: Uint8Array, withResponse: boolean): Promise<void>;
  /** Largest payload a single write may carry, from the negotiated MTU. */
  readonly chunkSize: number;
  /**
   * false when the board's service has no CTRL characteristic - firmware
   * built with OTA_SETTINGS_ONLY, which takes settings and no image.
   * Undefined when the transport cannot tell; the transfer then finds out.
   */
  readonly hasOtaService?: boolean;
  /**
   * Read STAT: `[EV_PROGRESS, u32 committed]` while a transfer is open,
   * `[EV_READY, u32]` otherwise. Readable without encryption. How a RESUME
   * learns where to carry on, and how a lost progress notification is
   * recovered instead of stalling the upload. A transport without it gets
   * the old behaviour: wait for notifications, start over after a lost link.
   */
  readStatus?(): Promise<Uint8Array>;
  /** Whether the link is still up. Asked when a STAT read fails. */
  isConnected?(): Promise<boolean>;
}

export type Phase =
  | 'idle'
  | 'erasing'
  | 'resuming'
  | 'uploading'
  | 'finalizing'
  /** Set by the retry loop: the board is still checking its last firmware. */
  | 'probation'
  | 'done';

export interface Progress {
  sent: number;
  total: number;
  bytesPerSecond: number;
  etaSeconds: number | null;
}

export interface OtaEvents {
  onPhase?: (phase: Phase, text?: string) => void;
  onProgress?: (p: Progress) => void;
  /** Bytes the board says it has committed to flash - not the same as sent. */
  onDeviceProgress?: (committed: number) => void;
  onLog?: (msg: string, level?: 'info' | 'warn' | 'error') => void;
}

/**
 * What one attempt hands the next - the `state` dict of the desktop's
 * `upload_once()`. The session keeps it current as it goes rather than at the
 * end, because a write on a link that just dropped throws straight out of
 * `run()`, and what the board had committed by then is exactly what the next
 * attempt needs.
 */
export interface TransferState {
  /** Ask the board to RESUME before sending START. Set by the retry loop. */
  resume?: boolean;
  /**
   * The board's READY carried its buffer size: firmware that holds a transfer
   * whose link was lost, so the next attempt can continue it.
   */
  resumable?: boolean;
  /** Bytes the board had committed when the attempt ended. */
  committed?: number;
  /** The board ended the attempt with an error of its own. */
  aborted?: boolean;
  /** A board on probation (0x16) asked to be given this long. */
  probationMs?: number | null;
}

export interface OtaOptions {
  /**
   * Write-without-response, metered against the device's committed-bytes
   * notifications. Several packets ride each connection interval instead of one
   * round trip per chunk, which is the single biggest lever on BLE OTA time.
   * Turn it off if a board proves flaky and every packet should be acked.
   */
  fast?: boolean;
  /**
   * In-flight bytes allowed before waiting. Narrowed to half the receive
   * buffer the board reports in READY - see fitWindow().
   */
  window?: number;
  /** Injectable clock, so tests do not depend on wall time. */
  now?: () => number;
  progressIntervalMs?: number;
  /** Shared with the retry loop - see TransferState. */
  state?: TransferState;
  /**
   * When the link came up, on the `now` clock. START is held until
   * LINK_TUNE_WAIT_MS after it. Left out, START goes at once.
   */
  linkedAt?: number;
  /** Overridable so tests need not sit out real seconds. */
  statPollMs?: number;
  stallTimeoutMs?: number;
  resumeTimeoutMs?: number;
}

export interface OtaOutcome {
  ok: boolean;
  error?: string;
  hint?: string;
  cancelled?: boolean;
  /**
   * The board's own error code when it, rather than the link, ended the
   * transfer. The caller's retry policy reads it: some codes describe the
   * image and will come back identical on every attempt.
   */
  deviceCode?: number;
  /**
   * The board has no OTA service (Bluetooth settings only). Final: the
   * caller's retry policy must not try again.
   */
  noOta?: boolean;
}

/**
 * What an upload to a board with Bluetooth settings only comes to, said by
 * name rather than as a write to a missing characteristic. The desktop's
 * `NoOtaService`; callers that check `hasOtaService` before anything else
 * return this themselves.
 */
export const noOtaOutcome = (): OtaOutcome => ({
  ok: false,
  noOta: true,
  error: NO_OTA,
  hint: NO_OTA_HINT,
});

/**
 * Whether a failed upload attempt is the link's fault rather than a verdict -
 * the desktop backend's retry rule, shared by the app and the web page. A
 * cancel, a stop the caller chose (`stopped`: the settings before it were
 * refused), a board with no OTA service and an image the board refused are
 * all final.
 */
export const worthAnotherGo = (o: OtaOutcome & { stopped?: boolean }): boolean =>
  !o.ok && !o.cancelled && !o.stopped && !o.noOta && !isFatalDeviceCode(o.deviceCode);

export class OtaSession {
  private readonly ready = new Gate();
  private readonly finished = new Gate();
  private readonly progressed = new Gate();
  private readonly cancelled = new Gate();

  private committed = 0;
  private deviceOk = false;
  private deviceError: string | null = null;
  private deviceHint: string | null = null;
  private deviceCode: number | null = null;
  /** Receive buffer from READY; null from firmware that predates it (32 KB). */
  private buffer: number | null = null;

  private readonly fast: boolean;
  private readonly window: number;
  private readonly now: () => number;
  private readonly progressIntervalMs: number;
  private readonly state: TransferState;
  private readonly linkedAt?: number;
  private readonly statPollMs: number;
  private readonly stallTimeoutMs: number;
  private readonly resumeTimeoutMs: number;

  constructor(
    private readonly io: OtaIo,
    private readonly firmware: Uint8Array,
    private readonly events: OtaEvents = {},
    options: OtaOptions = {}
  ) {
    this.fast = options.fast ?? true;
    this.window = options.window ?? DEFAULT_WINDOW;
    this.now = options.now ?? (() => Date.now());
    this.progressIntervalMs = options.progressIntervalMs ?? 120;
    this.state = options.state ?? {};
    this.linkedAt = options.linkedAt;
    this.statPollMs = options.statPollMs ?? STAT_POLL_MS;
    this.stallTimeoutMs = options.stallTimeoutMs ?? STALL_TIMEOUT_MS;
    this.resumeTimeoutMs = options.resumeTimeoutMs ?? RESUME_TIMEOUT_MS;
  }

  /** Feed one STAT notification in. The transport calls this. */
  pushStatus(data: Uint8Array): void {
    const ev = decodeStatus(data);
    if (!ev) return;
    this.handle(ev);
  }

  private handle(ev: StatusEvent): void {
    switch (ev.kind) {
      case 'ready':
        this.buffer = ev.buffer ?? null;
        this.ready.set();
        break;
      case 'progress':
        this.noteCommitted(ev.committed);
        this.progressed.set();
        break;
      case 'done':
        this.deviceOk = true;
        this.finished.set();
        break;
      case 'error': {
        let text = `${ev.title} (device code 0x${ev.code
          .toString(16)
          .padStart(2, '0')
          .toUpperCase()})`;
        if (ev.freeBlock !== undefined) {
          text +=
            '; the largest free block of RAM on the board is ' +
            `${(ev.freeBlock / 1024).toFixed(1)} KB`;
        }
        if (ev.waitMs !== undefined) {
          text += `; it takes an upload again in ${Math.round(ev.waitMs / 1000)} s`;
        }
        this.deviceError = text;
        this.deviceHint = ev.hint;
        this.deviceCode = ev.code;
        this.state.aborted = true;
        this.state.probationMs = ev.waitMs ?? null;
        this.finished.set();
        break;
      }
      default:
        break;
    }
  }

  /**
   * A count from a notification or a STAT read. max(): a notify that lands
   * after a STAT read must not wind the count back.
   */
  private noteCommitted(n: number): void {
    this.committed = Math.max(this.committed, n);
    this.state.committed = this.committed;
    this.events.onDeviceProgress?.(this.committed);
  }

  cancel(): void {
    this.cancelled.set();
  }

  /** True once the device has reported a failure we should stop for. */
  private get failed(): boolean {
    return this.finished.isSet && !this.deviceOk;
  }

  private log(msg: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.events.onLog?.(msg, level);
  }

  private phase(p: Phase, text?: string): void {
    this.events.onPhase?.(p, text);
  }

  async run(): Promise<OtaOutcome> {
    // A board built with OTA_SETTINGS_ONLY has the service and no CTRL.
    // Nothing is written to it, and nothing about it is worth a retry.
    if (this.io.hasOtaService === false) {
      this.log('the board has no OTA service - Bluetooth settings only', 'error');
      return noOtaOutcome();
    }

    // Cancelled while the link came up or the settings went in.
    if (this.cancelled.isSet) return this.userCancelled();

    const total = this.firmware.length;
    const chunk = this.io.chunkSize;

    let start: number | null = null;
    if (this.state.resume) {
      start = await this.resume(total);
      // Notifications from the refused RESUME belong to it, not to the START
      // that follows on the same link.
      if (start === null) this.resetTransfer();
    }
    if (start === null) {
      start = 0;
      if (this.linkedAt !== undefined) {
        const settle = LINK_TUNE_WAIT_MS - (this.now() - this.linkedAt);
        if (settle > 0) await waitAny([this.cancelled], settle);
        if (this.cancelled.isSet) return this.userCancelled();
      }

      this.phase('erasing', 'the board is erasing the target slot');
      this.log(
        `starting: ${total} bytes, ${chunk} per write` +
          (this.fast ? ' (write-without-response)' : '')
      );

      await this.io.writeCtrl(encodeStart(total));

      const startResult = await waitAny(
        [this.ready, this.finished],
        READY_TIMEOUT_MS
      );
      if (this.failed) {
        // A rejected START is reported the instant it arrives - waiting out
        // the full READY timeout first would show the wrong phase for half a
        // minute.
        return this.abortOutcome(this.deviceError ?? 'the board rejected START');
      }
      if (startResult === 0) {
        this.log('board reported READY');
      } else {
        // Not fatal on its own: some builds start accepting data without ever
        // sending READY, so streaming and letting END adjudicate is better than
        // failing a transfer that would have worked.
        this.log('no READY within 30 s; streaming anyway', 'warn');
      }
    }

    const window = fitWindow(this.buffer, this.window);
    if (window < this.window) {
      this.log(
        `the board is short of RAM and took a ${Math.floor((this.buffer ?? 0) / 1024)} KB ` +
          `receive buffer - keeping at most ${Math.floor(window / 1024)} KB in flight`,
        'warn'
      );
    }
    // READY with a payload is firmware that holds a transfer whose link is
    // lost, so the next attempt can continue it.
    this.state.resumable = this.buffer !== null;

    this.phase('uploading');
    const t0 = this.now();
    let lastEmit = 0;

    for (let off = start; off < total; off += chunk) {
      if (this.cancelled.isSet) return this.userCancelled();
      if (this.failed) {
        return this.abortOutcome(this.deviceError ?? 'the board aborted');
      }

      // Flow control. Nothing acknowledges individual packets in fast mode, so
      // never let more than `window` bytes be outstanding against what the
      // board has confirmed committing.
      let lastHeard = this.now();
      while (this.fast && off - this.committed >= window) {
        this.progressed.clear();
        if (off - this.committed < window) break; // notify landed in the gap
        if (this.cancelled.isSet) return this.userCancelled();
        if (this.failed) {
          return this.abortOutcome(this.deviceError ?? 'the board aborted');
        }
        const woke = await waitAny(
          [this.progressed, this.finished, this.cancelled],
          this.io.readStatus ? this.statPollMs : this.stallTimeoutMs
        );
        if (this.failed) {
          return this.abortOutcome(this.deviceError ?? 'the board aborted');
        }
        if (this.cancelled.isSet) return this.userCancelled();
        if (woke >= 0) {
          lastHeard = this.now();
          continue;
        }
        if (this.io.readStatus) {
          // No notify for a while: read the count instead of trusting that
          // none was sent.
          const polled = await this.pollCommitted();
          if (polled === null && !(await this.linkUp())) {
            // Said now, not after the stall timeout: the sooner the next
            // attempt reconnects, the surer the board still holds the
            // transfer.
            return {
              ok: false,
              error:
                `The Bluetooth link dropped after ` +
                `${this.committed.toLocaleString()} of ${total.toLocaleString()} bytes.`,
              hint:
                'Stay within a few metres of the board and keep the screen on. ' +
                'It keeps its current firmware until the transfer is accepted.',
            };
          }
          if (polled !== null && polled > this.committed) {
            this.log(
              'a progress notification went missing - carried on from the ' +
                `board's own count (${polled.toLocaleString()} bytes)`,
              'warn'
            );
            this.noteCommitted(polled);
            lastHeard = this.now();
            continue;
          }
          if (this.now() - lastHeard < this.stallTimeoutMs) continue;
        }
        return {
          ok: false,
          error:
            `The board stopped acknowledging after ` +
            `${this.committed.toLocaleString()} of ${total.toLocaleString()} bytes.`,
          hint:
            'Move the phone closer, or retry with reliable mode if this ' +
            'keeps happening.',
        };
      }

      await this.io.writeData(
        this.firmware.subarray(off, Math.min(off + chunk, total)),
        !this.fast
      );

      const sent = Math.min(off + chunk, total);
      const now = this.now();
      if (now - lastEmit >= this.progressIntervalMs || sent === total) {
        lastEmit = now;
        const dt = Math.max((now - t0) / 1000, 1e-6);
        const bps = (sent - start) / dt;
        this.events.onProgress?.({
          sent,
          total,
          bytesPerSecond: bps,
          etaSeconds: bps > 0 ? (total - sent) / bps : null,
        });
      }
    }

    this.phase('finalizing', 'the board is verifying the image');
    const elapsed = Math.max((this.now() - t0) / 1000, 1e-6);
    const streamed = total - start;
    this.log(
      `streamed ${streamed.toLocaleString()} bytes in ${elapsed.toFixed(1)}s ` +
        `(${(streamed / elapsed / 1024).toFixed(1)} KB/s)`
    );

    await this.io.writeCtrl(encodeEnd());

    if (!(await this.finished.wait(DONE_TIMEOUT_MS))) {
      // The board reboots the moment it accepts the image, so a missing DONE is
      // ambiguous rather than fatal - reporting failure here would be a lie.
      this.log('no DONE notification - the board may have rebooted first', 'warn');
      this.phase('done');
      return {
        ok: true,
        hint:
          'No explicit DONE arrived. The board most likely rebooted into the ' +
          'new image already; check that it comes back advertising.',
      };
    }

    if (!this.deviceOk) {
      return {
        ok: false,
        error: this.deviceError ?? 'the board reported an error',
        hint: this.deviceHint ?? undefined,
        deviceCode: this.deviceCode ?? undefined,
      };
    }

    this.phase('done');
    return { ok: true };
  }

  /**
   * Continue a transfer the board held after the link was lost.
   *
   * Returns the byte count to carry on from, or null when there is nothing to
   * continue - the board let go of it (0x15), restarted, or runs firmware
   * without RESUME - and the caller starts over on the same link.
   */
  private async resume(total: number): Promise<number | null> {
    this.phase('resuming', 'asking the board to continue the upload that broke off');
    await this.io.writeCtrl(encodeResume(total));
    const woke = await waitAny([this.ready, this.finished], this.resumeTimeoutMs);
    if (woke < 0 || this.failed) {
      this.log('the board no longer holds the upload that broke off - starting over', 'warn');
      return null;
    }
    const at = await this.pollCommitted();
    if (at === null) {
      this.log('the board took RESUME but did not say how far it got - starting over', 'warn');
      return null;
    }
    this.noteCommitted(at);
    this.log(
      `continuing at ${at.toLocaleString()} of ${total.toLocaleString()} bytes - ` +
        'the board kept what it had received'
    );
    return at;
  }

  /** Forget a refused RESUME, so the START after it starts from a clean slate. */
  private resetTransfer(): void {
    this.ready.clear();
    this.finished.clear();
    this.progressed.clear();
    this.committed = 0;
    this.deviceOk = false;
    this.deviceError = null;
    this.deviceHint = null;
    this.deviceCode = null;
    this.buffer = null;
    this.state.committed = 0;
    this.state.aborted = false;
    this.state.probationMs = null;
  }

  /**
   * Ask STAT for the committed byte count. null if it cannot say.
   *
   * The progress notifications are the flow control, and one that is lost -
   * the board drops a notify when it is short of buffers - used to stall the
   * upload for good: the client waits for a count the board already sent.
   * STAT answers the same question on a read.
   */
  private async pollCommitted(): Promise<number | null> {
    if (!this.io.readStatus) return null;
    try {
      const raw = await this.io.readStatus();
      if (raw.length >= 5 && raw[0] === EV_PROGRESS) return readU32LE(raw, 1);
    } catch {
      // The stall handling decides what next.
    }
    return null;
  }

  /** Whether the link is up; a transport that cannot say counts as up. */
  private async linkUp(): Promise<boolean> {
    if (!this.io.isConnected) return true;
    try {
      return await this.io.isConnected();
    } catch {
      return false;
    }
  }

  private async userCancelled(): Promise<OtaOutcome> {
    this.log('cancelled - telling the board to abort', 'warn');
    try {
      await this.io.writeCtrl(encodeAbort());
    } catch {
      // The link may already be gone; the board times the session out anyway.
    }
    this.phase('idle');
    return { ok: false, cancelled: true, error: 'Cancelled.' };
  }

  private abortOutcome(error: string): OtaOutcome {
    this.phase('idle');
    return {
      ok: false,
      error,
      hint: this.deviceHint ?? undefined,
      deviceCode: this.deviceCode ?? undefined,
    };
  }
}
