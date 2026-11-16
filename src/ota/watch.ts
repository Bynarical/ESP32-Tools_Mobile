/**
 * The board list, kept live: who is in range, and where each one is now.
 *
 * Transcribed from ESP32-Tools 1.5.0's `backend/otad/watch.py`, and kept in
 * step with it. Scanning used to be an errand here too - press Scan, get ten
 * seconds of listening, and never learn where a board was on the network.
 * This keeps the answer current instead, with three things running side by
 * side while nothing else needs the radio:
 *
 *   - a scanner that never stops, so a board appears within a couple of
 *     seconds of powering up and one that goes quiet is noticed;
 *   - a read of each board's WIFI characteristic over Bluetooth - readable
 *     without pairing, so no prompt - on a schedule set by what the board
 *     last said: soon while it is joining a network, rarely once its address
 *     is proven;
 *   - a GET /ping to every address a board reported, every few seconds, from
 *     this phone - the half of "connected" the board cannot vouch for.
 *
 * Anything that needs the radio for itself (an upload, a settings read or
 * write) takes it through `exclusive()`: the scanner stops and a background
 * read in flight is abandoned, so those operations run exactly as they did
 * before this existed. Measured on the desktop before it was written: a WIFI
 * read with the scanner running connected in 1.6-4.2 s, the same as without.
 *
 * Nothing here writes to the log. The watch runs for as long as the app is in
 * the foreground; the UI decides what is news.
 *
 * Pure over the `WatchRadio` interface - no React Native imports - so the
 * schedule is tested with a fake clock and the handover with a fake radio,
 * as `tools/watch-check.py` does on the desktop. Times are milliseconds here
 * where the desktop's are seconds; the values are the same.
 */
import { Advert, AdvertRecord, advertRecord, worthReporting } from './advert';
import { Found, parseWifiStatus, stillComingUp } from './endpoint';

/** A board still in range is announced again this often. */
export const HEARTBEAT_MS = 4_000;
/**
 * Unheard for longer than this, a board is out of range and is not asked
 * anything over Bluetooth - a connect to it would only time out.
 */
export const IN_RANGE_MS = 20_000;
/**
 * Short on purpose. An upload gets 45 s to connect because a stalled link
 * recovers; a background read that stalls is simply asked again later, and a
 * board that has been switched off must not hold the radio for 45 s.
 */
export const READ_TIMEOUT_MS = 12_000;
// How soon to ask a board again, by what it last said.
export const COMING_UP_EVERY_MS = 5_000; // joining: the address is seconds away
export const READY_RECHECK_MS = 120_000; // answering: only in case DHCP moved it
export const UNREACHABLE_RECHECK_MS = 60_000; // asking again fixes nothing
export const IDLE_RECHECK_MS = 30_000; // no network, or it failed
export const FAIL_BACKOFF_MS = [10_000, 20_000, 40_000, 60_000]; // the read failed
// How often an address a board reported is asked from here.
export const HTTP_EVERY_MS = 5_000;
export const HTTP_EVERY_FAILING_MS = 10_000;
export const HTTP_TIMEOUT_MS = 2_000;
/** One lost ping on a weak link is not "unreachable"; this many in a row is. */
export const HTTP_MISSES = 2;
/**
 * No advertisement from anything for this long means the scanner has stopped
 * listening without saying so; it is restarted.
 */
export const SILENT_RESTART_MS = 30_000;
export const ERROR_RETRY_MS = 10_000;

/**
 * How long after an operation the board it touched is worth asking again:
 * an upload and a settings write both reboot it. The daemon's TAKES_RADIO.
 */
export const SETTLE_AFTER_UPLOAD_MS = 10_000;
export const SETTLE_AFTER_SETTINGS_MS = 6_000;

/** What one Bluetooth read of the WIFI characteristic came back with. */
export type ReadOutcome =
  | { kind: 'status'; value: string }
  | { kind: 'unsupported' } // firmware from before Wi-Fi OTA: no ff04
  | { kind: 'error'; reason: string };

/** The facts a ping learned, kept with the board until it moves. */
export type Facts = Pick<Found, 'api' | 'project' | 'version' | 'latencyMs'>;

