# VPS Relay Tasks — Completed

> **Date:** March 1, 2026
> **Server:** `178.156.243.186` (Hetzner VPS)
> **Agent:** Cursor VPS Agent

---

## Task 1: Bridge Subdomain Migration ✅

Migrated the relay server from `productionaio.com` to `bridge.productionaio.com`.

**What was done:**
- DNS A record for `bridge.productionaio.com` → VPS IP (via Cloudflare, proxied)
- Created nginx server block at `/etc/nginx/sites-available/bridge.productionaio.com`
  - Listens on port 80 (HTTP) and port 443 (SSL with self-signed cert for Cloudflare origin)
  - Proxies to `127.0.0.1:3100` (relay server)
  - WebSocket upgrade headers and 24h read/send timeouts configured
- `productionaio.com` nginx config updated to proxy to the new web app on port 3200 instead of the relay

**Verified:**
- `https://bridge.productionaio.com/` → Relay dashboard
- `https://productionaio.com/` → Marketing/subscription site

**Note on SSL:** Cloudflare handles public SSL termination. The origin uses a self-signed cert at `/etc/nginx/ssl/bridge.crt` for the Cloudflare→origin connection (Cloudflare SSL mode: Full). No Let's Encrypt cert was needed since Cloudflare proxies all traffic.

---

## Task 2: Join Code Uniqueness ✅

Replaced the recursive `generateJoinCode()` with a loop-based version.

**Changes:**
- Up to 20 attempts to generate a unique 4-char suffix
- Falls back to a 6-char suffix if all 4-char codes are taken (extremely unlikely)
- Uses `CODE_CHARS` constant: `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (no ambiguous chars like 0/O, 1/I/L)
- Prefix uses up to 6 alphanumeric chars from bridge name (was 5 letters before)

---

## Task 3: Persistent Bridge Registry ✅

Implemented all sub-tasks (3a–3f) for persistent operator-client connections.

### 3a: Persistent Storage ✅
- Bridge registry stored at `/opt/productionaio-relay/bridge-registry.json`
- `loadRegistry()` on startup, `saveRegistry()` on every change
- Maps `persistent_id` → `{ name, lastSeen, lastJoinCode, online }`

### 3b: Bridge Registration Accepts `persistent_id` ✅
- `msg.persistent_id` accepted in the `register` message
- Stored in the bridge object and tracked in `persistentToBridgeId` map
- Registry updated with name, timestamp, and join code on every registration
- `persistent_id` returned in the `registered` response

### 3c: Disconnect Cleanup ✅
- On bridge disconnect: `persistentToBridgeId` mapping removed, registry `lastSeen` updated, `online` set to `false`
- On bridge timeout: same cleanup + registry save
- `bridge_disconnected` message to operators now includes `persistentId` so operator apps can save it for reconnection

### 3d: Operators Join by Persistent ID ✅
Three join methods now supported (in priority order):
1. **`joinCode`** — Human-readable code like `GRACE-7X4K` (no token needed)
2. **`persistentId`** — UUID of a known bridge (no token needed). Returns helpful "offline" error with bridge name and last-seen time if bridge isn't connected
3. **`token`** — Legacy RELAY_SECRET + optional bridgeId

The `joined` response now includes `persistentId` and `metadata` so operators can save them.

### 3e: New API Endpoints ✅
| Endpoint | Auth | Purpose |
|----------|------|---------|
| `GET /api/bridge/:persistentId/status` | None | Check if a specific bridge is online, get join code |
| `GET /api/known-bridges` | None | List all known bridges with online/offline status |
| `GET /api/bridges` | `X-Relay-Secret` header | Full bridge details (admin) |

### 3f: Dashboard Updated ✅
- Dashboard now shows two sections: **Active Bridges** and **Known Bridges**
- Active bridges show join code in a purple badge
- Known bridges show online/offline badge with last-seen timestamp
- Page title changed to "ProductionAIO Relay" (distinct from main site)

---

## Task 4: Deploy and Verify ✅

- Backed up `server.js` to `server.js.bak`
- Deployed updated `server.js` with all changes
- `systemctl restart productionaio-relay` — service running
- Verified: dashboard loads, API endpoints respond, persistent IDs enabled in startup log
- All endpoints accessible via `bridge.productionaio.com`

---

## Task 5: Registry Maintenance ✅

- Added 24-hour interval to prune registry entries older than 90 days
- Pruned entries are removed from `bridgeRegistry` and saved to disk
- Log message: `[registry] Pruned N stale entries (>90 days)`

---

## Additional Work Done (Not in Original Task List)

### Marketing/Subscription Website ✅
Built and deployed a full web application at `productionaio.com`:

- **Tech stack:** Node.js + Express + SQLite (better-sqlite3) + bcryptjs sessions
- **Location:** `/opt/productionaio-web/`
- **Port:** 3200 (behind nginx)
- **Database:** `/opt/productionaio-web/data/productionaio.db`
- **Service:** `productionaio-web` (systemd, enabled, auto-restart)

**Pages:**
| Route | Purpose |
|-------|---------|
| `/` | Landing page (features, how-it-works, pricing) |
| `/signup` | Account creation (name, org, email, password) |
| `/login` | Session login |
| `/dashboard` | User dashboard with site management |
| `/logout` | Session destroy + redirect |

**Features:**
- Signup/login with bcrypt password hashing (12 rounds)
- Session auth via `express-session` + SQLite session store
- Dashboard shows total sites, online count, plan tier
- "Add Site" creates a site with a unique `bridge_key` (64-char hex)
- Bridge key shown once in a modal with copy button
- Sites display online/offline status, join code, last-seen time
- Auto-refresh dashboard every 30 seconds
- Responsive design, dark theme matching ProductionAIO branding

**Pricing tiers displayed:**
| Tier | Price | Description |
|------|-------|-------------|
| Starter | Free | Local control, 1 venue |
| Remote | $49/mo per site | Full remote production |
| Enterprise | Custom | Multi-site, roles, AI |

### Join Codes Feature ✅
Added before the task list was received:
- Bridges get a human-readable join code on registration (e.g., `GRACE-7X4K`)
- Operators connect with just a join code — no RELAY_SECRET needed
- Dashboard displays join codes
- Code cleaned up on bridge disconnect

---

## What the Client App Needs to Send

### Bridge Registration (Python backend)
```json
{
  "type": "register",
  "token": "<RELAY_SECRET>",
  "name": "Grace Church",
  "persistent_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "metadata": {}
}
```
The `persistent_id` should be a UUID stored in the church's `config.json` profile. Generated once per profile, never changes.

### Operator Join (Electron app)
```json
{
  "type": "join",
  "joinCode": "GRACE-7X4K",
  "name": "Jordan"
}
```
Or for reconnection by persistent ID:
```json
{
  "type": "join",
  "persistentId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "name": "Jordan"
}
```

### Responses the Client Should Handle
- `registered` → `{ bridgeId, joinCode, persistentId, message }`
- `joined` → `{ operatorId, bridgeId, bridgeName, persistentId, metadata, message }`
- `bridge_disconnected` → `{ message, persistentId }` (operator should save persistentId for reconnect)
- `error` with `offline: true` → `{ message, offline, bridgeName, persistentId }` (bridge known but not connected)
