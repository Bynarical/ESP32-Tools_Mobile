/**
 * RESUME, probation and the held upload, against a fake board (no hardware).
 *
 * The TypeScript twin of ESP32-Tools' resume_check.py, probation_check.py and
 * the held-upload half of cross_check.py: a board that speaks the firmware's
 * CTRL/DATA/STAT protocol, keeps a transfer across a lost link the way
 * firmware from ESP32 Tools 1.7.0 does, and drops the link on cue.
 *
 *   new firmware, link drops twice       -> one START, two RESUMEs, image intact
 *   new firmware, board let go meanwhile -> RESUME refused (0x15), START again
 *   old firmware (no READY payload)      -> starts over, no RESUME attempted
 *   0x16 probation                       -> waited out, at most twice
 *   old firmware's 0x03 after an update  -> one 31 s wait, then final
 *   the same image again soon after      -> starts with RESUME
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readU32LE, writeU32LE } from '../src/lib/bytes';
import {
  CMD_END,
  CMD_RESUME,
  CMD_START,
  DEVICE_ERRORS,
  EV_DONE,
  EV_ERROR,
  EV_PROGRESS,
  EV_READY,
  HELD_GUESS_MS,
  LINK_TUNE_WAIT_MS,
  OLD_PROBATION_WAIT_MS,
  decodeStatus,
  encodeResume,
  errorFreeBlock,
  errorWaitMs,
  fitWindow,
  readyBufferBytes,
} from '../src/ota/protocol';
import { OtaIo, OtaSession, TransferState } from '../src/ota/session';
import {
  UploadStep,
  forgetHeld,
  heldUploads,
  holdsUpload,
  uploadWithRetries,
} from '../src/ota/upload';

const u32 = (n: number): number[] => [...writeU32LE(n)];

// ------------------------------------------------------------------ protocol

test('READY carries the receive buffer; older firmware sends none', () => {
  assert.equal(readyBufferBytes(new Uint8Array([EV_READY, ...u32(24576)])), 24576);
  assert.equal(readyBufferBytes(new Uint8Array([EV_READY])), null);
  assert.deepEqual(decodeStatus(new Uint8Array([EV_READY, ...u32(8192)])), {
    kind: 'ready',
    buffer: 8192,
  });
  assert.deepEqual(decodeStatus(new Uint8Array([EV_READY])), { kind: 'ready' });
});

test('the window is half the buffer, never wider than asked, never under 2 KB', () => {
  assert.equal(fitWindow(null, 16384), 16384, 'older firmware: unchanged');
  assert.equal(fitWindow(32768, 16384), 16384);
  assert.equal(fitWindow(12288, 16384), 6144);
  assert.equal(fitWindow(8192, 16384), 4096);
  assert.equal(fitWindow(2048, 16384), 2048);
  assert.equal(fitWindow(65536, 16384), 16384, 'a bigger buffer does not widen it');
});

test('0x16 carries the wait, 0x04 the largest free block', () => {
  const p = new Uint8Array([EV_ERROR, 0x16, ...u32(12345)]);
  assert.equal(errorWaitMs(p), 12345);
  assert.equal(errorWaitMs(new Uint8Array([EV_ERROR, 0x16])), 30000, 'without payload: 30 s');
  assert.equal(errorWaitMs(new Uint8Array([EV_ERROR, 0x04, 0, 0, 0, 0])), null);
  assert.equal(errorFreeBlock(new Uint8Array([EV_ERROR, 0x04, ...u32(9000)])), 9000);
  assert.equal(errorFreeBlock(new Uint8Array([EV_ERROR, 0x04])), null);
  const ev = decodeStatus(p);
  assert.ok(ev && ev.kind === 'error');
  assert.equal(ev.waitMs, 12345);
  assert.deepEqual([...encodeResume(0x01020304)], [CMD_RESUME, 4, 3, 2, 1]);
});

test('the error table knows 0x14, 0x15 and 0x16, and 0x03 says probation', () => {
  for (const code of [0x14, 0x15, 0x16]) {
    assert.ok(DEVICE_ERRORS[code], `0x${code.toString(16)} is described`);
  }
  assert.match(DEVICE_ERRORS[0x03].hint, /30 s/);
  assert.match(DEVICE_ERRORS[0x04].hint, /8 KB/);
});

// ------------------------------------------------------------- a fake board

/** The firmware's side: one transfer, held across a lost link. */
class Board {
  image: number[] = [];
  total = 0;
  active = false;
  suspended = false;
  done = false;
  starts = 0;
  resumes = 0;
  refused = 0;
  /** Connections refused from now on, one per attempt. */
  refuseConnects = 0;
  /** START answers 0x16 with this many ms left, this many times. */
  probation = { times: 0, ms: 20000 };
  /** Progress notifications go missing (the board was short of buffers). */
  quietNotify = false;
  /** The link drops without a word: writes still "succeed", nothing comes back. */
  silentDrop = false;

