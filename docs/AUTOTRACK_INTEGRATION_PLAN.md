# Supervision Autotrack — Integration Plan (Phase 1 findings)

> Branch: `feat/supervision-autotrack` (dev repo, off `dev-origin/main` @ `9bbc25e`).
> This doc is the Phase-1 scouting output that drives the Phase-2 scaffold. It is
> committed to the **feature branch only**, never to `main`.

## Goal (MVP)

A per-camera person-tracking PTZ loop: read one camera's video → detect people
(YOLOv11n + Supervision ByteTrack) → pick one subject → map bbox offset to VISCA
pan/tilt velocity with dead-zone + smoothing → drive the existing PTZ path.
Frontend gets an "AI Track" on/off toggle per camera. Off ⇒ loop stops, camera
holds position.

---

## 1. Existing infrastructure (where things live)

### 1a. PTZ / VISCA control path  ✅ reuse as-is

- **Driver:** `py_backend/modules/visca_client.py`.
- **Send function:**
  `send_visca_command(camera_id, direction, speed=5, pan_speed=None, tilt_speed=None, pan_direction=None, tilt_direction=None)` (visca_client.py:287).
  - Pan/tilt is **continuous / velocity-based**, not absolute. For smooth
    tracking we call it with `direction='pantilt'` and **signed speeds**:
    `pan_speed` ∈ [-24, 24] (negative = left, positive = right),
    `tilt_speed` ∈ [-24, 24] (negative = down, positive = up). (visca_client.py:314)
  - `direction='stop'` halts motion (used to hold position on dead-zone / stop).
- **Connections** are cached in module-global `_visca_clients[camera_id]`
  (visca_client.py:13), created by `initialize_visca_connection(camera_id, ip, port=52381)`
  on `CONNECT_CHURCH` (main.py:343-352). The function is **thread-safe** (guarded
  by `_visca_lock`) — safe to call from an autotrack worker thread.
- **We do NOT open our own VISCA socket.** The worker calls `send_visca_command`
  on the already-connected client. If the camera isn't connected the call is a
  no-op / returns False, which the worker tolerates.

> Note: there is already a `PTZ_TRACKING` command + an "Auto-track" button in the
> UI. That toggles the camera's **onboard** hardware tracking (PTZOptics / BirdDog
> / Lumens). Our Supervision tracking is a **separate, software** feature — new
> command names, new button, no overlap.

### 1b. NDI / RTSP video ingestion  ⚠️ no Python frames today

- Video is currently consumed **only in the Electron renderer**. The Python side
  runs a **go2rtc subprocess** (`py_backend/modules/go2rtc_manager.py`) that
  ingests an upstream RTSP URL and re-serves it as HLS for `<video>` playback
  (`ensure_hls_url(stream_name, rtsp_url, user, pass)` → m3u8, go2rtc_manager.py:218).
- **No raw frames are available in Python today.** For CV we must obtain frames
  ourselves. Chosen approach (see §3 Decisions):
  - **RTSP fallback (concrete working path):** read the camera's `stream_url`
    directly with OpenCV `cv2.VideoCapture(rtsp_url)`. Camera config already
    carries `stream_url` / `rtsp_user` / `rtsp_password` (frontend
    `V1Workspace.jsx:472-477`).
  - **NDI preferred (designed-for):** go2rtc can ingest an `ndi://<source>` and
    re-serve it; the same OpenCV reader then consumes go2rtc's output. Wired as a
    pluggable `FrameSource`; NDI resolution is stubbed for MVP and documented.

### 1c. WebSocket bridge / command transport  ✅ reuse pattern

- **Transport:** Electron talks to Python over **ZMQ REQ/REP** (`tcp://127.0.0.1:5555`,
  main.py:163) for the local app, and over a **WebSocket bridge / relay**
  (`py_backend/modules/ws_bridge.py`, port 8765 / relay) for remote operators.
- **Both transports funnel into one dispatcher:** `dispatch_command(cmd_type, data)`
  in main.py:239. ZMQ loop (main.py:1274-1294) and the WS handler
  (ws_bridge.py:265-281) both call it.
