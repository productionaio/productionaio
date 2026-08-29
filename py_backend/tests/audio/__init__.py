"""Tests for the audio console abstraction layer.

A package rather than a bare directory because ``unittest discover`` will not
recurse into a non-package subdirectory, and the existing CI command is

    cd py_backend && python3 -m unittest discover -s tests
"""
