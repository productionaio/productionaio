"""Tests for the per-board wire-format frames.

A package rather than a bare directory for the same reason
``tests/audio`` is: ``unittest discover`` will not recurse into a
non-package subdirectory, and CI runs

    cd py_backend && python3 -m unittest discover -s tests
"""
