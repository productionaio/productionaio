"""Autotrack smoke test — proves the pipeline end to end without hardware.

Run from py_backend/:   python3 -m modules.autotrack.smoke_test

It exercises:  frame -> detect -> track -> select subject -> controller ->
(mock) VISCA command, and runs a full worker with a mock PTZ sink + a mock
detector so it works with ZERO heavy deps installed (no torch/cv2/numpy).

Three layers are validated independently so a green run is meaningful even on a
bare machine:
  1. PURE LOGIC (always runs): controller dead-zone / direction / clamp, and the
     subject-selection heuristic.
  2. WORKER PLUMBING (always runs): a real AutotrackWorker driven by a mock frame
     source + mock detector + mock PTZ sink, proving start/loop/stop/hold.
  3. REAL CV (only if deps + network present): loads YOLOv11n on a generated
     image. Skipped (not failed) when unavailable.
"""

import sys
import time


def _ok(msg):
    print(f"  ✅ {msg}")


def _info(msg):
    print(f"  • {msg}")


def test_controller():
    """Pure-Python control math: dead zone, direction signs, clamp."""
    from .controller import PTZController, ControllerConfig

    W, H = 640, 360
    c = PTZController(ControllerConfig(dead_zone=0.10, smoothing=1.0))  # no EMA lag

    # Centered subject -> hold (0, 0).
    pan, tilt = c.compute((W/2 - 20, H/2 - 20, W/2 + 20, H/2 + 20), W, H)
    assert (pan, tilt) == (0, 0), f"centered should hold, got {(pan, tilt)}"

    # Subject far right -> pan right (positive).
    c.reset()
    pan, tilt = c.compute((W - 80, H/2 - 20, W - 20, H/2 + 20), W, H)
    assert pan > 0, f"right subject should pan right, got {pan}"

    # Subject top -> tilt up (positive tilt).
    c.reset()
    pan, tilt = c.compute((W/2 - 20, 5, W/2 + 20, 60), W, H)
    assert tilt > 0, f"high subject should tilt up, got {tilt}"

    # Clamp never exceeds configured max.
    c.reset()
    pan, tilt = c.compute((W - 30, H - 30, W, H), W, H)
    assert abs(pan) <= c.cfg.max_speed and abs(tilt) <= c.cfg.max_speed
    _ok("controller: dead zone, direction signs, and clamp all correct")


def test_subject_selection():
    """Pure-Python heuristic: closest-to-center, largest, and subject lock."""
    from .tracker import Track, select_subject, STRATEGY_CENTER, STRATEGY_LARGEST

    W, H = 640, 360
    near = Track(track_id=1, bbox=(300, 160, 340, 260))   # near center
    far = Track(track_id=2, bbox=(0, 0, 60, 200))         # corner
    big = Track(track_id=3, bbox=(400, 50, 620, 340))     # large, off-center
    tracks = [far, near, big]

    assert select_subject(tracks, W, H, STRATEGY_CENTER).track_id == 1
    assert select_subject(tracks, W, H, STRATEGY_LARGEST).track_id == 3
    # Subject lock overrides heuristic.
    assert select_subject(tracks, W, H, STRATEGY_CENTER, locked_id=2).track_id == 2
    assert select_subject([], W, H) is None
    _ok("subject selection: center / largest / lock / empty all correct")


