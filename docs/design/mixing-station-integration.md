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

The reader is **not registered as an AudioConsole adapter, exposed through IPC, or included in a visible app panel yet**. The existing AudioConsole meter contract assumes dBFS, while this API's exact reference and tap have not been established; do not silently relabel these values. A runtime facade must serialize snapshot access on the audio event loop. Validate session ownership and cleanup on project changes before routing this through local/remote command dispatch.

Tests use selected fields from Jordan's actual FOH L report in `tests/audio/fixtures/mixing-station-sq-foh-l.json`, with simulated transport for disconnects, stale data, request timeouts, wrong subscription IDs, invalid payloads and reconnect cleanup. The Python reader itself has not been run on the church MacBook; successful live evidence is from the standalone Node inspector.
- The development Mac Mini is at home. It must not probe the church's private IP from its own network.
- Previous MIDI GET returned mute false / raw fader 0 for logical CH1. A guarded mute test failed read-back. MIDI writes remain unverified; the Mixing Station path does not resolve that failure by itself.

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
