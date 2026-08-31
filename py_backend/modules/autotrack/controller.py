"""PTZ control mapping for autotrack.

Pure Python — NO heavy dependencies. This is the part that turns "where is the
subject in the frame" into "how should the camera move", so it must stay simple,
fast, and independently testable.

Model: the existing VISCA driver only offers *continuous* pan/tilt
(`send_visca_command(cam, 'pantilt', pan_speed, tilt_speed)`) with signed speeds
in [-24, 24]. So we run a small proportional controller:

    error  = (subject_center - frame_target) / (frame_dim / 2)   # normalized [-1, 1]
    speed  = clamp(gain * error, -MAX, MAX)                       # with EMA smoothing
    if |error| < dead_zone: speed = 0                            # hold still near target

Framing target system:
    The controller drives the subject's bbox center toward a *target point*, not
    necessarily dead-center. The target is given as normalized fractions of the
    frame: `target_x_normalized` / `target_y_normalized` (0,0 = top-left,
    1,1 = bottom-right). 0.5/0.5 is dead-center (legacy behavior).

    Broadcast standard is the rule-of-thirds: the subject sits with their head
    near the upper third of frame, leaving ~10% headspace above it. For a
    head/upper-body bbox that puts the bbox *center* around y=0.33-0.40.

    `framing_mode` chooses how target_y is picked each frame:
      "auto"   (default): place the face (top of bbox) at the upper third.
                bbox center = 0.33 + 0.4 * bbox_height_normalized, so target_y
                grows with bbox size (0.45 at 30%, 0.53 at 50%, 0.61 at 70%),
                keeping the head in the upper third. Best out-of-box result.
      "thirds" : fixed 0.33 (upper third).
      "center" : fixed 0.5 (legacy dead-center).
      "custom" : use target_y_normalized verbatim, no adaptation.
    target_x is always taken from target_x_normalized (default 0.5, centered —
    broadcast convention for a single subject).

Pan sign convention (matches visca_client.send_visca_command):
    pan_speed  > 0  -> camera pans RIGHT   (subject is right of center)
    tilt_speed > 0  -> camera tilts UP      (subject is above center)
Note image coordinates: y increases downward, so a subject *above* center has a
*negative* y-error, which we negate to get a positive (up) tilt speed.

Tilt sign caveat (Fomako and similar PTZ heads):
    Some heads (notably Fomako) invert the tilt axis relative to the standard
    VISCA convention above: a "tilt UP" command physically drives the head DOWN
    (and vice-versa). With the textbook sign this turns the control loop into
    *positive* feedback — the camera runs away off the top/bottom of frame while
    the commanded tilt magnitude grows (observed: tilt=-2 -> -3 -> ... -> -9 as
    the head climbs). `ControllerConfig.tilt_invert` (default True, for Fomako)
    flips the bbox-y-error -> tilt-command sign so the loop is negative feedback
    again. Set it False per-camera for heads that follow the standard convention.
"""

from dataclasses import dataclass


# VISCA pan/tilt speed limits (see visca_client.py).
VISCA_MAX_SPEED = 24


@dataclass
class ControllerConfig:
    """Tunables. Defaults are sensible for a wide-ish PTZ following a person."""
    # Fraction of half-frame within which we consider the subject "centered"
    # and issue no movement. 0.10 == ±10% of center, per the MVP spec.
    dead_zone: float = 0.10
    # Proportional gain: normalized error (max 1.0) -> speed before clamping.
    # Deliberately conservative defaults: RTSP capture sits 0.5-2 s behind
    # live, and a P-controller with that much dead time overshoots and hunts
    # when driven hot. Start gentle; raise per-install once latency is
    # measured on real hardware (gains are settable via AUTOTRACK_START).
    pan_gain: float = 12.0
    tilt_gain: float = 10.0
    # Exponential-moving-average factor for output smoothing. Higher = snappier,
    # lower = smoother/laggier. 0.35 is a calm, non-jittery follow.
    smoothing: float = 0.35
    # Speeds below this are rounded to 0 — avoids buzzing the motor near the edge
    # of the dead zone.
    min_speed: int = 1
    # Hard cap on emitted speed (<= VISCA_MAX_SPEED). Lower it to make the camera
    # gentler than the VISCA maximum.
    max_speed: int = 10
    # Invert the tilt axis. True (default) suits Fomako-style heads whose "tilt
    # up" command physically drives the head DOWN — without it the control loop
    # is positive feedback and the camera runs away vertically. Set False for
    # heads that honor the standard VISCA convention (positive tilt = up).
    tilt_invert: bool = True
    # Framing target: where in the frame we drive the subject's bbox center to,
    # as normalized fractions (0..1; 0,0 = top-left). See the module docstring.
    # X defaults to 0.5 (centered — broadcast convention for a single subject).
    target_x_normalized: float = 0.5
    # Y default 0.40 puts the bbox center slightly above middle, landing the head
    # near the upper third with ~10% headspace. Used directly only when
    # framing_mode == "custom"; otherwise framing_mode picks target_y per frame.
    target_y_normalized: float = 0.40
    # How target_y is chosen each frame: "auto" (adapt to bbox size — default,
    # best out-of-box), "thirds" (fixed 0.33), "center" (fixed 0.5, legacy), or
    # "custom" (use target_y_normalized verbatim).
    framing_mode: str = "auto"


