/**
 * react-native-ble-plx bound to the OTA protocol.
 *
 * Why this library and not Web Bluetooth: the firmware marks CTRL and DATA
 * `BLE_GATT_CHR_F_WRITE_ENC`, so the link must be **bonded** before it accepts
 * a single firmware byte. Web Bluetooth has no pairing API at all - which is
 * why the desktop app needs Python and bleak rather than doing BLE in Electron.
 * Android and iOS both bond automatically the first time an encrypted
 * characteristic is touched, so nothing here initiates pairing explicitly; the
 * first CTRL write is what triggers the system prompt.
 */
import { PermissionsAndroid, Platform } from 'react-native';
import {
  BleError,
  BleErrorCode,
  BleManager,
  Device,
  ScanMode,
  State,
  Subscription,
} from 'react-native-ble-plx';

import { fromBase64, toBase64, utf8Decode } from '../lib/bytes';
import { probeEndpoint } from '../ota/endpoint';
import {
  CFG_UUID,
  CONNECT_TIMEOUT_MS,
  CTRL_UUID,
  DATA_UUID,
  STAT_UUID,
  SVC_UUID,
  WIFI_UUID,
  chunkForMtu,
} from '../ota/protocol';
import { type CfgIo, MissingCharacteristicError } from '../ota/configSession';
import type { OtaIo } from '../ota/session';
import type { ReadOutcome, WatchRadio, WifiRead } from '../ota/watch';

/** Android grants at most 517; iOS negotiates its own and ignores the request. */
const WANTED_MTU = 517;

let manager: BleManager | null = null;

export function bleManager(): BleManager {
  if (!manager) manager = new BleManager();
  return manager;
}

/**
 * Ask for what this Android version actually requires.
 *
 * API 31 split Bluetooth out of location: before it, scanning needed
 * ACCESS_FINE_LOCATION and nothing else worked without it; from it, SCAN and
 * CONNECT are their own permissions and location is not involved.
 */
export async function requestBlePermissions(): Promise<{
  granted: boolean;
  missing: string[];
}> {
  if (Platform.OS !== 'android') return { granted: true, missing: [] };

  const api = typeof Platform.Version === 'number' ? Platform.Version : 0;
  const wanted =
    api >= 31
      ? [
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
        ]
      : [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION];

  const result = await PermissionsAndroid.requestMultiple(wanted);
  const missing = wanted.filter(
    (p) => result[p] !== PermissionsAndroid.RESULTS.GRANTED
  );
  return { granted: missing.length === 0, missing };
}

export async function bluetoothState(): Promise<State> {
  return bleManager().state();
}

/** Why the adapter cannot scan, in words, for the line beside Refresh. */
const ADAPTER_WORDS: Partial<Record<State, string>> = {
  [State.PoweredOff]: 'Bluetooth is turned off',
  [State.Unauthorized]: 'this app is not allowed to use Bluetooth',
  [State.Unsupported]: 'this phone has no Bluetooth LE',
  [State.Resetting]: 'Bluetooth is restarting',
  [State.Unknown]: 'Bluetooth is still starting up',
};

/**
 * The live board list's radio (src/ota/watch.ts): a scan that never stops, a
 * quiet read of each board's WIFI characteristic, and a /ping from the phone.
 *
 * The scan is deliberately unfiltered: matching on the service UUID alone
 * misses a board whose advertising packet truncated it, and matching on the
 * name alone misses a renamed board. `advertRecord()` accepts either, as the
 * desktop does. Low latency because the list is only watched while the app is
 * in the foreground, and a board should appear within a couple of seconds;
 * duplicates are allowed because a board still in range has to keep saying
 * so, or it would be greyed out as gone quiet.
 */
export const watchRadio: WatchRadio = {
  async startScan(onAdvert, onError) {
    const mgr = bleManager();
    const state = await mgr.state();
    if (state !== State.PoweredOn) throw new Error(ADAPTER_WORDS[state] ?? `Bluetooth is ${state}`);
    // startDeviceScan replaces the native scan but not its JS listener, so a
    // scan left running would keep a second listener alive.
    await mgr.stopDeviceScan().catch(() => undefined);
    await mgr.startDeviceScan(
      null,
      { allowDuplicates: true, scanMode: ScanMode.LowLatency },
      (err, device) => {
        if (err) {
          onError(new Error(describeBleError(err).message));
          return;
        }
        if (!device) return;
        onAdvert({
          id: device.id,
          localName: device.localName,
          name: device.name,
          serviceUUIDs: device.serviceUUIDs,
          rssi: device.rssi,
        });
      }
    );
  },

  async stopScan() {
    await bleManager().stopDeviceScan();
  },

  readWifi: readWifiStatus,

  probe: (host, port, timeoutMs, tries) =>
    probeEndpoint(fetch, host, port, timeoutMs, tries),
};

