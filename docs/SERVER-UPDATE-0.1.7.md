# Server Update for v0.1.7

**Target:** bridge.productionaio.com relay server at `/opt/productionaio-relay/`

## Changes to `server.js`

### 1. Random Join Codes (was name-prefixed)

Replace the `generateJoinCode` function. Old codes looked like `GRACE-7X4K`, new codes are fully random like `XKPT-M7WN`.

**Find this block (~line 33-45):**
```javascript
// ─── Join Code Helpers ──────────────────────────────────────────────
// Generates codes like "GRACE-7X4K" — bridge name prefix + random suffix
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 (avoid ambiguity)

function generateJoinCode(bridgeName) {
  // Take first word of bridge name, uppercase, max 6 chars
  const prefix = bridgeName.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6) || 'BRIDGE';
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return `${prefix}-${suffix}`;
}
```

**Replace with:**
```javascript
// ─── Join Code Helpers ──────────────────────────────────────────────
// Generates fully random codes like "XKPT-M7WN" — easy to read aloud
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 (avoid ambiguity)

function generateJoinCode() {
  let a = '', b = '';
  for (let i = 0; i < 4; i++) {
    a += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    b += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return `${a}-${b}`;
}
```

### 2. Update the call site (~line 291)

**Find:**
```javascript
const joinCode = generateJoinCode(name);
```

**Replace with:**
```javascript
const joinCode = generateJoinCode();
```

## Deployment Steps

```bash
ssh root@178.156.243.186

# Edit the file
nano /opt/productionaio-relay/server.js
# Make the two changes above

# Restart the service
systemctl restart productionaio-relay

# Verify it's running
systemctl status productionaio-relay
curl -s http://localhost:3100/ | head -5
```

## Verification

After restart, connect a bridge and confirm the join code is fully random (e.g., `XKPT-M7WN`) instead of name-prefixed (e.g., `TEST-7X4K`).
