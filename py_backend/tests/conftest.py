"""Pytest bootstrap for the Python backend test suite.

``py_backend`` is not an installed package — ``main.py`` runs from inside the
directory and imports ``modules.*`` relative to it, and PyInstaller bundles it
the same way. Putting ``py_backend`` on ``sys.path`` here lets the tests use
exactly the same import paths the running backend does, with no packaging
changes and no ``PYTHONPATH`` in the runner.

Run from the repo root::

    python -m pytest py_backend/tests -v
"""

import os
import sys

_PY_BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PY_BACKEND not in sys.path:
    sys.path.insert(0, _PY_BACKEND)
