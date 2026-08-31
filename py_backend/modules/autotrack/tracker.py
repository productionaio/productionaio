"""Subject tracking + selection for autotrack.

Two layers, kept apart on purpose:

  * `select_subject(...)` is **pure Python** — given a list of tracked boxes it
    applies the "which person do we follow" heuristic. No heavy deps, so it is
    trivially unit-testable.

  * `SubjectTracker` wraps `supervision.ByteTrack` to assign stable track IDs
    across frames. `supervision` is imported lazily so this module still imports
    (and `compileall`s) on a machine without the CV stack installed.

Track structure used throughout autotrack is the lightweight `Track` dataclass:
    Track(track_id, bbox=(x1,y1,x2,y2), confidence, class_id)
"""

from dataclasses import dataclass
from typing import List, Optional


# Selection strategies.
STRATEGY_CENTER = "closest_center"   # default — pastors stand mid-frame
STRATEGY_LARGEST = "largest"         # biggest bbox (nearest / most prominent)


@dataclass
class Track:
    track_id: int
    bbox: tuple          # (x1, y1, x2, y2) in pixels
    confidence: float = 0.0
    class_id: int = 0    # COCO person == 0


def _bbox_center(bbox):
    x1, y1, x2, y2 = bbox
    return (x1 + x2) / 2.0, (y1 + y2) / 2.0


def _bbox_area(bbox):
    x1, y1, x2, y2 = bbox
    return max(0.0, x2 - x1) * max(0.0, y2 - y1)


def select_subject(tracks: List[Track], frame_width: int, frame_height: int,
                   strategy: str = STRATEGY_CENTER,
                   locked_id: Optional[int] = None) -> Optional[Track]:
    """Pick the single subject to follow from the current tracks.

    `locked_id` is the seam for the future "subject lock via UI tap" feature: if
    set and that track is still present, it always wins. Otherwise the heuristic
    decides. Returns None when there are no tracks.
    """
    if not tracks:
        return None

    # Subject lock (designed-for; not wired to UI in MVP): follow the locked
    # track while it exists.
    if locked_id is not None:
        for t in tracks:
            if t.track_id == locked_id:
                return t
        # Locked subject left frame — fall through to heuristic.

    if strategy == STRATEGY_LARGEST:
        return max(tracks, key=lambda t: _bbox_area(t.bbox))

    # Default: closest to frame center.
    fcx, fcy = frame_width / 2.0, frame_height / 2.0

    def dist2(t):
        cx, cy = _bbox_center(t.bbox)
        return (cx - fcx) ** 2 + (cy - fcy) ** 2

    return min(tracks, key=dist2)


@dataclass
class SelectorConfig:
    """Tunables for stateful subject selection (stickiness)."""
    strategy: str = STRATEGY_CENTER
    # Held subject absent for this many consecutive frames -> give up and
    # re-run the heuristic. At ~10 fps processing, 30 frames ≈ 3 s of grace
    # for momentary occlusion / detection flicker.
    lost_grace_frames: int = 30
    # A candidate must have been tracked for this many consecutive frames
    # before it is eligible for selection — a greeter crossing the frame for
    # a few frames never captures the camera.
    min_track_age: int = 3
    # If the held track's bbox area jumps by more than this factor between
    # consecutive sightings, assume ByteTrack re-used the ID on a different
    # body (an ID swap) and force re-selection.
    swap_area_ratio: float = 3.0