  constructor(
    readonly fw: Uint8Array,
    readonly opts: {
      newFw?: boolean;
      drops?: number[];
      forgetOnDrop?: boolean;
      buffer?: number;
      /** After a drop, this many reconnects fail - the upload gives up. */
      refuseAfterDrop?: number;
    } = {}
  ) {}

  get newFw(): boolean {
    return this.opts.newFw ?? true;
  }
}

class Link implements OtaIo {
  readonly chunkSize = 509;
  alive = true;
  session: OtaSession | null = null;
  /** Most bytes the board held beyond the last count the session was told. */
  maxInFlight = 0;
  private told = 0;

  constructor(private readonly b: Board) {}

  private notify(bytes: number[]): void {
    if (!this.alive) return;
    const s = this.session;
    setImmediate(() => {
      if (bytes[0] === EV_PROGRESS) this.told = readU32LE(new Uint8Array(bytes), 1);
      s?.pushStatus(new Uint8Array(bytes));
    });
  }

  private ready(): void {
    const b = this.b;
    this.notify([EV_READY, ...(b.newFw ? u32(b.opts.buffer ?? 32768) : [])]);
  }

  async writeCtrl(bytes: Uint8Array): Promise<void> {
    await Promise.resolve();
    if (!this.alive) throw new Error('BleError: Device was disconnected');
    const b = this.b;
    switch (bytes[0]) {
      case CMD_START:
        b.starts += 1;
        if (b.probation.times > 0) {
          b.probation.times -= 1;
          this.notify([EV_ERROR, 0x16, ...u32(b.probation.ms)]);
          return;
        }
        b.total = readU32LE(bytes, 1);
        b.image = [];
        b.active = true;
        b.suspended = false;
        this.ready();
        return;
      case CMD_RESUME:
        if (!b.newFw) this.notify([EV_ERROR, 0xff]);
        else if (!(b.active && b.suspended)) {
          b.refused += 1;
          this.notify([EV_ERROR, 0x15]);
        } else {
          b.resumes += 1;
          b.suspended = false;
          this.ready();
        }
        return;
      case CMD_END: {
        const ok = b.image.length === b.fw.length && b.image.every((v, i) => v === b.fw[i]);
        b.done = ok;
        b.active = false;
        this.notify(ok ? [EV_DONE] : [EV_ERROR, 0x13]);
        return;
      }
      default:
        return;
    }
  }

  async writeData(bytes: Uint8Array): Promise<void> {
    await Promise.resolve();
    const b = this.b;
    if (!this.alive) {
      if (b.silentDrop) return;
      throw new Error('BleError: Device was disconnected');
    }
    if (!b.active || b.suspended) throw new Error('write not permitted');
    const before = b.image.length;
    for (const v of bytes) b.image.push(v);
    this.maxInFlight = Math.max(this.maxInFlight, b.image.length - this.told);
    const drops = b.opts.drops ?? [];
    if (drops.length && b.image.length >= drops[0]) {
      drops.shift();
      this.alive = false; // the link goes right after this write
      b.refuseConnects = b.opts.refuseAfterDrop ?? 0;
      return;
    }
    const crossed = Math.floor(b.image.length / 4096) !== Math.floor(before / 4096);
    if ((crossed || b.image.length === b.total) && !b.quietNotify) {
      this.notify([EV_PROGRESS, ...u32(b.image.length)]);
    }
  }

  async readStatus(): Promise<Uint8Array> {
    await Promise.resolve();
    if (!this.alive) throw new Error('BleError: Device was disconnected');
    return new Uint8Array([this.b.active ? EV_PROGRESS : EV_READY, ...u32(this.b.image.length)]);
  }

  async isConnected(): Promise<boolean> {
    return this.alive;
  }

  /** What the board does when the connection ends. */
  close(): void {
    const b = this.b;
    this.alive = false;
    if (b.active && !b.done) {
      if (b.newFw && !b.opts.forgetOnDrop) b.suspended = true;
      else {
        b.active = false;
        b.image = [];
      }
    }
  }
}

const FW = (() => {
  const b = new Uint8Array(200 * 1024);
  for (let i = 0; i < b.length; i++) b[i] = (i * 7) & 0xff;
  return b;
})();

