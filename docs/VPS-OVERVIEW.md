# ProductionAIO VPS — Complete Overview

> **Last updated:** March 1, 2026
> **VPS Provider:** Hetzner
> **IP:** `178.156.243.186`
> **OS:** Ubuntu 24.04 (Linux 6.8.0-90-generic x86_64)
> **Resources:** 2 vCPU, 2GB RAM, 38GB disk (10% used)
> **Node.js:** v20.20.0
> **Nginx:** 1.24.0

---

## Architecture Overview

```
Internet
   │
   ▼
Cloudflare (DNS + SSL proxy)
   │
   ├── productionaio.com ──────► nginx :443 ──► productionaio-web :3200
   │                                            (Express + SQLite)
   │                                            Landing, signup, login, dashboard
   │
   └── bridge.productionaio.com ► nginx :443 ──► productionaio-relay :3100
                                                 (Express + WebSocket)
                                                 Bridge/operator relay, dashboard, API
```

Both domains go through Cloudflare's proxy (orange cloud). Cloudflare terminates public SSL. The origin uses Let's Encrypt cert for `productionaio.com` and a self-signed cert for `bridge.productionaio.com`.

---

## Services Running

| Service | Port | Directory | Status |
|---------|------|-----------|--------|
| `productionaio-relay` | 3100 | `/opt/productionaio-relay/` | Active, enabled |
| `productionaio-web` | 3200 | `/opt/productionaio-web/` | Active, enabled |
| `nginx` | 80, 443 | — | Active, enabled |

### Useful Commands
```bash
# Check service status
systemctl status productionaio-relay
systemctl status productionaio-web

# View logs
journalctl -u productionaio-relay -f
journalctl -u productionaio-web -f

# Restart
systemctl restart productionaio-relay
systemctl restart productionaio-web

# Nginx
nginx -t && systemctl reload nginx
```

---

## 1. Relay Server (`bridge.productionaio.com`)

**Path:** `/opt/productionaio-relay/`
**Main file:** `server.js` (backup: `server.js.bak`)
**Config:** `.env` (PORT=3100, RELAY_SECRET)
**Registry:** `bridge-registry.json` (persistent bridge data)

### What It Does
Routes WebSocket connections between church bridges (hardware controllers) and remote operators. No port-forwarding needed at either end — all connections are outbound.

### Endpoints

| Purpose | URL | Auth |
|---------|-----|------|
| Bridge WebSocket | `wss://bridge.productionaio.com/bridge` | RELAY_SECRET in register msg |
| Operator WebSocket | `wss://bridge.productionaio.com/operate` | Join code, persistent ID, or token |
| Relay Dashboard | `https://bridge.productionaio.com/` | None |
| API: All Bridges (admin) | `GET /api/bridges` | `X-Relay-Secret` header |
| API: Bridge Status | `GET /api/bridge/:persistentId/status` | None |
| API: Known Bridges | `GET /api/known-bridges` | None |

### Connection Flow

```
1. Bridge (church hardware) connects to wss://bridge.productionaio.com/bridge
2. Bridge sends: { type: "register", token: RELAY_SECRET, name: "Grace Church", persistent_id: "uuid" }
3. Server responds: { type: "registered", bridgeId, joinCode: "GRACE-7X4K", persistentId }
4. Operator connects to wss://bridge.productionaio.com/operate
5. Operator sends: { type: "join", joinCode: "GRACE-7X4K", name: "Jordan" }
   — OR —          { type: "join", persistentId: "uuid", name: "Jordan" }
6. Server responds: { type: "joined", operatorId, bridgeId, bridgeName, persistentId, metadata }
7. All subsequent messages are forwarded bidirectionally between operator ↔ bridge
```

### Join Methods (Operator)
1. **Join code** (`joinCode`) — Human-readable, e.g. `GRACE-7X4K`. No secret needed. Generated fresh each time bridge connects.
2. **Persistent ID** (`persistentId`) — UUID stored in client config. Survives reconnects. Returns helpful offline error if bridge is down.
3. **Token** (`token`) — Legacy method using RELAY_SECRET. Still works for backward compat.

