#!/usr/bin/env python3
"""Rewrite the sha512/size fields in an electron-builder latest-mac.yml so they
match the DMGs as they exist on disk *now*.

electron-builder computes latest-mac.yml during the build, before the x64 DMG's
notarization ticket is stapled. Stapling mutates the DMG (size + hash change),
leaving the published yml describing a file that no longer exists. Run this after
stapling, before upload, to make the feed match the shipped DMGs.

Usage: refresh-latest-mac-yml.py <latest-mac.yml> [dmg_dir]
       dmg_dir defaults to the directory containing the yml.
"""
import base64
import hashlib
import os
import re
import sys

_digest_cache = {}


def digest(path):
    if path not in _digest_cache:
        h = hashlib.sha512()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        _digest_cache[path] = (base64.b64encode(h.digest()).decode(), os.path.getsize(path))
    return _digest_cache[path]


def main():
    if len(sys.argv) < 2:
        sys.exit("usage: refresh-latest-mac-yml.py <latest-mac.yml> [dmg_dir]")
    yml_path = sys.argv[1]
    dmg_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.dirname(os.path.abspath(yml_path))

    with open(yml_path) as f:
        lines = f.read().split("\n")

    # Top-level `path:` names the DMG that the top-level sha512 describes.
    top_path = None
    for ln in lines:
        m = re.match(r"^path:\s*(\S+)", ln)
        if m:
            top_path = m.group(1)

    out = []
    cur_url = None          # DMG named by the current files[] entry
    changed = []
    for ln in lines:
        m_url = re.match(r"^(\s*)-\s*url:\s*(\S+)", ln)
        if m_url:
            cur_url = m_url.group(2)
            out.append(ln)
            continue

        # indented sha512/size belong to the current files[] entry
        if cur_url and re.match(r"^\s+sha512:", ln):
            p = os.path.join(dmg_dir, cur_url)
            if os.path.exists(p):
                sha, _ = digest(p)
                indent = ln[: len(ln) - len(ln.lstrip())]
                new = f"{indent}sha512: {sha}"
                if new != ln:
                    changed.append(f"{cur_url} sha512")
                out.append(new)
                continue
        if cur_url and re.match(r"^\s+size:", ln):
            p = os.path.join(dmg_dir, cur_url)
            if os.path.exists(p):
                _, sz = digest(p)
                indent = ln[: len(ln) - len(ln.lstrip())]
                new = f"{indent}size: {sz}"
                if new != ln:
                    changed.append(f"{cur_url} size")
                out.append(new)
                continue

        # top-level sha512 (column 0) describes top_path
        if re.match(r"^sha512:", ln):
            cur_url = None
            if top_path and os.path.exists(os.path.join(dmg_dir, top_path)):
                sha, _ = digest(os.path.join(dmg_dir, top_path))
                new = f"sha512: {sha}"
                if new != ln:
                    changed.append("(top-level) sha512")
                out.append(new)
                continue

        # any other top-level key ends the current files[] entry
        if re.match(r"^[A-Za-z]", ln):
            cur_url = None
        out.append(ln)

    with open(yml_path, "w") as f:
        f.write("\n".join(out))

    if changed:
        print("refreshed: " + ", ".join(changed))
    else:
        print("no changes (yml already matches DMGs)")


if __name__ == "__main__":
    main()