export interface Entry {
  seen: number | null;
  status: string | null;
  host: string | null;
  port: number | null;
  readNext: number;
  readFails: number;
  unsupported: boolean;
  httpNext: number | null;
  httpOk: boolean | null;
  httpMisses: number;
  httpBusy: boolean;
  facts: Facts;
}

/**
 * What each board last said, and when it is next worth asking.
 *
 * Pure bookkeeping - every method takes `now` - so the policy is tested
 * without a radio.
 */
export class Schedule {
  readonly boards = new Map<string, Entry>();

  private entry(id: string): Entry {
    let e = this.boards.get(id);
    if (!e) {
      e = {
        seen: null, status: null, host: null, port: null,
        readNext: 0, readFails: 0, unsupported: false,
        httpNext: null, httpOk: null, httpMisses: 0, httpBusy: false,
        facts: {},
      };
      this.boards.set(id, e);
    }
    return e;
  }

  get(id: string): Entry | undefined {
    return this.boards.get(id);
  }

  /** An advertisement from this board. True the first time. */
  heard(id: string, now: number): boolean {
    const isNew = !this.boards.has(id);
    this.entry(id).seen = now;
    return isNew;
  }

  inRange(id: string, now: number): boolean {
    const e = this.boards.get(id);
    return !!e && e.seen !== null && now - e.seen <= IN_RANGE_MS;
  }

  /** The in-range board most overdue for a Bluetooth read, or null. */
  nextRead(now: number): string | null {
    let best: [number, string] | null = null;
    for (const [id, e] of this.boards) {
      if (e.unsupported || e.readNext > now || !this.inRange(id, now)) continue;
      if (!best || e.readNext < best[0] || (e.readNext === best[0] && id < best[1])) {
        best = [e.readNext, id];
      }
    }
    return best ? best[1] : null;
  }

  /** Record one read. Returns true when the board's address changed. */
  readDone(id: string, outcome: ReadOutcome, now: number): boolean {
    const e = this.entry(id);
    if (outcome.kind === 'unsupported') {
      e.unsupported = true;
      e.host = e.port = e.httpNext = null;
      return false;
    }
    if (outcome.kind !== 'status') {
      e.readFails += 1;
      const step = Math.min(e.readFails, FAIL_BACKOFF_MS.length) - 1;
      e.readNext = now + FAIL_BACKOFF_MS[step];
      return false;
    }

    e.readFails = 0;
    e.status = outcome.value;
    // No endpoint for a board with Bluetooth settings only ("ready:<ip>:0")
    // either: on its network and serving nothing, so it is never pinged, and
    // it is asked again in IDLE_RECHECK like a board with no network. Its
    // address travels in the status (settingsOnlyHost).
    const endpoint = parseWifiStatus(outcome.value);
    if (!endpoint) {
      const moved = e.host !== null;
      e.host = e.port = e.httpNext = null;
      e.httpOk = null;
      e.httpMisses = 0;
      e.readNext =
        now + (stillComingUp(outcome.value) ? COMING_UP_EVERY_MS : IDLE_RECHECK_MS);
      return moved;
    }

    const moved = e.host !== endpoint.host || e.port !== endpoint.port;
    if (moved) {
      e.host = endpoint.host;
      e.port = endpoint.port;
      e.httpOk = null;
      e.httpMisses = 0;
      e.facts = {};
      e.httpNext = now;
    }
    e.readNext = now + (e.httpOk === false ? UNREACHABLE_RECHECK_MS : READY_RECHECK_MS);
    return moved;
  }

  /** Every reported address due a ping. */
  httpDue(now: number): Array<{ id: string; host: string; port: number }> {
    const due: Array<{ id: string; host: string; port: number }> = [];
    for (const [id, e] of this.boards) {
      if (e.host && e.port !== null && !e.httpBusy && e.httpNext !== null &&
          e.httpNext <= now) {
        due.push({ id, host: e.host, port: e.port });
      }
    }
    return due;
  }

