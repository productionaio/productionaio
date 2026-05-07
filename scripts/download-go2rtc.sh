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
    echo "↓ Downloading $name ..."
    curl -fsSL "$BASE_URL/$name" -o "$out"
    chmod +x "$out"
    echo "✓ $name → $out"
}

download "go2rtc_mac_arm64"
download "go2rtc_mac_amd64"

echo "✅ go2rtc binaries ready in $BIN_DIR"
