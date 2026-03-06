# Server Update — March 5, 2026

**Target:** bridge.productionaio.com relay server at `/opt/productionaio-relay/`

## Replace `server.js` entirely

The updated `server.js` is in the repo at `relay/server.js`. Copy it over — this includes all Phase B changes plus security/cleanup.

## Changes Summary

### 1. Homepage → Clean Splash Page
The homepage at `GET /` is now a minimal splash page:
- Shows "ProductionAIO" logo, tagline "The future of production is here", and a "Relay Online" badge
- **No bridge names, join codes, operator counts, or connection details are exposed**

### 2. Dashboard Moved Behind Auth
The admin dashboard with live bridge/operator details is now at `GET /dashboard` and requires the `RELAY_SECRET`:
- Access via: `https://bridge.productionaio.com/dashboard?secret=YOUR_RELAY_SECRET`
- Returns 401 Unauthorized without the correct secret
- Shows: bridge count, operator count, active bridges with join codes, project state, operator counts

### 3. Join Page Cleaned Up
`GET /join/:code` no longer exposes bridge names — just says "Bridge is online" or "Bridge not found" with connection instructions.

### 4. Phase B: Operator Events + Project State (from previous update)
- `heartbeat_ack` includes `operatorList` array and `hasProject` flag
- `operator_left` includes operator `name` (captured before deletion)
- New `update_project_state` message type for bridges to report project status
- `joined` response includes `hasProject` and `projectName` for operators
- `push_config` messages route from operator → bridge via catch-all routing

### 5. API Bridges Endpoint Unchanged
`GET /api/bridges` still requires `x-relay-secret` header or `?secret=` query param.

## Deployment Steps

```bash
ssh root@178.156.243.186

# Backup current server
cp /opt/productionaio-relay/server.js /opt/productionaio-relay/server.js.bak

# Copy new server file
# Option A: SCP from local machine
scp relay/server.js root@178.156.243.186:/opt/productionaio-relay/server.js

# Option B: Edit in place
nano /opt/productionaio-relay/server.js
# Paste the full contents of relay/server.js from the repo

# Set a real RELAY_SECRET (if not already set in the systemd unit)
# Edit the systemd service to include:
#   Environment=RELAY_SECRET=your_secure_password_here
# Then:
# systemctl daemon-reload

# Restart the service
systemctl restart productionaio-relay

# Verify
systemctl status productionaio-relay

# Test the public homepage (should show splash, NOT bridge details)
curl -s http://localhost:3100/ | head -10

# Test the dashboard (should require secret)
curl -s http://localhost:3100/dashboard
# Should return 401

curl -s "http://localhost:3100/dashboard?secret=YOUR_SECRET" | head -10
# Should show the dashboard HTML
```

## Verification

1. Visit `https://bridge.productionaio.com` → should see clean splash page with NO connection info
2. Visit `https://bridge.productionaio.com/dashboard` → should get 401 Unauthorized
3. Visit `https://bridge.productionaio.com/dashboard?secret=YOUR_SECRET` → should see admin dashboard with bridges/operators
4. Connect a bridge → dashboard shows it, homepage still shows nothing
5. Visit `https://bridge.productionaio.com/join/XXXX-YYYY` → shows "Bridge is online" or "not found" (no bridge name)
6. Connect an operator via app → bridge receives `operator_joined` with `name`
7. Disconnect operator → bridge receives `operator_left` with `name`

## Important: Set RELAY_SECRET

Make sure `RELAY_SECRET` is set to a real password in the systemd unit file (not the default `changeme`). This protects the dashboard and API:

```bash
# Edit the service file
nano /etc/systemd/system/productionaio-relay.service

# Add under [Service]:
Environment=RELAY_SECRET=your_secure_password_here

# Reload and restart
systemctl daemon-reload
systemctl restart productionaio-relay
```
