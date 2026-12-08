# ESP32 OTA — mobile

Send firmware to an ESP32-C3 over Bluetooth from a phone, and change the board's
name and Wi-Fi network while you are there. React Native + Expo, so the same
codebase covers Android now and iOS when you want it.

Companion to the desktop app in [`../ESP32-Tools`](../ESP32-Tools), which
provisions a blank board over USB. This app does not provision and does not
sign — it sends an already-signed image to a board that is already running the
OTA firmware.

There is also a **browser version** in [`web/`](web/README.md), sharing this
app's protocol, image inspector, transfer state machine and retry policy by
importing them directly. It speaks Bluetooth *and* the board's Wi-Fi OTA
endpoint, and needs no install. Note that Web Bluetooth does not exist on iOS
in any browser, so on iPhone the web version is Wi-Fi only; its README has the
full matrix of what works where.

> **Status: not yet run on a device.** The protocol, the image inspector, the
> transfer state machine, the settings path, the retry policy and the live
> board list are unit-tested (129 tests) and the whole app type-checks against
> the real library types, but nobody has installed this on a phone or pointed
> it at a board. See [Building](#building) — this machine has no Android SDK.

**In step with ESP32 Tools 1.5.0** (and WiFi Setup 2.3.0, which follows it).
The wire protocol, the error table and the decisions around it are transcribed
from the desktop app's backend and updated with it: the board list keeps itself
current and says where each board is on the network; signature verification is
off by default there, so an unsigned image is the normal case here too; a link
that fails is tried again, twice, as the daemon does; settings ride ahead of an
upload and are deferred when the board's firmware is too old to take them; and
the log is for one opening of the app.

## The board list

There is no Scan button. The list keeps itself current for as long as the app
is on screen — `src/ota/watch.ts`, transcribed from the desktop's
`backend/otad/watch.py` — with three things running side by side:

- **A scanner that never stops**, so a board appears a second or two after it
  powers on. One that goes quiet is greyed out after 15 s ("not heard for
  17 s") and dropped after a minute, unless it is the selected board.
- **A read of each board's WIFI characteristic** (`ff04`) over Bluetooth, on a
  schedule set by what the board last said: every 5 s while it is joining a
  network, every 30 s with no network, every 2 minutes once its address
  answers — and at once when it stops answering, in case it moved. `ff04` is
  readable without encryption, so these reads never raise a pairing prompt.
- **A GET /ping to every address a board reports**, every 5 s, from the phone.
  "ready:192.168.0.127:80" is the board's account of its own side of the
  network; whether *this phone* can get there — same Wi-Fi, not a guest network,
  not on mobile data — is a separate fact, so it is measured rather than taken
  on the board's word. One lost ping does not flip a row; two in a row do.

Each row leads with what matters: the board's IP address and firmware
(`192.168.0.127:80 · ble_ota_c3 v1.0.7`), or where it has got to
(`joining "Home" - no IP yet`, `no Wi-Fi set - Bluetooth only`,
`10.69.182.95:8080 · not reachable from this phone`). The selected board also
says when the phone last checked it. **Refresh** asks every board again at
once and locks nothing.

When the list has heard exactly one board for 3.5 s, that board is picked for
you. Not sooner: boards are heard one at a time, so the first one is always
"the only board" for a moment, and picking it then would pick at random on a
bench of four. A tap always wins, and a pick is never replaced.

A board built with ESP32 Tools 1.6.0's "Settings only" (`OTA_SETTINGS_ONLY`
in a product firmware) reports `ready:<ip>:0`: it is on its network, its name
and Wi-Fi change over BLE ("Change settings over BLE"), and it has no OTA
service and no `/ping`. Its row reads `192.168.0.140 · Bluetooth settings
only`; it is never pinged - port 0 is not an address, and is not taken to mean
port 80 either - and is asked again over Bluetooth every 30 s, like a board
with no network. Selected, it says that firmware goes to it over USB.

An upload to such a board stops as soon as it connects, before any settings
that ride along are written, and is not retried: the board's service has no
CTRL characteristic, and no second attempt changes that (the desktop's
`no_ota`). Its name and Wi-Fi still change with "Change settings over BLE",
from the app and from the web page alike. A firmware image built that way is
labelled "Bluetooth settings only, no OTA" when it is picked, with a warning
that every later firmware goes over USB, rather than "keeps OTA".

The log gets a line only when a board's state changes — it joins its network,
moves to a new address, or stops answering. The same answer every few seconds
is not news.

**Anything that needs the radio takes it.** An upload, a settings write or a
settings read goes through `Watch.exclusive()`: the scanner stops and a
background read in flight is abandoned rather than waited for, so the operation
runs exactly as it did before the list existed. Afterwards the list resumes, and
asks the board again once it has had time to reboot — 10 s after an upload, 6 s
after a settings write. The desktop measured a `ff04` read with the scanner
running at 1.6–4.2 s to connect, the same as without it.

The list listens only while the app is in the foreground. A background scan is
throttled by the OS anyway, and costs battery for a list nobody is looking at;
an upload still running when you switch away keeps going.

## Why React Native, and not a web app

The firmware marks its CTRL and DATA characteristics `BLE_GATT_CHR_F_WRITE_ENC`,
so the link must be **bonded** before the board accepts a single firmware byte.

That one fact rules out the browser: Web Bluetooth has no pairing API at all. It
is the same reason the desktop app runs BLE through Python and `bleak` rather
than doing it in Electron — on Windows only WinRT's `PairAsync` can initiate
bonding from code.

Android and iOS both bond *automatically* the first time an encrypted
characteristic is written, so `react-native-ble-plx` works on both without any
explicit pairing call. Nothing in this app initiates pairing; the first CTRL
write is what makes Android show its prompt.

## The protocol

Service `0000ff00-8a3e-4b2c-9d1f-6e5a4c3b2a10`, five characteristics on it:

| Characteristic | Use |
|---|---|
| `…ff01` CTRL | `START` + length, `END`, `ABORT` — always written with a response |
| `…ff02` DATA | firmware chunks, written *without* response in fast mode |
| `…ff03` STAT | notifications: READY, PROGRESS, DONE, ERROR |
| `…ff04` WIFI | the board's network status and IP — read, unencrypted, by the board list |
| `…ff05` CFG | name and Wi-Fi credentials — read, and written with a response |

A transfer is: write `START` with the total length, wait for READY, stream the
image, write `END`, wait for DONE.

**Flow control is the interesting part.** Fast mode writes without response, so
several packets ride each connection interval instead of one round trip per
chunk — the single biggest lever on BLE OTA time. Nothing acknowledges an
individual packet any more, so the sender meters itself against the board's
committed-bytes notifications and never lets more than 16 KB be outstanding.
That ceiling is not arbitrary: exceed the firmware's receive buffer and the board
answers `0x21`. Firmware from ESP32 Tools 1.7.0 on takes a smaller buffer when
RAM is short and says how big in READY; the window then shrinks to half of it.
A progress notification that goes missing is read from STAT instead of stalling
the upload.

Two decisions worth knowing before you change them:

- **A missing DONE counts as success.** The board reboots the instant it accepts
  the image, which can beat the notification out the door. Reporting failure
  there would be a lie.
- **A missing READY does not abort.** Some builds start accepting data without
  ever sending it, so the transfer streams anyway and lets `END` adjudicate.
- **A link failure is retried, a verdict is not.** The desktop daemon gives an
  upload two more tries, two seconds apart, when the connection is what failed
  — a drop, a stall, a connect that never came up — because the board keeps its
  current firmware until `END` is accepted, so starting over is safe. The same
  policy runs here (`src/ota/upload.ts`). Codes `0x02`, `0x03` and `0x11` are
  about the image and come back identical every time, so they end the attempt
  at once; so does a cancel.
- **A lost link is continued, not restarted** (firmware from ESP32 Tools
  1.7.0 on). The board holds a transfer whose link dropped for a minute; the
  next attempt sends `RESUME` and carries on from the board's own count, and an
  attempt that moved the image at least 4 KB does not use up a retry. A board
  that let go answers `0x15` and the upload starts over on the same link.
  Uploading the same image to the same board within two minutes of a failed
  upload also starts with `RESUME`.
- **A board fresh from an update is waited for.** New firmware is on probation
  for its first 30 s and takes no other update. The board says so (`0x16`, with
  the time left) and the app waits, at most twice; older firmware says `0x03`
  instead, which gets one 31 s wait before it counts as final. The web page
  reads `/info` before a Wi-Fi upload for the same reason, and to see whether a
  Bluetooth upload has the board — where the browser lets it read the answer.

## Changing the name and Wi-Fi network

A board that is already running the OTA firmware takes three settings over the
same link that carries firmware: Bluetooth name, Wi-Fi SSID, Wi-Fi password.
They live in NVS rather than in the image, which is what lets them change
without a rebuild — and, here, without a cable. This is the desktop app's
*Change settings over BLE*, on the phone.

Two ways in, both from the fields in **2 · Board settings**:

* **Change settings over BLE** writes them on their own. The board stores them
  and restarts to apply.
* **the switch above Upload** sends them just before a firmware upload, with the
  restart flag off — the reboot at the end of that upload applies both at once,
  so a new build can arrive on a new network under a new name in one visit. If
  the board refuses the settings the firmware is not sent: a board that comes
  back on the old network under the old name, having reported success, is worse
  than a no-op. One refusal is different: a board whose firmware has no
  settings characteristic at all cannot take them *yet*, and the image about to
  be sent is what adds it — so the upload goes ahead, the app waits for the
  board to advertise again, and stores the settings on the new firmware with a
  restart of their own. This is the desktop daemon's behaviour, step for step.

A settings write on its own gets three attempts when the link is what failed,
as the daemon's does; a verdict from the board — a device code — is final.

A blank field is not sent at all, so the board keeps what it has: to change only
the Wi-Fi password, fill in the SSID and the new password and leave the name
empty. An SSID with an empty password means an open network. The password is
only ever sent alongside an SSID, because the pair has to stay consistent — a new
SSID next to the old password leaves the board unable to associate, and so no
longer reachable over the transport you would use to fix it.

Unlike a USB provision this touches nothing but those three keys: both app slots,
`otadata` and — the part that matters day to day — the board's Bluetooth bonds all
survive, so the phone does not have to pair again.

**Read from board** shows what it is currently holding. The app reads before
every write too, which is how a board running firmware too old for this is
diagnosed *before* anything has been sent to it. The password itself is not
readable over any transport; the firmware answers with one byte for "a password
is stored" or "none".

The limits are in **bytes of UTF-8**, not characters — 26, 32 and 63 — so each
field shows a byte count. A nine-syllable Hangul name is 27 bytes, and counting
characters would send it only for the board to answer `0x31` after a connect, a
bond and a write.

Two things this cannot do:

- **Older firmware has no `ff05` at all.** That is reported as exactly that,
  with the remedy: upload a current image first — an upload this app can do
  wirelessly, after which settings work from here.
- **It is BLE only, deliberately.** The characteristic is `WRITE_ENC`, so the
  link has to be bonded and encrypted first, which is the one gate the board
  really has. An HTTP endpoint on the LAN would let anything on the network move
  the board onto another access point.

## Layout

```
src/lib/bytes.ts         base64, UTF-8, little-endian
                         helpers                            (pure)
src/lib/gate.ts          an awaitable flag, and a race
                         across several of them             (pure)
src/ota/protocol.ts      UUIDs, opcodes, status decoder,
                         the device error table             (pure)
src/ota/image.ts         what an .esp app image says
                         about itself                       (pure)
src/ota/config.ts        the settings TLV, and what may
                         go in it                           (pure)
src/ota/session.ts       the transfer state machine         (pure, over an interface)
src/ota/configSession.ts the settings write                 (pure, over an interface)
src/ota/advert.ts        which advertisements are boards    (pure)
src/ota/endpoint.ts      ff04's status, and a /ping check
                         of the address it gives            (pure, fetch passed in)
src/ota/watch.ts         the live board list: schedule,
                         scanner, radio handover            (pure, over an interface)
src/ota/boardList.ts     what the rows and the log say      (pure)
src/ota/firmwareFile.ts  picking and reading a .bin         (expo-file-system)
src/ble/transport.ts     react-native-ble-plx adapter,
                         and the list's radio               (native)
App.tsx                  the one screen
assets/fonts/            Pretendard, embedded at build time
```

Type is **Pretendard**, embedded by the `expo-font` config plugin in `app.json`
rather than loaded with `useFonts` — the faces are registered natively, so
there is no loading state and no flash of Roboto on launch. Three weights,
400/600/700, which is all the styles use. It is the same family the desktop
apps and the web app set, and it carries Hangul: a board may be named in
Korean, which is why the settings fields count UTF-8 bytes rather than
characters.

The split is deliberate. Everything above `firmwareFile.ts` has no React Native
or Expo import, which is what makes the part that can be *silently* wrong — the
wire protocol and the flow control — testable in plain node with a fake board.
`session.ts` talks to an `OtaIo` interface, never to a BLE client.

## Testing

```bash
npm test        # 129 tests, all front ends
npm run typecheck
```

The tests compile the pure modules to CommonJS (`tsconfig.test.json`) and run
them under `node --test`. They cover base64 at every length that exposes a
padding bug, the status decoder including truncated packets, image inspection
(signed, unsigned, wrong chip, OTA service missing, an `.elf` picked by
mistake), and the state machine against a fake board that can withhold
acknowledgements, reject START, error mid-stream, or go quiet.

The settings path is tested the same way, and for the same reason — its failure
mode is a board on a network that does not exist. UTF-8 is checked against
Node's own encoder at every length that matters, the payload is checked against
the byte-for-byte shape in `ota_cfg.h` (including the 129-byte maximum the
firmware sizes its buffer for), and the write runs against a fake board that
validates before it stores, refuses while busy, answers with device codes, has
no settings characteristic at all, or drops the link before acknowledging.

That last group earned its keep. The suite originally took 30 seconds because a
rejected START sat unread for the full 30-second READY timeout — every wait
watched a single gate, so an error arriving during one was invisible until the
timeout expired. On a phone that is half a minute of "Erasing" before being told
the board has no OTA partition. Racing each wait against the failure gate cut
the suite to 0.3 s, and there is a regression test asserting a rejected START
returns in under two seconds.

The board list is tested the way the desktop tests its own (`tools/watch-check.py`,
whose checks are ported one for one): the schedule with a fake clock — who is
asked, when, how failed reads back off, why one lost ping is not a lost board,
a late answer from an address the board has since left — and the radio with a
fake one, for the property that matters most: an upload that needs the radio
gets it at once, not after a background read has finished taking its time. The
`/ping` check runs against real HTTP servers on the test machine, one for each
thing it has to tell apart: the OTA firmware, one from before `/ping`, a
project's page server that answers every path with HTTP 200, and an address
where nothing answers at all.

## Building

**This project has never been compiled.** There is no Android SDK, no Gradle and
no `adb` on the machine it was written on, and its Java is 1.8 where modern
Android Gradle wants 17+. `npx expo prebuild` was run to verify the config plugin
chain produces the right `AndroidManifest.xml`, which it does — but that
generates files, it does not compile them.

Two ways forward.

### Cloud build — no Android SDK needed

```bash
npm install -g eas-cli
eas login                       # a free Expo account
eas build -p android --profile preview
```

`preview` produces an installable **APK** (`eas.json`). EAS returns a download
link; put it on the phone and install it. `development` builds a dev client if
you want Metro's fast refresh against a real board.

### Local build

Install Android Studio and a JDK 17+, then:

```bash
npx expo run:android
```

`react-native-ble-plx` is a native module, so **Expo Go will not work** — it has
to be a dev build or a real build.

## Permissions

Handled at two levels, and they have to agree:

- The `react-native-ble-plx` config plugin runs with `neverForLocation: true`, so
  the manifest gets `BLUETOOTH_SCAN` with that flag and caps
  `ACCESS_FINE/COARSE_LOCATION` at `maxSdkVersion="30"`.
- `requestBlePermissions()` therefore asks for `BLUETOOTH_SCAN` +
  `BLUETOOTH_CONNECT` on API 31+, and `ACCESS_FINE_LOCATION` below it. API 31
  split Bluetooth out of location; before it, scanning genuinely needed the
  location permission.

The generated manifest was checked against this — it is easy to write runtime
requests for a permission the manifest never declared, and the failure looks
like a Bluetooth bug.

The board list's `/ping` is plain HTTP to a LAN address — the firmware has no
certificate — and Android refuses cleartext traffic from release builds by
default, so every ping would fail as "not reachable" with nothing on the air.
`expo-build-properties` sets `usesCleartextTraffic` for that (checked with
`npx expo config --type introspect`). On iOS, `NSAllowsLocalNetworking` does the
same for App Transport Security, and `NSLocalNetworkUsageDescription` is the
text of the local-network prompt iOS 14+ shows before the first ping.

## Known risks

- **New Architecture.** Expo 57 / RN 0.86 default to it and offer no opt-out
  flag, while `react-native-ble-plx` 3.5.1 is still a legacy (Paper) module with
  no `codegenConfig`. RN 0.86 ships the TurboModule interop layer that exists to
  carry exactly such modules, so this is expected to work — but only a real build
  proves it. If it fails, that is the first thing to look at.
- **iOS is untested and unbuilt.** The code paths are there and CoreBluetooth
  bonds the same way, but iOS needs a Mac or an EAS build, and MTU is smaller
  (~185 vs Android's 517), so transfers will be slower.
- `expo-dev-client` pulls `SYSTEM_ALERT_WINDOW` and `VIBRATE` into the manifest.
  Drop the dependency for a store build if you would rather not declare them.

## Signatures, and why 0x11 can still happen

The desktop toolchain builds with signature verification **off**: these are
internal boards with no eFuses burned, so the signature never protected anything
a USB cable could not already reach, while a key that drifts out of step with
the fleet strands it. A board flashed from that toolchain takes any image it is
sent, and every image it produces is unsigned. The inspector here therefore
treats an unsigned image as the expected shape — a warning, not a problem — and
labels it `unsigned` in the summary; an image that still carries a signature
block is labelled `signed`. Wrong chip and a missing OTA service remain the
things that stop an upload or ask for a second tap.

`0x11` is still possible. A board last flashed while verification was on keeps
verifying the next update and rejects an unsigned one after the whole transfer.
The fix is one USB provision with the desktop app, after which it takes
unsigned updates. Otherwise `0x11` means the image was truncated or corrupt.

## The log

The log is for one opening of the app. It is held in memory only — nothing is
written to the phone, least of all the Wi-Fi password — and it starts afresh
when the app is brought back from the background, unless an operation is still
running, whose lines are what you came back for. **Clear** empties it by hand.
