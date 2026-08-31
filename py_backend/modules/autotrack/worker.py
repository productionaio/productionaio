"""Autotrack worker: per-camera tracking loop + start/stop/status registry.

Each tracked camera runs on its own daemon thread (matching the codebase's
threading idiom — see visca reconnect loops / ws_bridge). The thread reads
frames, detects people, tracks them, picks one subject, computes a pan/tilt
velocity, and drives the existing VISCA path. A `threading.Event` stops it; on
stop the camera is told to hold position.

Public API (imported by main.py's dispatcher):
    start_autotrack(camera_id, config, ptz_sink=None) -> dict
    stop_autotrack(camera_id) -> dict
    get_autotrack_status(camera_id) -> dict

Heavy imports (detector/cv2) happen inside the worker thread, so importing this
module never pulls in the CV stack. `set_event_notifier(fn)` lets main.py wire
worker lifecycle events onto the app's event bus.
"""

import threading
import time
import traceback

from .controller import PTZController, ControllerConfig
from .tracker import SubjectTracker, SubjectSelector, SelectorConfig, STRATEGY_CENTER
from .zones import normalize_zones, filter_ignored_zones
from . import frame_source as fs


def _as_bool(value):
    """Coerce a config value to bool. JSON booleans pass through; string forms
    ("false"/"0"/"no"/"off") from a settings field are honored rather than being
    truthy non-empty strings."""
    if isinstance(value, str):
        return value.strip().lower() not in ("", "false", "0", "no", "off")
    return bool(value)


# Registry of running workers, keyed by camera_id. Guarded by _lock.
_workers = {}
_lock = threading.Lock()

# Post-mortem of the last worker per camera (error, when, how far it got).
# Without this, a worker that pops itself from the registry takes the reason
# it died with it, and status can only shrug "not running". Guarded by _lock.
_last_stopped = {}

# Optional callback(event_type:str, data:dict) for lifecycle events, wired by
# main.py to publish_event. No-op until set.
_notify_fn = None


def set_event_notifier(fn):
    global _notify_fn
    _notify_fn = fn


def _notify(event_type, data):
    if _notify_fn:
        try:
            _notify_fn(event_type, data)
        except Exception:
            pass


def _default_ptz_sink(camera_id):
    """Return a callable(pan_speed, tilt_speed) driving the real VISCA path.

    All output goes through the PTZ arbiter (modules/ptz_arbiter), which
    serializes writers, throttles autotrack to a sane command rate, dedupes
    identical velocities, and yields to the operator's joystick for a grace
    window. Lazy import so this module stays free of the rest of the backend
    at import time.

    The closure exposes `.stop_hard()` for the worker's exit path: it bypasses
    the arbiter's dedupe/rate-limit (a hold-position on shutdown must never be
    swallowed) while still yielding to an active operator.
    """
    from modules.ptz_arbiter import submit_autotrack

    def send(pan_speed, tilt_speed):
        submit_autotrack(camera_id, pan_speed, tilt_speed)

    def stop_hard():
        submit_autotrack(camera_id, 0, 0, force=True)

    send.stop_hard = stop_hard
    return send


