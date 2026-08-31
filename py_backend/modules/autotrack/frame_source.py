"""Frame sources for autotrack.

The CV worker needs raw frames, which the app does not expose today (video is
handled in the renderer via go2rtc/HLS — see the integration plan). This module
is the seam that produces frames in Python.

  * `OpenCVFrameSource(url)` — reads any OpenCV-openable source: an `rtsp://`
    URL (the concrete MVP path), an HTTP MJPEG stream, a file path, or an int
    webcam index. `cv2` is imported lazily.
  * `LatestFrameGrabber(source)` — producer/consumer wrapper: captures on its
    own thread, keeps only the newest frame, drops (and counts) the rest. The
    worker consumes through this so detection latency never accumulates.
  * `SyntheticFrameSource` — generates frames locally; used by the smoke test so
    the pipeline can run with no camera and no network.
  * `resolve_source(cfg)` — picks a source from a camera config dict, **NDI
    preferred, RTSP fallback** (NDI resolution stubbed for MVP, see below).

A source is a context-manager-ish object: `open()`, `read() -> frame|None`,
`close()`. `read()` returns None on a transient read failure; the worker decides
whether to retry or give up.
"""

import threading
import time


class FrameSource:
    """Interface. Subclasses implement open/read/close."""

    def open(self):
        raise NotImplementedError

    def read(self):
        """Return one frame (numpy array) or None on failure."""
        raise NotImplementedError

    def close(self):
        pass

    def __enter__(self):
        self.open()
        return self

    def __exit__(self, *exc):
        self.close()


class OpenCVFrameSource(FrameSource):
    """Reads frames from any cv2.VideoCapture-compatible URL/path/index."""

    def __init__(self, url, reconnect: bool = True):
        self.url = url
        self.reconnect = reconnect
        self._cap = None
        self._cv2 = None

    def open(self):
        try:
            import cv2  # lazy
        except ImportError as e:
            raise RuntimeError(
                "autotrack frame capture requires opencv (pip install "
                "opencv-python-headless). Original error: %s" % e
            )
        self._cv2 = cv2
        if isinstance(self.url, str) and self.url.lower().startswith(("rtsp://", "rtsps://")):
            # The FFmpeg backend reads this env var when the capture is
            # created. TCP avoids UDP loss-induced artifacting; nobuffer/
            # low_delay trim FFmpeg's internal buffering, which is where most
            # of the 0.5-2 s RTSP lag lives. setdefault so an operator can
            # override per-install.
            import os
            os.environ.setdefault(
                "OPENCV_FFMPEG_CAPTURE_OPTIONS",
                "rtsp_transport;tcp|fflags;nobuffer|flags;low_delay",
            )
        self._cap = cv2.VideoCapture(self.url)
        # NOTE: the FFmpeg backend silently ignores CAP_PROP_BUFFERSIZE (it
        # only works on some V4L/GStreamer paths). It's kept for those paths,
        # but the real anti-backlog mechanism is LatestFrameGrabber below,
        # which drains the source on its own thread and drops stale frames.
        try:
            self._cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        except Exception:
            pass
        if not self._cap.isOpened():
            raise RuntimeError(f"could not open video source: {self.url!r}")

    def read(self):
        if self._cap is None:
            return None
        ok, frame = self._cap.read()
        if not ok:
            if self.reconnect:
                # Try a single reopen; persistent failure is the worker's call.
                self.close()
                try:
                    self.open()
                    ok, frame = self._cap.read()
                except Exception:
                    return None
            if not ok:
                return None
        return frame

    def close(self):
        if self._cap is not None:
            try:
                self._cap.release()
            except Exception:
                pass
            self._cap = None


