# Overnight Audit — v1.0.1 → main

**Date:** 2026-05-01
**Branch:** main
**Fix commit:** `095da18` — `fix: overnight audit — restore missing features, patch bugs`
**Scope:** v1.0 redesign feature-parity audit, bug sweep, fix-and-restore, ideas

The v1.0 redesign (commits `2deb3df` → `c4095f7`) replaced the old multi-panel
surface with a 4-card workspace plus toolbar. In doing so, several handlers
that App.jsx still exports lost their UI surface, and a few new V1 buttons
were sending commands no backend handler matched. Everything still type-checks
and runs, but those features were quietly broken on a real install.

This report catalogues every pre-v1.0 feature, marks its status in v1.0.1,
and lists the fixes that landed tonight.

---

## 1. Feature audit

| Area | Feature | Status | Notes |
|---|---|---|---|
| **PTZ** | Pan/tilt joystick | ✅ working | `V1Joystick` in V1Workspace.jsx; speed scaled by `ptzSpeed`. |
| | Zoom speed slider (1–7) | ⚠️ working but not used | UI value lives in `zoomSpeed` state but no button calls VISCA `zoom_in/out` from the V1 surface — zoom is only reachable via gamepad RB/LB. **Not fixed tonight; flagged as Idea #1.** |
| | Pan/tilt speed slider | ✅ working | scales joystick output. |
| | Focus near/auto/far | ❌ → ✅ FIXED | UI sent `PTZ_FOCUS` to a non-existent backend handler. Added `send_visca_focus_command` in `visca_client.py` and wired in `main.py`. |
| | Still preset recall (left-click) | ✅ working | |
| | Still preset record (right-click) | ✅ working | |
| | Animated preset play | ✅ working | |
| | Animated preset record | ✅ working | |
| | Animation loop mode | ✅ working | |
| | Animation bounce mode | ✅ working | |
| | Animation re-record preserves loopMode | ❌ → ✅ FIXED | `handleAnimStopRecording` clobbered `loopMode` on re-record; now preserves both `label` and `loopMode`. |
| | Preset naming (still + anim) | ❌ → ✅ FIXED | No UI in v1.0. Added shift-click rename on still presets and animation slots; persists via SAVE_PROFILE. |
| **ATEM** | Program input select (1–8) | ✅ working | |
| | Preview input select (1–8) | ✅ working | |
| | CUT | ✅ working | |
| | AUTO | ✅ working | sends `style: 'mix'/'dip'/'wipe'` chosen via TRANS pills. |
| | FTB | ✅ working | toggle, reflects `meState.ftb`. |
| | Transition type pick (MIX/DIP/WIPE) | ✅ working | local UI state, applied per-AUTO via `style` field. |
| | Fade time slider (1–250 frames) | ❌ → ✅ FIXED | UI sent `SET_TRANSITION_DURATION` but `atem_client.send_atem_command` only recognised lowercase `set_rate`. Added the V1 alias; `data.duration` falls back to `data.rate`. |
| **Mixer** | Fader display | ✅ working | |
| | Fader drag (touch/mouse) | ✅ working | sends `MIXER_FADER` via `handleMixerCommand` on every move. |
| | Mute toggle | ✅ working | |
| | VU meters | ⚠️ wobble-only when AI is off | Only `aiMeterLevels` feeds `meterLevels`; the `wobble()` smoother adds visual life when no real meter data is arriving. Backend has X32 meter polling via the AI engine. **Idea #2.** |
| | Channel pages (IN 1-16 / 17-32 / FX / MIXES / DCA) | ✅ working | |
| | LR master | ✅ working | |
| **Video** | Capture source display | ✅ working | go2rtc `capture_N` streams; auto-rescan via `LIST_CAPTURE_DEVICES`. |
| | PTZ RTSP feeds | ✅ working | tab pulls from `connectedChurch.cameras[].rtsp_url`. |
| | NDI tab | ⚠️ stub | placeholder only — backend doesn't enumerate NDI sources. **Idea #3.** |
| | Tally borders (PGM/PVW) | ✅ working | derived from `atemState.mes['0']`. |
| | Grid + Focus modes | ✅ working | |
| **Status bar** | Relay status / latency | ✅ working | |
| | ATEM/MIXER/VIDEO/CAM dots | ✅ working | |
| | OPS count + version | ✅ working | `require('../package.json').version` resolves because `nodeIntegration: true` (verified in `main.js:212`). |
| **Toolbar** | Project pill (name + Local/Bridge/Cloud) | ✅ working | |
| | Save project | ✅ working | flash animation works. |
| | Operator handoff | ✅ working | |
| | Settings drawer | ✅ working | |
| | Disconnect | ✅ working | |
| | Scenes UI | ❌ → ✅ FIXED | Old `<ScenesMenu>` component existed but wasn't rendered. `handleStoreScene` was never called from any UI. Added a Scenes pill + 8-slot popover in V1Shell (click recall, right-click store). Ctrl+1-8 still works. |
| | AI mic↔camera mapping | ❌ → ✅ FIXED | `setShowAiMappingModal(true)` was never called from any UI. Added a brain-icon button in the toolbar (only renders when both mixer + cameras are configured and not in remote mode). |
| **General** | Remote operator mode (bridge) | ✅ working | |
| | Local control disable | ✅ working | banner + RESUME button. |
| | Save flash | ✅ working | |
| | Gamepad controller | ✅ working | `<GamepadController>` mounts in CONTROL view; cycles through ATEM, PTZ, mixer fader, mute, scene-1 recall. |
| | First-launch setup | ✅ working | |
| | Setup wizard | ✅ working | |
| | Update banner | ✅ working | |
| | Trial banner | ✅ working | |