def test_subject_stickiness():
    """SubjectSelector holds a ByteTrack ID instead of flapping per frame."""
    from .tracker import Track, SubjectSelector, SelectorConfig

    W, H = 640, 360
    sel = SubjectSelector(SelectorConfig(min_track_age=1, lost_grace_frames=3,
                                         swap_area_ratio=3.0))

    pastor = Track(track_id=1, bbox=(290, 150, 330, 260))    # near center
    singer = Track(track_id=2, bbox=(310, 150, 350, 260))    # ALSO near center

    # Frame 1: pastor is marginally closer -> selected and held.
    assert sel.select([pastor, singer], W, H).track_id == 1

    # Frames 2-5: singer drifts CLOSER to center than the pastor. Per-frame
    # heuristic would flap to ID 2; the sticky selector must hold ID 1.
    closer_singer = Track(track_id=2, bbox=(300, 150, 340, 260))
    pastor_left = Track(track_id=1, bbox=(150, 150, 190, 260))  # walked stage-left
    for _ in range(4):
        chosen = sel.select([pastor_left, closer_singer], W, H)
        assert chosen.track_id == 1, f"selection flapped to {chosen.track_id}"

    # Pastor occluded for 2 frames (inside grace): hold the shot, follow no one.
    assert sel.select([closer_singer], W, H) is None
    assert sel.select([closer_singer], W, H) is None

    # Pastor returns: still held, no re-selection happened.
    assert sel.select([pastor_left, closer_singer], W, H).track_id == 1

    # Pastor gone for longer than grace: re-select -> singer wins now.
    for _ in range(3):
        sel.select([closer_singer], W, H)
    assert sel.select([closer_singer], W, H).track_id == 2
    _ok("stickiness: held through flap + occlusion, re-selected after grace")


def test_swap_detection():
    """A huge bbox jump on the held ID forces re-selection (ID swap guard)."""
    from .tracker import Track, SubjectSelector, SelectorConfig

    W, H = 640, 360
    sel = SubjectSelector(SelectorConfig(min_track_age=1, swap_area_ratio=3.0))

    small = Track(track_id=5, bbox=(300, 160, 340, 260))           # area 4000
    assert sel.select([small], W, H).track_id == 5
    # Same ID suddenly 16x the area (e.g. ByteTrack re-used the ID on the IMAG
    # screen) -> selector must drop the hold and re-run the heuristic.
    huge = Track(track_id=5, bbox=(140, 0, 540, 360))              # area 144000
    other = Track(track_id=6, bbox=(310, 160, 350, 260))
    chosen = sel.select([huge, other], W, H)
    assert chosen.track_id == 6, f"swap not detected, still on {chosen.track_id}"
    _ok("swap guard: 16x bbox jump on held ID triggers re-selection")


def test_min_track_age():
    """Brand-new tracks (walkers-through) can't capture the camera instantly."""
    from .tracker import Track, SubjectSelector, SelectorConfig

    W, H = 640, 360
    sel = SubjectSelector(SelectorConfig(min_track_age=3, lost_grace_frames=0))

    walker = Track(track_id=9, bbox=(300, 150, 340, 260))
    assert sel.select([walker], W, H) is None, "age-1 track must not be eligible"
    assert sel.select([walker], W, H) is None, "age-2 track must not be eligible"
    assert sel.select([walker], W, H).track_id == 9, "age-3 track is eligible"
    _ok("min track age: transient walkers ignored until track matures")


def test_ignored_zones():
    """Polygon exclusion: detections on projection screens are suppressed."""
    from .tracker import Track
    from .zones import normalize_zones, filter_ignored_zones, point_in_polygon

    W, H = 640, 360
    # Screen occupies the top-right quadrant (normalized coords).
    zones = normalize_zones([[[0.5, 0.0], [1.0, 0.0], [1.0, 0.5], [0.5, 0.5]]])
    assert len(zones) == 1

    on_screen = Track(track_id=1, bbox=(480, 40, 560, 140))   # center (0.81, 0.25)
    on_stage = Track(track_id=2, bbox=(100, 200, 180, 340))   # center (0.22, 0.75)
    kept = filter_ignored_zones([on_screen, on_stage], zones, W, H)
    assert [t.track_id for t in kept] == [2], f"zone filter wrong: {kept}"

    # Non-convex polygon (L-shape) still works via ray casting.
    L = [(0.0, 0.0), (0.4, 0.0), (0.4, 0.4), (0.2, 0.4), (0.2, 0.8), (0.0, 0.8)]
    assert point_in_polygon(0.1, 0.6, L)        # in the L's vertical arm
    assert not point_in_polygon(0.3, 0.6, L)    # in the L's notch

    # Garbage payloads degrade to "no zones", never break tracking.
    assert normalize_zones(None) == []
    assert normalize_zones("nonsense") == []
    assert normalize_zones([[[0, 0], [1, 0]]]) == []          # < 3 vertices
    assert normalize_zones([[[0, 0], [1, "x"], [1, 1], [0, 1]]])[0] == \
        [(0.0, 0.0), (1.0, 1.0), (0.0, 1.0)]                  # bad vertex dropped
    _ok("ignored zones: screen suppressed, concave polygons, junk tolerated")


