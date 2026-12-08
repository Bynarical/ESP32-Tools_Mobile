/**
 * The ESP32-C3 BLE OTA wire protocol.
 *
 * Ported from the desktop app's backend (`backend/otad/protocol.py` and
 * `bleota.py` in ESP32-Tools), which is the reference implementation, and from
 * the `notify_error()` call sites in the firmware's `main/ble_ota_main.c`. Both
 * sides must agree byte for byte, so the opcodes and the error table are
 * transcribed rather than reinvented. Kept in step with ESP32-Tools 1.7.0
 * (RESUME after a lost link, the receive buffer in READY, probation).
 *
 * Deliberately free of React Native imports: everything here is testable in
 * plain node, which is the only way to check a protocol without a board.
 */
import { readU32LE, writeU32LE } from '../lib/bytes';

// The service the firmware advertises, and the five characteristics on it.
export const SVC_UUID = '0000ff00-8a3e-4b2c-9d1f-6e5a4c3b2a10';
export const CTRL_UUID = '0000ff01-8a3e-4b2c-9d1f-6e5a4c3b2a10';
export const DATA_UUID = '0000ff02-8a3e-4b2c-9d1f-6e5a4c3b2a10';
export const STAT_UUID = '0000ff03-8a3e-4b2c-9d1f-6e5a4c3b2a10';
export const WIFI_UUID = '0000ff04-8a3e-4b2c-9d1f-6e5a4c3b2a10';
export const CFG_UUID = '0000ff05-8a3e-4b2c-9d1f-6e5a4c3b2a10';

/** Default advertised name, overridable per board via the settings char. */
export const DEFAULT_DEVICE_NAME = 'ESP32C3-OTA';

// Control opcodes, written to CTRL with a response.
export const CMD_START = 0x01;
export const CMD_END = 0x03;
export const CMD_ABORT = 0x04;
/**
 * Continue a transfer the board held after its link was lost (firmware from
 * ESP32 Tools 1.7.0 on). Carries the same u32 size as START.
 */
export const CMD_RESUME = 0x05;

// Status events, notified on STAT.
export const EV_READY = 0x01;
export const EV_PROGRESS = 0x02;
export const EV_DONE = 0x03;
export const EV_CFG = 0x04;
export const EV_ERROR = 0xe0;

/**
 * Bytes allowed in flight before we wait for the device to confirm.
 *
 * Write-without-response means nothing acknowledges an individual packet, so
 * the sender meters itself against the committed-bytes notifications instead.
 * This must stay below the firmware's receive buffer (OTA_STREAM_BYTES) or the
 * device overruns and answers 0x21.
 */
export const DEFAULT_WINDOW = 16384;

export const READY_TIMEOUT_MS = 30_000;
export const DONE_TIMEOUT_MS = 25_000;
/** How long the device may go without confirming progress before we give up. */
export const STALL_TIMEOUT_MS = 15_000;
/**
 * How long to wait on a progress notification before reading STAT for the
 * count. The board drops a notify when it is short of buffers, and waiting for
 * one it already sent used to stall the upload for good.
 */
export const STAT_POLL_MS = 3_000;
/**
 * A board holds a transfer whose link was lost for a minute
 * (OTA_RESUME_GRACE_MS in the firmware); this is how long it gets to answer
 * RESUME.
 */
export const RESUME_TIMEOUT_MS = 10_000;
/**
 * START no sooner than this after the connection. The board tunes the link
 * (interval, packet length, 2M PHY) 1.5 s after it comes up, on the same task
 * that then sits in the erase for seconds: a START sent sooner left the whole
 * transfer on the untuned link at ~2 KB/s instead of ~40. Current firmware
 * tunes before erasing anyway; this is for the boards already out there.
 */
export const LINK_TUNE_WAIT_MS = 2_500;
/**
 * An upload that broke off on a lost link may still be held by the board for
 * a RESUME (it holds one for 60 s after it notices the loss). Uploading the
 * same image to the same board again within this long carries on from there;
 * a board that let go meanwhile says so at once (0x15) and the upload starts
 * over on the same link, so a guess that is too long costs one round trip.
 */
