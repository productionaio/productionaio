# Phase 4.5 + 5a Plan — Web Operator Parity & Audio-Driven AI Production

## Phase 4.5: Web Operator Feature Parity

Finish the web operator (`web-operator/app.js`) so remote browser operators have the same control surface as the Electron client.

### 4.5.1 — Mixer Layer Switching UI
- Add bank buttons (Ch 1-8, 9-16, 17-24, 25-32, DCA, Bus, Main)
- Send layer-switch command to backend, re-render fader strips for selected bank
- Match the Electron `MixerControl.jsx` layer logic

### 4.5.2 — Channel Names on Faders
- Display channel names (already sent in bridge metadata) on each fader strip
- Update names when switching layers

### 4.5.3 — Real-Time Audio Metering
- Subscribe to meter data over WebSocket (backend already publishes via ZMQ PUB)
- Render simple vertical meter bars on each fader strip (CSS-only, no SVG needed)
- Throttle rendering to ~15fps to keep browser smooth

### 4.5.4 — ATEM Source Labels
- Replace hardcoded button numbers with custom source names from bridge metadata
- Apply to both program and preview button rows

### 4.5.5 — Stream/FOH Toggle
- Add toggle button to switch between main mix and stream/monitor bus view
- Mirror the Electron `MixerControl` stream view logic

### 4.5.6 — T-Bar Fader (stretch)
- Add vertical slider for manual ATEM transitions
- Low priority — cut/auto covers 95% of church use

### 4.5.7 — DSK Controls (stretch)
- Add downstream key on/off toggles
- Low priority — useful for lower-thirds but not critical for MVP

---

## Phase 5a: Audio-Driven AI Production

Cloud-based AI that makes production decisions from audio data only. No video analysis needed. Target latency: 50-200ms for decisions (audio meter data is tiny).

### Architecture

```
┌─────────────┐     ZMQ PUB      ┌──────────────┐    HTTP/WS     ┌───────────┐
│  X32/SQ     │ ──── meters ───→ │  py_backend   │ ──────────── → │ Claude API│
│  Mixer      │                  │  ai_engine.py │ ← decisions ── │ (Haiku)   │
└─────────────┘                  └──────┬───────┘                └───────────┘
                                        │
                                   dispatches
                                        │
                              ┌─────────┼──────────┐
                              ▼         ▼          ▼
                          ATEM cut   PTZ preset  Mixer mute
                          (program)  (recall)    (auto-gain)
```

### 5a.1 — AI Engine Module (`py_backend/modules/ai_engine.py`)
- New module that subscribes to mixer meter data (ZMQ SUB on port 5556)
- Maintains a rolling window of per-channel RMS levels (~500ms)
- Determines "who's talking" via simple threshold + hysteresis:
  - Channel is "active" if RMS > threshold for 300ms+
  - Channel goes "inactive" after 1.5s of silence (prevents flicker)
- Exposes state: `{ active_channels: [1, 3], primary_speaker: 1 }`
- No AI API call needed for basic detection — this is pure DSP logic

### 5a.2 — Mic-to-Camera Mapping (Config)
- New config section in profile: `ai_production` settings
  - `mic_camera_map`: `{ "ch1": "camera1_preset3", "ch5": "camera2_preset1" }`
  - `default_shot`: camera/preset for when no mic is active (e.g., wide shot)
  - `cut_mode`: `"hard_cut"` | `"auto_transition"` | `"preview_only"`
  - `hold_time_ms`: minimum time before switching (prevent rapid cuts) — default 3000ms
  - `enabled`: master on/off toggle
- UI: New "AI Production" panel in SystemSetupDrawer — dropdown mappings per mic channel

### 5a.3 — Auto-Switch Logic
- When `primary_speaker` changes → dispatch ATEM command:
  - Look up mic → camera/preset mapping
  - If `cut_mode` is `hard_cut`: send ATEM cut to mapped input
  - If `auto_transition`: send ATEM auto
  - If `preview_only`: only change preview (operator confirms with manual cut)
- Respect `hold_time_ms` — don't switch if last switch was < 3 seconds ago
- When all mics go silent → switch to `default_shot` after `hold_time_ms`

### 5a.4 — Auto-Mute Inactive Mics
- Optional: mute channels that have been silent for >5 seconds
- Un-mute instantly when signal detected above threshold
- Configurable per-channel (some mics like ambient/choir should never auto-mute)
- Safety: never mute a channel that's currently "primary speaker"

### 5a.5 — AI Enhancement (Cloud, Optional)
- For smarter decisions beyond simple threshold detection, send context to Claude Haiku:
  - Current state: which mics active, current program source, time since last cut
  - Service context: "worship music" vs "sermon" vs "prayer" (user sets mode or auto-detect)
  - Claude returns: `{ action: "cut_to", camera: "camera1", preset: 3, reason: "speaker at pulpit" }`
- Rate limit: max 1 API call per 2 seconds (avoid cost blowout)
- Haiku is fast (~200ms) and cheap (~$0.001/call)
- This is the "smart" layer on top of the DSP — not required for basic operation
- Subscription/API key config in settings

### 5a.6 — AI Production UI Panel
- New collapsible panel in main control surface (like Scene Recall)
- Shows:
  - Master enable/disable toggle
  - Current mode indicator (AI active, standby, manual override)
  - Active mic indicators (which channels are "hot")
  - Next predicted cut (preview of what AI will do)
  - "Override" button — temporarily disables AI for 30s when operator takes manual control
- When operator manually cuts, AI pauses for `hold_time_ms` then resumes

### 5a.7 — Web Operator AI Controls
- Mirror the AI panel in web-operator for remote operators
- Same enable/disable/override controls
- Real-time status of AI decisions via relay WebSocket

---

## Implementation Order

| Step | What | Effort | Priority |
|------|-------|--------|----------|
| 4.5.1 | Mixer layer switching | Medium | Critical |
| 4.5.2 | Channel names | Small | Critical |
| 4.5.3 | Audio metering | Medium | High |
| 4.5.4 | ATEM source labels | Small | High |
| 4.5.5 | Stream/FOH toggle | Small | Medium |
| 5a.1 | AI engine (DSP) | Medium | Critical |
| 5a.2 | Mic-camera config | Medium | Critical |
| 5a.3 | Auto-switch logic | Medium | Critical |
| 5a.4 | Auto-mute | Small | Medium |
| 5a.5 | Claude Haiku layer | Medium | Low (Phase 5b?) |
| 5a.6 | AI production panel | Medium | High |
| 5a.7 | Web operator AI | Small | Medium |
| 4.5.6 | T-bar fader | Small | Low |
| 4.5.7 | DSK controls | Small | Low |

**Total: ~6-8 working sessions for core (4.5.1-4.5.5 + 5a.1-5a.4 + 5a.6)**

---

## Key Decisions Needed

1. **Hold time default** — 3 seconds between cuts feels natural for sermons. Too fast = distracting, too slow = misses back-and-forth dialogue. Should this be adjustable per-mode?
2. **Auto-mute scope** — should auto-mute be part of 5a or deferred? It's powerful but risky if misconfigured.
3. **Claude Haiku integration (5a.5)** — build the DSP-only version first and see if it's sufficient? The AI layer adds cost + API key management complexity.
4. **Preview-only mode** — should this be the default for safety? (AI suggests, operator confirms)