const FAST = { statPollMs: 20, stallTimeoutMs: 400, resumeTimeoutMs: 400 };

interface Run {
  out: UploadStep | null;
  err: unknown;
  logs: string[];
  waited: number;
  links: Link[];
}

/** One whole upload: the loop, a fresh Link per attempt, a fake clock for waits. */
async function upload(
  board: Board,
  retries = 2,
  extra: { cancelled?: () => boolean; id?: string; fw?: Uint8Array } = {}
): Promise<Run> {
  const logs: string[] = [];
  const links: Link[] = [];
  let waited = 0;
  const run: Run = { out: null, err: null, logs, waited: 0, links };
  try {
    run.out = await uploadWithRetries(
      async (_n, state: TransferState) => {
        if (board.refuseConnects > 0) {
          board.refuseConnects -= 1;
          throw new Error('BleError: Operation timed out');
        }
        const link = new Link(board);
        links.push(link);
        const session = new OtaSession(
          link,
          extra.fw ?? board.fw,
          { onLog: (m) => logs.push(m) },
          { state, ...FAST }
        );
        link.session = session;
        try {
          return await session.run();
        } finally {
          link.close();
        }
      },
      {
        id: extra.id ?? 'AA',
        firmware: extra.fw ?? board.fw,
        retries,
        delayMs: 0,
        onLog: (m) => logs.push(m),
        cancelled: extra.cancelled,
        sleep: async (ms) => {
          waited += ms;
        },
      }
    );
  } catch (e) {
    run.err = e;
  }
  run.waited = waited;
  return run;
}

// -------------------------------------------------------------- RESUME

test('new firmware, two drops: one START, two RESUMEs, the image intact', async () => {
  heldUploads.clear();
  const b = new Board(FW, { drops: [60_000, 150_000] });
  const r = await upload(b);
  assert.equal(r.out?.ok, true, String(r.out?.error ?? r.err));
  assert.equal(b.done, true);
  assert.equal(b.starts, 1);
  assert.equal(b.resumes, 2);
  assert.ok(r.logs.some((m) => m.includes('continuing at')), 'says where it continued');
  assert.ok(r.logs.some((m) => m.includes('reconnecting to continue')));
  assert.equal(heldUploads.size(), 0, 'nothing held after a success');
});

test('five drops with retries=0: progress keeps it going', async () => {
  heldUploads.clear();
  const b = new Board(FW, { drops: [50_000, 100_000, 130_000, 160_000, 190_000] });
  const r = await upload(b, 0);
  assert.equal(r.out?.ok, true, String(r.out?.error ?? r.err));
  assert.equal(b.done, true);
  assert.equal(b.resumes, 5);
});

test('the board let go: RESUME refused (0x15), START again on the same link', async () => {
  heldUploads.clear();
  const b = new Board(FW, { drops: [60_000], forgetOnDrop: true });
  const r = await upload(b);
  assert.equal(r.out?.ok, true, String(r.out?.error ?? r.err));
  assert.equal(b.done, true);
  assert.equal(b.starts, 2);
  assert.equal(b.refused, 1);
  assert.equal(r.links.length, 2, 'the START after the refusal went on the same link');
  assert.ok(r.logs.some((m) => m.includes('no longer holds')));
});

test('old firmware (no READY payload): starts over, no RESUME', async () => {
  heldUploads.clear();
  const b = new Board(FW, { newFw: false, drops: [60_000] });
  const r = await upload(b);
  assert.equal(r.out?.ok, true, String(r.out?.error ?? r.err));
  assert.equal(b.starts, 2);
  assert.equal(b.resumes, 0);
  assert.equal(b.refused, 0);
});

test('drops with little progress still run out of retries', async () => {
  heldUploads.clear();
  const b = new Board(FW, { drops: [20_000, 21_000, 22_000, 23_000] });
  const r = await upload(b, 1);
  assert.ok(r.err || (r.out && !r.out.ok), 'it failed');
  assert.equal(b.done, false);
});

test('a lost notify is read from STAT instead of stalling', async () => {
  heldUploads.clear();
  const b = new Board(FW);
  b.quietNotify = true;
  const r = await upload(b, 0);
  assert.equal(r.out?.ok, true, String(r.out?.error ?? r.err));
  assert.ok(r.logs.some((m) => m.includes('went missing')));
});

