# ProductionAIO — Claude Code Memory (STABLE repo)

## Canonical identity

This is **`productionaio/productionaio`** — the **stable** repo. **This is what
ships to customers** via the Tauri updater (signed `latest.json` on GitHub Releases). If you are changing
code that real installs will pull, you are in the right place.

- **App:** Production AIO — Universal Remote Console for Church Production
- **Stack (2.0+):** Tauri 2 shell in Rust (`rust/paio-app`), React renderer in
  `src/` (Babel in-browser, no bundler), Python backend (PyInstaller-bundled),
  go2rtc. Electron was removed in 2.0; `src/desktop-bridge.js` gives the
  renderer the old `window.electronAPI` surface over one `ipc` Tauri command.
- **Entry point:** `rust/paio-app/src/lib.rs` (`run()`); `npm run dev`
- **Tests:** `npm test` (renderer helpers) and `cd rust && cargo test -p paio-app`
- **Remote:** direct bridge on :8765 over the tailnet, token required. No
  hosted relay, no compiled-in secret.

> Feature work does **not** start here. It happens on the **dev** repo
> (`productionaio/productionaio-dev`, cloned with the `dev-origin` remote in this
> same nested clone) and is promoted in. See **Promote-from-dev** below.

## Active version

- **2.0.0** — open-source (GPL-3.0) release on the Tauri shell. 1.x (Electron)
  installs cannot auto-update to it; they install 2.0 once by hand.

## Branch state — no dirty branches

The clone is **clean on `main`**. The long-lived dirty branch
`fix/auth-signin-ui` was archived to **`archive/auth-signin-ui-2026-06`** and
pushed to `origin` on **2026-06-09**. There is nothing you are expected to
"finish" on a stray local branch — start fresh from `origin/main`.

## Local clone layout

- This clone: `/Users/jordanbethel/Documents/productionaio/productionaio`
- Note the **nested layout**: the parent `…/Documents/productionaio/` is just a
  folder that also holds sibling worktrees (`productionaio-polish`,
  `productionaio-ptz-fix`). The real app repo is the nested
  `productionaio/productionaio`.

## Deploy / release

Release is driven by **GitHub Actions on tag push** (`.github/workflows/release.yml`):
PyInstaller backend + go2rtc per platform, then `tauri-action` builds, signs
and uploads (Mac arm64 + x64, Windows x64) into one draft release, merges a
signed `latest.json`, and publishes.

- `scripts/check-release-version.js` gates the tag: it must equal the version
  in `package.json`, the lockfile, `tauri.conf.json` and `rust/paio-app/Cargo.toml`,
  and `plugins.updater.pubkey` must be non-empty.
- **Updater signing:** public key in `rust/paio-app/tauri.conf.json`; private
  key + password only in the `TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)` repo
  secrets. Losing the private key means installed apps can never auto-update
  again. Never regenerate it casually.
- Do **not** `gh release create` a non-draft by hand: the workflow uploads into
  its own draft and only the publish job removes the draft flag.

## VPS

- SSH via the **`productionaio-vps`** alias (root, dedicated key). Hosts the
  website + the update-feed mirror.

## Credentials

All service creds live in **`~/.productionaio/credentials.env`** (mode `0600`).
Source them with:

```bash
set -a; source ~/.productionaio/credentials.env; set +a
```

Includes `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID_PRODUCTIONAIO`,
`GITHUB_PAT_TOKEN`, and Stripe live + test keys. **Never echo the values.**

## Promote-from-dev workflow

Feature work happens on the **dev** repo (`productionaio-dev`, reachable here via
the `dev-origin` remote). When a feature is proven, run — **from the dev repo** —

```bash
scripts/promote-to-stable.sh feat/<name>
```

which cherry-picks just that feature onto a fresh branch off this repo's `main`
and opens a **draft PR here** for the normal stable review → merge → tag →
release flow. (`PROMOTING.md` and `promote-to-stable.sh` live in the **dev**
repo, not this one.)

## Relay

The **`relay/`** directory is the cloud broker that lets remote operators control
the app. Its deploy is **`.github/workflows/relay-deploy.yml`** — this is the
**relay** deploy, distinct from the website deploy (the website lives in a
separate repo; see below). Don't confuse it with the website-deploy workflow that
was removed from the dev tree.

### Relay auth is mid-migration (redesign Phase 1)

Two credentials are accepted, and **both must keep working** until the cut-over:

- **Legacy** — the single shared `RELAY_SECRET`, baked into every binary via
  the gitignored `src/secrets.js`. Every install ships the same string.
  **Do not rotate it** while any v1.4.20 client is still out there; rotating
  kicks every one of them.
- **Session JWT** — 15-minute, tenant-scoped, RS256, minted by
  `productionaio.com/api/relay/token`. `src/relay-credential.js` owns the
  in-memory cache and the T−2min rollover; the relay verifies with public keys
  only. Format spec lives in the **website** repo at
  `docs/relay-token-spec.md`.

`RELAY_AUTH_MODE` (env) picks the client behaviour: `auto` (default — JWT with
fallback to the secret), `jwt` (no fallback; what the cut-over will make the
default), `secret` (legacy only — the escape hatch if the new path misbehaves
in front of a customer).

The cut-over is driven by two counters, not a calendar. Check
`GET /api/auth-stats` on the relay (needs the relay secret): when
`accepted.legacySecret` and `legacyBridgeJoins` have both read zero for a week,
the legacy branch in `relay/lib/auth.js` and the un-tenanted-bridge allowance in
`relay/lib/scopes.js` can be deleted.

## Critical security notes for future Claude

- **Preserve `thumbs::sanitize`** (`rust/paio-app/src/thumbs.rs`, the port of
  1.x `sanitizeRelPath`) — the v1.4.14 path-traversal fix depends on it.
- **The direct bridge fails closed** — off by default, token required, tailnet
  and loopback peers only (`direct_bridge.rs`, `py_backend/modules/ws_bridge.py`).
  Never ship a shared secret in the app.
- **`RELAY_SECRET` is fail-closed** (1.x relay on the VPS) — no default; unset
  means refuse, not run-open.

## Build commands

```bash
npm run dev            # Run the Tauri shell (cargo run -p paio-app)
npm test               # Renderer helper tests
npm run build:py       # Build Python backend (PyInstaller)
npm run fetch:go2rtc   # Fetch go2rtc into build/bin/
cd rust/paio-app && cargo tauri build --config release/macos.json   # Local unsigned bundle
```

## Pointers (source of truth for the long list)

- **`~/Documents/paio-product-audit-2026-06/MASTER.md`** — local, **outside this
  repo** — the authoritative long-term findings/audit list.
- The **dev** repo's **`PROMOTING.md`** — the promotion process in full.
