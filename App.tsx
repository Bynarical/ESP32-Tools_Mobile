/**
 * ESP32 BLE OTA - one screen: find the board, change its settings if you want
 * to, pick the image, send it.
 *
 * The protocol lives in src/ota/; this file is only presentation and wiring, so
 * that the part which can be wrong in a way you cannot see is the part that is
 * unit-tested. The wiring follows the desktop app's daemon (ESP32-Tools 1.5.0):
 * a board list that keeps itself current and gives the radio up to whatever
 * needs it, settings first when asked for, deferred when the firmware is too
 * old to take them, the transfer tried again when the link fails, and a
 * verdict from the board taken as final.
 */
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  AppStateStatus,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

import {
  BoardLink,
  bleManager,
  bluetoothState,
  describeBleError,
  requestBlePermissions,
  waitForBoard,
  watchRadio,
} from './src/ble/transport';
import { formatBytes, utf8Length } from './src/lib/bytes';
import {
  ListedBoard,
  WifiCaps,
  applyReport,
  checkedLine,
  isListed,
  isPresent,
  lonePick,
  newsFor,
  rowSubtitle,
  watchLine,
} from './src/ota/boardList';
import {
  BoardConfig,
  CFG_LIMITS,
  StoredConfig,
  configProblem,
  describeConfig,
  pendingConfig,
  summarizeStored,
} from './src/ota/config';
import { CfgOutcome, ConfigSession } from './src/ota/configSession';
import {
  DEFAULT_DEVICE_NAME,
  DEFERRED_CONFIG_POLL_MS,
  DEFERRED_CONFIG_TIMEOUT_MS,
  RETRY_DELAY_MS,
  SETTINGS_ATTEMPTS,
} from './src/ota/protocol';
import { LoadedFirmware, pickFirmware } from './src/ota/firmwareFile';
import { summarize } from './src/ota/image';
import { describeAttempt, retrying } from './src/ota/retry';
import {
  OtaSession,
  Phase,
  Progress,
  TransferState,
  noOtaOutcome,
} from './src/ota/session';
import { UploadStep, uploadWithRetries } from './src/ota/upload';
import {
  SETTLE_AFTER_SETTINGS_MS,
  SETTLE_AFTER_UPLOAD_MS,
  Watch,
  WatchEvent,
  WatchState,
} from './src/ota/watch';

const C = {
  bg: '#0d0f14',
  card: '#151926',
  card2: '#1b2130',
  line: '#252c3d',
  text: '#e6eaf2',
  muted: '#8b93a7',
  dim: '#6b7285',
  accent: '#4dd8e6',
  ok: '#3fd08a',
  warn: '#f2b34b',
  err: '#f2646a',
};

type LogLine = { msg: string; level: 'info' | 'warn' | 'error' };
type AddLog = (msg: string, level?: LogLine['level']) => void;

/** How many lines the log keeps. Enough for a whole upload with retries. */
const LOG_LINES = 200;

/** How often presence is re-judged, so a board that goes quiet is shown so. */
const PRESENCE_TICK_MS = 2_000;

/**
 * The live board list, one for the app. Created on first use rather than at
 * import so nothing touches Bluetooth before the screen asks for it.
 */
let watch: Watch | null = null;
let onWatchEvent: (ev: WatchEvent) => void = () => {};

function liveWatch(): Watch {
  if (!watch) watch = new Watch(watchRadio, (ev) => onWatchEvent(ev));
  return watch;
}

const wantName = (typed: string): string => typed.trim() || DEFAULT_DEVICE_NAME;

