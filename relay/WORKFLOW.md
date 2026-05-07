# ProductionAIO Relay — Development & Deployment Workflow

## Overview

All development happens in this repo. The VPS at `productionaio.com` runs the relay server (accessible at `bridge.productionaio.com`) from `/opt/productionaio-relay/`. Updates are deployed with a single command.

## Architecture

```
┌─────────────────────────────────────────────┐
│  This Repo (dev machine)                    │
│                                             │
│  relay/                                     │
│  ├── server.js      ← edit here             │
│  ├── package.json   ← edit here             │
│  ├── deploy.sh      ← run to push to VPS   │
│  ├── deploy-relay.sh← first-time bootstrap  │
│  └── ...                                    │
│                                             │
│  py_backend/        ← bridge + backend      │
│  src/               ← Electron UI           │
│  main.js            ← Electron main process │
└──────────────┬──────────────────────────────┘
               │  bash relay/deploy.sh
               ▼
┌─────────────────────────────────────────────┐
│  VPS (bridge.productionaio.com)              │
│  /opt/productionaio-relay/                  │
│  ├── server.js      ← deployed copy        │
│  ├── package.json   ← deployed copy        │
│  ├── node_modules/  ← npm install           │
│  └── .env           ← PORT + RELAY_SECRET   │
│                                             │
│  systemd: productionaio-relay.service       │
│  nginx: reverse proxy 443 → 3100           │
└─────────────────────────────────────────────┘
```

## Day-to-Day Workflow

### 1. Edit code locally

Make changes to any of these files:
- `relay/server.js` — Relay server logic, dashboard, API
- `relay/package.json` — Dependencies
- `py_backend/modules/ws_bridge.py` — Bridge client (runs at church)
- `main.js` — Electron main process (operator connection)
- `src/components/SystemSetupDrawer.jsx` — Connection UI

### 2. Deploy relay changes to VPS

```bash
bash relay/deploy.sh
```

This does three things:
1. Copies `server.js` and `package.json` to the VPS via SCP
2. Runs `npm install` on the VPS (picks up new dependencies)
3. Restarts the `productionaio-relay` systemd service

Preview what would happen without doing it:
```bash
bash relay/deploy.sh --dry-run
```

### 3. Commit and push

```bash
git add -A && git commit -m "description"
git push -u origin ai-agent-branch:claude/complete-todos-SrDfw
```

## First-Time VPS Setup

Only needed once (already done for bridge.productionaio.com):

```bash
# On the VPS:
bash deploy-relay.sh
```

This installs Node.js, creates the app directory, generates the RELAY_SECRET, creates the systemd service, and starts it.

## VPS Details

| Item | Value |
|------|-------|
| Host | `productionaio.com` (IP managed in private ops repo) |
| Provider | Hetzner CPX11 (2 vCPU, 2GB RAM) |
| SSH | `ssh root@productionaio.com` |
| App dir | `/opt/productionaio-relay` |
| Service | `productionaio-relay.service` |
| Internal port | 3100 |
| External | nginx on 443 → localhost:3100 |
| SSL | certbot auto-renew |

## Useful Commands

```bash
# Check relay status
ssh root@productionaio.com systemctl status productionaio-relay

# View relay logs (live)
ssh root@productionaio.com journalctl -u productionaio-relay -f

# View last 50 log lines
ssh root@productionaio.com journalctl -u productionaio-relay -n 50

# Restart relay manually
ssh root@productionaio.com systemctl restart productionaio-relay

# Check what's running on the VPS
ssh root@productionaio.com "cat /opt/productionaio-relay/.env"
```

## Testing the Bridge

From the church Mac (or any machine with the repo):

```bash
cd py_backend
source venv/bin/activate
python3 main.py --relay-url wss://bridge.productionaio.com/bridge \
                --relay-token <RELAY_SECRET> \
                --bridge-name "Grace Church"
```

## Testing as Operator

In the Electron app:
1. Go to Project Setup
2. Select **Cloud Relay**
3. Enter the join code (e.g., `GRACE-7X4K`)
4. Click Connect
