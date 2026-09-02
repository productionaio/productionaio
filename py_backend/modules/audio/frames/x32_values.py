"""X32 value conversions: level ⇄ dB, ``linf``/``logf`` ⇄ engineering units.

The scaffolding the abstraction shipped without. ``AudioConsole`` is dB-native
(``-inf`` off, ``+10.0`` ceiling); the X32 wire is normalized-float-native.
Nothing bridged the two, so every adapter would have re-derived the piecewise
curve — and got it subtly different.

**The curve.** The console maps a float in [0.0, 1.0] onto dB in four linear
segments, steepest at the bottom so the useful range gets the resolution::

    level ≥ 0.5      dB =  40·level − 30      (−10 … +10 dB)
    level ≥ 0.25     dB =  80·level − 50      (−30 … −10 dB)
    level ≥ 0.0625   dB = 160·level − 70      (−60 … −30 dB)
    level > 0.0      dB = 480·level − 90      (−90 … −60 dB)
    level = 0.0      −∞

Verified against both level appendices in the FW-4.06 reference: every one of
the 161 tabulated rows and all 1024 fader-float rows agree with this to within
the tables' own rounding (0.052 dB and 0.088 dB worst case respectively).

**The two step counts, which are the whole reason this file exists.** The
curve is shared; the *quantisation* is not.

======================================  ======  ============
Address                                 Steps   Resolution
======================================  ======  ============
``/ch/NN/mix/fader``, ``/dca/N/fader``   1024   0.02 dB at unity
``/ch/NN/mix/NN/level`` (bus send)        161   0.13 dB at unity
``/ch/NN/mix/mlevel``                     161   0.13 dB at unity
======================================  ======  ============

A single converter for both — PR #62 had exactly one, invisibly, because its
whole API was normalized end to end — puts a bus send up to 0.25 dB away from
where it was asked to go, and makes read-back verification either falsely fail
or uselessly loose depending on which tolerance you picked.

Questions to admin@productionaio.com belong on the adapter PR, not here:
everything in this module is arithmetic against a published table and is
checked in CI without a console present.
"""

from __future__ import annotations

import math
from typing import Dict, Tuple

from ..base import DB_MAX, DB_MIN, MINUS_INF
from .x32_osc import param_type

__all__ = [
    "DB_MIN",
    "DB_MAX",
    "MINUS_INF",
    "LEVEL_STEPS_FADER",
    "LEVEL_STEPS_SEND",
    "METER_MAX_FLOAT",
    "LevelScaleError",
    "level_to_db",
    "db_to_level",
    "quantise_level",
    "level_steps_for",
    "quantisation_db",
    "linf_to_value",
    "value_to_linf",
    "logf_to_value",
    "value_to_logf",
    "PARAM_RANGES",
    "meter_float_to_dbfs",
    "dbfs_to_meter_float",
]

#: Channel, aux, FX-return, bus, matrix and main faders, plus DCAs.
LEVEL_STEPS_FADER = 1024
#: Bus sends, matrix sends and mono-send level. Six and a half times coarser.
LEVEL_STEPS_SEND = 161

#: Meter floats run past unity — internal headroom reaches 8.0 (+18 dBFS).
#: Clamping at 1.0 is what hides clipping from the one operator who most needs
#: to see it.
METER_MAX_FLOAT = 8.0

#: (level threshold, slope, offset) for each segment, highest first.
_SEGMENTS: Tuple[Tuple[float, float, float], ...] = (
    (0.5, 40.0, -30.0),
    (0.25, 80.0, -50.0),
    (0.0625, 160.0, -70.0),
    (0.0, 480.0, -90.0),
)


class LevelScaleError(ValueError):
    """A level or step count outside what the console defines."""


# =====================================================================
#  level ⇄ dB
# =====================================================================

def level_to_db(level: float) -> float:
    """Normalized console float → dB. ``0.0`` → ``-inf``.

    ``-inf`` rather than ``-90.0`` because the console's own appendix prints
    ``-oo`` for level 0.0, and because the mirror needs "off" to compare and
    sort below every real value.
    """
    value = float(level)
    if math.isnan(value):
        raise LevelScaleError("level is NaN")
    if not 0.0 <= value <= 1.0:
        raise LevelScaleError(f"level {value!r} outside [0.0, 1.0]")
    if value == 0.0:
        return MINUS_INF
    for threshold, slope, offset in _SEGMENTS:
        if value >= threshold:
            return slope * value + offset
    # Unreachable: the last segment's threshold is 0.0 and value > 0.0 here.
    raise LevelScaleError(f"no segment covers level {value!r}")