const PHASE_TEXT: Record<Phase, string> = {
  idle: 'Idle',
  erasing: 'Erasing the target slot',
  resuming: 'Continuing the upload',
  uploading: 'Uploading',
  finalizing: 'Verifying the image',
  probation: 'Waiting for the board to confirm its new firmware',
  done: 'Done',
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Connect, run one settings exchange, close.
 *
 * The CFG characteristic is write-encrypted exactly like CTRL and DATA, so this
 * is the same connect-and-bond dance as an upload - just far shorter. The
 * session is built after the link but the sink is wired before it, so an
 * acknowledgement that arrives during setup is not dropped on the floor.
 */
async function withConfigSession<T>(
  deviceId: string,
  addLog: AddLog,
  onStored: (s: StoredConfig) => void,
  fn: (session: ConfigSession) => Promise<T>
): Promise<T> {
  let link: BoardLink | null = null;
  try {
    let session: ConfigSession | null = null;
    link = await BoardLink.connect(
      deviceId,
      (bytes) => session?.pushStatus(bytes),
      () => session?.noteDisconnected()
    );
    session = new ConfigSession(link, { onLog: addLog, onStored });
    return await fn(session);
  } finally {
    await link?.close();
  }
}

/**
 * A settings write with the desktop backend's patience: three attempts when
 * the link is what failed, none when the board answered - a verdict is final.
 */
function writeSettingsWithRetries(
  deviceId: string,
  cfg: BoardConfig,
  restart: boolean,
  addLog: AddLog,
  onStored: (s: StoredConfig) => void
): Promise<CfgOutcome> {
  return retrying<CfgOutcome>(
    () => withConfigSession(deviceId, addLog, onStored, (c) => c.apply(cfg, restart)),
    {
      attempts: SETTINGS_ATTEMPTS,
      delayMs: RETRY_DELAY_MS,
      // A returned outcome is the board's answer, good or bad; only a thrown
      // error - the link - is worth another go.
      retryable: (o) => !o.ok,
      onRetry: (attempt, o) =>
        addLog(
          `attempt ${attempt - 1} of ${SETTINGS_ATTEMPTS} failed: ` +
            `${describeAttempt(o, (v) => v.error ?? 'no answer')} - trying again`,
          'warn'
        ),
    }
  );
}

/**
 * Store settings on a board that has only just gained the characteristic.
 *
 * Runs after an upload that added it. The board is rebooting into the new
 * image, so this waits for it to advertise again rather than assuming it is
 * already there, and asks for the restart itself: unlike the settings-first
 * path there is no later reboot to apply them. Mirrors the desktop backend's
 * `push_config_when_back()`. Resolves with the last outcome once stored, or
 * once the deadline has passed.
 */
async function storeSettingsWhenBack(
  deviceId: string,
  cfg: BoardConfig,
  addLog: AddLog,
  onStored: (s: StoredConfig) => void
): Promise<CfgOutcome> {
  addLog(
    'waiting for the board to come back with the new firmware, then storing ' +
      'the settings'
  );
  const deadline = Date.now() + DEFERRED_CONFIG_TIMEOUT_MS;
  if (!(await waitForBoard(deviceId, DEFERRED_CONFIG_TIMEOUT_MS))) {
    return {
      ok: false,
      error: `the board did not advertise again within ${
        DEFERRED_CONFIG_TIMEOUT_MS / 1000
      } s`,
    };
  }
  addLog('board is advertising again');
  let last: CfgOutcome = { ok: false, error: 'not attempted' };
  while (Date.now() < deadline) {
    try {
      last = await withConfigSession(deviceId, addLog, onStored, (c) =>
        c.apply(cfg, true)
      );
      // The board's own verdict on the payload is final; anything else - no
      // characteristic yet because the old image is still up, a dropped link,
      // no acknowledgement - is worth asking again a few seconds later.
      if (last.ok || last.deviceCode !== undefined) return last;
    } catch (e) {
      last = { ok: false, error: describeBleError(e).message };
    }
    await sleep(DEFERRED_CONFIG_POLL_MS);
  }
  return last;
}

/**
 * Alert.alert as a promise - the phone's version of the desktop app's confirm
 * dialog. A settings write restarts the board, so it gets the same "here is
 * exactly what is about to happen" step rather than firing on one tap.
 */
function confirm(
  title: string,
  message: string,
  confirmLabel: string
): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      title,
      message,
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: confirmLabel, onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}

/**
 * One settings field, with its length shown in BYTES.
 *
 * Bytes rather than characters because that is what the board counts: a
 * 26-character CJK name is 78 bytes and would be rejected at 0x31 after a
 * connect, a bond and a write. Showing the real number makes that visible while
 * it can still be fixed.
 */
function Field(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  limit: number;
  editable: boolean;
  secure?: boolean;
  note?: string;
}): React.ReactElement {
  const used = utf8Length(props.value);
  const over = used > props.limit;
  return (
    <View style={s.field}>
      <View style={s.fieldTop}>
        <Text style={s.label}>{props.label}</Text>
        <Text style={[s.count, over && s.countOver]}>
          {used}/{props.limit} bytes
        </Text>
      </View>
      <TextInput
        style={[s.input, over && s.inputOver]}
        value={props.value}
        onChangeText={props.onChange}
        placeholder={props.placeholder}
        placeholderTextColor={C.dim}
        editable={props.editable}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry={props.secure}
      />
      {props.note ? <Text style={s.fieldNote}>{props.note}</Text> : null}
    </View>
  );
}

/** Where the settings that ride along with an upload have got to. */
type CfgStage = 'pending' | 'stored' | 'deferred' | 'none';