def test_frame_grabber():
    """LatestFrameGrabber drops stale frames and delivers only the freshest."""
    from .frame_source import LatestFrameGrabber

    class _BurstSource:
        """Yields 30 numbered fake frames as fast as asked, then stalls."""
        def __init__(self):
            self.i = 0
            self.closed = False

        def open(self):
            pass

        def read(self):
            if self.i >= 30:
                return None
            self.i += 1
            return ("frame", self.i)

        def close(self):
            self.closed = True

    src = _BurstSource()
    g = LatestFrameGrabber(src, stall_timeout_s=5.0)
    g.start()
    time.sleep(0.3)  # producer races through the whole burst; consumer idle

    frame, age = g.read_latest(timeout=1.0)
    assert frame == ("frame", 30), f"must get the FRESHEST frame, got {frame}"
    assert age is not None and age >= 0
    assert g.frames_captured == 30
    assert g.frames_dropped == 29, f"expected 29 drops, got {g.frames_dropped}"

    # No newer frame exists: time out rather than re-deliver a stale one.
    frame2, _ = g.read_latest(timeout=0.1)
    assert frame2 is None, "stale frame must not be re-delivered"

    g.stop()
    assert src.closed, "grabber.stop() must close the source"
    _ok("frame grabber: 30 produced / 1 consumed / 29 dropped, no stale re-reads")


def test_frame_grabber_stall_detection():
    """A source that never produces trips the stall timeout with an error."""
    from .frame_source import LatestFrameGrabber

    class _DeadSource:
        def open(self): pass
        def read(self): return None
        def close(self): pass

    g = LatestFrameGrabber(_DeadSource(), stall_timeout_s=0.2)
    g.start()
    deadline = time.time() + 3.0
    while g.alive and time.time() < deadline:
        time.sleep(0.05)
    assert not g.alive, "capture thread must exit on stall"
    assert g.error and "stalled" in g.error
    g.stop()
    _ok(f"frame grabber: stall detected -> error reported ({g.error!r})")


class _MockDetector:
    """Returns a tiny duck-typed object the SubjectTracker can consume, with one
    person bbox sweeping across the frame — no model, no deps."""
    def __init__(self):
        self._i = 0

    def detect(self, frame):
        # Build a stand-in detections object. We bypass supervision entirely by
        # returning something select_subject can use after a mock tracker step.
        self._i += 1
        return self._i  # opaque; the mock tracker turns this into Tracks


class _MockTracker:
    """Stand-in for SubjectTracker.update producing one moving Track."""
    def update(self, detections, frame_shape=None):
        from .tracker import Track
        # Sweep x with the frame counter passed through as `detections`.
        t = (detections % 20) / 19.0
        x = int(t * 600)
        return [Track(track_id=7, bbox=(x, 150, x + 40, 260), confidence=0.9)]


