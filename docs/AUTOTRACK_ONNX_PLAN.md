# Autotrack v0.3 — ONNX Runtime Migration (Design)

**Status:** design only — nothing in this document is implemented.
**Target:** autotrack v0.3, after the v0.2 hardening pass (arbiter, stickiness,
zones, freshest-frame capture) has been field-validated.
**Source:** dev audit 2026-06 §5 ("Productizing AI control"), which rates this
the single highest-leverage architecture decision on the AI roadmap.

## Why migrate

The MVP detector rides on `ultralytics` + `torch`, which only exists for
someone who ran `pip install ultralytics` into a dev environment. Shipping it
means bundling **1–2.5 GB** (platform/CUDA dependent) into an installer that
currently measures tens of MB. That is a non-starter, and the longer CV
features accrete onto the ultralytics API, the more expensive the exit gets.

ONNX Runtime replaces the whole stack with **~50–150 MB** including execution
providers, and *improves* the hardware story:

| Platform | Execution provider | Expectation (yolo11n @ 640px) |
|---|---|---|
| macOS M-series | CoreML EP (Apple Neural Engine) | >30 fps, faster than torch-MPS |
| Windows, any GPU (NVIDIA/AMD/Intel iGPU) | DirectML EP | real-time; far broader than CUDA |
| CPU-only laptops | CPU EP | ~10–15 fps; near-real-time at 416px |

A control loop that shouldn't act faster than ~10 Hz (the v0.2 arbiter caps
autotrack output at 8 Hz) is satisfied by every row of that table.

## What changes (and what doesn't)

The v0.2 architecture already isolates everything that needs to move:

```
frame_source.LatestFrameGrabber ──► detector.PersonDetector ──► tracker.SubjectTracker
        (unchanged)                  (REWRITTEN, ~150 lines)      (unchanged — ByteTrack
                                                                   consumes numpy arrays)
                                          │
                              controller / selector / zones / arbiter
                                          (unchanged, pure Python)
```

1. **One-time dev-machine export step** (not in the app):
   `yolo export model=yolo11n.pt format=onnx imgsz=640` → commit/ship
   `yolo11n.onnx` (~10 MB) as a downloadable asset.
2. **`detector.py` rewrite** behind the existing interface
   (`PersonDetector(model_path, conf, device).detect(frame) -> sv.Detections`-shaped output):
   - letterbox resize + BGR→RGB + NHWC→NCHW + /255 preprocessing (~40 lines);
   - `onnxruntime.InferenceSession` with EP priority list
     `[CoreML, DirectML, CUDA, CPU]` filtered by availability — auto-select
     with CPU fallback, overridable via the existing `device` config key;
   - NMS + class-0 (person) filter + un-letterbox postprocessing (~40 lines);
   - output stays a plain `(N,4) xyxy + conf` numpy bundle, which is exactly
     what `supervision.ByteTrack.update_with_detections` consumes today.
3. **Dependency swap** in requirements: `ultralytics`/`torch` →
   `onnxruntime` (mac: `onnxruntime` w/ CoreML built in; win:
   `onnxruntime-directml`). `supervision` and `opencv-python-headless` stay.
4. **Keep the ultralytics path behind a flag during validation**
   (`detector_backend: "onnx" | "ultralytics"`, default `onnx`) so field
   comparisons are one config key, then delete the torch path.

## Sidecar packaging (composes with, not blocked by, the ONNX swap)

Per audit §2.1/§5, CV should ultimately run in a **separate process**:
(a) a cv2/native crash must not take down ATEM/audio/show control mid-service;
(b) the AI pack becomes a separately-downloaded component, exactly like the
existing go2rtc binary (`scripts/download-go2rtc.sh`, `go2rtc_manager.py`
subprocess supervision pattern).

Plan: a small PyInstaller "AI pack" bundle (onnxruntime + opencv + supervision
+ the autotrack package) fetched on first AI-Track enable; backend ↔ sidecar
over a local socket carrying only bbox/track tuples (tiny, latency-free). The
v0.2 seams (`FrameSource`, `PersonDetector`, pure-Python control core) are the
process boundary — the worker keeps its control loop in the backend and the
sidecar only answers "where are the people in this frame".

ONNX shrinks the pack to the point where it may eventually fit the main
installer; sidecar-first keeps the crash-isolation win either way.

## Validation plan

- Parity harness: run both backends over a recorded service clip; assert
  per-frame IoU of detections > 0.9 and identical ByteTrack ID continuity.
- Perf matrix: fps + frame_age_ms (already in `AUTOTRACK_STATUS` telemetry as
  of v0.2) on M-series, Windows/DirectML, CPU-only.
- Smoke test gains a `detector_backend=onnx` leg; the existing layered design
  (pure logic always, real CV skip-not-fail) is unchanged.

## Sequencing (from audit §7)

1. ONNX migration spike (this doc) — *before* more CV features accrete.
2. AI-pack sidecar packaging using the go2rtc download pattern.
3. Device-selection auto-detect with CPU fallback.

Estimated 4–5 days for the detector swap, 4–6 for the sidecar — independent
workstreams, sidecar can ship one release later.

## Out of scope for v0.3

- Cloud / hybrid inference (audit §5 verdict: wrong physics for real-time PTZ
  control; revisit only for non-realtime director/analytics features).
- Zoom-follow, tap-to-track UI, program-aware tracking — separate features on
  the roadmap; none depend on the runtime choice.