  /**
   * Record one ping. Returns the verdict to show, or null if it is stale.
   *
   * The verdict is debounced: a board that has answered stays answering until
   * it misses HTTP_MISSES pings in a row, so one dropped packet does not flip
   * the row. A board that answered and then stopped may have moved, so it is
   * asked over Bluetooth straight away.
   */
  httpDone(id: string, host: string, port: number, found: Found, now: number): boolean | null {
    const e = this.boards.get(id);
    if (!e) return null;
    e.httpBusy = false;
    if (e.host !== host || e.port !== port) return null; // it moved while we asked
    if (found.reachable) {
      e.httpOk = true;
      e.httpMisses = 0;
      e.httpNext = now + HTTP_EVERY_MS;
      for (const k of ['api', 'project', 'version', 'latencyMs'] as const) {
        if (found[k] !== undefined) (e.facts as Record<string, unknown>)[k] = found[k];
      }
      return true;
    }
    e.httpMisses += 1;
    e.httpNext = now + HTTP_EVERY_FAILING_MS;
    const was = e.httpOk;
    if (was === null || e.httpMisses >= HTTP_MISSES) e.httpOk = false;
    if (was === true && e.httpOk === false) {
      e.readNext = Math.min(e.readNext, now);
    } else if (e.httpOk === false) {
      e.readNext = Math.min(e.readNext, now + UNREACHABLE_RECHECK_MS);
    }
    return e.httpOk;
  }

  /** Ask this board again at `at` - it has just been changed or rebooted. */
  poke(id: string, at: number): void {
    const e = this.entry(id);
    e.readNext = at;
    e.readFails = 0;
    e.unsupported = false;
    if (e.host) {
      // Not before the board is back: pinging it mid-reboot would only report
      // it unreachable for the length of the reboot.
      e.httpNext = Math.max(e.httpNext ?? 0, at);
    }
  }

  pokeAll(now: number): void {
    for (const [id, e] of this.boards) {
      this.poke(id, now);
      if (e.host) e.httpNext = now;
    }
  }
}

// ------------------------------------------------------------------ radio
/** A background read that can be abandoned. */
export interface WifiRead {
  /** Never rejects: a failure is an `error` outcome. */
  result: Promise<ReadOutcome>;
  /** Drop the connection, pending or up. Resolves once the radio is free. */
  cancel(): Promise<void>;
}

/** Everything the watch needs from the outside world. */
export interface WatchRadio {
  /** Start listening. Rejects when it cannot (Bluetooth off, no permission). */
  startScan(onAdvert: (a: Advert) => void, onError: (e: unknown) => void): Promise<void>;
  stopScan(): Promise<void>;
  readWifi(id: string, timeoutMs: number): WifiRead;
  probe(host: string, port: number, timeoutMs: number, tries: number): Promise<Found>;
}

export type WatchState = 'on' | 'paused' | 'error' | 'off';

/** What a board's network side looks like now - the desktop's `wifi` event. */
export interface WifiReport extends Facts {
  id: string;
  /** false: firmware without the WIFI characteristic. */
  supported?: boolean;
  /** One read failed; what is known stays as it was. */
  readError?: string;
  status?: string | null;
  host?: string | null;
  port?: number | null;
  /** Checked from here: answering, not answering, or not asked yet (null). */
  verified?: boolean | null;
  reason?: string;
}

export type WatchEvent =
  | { type: 'device'; rec: AdvertRecord }
  | { type: 'wifi'; report: WifiReport }
  | { type: 'watch'; state: WatchState; error: string | null };

export interface WatchOptions {
  now?: () => number;
  /** How long the loop idles between looks when nothing is due. */
  tickMs?: number;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A lock that hands the radio to one holder at a time, in order. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
}

/** Runs the Schedule against the radio, and gives the radio up on demand. */
export class Watch {
  readonly sched = new Schedule();
  state: WatchState | null = null;
  error: string | null = null;

  private want: string | null = null;
  private running = false;
  private generation = 0;
  private loop: Promise<void> | null = null;
  private ops = 0;
  private readonly lock = new Mutex();
  private wake: (() => void) | null = null;
  private kicked = false;
  private scanner = false;
  private scanStarted = 0;
  private lastAdvert = 0;
  private scanFailedAt = -Infinity;
  private readonly adverts = new Map<string, AdvertRecord>();
  private readonly reported = new Map<string, { rec: AdvertRecord; t: number }>();
  private inFlight: { read: WifiRead; abandon: () => void } | null = null;
  private readonly now: () => number;
  private readonly tickMs: number;

