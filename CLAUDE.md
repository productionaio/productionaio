# ProductionAIO — Claude Code Memory (STABLE repo)

## Canonical identity

This is **`productionaio/productionaio`** — the **stable** repo. **This is what
ships to customers** via the electron-updater auto-updater. If you are changing
code that real installs will pull, you are in the right place.

- **App:** Production AIO — Universal Remote Console for Church Production
- **Stack:** Electron + vanilla JS frontend, Python backend (PyInstaller-bundled)
- **Entry point:** `main.js`
- **Package manager:** npm

> Feature work does **not** start here. It happens on the **dev** repo
> (`productionaio/productionaio-dev`, cloned with the `dev-origin` remote in this
> same nested clone) and is promoted in. See **Promote-from-dev** below.

## Active version

- **v1.4.13** is the version currently live to customers.
- **v1.4.14** is the in-flight security patch (already bumped on `origin/main` —
  `package.json` reads `1.4.14`). It carries two fixes:
  - **Path-traversal fix in `main.js:1979`** — a `sanitizeRelPath` guard. **Do
    not remove or weaken `sanitizeRelPath`** when touching that area; it is the
    whole point of the patch.
  - **`RELAY_SECRET` is fail-closed** — there is **no default**; if it is unset
    the relay path refuses to operate rather than running open. Keep it that way.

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

Release is driven by **GitHub Actions on tag push** (`.github/workflows/release.yml`
builds Mac arm64 + x64 and Windows x64). Auto-update is via **electron-updater**.

- **Wall time ~16–18 min**, dominated by Mac notarization/stapling.
- **`scripts/refresh-latest-mac-yml.py` is critical (from PR #29).** It runs
  **after both architectures are stapled** so that the x64 size/hash in
  `latest-mac.yml` matches the **actual** stapled DMG. Before this fix, x64
  installs got a size-mismatch and auto-update broke.
  **NEVER reorder the staple → yml-refresh steps** in the workflow without
  re-verifying this; the refresh must come last.
- Do **not** `gh release create` manually — electron-builder makes a draft,
  uploads assets, then publishes. A pre-existing non-draft release makes it skip
  uploads and you get an empty release.

### Auto-update feed

- Served from **`updates.productionaio.com`** — a VPS mirror (178.156.243.186)
  backed by the GitHub release assets. `.github/workflows/sync-mirror.yml` keeps
  it in sync.
- The post-1.4.13 audit confirmed the feed is **healthy**.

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

- **Preserve `sanitizeRelPath`** (`main.js:1979`) — the v1.4.14 path-traversal
  fix depends on it.
- **`RELAY_SECRET` is fail-closed** — no default; unset means refuse, not
  run-open.
- **`sandbox: false` on the `BrowserWindow` is a known, not-yet-fixed issue.**
  Don't assume the renderer is sandboxed.

## Build commands

```bash
npm start              # Run in dev mode
npm run build:py       # Build Python backend
npm run build:mac      # Build Mac installer (runs build:py first)
npm run dist           # Full build (py + electron-builder)
```

## Pointers (source of truth for the long list)

- **`~/Documents/paio-product-audit-2026-06/MASTER.md`** — local, **outside this
  repo** — the authoritative long-term findings/audit list.
- The **dev** repo's **`PROMOTING.md`** — the promotion process in full.