class SubjectSelector:
    """Sticky subject selection on top of ByteTrack IDs.

    The per-frame `select_subject` heuristic alone flaps: two people at similar
    center distance swap the chosen subject frame to frame, and the controller
    averages two targets into pointing between them. ByteTrack provides stable
    IDs precisely so we can hold one — this class does the holding.

    Policy:
      * Once a subject is chosen, keep following that track ID while it exists.
      * Re-run the heuristic ONLY when (a) the held track has been absent for
        `lost_grace_frames` consecutive frames, (b) an explicit `lock()` /
        `unlock()` request arrives (the UI tap-to-track seam), or (c) the held
        bbox jumps in area by `swap_area_ratio`, which signals an ID swap.
      * While the held subject is momentarily absent (inside the grace window)
        `select()` returns None — the camera holds rather than darting to the
        runner-up.
      * New candidates must be `min_track_age` frames old before they can win.

    Pure Python; one instance per worker, same lifecycle as the controller.
    """

    def __init__(self, config: SelectorConfig = None):
        self.cfg = config or SelectorConfig()
        self.held_id = None           # track we are currently following
        self._held_area = None        # bbox area at last sighting (swap check)
        self._missing = 0             # consecutive frames held_id was absent
        self._locked_id = None        # explicit operator lock (UI tap)
        self._ages = {}               # track_id -> consecutive frames seen

    # ── Operator lock (seam for tap-to-track UI) ─────────────────────────────

    def lock(self, track_id):
        """Pin selection to a specific track ID (operator tapped a person)."""
        self._locked_id = track_id
        self.held_id = track_id
        self._held_area = None
        self._missing = 0

    def unlock(self):
        """Drop the operator lock; heuristic re-selects on the next frame."""
        self._locked_id = None
        self._drop_hold()

    # ── Per-frame selection ──────────────────────────────────────────────────

    def select(self, tracks: List[Track], frame_width: int,
               frame_height: int) -> Optional[Track]:
        # Age bookkeeping: consecutive frames only — absence resets the count.
        present = {t.track_id: t for t in tracks}
        self._ages = {tid: self._ages.get(tid, 0) + 1 for tid in present}

        held = present.get(self.held_id) if self.held_id is not None else None

        if held is not None:
            area = _bbox_area(held.bbox)
            if self._held_area and area > 0:
                ratio = max(area / self._held_area, self._held_area / area)
                if ratio > self.cfg.swap_area_ratio:
                    # The "person" with this ID abruptly changed size — almost
                    # certainly an ID swap onto a different body. Re-select,
                    # excluding the suspect ID this frame (otherwise the
                    # heuristic can immediately re-pick the very track we just
                    # distrusted; it stays eligible on later frames).
                    suspect = self.held_id
                    self._drop_hold()
                    return self._reselect(tracks, frame_width, frame_height,
                                          exclude_id=suspect)
            self._held_area = area
            self._missing = 0
            return held

        if self.held_id is not None:
            # Held subject absent this frame.
            self._missing += 1
            if self._missing <= self.cfg.lost_grace_frames:
                return None  # hold the shot; don't dart to the runner-up
            # Grace exhausted: the subject is genuinely gone. An operator lock
            # doesn't survive its subject leaving — fall back to heuristic.
            self._locked_id = None
            self._drop_hold()

        return self._reselect(tracks, frame_width, frame_height)

    def _reselect(self, tracks, frame_width, frame_height,
                  exclude_id=None) -> Optional[Track]:
        eligible = [t for t in tracks
                    if self._ages.get(t.track_id, 0) >= self.cfg.min_track_age
                    and t.track_id != exclude_id]
        chosen = select_subject(eligible, frame_width, frame_height,
                                strategy=self.cfg.strategy,
                                locked_id=self._locked_id)
        if chosen is not None:
            self.held_id = chosen.track_id
            self._held_area = _bbox_area(chosen.bbox)
            self._missing = 0
        return chosen

    def _drop_hold(self):
        self.held_id = None
        self._held_area = None
        self._missing = 0


class SubjectTracker:
    """ByteTrack-backed multi-object tracker producing stable `Track` IDs.

    Lazy-imports supervision so importing this module never requires the CV
    stack. Call `update(detections, frame_shape)` once per frame with the
    detector's output; get back a list of `Track`.
    """

    def __init__(self):
        self._bytetrack = None  # built on first update()

    def _ensure_backend(self):
        if self._bytetrack is None:
            import supervision as sv  # lazy
            # TODO: ByteTrack deprecated in supervision v0.28; it is slated for
            # removal in v0.30. Migrate to supervision's replacement tracker
            # before relaxing the <0.30 pin in py_backend/requirements.txt.
            self._bytetrack = sv.ByteTrack()
            self._sv = sv

    def update(self, detections, frame_shape=None) -> List[Track]:
        """`detections` is a supervision.Detections (already person-filtered).

        Returns a list of `Track` with ByteTrack-assigned ids. Detections that
        ByteTrack doesn't (yet) assign an id are skipped.
        """
        self._ensure_backend()
        tracked = self._bytetrack.update_with_detections(detections)

        out: List[Track] = []
        n = len(tracked)
        for i in range(n):
            tid = tracked.tracker_id[i] if tracked.tracker_id is not None else None
            if tid is None:
                continue
            x1, y1, x2, y2 = tracked.xyxy[i]
            conf = float(tracked.confidence[i]) if tracked.confidence is not None else 0.0
            cls = int(tracked.class_id[i]) if tracked.class_id is not None else 0
            out.append(Track(track_id=int(tid), bbox=(float(x1), float(y1), float(x2), float(y2)),
                             confidence=conf, class_id=cls))
        return out

    def reset(self):
        """Drop all track state (e.g. on stream reconnect)."""
        self._bytetrack = None