def db_to_level(db: float, steps: int = LEVEL_STEPS_FADER) -> float:
    """dB → normalized console float, quantised to ``steps``.

    ``-inf`` → ``0.0``. Values outside [−90, +10] clamp rather than wrap, so a
    UI that sends +12 lands at the ceiling and not at the floor.
    """
    value = float(db)
    if math.isnan(value):
        raise LevelScaleError("dB is NaN")
    if value == MINUS_INF or value <= DB_MIN:
        return 0.0
    if value >= DB_MAX:
        return 1.0
    for threshold, slope, offset in _SEGMENTS:
        level = (value - offset) / slope
        # Each segment is valid over the level range whose dB image contains
        # `value`; walking highest-first, the first segment that yields a level
        # at or above its own threshold is the right one.
        if level >= threshold:
            return quantise_level(level, steps)
    return 0.0


def quantise_level(level: float, steps: int = LEVEL_STEPS_FADER) -> float:
    """Snap a level to the nearest of ``steps`` evenly spaced detents.

    1024-step faders sit on ``i/1023`` for ``i`` in 0…1023; 161-step sends on
    ``i/160``. Both appendices tabulate exactly that, which is why one divisor
    of ``steps - 1`` covers both.
    """
    if not isinstance(steps, int) or isinstance(steps, bool) or steps < 2:
        raise LevelScaleError(f"step count must be an int ≥ 2, got {steps!r}")
    value = float(level)
    if not 0.0 <= value <= 1.0:
        raise LevelScaleError(f"level {value!r} outside [0.0, 1.0]")
    divisor = steps - 1
    return round(value * divisor) / divisor


def level_steps_for(address: str) -> int:
    """Step count for a full X32 address — the 1024/161 lookup.

    Raises for an address that is not a level at all, rather than defaulting
    to the fader scale and being quietly wrong on every send.
    """
    if param_type(address) != "level":
        raise LevelScaleError(f"{address!r} is not a level parameter")
    leaf = address.rstrip("/").rsplit("/", 1)[-1]
    if leaf == "fader":
        return LEVEL_STEPS_FADER
    if leaf in ("level", "mlevel"):
        return LEVEL_STEPS_SEND
    raise LevelScaleError(f"{address!r}: no step count known for leaf {leaf!r}")


def quantisation_db(db: float, steps: int = LEVEL_STEPS_FADER) -> float:
    """Worst-case dB error a read-back may show after writing ``db``.

    Half the dB gap between the detents bracketing ``db`` — measured, not
    derived from a nominal slope, because the four segments meet at 0.0625,
    0.25 and 0.5 and the gap triples across the lowest of those joins. A
    tolerance taken from the local slope alone is optimistic by 3× at −61 dB,
    which is exactly where a verification pass would start failing writes that
    in fact landed correctly.

    Near unity this is 0.02 dB on a 1024-step fader and 0.125 dB on a 161-step
    send. That ratio is the whole reason the two scales cannot share a
    converter, and it is what ``AudioConsole.fader_quantisation_db`` reports.
    """
    if not isinstance(steps, int) or isinstance(steps, bool) or steps < 2:
        raise LevelScaleError(f"step count must be an int ≥ 2, got {steps!r}")
    value = float(db)
    if value == MINUS_INF:
        return 0.0
    divisor = steps - 1
    index = round(db_to_level(value, steps) * divisor)
    if index == 0:
        # Off is exact — and everything below the lowest real detent collapses
        # onto it, on the console as much as here.
        return 0.0
    gaps = []
    for lower in (index - 1, index):
        upper = lower + 1
        if lower < 1 or upper > divisor:
            continue
        gaps.append(level_to_db(upper / divisor) - level_to_db(lower / divisor))
    if not gaps:
        return 0.0
    return max(gaps) / 2.0


# =====================================================================
#  linf / logf ⇄ engineering units
# =====================================================================

def linf_to_value(norm: float, minimum: float, maximum: float) -> float:
    """``linf`` normalized float → engineering units, linearly."""
    value = _check_norm(norm)
    return minimum + value * (maximum - minimum)