export default function App() {
  const [btState, setBtState] = useState<string>('unknown');
  // The live list. What the watch reports is kept in refs - it arrives every
  // few seconds per board and is read by the watch's own callback - and a
  // counter bump repaints. `now` moves on a timer so a board that goes quiet
  // is shown as quiet even when nothing else happens.
  const devicesRef = useRef(new Map<string, ListedBoard>());
  const wifiRef = useRef(new Map<string, WifiCaps>());
  const newsRef = useRef(new Map<string, { key?: string; where?: string }>());
  const [, setVersion] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [watchState, setWatchState] = useState<WatchState | null>(null);
  const [watchError, setWatchError] = useState<string | null>(null);
  const watchStateRef = useRef<WatchState | null>(null);
  // When the watch last started listening afresh - see FIRST_LISTEN_MS.
  const watchSinceRef = useRef(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [firmware, setFirmware] = useState<LoadedFirmware | null>(null);
  const [busy, setBusy] = useState(false);
  // Busy covers a settings write too; this one gates the transfer panel, which
  // has nothing to show for one.
  const [uploading, setUploading] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [phaseText, setPhaseText] = useState('');
  const [progress, setProgress] = useState<Progress | null>(null);
  const [committed, setCommitted] = useState(0);
  const [result, setResult] = useState<
    { ok: boolean; message: string; hint?: string } | null
  >(null);
  // The log is for one opening of the app. It is held in memory only - never
  // written to the phone - and it starts afresh when the app is brought back
  // from the background, so what is on screen is always about this visit.
  const [log, setLog] = useState<LogLine[]>([]);
  const [armed, setArmed] = useState(false);

  // Settings. Held in component state only - nothing is written to the phone,
  // least of all the Wi-Fi password.
  const [cfgName, setCfgName] = useState('');
  const [cfgSsid, setCfgSsid] = useState('');
  const [cfgPass, setCfgPass] = useState('');
  const [stored, setStored] = useState<StoredConfig | null>(null);
  const [sendCfg, setSendCfg] = useState(false);

  const sessionRef = useRef<OtaSession | null>(null);
  // Cancel reaches the waits between attempts too (probation, the retry
  // pause), where there is no session to tell.
  const cancelRef = useRef(false);
  const busyRef = useRef(false);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const cfgNameRef = useRef('');

  const addLog = useCallback((msg: string, level: LogLine['level'] = 'info') => {
    setLog((prev) => [...prev.slice(-(LOG_LINES - 1)), { msg, level }]);
  }, []);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  // A board renamed from this screen no longer answers to the default, so the
  // name in the field is what a board is recognised by when its packet lacks
  // the OTA service.
  useEffect(() => {
    cfgNameRef.current = cfgName;
    liveWatch().setWant(wantName(cfgName));
  }, [cfgName]);

  /*
   * What the watch reports. The same facts a first-hand check would give, but
   * quiet: a log line only when a board's state changes - one that joins its
   * network, moves, or stops answering is news; the same answer again is not.
   * Nothing here asks the person to do anything; the watch asks again itself.
   * Declared before the effect that starts the watch, so it is in place first.
   */
  useEffect(() => {
    onWatchEvent = (ev: WatchEvent) => handleWatchEvent(ev);
    return () => {
      onWatchEvent = () => {};
    };
  });

  const handleWatchEvent = (ev: WatchEvent) => {
    if (ev.type === 'device') {
      const { id, name, rssi, match } = ev.rec;
      devicesRef.current.set(id, { id, name, rssi, match, seenAt: Date.now() });
    } else if (ev.type === 'wifi') {
      const r = ev.report;
      wifiRef.current.set(r.id, applyReport(wifiRef.current.get(r.id), r, Date.now()));
      const entry = newsRef.current.get(r.id) ?? {};
      newsRef.current.set(r.id, entry);
      const who = devicesRef.current.get(r.id)?.name || r.id;
      const news = newsFor(who, r, entry.where);
      if (news && news.key !== entry.key) {
        entry.key = news.key;
        addLog(news.text, news.level);
      }
      if (news?.where) entry.where = news.where;
    } else {
      const before = watchStateRef.current;
      watchStateRef.current = ev.state;
      if (ev.state === 'on' && (before === null || before === 'off' || before === 'error')) {
        watchSinceRef.current = Date.now(); // listening afresh
      }
      if (ev.state === 'error' && before !== 'error') {
        addLog(
          `live board list stopped: ${ev.error ?? 'Bluetooth unavailable'} - it ` +
            'retries every few seconds',
          'warn'
        );
      } else if (ev.state === 'on' && before === 'error') {
        addLog('live board list running again');
      }
      setWatchState(ev.state);
      setWatchError(ev.error);
    }
    setVersion((v) => v + 1);
  };

  /**
   * Start the live list: permissions first, then the watch, which keeps
   * trying by itself while Bluetooth is off. Called on launch, on return from
   * the background, and by Refresh when the list is not running.
   */
  const startLive = useCallback(async (): Promise<void> => {
    const perms = await requestBlePermissions();
    if (!perms.granted) {
      setResult({
        ok: false,
        message: 'Bluetooth permission was denied, so no board can be found.',
        hint:
          'Grant "Nearby devices" for this app in Android settings, then press ' +
          'Refresh.',
      });
      return;
    }
    setResult((r) => (r && !r.ok && r.message.startsWith('Bluetooth permission') ? null : r));
    bluetoothState()
      .then((st) => setBtState(String(st)))
      .catch(() => setBtState('unavailable'));
    liveWatch().start(wantName(cfgNameRef.current));
  }, []);

  useEffect(() => {
    void startLive();
    const tick = setInterval(() => setNow(Date.now()), PRESENCE_TICK_MS);
    // Turning Bluetooth on is the usual cure for "Bluetooth unavailable", so
    // the list tries again at once rather than at its next retry.
    const bt = bleManager().onStateChange((st) => {
      setBtState(String(st));
      if (String(st) === 'PoweredOn') liveWatch().refresh();
    }, false);
    // Coming back to the app is a new session for the log - unless something
    // is still running, whose lines are exactly what a person came back for.
    // The list listens only while the app is on screen: a background scan is
    // throttled by the OS anyway, and costs battery for a list nobody sees.
    const sub = AppState.addEventListener('change', (next) => {
      const prev = appStateRef.current;
      appStateRef.current = next;
      if (prev === 'background' && next === 'active') {
        if (!busyRef.current) setLog([]);
        void startLive();
      } else if (next === 'background' && !busyRef.current) {
        void liveWatch().stop();
      }
    });
    return () => {
      clearInterval(tick);
      bt.remove();
      sub.remove();
      void liveWatch().stop();
    };
  }, [startLive]);

  // An operation that was still running when the app went to the background
  // kept the list alive; once it is done, the list stops until the app is back.
  useEffect(() => {
    if (!busy && appStateRef.current === 'background') void liveWatch().stop();
  }, [busy]);

  const refresh = useCallback(() => {
    if (!liveWatch().on) void startLive();
    else liveWatch().refresh();
  }, [startLive]);

  // Pick the obvious board when nothing is picked yet: the only one in range,
  // once the list has listened long enough for "only" to mean something.
  const live = watchState === 'on' || watchState === 'paused';
  useEffect(() => {
    if (busy || selected || !live) return;
    const pick = lonePick(
      [...devicesRef.current.values()],
      Date.now(),
      Date.now() - watchSinceRef.current,
      selected
    );
    if (pick) setSelected(pick);
  });

  const choose = useCallback(async () => {
    try {
      const loaded = await pickFirmware();
      if (!loaded) return;
      setFirmware(loaded);
      setArmed(false);
      setResult(null);
      addLog(`selected ${loaded.name} - ${summarize(loaded.info)}`);
      for (const p of loaded.info.problems) addLog(p, 'error');
      for (const w of loaded.info.warnings) addLog(w, 'warn');
    } catch (e) {
      const { message, hint } = describeBleError(e);
      setResult({ ok: false, message, hint });
    }
  }, [addLog]);

  // What the three fields add up to on the wire. Blank means "leave it alone",
  // so an empty form is null and nothing is sent at all.
  const cfgPending = useMemo(
    () => pendingConfig({ name: cfgName, ssid: cfgSsid, pass: cfgPass }),
    [cfgName, cfgSsid, cfgPass]
  );

  const readSettings = useCallback(async () => {
    if (!selected) return;
    setBusy(true);
    setResult(null);
    try {
      addLog('reading the board settings…');
      // The live list gives the radio up for the read, and resumes after.
      const outcome = await liveWatch().exclusive(() =>
        withConfigSession(selected, addLog, setStored, (c) => c.read())
      );
      if (!outcome.ok) {
        setResult({
          ok: false,
          message: outcome.error ?? 'Could not read the settings.',
          hint: outcome.hint,
        });
      }
    } catch (e) {
      const { message, hint } = describeBleError(e);
      addLog(message, 'error');
      setResult({ ok: false, message, hint });
    } finally {
      setBusy(false);
    }
  }, [addLog, selected]);

  /**
   * Change a running board's settings with no cable.
   *
   * The same three values a USB provision writes, but into NVS over the
   * settings characteristic. Nothing else on the flash is touched: both app
   * slots, otadata and - the part that matters day to day - the board's
   * Bluetooth bonds all survive, so the phone does not have to pair again.
   */
  const writeSettings = useCallback(async () => {
    if (!selected) {
      setResult({
        ok: false,
        message: 'No board selected.',
        hint:
          'Pick the board in the list first. This goes over the air, so ' +
          'the board has to be running the OTA firmware already - a blank ' +
          'chip is provisioned over USB with the desktop app.',
      });
      return;
    }
    if (!cfgPending) {
      setResult({
        ok: false,
        message: 'Nothing to send.',
        hint:
          'Enter a Bluetooth name, a Wi-Fi network, or both. Fields left ' +
          'blank are not sent at all, so the board keeps what it has.',
      });
      return;
    }
    const problem = configProblem(cfgPending);
    if (problem) {
      setResult({ ok: false, message: 'That does not fit.', hint: problem });
      return;
    }

    const go = await confirm(
      'Change settings over BLE',
      `${describeConfig(cfgPending)}\n\n` +
        (stored ? `It currently reports: ${summarizeStored(stored)}\n\n` : '') +
        'Only these keys change - the firmware in both slots, the boot ' +
        'selection and the Bluetooth pairing are left alone. The board ' +
        'restarts to apply them, which takes a few seconds.' +
        (cfgPending.ssid
          ? ' If the network is wrong it falls back to Bluetooth, so it stays ' +
            'reachable.'
          : ''),
      'Write settings'
    );
    if (!go) {
      addLog('settings write cancelled - nothing was sent', 'warn');
      return;
    }

    setBusy(true);
    setResult(null);
    try {
      addLog('connecting…');
      // The board restarts, so the list asks it again once it is back up.
      const outcome = await liveWatch().exclusive(
        () => writeSettingsWithRetries(selected, cfgPending, true, addLog, setStored),
        { id: selected, settleMs: SETTLE_AFTER_SETTINGS_MS }
      );
      if (outcome.ok) {
        // The fields stay as they were typed. Clearing the password while the
        // SSID remained filled would make a second press send that network with
        // *no* password - which erases the stored one and opens the network.
        // Whatever was read a moment ago describes a board that is restarting
        // into different values, so that much is no longer true.
        setStored(null);
        setResult({
          ok: true,
          message: 'Settings written. The board is restarting to apply them.',
          hint:
            'It takes a few seconds' +
            (cfgPending.name ? `, and it comes back as "${cfgPending.name}"` : '') +
            '.' +
            (cfgPending.ssid
              ? ` Its row in the board list shows it joining "${cfgPending.ssid}", ` +
                'then its IP address once it has one - that updates by itself.'
              : ' Its row in the board list updates by itself.'),
        });
      } else {
        setResult({
          ok: false,
          message: outcome.error ?? 'The settings were not stored.',
          hint: outcome.hint,
        });
      }
    } catch (e) {
      const { message, hint } = describeBleError(e);
      addLog(message, 'error');
      setResult({ ok: false, message, hint });
    } finally {
      setBusy(false);
    }
  }, [addLog, cfgPending, selected, stored]);

  const upload = useCallback(async () => {
    if (!selected || !firmware) return;

    const problems = firmware.info.problems;
    if (problems.length > 0 && !armed) {
      // One deliberate second tap rather than a silent block: the inspection is
      // a strong signal, not an oracle, and a BLE upload costs a minute to
      // discover the same thing.
      setArmed(true);
      return;
    }

    setBusy(true);
    setUploading(true);
    setResult(null);
    setProgress(null);
    setCommitted(0);
    setPhase('idle');

    // Settings ride along when asked for. They live in NVS, which no OTA
    // touches, and the reboot at the end of the upload is what puts them into
    // effect - so no second restart is asked for. They are stored once, on the
    // first attempt that gets that far; a retry of the transfer does not store
    // them again. A board too old to have the characteristic is not a reason
    // to stop: the image about to be sent is what adds it, so the settings go
    // in after the upload instead.
    const cfgStage: { state: CfgStage } = {
      state: sendCfg && cfgPending ? 'pending' : 'none',
    };

    cancelRef.current = false;
    const attemptOnce = async (
      attempt: number,
      state: TransferState
    ): Promise<UploadStep> => {
      // A board that holds the transfer carries on from its own count, so the
      // bar is left where it was rather than sent back to zero.
      if (attempt > 1 && !state.resume) {
        setProgress(null);
        setCommitted(0);
        setPhase('idle');
      }
      addLog('connecting…');
      setPhaseText('connecting');

      // One sink, switched between the two state machines that share this
      // link, so notifications arriving during connect are never dropped and a
      // settings acknowledgement never reaches the transfer.
      let sink: ((bytes: Uint8Array) => void) | null = null;
      let dropped: (() => void) | null = null;
      const link = await BoardLink.connect(
        selected,
        (bytes) => sink?.(bytes),
        () => {
          addLog('board disconnected', 'warn');
          dropped?.();
        }
      );
      // START waits until the board has tuned this link - see LINK_TUNE_WAIT_MS.
      const linkedAt = Date.now();
      try {
        addLog(`connected - ${link.chunkSize} bytes per write`);

        // Bluetooth settings only: no CTRL, so no image can go to it. Said
        // before the settings that ride along are written, so the board is
        // left exactly as it was - its settings have a button of their own.
        if (link.hasOtaService === false) {
          addLog('the board has no OTA service - Bluetooth settings only', 'error');
          return noOtaOutcome();
        }

        if (cfgStage.state === 'pending' && cfgPending) {
          setPhaseText('storing the settings');
          const cfgSession = new ConfigSession(link, {
            onLog: addLog,
            onStored: setStored,
          });
          sink = (bytes) => cfgSession.pushStatus(bytes);
          dropped = () => cfgSession.noteDisconnected();
          const cfgOutcome = await cfgSession.apply(cfgPending, false);
          if (cfgOutcome.ok) {
            cfgStage.state = 'stored';
            addLog(
              'settings stored - they take effect when the board reboots into ' +
                'the new image'
            );
            // What was read a moment ago describes a board that is about to
            // reboot into different values, so it is no longer true.
            setStored(null);
          } else if (cfgOutcome.unsupported) {
            cfgStage.state = 'deferred';
            addLog(
              'this board has no settings characteristic yet - the upload adds ' +
                'it, so the settings go in once the new firmware is running',
              'warn'
            );
          } else {
            // If they cannot be stored we stop instead of flashing: a board
            // that comes back on the old network under the old name, having
            // reported success, is worse than a no-op.
            return {
              ok: false,
              stopped: true,
              error:
                'Settings were not stored, so the firmware was not sent: ' +
                (cfgOutcome.error ?? 'the board did not accept them'),
              hint:
                cfgOutcome.hint ??
                'Fix the settings, or turn the settings switch off to upload ' +
                  'firmware only.',
            };
          }
        }

        const session = new OtaSession(
          link,
          firmware.bytes,
          {
            onPhase: (p, text) => {
              setPhase(p);
              setPhaseText(text ?? '');
            },
            onProgress: setProgress,
            onDeviceProgress: setCommitted,
            onLog: addLog,
          },
          { fast: true, state, linkedAt }
        );
        sink = (bytes) => session.pushStatus(bytes);
        dropped = null;
        sessionRef.current = session;
        if (cancelRef.current) session.cancel();
        return await session.run();
      } finally {
        sessionRef.current = null;
        await link.close();
      }
    };

    // From the first connect to the deferred settings write, the upload has the
    // radio to itself: the live list stops listening and drops any background
    // read, and asks the board again once it has had time to reboot.
    const run = async (): Promise<void> => {
      // The desktop backend's policy (src/ota/upload.ts): a link failure gets
      // two more tries, two seconds apart, and a board that holds the transfer
      // is asked to continue it; one still checking its last firmware is
      // waited for. A verdict about the image, or a cancel, is final.
      const outcome = await uploadWithRetries(attemptOnce, {
        id: selected,
        firmware: firmware.bytes,
        onLog: addLog,
        onPhase: (p, text) => {
          setPhase(p);
          setPhaseText(text ?? '');
        },
        cancelled: () => cancelRef.current,
      });

      if (!outcome.ok) {
        setResult({
          ok: false,
          message: outcome.error ?? 'Upload failed.',
          hint: outcome.hint,
        });
        return;
      }

      if (cfgStage.state === 'deferred' && cfgPending) {
        setPhase('done');
        setPhaseText('waiting for the board to come back');
        const deferred = await storeSettingsWhenBack(
          selected,
          cfgPending,
          addLog,
          setStored
        );
        if (!deferred.ok) {
          setResult({
            ok: false,
            message:
              'The firmware was uploaded, but the settings could not be stored ' +
              `afterwards: ${deferred.error ?? 'the board did not come back'}`,
            hint:
              'The new firmware is on the board - do not send it again. Once ' +
              'the board is advertising, set the name and Wi-Fi on their own.',
          });
          return;
        }
        setStored(null);
        setResult({
          ok: true,
          message:
            'Upload accepted, and the settings were stored on the new firmware.',
          hint:
            'The board is restarting once more to apply them.' +
            (outcome.hint ? ` ${outcome.hint}` : ''),
        });
        return;
      }

      setResult({
        ok: true,
        message: 'Upload accepted. The board is rebooting into the new image.',
        hint: outcome.hint,
      });
    };

    try {
      await liveWatch().exclusive(run, { id: selected, settleMs: SETTLE_AFTER_UPLOAD_MS });
    } catch (e) {
      const { message, hint } = describeBleError(e);
      addLog(message, 'error');
      setResult({ ok: false, message, hint });
    } finally {
      sessionRef.current = null;
      setBusy(false);
      setUploading(false);
      setArmed(false);
      setPhase('idle');
      setPhaseText('');
    }
  }, [addLog, armed, cfgPending, firmware, selected, sendCfg]);

  // The rows, in the order boards were first heard, so a row does not jump
  // about as signal strength wanders. The selected board also says when this
  // phone last checked its address.
  const devices = [...devicesRef.current.values()];
  const inRange = devices.filter((b) => b.match && isPresent(b, now)).length;
  const rows = devices
    .filter((b) => isListed(b, now, selected))
    .map((board) => {
      const caps = wifiRef.current.get(board.id);
      const { text, quiet } = rowSubtitle(board, caps, live, now);
      return {
        board,
        sub: text,
        quiet,
        detail: board.id === selected ? checkedLine(caps) : null,
      };
    });

  const pct = progress ? Math.round((progress.sent / progress.total) * 100) : 0;
  const canUpload = !!selected && !!firmware && !busy;
  const problems = firmware?.info.problems ?? [];
  const willSendCfg = sendCfg && !!cfgPending;
  const uploadLabel = busy
    ? 'Uploading…'
    : armed
    ? 'Upload anyway'
    : (problems.length > 0 ? 'Upload (has problems)' : 'Upload over BLE') +
      (willSendCfg ? ' + settings' : '');

  return (
    <View style={s.root}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={s.scroll}>
        <View style={s.header}>
          <Text style={s.title}>ESP32 BLE OTA</Text>
          <Text style={s.sub}>Bluetooth: {btState}</Text>
        </View>

        {/* ------------------------------------------------------- board */}
        <View style={s.card}>
          <View style={s.cardHead}>
            <Text style={s.h2}>1 · Board</Text>
            {/* Asks every board again now and locks nothing - the list keeps
                itself current without it. */}
            <Pressable style={s.btnSmall} onPress={refresh}>
              <Text style={s.btnSmallText}>Refresh</Text>
            </Pressable>
          </View>
          <View style={s.liveRow}>
            <View style={[s.liveDot, watchState === 'on' && s.liveDotOn,
              watchState === 'error' && s.liveDotErr]} />
            <Text style={s.liveText}>
              {watchLine(watchState, inRange) || 'not listening'}
              {watchState === 'error' && watchError ? ` - ${watchError}` : ''}
            </Text>
          </View>

          {rows.length === 0 ? (
            <Text style={s.empty}>
              {live
                ? 'Looking for boards… a powered board shows up here within seconds.'
                : 'Nothing found yet. Press Refresh.'}
            </Text>
          ) : (
            rows.map(({ board: b, sub, quiet, detail }) => (
              <Pressable
                key={b.id}
                style={[s.row, selected === b.id && s.rowSelected, quiet && s.rowQuiet]}
                onPress={() => setSelected(b.id)}
                disabled={busy}
              >
                <View style={s.rowMain}>
                  <Text style={s.rowTitle}>{b.name || '(unnamed)'}</Text>
                  <Text style={s.rowSub}>{sub}</Text>
                  {detail ? <Text style={s.rowDetail}>{detail}</Text> : null}
                </View>
                {!quiet && b.rssi != null ? (
                  <Text style={s.rowRssi}>{b.rssi} dBm</Text>
                ) : null}
              </Pressable>
            ))
          )}
        </View>

        {/* ---------------------------------------------------- settings */}
        <View style={s.card}>
          <Text style={s.h2}>2 · Board settings</Text>
          <Text style={s.cardNote}>
            The Bluetooth name and the Wi-Fi credentials live in NVS, not in the
            firmware image, so they can be changed over the air. Nothing else is
            touched: both app slots, the boot selection and the pairing all
            survive. A blank field is not sent at all, so the board keeps what it
            already has.
          </Text>

          <Field
            label="Bluetooth name"
            value={cfgName}
            onChange={setCfgName}
            placeholder={DEFAULT_DEVICE_NAME}
            limit={CFG_LIMITS.name}
            editable={!busy}
          />
          <Field
            label="Wi-Fi network"
            value={cfgSsid}
            onChange={setCfgSsid}
            placeholder="SSID"
            limit={CFG_LIMITS.ssid}
            editable={!busy}
          />
          <Field
            label="Wi-Fi password"
            value={cfgPass}
            onChange={setCfgPass}
            placeholder="empty = open network"
            limit={CFG_LIMITS.pass}
            editable={!busy}
            secure
            note="Sent only alongside a network name, so the two always match."
          />

          {stored && (
            <Text style={s.storedLine}>
              Board reports: {summarizeStored(stored)}
            </Text>
          )}

          <Pressable
            style={[s.btn, s.btnGhost, (!selected || busy) && s.btnDisabled]}
            disabled={!selected || busy}
            onPress={readSettings}
          >
            <Text style={s.btnText}>Read from board</Text>
          </Pressable>
          <Pressable
            style={[
              s.btn,
              (!selected || !cfgPending || busy) && s.btnDisabled,
            ]}
            disabled={!selected || !cfgPending || busy}
            onPress={writeSettings}
          >
            <Text style={s.btnText}>Change settings over BLE</Text>
          </Pressable>

          <Text style={s.pairNote}>
            {!selected
              ? 'Pick a board in the list first - this goes over the air, so the board has to be running the OTA firmware already.'
              : !cfgPending
              ? 'Fill in a name or a network above to enable the write.'
              : 'The board stores them and restarts to apply them, which takes a few seconds.'}
          </Text>
        </View>

        {/* ---------------------------------------------------- firmware */}
        <View style={s.card}>
          <Text style={s.h2}>3 · Firmware</Text>
          <Pressable style={s.btn} disabled={busy} onPress={choose}>
            <Text style={s.btnText}>
              {firmware ? 'Choose a different .bin' : 'Choose a .bin file'}
            </Text>
          </Pressable>

          {firmware && (
            <>
              <Text style={s.fwName}>{firmware.name}</Text>
              <Text style={s.fwMeta}>{summarize(firmware.info)}</Text>
              {firmware.info.problems.map((p) => (
                <Text key={p} style={[s.note, s.noteErr]}>
                  {p}
                </Text>
              ))}
              {firmware.info.warnings.map((w) => (
                <Text key={w} style={[s.note, s.noteWarn]}>
                  {w}
                </Text>
              ))}
            </>
          )}
        </View>

        {/* ------------------------------------------------------ upload */}
        <View style={s.card}>
          <Text style={s.h2}>4 · Upload</Text>

          {/* The desktop app's "also apply the settings above" checkbox. Both
              changes then ride one visit, and the upload's own reboot applies
              them together - a settings write on its own would ask for a second
              restart for nothing. */}
          <View style={s.switchRow}>
            <Switch
              value={willSendCfg}
              onValueChange={setSendCfg}
              disabled={busy || !cfgPending}
              trackColor={{ false: C.line, true: '#17364a' }}
              thumbColor={willSendCfg ? C.accent : C.muted}
            />
            <Text style={[s.switchLabel, !cfgPending && s.switchLabelOff]}>
              {cfgPending
                ? 'Store the settings above first; this upload\'s reboot applies both'
                : 'Fill in a name or a network above to send settings too'}
            </Text>
          </View>

          <Pressable
            style={[
              s.btn,
              s.btnPrimary,
              !canUpload && s.btnDisabled,
              armed && s.btnDanger,
            ]}
            disabled={!canUpload}
            onPress={upload}
          >
            <Text style={s.btnText}>{uploadLabel}</Text>
          </Pressable>

          {uploading && (
            <Pressable
              style={[s.btn, s.btnGhost]}
              onPress={() => {
                cancelRef.current = true;
                sessionRef.current?.cancel();
              }}
            >
              <Text style={s.btnText}>Cancel</Text>
            </Pressable>
          )}

          {(uploading || progress) && (
            <View style={s.progressWrap}>
              <View style={s.progressTop}>
                <Text style={s.phase}>
                  {PHASE_TEXT[phase]}
                  {phaseText ? ` — ${phaseText}` : ''}
                </Text>
                <Text style={s.pct}>{pct}%</Text>
              </View>
              <View style={s.bar}>
                <View style={[s.barFill, { width: `${pct}%` }]} />
              </View>
              {progress && (
                <Text style={s.stats}>
                  {formatBytes(progress.sent)} / {formatBytes(progress.total)}
                  {'   '}
                  {(progress.bytesPerSecond / 1024).toFixed(1)} KB/s
                  {progress.etaSeconds != null
                    ? `   ${Math.round(progress.etaSeconds)}s left`
                    : ''}
                </Text>
              )}
              {committed > 0 && (
                <Text style={s.stats}>
                  board committed {formatBytes(committed)}
                </Text>
              )}
              {uploading && phase === 'erasing' && (
                <ActivityIndicator color={C.accent} style={{ marginTop: 8 }} />
              )}
            </View>
          )}

          {result && (
            <View
              style={[
                s.result,
                result.ok ? s.resultOk : s.resultErr,
              ]}
            >
              <Text style={s.resultText}>{result.message}</Text>
              {result.hint && <Text style={s.resultHint}>{result.hint}</Text>}
            </View>
          )}

          <Text style={s.pairNote}>
            The board only accepts firmware over an encrypted link, so Android
            shows a pairing prompt the first time — accept it. A dropped link is
            retried on its own; the board keeps its current firmware until the
            new one has fully arrived.
          </Text>
        </View>

        {/* --------------------------------------------------------- log */}
        <View style={s.card}>
          <View style={s.logHead}>
            <Text style={s.h2}>Log</Text>
            <Pressable
              style={[s.btnSmall, log.length === 0 && s.btnDisabled]}
              disabled={log.length === 0}
              onPress={() => setLog([])}
            >
              <Text style={s.btnSmallText}>Clear</Text>
            </Pressable>
          </View>
          <Text style={s.logNote}>
            This session only - nothing is saved on the phone.
          </Text>
          {log.length === 0 ? (
            <Text style={s.empty}>Nothing yet.</Text>
          ) : (
            log
              .slice()
              .reverse()
              .map((l, i) => (
                <Text
                  key={`${i}-${l.msg}`}
                  style={[
                    s.logLine,
                    l.level === 'warn' && { color: C.warn },
                    l.level === 'error' && { color: C.err },
                  ]}
                >
                  {l.msg}
                </Text>
              ))
          )}
        </View>
      </ScrollView>
    </View>
  );
}

/**
 * Pretendard, embedded at build time by the expo-font config plugin in
 * app.json rather than loaded with useFonts - the plugin registers the faces
 * natively, so there is no loading state to render around and no flash of the
 * system font on launch.
 *
 * Every text style names it explicitly. React Native has no cascade: a style
 * that leaves fontFamily out gets Roboto, and the mismatch is invisible in
 * review and obvious on a phone.
 */
const FONT = 'Pretendard';

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  scroll: { padding: 14, paddingTop: 48, gap: 12 },
  header: { marginBottom: 2 },
  title: { color: C.text, fontFamily: FONT, fontSize: 22, fontWeight: '700' },
  sub: { color: C.dim, fontFamily: FONT, fontSize: 12, marginTop: 2 },

  card: {
    backgroundColor: C.card,
    borderColor: C.line,
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
    gap: 10,
  },
  h2: {
    color: C.muted,
    fontFamily: FONT,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1,
    textTransform: 'uppercase',
  },

  btn: {
    backgroundColor: C.card2,
    borderColor: C.line,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 13,
    alignItems: 'center',
  },
  btnPrimary: { backgroundColor: '#17364a', borderColor: C.accent },
  btnGhost: { backgroundColor: 'transparent' },
  btnDanger: { backgroundColor: '#3a1d22', borderColor: C.err },
  btnDisabled: { opacity: 0.45 },
  btnText: { color: C.text, fontWeight: '600', fontFamily: FONT, fontSize: 15 },
  btnSmall: {
    borderColor: C.line,
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 4,
    paddingHorizontal: 10,
  },
  btnSmallText: { color: C.muted, fontFamily: FONT, fontSize: 12, fontWeight: '600' },

  empty: { color: C.dim, fontFamily: FONT, fontSize: 13, textAlign: 'center', paddingVertical: 10 },

  cardNote: { color: C.muted, fontFamily: FONT, fontSize: 12, lineHeight: 17 },
  field: { gap: 5 },
  fieldTop: { flexDirection: 'row', justifyContent: 'space-between' },
  label: { color: C.text, fontFamily: FONT, fontSize: 13, fontWeight: '600' },
  count: { color: C.dim, fontFamily: FONT, fontSize: 11 },
  countOver: { color: C.err, fontWeight: '700' },
  input: {
    backgroundColor: '#0f131c',
    borderColor: C.line,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 10,
    color: C.text,
    fontFamily: FONT,
    fontSize: 15,
  },
  inputOver: { borderColor: C.err },
  fieldNote: { color: C.dim, fontFamily: FONT, fontSize: 11, lineHeight: 15 },
  storedLine: { color: C.accent, fontFamily: FONT, fontSize: 12, lineHeight: 17 },

  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  switchLabel: { color: C.text, fontFamily: FONT, fontSize: 12, lineHeight: 17, flex: 1 },
  switchLabelOff: { color: C.dim },

  row: {
    flexDirection: 'row',
    backgroundColor: C.card2,
    borderColor: C.line,
    borderWidth: 1,
    borderRadius: 10,
    padding: 11,
  },
  rowSelected: { borderColor: C.accent },
  // Gone quiet: still listed for a while, but visibly not answering.
  rowQuiet: { opacity: 0.5 },
  rowMain: { flex: 1 },
  rowTitle: { color: C.text, fontFamily: FONT, fontSize: 14, fontWeight: '600' },
  rowSub: { color: C.muted, fontFamily: FONT, fontSize: 12, marginTop: 2 },
  rowDetail: { color: C.dim, fontFamily: FONT, fontSize: 11, lineHeight: 15, marginTop: 3 },
  rowRssi: { color: C.dim, fontFamily: FONT, fontSize: 11, marginLeft: 8 },

  cardHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  liveRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: C.dim },
  liveDotOn: { backgroundColor: C.ok },
  liveDotErr: { backgroundColor: C.err },
  liveText: { color: C.muted, fontFamily: FONT, fontSize: 12, flex: 1 },

  fwName: { color: C.text, fontFamily: FONT, fontSize: 14, fontWeight: '600' },
  fwMeta: { color: C.muted, fontFamily: FONT, fontSize: 12 },
  note: {
    fontFamily: FONT,
    fontSize: 12,
    lineHeight: 17,
    borderLeftWidth: 3,
    paddingLeft: 9,
    paddingVertical: 5,
  },
  noteErr: { color: '#f3b9bc', borderLeftColor: C.err },
  noteWarn: { color: '#f0d5a3', borderLeftColor: C.warn },

  progressWrap: { gap: 6 },
  progressTop: { flexDirection: 'row', justifyContent: 'space-between' },
  phase: { color: C.text, fontFamily: FONT, fontSize: 13, flex: 1 },
  pct: { color: C.text, fontFamily: FONT, fontSize: 15, fontWeight: '700' },
  bar: {
    height: 9,
    borderRadius: 6,
    backgroundColor: '#0f131c',
    borderColor: C.line,
    borderWidth: 1,
    overflow: 'hidden',
  },
  barFill: { height: '100%', backgroundColor: C.accent },
  stats: { color: C.dim, fontFamily: FONT, fontSize: 11 },

  result: { borderRadius: 10, borderWidth: 1, padding: 11, gap: 4 },
  resultOk: { backgroundColor: 'rgba(63,208,138,0.10)', borderColor: C.ok },
  resultErr: { backgroundColor: 'rgba(242,100,106,0.10)', borderColor: C.err },
  resultText: { color: C.text, fontFamily: FONT, fontSize: 13, fontWeight: '600' },
  resultHint: { color: C.muted, fontFamily: FONT, fontSize: 12, lineHeight: 17 },

  pairNote: { color: C.dim, fontFamily: FONT, fontSize: 11, lineHeight: 16 },
  logHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  logNote: { color: C.dim, fontFamily: FONT, fontSize: 11 },
  logLine: { color: '#b9c1d4', fontFamily: FONT, fontSize: 11, lineHeight: 16 },
});