class LatestFrameGrabber:
    """Producer/consumer decoupling: always process the FRESHEST frame.

    The MVP read exactly one frame per detection. CPU inference (~8-15 fps)
    is slower than a 25/30 fps camera, so the decoder's backlog grew and
    observed latency increased over time — the classic CV-loop failure, and
    the main reason a P-controller hunts (it acts on where the subject WAS).

    This wrapper runs `source.read()` in a tight loop on its own daemon
    thread, keeping only the newest frame. The consumer's `read_latest()`
    blocks until a frame newer than the one it last consumed exists, so the
    detector always works on the freshest available image and every frame it
    couldn't keep up with is dropped (and counted, for telemetry).

    A second benefit: blocking native reads/reopens now happen off the worker
    thread, so the stop path can't be wedged by FFmpeg waiting on a dead host
    (the old read-loop checked the stop event only between reads, which could
    be minutes apart during reconnect storms).

    Stats (read by the worker for AUTOTRACK_STATUS): `frames_captured`,
    `frames_dropped`, `capture_fps`, `error`.
    """

    def __init__(self, source, stall_timeout_s: float = 8.0):
        self._source = source
        self._stall_timeout = stall_timeout_s
        self._cond = threading.Condition()
        self._frame = None
        self._capture_ts = None
        self._seq = 0        # sequence number of the latest captured frame
        self._consumed = 0   # sequence number last handed to the consumer
        self._stop = threading.Event()
        self._thread = None
        self.error = None
        self.frames_captured = 0
        self.frames_dropped = 0
        self.capture_fps = 0.0

    def start(self):
        """Open the source and start the capture thread. Raises if open fails."""
        self._source.open()
        self._thread = threading.Thread(target=self._run,
                                        name="autotrack-grab", daemon=True)
        self._thread.start()

    @property
    def alive(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def _run(self):
        last_ok = time.monotonic()
        prev_t = None
        while not self._stop.is_set():
            try:
                frame = self._source.read()
            except Exception as e:
                self.error = f"capture failed: {e}"
                break
            now = time.monotonic()
            if frame is None:
                if (now - last_ok) > self._stall_timeout:
                    self.error = (f"video source stalled "
                                  f"(no frames for {self._stall_timeout:.0f}s)")
                    break
                # Source-level reconnect already happened inside read();
                # breathe briefly so a dead source doesn't spin the CPU.
                time.sleep(0.05)
                continue
            last_ok = now
            with self._cond:
                if self._frame is not None and self._seq > self._consumed:
                    # Previous latest was never consumed — that's a drop.
                    self.frames_dropped += 1
                self._seq += 1
                self._frame = frame
                self._capture_ts = now
                self.frames_captured += 1
                if prev_t is not None and now > prev_t:
                    inst = 1.0 / (now - prev_t)
                    self.capture_fps = (0.9 * self.capture_fps + 0.1 * inst
                                        if self.capture_fps else inst)
                prev_t = now
                self._cond.notify_all()
        # Wake any blocked consumer so it notices stop/error promptly.
        with self._cond:
            self._cond.notify_all()

    def read_latest(self, timeout: float = 0.5):
        """Return (frame, age_seconds) for the newest unconsumed frame.

        Blocks up to `timeout` waiting for a frame newer than the last one
        returned; (None, None) on timeout — never re-delivers a stale frame.
        """
        with self._cond:
            if self._seq == self._consumed:
                self._cond.wait(timeout)
            if self._seq == self._consumed or self._frame is None:
                return None, None
            self._consumed = self._seq
            return self._frame, time.monotonic() - self._capture_ts

    def stop(self):
        self._stop.set()
        with self._cond:
            self._cond.notify_all()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            if self._thread.is_alive():
                # Producer is wedged inside a blocking native read/reopen.
                # Releasing the capture under it could crash cv2 native code;
                # leave it to die with the process (it's a daemon thread).
                return
        self._source.close()


class SyntheticFrameSource(FrameSource):
    """Generates frames with a moving bright rectangle — no camera/network.

    Used by the smoke test. A real YOLO model will not reliably "detect a
    person" in a synthetic rectangle, which is exactly why the smoke test feeds
    detections through a mock detector; this source only proves the frame I/O
    and worker loop plumbing.
    """

    def __init__(self, width=640, height=360, frames=30):
        self.width = width
        self.height = height
        self.frames = frames
        self._i = 0
        self._np = None

    def open(self):
        try:
            import numpy as np  # lazy
        except ImportError as e:
            raise RuntimeError("SyntheticFrameSource requires numpy: %s" % e)
        self._np = np

    def read(self):
        if self._np is None or self._i >= self.frames:
            return None
        np = self._np
        frame = np.zeros((self.height, self.width, 3), dtype=np.uint8)
        # A box that sweeps left->right so the controller sees changing error.
        t = self._i / max(1, self.frames - 1)
        cx = int(t * self.width)
        x1 = max(0, cx - 30)
        x2 = min(self.width, cx + 30)
        y1 = self.height // 2 - 60
        y2 = self.height // 2 + 60
        frame[y1:y2, x1:x2] = (200, 200, 200)
        self._i += 1
        return frame

    def close(self):
        self._i = 0


def resolve_source(cfg: dict) -> FrameSource:
    """Build a FrameSource from a camera config dict.

    Resolution order (NDI preferred, RTSP fallback):
      1. cfg['ndi_source'] — DESIGNED-FOR, still stubbed. NOTE: stock go2rtc
         has no NDI source type and official FFmpeg builds dropped NDI years
         ago (SDK license), so the earlier "go2rtc ingests ndi://" plan does
         not work as written. The realistic path is an external converter
         (NDI Bridge / ndi-streamer) producing RTSP or SRT, which the
         existing OpenCV reader then consumes. Raises so callers fall back
         to RTSP.
      2. cfg['rtsp_url'] / cfg['stream_url'] — CONCRETE PATH: read RTSP directly.
      3. cfg['source'] — explicit override (file path / webcam index) for testing.
    """
    ndi = cfg.get("ndi_source")
    if ndi:
        # Intentionally not implemented in MVP — documented fallback to RTSP.
        raise NotImplementedError(
            "NDI source resolution is designed-for but not wired in MVP; "
            "configure an RTSP stream_url instead."
        )

    rtsp = cfg.get("rtsp_url") or cfg.get("stream_url")
    if rtsp:
        user = cfg.get("rtsp_user")
        pwd = cfg.get("rtsp_password")
        url = _inject_credentials(rtsp, user, pwd)
        return OpenCVFrameSource(url)

    explicit = cfg.get("source")
    if explicit is not None:
        return OpenCVFrameSource(explicit)

    raise ValueError("no usable video source in camera config (need rtsp_url / stream_url)")


def _inject_credentials(url, user, password):
    """Embed user:pass into an rtsp:// URL if creds are supplied and absent.

    Mirrors go2rtc_manager._inject_credentials so behavior is consistent.
    """
    if not user:
        return url
    try:
        import urllib.parse as up
        parsed = up.urlparse(url)
        if (parsed.scheme or "").lower() not in ("rtsp", "rtmp", "http", "https"):
            return url
        if "@" in (parsed.netloc or ""):
            return url
        auth = up.quote(user, safe="")
        if password:
            auth += ":" + up.quote(password, safe="")
        return up.urlunparse(parsed._replace(netloc=f"{auth}@{parsed.netloc}"))
    except Exception:
        return url
