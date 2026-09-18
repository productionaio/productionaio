# Mixing Station integration

Goal: PAIO meters and controls for the church SQ-6, followed by other supported consoles including Avantis. The initial transport is Mixing Station Desktop's supported API, with Mixing Station kept running on the computer at the venue. This is not a native SQ protocol implementation.

## Confirmed setup

- Operator reports SQ-6 firmware 1.5.4 r3979 at 192.168.1.195 on the church AV network, SLink sources.
- Mixing Station installed on the church MacBook; HTTP REST moved to port 8081 after finding PAIO's backend already listening on IPv4 127.0.0.1:8080. Port 8081 reached the API and delivered a meter message, but its exact payload remains unknown because the first inspector rejected its shape.
- The development Mac Mini is at home. It must not probe the church's private IP from its own network.
- Previous MIDI GET returned mute false / raw fader 0 for logical CH1. A guarded mute test failed read-back. MIDI writes remain unverified; the Mixing Station path does not resolve that failure by itself.

## Discovery tool

Run `node scripts/mixing-station-inspect.cjs --port 8081` on the church MacBook using Node 22+. Connect Mixing Station to the real SQ first, rather than offline mode. Leave PAIO's backend on port 8080.

The tool connects only to loopback, reads app state, discovers parameter paths, reads up to 12 selected channel-index-zero values and definitions, then samples meter type 0/index 0 at 100 ms for three seconds. It sends no fader, mute, patch, scene, console-connect, or other mixer-control requests. Closing its dedicated WebSocket ends the subscription. Its report contains parameter paths and selected channel values, saved to a new private temporary folder; terminal output is bounded.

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