### Persistent Bridge Registry
- Stored at `/opt/productionaio-relay/bridge-registry.json`
- Maps persistent_id → { name, lastSeen, lastJoinCode, online }
- Loaded on startup, saved on every registration/disconnect
- Entries older than 90 days are pruned automatically (daily check)
- Allows operators to reconnect by persistent ID after bridge restarts

### Environment Variables
```
PORT=3100
RELAY_SECRET=<64-char hex key>
```

---

## 2. Web App (`productionaio.com`)

**Path:** `/opt/productionaio-web/`
**Main file:** `server.js`
**Database:** `data/productionaio.db` (SQLite, WAL mode)
**Sessions:** `data/sessions.sqlite`

### What It Does
Marketing site with signup/login and a dashboard for managing church sites (venues). Users create an account, add sites, and get bridge keys to configure on hardware.

### Routes

| Route | Method | Auth | Purpose |
|-------|--------|------|---------|
| `/` | GET | No | Landing page (redirects to dashboard if logged in) |
| `/signup` | GET | No | Signup form |
| `/login` | GET | No | Login form |
| `/dashboard` | GET | Session | User dashboard |
| `/logout` | GET | Session | Destroy session, redirect to `/` |
| `/api/signup` | POST | No | Create account (email, password, name, org) |
| `/api/login` | POST | No | Authenticate (email, password) |
| `/dashboard/api/me` | GET | Session | Get user + sites data |
| `/dashboard/api/sites` | POST | Session | Create new site |
| `/dashboard/api/sites/:id` | GET | Session | Get site details |

### Database Schema

```sql
users (id, email UNIQUE, password_hash, name, organization, role, plan, plan_status, created_at, updated_at)
sites (id, user_id FK, name, bridge_key UNIQUE, join_code, status, last_seen, hardware_config, created_at)
invites (id, site_id FK, email, role, token UNIQUE, accepted, created_at)
```

### Tech Stack
- Express 4.21 with Helmet, compression
- better-sqlite3 for database (WAL mode, foreign keys)
- bcryptjs (12 rounds) for password hashing
- express-session with connect-sqlite3 store
- 30-day session cookie

### Environment Variables
```
PORT=3200
SESSION_SECRET=<64-char hex key>
```

---

## 3. Nginx Configuration

### `/etc/nginx/sites-available/productionaio.com`
- Port 80 → 301 redirect to HTTPS
- Port 443 → proxy to `127.0.0.1:3200` (web app)
- SSL via Let's Encrypt (`/etc/letsencrypt/live/productionaio.com/`)

### `/etc/nginx/sites-available/bridge.productionaio.com`
- Port 80 → proxy to `127.0.0.1:3100` (relay)
- Port 443 → proxy to `127.0.0.1:3100` (relay)
- Self-signed SSL cert (`/etc/nginx/ssl/bridge.crt`) for Cloudflare origin
- WebSocket upgrade headers (Upgrade, Connection)
- 24-hour read/send timeouts for long-lived WebSocket connections

---

## 4. SSL Certificates

| Domain | Type | Path | Expiry |
|--------|------|------|--------|
| `productionaio.com` | Let's Encrypt | `/etc/letsencrypt/live/productionaio.com/` | May 22, 2026 |
| `bridge.productionaio.com` | Self-signed (10yr) | `/etc/nginx/ssl/bridge.{crt,key}` | 2036 |

Cloudflare handles public-facing SSL. Origin certs only need to satisfy Cloudflare's "Full" SSL mode.

---

## 5. File System Layout