### Stranded handlers (defined but unreachable from V1 UI)

These remain present in App.jsx — kept per task instructions — but currently
have no UI surface other than what was added tonight:

| Handler | Purpose | Reachable? |
|---|---|---|
| `handleAiToggleEnabled` / `handleAiSetMode` / `handleAiSetHoldTime` / `handleAiOverride` | AI Production engine on/off, cut style, hold time, manual override | ❌ — only the **mapping** modal is now reachable. The toggle/mode/hold sliders need a panel. **Idea #4.** |
| `handleSourceLabelsChange` / `handleSceneNamesChange` | Custom label entry for ATEM inputs and scene slots | ❌ — neither has UI. **Idea #5.** |
| `handleAnimPresetsChange` | Bulk replace anim preset list | ❌ — no UI; covered by per-slot handlers in V1. |
| `setTheaterMode` | Hide-everything-but-feeds mode | ❌ — state declared, never toggled. |

---

## 2. Fixes applied (in commit `095da18`)

### Backend
- **`py_backend/modules/visca_client.py`** — added `send_visca_focus_command(camera_id, mode, direction, speed)` plus simulator stubs for `set_focus_mode` / `manual_focus`. Maps `direction='near'` → positive speed, `'far'` → negative; `mode='auto'` toggles AF; `direction='stop'` calls `manual_focus(0)`. Switches the camera into manual mode before driving (some cameras silently ignore `manual_focus` while in AF).
- **`py_backend/main.py`** — imported `send_visca_focus_command` and added the `PTZ_FOCUS` dispatch case.
- **`py_backend/modules/atem_client.py`** — `set_rate` branch now also matches `SET_TRANSITION_DURATION` and `set_transition_duration`. Reads frames from `data['duration']` first, falling back to `data['rate']` so the legacy `<ATEMControl>` fader-rate UI still works.

