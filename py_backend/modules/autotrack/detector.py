"""Person detection for autotrack — YOLOv11n via ultralytics + Supervision.

`ultralytics`, `supervision`, and the torch stack are **heavy** and may not be
installed everywhere. Everything heavy is imported lazily inside methods, so this
module imports (and `compileall`s) cleanly without them. The first call to
`detect()` lazy-loads the model — ultralytics downloads `yolo11n.pt` (~5.5 MB) to
its cache on first use if it isn't already present, so we never bundle the weights.
"""

# COCO class id for "person".
PERSON_CLASS_ID = 0

# Default model. yolo11n = nano, the smallest/fastest YOLOv11 — right for a CPU
# MVP. Swap to yolo11s/m later for accuracy. Conservative per the
# "easier to upgrade than to bundle a binary" constraint.
DEFAULT_MODEL = "yolo11n.pt"


class PersonDetector:
    """Wraps a YOLO model and emits a person-filtered supervision.Detections."""

    def __init__(self, model_path: str = DEFAULT_MODEL, conf: float = 0.35,
                 device: str = None):
        self.model_path = model_path
        self.conf = conf
        self.device = device       # None -> ultralytics auto-selects (CPU/GPU)
        self._model = None
        self._sv = None

    def _ensure_model(self):
        """Lazy-load YOLO + supervision. Raises a clear error if deps missing."""
        if self._model is not None:
            return
        try:
            from ultralytics import YOLO
            import supervision as sv
        except ImportError as e:
            raise RuntimeError(
                "autotrack requires 'ultralytics' and 'supervision' "
                "(pip install ultralytics supervision). Original error: %s" % e
            )
        # Downloads yolo11n.pt on first use if not cached.
        self._model = YOLO(self.model_path)
        self._sv = sv

    def detect(self, frame):
        """Run detection on a BGR/numpy frame; return person-only Detections.

        Returns a `supervision.Detections`. Empty (len 0) when nobody is found.
        """
        self._ensure_model()
        sv = self._sv

        # verbose=False keeps ultralytics from spamming stdout each frame.
        kwargs = {"conf": self.conf, "verbose": False}
        if self.device:
            kwargs["device"] = self.device
        result = self._model(frame, **kwargs)[0]

        detections = sv.Detections.from_ultralytics(result)
        # Keep only people.
        if detections.class_id is not None:
            detections = detections[detections.class_id == PERSON_CLASS_ID]
        return detections

    @property
    def loaded(self) -> bool:
        return self._model is not None
