## ProductionAIO inefficiency audit (feat/rust-core = origin/main)

Read-only; nothing was edited. Nothing here is measured: there are no build artifacts or `node_modules` in this worktree, so installer sizes and timings are not quantified.

## High

**H1. Gamepad sends a PTZ command every animation frame, into a serial queue**
- Evidence:
  - `src/components/GamepadController.jsx:250-273` calls `onPTZMove` every rAF tick while the stick is deflected (about 60/s), with no dedupe. Zoom does the same at `:283`.
  - The on-screen joystick does dedupe (`src/components/V1Workspace.jsx:55-56`).
  - Each command takes this path: `App.jsx:1115-1132` → `App.jsx:156` invoke → `main.js:1817` `console.log` of the full args → one-at-a-time queue (`main.js:1615-1668`) → JSON → ZMQ → `py_backend/main.py:1801` → two prints (`main.py:601`, `visca_client.py:402`) → `client.pantilt`.
  - `visca_over_ip` then blocks for the camera's ACK, up to 0.1 s (`camera.py:26`, `:58-68`). I read the Homebrew copy of the library, not the pinned 0.5.1 build.
- Why it matters: if a camera ACKs slower than about 16 ms, or drops ACKs, the queue grows. The stop command waits behind stale moves, so the camera keeps panning after the volunteer lets go.
- Fix: dedupe on (direction, speed) in the gamepad as the joystick does, coalesce to the latest move per camera in `main.js`, let stop jump the queue, and drop the per-command logs.
- Effort: S.

**H2. `PING_DEVICES` runs `ping` subprocesses inside the REP loop every 5 s**
- Evidence: `main.py:1396-1430` pings the ATEM and each camera sequentially (1 s wait, 3 s timeout). It is triggered by `App.jsx:1661` with `POLL.DEVICE_PING` = 5000 (`constants.js:104`). The loop is strictly serial (`main.py:1794-1820`).
- Why it matters: one unplugged camera freezes every cut, PTZ move and fader for at least 1 s out of every 5, and each further offline device adds another second.
- Fix: move pings to a background thread that caches results, and have the command return the cache.
- Effort: S.

**H3. A single REP socket serialises all devices**
- Evidence: `main.py:1794-1820`, and the matching single-flight queue in `main.js:1615-1668` with a 10 s receive timeout that resets the socket (`:1635-1660`).
- Blocking handlers include:
  - go2rtc startup, which polls up to 30 × 0.1 s (`go2rtc_manager.py:136-153`);
  - the GoStream connect, with a 10 s socket timeout (`gostream_client.py:195`);
  - audio calls of 5-10 s (`audio/runtime.py:242-257`).
- Why it matters: opening a camera preview or connecting a mixer stalls switching.
- Fix: short term, push slow handlers onto worker threads and reply immediately. The proper fix is request ids with a ROUTER/DEALER pair.
- Effort: M.

## Medium

**M1. In-browser Babel on every launch**
- Evidence: `src/index.html:15` loads `vendor/babel.min.js` (3.1 MB). Lines `:18-28` load 11 `text/babel` files, including `App.jsx` (142 KB) and `V1Workspace.jsx`, which are transpiled at each start.
- Why it matters: slower cold start on booth machines, and no minified or tree-shaken bundle.
- Fix: precompile with esbuild at build time and keep the globals.
- Effort: S-M.

**M2. ATEM state is polled at 500 ms through the same queue**
- Evidence: `App.jsx:1617-1641`, although a push event stream already exists (`main.js:979`, `1069-1070`). Each poll calls `setAtemState` and builds a new `sourceLabels` object (`App.jsx:1621-1633`).
- Why it matters: it re-renders the 2,910-line `App` twice a second (50 `useState`, 3 memo hooks) and competes with PTZ in the queue.
- Fix: push tally over the event stream; only set state when it changed.
- Effort: M.

**M3. Synchronous zombie-kill before every backend spawn**
- Evidence: `main.js:670-714`, called at `:726`. It runs `lsof` three times plus `sleep 0.5` on Mac, and `netstat`/`taskkill` on Windows, all with `execSync` on the main thread. There is also a 5 s blind fallback if the port line is missed (`main.js:913-919`).
- Fix: make it async, and only run it if the bind fails.
- Effort: S.

**M4. Recording keyframes copy the whole array per move**
- Evidence: `App.jsx:1117-1124`. Combined with H1 that is 60 state updates a second, each copying a growing array, while recording.
- Fix: keep keyframes in a ref.
- Effort: S.

**M5. Possible unlocked concurrent access to a camera (not fully traced)**
- Evidence: `main.py:604` calls `send_visca_command` directly, and `visca_client.py:344` reads the client without a lock, while the arbiter writes from the autotrack thread (`ptz_arbiter/arbiter.py:83-95`).
- Why it matters: both share one UDP socket and sequence counter, so they could interleave. I did not confirm this end to end.
- Effort: S to route manual moves through the arbiter.

## Low

- **L1. Duplicate polls.** `GET_JOIN_CODE` every 10 s (`App.jsx:2259-2274`) overlaps `QUERY_RELAY_STATUS` in the 10 s health tick, which makes three requests per tick (`main.js:1700-1765`). Effort S.
- **L2. Both go2rtc architectures ship in each Mac build.** `package.json:150-158`. Effort S, with a per-arch filter.
- **L3. Whole `node_modules` shipped.** `package.json:54` includes `node_modules/**/*`. Whether zeromq carries prebuilds for other platforms could not be checked here.
- **L4. PyInstaller spec is lean.** No torch, opencv or polars; numpy and cv2 are excluded (`paio-backend.spec:95-99`). Two side effects:
  - autotrack cannot run in packaged builds;
  - top-level modules ship twice, once as data files (`:18-25`) and once in the archive.
- **L5. Mock console imported in production.** `audio/__init__.py:97` (29 KB), inside eager imports at `main.py:140-196`. Minor.
- **L6. Legacy surfaces.**
  - `src/license-gate.legacy.html` is not referenced in `main.js` but ships via `src/**/*` (7 KB).
  - The auth gate (`main.js:664`), the recheck interval (`main.js:507`) and `relay-credential.js` become dead weight once paid plans and the relay are sunset.

## Rust migration view

- **Port first: VISCA.** It is the simplest wire format and sits on the hottest path. Owning the socket removes the 0.1 s blocking ACK wait and allows a per-camera task with latest-wins coalescing.
- **Then ATEM.** This replaces PyATEMMax, which `atem_client.py:217` notes leaks threads, and allows pushed tally (M2).
- **Then GoStream and X32 OSC.** Port `audio/x32.py` last; at 96 KB it is the largest and already async.
- **Keep in Python: autotrack.** It needs torch and ultralytics and is not bundled today. Run it as an optional sidecar that submits moves through the arbiter.
- **Keep the seam.** A Rust binary can drop in behind `main.js` unchanged if it keeps:
  - the ZMQ JSON `{type, data}` → `{status, …}` shape;
  - the `__ZMQ_PORT__` stdout handshake (`main.js:879`);
  - the event stream.
- **Add an optional request id.** Without one, the serial queue in `main.js:1615` caps concurrency whatever the backend is written in.
- **Order of work.** H1, H2, M1 and M3 are all small JS/Python fixes and deliver most of the operator-visible latency win before any Rust is written. Rust's real payoff is H3 and dropping the Python runtime from the installer.

Memory: nothing needed saving from this session; the read-only constraint was specific to this audit.
