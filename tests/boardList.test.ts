/**
 * What the live list says, and when.
 *
 * Two halves: the advertisement rules that decide whether a device is a board
 * at all (from the desktop's bleota.py), and the words each row and log line
 * use (from its renderer). The log rule is the one that is easy to get wrong
 * in a way nobody notices until the log is a wall of repeats: a report is
 * news only when it differs from the last one about that board.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { advertRecord, worthReporting } from '../src/ota/advert';
import {
  FIRST_LISTEN_MS,
  GONE_MS,
  ListedBoard,
  QUIET_MS,
  WifiCaps,
  applyReport,
  checkedLine,
  isListed,
  isSettingsOnly,
  lonePick,
  networkLine,
  newsFor,
  rowSubtitle,
  watchLine,
} from '../src/ota/boardList';
import { SVC_UUID } from '../src/ota/protocol';

const ID = '70:AF:09:23:C0:56';

// ------------------------------------------------------- advertisements
test('the OTA service makes a board, whatever it is called', () => {
  const rec = advertRecord({ id: ID, localName: 'TelecTree_3', serviceUUIDs: [SVC_UUID.toUpperCase()] }, 'ESP32C3-OTA');
  assert.equal(rec.match, true);
  assert.equal(rec.name, 'TelecTree_3');
});

test('so does the name being looked for, without the service', () => {
  assert.equal(advertRecord({ id: ID, localName: 'ESP32C3-OTA' }, 'ESP32C3-OTA').match, true);
  assert.equal(advertRecord({ id: ID, localName: 'Headphones' }, 'ESP32C3-OTA').match, false);
  assert.equal(advertRecord({ id: ID, localName: '' }, '').match, false, 'an empty name matches nothing');
});

test('the packet name wins over the cached one', () => {
  assert.equal(advertRecord({ id: ID, localName: 'New', name: 'Old' }, null).name, 'New');
  assert.equal(advertRecord({ id: ID, name: 'Old' }, null).name, 'Old');
});

test('a packet that leaves things out keeps what the last one said', () => {
  const first = advertRecord({ id: ID, localName: 'TelecTree_3', serviceUUIDs: [SVC_UUID] }, null);
  const next = advertRecord({ id: ID, rssi: -60 }, null, first);
  assert.equal(next.name, 'TelecTree_3', 'the name survives a packet without one');
  assert.equal(next.match, true, 'and so does having shown the service');
});

test('RSSI jitter is not news; a real change, or the heartbeat, is', () => {
  const a = advertRecord({ id: ID, localName: 'B', serviceUUIDs: [SVC_UUID], rssi: -50 }, null);
  const b = advertRecord({ id: ID, localName: 'B', serviceUUIDs: [SVC_UUID], rssi: -54 }, null);
  const far = advertRecord({ id: ID, localName: 'B', serviceUUIDs: [SVC_UUID], rssi: -70 }, null);
  const renamed = advertRecord({ id: ID, localName: 'C', serviceUUIDs: [SVC_UUID], rssi: -50 }, null);
  assert.equal(worthReporting(null, a, 0, 0), true, 'first sight');
  assert.equal(worthReporting(a, b, 1_000, 0), false, '4 dB inside the interval');
  assert.equal(worthReporting(a, far, 1_000, 0), true, '20 dB');
  assert.equal(worthReporting(a, renamed, 1_000, 0), true, 'a new name');
  assert.equal(worthReporting(a, b, 4_000, 0, 4_000), true, 'the heartbeat');
});

// ----------------------------------------------------------------- rows
const board = (seenAt: number, over: Partial<ListedBoard> = {}): ListedBoard => ({
  id: ID, name: 'TelecTree_3', rssi: -50, match: true, seenAt, ...over,
});

test('each network state reads as itself', () => {
  const line = (c: WifiCaps | undefined, live = true) => networkLine(c, live).text;
  assert.equal(line({ supported: false }), 'no Wi-Fi (needs USB re-provision)');
  assert.equal(line({ supported: true, status: 'connecting:Home|i2@1' }), 'joining "Home" - no IP yet');
  assert.equal(line({ supported: true, status: 'adopting' }), 'waiting for its firmware to start Wi-Fi');
  assert.equal(line({ supported: true, status: 'failed:host-softap' }), 'serving its own access point');
  assert.equal(line({ supported: true, status: 'failed:no-assoc' }), 'Wi-Fi failed (no-assoc)');
  assert.equal(line({ supported: true, status: 'off' }), 'no Wi-Fi set - Bluetooth only');
  assert.equal(line({ host: '10.0.0.9', port: 80, verified: null }), '10.0.0.9:80 · checking from this phone…');
  assert.equal(line({ host: '10.0.0.9', port: 80, verified: false }), '10.0.0.9:80 · not reachable from this phone');
  assert.equal(line({ host: '10.0.0.9', port: 80, verified: true, project: 'ble_ota_c3', version: 'v1.0.7' }),
    '10.0.0.9:80 · ble_ota_c3 v1.0.7');
  assert.equal(line(undefined), 'asking for its IP…');
  assert.equal(line(undefined, false), '');
});

test('the address leads when there is one, the Bluetooth id otherwise', () => {
  const caps: WifiCaps = { host: '10.0.0.9', port: 80, verified: true };
  assert.equal(rowSubtitle(board(0), caps, true, 1_000).text, '10.0.0.9:80');
  assert.equal(rowSubtitle(board(0), { status: 'off' }, true, 1_000).text,
    `no Wi-Fi set - Bluetooth only · ${ID}`);
  assert.equal(rowSubtitle(board(0), undefined, false, 1_000).text, ID);
});

test('a board with Bluetooth settings only shows its address, and what it takes', () => {
  // ESP32-Tools 1.6.0's "Settings only": the watch reports the status with no
  // address to check, and the row reads like the desktop's.
  const caps = applyReport(undefined,
    { id: ID, supported: true, status: 'ready:192.168.0.140:0', host: null }, 1);
  assert.deepEqual(caps, { supported: true, status: 'ready:192.168.0.140:0' },
    'nothing to verify, so nothing is marked unchecked');
  assert.equal(isSettingsOnly(caps), true);
  assert.equal(isSettingsOnly({ host: '10.0.0.9', port: 80, status: 'ready:10.0.0.9:80' }), false,
    'an OTA board is not one');
  assert.deepEqual(networkLine(caps, true),
    { text: '192.168.0.140 · Bluetooth settings only', ip: true });
  assert.equal(rowSubtitle(board(0, { name: 'ESP32C3-WIFI' }), caps, true, 1_000).text,
    '192.168.0.140 · Bluetooth settings only', 'the address leads, without a port 0');
  assert.match(checkedLine(caps)!, /^Bluetooth settings only: .*Change settings over BLE.*over USB$/,
    'the selected row says how to change it, and that firmware goes by cable');
  const news = newsFor('ESP32C3-WIFI',
    { id: ID, supported: true, status: 'ready:192.168.0.140:0', host: null }, undefined)!;
  assert.equal(news.text,
    'ESP32C3-WIFI is on its network at 192.168.0.140 - Bluetooth settings only, no OTA service');
  assert.equal(news.level, 'info');
  assert.equal(news.key, 'status:ready:192.168.0.140:0', 'a new address is news again');
});

test('a board that goes quiet is greyed out, then dropped', () => {
  const b = board(0);
  const quiet = rowSubtitle(b, undefined, true, QUIET_MS + 2_000);
  assert.equal(quiet.quiet, true);
  assert.match(quiet.text, /^not heard for 17 s · /);
  assert.equal(isListed(b, GONE_MS - 1, null), true);
  assert.equal(isListed(b, GONE_MS + 1, null), false, 'gone');
  assert.equal(isListed(b, GONE_MS + 1, ID), true, 'unless it is the selected board');
  assert.equal(isListed(board(0, { match: false }), 0, null), false, 'not a board: never listed');
});

test('the selected board says when this phone last checked it', () => {
  const at = new Date(2026, 8, 28, 14, 2, 7).getTime();
  assert.equal(checkedLine(undefined), null);
  assert.equal(checkedLine({ host: '10.0.0.9', port: 80, verified: null }), null, 'not checked yet');
  assert.equal(checkedLine({ host: '10.0.0.9', port: 80, verified: true, checkedAt: at, latencyMs: 12 }),
    'checked 14:02:07 · answered in 12 ms');
  assert.match(checkedLine({ host: '10.0.0.9', port: 80, verified: false, checkedAt: at,
    reason: 'no answer within 2 s' })!, /^no answer within 2 s · checked 14:02:07\. The phone has to be/);
});

test('the status line', () => {
  assert.equal(watchLine('on', 0), 'live · looking…');
  assert.equal(watchLine('on', 1), 'live · 1 board in range');
  assert.equal(watchLine('on', 3), 'live · 3 boards in range');
  assert.equal(watchLine('paused', 3), 'paused while the radio is busy');
  assert.equal(watchLine('error', 0), 'Bluetooth unavailable');
});

test('a lone board is picked only once the watch has listened long enough', () => {
  const one = [board(1_000)];
  assert.equal(lonePick(one, 1_000, FIRST_LISTEN_MS - 1, null), null, 'too soon to call it lone');
  assert.equal(lonePick(one, 1_000, FIRST_LISTEN_MS, null), ID);
  assert.equal(lonePick([...one, board(1_000, { id: 'other' })], 1_000, 10_000, null), null,
    'two boards: nothing is picked for you');
  assert.equal(lonePick(one, 1_000, 10_000, 'mine'), null, 'a selection is never replaced');
  assert.equal(lonePick(one, 1_000 + QUIET_MS, 10_000, null), null, 'a quiet board is not in range');
});

// ------------------------------------------------------------ the facts
test('reports fold into what is known about a board', () => {
  let c = applyReport(undefined, { id: ID, supported: true, host: '10.0.0.9', port: 80, verified: null, status: 'ready:10.0.0.9:80' }, 1);
  assert.equal(c.verified, null);
  assert.equal(c.checkedAt, undefined, 'not checked yet');
  c = applyReport(c, { id: ID, supported: true, host: '10.0.0.9', port: 80, verified: true, project: 'ble_ota_c3' }, 2);
  assert.equal(c.verified, true);
  assert.equal(c.checkedAt, 2);
  c = applyReport(c, { id: ID, readError: 'timed out' }, 3);
  assert.equal(c.host, '10.0.0.9', 'one failed read keeps what is known');
  assert.equal(c.readError, 'timed out');
  c = applyReport(c, { id: ID, supported: true, host: '10.0.0.9', port: 80, verified: false, reason: 'no answer within 2 s' }, 4);
  assert.equal(c.project, 'ble_ota_c3', 'the same address keeps its facts');
  assert.equal(c.readError, undefined);
  assert.equal(c.reason, 'no answer within 2 s');
  c = applyReport(c, { id: ID, supported: true, host: '10.0.0.12', port: 80, verified: null }, 5);
  assert.equal(c.project, undefined, 'a new address starts over');
  c = applyReport(c, { id: ID, supported: true, status: 'connecting:Home', host: null }, 6);
  assert.deepEqual(c, { supported: true, status: 'connecting:Home' }, 'off the network: no address');
});

test('the log hears about a change, once', () => {
  const r = { id: ID, supported: true, host: '192.168.0.127', port: 80, verified: true, project: 'ble_ota_c3', version: 'v1.0.7' };
  const first = newsFor('TelecTree_3', r, undefined)!;
  assert.equal(first.text,
    'TelecTree_3 is at 192.168.0.127:80 - OTA service answering from this phone, ble_ota_c3 v1.0.7');
  assert.equal(newsFor('TelecTree_3', r, first.where)!.key, first.key, 'the same answer again: same key');
  const lost = newsFor('TelecTree_3', { ...r, verified: false, reason: 'no answer within 2 s' }, first.where)!;
  assert.notEqual(lost.key, first.key, 'stopping answering at the same address is news');
  assert.equal(lost.level, 'warn');
  const moved = newsFor('TelecTree_3', { ...r, host: '192.168.0.131' }, first.where)!;
  assert.match(moved.text, /\(was 192\.168\.0\.127:80\)/);
  assert.equal(newsFor('TelecTree_3', { ...r, verified: null }, first.where), null,
    'reported but not checked: the verdict is the news');
  assert.equal(newsFor('TelecTree_3', { id: ID, readError: 'timed out' }, undefined), null,
    'a failed read is not news');
  const joining = newsFor('TelecTree_3', { id: ID, supported: true, status: 'connecting:Home|i0@3', host: null }, undefined)!;
  assert.equal(joining.key, 'status:connecting:Home', 'the trace does not make every read news');
  assert.equal(joining.text, 'TelecTree_3 is joining "Home" - no IP address yet');
});
