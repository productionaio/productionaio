# ProductionAIO — Claude Code Memory

## Project Overview

- **App:** Production AIO — Universal Remote Console for Church Production
- **Stack:** Electron + vanilla JS frontend, Python backend (PyInstaller-bundled)
- **Repo:** `productionaio/productionaio` (private)
- **Current version:** 1.1.2
- **Package manager:** npm
- **Entry point:** `main.js`

## Key Architecture

- Electron app with `electron-updater` for auto-updates
- Python backend in `py_backend/` bundled via PyInstaller (`paio-backend.spec`)
- Update mirror VPS at `updates.productionaio.com` (Hetzner CPX11; IP managed in private ops repo)
- Mirror sync script: `relay/update-mirror.js` (systemd timer every 5 min + triggered on release)
- CI/CD: GitHub Actions (`.github/workflows/release.yml` builds Mac arm64 + Windows x64)

## Website Repo

The productionaio.com website lives in a **separate private repo**: `productionaio/productionaio-website`

- Edit website files there, not in the main app repo
- Push to main → auto-deploys to VPS via GitHub Actions (deploy.yml)
- Deploy key: `github-actions-productionaio-website` (Ed25519, added to VPS authorized_keys)
- VPS_SSH_KEY secret is set in the productionaio-website repo settings
- Website files on VPS: /opt/productionaio-web/public/
- Website Express server: /opt/productionaio-web/server.js

## Build Commands

```bash
npm start              # Run in dev mode
npm run build:py       # Build Python backend
npm run build:mac      # Build Mac installer (runs build:py first)
npm run dist           # Full build (py + electron-builder)
```

## Release SOP

### Quick Reference

1. **Feature branch** — make changes on `claude/...` branch
2. **Bump version** — `npm version <new-version> --no-git-tag-version`
3. **Commit & push** the feature branch
4. **Create PR** → `main`, merge it
5. **Tag & push** (triggers release workflow):
   ```bash
   git checkout main && git pull origin main
   git tag v<version>
   git push origin v<version>
   ```
6. **Verify** (~3-5 min):
   ```bash
   gh run list --repo productionaio/productionaio --limit 3
   gh release view v<version> --repo productionaio/productionaio
   ```
7. **Check mirror**:
   ```bash
   curl -s https://updates.productionaio.com/latest.yml | head -3
   curl -s https://updates.productionaio.com/latest-mac.yml | head -3
   ```

### Critical: Do NOT `gh release create` manually
electron-builder creates a draft release, uploads assets, then publishes. A pre-existing non-draft release causes electron-builder to skip uploads → empty release.

### Expected Release Assets
- `Production-AIO-Setup-<ver>.exe` + `.blockmap`
- `Production-AIO-<ver>-Mac-arm64.dmg` + `.blockmap`
- `latest.yml` + `latest-mac.yml` (auto-update manifests)
- Mac `.zip` + `.zip.blockmap`

### Mirror Troubleshooting
```bash
# Force re-sync
ssh root@updates.productionaio.com "systemctl start paio-update-mirror.service"
# Clear stale manifests
ssh root@updates.productionaio.com "rm /var/www/updates/latest*.yml && systemctl start paio-update-mirror.service"
```

## Common Pitfalls

| Problem | Fix |
|---------|-----|
| Release has no installers | Delete release, re-run workflow |
| Mirror shows old version | Clear `.yml` files on VPS, re-sync |
| "Restart & Update" does nothing | Ensure `quitAndInstall(false, true)` |
| Auto-update check fails on private repo | Falls back to mirror — ensure mirror synced |
| Black screen on startup | Check `main.js` for duplicate function defs or syntax errors |

## Known Pitfalls

### ATEM reconnect thread leak (fixed in v1.0.3)
`atem_client.py` runs a reconnect loop. Every failed attempt previously created a new `ATEMMax()` instance without calling `.disconnect()` on the old one. Over hours of retries this stacked hundreds of leaked PyATEMMax threads causing ~1300% CPU usage even with the app closed.

**Rule:** Always call `switcher.disconnect()` before reassigning or discarding an `ATEMMax` instance. The reconnect loop must disconnect before creating a new instance.

### X32 meter thread leak (fixed in v1.0.3)
`x32_client.py` spawned a 20Hz meter polling thread on every connect but only joined `_keepalive_thread` and `_listener_thread` on disconnect — `_meter_thread` was silently leaked.

**Rule:** Any thread started in a connect/setup method must be explicitly joined or stopped in the corresponding disconnect/teardown method.

### Backend doesn't terminate on app crash (fixed in v1.0.3)
The Python backend blocked on `zmq.recv_string()` which swallows SIGTERM (pyzmq retries on EINTR). A daemon watchdog thread now checks the Electron parent PID every 5 seconds and calls `sys.exit(0)` if the parent is gone.

### Watchdog killed Electron on Windows (fixed in v1.3.1)
The watchdog used `os.kill(parent_pid, 0)` as a parent-existence probe. That is a no-op on POSIX, but on Windows CPython's `os.kill` calls `TerminateProcess(handle, signum)` — so signal 0 actually terminated the Electron parent with exit code 0, ~5 seconds after the backend started. Symptom: the app "crashed" on the project select screen after a few seconds on Windows.

**Rule:** Never use `os.kill(pid, 0)` to probe a process on Windows. Use `psutil.pid_exists(pid)` (already in `requirements.txt`) for cross-platform existence checks.
