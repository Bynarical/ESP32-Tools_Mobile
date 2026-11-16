/**
 * The live board list, in words: what each row says, what is worth a log
 * line, which board is present, and when a lone board may be picked for you.
 *
 * Ported from the ESP32 Tools 1.5.0 renderer (`targets.js`, `events.js`,
 * `state.js`), which WiFi Setup 2.3.0 follows too; 1.6.0 added the board with
 * Bluetooth settings only (its `settingsOnlyBoard()`, `isSettingsOnly()` here). Pure, so the rules that
 * decide what a person is told are tested beside the protocol.
 */
import { describeFirmware, settingsOnlyHost } from './endpoint';
import type { WatchState, WifiReport } from './watch';

/** Not heard for this long: shown as gone quiet. */
export const QUIET_MS = 15_000;
/** And after this, dropped from the list unless it is the selected board. */
export const GONE_MS = 60_000;
/**
 * How long the watch listens before a lone board counts as the only one.
 * Boards are heard one by one, so the first to be heard is always "the only
 * board" for a moment; picking it then would pick at random on a bench of
 * four. Measured on the desktop: a board advertising at the default interval
 * is first heard 0.9-1.9 s after the scanner starts.
 */
export const FIRST_LISTEN_MS = 3_500;

/** What is known about one board's network side. */
export interface WifiCaps {
  supported?: boolean;
  status?: string | null;
  host?: string | null;
  port?: number | null;
  /** Checked from this phone: answering, not answering, or not yet (null). */
  verified?: boolean | null;
  reason?: string;
  api?: 'ping' | 'ota-only';
  project?: string | null;
  version?: string | null;
  latencyMs?: number;
  /** When this phone last got a verdict on the address (ms). */
  checkedAt?: number;
  /** The last Bluetooth read failed; the rest is what was known before. */
  readError?: string;
}

/** A board on the list, as the scan last heard it. */
export interface ListedBoard {
  id: string;
  name: string;
  rssi: number | null;
  match: boolean;
  /** When the watch last announced it (ms). */
  seenAt: number;
}

export type LogLevel = 'info' | 'warn' | 'error';

const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** The status without an adopt-mode trace after it. */
const bare = (status: string | null | undefined): string => (status ?? '').split('|')[0];

/** Fold one report from the watch into what is known about that board. */
export function applyReport(
  prev: WifiCaps | undefined,
  r: WifiReport,
  now: number
): WifiCaps {
  const was = prev ?? {};
  // One failed read says nothing about the network; keep what is known.
  if (r.readError !== undefined) return { ...was, readError: r.readError };
  if (r.supported === false) return { supported: false };
  if (!r.host) return { supported: true, status: r.status ?? null };

  const same = was.host === r.host && was.port === r.port;
  const facts = defined({
    api: r.api, project: r.project, version: r.version, latencyMs: r.latencyMs,
  });
  const next: WifiCaps = {
    ...(same ? was : {}),
    ...facts,
    supported: true,
    status: r.status ?? null,
    host: r.host,
    port: r.port ?? null,
    verified: r.verified ?? null,
  };
  delete next.readError;
  if (r.verified === true) delete next.reason;
  if (r.verified === false && r.reason !== undefined) next.reason = r.reason;
  if (r.verified === true || r.verified === false) next.checkedAt = now;
  return next;
}

/** The board's network side in a few words, for the line under its name. */
export function networkLine(
  caps: WifiCaps | undefined,
  live: boolean
): { text: string; ip: boolean } {
  const c = caps ?? {};
  if (c.supported === false) {
    return { text: 'no Wi-Fi (needs USB re-provision)', ip: false };
  }
  // On its network, and nothing at the address for this phone to check.
  const settingsAt = settingsOnlyHost(c.status);
  if (settingsAt) return { text: `${settingsAt} · Bluetooth settings only`, ip: true };
  if (c.host) {
    const at = `${c.host}:${c.port}`;
    if (c.verified === false) return { text: `${at} · not reachable from this phone`, ip: true };
    if (c.verified) {
      const fw = describeFirmware(c);
      return { text: fw ? `${at} · ${fw}` : at, ip: true };
    }
    return { text: `${at} · checking from this phone…`, ip: true };
  }
  const status = bare(c.status);
  if (status.startsWith('connecting:')) {
    return { text: `joining "${status.slice(11)}" - no IP yet`, ip: false };
  }
  if (status === 'adopting') return { text: 'waiting for its firmware to start Wi-Fi', ip: false };
  if (status === 'failed:host-softap') return { text: 'serving its own access point', ip: false };
  if (status.startsWith('failed:')) return { text: `Wi-Fi failed (${status.slice(7)})`, ip: false };
  if (status === 'off') return { text: 'no Wi-Fi set - Bluetooth only', ip: false };
  if (c.readError) return { text: 'Wi-Fi status not read yet', ip: false };
  return { text: live ? 'asking for its IP…' : '', ip: false };
}

/** 14:02:07, in the phone's own time zone. */
export function clock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

/**
 * A board that runs Bluetooth settings only (ESP32-Tools 1.6.0): its Wi-Fi
 * status is "ready:<ip>:0". Name and Wi-Fi change over BLE; it has no OTA
 * service, so an upload to it can only fail.
 */
export const isSettingsOnly = (c: WifiCaps | undefined): boolean =>
  settingsOnlyHost(c?.status) !== null;