/**
 * One quiet read of the WIFI characteristic, for the live list.
 *
 * `read_wifi_status()` in the desktop's bleota.py: a short connect, one try,
 * no narration - the watch asks again soon enough, and a board that has been
 * switched off must not hold the radio for the 45 s an upload is allowed.
 * ff04 is readable without encryption, so this never raises a pairing prompt.
 * The timer is here as well as in the connect options because iOS does not
 * honour a connection timeout.
 *
 * Once cancelled, this read never touches the connection again: the
 * operation that cancelled it may already be connecting to the same board,
 * and a late disconnect from here would cut that link instead.
 */
function readWifiStatus(deviceId: string, timeoutMs: number): WifiRead {
  const mgr = bleManager();
  let cancelled = false;
  const drop = () => mgr.cancelDeviceConnection(deviceId).then(() => undefined, () => undefined);
  const timer = setTimeout(() => {
    if (!cancelled) void drop();
  }, timeoutMs + 1_000);

  const result = (async (): Promise<ReadOutcome> => {
    try {
      const device = await mgr.connectToDevice(deviceId, { timeout: timeoutMs });
      try {
        await device.discoverAllServicesAndCharacteristics();
        const c = await device.readCharacteristicForService(SVC_UUID, WIFI_UUID);
        const raw = c.value ? fromBase64(c.value) : new Uint8Array();
        return { kind: 'status', value: utf8Decode(raw).trim() };
      } finally {
        if (!cancelled) await drop();
      }
    } catch (e) {
      if (isNotFound(e)) return { kind: 'unsupported' };
      return { kind: 'error', reason: describeBleError(e).message };
    } finally {
      clearTimeout(timer);
    }
  })();

  return {
    result,
    cancel: async () => {
      if (cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      await drop();
    },
  };
}

/**
 * Wait for one particular board to advertise again.
 *
 * Used after an upload that has to be followed by a settings write: the board
 * is rebooting into the image that adds the characteristic, and connecting
 * before it advertises would only burn an attempt on a timeout. The desktop
 * backend polls with connect attempts; a scan is the same wait without the
 * bond prompts. Resolves true when seen, false when `timeoutMs` runs out.
 */
export function waitForBoard(deviceId: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (seen: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        bleManager().stopDeviceScan();
      } catch {
        // Already stopped.
      }
      resolve(seen);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    bleManager().startDeviceScan(null, { allowDuplicates: true }, (err, device) => {
      if (err) {
        finish(false);
        return;
      }
      if (device?.id === deviceId) finish(true);
    });
  });
}

/**
 * Codes that all mean "this board does not have that characteristic".
 *
 * Discovery has already run by the time anything is read, so a missing ff05 is
 * not a caching problem - it is firmware older than settings-over-BLE. Either
 * platform may phrase it as a missing service or a missing characteristic
 * depending on how much of the profile it cached, and the desktop backend
 * matches on the text, so both are accepted here.
 */
const NOT_FOUND_CODES: number[] = [
  BleErrorCode.ServiceNotFound,
  BleErrorCode.ServicesNotDiscovered,
  BleErrorCode.CharacteristicNotFound,
  BleErrorCode.CharacteristicsNotDiscovered,
];

function isNotFound(e: unknown): boolean {
  const code = (e as Partial<BleError> | null)?.errorCode;
  const text = (e instanceof Error ? e.message : String(e)).toLowerCase();
  return (code !== undefined && NOT_FOUND_CODES.includes(code)) ||
    text.includes('not found');
}

function asCfgError(e: unknown): unknown {
  if (isNotFound(e)) {
    return new MissingCharacteristicError(
      'the board has no settings characteristic'
    );
  }
  return e;
}

/** A connected board, ready to run a transfer or take new settings. */
export class BoardLink implements OtaIo, CfgIo {
  readonly chunkSize: number;

  private constructor(
    private readonly device: Device,
    private readonly subscriptions: Subscription[],
    mtu: number,
    /** false for a board with Bluetooth settings only - see OtaIo. */
    readonly hasOtaService?: boolean
  ) {
    this.chunkSize = chunkForMtu(mtu);
  }

  static async connect(
    deviceId: string,
    onStatus: (bytes: Uint8Array) => void,
    onDisconnect?: (reason: string | null) => void
  ): Promise<BoardLink> {
    const mgr = bleManager();
    // requestMTU is honoured on Android and ignored on iOS, which negotiates on
    // its own; either way chunkForMtu() clamps to what the link reports. The
    // timeout is the desktop backend's: long enough to survive one stalled
    // service discovery, which the stack retries on its own.
    const device = await mgr.connectToDevice(deviceId, {
      requestMTU: WANTED_MTU,
      timeout: CONNECT_TIMEOUT_MS,
    });
    await device.discoverAllServicesAndCharacteristics();

    // Firmware built with OTA_SETTINGS_ONLY has the service and no CTRL: it
    // takes settings and no image. Known from discovery, so an upload can say
    // so before it writes anything. Left undefined when the list cannot be
    // had - the transfer finds out the old way.
    let hasOtaService: boolean | undefined;
    try {
      const chars = await device.characteristicsForService(SVC_UUID);
      hasOtaService = chars.some((c) => c.uuid.toLowerCase() === CTRL_UUID);
    } catch {
      hasOtaService = undefined;
    }

    let mtu = device.mtu ?? 23;
    if (Platform.OS === 'android') {
      try {
        const negotiated = await device.requestMTU(WANTED_MTU);
        mtu = negotiated.mtu ?? mtu;
      } catch {
        // Some stacks refuse a second request after connect() already asked.
      }
    }

    // Removed again in close(): the listener is per device, not per
    // connection, so one left behind would fire for every later connection to
    // this board - the live list's background reads included.
    const dropped = device.onDisconnected((_err, d) => {
      onDisconnect?.(d?.id ?? null);
    });

    const status = device.monitorCharacteristicForService(
      SVC_UUID,
      STAT_UUID,
      (err, characteristic) => {
        if (err || !characteristic?.value) return;
        onStatus(fromBase64(characteristic.value));
      }
    );

    return new BoardLink(device, [dropped, status], mtu, hasOtaService);
  }

