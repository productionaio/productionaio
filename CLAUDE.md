# ProductionAIO — Claude Code Memory

## Project Overview

- **App:** Production AIO — Universal Remote Console for Church Production
- **Stack:** Electron + vanilla JS frontend, Python backend (PyInstaller-bundled)
- **Repo:** `augusteye/productionaio` (private)
- **Current version:** 0.8.6
- **Package manager:** npm
- **Entry point:** `main.js`

## Key Architecture

- Electron app with `electron-updater` for auto-updates
- Python backend in `py_backend/` bundled via PyInstaller (`paio-backend.spec`)
- Update mirror VPS at `updates.productionaio.com` (178.156.243.186, Hetzner CPX11)
- Mirror sync script: `relay/update-mirror.js` (systemd timer every 5 min + triggered on release)
- CI/CD: GitHub Actions (`.github/workflows/release.yml` builds Mac arm64 + Windows x64)

## Website Repo

The productionaio.com website lives in a **separate private repo**: `augusteye/productionaio-website`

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

## Release SOP (see SOP.md for full details)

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
   gh run list --repo augusteye/productionaio --limit 3
   gh release view v<version> --repo augusteye/productionaio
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
ssh root@178.156.243.186 "systemctl start paio-update-mirror.service"
# Clear stale manifests
ssh root@178.156.243.186 "rm /var/www/updates/latest*.yml && systemctl start paio-update-mirror.service"
```

## Recent Session Context (v0.6.5 → v0.6.6)

### v0.6.5 Fixes
- `quitAndInstall(false, true)` — added `isForceRunAfter` param so app restarts after update
- Removed duplicate `checking-for-update` listener that caused errors
- Mirror sync fix: always re-download `.yml` manifests

### v0.6.6 Fix
- **Black screen on startup** — duplicate `handleUpdateError` function definition in `main.js` caused a syntax-level crash; removed the duplicate

### Key Learnings
- Duplicate function definitions in `main.js` can silently break the app (black screen, no error in UI)
- Always verify release assets are attached after workflow completes
- The update mirror syncs automatically but may need manual trigger if manifests are stale

## Common Pitfalls

| Problem | Fix |
|---------|-----|
| Release has no installers | Delete release, re-run workflow |
| Mirror shows old version | Clear `.yml` files on VPS, re-sync |
| "Restart & Update" does nothing | Ensure `quitAndInstall(false, true)` |
| Auto-update check fails on private repo | Falls back to mirror — ensure mirror synced |
| Black screen on startup | Check `main.js` for duplicate function defs or syntax errors |