```
/opt/
├── productionaio-relay/           # Relay server
│   ├── server.js                  # Main relay code (all features)
│   ├── server.js.bak              # Backup before latest changes
│   ├── package.json               # Dependencies: ws, express, uuid
│   ├── .env                       # PORT, RELAY_SECRET
│   ├── bridge-registry.json       # Persistent bridge registry (auto-created)
│   └── node_modules/
│
├── productionaio-web/             # Web/marketing app
│   ├── server.js                  # Express app entry point
│   ├── db.js                      # SQLite database layer
│   ├── package.json               # Dependencies: express, better-sqlite3, bcryptjs, etc.
│   ├── .env                       # PORT, SESSION_SECRET
│   ├── routes/
│   │   ├── auth.js                # Login/signup routes
│   │   └── dashboard.js           # Dashboard + site management routes
│   ├── views/
│   │   ├── landing.html           # Marketing landing page
│   │   ├── signup.html            # Signup form
│   │   ├── login.html             # Login form
│   │   ├── dashboard.html         # User dashboard (SPA-like, fetches via API)
│   │   └── 404.html               # Not found page
│   ├── public/
│   │   └── css/
│   │       └── style.css          # Full app stylesheet (dark theme)
│   └── data/
│       ├── productionaio.db       # User/site database
│       └── sessions.sqlite        # Session store
│
├── productionaio-repo/            # GitHub repo clone (augusteye/productionaio)
│   └── (Electron app source — not deployed, reference only)
│
└── productionaio/                 # Older deployment directory (legacy, unused)

/etc/nginx/sites-available/
├── productionaio.com              # Main site nginx config
└── bridge.productionaio.com       # Bridge relay nginx config

/etc/nginx/ssl/
├── bridge.crt                     # Self-signed cert for bridge origin
└── bridge.key                     # Private key for bridge origin

/etc/systemd/system/
├── productionaio-relay.service    # Relay systemd unit
└── productionaio-web.service      # Web app systemd unit

/root/
├── VPS-DEPLOY-SOP.md             # Original deployment SOP
├── VPS-BRIDGE-SUBDOMAIN-TODO.md  # Subdomain migration plan
├── VPS-RELAY-TASKS.md            # Task list from app dev agent
├── VPS-TASKS-DONE.md             # This session's completed tasks
├── VPS-OVERVIEW.md               # This file
├── ACCOMPLISHED.md               # Earlier session's work log
└── productionaio-relay/           # Dev copy (source of truth is /opt/)
```

---

## 6. DNS (Cloudflare)

| Type | Name | Content | Proxy |
|------|------|---------|-------|
| A | `productionaio.com` | `178.156.243.186` | Proxied (orange cloud) |
| A | `bridge` | `178.156.243.186` | Proxied (orange cloud) |
| AAAA | `productionaio.com` | _(IPv6)_ | Proxied |

**Important:** The VPS is IPv4-only. The A record is required for both domains. AAAA records are handled by Cloudflare's proxy.

---

## 7. What's NOT on the VPS (Client-Side Only)

These components run on the church's hardware or operator's machine, NOT on the VPS:

- **Python backend** (`py_backend/main.py`) — Controls mixer, ATEM, PTZ cameras, connects to relay as bridge
- **Electron app** — React UI for local or remote production control
- **go2rtc** — WebRTC media server for SDI video streaming

The VPS only handles relay routing and the web platform. All hardware control happens at the edge.

---

## 8. RELAY_SECRET

The relay secret is stored in `/opt/productionaio-relay/.env`. It's the admin key for bridge registration. Current value:
```
8b9c1c7ee544ccf15b7670804410e473f400b95a4de877c1341d31c5e55f7c8f
```
This should match the `--relay-token` flag when starting the Python bridge.

---

## 9. Troubleshooting

| Issue | Fix |
|-------|-----|
| 502 Bad Gateway | `systemctl start productionaio-relay` or `productionaio-web` |
| WebSocket fails | Check nginx has `Upgrade` and `Connection` headers |
| Port in use | `lsof -ti:3100` or `lsof -ti:3200` then `kill -9 <pid>` |
| "Invalid token" | RELAY_SECRET mismatch between .env and client |
| SSL issues | Cloudflare handles public SSL; origin just needs any cert |
| DB locked | SQLite WAL mode should prevent this; restart web service if stuck |
| Bridge not reconnecting | Check Python backend logs; verify `--relay-url wss://bridge.productionaio.com/bridge` |