export const HELD_GUESS_MS = 120_000;
/** A lost link that still moved the image this far does not use up a retry... */
export const RESUME_PROGRESS_MIN = 4 * 1024;
/** ...up to this many times per upload. */
export const RESUME_EXTRA_MAX = 60;
/**
 * A board that got new firmware takes no other update until it has run it for
 * 30 s (ble_ota's rollback probation). Current firmware says so (0x16, with
 * the time left) and is waited for up to this many times; firmware from 1.6.1
 * and earlier says "could not erase" (0x03) instead, which gets one wait of
 * OLD_PROBATION_WAIT_MS and one more try before it counts as final.
 */
export const PROBATION_WAITS_MAX = 2;
export const OLD_PROBATION_WAIT_MS = 31_000;
/** What 0x16 means when it comes without the time left. */
export const PROBATION_DEFAULT_MS = 30_000;

/**
 * How long a connection may take to come up. The desktop backend measured a
 * link that stalls once at about 26 s before its stack retries, so 20 s made a
 * recoverable stall a hard failure; 45 s survives one.
 */
export const CONNECT_TIMEOUT_MS = 45_000;

/**
 * How the desktop backend treats a failed attempt, mirrored here.
 *
 * An upload that fails on the link - a drop, a stall, a connect that never
 * came up - is tried again, twice, two seconds apart; the board keeps its
 * current firmware until END is accepted, so starting over is safe. A verdict
 * from the board about the *image* is final: retrying reproduces it exactly.
 * A settings write gets three attempts for the same reasons.
 */
export const UPLOAD_RETRIES = 2;
export const RETRY_DELAY_MS = 2_000;
export const SETTINGS_ATTEMPTS = 3;

/**
 * Device errors that are a property of the image, not of the link.
 * No spare partition, a slot the image does not fit, a rejected image.
 */
export const FATAL_DEVICE_CODES: readonly number[] = [0x02, 0x03, 0x11];

export const isFatalDeviceCode = (code: number | undefined | null): boolean =>
  code != null && FATAL_DEVICE_CODES.includes(code);

/**
 * A board whose firmware was built with OTA_SETTINGS_ONLY (ESP32-Tools 1.6.0's
 * "Settings only"): the service with STAT, WIFI and CFG, and no CTRL or DATA.
 * A capability fact, final on the first try - no retry or second connection
 * changes what the firmware on the board can do. The desktop's `NO_OTA` and
 * `NO_OTA_HINT` in `protocol.py`, with the remedy put in this app's terms.
 */
export const NO_OTA =
  'This board runs Bluetooth settings only: its name and Wi-Fi can be ' +
  'changed over BLE, but its firmware has no OTA service to send an image to.';
export const NO_OTA_HINT =
  'Flash it over USB with ESP32 Tools. To make it updatable over the air ' +
  'again, build its project with "OTA + settings" chosen under Source folder ' +
  'and flash that over USB once. Its name and Wi-Fi can still be changed ' +
  'here, with "Change settings over BLE".';

/**
 * Settings that could not be stored before an upload because the board's
 * firmware predates the characteristic are stored after it, once the board
 * has rebooted into the image that adds it. Long enough for a reboot and a
 * fresh round of advertising; polled every few seconds.
 */
export const DEFERRED_CONFIG_TIMEOUT_MS = 120_000;
export const DEFERRED_CONFIG_POLL_MS = 5_000;

export function encodeStart(totalBytes: number): Uint8Array {
  const out = new Uint8Array(5);
  out[0] = CMD_START;
  out.set(writeU32LE(totalBytes), 1);
  return out;
}

export const encodeEnd = (): Uint8Array => new Uint8Array([CMD_END]);
export const encodeAbort = (): Uint8Array => new Uint8Array([CMD_ABORT]);

/** CTRL payload that continues a held transfer. `totalBytes` must match START's. */
export function encodeResume(totalBytes: number): Uint8Array {
  const out = new Uint8Array(5);
  out[0] = CMD_RESUME;
  out.set(writeU32LE(totalBytes), 1);
  return out;
}

/**
 * The receive buffer an EV_READY reports, or null.
 *
 * Firmware from before ESP32 Tools 1.7.0 sends READY with no payload and
 * always has 32 KB; current firmware steps down when RAM is short and says how
 * far. A READY with a payload is also how a client knows the board holds a
 * transfer whose link was lost, so the next attempt can RESUME it.
 */
export function readyBufferBytes(data: Uint8Array): number | null {
  if (data.length < 5) return null;
  return readU32LE(data, 1) || null;
}