- **Message shape (request):** `{"type": "<CMD>", "data": {...}, "id": <optional>}`.
  **Response:** a dict, conventionally `{"status": "ok"|"error", "success": bool, "message": str, ...}`.
- **Adding a command = adding an `elif cmd_type == 'X':` branch** to
  `dispatch_command`. That's the entire registration mechanism — no decorators,
  no router table.
- **Server→client events:** `publish_event(type, data)` (re-bound to also
  `broadcast_event`, main.py:1148-1155) pushes `{"type":"event","event":...}` to
  all clients + relay. We use this so the UI learns when a worker stops on its own.

### 1d. Python backend entry point & async model  ✅

- **Boot:** main.py imports module clients in one guarded `try/except`
  (main.py:139-160 — an ImportError here is **fatal**, so the autotrack import
  must be import-safe — see §3), binds ZMQ, starts the API server / bridge / relay,
  then runs a blocking ZMQ poll loop (main.py:1260-1294).
- **Concurrency idiom in this codebase is threads, not asyncio at the app level**
  (visca reconnect loops, the bridge, and the relay each run on their own daemon
  thread). The WS event loops live inside those daemon threads.
- **Decision:** the autotrack worker runs as its **own daemon `threading.Thread`
  per camera** with a `threading.Event` stop flag, kept in a
  `Dict[camera_id, Worker]` registry guarded by a lock — mirroring the existing
  `_visca_clients` + reconnect-thread pattern. This keeps blocking CV/inference
  work **off** the ZMQ/WS threads and matches `send_visca_command`'s synchronous,
  thread-safe API. `dispatch_command` start/stop/status handlers stay instant.

### 1e. PTZ UI  ✅

- **Component:** `V1PTZCard` in `src/components/V1Workspace.jsx:336`.
- **Command send:** props `onSendCommand(type, data)` → `App.jsx handleCommand`
  (App.jsx:154) → `ipcRenderer.invoke('send-command', {type, data})`. `onSendCommand`
  is already passed to the card (App.jsx:2494).
- **Per-camera id:** `const cam = cameras.find(c => c.id === selectedCamera)`
  (V1Workspace.jsx:372); stream fields `cam.stream_url`, `cam.rtsp_user`,
  `cam.rtsp_password` (V1Workspace.jsx:472-477).
- **Styling:** plain CSS classes + CSS vars in `src/styles/workspace.css`. The
  existing toggle uses `.focus-btn` + `.focus-btn.active` (workspace.css:317-319);
  active state is a blue highlight. We add an "AI Track" button in the same
  `.tracking-row` block (V1Workspace.jsx:574-592) with a distinct green active
  glow so it's visually separable from onboard auto-track.

---

## 2. What gets added (Phase 2)

### New Python package: `py_backend/modules/autotrack/`
- `__init__.py` — exports `start_autotrack`, `stop_autotrack`, `get_autotrack_status`.
  **Import-safe**: no heavy deps at import time.
- `detector.py` — lazy-loads `ultralytics.YOLO('yolo11n.pt')`, runs inference,
  converts to `supervision.Detections`, filters person class (COCO id 0). Heavy
  imports happen inside methods, not at module top.
- `tracker.py` — wraps `supervision.ByteTrack`; pure-Python `select_subject()`
  heuristic (default **closest-to-center**, alt **largest-bbox**) — pure logic,
  independently testable with no heavy deps.
- `controller.py` — **pure Python**, no deps. Maps bbox-center error → signed
  pan/tilt velocity. Proportional gain + EMA smoothing + dead zone (±10% of frame
  center ⇒ no movement). Clamps to VISCA [-24, 24].
- `frame_source.py` — `OpenCVFrameSource(url)` (rtsp/http/file/index),
  `SyntheticFrameSource` (smoke test), `resolve_source(cfg)` (NDI-preferred,
  RTSP-fallback). Lazy `cv2` import.
- `worker.py` — the per-camera loop on a daemon thread + the registry and the
  three public functions. Calls `send_visca_command(...)` via an injectable sink
  (default = real VISCA; smoke test = mock).
