/**
 * Does the live board list ask the right board at the right time?
 *
 * The same checks as ESP32-Tools' `tools/watch-check.py`, which guards the
 * watch this is transcribed from. The schedule is pure bookkeeping, so its
 * policy is checked with a fake clock; the part that touches the radio is
 * checked with a fake one, for the property that matters most - an operation
 * that needs the radio gets it at once, not after a background read has
 * finished taking its time.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Found } from '../src/ota/endpoint';
import { SVC_UUID } from '../src/ota/protocol';
import {
  COMING_UP_EVERY_MS,
  HTTP_EVERY_FAILING_MS,
  HTTP_EVERY_MS,
  IDLE_RECHECK_MS,
  IN_RANGE_MS,
  READY_RECHECK_MS,
  ReadOutcome,
  Schedule,
  Watch,
  WatchEvent,
  WatchRadio,
} from '../src/ota/watch';

const A = '70:AF:09:23:C0:56';
const B = '10:20:BA:91:C3:A6';
const READY: ReadOutcome = { kind: 'status', value: 'ready:192.168.0.127:80' };
const status = (value: string): ReadOutcome => ({ kind: 'status', value });
const OK: Found = {
  host: '192.168.0.127', port: 80, reachable: true, api: 'ping',
  project: 'ble_ota_c3', version: 'v1.0.7', latencyMs: 12,
};
const MISS: Found = {
  host: '192.168.0.127', port: 80, reachable: false, reason: 'no answer within 2 s',
};

test('who gets asked over Bluetooth', () => {
  const s = new Schedule();
  assert.equal(s.nextRead(0), null, 'nothing heard, nothing to ask');
  assert.equal(s.heard(A, 0), true, 'a board heard for the first time is news');
  assert.equal(s.heard(A, 1_000), false, 'hearing it again is not');
  assert.equal(s.nextRead(1_000), A, 'a board just heard is asked straight away');
  assert.equal(s.nextRead(1_000 + IN_RANGE_MS + 100), null,
    'a board unheard for longer than IN_RANGE is not asked');
});

test('a board with an address', () => {
  const s = new Schedule();
  s.heard(A, 0);
  assert.equal(s.readDone(A, READY, 2_000), true, 'its first address counts as a move');
  const e = s.get(A)!;
  assert.deepEqual([e.host, e.port], ['192.168.0.127', 80], 'host and port are parsed');
  assert.deepEqual(s.httpDue(2_000), [{ id: A, host: '192.168.0.127', port: 80 }],
    'the address is due a ping at once');
  assert.equal(s.nextRead(2_100), null, 'and not asked again over BLE until pinged');
  assert.equal(s.httpDone(A, '192.168.0.127', 80, MISS, 3_000), false,
    'a first ping that fails is a verdict, not a maybe');
  assert.equal(s.httpDone(A, '192.168.0.127', 80, OK, 4_000), true, 'an answer turns it round');
  assert.equal(e.facts.project, 'ble_ota_c3', 'what the answer said is kept');
  s.readDone(A, READY, 5_000);
  assert.equal(s.readDone(A, READY, 5_000), false, 'the same address again is not a move');
  assert.equal(e.readNext, 5_000 + READY_RECHECK_MS,
    'an answering board is not asked over BLE for READY_RECHECK');
  assert.equal(e.httpNext, 4_000 + HTTP_EVERY_MS, 'but it is pinged every HTTP_EVERY');

  // One lost ping is not a lost board.
  assert.equal(s.httpDone(A, '192.168.0.127', 80, MISS, 10_000), true,
    'the first miss after answering keeps it answering');
  assert.equal(s.httpDone(A, '192.168.0.127', 80, MISS, 20_000), false,
    'the second one does not');
  assert.ok(e.readNext <= 20_000, 'and it is asked over BLE at once, in case it moved');
  assert.equal(e.httpNext, 20_000 + HTTP_EVERY_FAILING_MS, 'a failing address is pinged less often');

  // A board that moved.
  s.heard(A, 21_000);
  assert.equal(s.readDone(A, status('ready:192.168.0.131:80'), 21_000), true,
    'a new address is a move');
  assert.ok(e.httpOk === null && Object.keys(e.facts).length === 0, 'its verdict starts over');
  assert.equal(s.httpDone(A, '192.168.0.127', 80, OK, 22_000), null,
    'a ping of the old address that lands late is ignored');
  assert.equal(e.httpOk, null, 'and did not mark the new one answering');
  assert.equal(s.readDone(A, status('ready:192.168.0.131:80|i0@3'), 23_000), false,
    'the adopt-mode trace after the port is ignored');
});

test('boards without an address yet', () => {
  const s = new Schedule();
  s.heard(B, 0);
  s.readDone(B, status('connecting:Home'), 0);
  assert.equal(s.get(B)!.readNext, COMING_UP_EVERY_MS, 'joining: asked again soon');
  s.readDone(B, status('adopting'), 5_000);
  assert.equal(s.get(B)!.readNext, 5_000 + COMING_UP_EVERY_MS, 'adopting counts as coming up');
  s.readDone(B, status('off'), 10_000);
  assert.equal(s.get(B)!.readNext, 10_000 + IDLE_RECHECK_MS, 'no network set: asked rarely');
  assert.deepEqual(s.httpDue(100_000), [], 'and there is nothing to ping');
  s.readDone(B, READY, 40_000);
  assert.equal(s.readDone(B, status('failed:no-assoc'), 41_000), true,
    'an address that goes away is a change');
  assert.equal(s.get(B)!.httpNext, null, 'and it is not pinged any more');
});

const SET_ONLY = status('ready:192.168.0.140:0');

test('a board that runs Bluetooth settings only', () => {
  const s = new Schedule();
  s.heard(B, 0);
  s.readDone(B, SET_ONLY, 0);
  assert.equal(s.get(B)!.host, null, 'its address is no endpoint');
  assert.deepEqual(s.httpDue(100_000), [], 'there is nothing at it to ping');
  assert.equal(s.get(B)!.readNext, IDLE_RECHECK_MS, 'and it is asked again in IDLE_RECHECK');

  const t = new Schedule();
  t.heard(B, 0);
  t.readDone(B, READY, 0);
  assert.equal(t.readDone(B, SET_ONLY, 1_000), true,
    'an OTA board reflashed with settings only is a change');
  assert.deepEqual(t.httpDue(100_000), [], 'and is not pinged any more');
});

test('reads that fail, and firmware that cannot answer', () => {
  const s = new Schedule();
  s.heard(A, 0);
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    s.readDone(A, { kind: 'error', reason: 'timed out' }, 0);
    waits.push(s.get(A)!.readNext);
  }
  assert.deepEqual(waits, [10_000, 20_000, 40_000, 60_000, 60_000, 60_000],
    'failed reads back off, capped');
  s.readDone(A, status('off'), 0);
  assert.equal(s.get(A)!.readFails, 0, 'a good read resets the backoff');
  s.readDone(A, { kind: 'unsupported' }, 0);
  s.heard(A, 1_000_000);
  assert.equal(s.nextRead(1_000_000), null,
    'firmware without Wi-Fi OTA is never asked again, even in range');
  s.poke(A, 1_001_000);
  assert.equal(s.nextRead(1_001_000), A, 'until an operation pokes it (it may have new firmware)');
});

test('after an operation', () => {
  const s = new Schedule();
  s.heard(A, 0);
  s.readDone(A, READY, 0);
  s.httpDone(A, '192.168.0.127', 80, OK, 0);
  s.poke(A, 10_000);
  s.heard(A, 10_000);
  assert.equal(s.nextRead(9_000), null, 'a poked board is not asked before its settle time');
  assert.equal(s.nextRead(10_000), A, 'it is asked at the settle time');
  assert.deepEqual(s.httpDue(9_000), [], 'it is not pinged mid-reboot');
  s.pokeAll(12_000);
  assert.notDeepEqual(s.httpDue(12_000), [], 'Refresh makes every address due a ping now');
});

// ------------------------------------------------------------ the radio
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A radio that records what it was asked, with a read that takes 10 s. */
function fakeRadio() {
  const r = {
    starts: 0,
    stops: 0,
    readsStarted: 0,
    readsCancelled: 0,
    probes: [] as string[],
    advertise: (_id: string) => {},
    failNextStart: null as string | null,
  };
  const radio: WatchRadio = {
    async startScan(onAdvert) {
      if (r.failNextStart) {
        const why = r.failNextStart;
        r.failNextStart = null;
        throw new Error(why);
      }
      r.starts++;
      r.advertise = (id) =>
        onAdvert({ id, localName: 'TelecTree_Test', serviceUUIDs: [SVC_UUID], rssi: -48 });
    },
    async stopScan() {
      r.stops++;
    },
    readWifi() {
      r.readsStarted++;
      let finish: (o: ReadOutcome) => void = () => {};
      const result = new Promise<ReadOutcome>((resolve) => {
        finish = resolve;
      });
      const timer = setTimeout(() => finish(READY), 10_000);
      return {
        result,
        cancel: async () => {
          r.readsCancelled++;
          clearTimeout(timer);
          finish({ kind: 'error', reason: 'cancelled' });
        },
      };
    },
    async probe(host, port) {
      r.probes.push(`${host}:${port}`);
      return { ...OK, host, port };
    },
  };
  return { r, radio };
}

