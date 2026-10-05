# Mixing Station integration

Goal: PAIO meters and controls for the church SQ-6, followed by other supported consoles including Avantis. The initial transport is Mixing Station Desktop's supported API, with Mixing Station kept running on the computer at the venue. This is not a native SQ protocol implementation.

## Confirmed setup

- Operator reports SQ-6 firmware 1.5.4 r3979 at 192.168.1.195 on the church AV network, SLink sources.
- Mixing Station installed on the church MacBook; HTTP REST moved to port 8081 after finding PAIO's backend already listening on IPv4 127.0.0.1:8080.
- Captured output from 5af1f1f: connected state, 15,493 parameter paths, `ch.0.cfg.name = Bishop`, channel color 7, levelData.-1 level -90 dB, gain alias 28 dB and trim alias -1.328125 dB. These are read-backs; no writes have been verified.
- 29 meter messages had the exact shape `{"path":"/console/metering2/0","body":{"v":-109.99609}}`. This finite scalar is now supported for this single type-0 subscription alongside the documented nested-array form. No unit rescaling is applied. Do not extrapolate scalar mapping to multichannel requests.
- Jordan confirmed Bishop matches CH1. Screenshot shows CH11 FOH L with signal; next candidate is API index 10, with returned label to be checked. CH1's steady near-floor reading does not verify signal movement or meter tap position.
- Follow-up e4b2309 capture verifies index 10 label **FOH L**, active true, stereo false, mix.on true, fader -1.5195322 dB. All 29 meter messages decoded as finite scalars; first -14.003906, last -13.1640625, minimum -18.097656, maximum -10.2109375 dB. No unknown payloads. This establishes changing meter data associated with the requested channel; exact tap/reference, effective DCA mute and writes still require separate validation.

## Read-only backend transport milestone

`py_backend/modules/audio/mixing_station.py` now contains `MixingStationReader`. It uses the existing websockets dependency, one loopback connection, and a bounded bank of up to 16 discovered channel indexes. Each meter has a separate single-index subscription to avoid guessing how scalar payloads map in multi-index requests. Fixed channel parameters are read initially and refreshed every two seconds; meters stream at a requested 100 ms interval. Snapshots perform no network I/O. Missing/malformed meter values and meters older than one second become unknown, not silence. Loss of console or API connection invalidates current readings. Explicit reconnect discards old state, and there are no setters or command replay.

## Compact desktop panel and session lifecycle

The desktop workspace now includes a read-only audio panel beneath ATEM. Connect explicitly to Mixing Station on the venue computer (HTTP REST port defaults to 8081). It shows eight channels at a time, discovered channel banks, names, meters and selected-channel fader/on read-backs. Up to two operator-selected channels can be pinned above the bank so their meters remain available after switching banks. These are discovered channel indexes, not an assumed master/output mapping. At narrow widths, the selected fader readout remains visible while repeated per-strip fader labels hide. Keyboard events inside the panel do not trigger workspace switcher shortcuts.

The panel polls one cached bank snapshot every 200 ms, with no overlapping snapshot requests. Its state is local to the component, so meter samples do not repaint the whole workspace. Stalled IPC invalidates the frame after 1.2 seconds; individual meter data becomes unknown after one second. Unknown readings are never displayed as silence. Bank or pin changes retain shared channel subscriptions on the same socket. Removed channels are cleared individually; newly selected channels load their metadata and meters. Pinned meters remain available during this transition, subject to the normal freshness limits. Pins are retained across bank changes in the current session and cleared on disconnect/project change. At most ten unique channels are subscribed (eight bank channels plus two pins); a channel appearing in both is subscribed only once. Console state and metadata refresh every two seconds.

`MixingStationService` serializes reads and lifecycle operations on its dedicated audio event loop. Connection and bank transitions run asynchronously, keeping snapshot dispatch available while new channel metadata loads. One visible panel owns a random session token. Wrong/old tokens cannot read, change banks or close a newer session. Leaving the project, backend shutdown, explicit disconnect, or ten seconds without requests closes the reader. Reconnecting requires an explicit action and does not replay commands.

Four commands are wired through the existing desktop/backend dispatch: `MS_AUDIO_CONNECT`, `MS_AUDIO_SNAPSHOT`, `MS_AUDIO_BANK`, and `MS_AUDIO_DISCONNECT`. No mixer setter is implemented. The token isolates panel lifecycles; it is not a replacement for transport authentication. Existing local REST and optional direct-bridge authentication behavior is unchanged. Remote relay operation and permissions have not been validated for this feature; this milestone targets the local desktop at the venue.

