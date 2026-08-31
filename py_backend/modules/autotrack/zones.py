"""Ignored zones — polygon regions where person detections are suppressed.

Why: YOLO happily detects people *on projection screens*. In the church use
case the IMAG screen usually shows the preacher's face at 4x scale near frame
center, so the heuristic locks onto the screen — and because following the
screen keeps the screen centered, it is a stable attractor (the camera tracks
the video of the person instead of the person). The cure is operator-painted
exclusion polygons over screens, confidence monitors, and out-of-bounds areas.

Zones are lists of (x, y) vertices in NORMALIZED coordinates (0..1 relative to
frame width/height) so they survive resolution changes between the preview the
operator painted on and the stream the worker reads.

Pure Python, no dependencies — trivially unit-testable, mirrors the
controller/selector split in this package.
"""


def point_in_polygon(x, y, polygon) -> bool:
    """Ray-casting point-in-polygon test.

    `polygon` is a sequence of (x, y) pairs (>= 3). Points exactly on an edge
    may land on either side — irrelevant at this feature's precision.
    """
    n = len(polygon)
    if n < 3:
        return False
    inside = False
    j = n - 1
    for i in range(n):
        xi, yi = polygon[i][0], polygon[i][1]
        xj, yj = polygon[j][0], polygon[j][1]
        if (yi > y) != (yj > y):
            x_cross = (xj - xi) * (y - yi) / (yj - yi) + xi
            if x < x_cross:
                inside = not inside
        j = i
    return inside


def normalize_zones(raw):
    """Validate/clean a zones payload from a command into [[(x,y), ...], ...].

    Accepts a list of polygons, each a list of [x, y] pairs in 0..1. Polygons
    with fewer than 3 valid vertices are dropped; non-numeric input is dropped.
    Returns [] for anything unusable — bad config must never break tracking.
    """
    zones = []
    if not isinstance(raw, (list, tuple)):
        return zones
    for poly in raw:
        if not isinstance(poly, (list, tuple)):
            continue
        pts = []
        for pt in poly:
            try:
                x, y = float(pt[0]), float(pt[1])
            except (TypeError, ValueError, IndexError):
                continue
            pts.append((x, y))
        if len(pts) >= 3:
            zones.append(pts)
    return zones


def filter_ignored_zones(tracks, zones, frame_width, frame_height):
    """Drop tracks whose bbox center falls inside any ignored zone.

    The center is the right anchor: a person rendered on a screen has their
    whole bbox over the screen polygon, while a real person merely *walking in
    front of* a low screen keeps their center below it.
    """
    if not zones or frame_width <= 0 or frame_height <= 0:
        return tracks
    kept = []
    for t in tracks:
        x1, y1, x2, y2 = t.bbox
        cx = ((x1 + x2) / 2.0) / frame_width
        cy = ((y1 + y2) / 2.0) / frame_height
        if any(point_in_polygon(cx, cy, z) for z in zones):
            continue
        kept.append(t)
    return kept