def _clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, value))


class PTZController:
    """Stateful proportional controller with dead zone and EMA smoothing.

    One instance per tracked camera (the worker owns it). `compute()` is called
    once per processed frame with the chosen subject's bbox.
    """

    def __init__(self, config: ControllerConfig = None):
        self.cfg = config or ControllerConfig()
        self._pan_ema = 0.0
        self._tilt_ema = 0.0

    def reset(self):
        """Clear smoothing state (e.g. when the subject is lost)."""
        self._pan_ema = 0.0
        self._tilt_ema = 0.0

    def _resolve_target_y(self, bbox_height_norm: float) -> float:
        """Pick the vertical framing target (normalized) for this frame.

        See the module docstring / ControllerConfig.framing_mode for the modes.
        """
        mode = self.cfg.framing_mode
        if mode == "center":
            return 0.5
        if mode == "thirds":
            return 0.33
        if mode == "custom":
            return self.cfg.target_y_normalized
        # "auto" (and any unknown value): place the face (top of bbox) at the
        # upper third. The face sits ~10% from the top of the bbox, so the bbox
        # center = 0.33 + 0.4 * bbox_height_normalized. Clamped to [0.35, 0.70]
        # for safety. Examples: bbox 30% -> 0.45, 50% -> 0.53, 70% -> 0.61.
        target_y = 0.33 + 0.4 * bbox_height_norm
        return _clamp(target_y, 0.35, 0.70)

    def compute(self, bbox, frame_width: int, frame_height: int):
        """Map a subject bbox to (pan_speed, tilt_speed) signed ints.

        bbox is (x1, y1, x2, y2) in pixel coords. Returns a tuple of ints in
        [-max_speed, max_speed]. (0, 0) means "hold position".
        """
        if not bbox or frame_width <= 0 or frame_height <= 0:
            # No subject this frame — decay smoothing toward zero so motion eases
            # out rather than stopping abruptly, then report stop.
            self._pan_ema *= (1.0 - self.cfg.smoothing)
            self._tilt_ema *= (1.0 - self.cfg.smoothing)
            return self._finalize(self._pan_ema, self._tilt_ema)

        x1, y1, x2, y2 = bbox
        subj_cx = (x1 + x2) / 2.0
        subj_cy = (y1 + y2) / 2.0

        # Resolve the framing target. X is fixed; Y depends on framing_mode and
        # (for "auto") the subject's apparent size this frame.
        bbox_height_norm = (y2 - y1) / frame_height
        target_x = self.cfg.target_x_normalized
        target_y = self._resolve_target_y(bbox_height_norm)

        # Normalized error in [-1, 1]: positive x = subject right of the target,
        # positive y = subject below the target.
        err_x = (subj_cx - frame_width * target_x) / (frame_width / 2.0)
        err_y = (subj_cy - frame_height * target_y) / (frame_height / 2.0)

        # Dead zone: inside the box, command zero on that axis.
        if abs(err_x) < self.cfg.dead_zone:
            err_x = 0.0
        if abs(err_y) < self.cfg.dead_zone:
            err_y = 0.0

        # Proportional term. Tilt sign depends on the head's wiring:
        #   tilt_invert=False (standard VISCA): subject above center (err_y < 0)
        #     should tilt UP (positive tilt_speed) -> negate err_y.
        #   tilt_invert=True  (Fomako, default): the head's tilt axis is reversed,
        #     so subject below center (err_y > 0) -> positive tilt -> head goes
        #     DOWN to recenter. Use err_y directly to make the loop negative
        #     feedback instead of a runaway.
        raw_pan = self.cfg.pan_gain * err_x
        raw_tilt = self.cfg.tilt_gain * (err_y if self.cfg.tilt_invert else -err_y)

        # EMA smoothing.
        a = self.cfg.smoothing
        self._pan_ema = a * raw_pan + (1 - a) * self._pan_ema
        self._tilt_ema = a * raw_tilt + (1 - a) * self._tilt_ema

        return self._finalize(self._pan_ema, self._tilt_ema)

    def _finalize(self, pan: float, tilt: float):
        cap = min(self.cfg.max_speed, VISCA_MAX_SPEED)
        pan = _clamp(pan, -cap, cap)
        tilt = _clamp(tilt, -cap, cap)

        pan_i = int(round(pan))
        tilt_i = int(round(tilt))
        # Squelch sub-threshold buzzing.
        if abs(pan_i) < self.cfg.min_speed:
            pan_i = 0
        if abs(tilt_i) < self.cfg.min_speed:
            tilt_i = 0
        return pan_i, tilt_i