  constructor(
    private readonly radio: WatchRadio,
    private readonly emit: (ev: WatchEvent) => void,
    opts: WatchOptions = {}
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.tickMs = opts.tickMs ?? 1_000;
  }

  get on(): boolean {
    return this.running;
  }

  // -- control -------------------------------------------------------------
  /** Start listening, or tell a running watch the name to look for. */
  start(want: string | null): void {
    this.want = want;
    if (!this.running) {
      this.running = true;
      // A loop still winding down from a stop() sees the generation move on
      // and ends, so a quick stop-start never leaves two loops running.
      this.loop = this.run(++this.generation);
    }
    this.kick();
  }

  /** The name a board is recognised by when its packet lacks the service. */
  setWant(want: string | null): void {
    this.want = want;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    const abandoned = this.abandonRead();
    this.kick();
    await Promise.all([this.loop, abandoned]);
    if (this.running) return; // started again meanwhile; that loop owns the radio
    this.loop = null;
    // An operation holding the radio has stopped the scanner already, and
    // must not be waited for here.
    if (!this.ops) await this.lock.run(() => this.stopScanner());
    if (!this.running) this.say('off');
  }

  /**
   * Ask every board again now - the Refresh button. A scanner that failed is
   * tried again at once too: whoever pressed it has probably just turned
   * Bluetooth on.
   */
  refresh(): void {
    this.sched.pokeAll(this.now());
    this.scanFailedAt = -Infinity;
    this.kick();
  }

  /**
   * Hand the radio to an operation for as long as `fn` runs.
   *
   * The scanner stops and a background read in flight is abandoned, so the
   * operation has the air to itself. Afterwards the watch resumes; with `id`
   * and `settleMs`, that board is asked again `settleMs` later, because the
   * operation has probably rebooted it. Not reentrant: one per operation.
   */
  async exclusive<T>(
    fn: () => Promise<T>,
    opts: { id?: string | null; settleMs?: number } = {}
  ): Promise<T> {
    this.ops += 1;
    try {
      await this.abandonRead();
      return await this.lock.run(async () => {
        await this.stopScanner();
        if (this.running) this.say('paused');
        return fn();
      });
    } finally {
      this.ops -= 1;
      if (opts.id && opts.settleMs !== undefined) {
        this.sched.poke(opts.id, this.now() + opts.settleMs);
      }
      this.kick();
    }
  }

  // -- the loop ------------------------------------------------------------
  private async run(generation: number): Promise<void> {
    const live = () => this.running && generation === this.generation;
    try {
      while (live()) {
        if (this.ops) {
          await this.wait(this.tickMs);
          continue;
        }
        if (!(await this.scanning())) {
          await this.wait(ERROR_RETRY_MS);
          continue;
        }
        if (!live()) break;
        const now = this.now();
        for (const { id, host, port } of this.sched.httpDue(now)) {
          this.sched.get(id)!.httpBusy = true;
          void this.http(id, host, port);
        }
        const id = this.sched.nextRead(now);
        if (id) {
          await this.read(id);
          continue;
        }
        await this.wait(this.tickMs);
      }
    } finally {
      if (generation === this.generation) void this.abandonRead();
    }
  }

  private kick(): void {
    this.kicked = true;
    this.wake?.();
  }