class AutotrackWorker(threading.Thread):
    """One per camera. Owns its detector/tracker/controller and the frame loop."""

    def __init__(self, camera_id, config, ptz_sink=None):
        super().__init__(name=f"autotrack-{camera_id}", daemon=True)
        self.camera_id = camera_id
        self.config = config or {}
        self._stop = threading.Event()
        self._ptz_sink = ptz_sink  # injectable; None -> real VISCA path
        # Live status (read by get_autotrack_status under _lock).
        self.fps = 0.0
        self.error = None
        self.started_at = None
        self.frames_processed = 0

        self.strategy = self.config.get("strategy", STRATEGY_CENTER)
        # Controller tunables are field-adjustable per camera/install via
        # AUTOTRACK_START (low rooms need different gains than balconies).
        ctrl_kwargs = {}
        for key, cast in (("dead_zone", float), ("pan_gain", float),
                          ("tilt_gain", float), ("smoothing", float),
                          ("min_speed", int), ("max_speed", int),
                          ("tilt_invert", _as_bool),
                          ("target_x_normalized", float),
                          ("target_y_normalized", float),
                          ("framing_mode", str)):
            if key in self.config:
                ctrl_kwargs[key] = cast(self.config[key])
        self._controller = PTZController(ControllerConfig(**ctrl_kwargs))
        self._tracker = SubjectTracker()
        # Sticky selection on ByteTrack IDs — the heuristic only runs on
        # (re)acquisition, not per frame (see tracker.SubjectSelector).
        self._selector = SubjectSelector(SelectorConfig(
            strategy=self.strategy,
            lost_grace_frames=int(self.config.get("lost_grace_frames", 30)),
            min_track_age=int(self.config.get("min_track_age", 3)),
            swap_area_ratio=float(self.config.get("swap_area_ratio", 3.0)),
        ))
        # Operator-painted exclusion polygons (projection screens etc.),
        # normalized 0..1 coordinates. Bad payloads degrade to no zones.
        self._zones = normalize_zones(self.config.get("ignored_zones"))
        # Lost-subject hard stop: after this many consecutive subject-less
        # frames, reset the controller so the EMA decay tail doesn't drag the
        # camera toward wherever the subject exited.
        self._lost_stop_frames = int(self.config.get("lost_stop_frames", 15))
        self._no_subject_frames = 0
        # Capture pipeline telemetry (see LatestFrameGrabber): the grabber
        # measures the camera side; frame_age_ms is how stale a frame already
        # was when the detector got to it — the in-app share of control-loop
        # latency, and the number to watch when tuning gains in the field.
        self._grabber = None
        self.frame_age_ms = 0.0

    def stop(self):
        self._stop.set()

    def run(self):
        self.started_at = time.time()
        ptz = self._ptz_sink or _default_ptz_sink(self.camera_id)
        source = None
        detector = None
        try:
            # Build the frame source (RTSP, etc.) and the detector. Heavy import
            # of the detector happens here, on the worker thread.
            source = fs.resolve_source(self.config)
            from .detector import PersonDetector
            detector = PersonDetector(
                model_path=self.config.get("model", "yolo11n.pt"),
                conf=self.config.get("conf", 0.35),
                device=self.config.get("device"),
            )
            # Producer/consumer: the grabber drains the source on its own
            # thread and we always detect on the freshest frame. Reading at
            # detection speed (the MVP pattern) let the decoder backlog grow,
            # so latency increased the longer tracking ran.
            grabber = fs.LatestFrameGrabber(
                source,
                stall_timeout_s=float(self.config.get("stall_timeout_s", 8.0)),
            )
            grabber.start()  # opens the source; raises if it can't
            self._grabber = grabber
            _notify("AUTOTRACK_STARTED", {"camera_id": self.camera_id})

            last_t = time.time()
            while not self._stop.is_set():
                frame, age_s = grabber.read_latest(timeout=0.5)
                if frame is None:
                    if grabber.error or not grabber.alive:
                        self.error = grabber.error or "video capture thread exited"
                        break
                    continue  # timeout — re-check stop flag and wait again
                # Smoothed staleness of frames as the detector receives them.
                age_ms = age_s * 1000.0
                self.frame_age_ms = (0.8 * self.frame_age_ms + 0.2 * age_ms
                                     if self.frame_age_ms else age_ms)

                h, w = frame.shape[0], frame.shape[1]
                detections = detector.detect(frame)
                tracks = self._tracker.update(detections, (h, w))
                tracks = filter_ignored_zones(tracks, self._zones, w, h)
                subject = self._selector.select(tracks, w, h)

                if subject is None:
                    self._no_subject_frames += 1
                    if self._no_subject_frames == self._lost_stop_frames:
                        self._controller.reset()  # hard stop, no decay tail
                else:
                    self._no_subject_frames = 0

                bbox = subject.bbox if subject else None
                pan, tilt = self._controller.compute(bbox, w, h)
                ptz(pan, tilt)

                self.frames_processed += 1
                now = time.time()
                dt = now - last_t
                if dt > 0:
                    # Smoothed FPS.
                    self.fps = 0.8 * self.fps + 0.2 * (1.0 / dt) if self.fps else 1.0 / dt
                last_t = now
        except Exception as e:
            self.error = str(e)
            traceback.print_exc()
        finally:
            # Always hold position when the loop ends. Prefer the sink's
            # forced-stop path (bypasses arbiter dedupe/rate-limit) when
            # available; injected test sinks may be a bare callable.
            try:
                stop_hard = getattr(ptz, "stop_hard", None)
                if stop_hard is not None:
                    stop_hard()
                else:
                    ptz(0, 0)
            except Exception:
                pass
            if self._grabber is not None:
                self._grabber.stop()  # joins the capture thread, closes source
            elif source is not None:
                source.close()
            with _lock:
                _workers.pop(self.camera_id, None)
                _last_stopped[self.camera_id] = {
                    "error": self.error,
                    "stopped_at": time.time(),
                    "frames_processed": self.frames_processed,
                }
            _notify("AUTOTRACK_STOPPED",
                    {"camera_id": self.camera_id, "error": self.error})