This remains separate from the AudioConsole adapter interface because that interface assumes dBFS. Values here retain the API's dB units; exact reference, tap and effective DCA mute remain unverified. The reported channel on/off value is not a guarantee of audible output.

### Validation on 2026-09-20

- 680 Python tests passed, 8 skipped; 45 desktop tests passed, including parsing every renderer script with the shipped compiler.
- Reader/session tests cover invalid values, stale readings, socket loss, request timeouts, token isolation, abandoned-session cleanup, slow bank close, cancellation, runtime shutdown/restart and unsupported writes.
- A real loopback WebSocket server test uses the operator-captured FOH L values, verifies read-only wire traffic and disconnect/reconnect invalidation. It simulates Mixing Station, not hardware.
- Headless Chrome against `tests/fixtures/mixing-station-preview.html`: connected bank 9–16, FOH L selection, 320px layout, keyboard isolation, stalled IPC and unmount cleanup passed with no browser errors. Fixture data is explicitly labeled simulated and cannot contact hardware.
- The Python reader and visible panel have **not** been run against the church SQ. Live evidence remains the operator's standalone Node inspector report. Avantis and control writes are unverified.
- The development Mac Mini is at home; never probe the church's private IP from that network.

### Pinned-channel milestone — 2026-09-27

- Added two compact pinned channel meters above the eight-channel bank, with a selected-channel Pin/Unpin button and a two-pin limit. Names are taken from the console; no output role is guessed.
- Backend validates pin types, limits, uniqueness and discovered indexes. Invalid requests or wrong session tokens cannot replace the active reader. Lost console connections require explicit reconnect.
- 685 Python tests ran successfully (8 skipped); 45 desktop tests passed. Browser fixture verified pinning FOH L/R, switching to channels 17–24, selecting a pinned channel, unpinning, the two-pin limit, 320px layout, keyboard isolation, stale readings, reconnect reset and unmount cleanup. No browser errors. All UI data was simulated; no mixer writes or hardware connections.
- Pins are session-only. The October 5 milestone below removes the bank-change reconnect. Saved per-project channel assignments remain a follow-up after console identity/reconnection behavior is validated.

### Continuous pinned meters — 2026-10-05

- Bank changes keep one socket and retain subscriptions for shared channels, including pins. Removed subscriptions are cleared using the documented empty `params` list; new subscriptions use fresh IDs so delayed messages from an earlier visit cannot revive old readings. No mixer-control writes are introduced.
- Snapshot dispatch remains available during loading. Bank/pin actions are disabled while switching, but retained meters keep updating. A failed transition invalidates readings and requires explicit reconnect; there is no automatic command replay.
- 692 Python tests ran successfully (8 skipped), and 45 desktop tests passed. Loopback WebSocket simulation covers same-connection bank replacement and individual unsubscribe; delayed-response tests verify retained meter updates, stale subscription rejection, failure invalidation, concurrent polling and cancellation. Headless Chrome verifies two moving pins during a deliberately slow bank transition, hidden old-bank strips, disabled bank actions, 320px layout, stalled IPC, reconnect reset and unmount cleanup. All these checks use simulations, not the church console.
- The browser regression is saved in `tests/browser/mixing-station-banks.cjs`; serve this repository on loopback port 8867 and run it with Playwright and Chrome available. The fixture has a Slow banks toggle for manual inspection.
- Next venue check must establish that the installed Mixing Station version honors subscription replacement/clearing and preserves FOH L/R updates. The previous inspector capture does not validate this new behavior.

### Bridge-first scope

Mixing Station stays running on the venue computer for this integration. PAIO owns the operator interface. Native console protocols are a separate future project and are not required to build this interface.

1. **Monitoring:** compact meters below ATEM, banks and two pinned channels (implemented in this draft; venue panel validation pending).
2. **Basic control:** selected-channel fader and individual on/off, actual API limits, requested versus read-back values, stale/disconnected lockout, and authenticated command ownership. Stage these against a chosen test channel before live use.
3. **Mix workflow:** verified bus/output mapping, sends, DCAs, stereo/link handling and useful named groups. Discover each console's exposed definitions before showing controls.
4. **Processing:** pan, preamp, EQ and dynamics where the connected console exposes suitable definitions. Routing and scene recall remain deliberate separate actions.
5. **Remote operation:** authenticated relay ownership, feedback, bounded traffic and reconnection tests; independently validate Avantis and packaged Mac builds.

