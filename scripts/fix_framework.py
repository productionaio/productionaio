#!/usr/bin/env python3
"""
fix_framework.py — called by release.yml before the backend is codesigned.

PyInstaller bundles Python.framework from the tool-cache Python, but the
structure varies: sometimes it's a flat Python.framework/Python (real dylib),
sometimes it already has a versioned Versions/ tree with symlinks.

codesign fails unless the framework has the canonical macOS layout:
    Python.framework/
      Python   -> Versions/Current/Python    (symlink)
      Resources -> Versions/Current/Resources (symlink)
      Versions/
        Current -> 3.11                       (symlink)
        3.11/
          Python          (the real dylib)
          Resources/
            Info.plist    (CFBundlePackageType=FMWK)
"""
import os
import sys
import plistlib
import shutil

BACKENDS = [
    "py_backend/dist/paio-backend-arm64",
    "py_backend/dist/paio-backend-x64",
]

PLIST_DATA = {
    "CFBundleDevelopmentRegion": "English",
    "CFBundleExecutable": "Python",
    "CFBundleIdentifier": "org.python.python",
    "CFBundleInfoDictionaryVersion": "6.0",
    "CFBundleName": "Python",
    "CFBundlePackageType": "FMWK",
    "CFBundleVersion": "3.11",
}


def fix_framework(fw):
    print(f"=== Fixing {fw} ===")
    print(f"  Contents: {sorted(os.listdir(fw))}")

    # Locate the real (non-symlink) Python dylib using realpath
    actual = None
    for candidate in [
        os.path.join(fw, "Versions", "3.11", "Python"),
        os.path.join(fw, "Python"),
    ]:
        real = os.path.realpath(candidate)
        if os.path.isfile(real):
            actual = real
            print(f"  Real dylib: {actual}")
            break

    if actual is None:
        print(f"ERROR: cannot find real Python dylib in {fw}")
        sys.exit(1)

    # Ensure Versions/3.11/Resources/ exists
    v311 = os.path.join(fw, "Versions", "3.11")
    res_dir = os.path.join(v311, "Resources")
    os.makedirs(res_dir, exist_ok=True)

    # Copy real dylib to Versions/3.11/Python if it isn't already there
    target = os.path.join(v311, "Python")
    if actual != os.path.realpath(target) if os.path.exists(target) else True:
        shutil.copy2(actual, target)
        print(f"  Copied dylib -> {target}")

    # Fix top-level Python entry: remove anything there, create symlink
    top_py = os.path.join(fw, "Python")
    if os.path.islink(top_py) or os.path.isfile(top_py):
        os.unlink(top_py)
    os.symlink("Versions/Current/Python", top_py)
    print(f"  Symlink: Python -> {os.readlink(top_py)}")

    # Fix top-level Resources entry: symlink only if not a real dir
    top_res = os.path.join(fw, "Resources")
    if os.path.islink(top_res):
        os.unlink(top_res)
    if not os.path.isdir(top_res):
        os.symlink("Versions/Current/Resources", top_res)
        print(f"  Symlink: Resources -> {os.readlink(top_res)}")

    # Fix Versions/Current symlink
    cur = os.path.join(fw, "Versions", "Current")
    if os.path.islink(cur):
        os.unlink(cur)
    if not os.path.exists(cur):
        os.symlink("3.11", cur)
        print(f"  Symlink: Versions/Current -> 3.11")

    # Write authoritative Info.plist
    plist_path = os.path.join(res_dir, "Info.plist")
    with open(plist_path, "wb") as f:
        plistlib.dump(PLIST_DATA, f, fmt=plistlib.FMT_XML)
    print(f"  Wrote Info.plist: {plist_path}")
    print("  Done.")


for backend in BACKENDS:
    fw = os.path.join(backend, "_internal", "Python.framework")
    if not os.path.isdir(fw):
        print(f"No Python.framework in {backend} - skipping")
        continue
    fix_framework(fw)

print("All frameworks fixed.")
