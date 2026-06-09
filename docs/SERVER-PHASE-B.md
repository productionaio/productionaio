# Server Update for Phase B (Remote Operations)

**Target:** bridge.productionaio.com relay server at `/opt/productionaio-relay/`

## Replace `server.js` entirely

The updated `server.js` is in the repo at `relay/server.js`. Copy it over.

## Changes Summary

### 1. Heartbeat includes operator list + project state
The `heartbeat_ack` now includes `operatorList` (array of `{ operatorId, name }`) and `hasProject` flag so bridges can sync their operator state and report project status.

### 2. Bridge project state tracking
New message type `update_project_state` — bridges send `{ type: 'update_project_state', hasProject: true, projectName: 'Grace Church' }` after connecting to hardware. This is included in the `joined` response to operators so they know if the bridge needs setup.

### 3. Operator leave includes name
The `operator_left` message now includes the operator's `name` field (captured before the record is deleted).

### 4. Joined response includes project state
When an operator joins, the response now includes `hasProject` and `projectName` so the operator knows if setup is needed or if they can go straight to the control surface.

### 5. push_config routing
`push_config` messages from operators are routed to the bridge via the existing command routing. No special handling needed — the bridge's Python backend will handle it.

## Deployment Steps

```bash
ssh root@178.156.243.186

# Backup current server
cp /opt/productionaio-relay/server.js /opt/productionaio-relay/server.js.bak

# Copy new server file (either SCP from local or paste contents)
# Option A: SCP
scp relay/server.js root@178.156.243.186:/opt/productionaio-relay/server.js

# Option B: Edit in place
nano /opt/productionaio-relay/server.js
# Paste the full contents of relay/server.js from the repo

# Restart the service
systemctl restart productionaio-relay

# Verify
systemctl status productionaio-relay
curl -s http://localhost:3100/ | head -5
```

## Verification

1. Connect a bridge → check heartbeat_ack includes `operatorList: []` and `hasProject: false`
2. Connect an operator → bridge receives `operator_joined` with `name`
3. Disconnect operator → bridge receives `operator_left` with `name` and `totalOperators`
4. Bridge sends `update_project_state` → next `joined` response includes `hasProject: true`