test('the radio is handed over at once', async () => {
  const { r, radio } = fakeRadio();
  const events: WatchEvent[] = [];
  const w = new Watch(radio, (ev) => events.push(ev), { tickMs: 50 });
  w.start('ESP32C3-OTA');
  await sleep(100);
  assert.equal(r.starts, 1, 'the scanner starts');
  assert.equal(w.state, 'on');
  r.advertise(A);
  await sleep(150);
  assert.ok(events.some((ev) => ev.type === 'device' && ev.rec.id === A && ev.rec.match),
    'a board heard is announced');
  assert.equal(r.readsStarted, 1, 'and its read starts without waiting');

  const t0 = Date.now();
  let starts = 0;
  await w.exclusive(
    async () => {
      const took = Date.now() - t0;
      assert.ok(took < 1_000, `an operation gets the radio at once, not after the read (${took} ms)`);
      assert.equal(r.readsCancelled, 1, 'the read in flight was abandoned');
      assert.ok(r.stops >= 1, 'the scanner was stopped');
      assert.equal(w.state, 'paused', 'the watch says it is paused');
      starts = r.starts;
      await sleep(400);
      assert.equal(r.starts, starts, 'nothing restarts while the operation runs');
      assert.equal(r.readsStarted, 1, 'and nothing is read');
    },
    { id: A, settleMs: 5_000 }
  );
  await sleep(150);
  assert.equal(r.starts, starts + 1, 'afterwards the scanner listens again');
  assert.equal(w.state, 'on');
  assert.equal(r.readsStarted, 1, 'and the board waits out its settle time before a read');
  await w.stop();
  // Read through a function: assert.equal above narrowed w.state to 'on'.
  const state = (x: Watch) => x.state;
  assert.ok(!w.on && state(w) === 'off', 'stopping leaves nothing running');
});

