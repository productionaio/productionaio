#!/bin/bash
# Run this script locally (where gh is authenticated) to set up
# GitHub labels, milestones, and roadmap issues for Production AIO.
#
# Usage: ./scripts/setup-github.sh

set -e

REPO="augusteye/productionaio"

echo "Setting up GitHub project for $REPO"
echo "======================================"
echo ""

# ── Labels ──────────────────────────────────────────

echo "Creating labels..."

declare -A LABELS=(
  ["phase-1"]="0077cc:Phase 1: Local Production Control"
  ["phase-2"]="00aaff:Phase 2: Remote Production Hub"
  ["phase-3"]="33bbff:Phase 3: AI Agent Automation"
  ["phase-4"]="606878:Phase 4: Hardware & Distribution"
  ["audio"]="1d76db:Audio mixer integration"
  ["video"]="d93f0b:Video switching / ATEM"
  ["ptz"]="5319e7:PTZ camera control"
  ["decklink"]="f9d0c4:DeckLink / SDI capture"
  ["ui"]="e4e669:UI / frontend"
  ["backend"]="bfd4f2:Python backend"
  ["infra"]="c5def5:Infrastructure / CI / packaging"
)

for label in "${!LABELS[@]}"; do
  IFS=':' read -r color desc <<< "${LABELS[$label]}"
  gh label create "$label" --repo "$REPO" --color "$color" --description "$desc" 2>/dev/null && echo "  + $label" || echo "  = $label (exists)"
done

echo ""

# ── Milestones ──────────────────────────────────────

echo "Creating milestones..."

gh api repos/$REPO/milestones -f title="v0.1.0 - Local Production Control" \
  -f description="Single-operator control of audio, video, and cameras from one screen." \
  -f state=open 2>/dev/null && echo "  + v0.1.0" || echo "  = v0.1.0 (exists)"

gh api repos/$REPO/milestones -f title="v0.2.0 - Remote Production Hub" \
  -f description="Bridge mode at church, remote operator from anywhere." \
  -f state=open 2>/dev/null && echo "  + v0.2.0" || echo "  = v0.2.0 (exists)"

gh api repos/$REPO/milestones -f title="v0.3.0 - AI Agent Automation" \
  -f description="Audio analysis, shot composition, service flow automation." \
  -f state=open 2>/dev/null && echo "  + v0.3.0" || echo "  = v0.3.0 (exists)"

gh api repos/$REPO/milestones -f title="v1.0.0 - Hardware & Distribution" \
  -f description="Dedicated hardware box, multi-site, packaging, licensing." \
  -f state=open 2>/dev/null && echo "  + v1.0.0" || echo "  = v1.0.0 (exists)"

echo ""

# ── Roadmap Issues (Phase 1) ───────────────────────

echo "Creating Phase 1 issues..."

create_issue() {
  local title="$1"
  local body="$2"
  local labels="$3"
  local milestone="$4"
  gh issue create --repo "$REPO" --title "$title" --body "$body" --label "$labels" --milestone "$milestone" 2>/dev/null \
    && echo "  + $title" || echo "  ! Failed: $title"
}

M1="v0.1.0 - Local Production Control"

create_issue "[Audio] Test SQ6 bidirectional fader sync" \
  "Verify that fader changes on the mixer are reflected in the app and vice versa.\n\n- [ ] Faders sync from mixer to app\n- [ ] Faders sync from app to mixer\n- [ ] Channel names load correctly\n- [ ] Meters display live levels" \
  "phase-1,audio" "$M1"

create_issue "[Video] Validate ATEM connection and transitions" \
  "Test ATEM connection with real hardware.\n\n- [ ] Background 60s handshake connects\n- [ ] Program/preview buttons reflect live state\n- [ ] CUT transition works\n- [ ] AUTO transition works with configurable rate\n- [ ] T-bar manual transition (flip-flop)\n- [ ] Flip-flop preview swap after take" \
  "phase-1,video" "$M1"

create_issue "[PTZ] Test VISCA joystick and presets with real cameras" \
  "Verify PTZ control with actual cameras.\n\n- [ ] Pan/tilt responds correctly to joystick\n- [ ] No stop flooding (debounced)\n- [ ] Zoom in/out works\n- [ ] Preset store and recall\n- [ ] Tabbed camera selector switches correctly" \
  "phase-1,ptz" "$M1"

create_issue "[DeckLink] Test SDI capture pipeline" \
  "Validate DeckLink Duo 2 captures ATEM SDI outputs.\n\n- [ ] DeckLink device detected by ffmpeg\n- [ ] ATEM multiview feed displays in app\n- [ ] go2rtc WebRTC signaling works\n- [ ] Low latency (<500ms)" \
  "phase-1,decklink" "$M1"

create_issue "[Infra] First packaged release (macOS DMG)" \
  "Build and test the first distributable package.\n\n- [ ] electron-builder produces DMG\n- [ ] App launches from DMG on clean macOS\n- [ ] Python backend starts correctly\n- [ ] go2rtc auto-downloads on first run" \
  "phase-1,infra" "$M1"

echo ""

# ── Roadmap Issues (Phase 2) ───────────────────────

echo "Creating Phase 2 issues..."

M2="v0.2.0 - Remote Production Hub"

create_issue "[Remote] Bridge mode — headless church-side relay" \
  "Run Production AIO in headless mode at the church, exposing a WebSocket bridge for remote operators.\n\n- ZMQ bridge over WebSocket\n- Auto-discovery via homerun beacon\n- Secure tunnel (WireGuard or SSH)" \
  "phase-2,infra" "$M2"

create_issue "[Remote] Remote operator client" \
  "Web or Electron client that connects to the bridge and provides full control.\n\n- Same UI as local mode\n- Multiview via WebRTC relay\n- Latency-tolerant controls" \
  "phase-2,ui" "$M2"

create_issue "[Remote] Multi-site management" \
  "Manage multiple church locations from a single dashboard.\n\n- Site selector\n- Per-site profiles and presets\n- Status overview across sites" \
  "phase-2,infra" "$M2"

echo ""

# ── Roadmap Issues (Phase 3) ───────────────────────

echo "Creating Phase 3 issues..."

M3="v0.3.0 - AI Agent Automation"

create_issue "[AI] Speaker detection and auto-camera switching" \
  "Use audio analysis to detect the active speaker and automatically switch cameras.\n\n- Mic level thresholds\n- Configurable switch delay\n- Override by operator" \
  "phase-3,audio,video" "$M3"

create_issue "[AI] Shot composition rules engine" \
  "Define rules for PTZ framing based on context.\n\n- Wide shot for worship\n- Close-up for pastor\n- Rule priority and fallback\n- Manual override" \
  "phase-3,ptz" "$M3"

create_issue "[AI] Service flow automation" \
  "Sequence-based automation for recurring service elements.\n\n- Pre-programmed service order\n- Auto-recall scenes at each cue\n- Timer-based or audio-triggered transitions" \
  "phase-3,video,audio" "$M3"

echo ""
echo "Done! Check your repo at: https://github.com/$REPO"