- `smoke_test.py` — runnable proof: frame → detect (or mock) → track → select →
  control → mock VISCA command. Degrades gracefully when heavy deps absent.

### Backend wiring (main.py)
- Add a **separate, non-fatal** guarded import for the autotrack package
  (so missing CV deps disable the feature instead of killing the backend).
- Add three branches to `dispatch_command` (after the `PTZ_TRACKING` branch):
  - `AUTOTRACK_START` — `data: {camera_id, rtsp_url?, rtsp_user?, rtsp_password?, ndi_source?}` → `start_autotrack(...)`.
  - `AUTOTRACK_STOP` — `data: {camera_id}` → `stop_autotrack(...)` (also issues a VISCA `stop` to hold position).
  - `AUTOTRACK_STATUS` — `data: {camera_id}` → `get_autotrack_status(...)` (running flag + FPS).
- Emit `AUTOTRACK_STARTED` / `AUTOTRACK_STOPPED` via `publish_event` so the UI
  can reconcile if a worker exits on its own (e.g. stream dropped).

> **Naming note / flag for review:** the task spec wrote `autotrack.start`. The
> codebase convention is UPPER_SNAKE (`PTZ_MOVE`, `PTZ_TRACKING`). I used
> `AUTOTRACK_START/STOP/STATUS` to match the existing dispatcher. Trivial to
> rename if the dotted form is preferred.

### Frontend (V1Workspace.jsx + workspace.css)
- New "AI Track" toggle button in the existing `.tracking-row` block, local
  `aiTrackEnabled` state, sends `AUTOTRACK_START`/`AUTOTRACK_STOP` with the
  camera's stream fields. Distinct green active glow (`.focus-btn.ai-active`).

### Dependencies (`py_backend/requirements.txt`)
- Add `ultralytics`, `supervision`, `opencv-python-headless`, `numpy` under a
  clearly-commented **autotrack (heavy / optional)** block.
- **Model:** `yolo11n.pt` (~5.5 MB) is **downloaded by ultralytics on first use**
  — *not* bundled in the repo or the PyInstaller build. See §3.

---

## 3. Architectural decisions (and why)

1. **Threads, not asyncio, for the worker.** Matches the codebase, keeps blocking
   inference off the transport threads, and pairs naturally with the synchronous,
   already-thread-safe `send_visca_command`.
2. **Velocity (continuous) control, not absolute.** The VISCA driver only exposes
   continuous pan/tilt; we map error→speed with a P-controller + EMA + dead zone.
   This is also the right model for live tracking (no jumpy absolute seeks).
3. **RTSP-via-OpenCV is the concrete path; NDI is designed-for.** No Python NDI lib
   exists in the project and bundling one is out of MVP scope. `FrameSource` is the
   seam: NDI later resolves through go2rtc → same reader. Flagged for review.
4. **Import-safe package + non-fatal backend import.** The fatal module-import
   block (main.py:157) means a missing `torch`/`ultralytics` would otherwise kill
   the whole backend. Heavy imports are deferred into functions, and main.py wraps
   the autotrack import in its own try/except. App still boots with CV deps absent.
5. **Pure-Python core (controller + subject selection).** The control math and the
   heuristic have zero heavy deps, so `compileall` and the smoke test exercise the
   real logic even on a machine without torch/cv2 installed.
6. **Model not bundled.** `yolo11n` downloads on first use. Conservative per the
   "easier to upgrade than to bake in a binary" constraint; bundling/PyInstaller
   (`paio-backend.spec`) packaging of torch is explicitly deferred to a later pass.
7. **One subject, simplest heuristic.** Closest-to-center by default (pastors stand
   mid-stage). Subject-lock via UI tap is designed-for (stable track IDs from
   ByteTrack make it a small follow-up) but out of MVP scope.

---

## 4. Out of scope for MVP (designed-for)
Subject-lock via UI tap · multi-camera coordination · scene presets / polygon
zones · model selection / sensitivity sliders · GPU/CPU runtime selection in UI ·
auto-zoom · bundling the model / packaging torch into the installer.