/**
 * The selected board's last check from this phone, for under its row: when,
 * and - when nothing answered - what happened instead. The desktop's Target
 * card says the same about the PC. A board with Bluetooth settings only has
 * no check to report, so it gets what the desktop's row tooltip says instead:
 * what it takes, and how.
 */
export function checkedLine(c: WifiCaps | undefined): string | null {
  if (isSettingsOnly(c)) {
    return 'Bluetooth settings only: name and Wi-Fi change over BLE ("Change ' +
      'settings over BLE"), firmware goes over USB';
  }
  if (!c?.host || c.checkedAt === undefined) return null;
  const at = `checked ${clock(c.checkedAt)}`;
  if (c.verified === false) {
    return `${c.reason ? `${c.reason} · ` : ''}${at}. The phone has to be on the ` +
      "board's network to reach it; Bluetooth works either way.";
  }
  return c.latencyMs !== undefined ? `${at} · answered in ${c.latencyMs} ms` : at;
}

/** "12 s" / "3 min", for how long a board has been quiet. */
export function ago(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`;
}

export const isPresent = (b: ListedBoard, now: number): boolean => now - b.seenAt < QUIET_MS;

/** A row is shown while its board is in range, or recently was, or is picked. */
export const isListed = (b: ListedBoard, now: number, selected: string | null): boolean =>
  b.match && (b.id === selected || now - b.seenAt < GONE_MS);

/**
 * The line under a board's name. One identifier leads: the IP address when
 * there is one, else the network state with the Bluetooth id after it, so two
 * boards with the same name and no network can still be told apart.
 */
export function rowSubtitle(
  b: ListedBoard,
  caps: WifiCaps | undefined,
  live: boolean,
  now: number
): { text: string; quiet: boolean } {
  const net = networkLine(caps, live);
  let text = net.ip || !net.text ? net.text || b.id : `${net.text} · ${b.id}`;
  const quiet = !isPresent(b, now);
  if (quiet) text = `not heard for ${ago(now - b.seenAt)} · ${text}`;
  return { text, quiet };
}

/** The line beside Refresh: what the watch is doing. */
export function watchLine(state: WatchState | null, inRange: number): string {
  const boards = `${inRange} board${inRange === 1 ? '' : 's'}`;
  if (state === 'on') return inRange ? `live · ${boards} in range` : 'live · looking…';
  if (state === 'paused') return 'paused while the radio is busy';
  if (state === 'error') return 'Bluetooth unavailable';
  return '';
}

/**
 * The board to pick for the user, or null: the only board in range, once the
 * watch has listened long enough for "only" to mean something. Never replaces
 * a selection - a pick made here is a default, and a tap always wins.
 */
export function lonePick(
  boards: ListedBoard[],
  now: number,
  listenedMs: number,
  selected: string | null
): string | null {
  if (selected || listenedMs < FIRST_LISTEN_MS) return null;
  const present = boards.filter((b) => b.match && isPresent(b, now));
  return present.length === 1 ? present[0].id : null;
}

/** What a board said about its Wi-Fi, in the log's words. */
function statusNews(who: string, status: string | null | undefined): [string, LogLevel] {
  const s = bare(status);
  const settingsAt = settingsOnlyHost(s);
  if (settingsAt) {
    return [`${who} is on its network at ${settingsAt} - Bluetooth settings only, ` +
      'no OTA service', 'info'];
  }
  if (s.startsWith('connecting:')) return [`${who} is joining "${s.slice(11)}" - no IP address yet`, 'info'];
  if (s === 'adopting') return [`${who} is waiting for its firmware to start Wi-Fi`, 'info'];
  if (s === 'off') return [`${who} has no Wi-Fi network set - Bluetooth only`, 'info'];
  if (s === 'failed:host-softap') return [`${who} fell back to its own access point`, 'warn'];
  if (s.startsWith('failed:')) return [`${who} could not join its network (${s})`, 'warn'];
  return [`${who} reports Wi-Fi status "${s}"`, 'info'];
}

/**
 * The log line a report deserves, if any.
 *
 * The watch reports every board every few seconds, and the log must not.
 * Each board's last state is kept as a short key by the caller, and a line is
 * written only when the key changes - a board that joins its network, moves,
 * or stops answering is news; the same answer again is not. The key carries
 * the verdict as well as the address, so a board that stops answering where
 * it was is news as much as one that moved. `was` is the address last logged.
 */
export function newsFor(
  who: string,
  r: WifiReport,
  was: string | undefined
): { key: string; text: string; level: LogLevel; where?: string } | null {
  if (r.readError !== undefined) return null;
  if (r.supported === false) {
    return {
      key: 'unsupported',
      text:
        `${who}: its firmware predates Wi-Fi OTA - Bluetooth only until it is ` +
        're-provisioned over USB',
      level: 'warn',
    };
  }
  if (!r.host) {
    const [text, level] = statusNews(who, r.status);
    return { key: `status:${bare(r.status)}`, text, level };
  }
  if (r.verified == null) return null; // reported; the verdict follows shortly
  const where = `${r.host}:${r.port}`;
  const moved = was && was !== where ? ` (was ${was})` : '';
  const key = `at:${where}:${r.verified === true}`;
  if (r.verified) {
    const fw = describeFirmware(r);
    return {
      key,
      where,
      level: 'info',
      text: `${who} is at ${where}${moved} - OTA service answering from this phone` +
        (fw ? `, ${fw}` : ''),
    };
  }
  return {
    key,
    where,
    level: 'warn',
    text: `${who} is at ${where}${moved}, but this phone gets no answer there` +
      (r.reason ? ` (${r.reason})` : ''),
  };
}