test('an address is reported, then checked from here', async () => {
  const { r, radio } = fakeRadio();
  radio.readWifi = () => ({
    result: Promise.resolve(READY),
    cancel: async () => {},
  });
  const reports: WatchEvent[] = [];
  const w = new Watch(radio, (ev) => ev.type === 'wifi' && reports.push(ev), { tickMs: 50 });
  w.start(null);
  await sleep(80);
  r.advertise(A);
  await sleep(150);
  await w.stop();
  const wifi = reports.flatMap((ev) => (ev.type === 'wifi' ? [ev.report] : []));
  assert.equal(wifi[0].verified, null, 'shown at once, marked not yet checked');
  assert.equal(wifi[0].host, '192.168.0.127');
  assert.deepEqual(r.probes.slice(0, 1), ['192.168.0.127:80'], 'then pinged');
  assert.equal(wifi[1].verified, true, 'and the verdict follows');
  assert.equal(wifi[1].project, 'ble_ota_c3', 'with what /ping said');
});

test('a settings-only board is reported with its status, and never probed', async () => {
  const { r, radio } = fakeRadio();
  radio.readWifi = () => ({
    result: Promise.resolve(SET_ONLY),
    cancel: async () => {},
  });
  const reports: WatchEvent[] = [];
  const w = new Watch(radio, (ev) => ev.type === 'wifi' && reports.push(ev), { tickMs: 50 });
  w.start(null);
  await sleep(80);
  r.advertise(A);
  await sleep(150);
  await w.stop();
  const wifi = reports.flatMap((ev) => (ev.type === 'wifi' ? [ev.report] : []));
  assert.equal(wifi.length, 1, 'one report');
  assert.equal(wifi[0].host, null, 'with no address to check');
  assert.equal(wifi[0].status, 'ready:192.168.0.140:0', 'and the status that has one');
  assert.deepEqual(r.probes, [], 'port 0 is never asked, nor port 80 for it');
});

test('a scanner that cannot start says so, and is not hammered', async () => {
  const { r, radio } = fakeRadio();
  r.failNextStart = 'Bluetooth is PoweredOff';
  const w = new Watch(radio, () => {}, { tickMs: 20 });
  w.start(null);
  await sleep(150);
  assert.equal(w.state, 'error');
  assert.equal(w.error, 'Bluetooth is PoweredOff');
  assert.equal(r.starts, 0, 'no retry inside ERROR_RETRY');
  await w.stop();
});

test('a quick stop and start leaves one loop, with the scanner running', async () => {
  const { r, radio } = fakeRadio();
  const w = new Watch(radio, () => {}, { tickMs: 20 });
  w.start(null);
  await sleep(60);
  const stopping = w.stop();
  w.start(null);
  await stopping;
  await sleep(80);
  assert.equal(w.on, true);
  assert.equal(w.state, 'on', 'the late stop did not switch the new watch off');
  const stopsBefore = r.stops;
  await w.stop();
  assert.equal(r.stops, stopsBefore + 1, 'and one stop stops it');
});
