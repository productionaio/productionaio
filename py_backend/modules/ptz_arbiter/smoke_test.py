"""PTZ arbiter smoke test — pure logic, zero dependencies, no hardware.

Run from py_backend/:   python3 -m modules.ptz_arbiter.smoke_test

Uses an injected fake clock and a recording send function, so every policy
(operator priority, rate limit, dedupe, stop fast-path, force semantics) is
asserted deterministically.
"""

import sys

from .arbiter import PTZArbiter, ArbiterConfig


def _ok(msg):
    print(f"  ✅ {msg}")


class _Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t

    def advance(self, dt):
        self.t += dt


def _make(max_hz=8.0, grace=1.0):
    clock = _Clock()
    sent = []
    arb = PTZArbiter(send_fn=lambda cam, p, t: sent.append((cam, p, t)),
                     config=ArbiterConfig(manual_grace_s=grace, autotrack_max_hz=max_hz),
                     time_fn=clock)
    return arb, sent, clock


def test_rate_limit():
    """Autotrack output is throttled to max_hz even when every command differs."""
    arb, sent, clock = _make(max_hz=8.0)

    # Simulate a 30 fps worker emitting a changing velocity every frame for 1 s.
    for i in range(30):
        arb.submit_autotrack("cam1", (i % 20) + 1, 0)
        clock.advance(1.0 / 30.0)

    assert len(sent) <= 9, f"expected <=9 sends at 8 Hz over 1 s, got {len(sent)}"
    assert len(sent) >= 7, f"expected ~8 sends at 8 Hz over 1 s, got {len(sent)}"
    stats = arb.stats("cam1")
    assert stats["suppressed_rate"] > 0
    _ok(f"rate limit: 30 commands/s -> {len(sent)} sent (8 Hz cap)")


def test_dedupe():
    """Identical velocities are sent once; the per-frame 'stop' flood dies."""
    arb, sent, clock = _make()

    for _ in range(30):
        arb.submit_autotrack("cam1", 0, 0)  # subject centered, every frame
        clock.advance(1.0 / 30.0)

    assert len(sent) == 1, f"expected exactly 1 stop, got {len(sent)}"
    assert sent[0] == ("cam1", 0, 0)
    assert arb.stats("cam1")["suppressed_duplicate"] == 29
    _ok("dedupe: 30 identical stops -> 1 sent")


def test_stop_bypasses_rate_limit():
    """A transition to (0,0) goes out immediately even inside the rate window."""
    arb, sent, clock = _make(max_hz=2.0)  # 500 ms between sends

    assert arb.submit_autotrack("cam1", 10, 0)
    clock.advance(0.05)  # well inside the window
    assert arb.submit_autotrack("cam1", 0, 0), "stop must not be rate-limited"
    assert sent[-1] == ("cam1", 0, 0)
    _ok("safety: stop transition bypasses the rate limiter")


def test_operator_priority():
    """Manual activity suppresses autotrack for the grace window, then releases."""
    arb, sent, clock = _make(grace=1.0)

    assert arb.submit_autotrack("cam1", 5, 0)
    arb.notify_manual("cam1")  # operator grabs the joystick

    assert not arb.submit_autotrack("cam1", 6, 0), "autotrack must yield to operator"
    assert arb.manual_active("cam1")
    clock.advance(0.5)
    assert not arb.submit_autotrack("cam1", 7, 0), "grace window still open"

    clock.advance(0.6)  # 1.1 s after the manual command — window closed
    assert not arb.manual_active("cam1")
    assert arb.submit_autotrack("cam1", 7, 0), "autotrack resumes after grace"
    assert sent[-1] == ("cam1", 7, 0)
    assert arb.stats("cam1")["suppressed_operator"] == 2
    _ok("operator priority: yield during grace window, resume after")


def test_manual_slides_window():
    """Continuous joystick input keeps ownership — the window slides."""
    arb, sent, clock = _make(grace=1.0)

    for _ in range(5):  # operator holds the stick, command every 200 ms
        arb.notify_manual("cam1")
        clock.advance(0.2)
        assert not arb.submit_autotrack("cam1", 9, 9)
    clock.advance(1.0)
    assert arb.submit_autotrack("cam1", 9, 9)
    _ok("operator priority: sliding grace window during continuous input")


def test_force_semantics():
    """force=True bypasses dedupe/rate-limit but still yields to the operator."""
    arb, sent, clock = _make(max_hz=2.0)

    assert arb.submit_autotrack("cam1", 0, 0)
    # Dupe + inside rate window — but forced (worker exit hold-position).
    assert arb.submit_autotrack("cam1", 0, 0, force=True)
    assert len(sent) == 2

    arb.notify_manual("cam1")
    assert not arb.submit_autotrack("cam1", 0, 0, force=True), \
        "forced stop must not cancel the operator's own motion"
    _ok("force: bypasses throttles, still respects operator ownership")


def test_manual_clears_dedupe():
    """After a manual command, autotrack's next command is never deduped away."""
    arb, sent, clock = _make()

    assert arb.submit_autotrack("cam1", 4, 0)
    arb.notify_manual("cam1")          # operator moves the head somewhere else
    clock.advance(2.0)                 # grace expires
    assert arb.submit_autotrack("cam1", 4, 0), \
        "same velocity as before manual override must be re-sent"
    _ok("dedupe state resets on manual override")


def test_send_failure_recovery():
    """A send_fn exception is swallowed and the same command can retry."""
    calls = {"n": 0}

    def flaky(cam, p, t):
        calls["n"] += 1
        if calls["n"] == 1:
            raise OSError("socket gone")

    clock = _Clock()
    arb = PTZArbiter(send_fn=flaky, config=ArbiterConfig(), time_fn=clock)
    assert not arb.submit_autotrack("cam1", 3, 3), "failed send reports False"
    clock.advance(0.5)
    assert arb.submit_autotrack("cam1", 3, 3), "retry of same velocity not deduped"
    _ok("send failure: swallowed, retry not deduped")


def test_cameras_independent():
    """Ownership and dedupe state are per-camera."""
    arb, sent, clock = _make()

    arb.notify_manual("cam1")
    assert not arb.submit_autotrack("cam1", 2, 0)
    assert arb.submit_autotrack("cam2", 2, 0), "cam2 unaffected by cam1's operator"
    _ok("per-camera isolation")


def main():
    print("PTZ arbiter smoke test")
    print("─" * 50)
    tests = [
        test_rate_limit,
        test_dedupe,
        test_stop_bypasses_rate_limit,
        test_operator_priority,
        test_manual_slides_window,
        test_force_semantics,
        test_manual_clears_dedupe,
        test_send_failure_recovery,
        test_cameras_independent,
    ]
    failed = 0
    for t in tests:
        try:
            t()
        except AssertionError as e:
            failed += 1
            print(f"  ❌ {t.__name__}: {e}")
    print("─" * 50)
    if failed:
        print(f"❌ {failed}/{len(tests)} tests FAILED")
        return 1
    print(f"✅ all {len(tests)} tests passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
