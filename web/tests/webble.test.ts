/**
 * The Web Bluetooth link against a board with Bluetooth settings only.
 *
 * Firmware built with ESP32-Tools 1.6.0's OTA_SETTINGS_ONLY has the service
 * with STAT, WIFI and CFG, and no CTRL or DATA. The link used to ask for all
 * three of CTRL, DATA and STAT before it would connect, so such a board could
 * not even have its settings changed from the browser. A fake GATT server
 * stands in for both kinds of board; node has EventTarget, which is all the
 * link needs of the DOM.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CFG_UUID,
  CTRL_UUID,
  DATA_UUID,
  NO_OTA,
  STAT_UUID,
  SVC_UUID,
  WIFI_UUID,
} from '../../src/ota/protocol';
import { type BluetoothDeviceLike, WebBoardLink } from '../src/transport/webble';

function fakeBoard(uuids: string[]) {
  const writes: Array<{ uuid: string; bytes: number[] }> = [];
  const chars = new Map(
    uuids.map((uuid) => {
      const c = Object.assign(new EventTarget(), {
        uuid,
        value: undefined as DataView | undefined,
        async writeValueWithResponse(v: ArrayBufferView) {
          writes.push({ uuid, bytes: [...new Uint8Array(v.buffer, v.byteOffset, v.byteLength)] });
        },
        async writeValueWithoutResponse(v: ArrayBufferView) {
          writes.push({ uuid, bytes: [...new Uint8Array(v.buffer, v.byteOffset, v.byteLength)] });
        },
        async readValue() {
          return new DataView(new Uint8Array([0x00, 0x00]).buffer);
        },
        async startNotifications() {
          return c;
        },
        async stopNotifications() {
          return c;
        },
      });
      return [uuid, c] as const;
    })
  );
  const service = {
    async getCharacteristic(uuid: string) {
      const c = chars.get(uuid);
      if (!c) {
        // What Chrome rejects with for a characteristic the service lacks.
        throw Object.assign(new Error('No Characteristics matching UUID ' + uuid + ' found in Service.'),
          { name: 'NotFoundError' });
      }
      return c;
    },
  };
  const server = {
    connected: true,
    async connect() {
      return server;
    },
    disconnect() {
      server.connected = false;
    },
    async getPrimaryService(uuid: string) {
      if (uuid !== SVC_UUID) throw Object.assign(new Error('no service'), { name: 'NotFoundError' });
      return service;
    },
  };
  const device = Object.assign(new EventTarget(), {
    id: 'fake', name: 'ESP32C3-WIFI', gatt: server,
  }) as unknown as BluetoothDeviceLike;
  return { device, writes };
}

const SETTINGS_ONLY = [STAT_UUID, WIFI_UUID, CFG_UUID];
const WITH_OTA = [CTRL_UUID, DATA_UUID, ...SETTINGS_ONLY];

test('a board with Bluetooth settings only still connects, for its settings', async () => {
  const { device, writes } = fakeBoard(SETTINGS_ONLY);
  const link = await WebBoardLink.connect(device, () => {});
  assert.equal(link.hasOtaService, false, 'and says it has no OTA service');
  await link.readCfg();
  await link.writeCfg(new Uint8Array([0x01, 0x00]));
  assert.deepEqual(writes.map((w) => w.uuid), [CFG_UUID], 'the settings write lands');
  await assert.rejects(link.writeCtrl(new Uint8Array([0x01])), { message: NO_OTA },
    'an image has nowhere to go, and says why');
  await assert.rejects(link.writeData(new Uint8Array(4), false), { message: NO_OTA });
  await link.close();
});

test('an OTA board is unchanged', async () => {
  const { device, writes } = fakeBoard(WITH_OTA);
  const link = await WebBoardLink.connect(device, () => {});
  assert.equal(link.hasOtaService, true);
  await link.writeCtrl(new Uint8Array([0x04]));
  assert.deepEqual(writes.map((w) => w.uuid), [CTRL_UUID]);
  await link.close();
});

test('a board without STAT is still not a board', async () => {
  const { device } = fakeBoard([CTRL_UUID, DATA_UUID, CFG_UUID]);
  await assert.rejects(WebBoardLink.connect(device, () => {}), { name: 'NotFoundError' });
});