def value_to_linf(value: float, minimum: float, maximum: float) -> float:
    """Engineering units → ``linf`` normalized float, clamped to [0, 1]."""
    if maximum == minimum:
        raise LevelScaleError("linf range is degenerate")
    return min(1.0, max(0.0, (float(value) - minimum) / (maximum - minimum)))


def logf_to_value(norm: float, minimum: float, maximum: float) -> float:
    """``logf`` normalized float → engineering units, logarithmically.

    Handles the descending case: ``eq/q`` is ``logf [10.0, 0.3, 72]``, i.e.
    Q *falls* as the float rises, and a formula that assumes min < max
    produces a plausible number for the wrong end of the control.
    """
    value = _check_norm(norm)
    if minimum <= 0 or maximum <= 0:
        raise LevelScaleError("logf endpoints must be positive")
    return minimum * (maximum / minimum) ** value


def value_to_logf(value: float, minimum: float, maximum: float) -> float:
    """Engineering units → ``logf`` normalized float, clamped to [0, 1]."""
    if minimum <= 0 or maximum <= 0:
        raise LevelScaleError("logf endpoints must be positive")
    if maximum == minimum:
        raise LevelScaleError("logf range is degenerate")
    target = float(value)
    if target <= 0:
        raise LevelScaleError(f"logf value must be positive, got {target!r}")
    return min(1.0, max(0.0,
                        math.log(target / minimum) / math.log(maximum / minimum)))


def _check_norm(norm: float) -> float:
    value = float(norm)
    if math.isnan(value):
        raise LevelScaleError("normalized value is NaN")
    if not 0.0 <= value <= 1.0:
        raise LevelScaleError(
            f"normalized value {value!r} outside [0.0, 1.0] — engineering "
            f"units do not go on the wire"
        )
    return value


#: ``leaf -> (kind, minimum, maximum, unit)``, transcribed from FW-4.06. Data
#: only; the adapter PR decides what to do with it.
PARAM_RANGES: Dict[str, Tuple[str, float, float, str]] = {
    "gate/thr": ("linf", -80.0, 0.0, "dB"),
    "gate/range": ("linf", 3.0, 60.0, "dB"),
    "gate/attack": ("linf", 0.0, 120.0, "ms"),
    "gate/hold": ("logf", 0.02, 2000.0, "ms"),
    "gate/release": ("logf", 5.0, 4000.0, "ms"),
    "gate/filter/f": ("logf", 20.0, 20000.0, "Hz"),
    "dyn/thr": ("linf", -60.0, 0.0, "dB"),
    "dyn/knee": ("linf", 0.0, 5.0, ""),
    "dyn/mgain": ("linf", 0.0, 24.0, "dB"),
    "dyn/attack": ("linf", 0.0, 120.0, "ms"),
    "dyn/hold": ("logf", 0.02, 2000.0, "ms"),
    "dyn/release": ("logf", 5.0, 4000.0, "ms"),
    "dyn/mix": ("linf", 0.0, 100.0, "%"),
    "dyn/filter/f": ("logf", 20.0, 20000.0, "Hz"),
    "eq/f": ("logf", 20.0, 20000.0, "Hz"),
    "eq/g": ("linf", -15.0, 15.0, "dB"),
    "eq/q": ("logf", 10.0, 0.3, ""),
    "preamp/trim": ("linf", -18.0, 18.0, "dB"),
    "preamp/hpf": ("logf", 20.0, 400.0, "Hz"),
    "mix/pan": ("linf", -100.0, 100.0, ""),
}


# =====================================================================
#  Meters
# =====================================================================

def meter_float_to_dbfs(level: float) -> float:
    """Linear meter float → dBFS. ``0.0`` → ``-inf``; ``8.0`` → ``+18.06``.

    Deliberately *not* clamped at 0 dBFS. See :data:`METER_MAX_FLOAT`.
    """
    value = float(level)
    if math.isnan(value):
        raise LevelScaleError("meter level is NaN")
    if value <= 0.0:
        return MINUS_INF
    return 20.0 * math.log10(value)


def dbfs_to_meter_float(dbfs: float) -> float:
    """dBFS → linear meter float. The inverse, for stubs and fixtures."""
    value = float(dbfs)
    if value == MINUS_INF:
        return 0.0
    if math.isnan(value):
        raise LevelScaleError("dBFS is NaN")
    return 10.0 ** (value / 20.0)