/** The largest free heap block an out-of-memory EV_ERROR carries, or null. */
export function errorFreeBlock(data: Uint8Array): number | null {
  if (data.length < 6 || data[1] !== 0x04) return null;
  return readU32LE(data, 2);
}

/** How long a board on probation (EV_ERROR 0x16) asks to wait, or null. */
export function errorWaitMs(data: Uint8Array): number | null {
  if (data.length < 2 || data[1] !== 0x16) return null;
  if (data.length < 6) return PROBATION_DEFAULT_MS;
  return readU32LE(data, 2);
}

/**
 * The flow-control window for a board that took a `buffer`-byte buffer.
 *
 * Half the buffer is what the 16 KB default is to 32 KB: room for the writes
 * still in flight when the board's count arrives. Never widened past what was
 * asked for, and null (older firmware, always 32 KB) leaves it alone.
 */
export function fitWindow(buffer: number | null | undefined, window: number): number {
  if (!buffer) return window;
  return Math.min(window, Math.max(Math.floor(buffer / 2), 2048));
}

export type StatusEvent =
  /** `buffer` only when the board said - see readyBufferBytes(). */
  | { kind: 'ready'; buffer?: number }
  | { kind: 'progress'; committed: number }
  | { kind: 'done' }
  | { kind: 'cfg' }
  | {
      kind: 'error';
      code: number;
      title: string;
      hint: string;
      /** 0x04 from current firmware: the largest free block of RAM. */
      freeBlock?: number;
      /** 0x16: milliseconds until the board takes an upload again. */
      waitMs?: number;
    }
  | { kind: 'unknown'; opcode: number };

/** Decode one STAT notification. Returns null for an empty payload. */
export function decodeStatus(data: Uint8Array): StatusEvent | null {
  if (!data || data.length === 0) return null;
  const op = data[0];
  switch (op) {
    case EV_READY: {
      const buffer = readyBufferBytes(data);
      return buffer === null ? { kind: 'ready' } : { kind: 'ready', buffer };
    }
    case EV_PROGRESS:
      // A short progress packet is not usable; treat it as noise rather than
      // reading past the end and inventing a committed count.
      if (data.length < 5) return { kind: 'unknown', opcode: op };
      return { kind: 'progress', committed: readU32LE(data, 1) };
    case EV_DONE:
      return { kind: 'done' };
    case EV_CFG:
      return { kind: 'cfg' };
    case EV_ERROR: {
      const code = data.length > 1 ? data[1] : 0;
      const { title, hint } = describeDeviceError(code);
      const ev: StatusEvent = { kind: 'error', code, title, hint };
      const freeBlock = errorFreeBlock(data);
      if (freeBlock !== null) ev.freeBlock = freeBlock;
      const waitMs = errorWaitMs(data);
      if (waitMs !== null) ev.waitMs = waitMs;
      return ev;
    }
    default:
      return { kind: 'unknown', opcode: op };
  }
}

/**
 * What the board means by each error code, and what to do about it. Mirrors the
 * desktop app's table so the two front ends give the same advice - these codes
 * are the difference between "it failed" and "the board still verifies
 * signatures". Ported from `DEVICE_ERRORS` in ESP32-Tools' `protocol.py`.
 */