  async writeCtrl(bytes: Uint8Array): Promise<void> {
    await this.device.writeCharacteristicWithResponseForService(
      SVC_UUID,
      CTRL_UUID,
      toBase64(bytes)
    );
  }

  async writeData(bytes: Uint8Array, withResponse: boolean): Promise<void> {
    const value = toBase64(bytes);
    if (withResponse) {
      await this.device.writeCharacteristicWithResponseForService(
        SVC_UUID,
        DATA_UUID,
        value
      );
    } else {
      await this.device.writeCharacteristicWithoutResponseForService(
        SVC_UUID,
        DATA_UUID,
        value
      );
    }
  }

  /**
   * Read STAT - the committed byte count, without waiting for a notification.
   * What a RESUME carries on from, and how a lost progress notify is
   * recovered. STAT is readable without encryption. Should the platform also
   * hand the value to the STAT monitor, the session sees `[EV_PROGRESS, n]`
   * twice, which is harmless: its count only ever moves up.
   */
  async readStatus(): Promise<Uint8Array> {
    const c = await this.device.readCharacteristicForService(SVC_UUID, STAT_UUID);
    return c.value ? fromBase64(c.value) : new Uint8Array();
  }

  /** Whether the link is still up; asked after a STAT read failed. */
  isConnected(): Promise<boolean> {
    return this.device.isConnected();
  }

  /**
   * Read the board's stored settings.
   *
   * Firmware built before settings-over-BLE existed simply has no ff05, and the
   * library reports that as CharacteristicNotFound once discovery has run. That
   * is a capability fact with its own remedy, not a read that failed, so it is
   * translated here - nothing below this adapter should have to know how
   * react-native-ble-plx spells it.
   */
  async readCfg(): Promise<Uint8Array> {
    try {
      const c = await this.device.readCharacteristicForService(
        SVC_UUID,
        CFG_UUID
      );
      return c.value ? fromBase64(c.value) : new Uint8Array();
    } catch (e) {
      throw asCfgError(e);
    }
  }

  /** Write settings. With a response: this one has to be acknowledged. */
  async writeCfg(bytes: Uint8Array): Promise<void> {
    try {
      await this.device.writeCharacteristicWithResponseForService(
        SVC_UUID,
        CFG_UUID,
        toBase64(bytes)
      );
    } catch (e) {
      throw asCfgError(e);
    }
  }

  async close(): Promise<void> {
    for (const sub of this.subscriptions) {
      try {
        sub.remove();
      } catch {
        // Already removed with the connection.
      }
    }
    try {
      await this.device.cancelConnection();
    } catch {
      // Already disconnected.
    }
  }
}

/**
 * Turn a library error into something worth showing a user.
 *
 * The two that actually happen in the field are a refused pairing and a link
 * that drops mid-transfer, and neither is self-explanatory from the raw text.
 */
export function describeBleError(e: unknown): { message: string; hint?: string } {
  const raw = e instanceof Error ? e.message : String(e);
  const low = raw.toLowerCase();

  if (low.includes('not authorized') || low.includes('insufficient authentication')) {
    return {
      message: 'The board refused the write because the link is not bonded.',
      hint:
        'Accept the Bluetooth pairing prompt. If you declined it, forget the ' +
        "board in Android's Bluetooth settings and try again.",
    };
  }
  if (low.includes('was disconnected') || low.includes('disconnected')) {
    return {
      message: 'The Bluetooth link dropped.',
      hint:
        'Stay within a few metres of the board during an upload and keep the ' +
        'screen on. The board keeps its current firmware, so retrying is safe.',
    };
  }
  if (low.includes('timed out') || low.includes('timeout')) {
    return {
      message: 'The board did not answer in time.',
      hint:
        'Confirm it is powered and advertising, and move closer. The app ' +
        'already tried again on its own.',
    };
  }
  if (low.includes('powered off') || low.includes('bluetoothle is powered off')) {
    return { message: 'Bluetooth is turned off.', hint: 'Turn Bluetooth on.' };
  }
  if (low.includes('scan') && low.includes('permission')) {
    return {
      message: 'Bluetooth permission was denied.',
      hint: 'Grant Nearby devices permission in Android app settings.',
    };
  }
  return { message: raw };
}