def start_autotrack(camera_id, config=None, ptz_sink=None) -> dict:
    """Start a tracking worker for `camera_id`. Idempotent-ish: returns the
    already-running status if one exists."""
    with _lock:
        existing = _workers.get(camera_id)
        if existing and existing.is_alive():
            return {"success": False, "running": True,
                    "message": f"autotrack already running for {camera_id}"}
        worker = AutotrackWorker(camera_id, config or {}, ptz_sink=ptz_sink)
        _workers[camera_id] = worker
    worker.start()
    return {"success": True, "running": True,
            "message": f"autotrack started for {camera_id}"}


def stop_autotrack(camera_id) -> dict:
    """Signal the worker to stop. The worker removes itself from the registry
    and holds the camera position as it exits."""
    with _lock:
        worker = _workers.get(camera_id)
    if not worker:
        return {"success": True, "running": False,
                "message": f"autotrack not running for {camera_id}"}
    worker.stop()
    # Notify subscribers immediately on an explicit stop. The worker emits its
    # own AUTOTRACK_STOPPED from the run() finally block, but that only fires
    # once the frame loop unwinds and grabber.stop() joins the (possibly slow)
    # RTSP capture thread — up to the stall timeout. Waiting that long left the
    # UI button wedged in "stopping". Emitting here closes the loop right away;
    # the later finally emission is a harmless idempotent repeat.
    _notify("AUTOTRACK_STOPPED",
            {"camera_id": camera_id, "reason": "user_requested"})
    return {"success": True, "running": False,
            "message": f"autotrack stopping for {camera_id}"}


def get_autotrack_status(camera_id) -> dict:
    """Return running flag + live pipeline telemetry for a camera."""
    with _lock:
        worker = _workers.get(camera_id)
        last = _last_stopped.get(camera_id)
    if not worker or not worker.is_alive():
        out = {"running": False, "fps": 0.0}
        if last:
            # Why the previous worker died, so the UI can say more than "off".
            out["last_error"] = last["error"]
            out["stopped_at"] = last["stopped_at"]
        return out
    status = {
        "running": True,
        "fps": round(worker.fps, 1),
        "frames_processed": worker.frames_processed,
        "error": worker.error,
        "uptime_s": round(time.time() - worker.started_at, 1) if worker.started_at else 0,
        # ByteTrack ID currently held by the sticky selector (None = searching).
        "subject_id": worker._selector.held_id,
        "ignored_zones": len(worker._zones),
        # How stale frames are when the detector gets them — the in-app share
        # of control-loop latency. Watch this when tuning gains in the field.
        "frame_age_ms": round(worker.frame_age_ms, 1),
    }
    grabber = worker._grabber
    if grabber is not None:
        status["capture_fps"] = round(grabber.capture_fps, 1)
        status["frames_dropped"] = grabber.frames_dropped
    return status


def stop_all():
    """Stop every worker (e.g. on backend shutdown)."""
    with _lock:
        workers = list(_workers.values())
    for w in workers:
        w.stop()