### Venue acceptance / next control milestone

Run this development branch on the church MacBook with Mixing Station connected to the SQ and HTTP REST enabled on 8081. Open the PAIO project, connect audio, select channels 9–16, and compare CH11 FOH L's name, fader, on state and moving meter against Mixing Station. Pin FOH L (and FOH R after verifying its label), switch to channels 17–24, and verify the pinned meters keep updating while the new bank loads. Verify old-bank strips disappear and the selector becomes available again when loading finishes. Close Mixing Station and verify both pinned and bank meters become unavailable; reconnect explicitly. No mixer-control actions should be sent by this milestone.

Next discover actual definitions/ranges and validate fader/mute writes plus read-back on an operator-selected test channel. Then add the selected-channel control area, explicit pending/confirmed/error states, pinned output meters, buses/sends, DCAs, stereo/link behavior and processing where supported. Keep routing/scene recall as explicit actions. Do not enable remote writes until ownership and authorization have independent tests.

## Discovery tool

Run `node scripts/mixing-station-inspect.cjs --port 8081` on the church MacBook using Node 22+. Connect Mixing Station to the real SQ first, rather than offline mode. Leave PAIO's backend on port 8080.

Use `--index 10` to inspect channel index 10 (expected CH11 FOH L; verify returned name). Index defaults to zero and must have parameter paths in the actual discovery tree. The inspector reads only one channel's selected parameters and subscribes to only one meter index. Primary channel name, color, active/stereo flags and mix controls are prioritized over duplicate level aliases.

The tool connects only to loopback, reads app state, discovers parameter paths, reads up to 12 selected channel values and definitions, then samples the selected type-0 meter at 100 ms for three seconds. It sends no fader, mute, patch, scene, console-connect, or other mixer-control requests. Closing its dedicated WebSocket ends the subscription. Its report contains parameter paths and selected channel values, saved to a new private temporary folder; terminal output is bounded.

The local tests simulate the API. Actual SQ/API compatibility, channel identity, and live meters still require the operator's result. No samples is distinct from low signal. Unexpected meter payloads now preserve the metadata report and up to three raw message excerpts of 2,048 characters each; they are not decoded speculatively or represented as silence. The CLI exits with status 2 after printing a report when metering is unverified. Index 0 is not assumed to be a surface strip or physical socket. API app state alone does not establish that the operator selected a live console instead of offline mode.

## Implementation sequence

1. Capture actual path tree, parameter units/ranges, labels and live meter sample. Confirm logical channel identity against Mixing Station. Inspect the local API explorer if endpoint/schema differences occur.
2. Build a capability-driven adapter with connection state, read-only snapshots, meter subscriptions, reconnection and stale-data handling. Disable unsupported controls; do not invent meters or control ranges.
3. Add compact audio panel below ATEM, showing channel names and meters, pinned master, channel banks, and one selected-channel control area. Meter rendering must not rerender the entire workspace per sample.
4. Verify individual mute and fader write/read-back on an operator-selected test channel. Then enable authenticated PAIO controls, distinguishing requested versus confirmed values. Disconnects disable writes; reconnect must never replay queued control changes.
5. Add buses/sends, DCAs, stereo/link behavior, pan, preamp and processing only as exposed and validated. Treat patching and scene recall as explicit actions with their own checks. Verify remote relay ownership and permissions before forwarding controls.
6. Validate the Avantis independently. Complete integration means supported capabilities with verified mappings, not a promise that every manufacturer function is exposed by the API.

## Sources

- [Mixing Station APIs](https://mixingstation.app/ms-docs/use-cases/apis/): supported transport, meter format, local API explorer.
- [App states](https://mixingstation.app/ms-docs/use-cases/app-states/): connection lifecycle.
- [SQ specifics](https://mixingstation.app/ms-docs/mixers/ah/sq/): connection limits.
- [Companion API client](https://github.com/bitfocus/companion-module-devcore-mixingstation/blob/master/src/ms/MixingStation.ts): endpoint names and path-tree schema reference. Inspector implementation is independently written.
