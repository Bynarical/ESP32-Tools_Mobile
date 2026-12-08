/**
 * The parsing half of the Wi-Fi transport, with nothing network in it.
 *
 * Split out from `wifi.ts` so it can be tested in node beside the rest of the
 * pure modules: the strictness of `parsePing` is exactly the sort of thing
 * that looks right and is quietly wrong, and it is the check that stops an
 * image being sent to someone else's web server.
 *
 * `parsePing` itself - ported from `_parse_ping` in ESP32-Tools'
 * `backend/otad/wifiota.py` - lives in `src/ota/endpoint.ts`, where the mobile
 * app's live board list uses it too; it is re-exported here so the web app
 * keeps one import for its transport.
 */
import { DEFAULT_PORT } from '../../../src/ota/endpoint';
import { PROBATION_DEFAULT_MS } from '../../../src/ota/protocol';

export { DEFAULT_PORT, OTA_PATH, PING_PATH, parsePing } from '../../../src/ota/endpoint';
export type { PingBody } from '../../../src/ota/endpoint';

/** How long the board may take to come back after an update. */
export const COMEBACK_TIMEOUT_MS = 45_000;
export const COMEBACK_POLL_MS = 1_500;
/** Give the HTTP server a moment after the first answer, as the daemon does. */
export const COMEBACK_SETTLE_MS = 2_000;
export const PROBE_TIMEOUT_MS = 2_500;

/** What the board says about itself: running slot, state, probation, heap. */
export const INFO_PATH = '/info';
/**
 * Longest a Wi-Fi upload waits for a board still checking new firmware: its
 * 30 s, plus slack for a slow commit. The daemon's PROBATION_WAIT_MAX_S.
 */
export const PROBATION_WAIT_MAX_MS = 45_000;

function infoObject(status: number, body: string): Record<string, unknown> | null {
  if (status !== 200) return null;
  try {
    const info: unknown = JSON.parse(body);
    return info && typeof info === 'object' && !Array.isArray(info)
      ? (info as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Milliseconds until a board that just got new firmware takes another, or null.
 *
 * Ported from `probation_left()` in ESP32-Tools' `wifiota.py`. The board runs
 * new firmware on probation and commits it only after it has run for a while;
 * until then POST /ota fails in a way that reads like a network fault. /info
 * says `"state":"pending"` for that time, and current firmware also how long
 * is left (`probation_ms`). null when /info does not answer or the board is
 * not on probation - the upload then goes ahead as it always did.
 */
export function infoProbationLeftMs(status: number, body: string): number | null {
  const info = infoObject(status, body);
  if (!info || info.state !== 'pending') return null;
  const ms = info.probation_ms;
  if (isNumber(ms)) return ms > 0 ? ms : null;
  const uptime = info.uptime;
  if (isNumber(uptime)) return Math.max(PROBATION_DEFAULT_MS - uptime * 1000, 1000);
  return PROBATION_DEFAULT_MS;
}

/**
 * Whether /info says the board is taking an image over Bluetooth right now.
 *
 * `ble_upload_running()` in `wifiota.py`. Bluetooth and Wi-Fi share one update
 * slot, and the board refuses a Wi-Fi upload meanwhile - in the middle of the
 * body, which reads like a dropped connection. Firmware from before this does
 * not say, and the upload goes ahead as it always did.
 */
export function infoSaysBleUpload(status: number, body: string): boolean {
  return infoObject(status, body)?.ble_upload === true;
}

/** A POST /ota refused because another upload has the slot. */
export const isBusyRefusal = (body: string): boolean => body.startsWith('busy');

/** "192.168.0.127" or "192.168.0.127:8080" -> a base URL. */
export function baseUrl(host: string, port: number = DEFAULT_PORT): string {
  const trimmed = host.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (/:\d+$/.test(trimmed)) return `http://${trimmed}`;
  return port === DEFAULT_PORT ? `http://${trimmed}` : `http://${trimmed}:${port}`;
}

/** Split whatever the user typed into a host and a port. */
export function splitHostPort(
  input: string,
  fallback: number = DEFAULT_PORT
): { host: string; port: number } {
  const trimmed = input.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const m = /^(.*):(\d+)$/.exec(trimmed);
  if (m) return { host: m[1], port: Number(m[2]) };
  return { host: trimmed, port: fallback };
}
