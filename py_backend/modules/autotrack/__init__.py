"""Supervision-powered AI autotrack for ProductionAIO (MVP scaffold).

A per-camera person-tracking PTZ control loop: read a video stream -> detect
people (YOLOv11n + Supervision ByteTrack) -> pick one subject -> map bbox offset
to VISCA pan/tilt with dead zone + smoothing -> drive the existing PTZ path.

This package is **import-safe**: importing it does NOT require the CV stack
(ultralytics / supervision / torch / opencv). Those are imported lazily only when
a worker actually starts, so the backend boots fine when the deps are absent —
the feature is simply unavailable until they're installed.

Public API (used by py_backend/main.py's dispatcher):
    start_autotrack, stop_autotrack, get_autotrack_status, set_event_notifier
"""

from .worker import (
    start_autotrack,
    stop_autotrack,
    get_autotrack_status,
    set_event_notifier,
    stop_all,
)

__all__ = [
    "start_autotrack",
    "stop_autotrack",
    "get_autotrack_status",
    "set_event_notifier",
    "stop_all",
]
