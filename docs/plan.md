# Round 5: Operator Flow + UX Rethink + Code Quality

## UX Architecture Shift

**Current:** Both clients and operators see a dashboard with project cards.
**New model:**
- **Client** = single venue. One config. No "projects" concept. Setup once → auto-connects → control surface.
- **Operator** = remote helper. Connects to MULTIPLE churches. Dashboard shows saved bridges with online/offline status. Project cards live HERE.

### Client Flow (simplified):
```
First launch → Role Select → Setup Wizard → Control Surface
Subsequent → Auto-connect → Control Surface (skip dashboard entirely)
Settings gear in header → reconfigure devices
Join code always visible in header
```

### Operator Flow (new):
```
First launch → Role Select → Operator Dashboard
Dashboard shows:
  - Saved bridges (previously connected churches) with online/offline status
  - "Enter join code" input for new connections
  - Operator name field
Connect → Control Surface (remote, via relay)
Disconnect → back to Operator Dashboard
```

---

## Part A: Fix Operator Join (Currently 100% Broken)

### Step 1: Fix `handleOperatorJoin` in `src/App.jsx`
- Change `result.success` → `result.status === 'ok'`
- Create virtual `connectedChurch` from relay metadata so control surface renders

### Step 2: Forward metadata in `main.js` `connectRelayOperator`
- The `joined` response from relay includes `metadata` + `persistentId`
- Add `metadata: msg.metadata, persistentId: msg.persistentId` to the resolve object

### Step 3: Send device metadata during bridge registration
- Currently client registers with `metadata: {}` (empty)
- After `handleConnect`, push device info to relay via `UPDATE_RELAY_METADATA`
- Relay already supports `update_metadata` messages server-side
- Changes:
  - `ws_bridge.py`: Add `update_relay_metadata(metadata)` function
  - `main.py`: Add `UPDATE_RELAY_METADATA` command handler
  - `App.jsx`: Call it after handleConnect with mixer_type, mixer_ip, atem_ip, cameras

### Step 4: Bootstrap operator state after join
After successful relay join:
- Build virtual `connectedChurch`: `{ name: bridgeName, mixer_type, mixer_ip, atem_ip, cameras, _remote: true }`
- Set cameras, selectedCamera, connectionMode='relay'
- Query: `QUERY_MIXER_CHANNELS` → channel names + fader positions (auto-routes through relay)
- Query: `QUERY_ATEM_STATE` → switcher state
- Set up device status from metadata

### Step 5: Handle bridge disconnection in operator UI
- Add `backend-status` IPC listener (currently MISSING entirely)
- `bridge_disconnected` → toast error, clean up, return to dashboard
- `disconnected` → same

### Step 6: Operator-specific header
- Hide "Save" button for operators (they don't own the config)
- "Disconnect" returns to operator dashboard (calls `disconnect-relay` IPC, not `DISCONNECT_CHURCH`)
- Show bridge name + "Cloud" connection badge

---

## Part B: UX Rethink — Client Simplification

### Step 7: Simplify client startup
- If client has config already → skip dashboard, go straight to control surface
- No "projects" list — just one config
- Profile data stored as single `client_config` in config.json (keep backward compat with churches array)
- Setup wizard becomes the only way to configure (accessible via Settings gear)

### Step 8: Operator dashboard gets the project cards
- Rename DashboardScreen operator panel into the primary operator view
- Show saved bridges as project-style cards with online/offline status
- Each card: bridge name, persistent_id, last connected time, online indicator
- Click online card → auto-reconnect by persistent_id
- Click offline card → show "offline" toast
- "New Connection" button → shows join code input
- Store operator's saved bridges in config.json under `operator_bridges` array

---

## Part C: Network Interface Selection

### Step 9: Add network interface pickers to Setup Wizard
- "Device Network" dropdown — which ethernet/adapter connects to production gear (mixers, cameras, ATEM)
- "Internet Network" dropdown — which ethernet/adapter has internet (for relay bridge)
- Populate dynamically from system network interfaces (Node.js `os.networkInterfaces()`)
- Store in config: `device_interface`, `internet_interface`
- Python backend binds to the device interface for hardware connections
- Bridge WebSocket uses the internet interface

---

## Part D: Targeted Code Improvements

### Step 10: Create `src/constants.js`
- VIEW_STATES, CONNECTION_MODES, RELAY_URL, RELAY_TOKEN (single source)

### Step 11: CSS status color variables
- `--color-success`, `--color-warning`, `--color-error`
- Replace hardcoded hex values throughout

### Step 12: Operator name input
- Text field on operator dashboard, persisted in config
- Sent during relay join so the client sees who's connected

---

## Implementation Order

1. **Steps 1-6** — Fix operator flow (critical, everything else builds on this)
2. **Step 10-11** — Constants + CSS variables (quick wins, cleaner code)
3. **Step 7** — Simplify client startup (moderate)
4. **Step 8** — Operator dashboard with saved bridges (moderate)
5. **Step 9** — Network interface selection (can be done independently)
6. **Step 12** — Operator name (small)

## Files Changed

| File | Changes |
|---|---|
| `src/App.jsx` | Fix operator join, backend-status listener, operator disconnect, relay metadata push, client auto-connect bypass, use constants |
| `src/components/DashboardScreen.jsx` | Operator name input, saved bridges cards, remove client project cards |
| `src/constants.js` | NEW — view states, connection modes, relay config |
| `src/styles/main.css` | CSS status variables, operator dashboard styles |
| `py_backend/main.py` | UPDATE_RELAY_METADATA handler, operator_bridges config |
| `py_backend/modules/ws_bridge.py` | update_relay_metadata() function |
| `main.js` | Forward metadata+persistentId in connectRelayOperator, network interface IPC |
| `src/components/SetupWizard.jsx` | Network interface dropdowns |
