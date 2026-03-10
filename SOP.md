# ProductionAIO — Standard Operating Procedures

## GitHub CLI (`gh`)

The `gh` CLI is authenticated as `augusteye` and should be used for all GitHub operations (PRs, merges, releases, tags). Since the git remote points to a local proxy, always use `--repo augusteye/productionaio` with `gh` commands.

```bash
# Create PR
gh pr create --repo augusteye/productionaio --title "..." --base main --head <branch> --body "..."

# Merge PR
gh pr merge --repo augusteye/productionaio <pr-number> --squash --delete-branch

# Create tag (when git push is blocked by proxy)
gh api repos/augusteye/productionaio/git/refs \
  -f ref="refs/tags/v<version>" \
  -f sha="$(gh api repos/augusteye/productionaio/git/ref/heads/main -q .object.sha)"
```

---

## Release Procedure

### 1. Prepare the release branch

- Make all code changes on a feature branch (e.g. `claude/...`)
- Bump the version with `npm version <new-version> --no-git-tag-version`
- Commit the version bump alongside the code changes
- Push the feature branch

### 2. Merge into main

- Create a PR from the feature branch → `main`
- Merge the PR via `gh pr merge --repo augusteye/productionaio <pr-number> --squash --delete-branch`

### 3. Trigger the release build

**CRITICAL: Do NOT create a GitHub release manually with `gh release create`.** electron-builder creates a **draft** release, uploads assets, then publishes it. If a non-draft release already exists for the tag, electron-builder skips all uploads and the release ships with no installers.

The correct procedure:

```bash
# Pull the merged main
git checkout main && git pull origin main

# Create and push the tag — this triggers the Release workflow
git tag v<version>
git push origin v<version>
```

**Alternative (if `git push` for tags is blocked by a proxy):**

```bash
# Create the tag via the GitHub API using gh CLI
gh api repos/augusteye/productionaio/git/refs \
  -f ref="refs/tags/v<version>" \
  -f sha="$(git rev-parse HEAD)"
```

**If `gh` CLI is not installed or not authenticated:**

```bash
# Install gh (Linux, no sudo)
curl -sL "https://github.com/cli/cli/releases/latest/download/gh_<ver>_linux_amd64.tar.gz" \
  -o /tmp/gh.tar.gz && tar -xzf /tmp/gh.tar.gz -C /tmp/
export PATH="/tmp/gh_<ver>_linux_amd64/bin:$PATH"

# Authenticate (device flow — opens browser)
gh auth login --web -p https
```

The Release workflow (`.github/workflows/release.yml`) will:
1. Build Mac arm64 (.dmg) and Windows x64 (.exe) installers
2. Upload them to a draft GitHub release
3. Finalize the release (mark non-draft, generate release notes)
4. SSH into the VPS to trigger an immediate update mirror sync

### 4. Verify the release

After the workflow completes (~3-5 min):

```bash
# Check workflow status
gh run list --repo augusteye/productionaio --limit 3

# Verify assets are attached
gh release view v<version> --repo augusteye/productionaio
```

Expected assets:
- `Production-AIO-Setup-<version>.exe` (Windows installer)
- `Production-AIO-Setup-<version>.exe.blockmap`
- `Production-AIO-<version>-Mac-arm64.dmg` (Mac installer)
- `Production-AIO-<version>-Mac-arm64.dmg.blockmap`
- `latest.yml` (Windows auto-update manifest)
- `latest-mac.yml` (Mac auto-update manifest)

### 5. Verify the update mirror

The VPS mirror at `updates.productionaio.com` should sync automatically after the release. To verify:

```bash
curl -s https://updates.productionaio.com/latest.yml | head -3
curl -s https://updates.productionaio.com/latest-mac.yml | head -3
```

Both should show the new version. If not, trigger a manual sync:

```bash
ssh root@178.156.243.186 "systemctl start paio-update-mirror.service"
```

### 6. Test auto-update

Open the app on a machine running the previous version. Go to menu → Check for Updates. It should detect the new version, download it, and "Restart & Update" should relaunch the app on the new version.

---

## Update Mirror (VPS)

- **Host:** `178.156.243.186` (Hetzner CPX11)
- **Domain:** `updates.productionaio.com`
- **Mirror dir:** `/var/www/updates`
- **Sync script:** `relay/update-mirror.js` (runs via systemd timer every 5 min + triggered on release)
- **Nginx config:** `relay/nginx-updates.conf`

### Manual mirror operations

```bash
# Check mirror status
ssh root@178.156.243.186 "ls -la /var/www/updates/"

# Force re-sync
ssh root@178.156.243.186 "systemctl start paio-update-mirror.service"

# Check sync logs
ssh root@178.156.243.186 "journalctl -u paio-update-mirror.service --since '1 hour ago'"
```

---

## Common Pitfalls

| Problem | Cause | Fix |
|---------|-------|-----|
| Release has no installers | Created release manually before workflow ran | Delete the release, re-run workflow: `gh workflow run release.yml --ref v<tag>` |
| Update mirror shows old version | `.yml` manifests weren't re-downloaded | SSH into VPS and run `rm /var/www/updates/latest*.yml && systemctl start paio-update-mirror.service` |
| "Restart & Update" does nothing | `quitAndInstall()` missing `isForceRunAfter` param | Fixed in v0.6.5 — ensure `quitAndInstall(false, true)` |
| Auto-update check fails | Private repo, electron-updater can't access GitHub | Falls back to `updates.productionaio.com` — ensure mirror is synced |
