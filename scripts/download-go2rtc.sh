#!/usr/bin/env bash
# Download go2rtc binaries for Mac arm64 + amd64 into build/bin/.
# Idempotent — skips downloads if the target file already exists.
# Used by `npm run fetch:go2rtc` and the release CI workflow.

set -euo pipefail

GO2RTC_VERSION="v1.9.14"
BASE_URL="https://github.com/AlexxIT/go2rtc/releases/download/${GO2RTC_VERSION}"

BIN_DIR="$(cd "$(dirname "$0")/.." && pwd)/build/bin"
mkdir -p "$BIN_DIR"

download() {
    local name="$1"
    local out="$BIN_DIR/$name"
    if [[ -f "$out" && -s "$out" ]]; then
        echo "✓ $name already present — skipping"
        return 0
    fi
    # The GitHub release ships zipped archives, not bare binaries. Each zip
    # contains a single file named `go2rtc` (no platform suffix), so we
    # download to a tempdir, unzip, then rename to the platform-specific
    # filename our package.json extraResources expects.
    local tmp_zip
    tmp_zip="$(mktemp -t "go2rtc-${name}-XXXXXX").zip"
    local tmp_dir
    tmp_dir="$(mktemp -d -t "go2rtc-${name}-XXXXXX")"
    echo "↓ Downloading ${name}.zip ..."
    curl -fsSL "$BASE_URL/${name}.zip" -o "$tmp_zip"
    unzip -oq "$tmp_zip" -d "$tmp_dir"
    if [[ ! -f "$tmp_dir/go2rtc" ]]; then
        echo "✗ Expected 'go2rtc' inside ${name}.zip — archive layout changed?" >&2
        rm -rf "$tmp_zip" "$tmp_dir"
        return 1
    fi
    mv "$tmp_dir/go2rtc" "$out"
    chmod +x "$out"
    rm -rf "$tmp_zip" "$tmp_dir"
    echo "✓ $name → $out"
}

download "go2rtc_mac_arm64"
download "go2rtc_mac_amd64"

echo "✅ go2rtc binaries ready in $BIN_DIR"