### Frontend
- **`src/App.jsx`**:
  - `handleAnimStopRecording` preserves `label` and `loopMode` from the existing slot when re-recording.
  - New `handleAnimRename(slotId, newLabel, cameraId)`; persists via SAVE_PROFILE.
  - V1Shell wired with `storedSceneIds`, `sceneNames`, `sceneLoading`, `onStoreScene`, `onRecallScene`, `onOpenAiMapping`. AI button only renders when not in operator/relay mode and a mixer + cameras exist.
  - V1PTZCard wired with `onPresetLabelsChange` and `onAnimRename` (both null in operator/relay mode so remote operators can't rename without write access).
- **`src/components/V1Workspace.jsx`**:
  - V1Shell added Scenes pill + 8-slot popover (closes on outside click) and an AI-mapping brain icon.
  - V1PTZCard accepts the new rename props and adds shift-click handlers for both still and animation presets, with `window.prompt` for the new label.
  - Title tooltips updated to advertise the shift-click affordance only when the prop is wired.
- **`src/styles/workspace.css`** — styles for `.v1-scenes-pop`, `.v1-scene-slot`, `.v1-scene-n`, `.v1-scene-name`, `.v1-scenes-grid`, head/foot.

### Verified

- Both JSX files parse cleanly via `@babel/preset-react`.
- All three modified Python files parse via `ast.parse`.
- No public API broken: legacy `set_rate` callers (`<ATEMControl>` line 89) keep working, animation presets without `loopMode` keep working (defaulted to `'none'`).

---

## 3. Bug sweep findings

### Fixed
1. ❌→✅ **`SET_TRANSITION_DURATION`** silently failed — no backend handler, returned `Unknown command type`. (atem_client.py)
2. ❌→✅ **`PTZ_FOCUS`** silently failed — no backend handler. (main.py + visca_client.py)
3. ❌→✅ **`loopMode` lost on animation re-record** — `handleAnimStopRecording` only persisted `{label, duration, keyframes, startPresetId}`, dropping `loopMode`. (App.jsx)
4. ❌→✅ **Scenes feature unreachable from V1 UI** — `handleStoreScene` had no caller; `handleRecallScene` was reachable only via Ctrl+1-8 and gamepad X. (V1Workspace.jsx, App.jsx)
5. ❌→✅ **AI mic↔camera mapping modal unreachable** — `setShowAiMappingModal(true)` was never called from any UI. (V1Workspace.jsx, App.jsx)
6. ❌→✅ **Preset/animation naming unreachable** — `handlePresetLabelsChange` had no caller in V1. (V1Workspace.jsx)

### Reviewed and OK
- **React keys** in V1Workspace.jsx: `presetSlots` (1–10), anim `[1-6]`, ATEM `inputs` (1–8), `cameras.slice(0,4)`, mixer strips (`ch{i}`/`bus{i}`/`dca{i}`/`fx{i}`) — all unique within their respective lists. No collisions.
- **Fader drag wiring** (V1MixerCard line 821): `startFaderDrag` is mounted on the cap's `onMouseDown`, attaches `mousemove`/`mouseup` to `window`, and calls `onCommand({ command: 'fader', ... })` on every move. App.jsx's `handleMixerCommand` applies optimistic state and forwards as `MIXER_FADER`. Backend handler exists at main.py:1003. ✅
- **`require('../package.json').version`** in App.jsx:2165: works because `nodeIntegration: true` in `main.js:212`. Confirmed.
- **`grid-row: 2; height 280px` mixer card** clipping check: `.mixer-card { grid-column: 2; grid-row: 2 }` against `grid-template-rows: minmax(0, 1fr) 280px`. `.mixer-strips` has `min-height: 0; overflow-x: auto; overflow-y: hidden`. The strip's `flex: 1 0 28px` plus `min-width: 28px` means 16 strips need ~448px wide; column 2 is `minmax(0, 1fr)` between 320px PTZ and 400px ATEM. On a 1280px window that leaves ~520px for the mixer column — comfortable. On narrower windows the toolbar wraps and horizontal scroll kicks in. ✅
- **`s.fader` for master strip**: `renderStrip({}, ...,  true)` passes `s = {}`, but `fader = isMaster ? main.fader : s.fader` and `s.meterKey` falls through to `fader` for the master meter — so the master uses the main fader as its meter proxy. Functional, though a real LR sum would be better. Idea #6.
- **Console errors at startup**: spot-checked `App.jsx`, no obvious unhandled promise that would log on mount. The only runtime concern is `require('electron')` in `V1VideoCard` for `LIST_CAPTURE_DEVICES`, which is gated on `!isRemote`. ✅
- **Prop-types / undefined accesses** in modified V1Workspace functions: all new props are optional and gated (`onPresetLabelsChange &&`, `onAnimRename &&`, `onRecallScene && onStoreScene &&`). No new undefined-access risk.

### Open observations (not fixed tonight)
- The mixer master meter uses the main fader value as a stand-in for actual program loudness. It would need a backend-pushed master-LR meter to show real activity.
- The wobble in `V1MixerCard` (line 747) creates animated meters even when `meterLevels` is empty — this is harmless visually but slightly misleading on a fresh connect before the AI engine starts emitting `meter-update` events.
- `theaterMode` state is declared in App.jsx but never set or read. Dead code; safe to delete in a future cleanup pass.

---

## 4. Ideas for making the app more useful

Sized as **S** (≤2h), **M** (half-day), **L** (multi-day).

1. **Zoom buttons or two-finger drag on the joystick** — **S**.
   The `zoomSpeed` slider exists and feeds nowhere from the V1 surface. Add small `+ / −` zoom buttons next to the focus row, dispatching `PTZ_MOVE { direction: 'zoom_in'/'zoom_out', speed: zoomSpeed }`. Closes the loop on the slider so non-gamepad operators can zoom.

2. **Real master LR + program meter on the mixer** — **M**.
   `x32_client` already polls fader state. Add `/meters/0` subscription (X32 meter trio) and stream `meter-update` events with master LR levels; replace the `wobble()` placeholder with the real signal. Operators get instant feedback on whether the program bus is alive.

3. **NDI source enumeration** — **L**.
   The NDI tab in V1VideoCard is a stub. Wire up a Python NDI scanner module (mDNS query for `_ndi._tcp.local`) and a `LIST_NDI_SOURCES` command. Each found source becomes a tile via the existing `feeds` shape (set `streamId` to a go2rtc-registered NDI proxy URL).

4. **AI Production panel reattached to the toolbar** — **S**.
   `handleAiToggleEnabled` / `handleAiSetMode` / `handleAiSetHoldTime` / `handleAiOverride` already work — wire `<AIProductionPanel>` (already in `src/components/`) into a small toolbar popover triggered by the existing brain icon (toggle behavior: short click opens panel, shift-click opens mapping modal). Restores AI on/off, mode picker, hold-time slider, and "hold current shot" override without a settings detour.

5. **Inline label editing for ATEM inputs and scene slots** — **S**.
   Long-press an ATEM input button to rename it (writes through `handleSourceLabelsChange`). Long-press a scene slot in the new popover to name it (writes through `handleSceneNamesChange`). Both handlers already exist.

6. **Scene snapshot of fader values, not just mutes** — **M**.
   `handleStoreScene` captures only `mute` state for channels/DCAs/buses/main. Audio scenes are far more useful when faders are also captured. Extend `mixerSnapshot` to include `{mute, fader}` per element and the matching restore branch in `handleRecallScene`. Coordinate with backend's `STORE_SCENE` payload.

7. **Per-camera focus calibration / soft "focus stops"** — **M**.
   PTZ presets store pan/tilt/zoom but not focus position. On VISCA cameras supporting `OnePushAF`, a "Focus Lock" button on the joystick area can run AF-once after a recalled preset, then switch back to manual to hold the focus. Helps small churches whose cameras hunt during sermons.

8. **PTZ animation export / import** — **S**.
   Animation presets are a JSON shape (`{label, duration, keyframes, startPresetId, loopMode}`) — adding an "Export anim" / "Import anim" pair lets operators back up sequences and share between projects. Useful when troubleshooting or migrating to a new install.

---

## 5. Questions for Jordan

1. **VISCA focus mode switching** — is it OK that `send_visca_focus_command` always switches to manual mode before driving near/far? Some cameras (notably PTZOptics 30X-NDI) re-acquire AF mid-shot when they detect motion; if a worship leader walks toward camera during a slow zoom, holding manual could leave them out of focus. The alternative is to leave AF on and use the camera's "AF-One-Push" trigger for manual override. Pick whichever you've used most successfully on Sunday mornings — happy to swap defaults.

2. **`SET_TRANSITION_DURATION` semantics on cuts** — the V1 fader-time slider sets the persistent ATEM transition rate. CUT is instantaneous and ignores the rate (correct), AUTO uses it (correct). But the slider currently sends `SET_TRANSITION_DURATION` *every* time it moves, which is many sets per second while dragging. Should I throttle to commit on `mouseup`? Safe either way (the ATEM accepts rapid sets), but it's chatty on the wire — particularly over a relay.

3. **Scenes popover placement** — I attached it to the toolbar so it doesn't compete with the 4-card grid. If you'd rather it live as a fifth card or as a permanent strip, say the word and I'll move it.

4. **Removing the stranded `theaterMode` state** — declared in App.jsx:129, never used. Safe to delete on the next cleanup commit unless you have a TODO planning to wire it.

5. **Old `<ScenesMenu>` component** — kept in `src/components/ScenesMenu.jsx` but unused in V1. Same question — delete on next cleanup, or keep for the in-progress AI panel reattachment (Idea #4 might want a different scenes presentation)?

---

*Tonight's work was bounded to feature parity, surgical bug fixes, and not
removing existing handlers. Nothing was deleted; everything added is gated
behind optional props so a partial rollback is straightforward (drop the
new V1Shell props and the new toolbar buttons disappear).*
