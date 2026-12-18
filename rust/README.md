# ProductionAIO Rust core

An incremental Rust port of `py_backend/`, one protocol client at a time.
Nothing here ships yet. The Electron app and Python backend still run every
command.

## Strategy

- **Keep the seam.** `main.js` talks to the backend over the ZMQ JSON command
  protocol (`tcp://127.0.0.1:5555`, `PTZ_MOVE`, `ATEM_COMMAND`, ...). A Rust
  backend replaces Python behind that seam, so the UI and `main.js` don't
  change while the port is underway.
- **Sans-IO first.** Frame/packet codecs are pure functions with golden
  vectors captured from the shipping Python stack, so the wire format can't
  drift. Transports sit on top.
- **Port order** follows latency and size wins: VISCA → ATEM → GoStream →
  X32 → the ZMQ command loop. Autotrack (torch/YOLO) stays in Python until
  last.

## Crates

| crate | status | replaces |
|---|---|---|
| `paio-visca` | frames, brand dialects, VISCA-over-IP packets, non-blocking UDP transport; 50 tests | `modules/visca_client.py`, `modules/visca_brands.py`, `visca_over_ip` |

## Known parity quirk (deliberately preserved)

`visca_over_ip` 0.5.1 encodes the tilt direction as `negative → 01`,
`positive → 02`. Sony's spec says `01` = Up, so the app's "up" is spec-Down on
the wire. Cameras in the field are calibrated to what ships today, so the port
keeps it. See `paio-visca/src/frame.rs` `pantilt`.

## Run

```sh
cd rust && cargo test && cargo clippy --all-targets -- -D warnings
```
