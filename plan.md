# Implementation Plan: Tier 1 Fixes + Workspace Redesign

## 1. Fix FTB (Fade to Black)
**Files:** `py_backend/modules/atem_client.py`, `src/App.jsx`

- Add `ftb` command type in ATEM backend that calls `switcher.execFadeToBlackME(me)`
- PyATEM's `ATEMSocket` has `execFadeToBlackME(me)` — this is the correct ATEM FTB call
- Update `onFTB` handler in App.jsx to send `command: 'ftb'` instead of the current `auto` with `style: 'dip'`
- Also add an FTB button to `ATEMControl.jsx` (next to CUT/AUTO) and a keyboard shortcut (F key)

## 2. Web Operator Keyboard Shortcuts
**Files:** `web-operator/app.js`

Add keyboard handler in the control view:
- `1-8`: Set ATEM preview
- `Shift+1-8`: Set ATEM program
- `Space`: CUT
- `Enter`: AUTO
- `Arrow keys`: PTZ pan/tilt (with held tracking + stop on release)
- `F`: FTB
- Skip when typing in inputs

## 3. Web Operator Missing Controls
**Files:** `web-operator/app.js`, `web-operator/style.css`

Add to ATEM section:
- Transition style buttons (Mix/Dip/Wipe) with state tracking
- FTB button

PTZ section already has zoom buttons — confirmed present.

## 4. Adaptive Poll Rate
**Files:** `src/constants.js`, `src/App.jsx`

- Add `POLL.ATEM_RELAY: 2000` to constants
- In the ATEM polling useEffect, use `connectionMode === MODE.RELAY ? POLL.ATEM_RELAY : POLL.ATEM`

## 5. Switch Role Icon → Door/Exit
**Files:** `src/components/DashboardScreen.jsx`

Replace the swap-arrows SVG with a door+arrow icon. Update title to "Back to role selection".

## 6. Workspace Redesign: Stacked Zones + Tabs
**Files:** `src/App.jsx`, `src/styles/main.css`

Remove the two-column drag-and-drop panel system. Replace with:

### Structure:
```
┌──────────────────────────────────────┐
│  Header (unchanged)                  │
├──────────────────────────────────────┤
│  Multiview (full width, hides if     │
│  no DeckLink — collapses gracefully) │
├──────────────────────────────────────┤
│  ATEM Switcher strip (always visible │
│  when ATEM connected)                │
├──────────────────────────────────────┤
│  [PTZ] [Mixer] [Scenes] [Devices]   │
│  ┌──────────────────────────────────┐│
│  │  Active tab content (full width) ││
│  │  scrollable                      ││
│  └──────────────────────────────────┘│
└──────────────────────────────────────┘
```

### Changes:
- Remove `panelLayout` state, `DEFAULT_LAYOUT`, `PanelWrapper`, `ColumnResizer`, drag/drop handlers
- Remove `handlePanelDrop`, `handleColumnDrop`, `handleToggleCollapse`, `handleColumnResize`
- Remove "Reset layout" button from header
- Add `activeTab` state (persisted in localStorage)
- Render zones in fixed order: multiview → ATEM → tab bar → tab content
- Tabs only show for connected devices (no PTZ tab if no cameras, etc.)
- Tab content gets full width — better for mixer faders and PTZ joystick
- CSS: Replace grid layout with flexbox column layout
- Devices tab replaces telemetry panel (same content)

### What stays the same:
- Header bar (all buttons, join code, operator badge)
- All component internals (ATEMControl, PTZJoystick, MixerControl, SceneRecall, VideoPlayer)
- All state management and commands
- Gamepad controller