  private wait(ms: number): Promise<void> {
    if (this.kicked) {
      this.kicked = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = null;
        this.kicked = false;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  /** Make sure the scanner is listening. False when it cannot. */
  private scanning(): Promise<boolean> {
    return this.lock.run(async () => {
      if (this.ops || !this.running) return true;
      const now = this.now();
      if (this.scanner && now - Math.max(this.lastAdvert, this.scanStarted) >
          SILENT_RESTART_MS) {
        await this.stopScanner();
      }
      if (!this.scanner) {
        // A scanner that failed after starting is not restarted every tick:
        // Android quietly stops honouring an app that starts scans too often.
        if (now - this.scanFailedAt < ERROR_RETRY_MS) return false;
        try {
          await this.radio.startScan(
            (a) => this.onAdvert(a),
            (e) => this.onScanError(e)
          );
        } catch (e) {
          this.scanFailedAt = now;
          this.say('error', errText(e));
          return false;
        }
        this.scanner = true;
        this.scanStarted = now;
      }
      this.say('on');
      return true;
    });
  }

  /** Stop listening. The caller holds the lock. */
  private async stopScanner(): Promise<void> {
    if (!this.scanner) return;
    this.scanner = false;
    try {
      await this.radio.stopScan();
    } catch {
      // Already stopped, or the adapter went away.
    }
  }

  private onScanError(e: unknown): void {
    this.scanner = false;
    this.scanFailedAt = this.now();
    this.say('error', errText(e));
    this.kick();
  }

  private onAdvert(a: Advert): void {
    if (!this.scanner) return; // a late callback from a stopped scan
    const now = this.now();
    this.lastAdvert = now;
    const rec = advertRecord(a, this.want, this.adverts.get(a.id));
    this.adverts.set(a.id, rec);
    if (!rec.match) return;
    if (this.sched.heard(a.id, now)) this.kick(); // new: ask it where it is
    const prev = this.reported.get(a.id);
    if (!worthReporting(prev?.rec, rec, now, prev?.t ?? 0, HEARTBEAT_MS)) return;
    this.reported.set(a.id, { rec, t: now });
    this.emit({ type: 'device', rec });
  }

  /** Let go of a background read: the loop stops waiting for it at once. */
  private abandonRead(): Promise<void> {
    const f = this.inFlight;
    if (!f) return Promise.resolve();
    this.inFlight = null;
    f.abandon();
    return f.read.cancel().catch(() => undefined);
  }

  private async read(id: string): Promise<void> {
    const outcome = await this.lock.run(async (): Promise<ReadOutcome | null> => {
      if (this.ops || !this.running) return null;
      const read = this.radio.readWifi(id, READ_TIMEOUT_MS);
      let abandon = () => {};
      const abandoned = new Promise<null>((resolve) => {
        abandon = () => resolve(null);
      });
      this.inFlight = { read, abandon };
      const got = await Promise.race([read.result, abandoned]);
      if (this.inFlight?.read === read) this.inFlight = null;
      return got;
    });
    if (!outcome) return; // an operation took the radio

    const known = this.sched.get(id)?.httpOk ?? null;
    const moved = this.sched.readDone(id, outcome, this.now());
    const e = this.sched.get(id)!;
    if (outcome.kind === 'unsupported') {
      this.emit({ type: 'wifi', report: { id, supported: false } });
    } else if (outcome.kind === 'error') {
      this.emit({ type: 'wifi', report: { id, readError: outcome.reason } });
    } else if (e.host === null) {
      this.emit({
        type: 'wifi',
        report: { id, supported: true, status: outcome.value, host: null },
      });
    } else if (moved || known === null) {
      // A new address is shown at once, marked as not yet checked, and checked
      // from here straight after - the check can take a few seconds when
      // nothing answers, and the address is news already.
      this.emitEndpoint(id, e, {});
      e.httpBusy = true;
      await this.http(id, e.host, e.port!);
    } else {
      this.emitEndpoint(id, e, {});
    }
  }

  private async http(id: string, host: string, port: number): Promise<void> {
    const e = this.sched.get(id);
    const first = !e || e.httpOk === null;
    let found: Found;
    try {
      found = await this.radio.probe(host, port, HTTP_TIMEOUT_MS, first ? 2 : 1);
    } catch (err) {
      found = { host, port, reachable: false, reason: errText(err) };
    }
    const verdict = this.sched.httpDone(id, host, port, found, this.now());
    if (verdict === null) return;
    this.emitEndpoint(id, this.sched.get(id)!, found);
  }

  /** One `wifi` report in the shape a first-hand probe would give. */
  private emitEndpoint(id: string, e: Entry, found: Partial<Found>): void {
    const report: WifiReport = { ...e.facts, id };
    if (found.reason !== undefined) report.reason = found.reason;
    Object.assign(report, {
      supported: true,
      status: e.status,
      host: e.host,
      port: e.port,
      verified: e.httpOk,
    });
    this.emit({ type: 'wifi', report });
  }

  private say(state: WatchState, error: string | null = null): void {
    if (state === this.state && error === this.error) return;
    this.state = state;
    this.error = error;
    this.emit({ type: 'watch', state, error });
  }
}