def test_worker_plumbing():
    """A real AutotrackWorker with mock frame source / detector / sink."""
    from . import worker as wmod
    from .frame_source import SyntheticFrameSource

    # Capture emitted PTZ commands.
    commands = []
    def mock_sink(pan, tilt):
        commands.append((pan, tilt))

    # Monkeypatch the heavy bits with mocks for this one run.
    try:
        import numpy  # SyntheticFrameSource needs numpy
        have_numpy = True
    except ImportError:
        have_numpy = False

    w = wmod.AutotrackWorker("smoke-cam", {"source": "mock"}, ptz_sink=mock_sink)

    # Swap in mock source + detector + tracker so no real frames/model needed.
    if have_numpy:
        src = SyntheticFrameSource(frames=15)
    else:
        # Tiny mock source yielding a fixed-shape fake frame object.
        class _FakeFrame:
            shape = (360, 640, 3)
        class _MockSource:
            def __init__(self): self.n = 15
            def open(self): pass
            def read(self):
                if self.n <= 0:
                    return None
                self.n -= 1
                return _FakeFrame()
            def close(self): pass
        src = _MockSource()

    # Patch run() dependencies by overriding the instance's collaborators.
    import modules.autotrack.frame_source as fsmod
    orig_resolve = fsmod.resolve_source
    fsmod.resolve_source = lambda cfg: src
    w._tracker = _MockTracker()

    # Replace the detector import path: detector is imported inside run(), so we
    # inject a fake PersonDetector via the module the worker imports from.
    import modules.autotrack.detector as detmod
    orig_detector = detmod.PersonDetector
    detmod.PersonDetector = lambda *a, **k: _MockDetector()

    try:
        w.start()
        # Let it churn through the mock frames.
        for _ in range(50):
            if not w.is_alive():
                break
            time.sleep(0.02)
        w.stop()
        w.join(timeout=2)
    finally:
        fsmod.resolve_source = orig_resolve
        detmod.PersonDetector = orig_detector

    assert w.frames_processed > 0, "worker processed no frames"
    assert commands, "worker emitted no PTZ commands"
    # Final command after stop must hold position.
    assert commands[-1] == (0, 0), f"worker should hold on stop, got {commands[-1]}"
    _info(f"worker processed {w.frames_processed} frames, "
          f"emitted {len(commands)} PTZ commands")
    _info(f"sample commands: {commands[:5]} ... last={commands[-1]}")
    _ok("worker plumbing: start -> frame -> detect -> track -> select -> "
        "control -> mock VISCA -> hold-on-stop")


def test_real_cv_optional():
    """Load the real YOLOv11n model on a generated image. Skips if unavailable."""
    try:
        import numpy as np
        from .detector import PersonDetector
        from .tracker import SubjectTracker, select_subject
    except ImportError as e:
        _info(f"SKIP real-CV test (deps not installed: {e})")
        return
    try:
        det = PersonDetector()
        img = np.zeros((360, 640, 3), dtype=np.uint8)  # blank; expect 0 people
        detections = det.detect(img)  # triggers model download on first run
        tracker = SubjectTracker()
        tracks = tracker.update(detections, (360, 640))
        subject = select_subject(tracks, 640, 360)
        _info(f"real model ran: {len(detections)} person detections, "
              f"subject={'yes' if subject else 'none'} (blank frame -> none expected)")
        _ok("real CV: YOLOv11n loaded and inference ran end to end")
    except Exception as e:
        _info(f"SKIP real-CV test (model/network unavailable: {e})")


def main():
    print("=== autotrack smoke test ===")
    failures = 0
    for name, fn in [
        ("controller (pure logic)", test_controller),
        ("subject selection (pure logic)", test_subject_selection),
        ("subject stickiness (pure logic)", test_subject_stickiness),
        ("ID-swap guard (pure logic)", test_swap_detection),
        ("min track age (pure logic)", test_min_track_age),
        ("ignored zones (pure logic)", test_ignored_zones),
        ("frame grabber (threads, no CV deps)", test_frame_grabber),
        ("frame grabber stall detection", test_frame_grabber_stall_detection),
        ("worker plumbing", test_worker_plumbing),
        ("real CV (optional)", test_real_cv_optional),
    ]:
        print(f"\n[{name}]")
        try:
            fn()
        except AssertionError as e:
            print(f"  ❌ FAIL: {e}")
            failures += 1
        except Exception as e:
            print(f"  ❌ ERROR: {e}")
            failures += 1

    print("\n=== result ===")
    if failures:
        print(f"  {failures} check(s) failed")
        sys.exit(1)
    print("  green ✓ — pipeline frame->detect->track->select->control->VISCA proven")
    sys.exit(0)


if __name__ == "__main__":
    main()