export const DEVICE_ERRORS: Record<number, { title: string; hint: string }> = {
  0x01: {
    title: 'Malformed START command',
    hint: 'The device got a START shorter than 5 bytes - protocol mismatch.',
  },
  0x02: {
    title: 'No spare OTA partition',
    hint:
      'The running firmware was flashed onto a non-OTA layout. Provision the ' +
      'board over USB with the desktop app first.',
  },
  0x03: {
    title: 'Could not erase the target slot',
    hint:
      'OTA firmware from ESP32 Tools 1.6.1 and earlier also says this during ' +
      'the first 30 s after the board got new firmware - it takes no other ' +
      'update until it has checked that one - and the app waits that out and ' +
      'tries once more by itself. If it still fails, the image is larger than ' +
      'the ota_0/ota_1 partition: two slots are the mechanism, and the image ' +
      'has to fit in one. Otherwise the flash is failing.',
  },
  0x04: {
    title: 'Device is out of memory',
    hint:
      'The board could not set aside a receive buffer - too little free RAM. ' +
      'OTA firmware from ESP32 Tools 1.6.1 and earlier needs 32 KB in one ' +
      'piece and, after an upload broke off, keeps it until the board ' +
      'restarts: power-cycle the board and upload again. Building the project ' +
      'again with a current ESP32 Tools brings the OTA component up to date; ' +
      'it makes do with 8 KB and gives the memory back when an upload breaks ' +
      'off. If it still fails, the project leaves too little RAM - typically ' +
      'Wi-Fi (more so its own access point) next to Bluetooth. Upload this ' +
      'time over Wi-Fi or USB, and free RAM in the project, for example ' +
      'CONFIG_ESP_WIFI_RX_IRAM_OPT=n and a smaller ' +
      'CONFIG_ESP_WIFI_STATIC_RX_BUFFER_NUM.',
  },
  0x10: {
    title: 'END without START',
    hint: 'The device was not in an OTA session. Retry the upload.',
  },
  0x11: {
    title: 'Image rejected at finalize',
    hint:
      'The current toolchain builds with signature verification off, so the ' +
      'usual cause is a board still running firmware from before that change: ' +
      'it verifies the next update and rejects an unsigned one. Flash that ' +
      'board over USB once with the desktop app and it takes unsigned updates ' +
      'from then on. Otherwise the image is truncated or corrupt - check its ' +
      'size against the file.',
  },
  0x12: {
    title: 'Could not set the boot partition',
    hint: 'otadata may be corrupt; re-provision over USB.',
  },
  0x13: {
    title: 'Incomplete image',
    hint:
      'The device committed fewer bytes than announced, so packets were lost ' +
      'in flight. Lower the flow-control window, or switch to reliable mode.',
  },
  0x14: {
    title: 'The board is busy with another upload',
    hint:
      'It is committing the image it just received, letting go of one that ' +
      'broke off, or taking one over Wi-Fi - from this app or another. Wait ' +
      'until that upload ends and try again; if it keeps saying this, restart ' +
      'the board.',
  },
  0x15: {
    title: 'Nothing to resume',
    hint:
      'The board no longer holds the upload that broke off - it lets go of ' +
      'one after a minute, or it restarted. The upload starts over.',
  },
  0x16: {
    title: 'The board is still checking its new firmware',
    hint:
      'A board confirms new firmware after running it for 30 s and takes no ' +
      'other update before that. The app waits and tries again by itself; if ' +
      'this is all it ever says, the board restarts before the 30 s are up - ' +
      'check its serial log.',
  },
  0x20: {
    title: 'Flash write failed',
    hint:
      'Try again; if it repeats, the flash may be worn or the image oversized.',
  },
  0x21: {
    title: 'Device receive buffer overrun',
    hint:
      'Firmware was pushed faster than it could be written to flash. Lower the ' +
      'flow-control window, or switch to reliable mode.',
  },
  0x30: {
    title: 'Malformed settings payload',
    hint: 'A protocol mismatch between this app and the board firmware.',
  },
  0x31: {
    title: 'A setting is too long',
    hint:
      'Limits are 26 bytes for the name, 32 for the SSID, 63 for the password ' +
      '- UTF-8 bytes, so CJK characters count as three each.',
  },
  0x32: {
    title: 'Unknown setting',
    hint: 'The board firmware is older than this app. Upload a current image.',
  },
  0x33: {
    title: 'Could not store the settings',
    hint: 'The NVS write failed. Re-provisioning over USB rewrites NVS.',
  },
  0x34: {
    title: 'Busy with a firmware transfer',
    hint: 'Let the running upload finish, or cancel it, then try again.',
  },
  0xff: {
    title: 'Unknown control opcode',
    hint: 'The device did not recognise the command byte.',
  },
};

export function describeDeviceError(code: number): {
  title: string;
  hint: string;
} {
  return (
    DEVICE_ERRORS[code] ?? {
      title: `Device error 0x${code.toString(16).padStart(2, '0').toUpperCase()}`,
      hint: 'Unrecognised error code.',
    }
  );
}

/**
 * Bytes per write, derived from the negotiated MTU.
 *
 * Three bytes of every ATT packet are header. Android commonly grants 517,
 * iOS around 185; both are fine, the larger one is simply faster.
 */
export function chunkForMtu(mtu: number): number {
  return Math.max(20, Math.min(mtu, 517) - 3);
}
