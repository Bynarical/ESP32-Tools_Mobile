/**
 * The board's network side: what its WIFI status means, and what a check of
 * the address it gives finds.
 *
 * The probe runs against real HTTP servers on this machine, one per kind of
 * firmware the desktop's probe is written to tell apart: the OTA service with
 * /ping, an older one with only POST /ota, and a project's own web server that
 * answers every path with a page. Telling the last one from a board is the
 * point - it is what keeps an image off someone else's server.
 */
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import {
  describeFirmware,
  parseWifiStatus,
  probeEndpoint,
  settingsOnlyHost,
  stillComingUp,
} from '../src/ota/endpoint';

test('ready:<ip>:<port> is an address, and nothing else is', () => {
  assert.deepEqual(parseWifiStatus('ready:192.168.0.127:80'), { host: '192.168.0.127', port: 80 });
  assert.deepEqual(parseWifiStatus('ready:10.69.182.95:8080'), { host: '10.69.182.95', port: 8080 });
  assert.deepEqual(parseWifiStatus('ready:10.0.0.9:8080|i0@3'), { host: '10.0.0.9', port: 8080 },
    'an adopt-mode trace after the port does not cost the address');
  for (const s of ['', 'off', 'adopting', 'connecting:Home', 'failed:host-no-wifi',
    'ready:192.168.0.127', 'ready:192.168.0.127:http', null, undefined]) {
    assert.equal(parseWifiStatus(s), null, String(s));
  }
});

test('ready:<ip>:0 is a board with Bluetooth settings only, not an address to ask', () => {
  // ESP32-Tools 1.6.0: OTA_SETTINGS_ONLY firmware, on its network, serving nothing.
  assert.equal(parseWifiStatus('ready:192.168.0.140:0'), null, 'port 0 is no endpoint');
  assert.equal(parseWifiStatus('ready:192.168.0.140:0|n1'), null, 'trace or not');
  assert.equal(settingsOnlyHost('ready:192.168.0.140:0'), '192.168.0.140',
    'but the address is still read');
  assert.equal(settingsOnlyHost('ready:192.168.0.140:0|n1'), '192.168.0.140');
  for (const s of ['ready:192.168.0.127:80', 'ready:10.0.0.9:8080', 'ready:10.0.0.9:00',
    'connecting:Home', 'off', '', null, undefined]) {
    assert.equal(settingsOnlyHost(s), null, `an OTA board or no address is not one: ${s}`);
  }
});

test('joining and adopting are on the way up; the rest are not', () => {
  assert.ok(stillComingUp('connecting:Home'));
  assert.ok(stillComingUp('adopting'));
  for (const s of ['off', 'failed:no-assoc', 'ready:1.2.3.4:80', '', null]) {
    assert.ok(!stillComingUp(s), String(s));
  }
});

test('firmware is named from what /ping said, or not at all', () => {
  assert.equal(describeFirmware({ project: 'ble_ota_c3', version: 'v1.0.7' }), 'ble_ota_c3 v1.0.7');
  assert.equal(describeFirmware({ project: null, version: 'v2' }), 'firmware v2');
  assert.equal(describeFirmware({}), null);
});

// ------------------------------------------------------------ the probe
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const servers: Server[] = [];
const ports: Record<string, number> = {};

function serve(name: string, handler: Handler): Promise<void> {
  const server = createServer(handler);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      ports[name] = (server.address() as AddressInfo).port;
      resolve();
    });
  });
}

/** The firmware's /ota refuses a POST that announces no length with 400. */
function otaHandler(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method === 'POST' && req.url === '/ota') {
    res.statusCode = Number(req.headers['content-length'] ?? 0) > 0 ? 200 : 400;
    res.end('bad length');
    return true;
  }
  return false;
}

before(async () => {
  await serve('board', (req, res) => {
    if (otaHandler(req, res)) return;
    if (req.url === '/ping') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, project: 'ble_ota_c3', version: 'v1.0.7' }));
      return;
    }
    res.statusCode = 404;
    res.end('Nothing matches the given URI');
  });
  await serve('old', (req, res) => {
    if (otaHandler(req, res)) return;
    res.statusCode = 404;
    res.end();
  });
  await serve('spa', (_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<html><body>{"ok": true} status ok</body></html>');
  });
  await serve('silent', () => {
    // Accepts the connection and never answers.
  });
});

after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

const noPause = async () => {};

test('the OTA service with /ping is reachable, and says who it is', async () => {
  const f = await probeEndpoint(fetch, '127.0.0.1', ports.board, 2_000, 2, noPause);
  assert.equal(f.reachable, true);
  assert.equal(f.api, 'ping');
  assert.equal(f.project, 'ble_ota_c3');
  assert.equal(f.version, 'v1.0.7');
  assert.equal(typeof f.latencyMs, 'number');
});

test('firmware from before /ping still counts, by its /ota', async () => {
  const f = await probeEndpoint(fetch, '127.0.0.1', ports.old, 2_000, 2, noPause);
  assert.equal(f.reachable, true);
  assert.equal(f.api, 'ota-only');
  assert.equal(f.project, undefined, 'nothing about itself is claimed');
});

test("a project's page server is named as that, not as a board", async () => {
  const f = await probeEndpoint(fetch, '127.0.0.1', ports.spa, 2_000, 2, noPause);
  assert.equal(f.reachable, false);
  assert.match(f.reason ?? '', /HTTP 200 .* not the OTA service/);
});

test('nothing listening is a refused connection, in words', async () => {
  // A port that was just freed: nothing is listening there now.
  const probe = createServer();
  const port = await new Promise<number>((resolve) =>
    probe.listen(0, '127.0.0.1', () => resolve((probe.address() as AddressInfo).port))
  );
  await new Promise((r) => probe.close(r));
  const f = await probeEndpoint(fetch, '127.0.0.1', port, 2_000, 2, noPause);
  assert.equal(f.reachable, false);
  assert.match(f.reason ?? '', /refused/);
});

test('an address that never answers times out, once per try', async () => {
  let pauses = 0;
  const t0 = Date.now();
  const f = await probeEndpoint(fetch, '127.0.0.1', ports.silent, 300, 2, async () => {
    pauses++;
  });
  assert.equal(f.reachable, false);
  assert.equal(f.reason, 'no answer within 0.3 s');
  assert.equal(pauses, 1, 'asked twice, with a pause between');
  assert.ok(Date.now() - t0 < 2_000, 'and it did not wait longer than it said');
});