test('a silent drop is said as a dropped link, with the count, at once', async () => {
  heldUploads.clear();
  const b = new Board(FW, { drops: [40_000] });
  b.silentDrop = true;
  b.refuseConnects = 0;
  const r = await upload(b, 0, { id: 'silent' });
  // The first attempt ends on the STAT read, not after the stall timeout, and
  // the next one carries on from the board's count.
  assert.ok(
    r.logs.some((m) => /attempt 1 failed: The Bluetooth link dropped after [\d,]+ of 204,800 bytes/.test(m)),
    r.logs.join('\n')
  );
  assert.equal(r.out?.ok, true, String(r.out?.error ?? r.err));
  assert.equal(b.resumes, 1);
});

test('a short receive buffer narrows the window to half of it', async () => {
  heldUploads.clear();
  const b = new Board(FW, { buffer: 8192 });
  const r = await upload(b, 0);
  assert.equal(r.out?.ok, true, String(r.out?.error ?? r.err));
  assert.ok(r.logs.some((m) => m.includes('took a 8 KB receive buffer')));
  assert.ok(r.links[0].maxInFlight <= 4096 + 509, `in flight ${r.links[0].maxInFlight}`);

  // The full 32 KB buffer keeps the 16 KB default, so the cap above is the
  // board's doing, not the fake's.
  const full = new Board(FW);
  const f = await upload(full, 0);
  assert.equal(f.out?.ok, true);
  assert.ok(f.links[0].maxInFlight > 4096 + 509, `in flight ${f.links[0].maxInFlight}`);
});

test('START waits for the link to be tuned', async () => {
  const small = FW.slice(0, 4096);
  const b = new Board(small);
  const link = new Link(b);
  const t0 = Date.now();
  let startAt = 0;
  const write = link.writeCtrl.bind(link);
  link.writeCtrl = async (bytes) => {
    if (bytes[0] === CMD_START) startAt = Date.now();
    return write(bytes);
  };
  // The link came up LINK_TUNE_WAIT_MS - 150 ms ago: 150 ms still to go.
  const s = new OtaSession(link, small, {}, {
    linkedAt: t0 - LINK_TUNE_WAIT_MS + 150,
    ...FAST,
  });
  link.session = s;
  const out = await s.run();
  assert.equal(out.ok, true, out.error ?? '');
  assert.ok(startAt - t0 >= 120, `START ${startAt - t0} ms in, not before the link was tuned`);

  // Long since tuned: no wait at all.
  const b2 = new Board(small);
  const link2 = new Link(b2);
  const s2 = new OtaSession(link2, small, {}, { linkedAt: Date.now() - 10_000, ...FAST });
  link2.session = s2;
  const t1 = Date.now();
  assert.equal((await s2.run()).ok, true);
  assert.ok(Date.now() - t1 < 1000);
});

// ------------------------------------------------------ the held upload

test('upload again after a failed one: continues where the board stopped', async () => {
  heldUploads.clear();
  assert.equal(holdsUpload('AA', FW), false, 'nothing held yet');
  // Attempt 1 drops at 60 KB, which earns one more go; that connection fails,
  // and the upload gives up with the transfer held.
  const b = new Board(FW, { drops: [60_000], refuseAfterDrop: 1 });
  const first = await upload(b, 0);
  assert.ok(first.err || (first.out && !first.out.ok), 'the first upload failed');
  assert.equal(holdsUpload('AA', FW), true, 'and the board may still hold it');
  assert.equal(holdsUpload('BB', FW), false, 'another board: no');
  const other = FW.slice();
  other[other.length - 1] ^= 0xff;
  assert.equal(holdsUpload('AA', other), false, 'another image: no');
  assert.equal(holdsUpload(null, FW), false, 'no board: no');
  assert.equal(heldUploads.has('AA'), true, 'asking does not use it up');

  const second = await upload(b, 0);
  assert.equal(second.out?.ok, true, String(second.out?.error ?? second.err));
  assert.ok(second.logs.some((m) => m.includes('trying to continue it')), 'and says so');
  assert.equal(b.starts, 1);
  assert.equal(b.resumes, 1);
  assert.equal(heldUploads.size(), 0, 'used once, then forgotten');
});

test('upload again, but the board let go: one refused RESUME, then START', async () => {
  heldUploads.clear();
  const b = new Board(FW, { drops: [60_000], forgetOnDrop: true, refuseAfterDrop: 1 });
  const first = await upload(b, 0);
  assert.ok(first.err || (first.out && !first.out.ok));
  // forgetOnDrop: the board let go, but it said READY with a buffer, so the
  // app still remembers - it cannot know until it asks.
  assert.equal(holdsUpload('AA', FW), true);
  const second = await upload(b, 0);
  assert.equal(second.out?.ok, true, String(second.out?.error ?? second.err));
  assert.equal(b.starts, 2);
  assert.equal(b.refused, 1);
});

test('old firmware: nothing remembered to continue', async () => {
  heldUploads.clear();
  const b = new Board(FW, { newFw: false, drops: [60_000] });
  const r = await upload(b, 0);
  assert.ok(r.err || (r.out && !r.out.ok), 'no RESUME, so no extra go either');
  assert.equal(heldUploads.size(), 0);
});

test('a held upload expires, and forgetHeld drops it', async () => {
  heldUploads.clear();
  const b = new Board(FW, { drops: [60_000], refuseAfterDrop: 1 });
  await upload(b, 0);
  assert.equal(holdsUpload('AA', FW), true);
  heldUploads.age('AA', HELD_GUESS_MS + 1);
  assert.equal(holdsUpload('AA', FW), false, 'too long ago');
  forgetHeld('AA');
  assert.equal(heldUploads.has('AA'), false);
  forgetHeld('AA');
  forgetHeld(null);
  forgetHeld(undefined);
});

// ------------------------------------------------------------- probation

/** Attempts that end as scripted, like probation_check.py's fake upload_once. */
async function scripted(script: string[], retries = 0, cancelled?: () => boolean) {
  let calls = 0;
  let waited = 0;
  let out: UploadStep | null = null;
  let err: unknown = null;
  try {
    out = await uploadWithRetries(
      async (_n, state) => {
        calls += 1;
        const step = script[Math.min(calls, script.length) - 1];
        state.committed = 0;
        if (step === 'ok') return { ok: true };
        if (step === 'p') {
          state.aborted = true;
          state.probationMs = 20000;
          return {
            ok: false,
            deviceCode: 0x16,
            error: 'The board is still checking its new firmware (device code 0x16)',
          };
        }
        if (step === 'e3') {
          state.aborted = true;
          return {
            ok: false,
            deviceCode: 0x03,
            error: 'Could not erase the target slot (device code 0x03)',
          };
        }
        throw new Error('BleError: Device was disconnected');
      },
      {
        id: 'P',
        firmware: FW,
        retries,
        delayMs: 0,
        cancelled,
        sleep: async (ms) => {
          waited += ms;
        },
      }
    );
  } catch (e) {
    err = e;
  }
  return { out, err, calls, waited };
}

test('0x16 with retries=0: waits what the board asked (+1 s), then done', async () => {
  const r = await scripted(['p', 'ok']);
  assert.equal(r.out?.ok, true);
  assert.equal(r.calls, 2);
  assert.equal(r.waited, 21000);
});

test('0x16 every time: two waits, then gives up and says why', async () => {
  const r = await scripted(['p', 'p', 'p', 'ok']);
  assert.equal(r.out?.ok, false);
  assert.equal(r.calls, 3);
  assert.equal(r.waited, 42000);
  assert.match(r.out?.error ?? '', /0x16/);
});

test('old firmware 0x03: one 31 s wait, then done', async () => {
  const r = await scripted(['e3', 'ok']);
  assert.equal(r.out?.ok, true);
  assert.equal(r.calls, 2);
  assert.equal(r.waited, OLD_PROBATION_WAIT_MS);
});

test('0x03 twice: final after one wait, retries or not', async () => {
  const r = await scripted(['e3', 'e3', 'ok'], 2);
  assert.equal(r.out?.ok, false);
  assert.equal(r.calls, 2);
});

test('plain drops: no probation wait', async () => {
  const r = await scripted(['drop', 'drop', 'ok'], 2);
  assert.equal(r.out?.ok, true);
  assert.equal(r.waited, 0);
});

test('cancel during a probation wait ends it', async () => {
  let ticks = 0;
  const r = await scripted(['p', 'ok'], 0, () => ++ticks > 3);
  assert.equal(r.out?.cancelled, true);
  assert.equal(r.calls, 1);
});

test('a real 0x16 from START reaches the loop with its wait', async () => {
  heldUploads.clear();
  const b = new Board(FW);
  b.probation = { times: 1, ms: 21000 };
  const r = await upload(b, 0);
  assert.equal(r.out?.ok, true, String(r.out?.error ?? r.err));
  assert.equal(r.waited, 22000);
  assert.equal(b.starts, 2);
  assert.ok(r.logs.some((m) => /0x16\); it takes an upload again in 21 s/.test(m)), r.logs.join('\n'));
});
