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

## Website Deployment

The website (productionaio.com) is managed in a separate repo: augusteye/productionaio-website

**To make website changes:**
1. Clone or pull augusteye/productionaio-website
2. Edit files in public/ (HTML, CSS, JS) or server.js
3. Commit and push to main
4. GitHub Actions deploy.yml runs automatically and rsync's files to the VPS
5. Verify: curl -sI https://productionaio.com/ should return 200

**Manual deploy (if CI is down):**
ssh root@178.156.243.186
cd /opt/productionaio-web
# copy files manually, then:
systemctl restart productionaio-web

**DO NOT** edit website files on the VPS directly — changes will be overwritten on next deploy.

---

## Release Automation Playbook (for AI agents)

This section captures hard-won lessons from past sessions. Future agents working on
this repo should read it BEFORE attempting a release. Every item below has bitten
us at least once.

### 1. The git remote is a local proxy — `gh` cannot auto-detect the repo

The git remote (`origin`) for this checkout points at a local proxy
(`http://127.0.0.1:<port>/git/augusteye/productionaio`), not at `github.com`.
Plain `gh pr create` / `gh release view` etc. will fail with:

> none of the git remotes configured for this repository point to a known GitHub host

**Always pass `--repo augusteye/productionaio` explicitly**, OR call the REST API
directly with `gh api`. Examples:

```bash
# Open PR
gh pr create --repo augusteye/productionaio --base main --head <branch> \
  --title "..." --body "..."

# Merge PR (squash + delete branch)
gh pr merge --repo augusteye/productionaio <pr-number> --squash --delete-branch

# Or via raw API when the gh subcommand still gets confused
gh api repos/augusteye/productionaio/pulls -f title="..." -f head="<branch>" -f base=main -f body="..."
gh api -X PUT repos/augusteye/productionaio/pulls/<num>/merge -f merge_method=squash

# Get the SHA of main
gh api repos/augusteye/productionaio/git/ref/heads/main -q .object.sha

# Create a tag (when `git push origin v<tag>` is blocked by the proxy with HTTP 403)
gh api repos/augusteye/productionaio/git/refs \
  -f ref="refs/tags/v<version>" \
  -f sha="<sha-from-above>"

# Delete a tag (e.g. when it points at the wrong commit)
gh api -X DELETE repos/augusteye/productionaio/git/refs/tags/v<version>
```

`git push origin v<tag>` returns **HTTP 403** through the proxy. Use the
`gh api` workaround above instead.

### 2. Installing & authenticating `gh` from a fresh agent session

A fresh sandbox typically has **no `gh` binary at all** (`which gh` returns
nothing). Bootstrap it from the official release tarball — Ubuntu's apt
package is usually too old, and we don't want to add a repo. The agent
sandbox is `linux x86_64`:

```bash
# Pin a known-good version (bump as needed). 2.62.0 works as of this writing.
GH_VER=2.62.0
cd /tmp && curl -fsSL \
  "https://github.com/cli/cli/releases/download/v${GH_VER}/gh_${GH_VER}_linux_amd64.tar.gz" \
  -o gh.tar.gz && tar -xzf gh.tar.gz

# Add to PATH for the current session
export PATH="/tmp/gh_${GH_VER}_linux_amd64/bin:$PATH"
gh --version    # should print "gh version 2.62.0 ..."
```

If `curl https://api.github.com/...` returns a rate-limit error from the
sandbox IP, **don't** use it to look up the latest version — just hard-code
a known version like above. The release tarball download itself is unauthed
and works fine.

Then run the device flow. **Important:** `gh auth login --web -p https`
without `-h github.com` may fail because the local git remote is a proxy
and gh tries to detect the host from `git remote -v`. Always pass
`-h github.com` explicitly:

```bash
# Run in background, capture device code from log
rm -f /tmp/gh-auth.log
nohup gh auth login --web -p https -h github.com > /tmp/gh-auth.log 2>&1 &

# Poll for the code (don't sleep blindly — it appears within ~2s)
for i in 1 2 3 4 5 6 7 8; do
  grep -q "one-time code" /tmp/gh-auth.log 2>/dev/null && break
  sleep 1
done
cat /tmp/gh-auth.log
# ! First copy your one-time code: XXXX-XXXX
# Open this URL to continue in your web browser: https://github.com/login/device
```

Hand the code + URL to the user. They open the URL on their Mac, paste the
code, sign in as `augusteye`, and approve. Once they confirm:

```bash
# The background `gh auth login` will exit on its own once approved.
# Verify auth landed:
gh auth status
gh api user -q '.login'    # should print: augusteye
gh api repos/augusteye/productionaio -q '.name,.default_branch'
```

**Token scopes:** the default device-flow scopes are `repo`, `read:org`, `gist`.
That covers PR creation, merging, releases, branch/tag refs, and reading
workflow runs. It does **NOT** include `workflow`, so you cannot:
- Modify any file under `.github/workflows/*` via API/git push
- Trigger `workflow_dispatch` via `gh workflow run` or `gh api .../actions/workflows/.../dispatches`

If you need either, re-auth with extra scopes:

```bash
gh auth login --web -p https -h github.com -s workflow
# (or `gh auth refresh -h github.com -s workflow` if already logged in)
```

The release pipeline itself uses `${{ secrets.GITHUB_TOKEN }}` injected by
GitHub Actions — there is no separate OAuth app to configure. If the user
mentions "OAuth", clarify that release workflows use the auto-provided token;
only the local `gh` CLI needs device-flow auth.

### 3. ALWAYS merge the PR BEFORE creating the tag

The release workflow builds whatever the tag points at. If you tag before
merging, the tag captures the OLD `main` (without your changes) and the
release ships old code. The correct order is **always**:

1. `gh pr merge --repo augusteye/productionaio <num> --squash --delete-branch`
2. `git fetch origin main`
3. Create the tag against the *fetched* main SHA, not local main:
   ```bash
   SHA=$(gh api repos/augusteye/productionaio/git/ref/heads/main -q .object.sha)
   gh api repos/augusteye/productionaio/git/refs \
     -f ref="refs/tags/v<version>" -f sha="$SHA"
   ```

If a tag is already in the wrong place, the recovery is:

```bash
# Delete the bad tag remotely AND locally
gh api -X DELETE repos/augusteye/productionaio/git/refs/tags/v<version>
git tag -d v<version>

# Re-fetch main (after the merge has landed) and re-tag
git fetch origin main
SHA=$(gh api repos/augusteye/productionaio/git/ref/heads/main -q .object.sha)
gh api repos/augusteye/productionaio/git/refs \
  -f ref="refs/tags/v<version>" -f sha="$SHA"
```

The tag delete cancels any in-flight workflow run for the bad tag; the new
tag push triggers a fresh run on the correct commit.

### 4. The electron-builder "non-draft release" pitfall

electron-builder's publish flow expects to:

1. Find or create a **draft** GitHub release for the tag
2. Upload `.dmg` / `.exe` / `latest*.yml` to it
3. The `finalize-release` job marks it non-draft

If a non-draft release already exists for that tag (e.g. you ran
`gh release create` manually, or a previous failed workflow finalized but
didn't upload), electron-builder aborts uploads with:

> existingType=release publishingType=draft — skipping publish

The release ships with **zero installers**. The fix:

```bash
# Delete the release (KEEP the git tag)
gh api -X DELETE repos/augusteye/productionaio/releases/<release-id>

# Re-trigger the workflow by deleting + re-pushing the tag
gh api -X DELETE repos/augusteye/productionaio/git/refs/tags/v<version>
SHA=$(gh api repos/augusteye/productionaio/git/ref/heads/main -q .object.sha)
gh api repos/augusteye/productionaio/git/refs \
  -f ref="refs/tags/v<version>" -f sha="$SHA"
```

**Never** run `gh release create` on this repo. Let the workflow do it.

### 5. `icon.ico` must be a real ICO, not a renamed PNG

The Windows build runs `rcedit` to embed the icon into the `.exe`. If
`build/icon.ico` is actually a PNG file with the `.ico` extension, rcedit
errors out with:

> Reserved header is not 0 or image type is not icon

Validate with `file build/icon.ico` — it should print `MS Windows icon resource`,
not `PNG image data`. To convert a PNG to a proper multi-size ICO:

```bash
# ImageMagick (use the original 1024×1024 PNG as input)
convert build/icon-source.png \
  -define icon:auto-resize=256,128,64,48,32,16 \
  build/icon.ico

# Verify
file build/icon.ico
# build/icon.ico: MS Windows icon resource - 6 icons, ...
```

Commit the fixed `.ico` and re-trigger the release (delete bad release +
delete+repush tag, per section 4).

### 6. Verifying / monitoring a release without `gh run watch`

`gh run watch` sometimes can't find runs through the proxy. Poll directly:

```bash
# List recent workflow runs
gh api repos/augusteye/productionaio/actions/runs?per_page=5 \
  -q '.workflow_runs[] | "\(.id) \(.status) \(.conclusion) \(.head_branch) \(.name)"'

# Get logs for a specific run (download as zip)
gh api repos/augusteye/productionaio/actions/runs/<run-id>/logs > /tmp/logs.zip

# View jobs in a run
gh api repos/augusteye/productionaio/actions/runs/<run-id>/jobs \
  -q '.jobs[] | "\(.name) \(.status) \(.conclusion)"'
```

### 7. Quick sanity checklist before declaring a release "done"

1. `gh api repos/augusteye/productionaio/releases/tags/v<version>` returns `draft: false`
2. The release has **all six** assets (Win exe + blockmap, Mac dmg + blockmap, latest.yml, latest-mac.yml)
3. `curl -s https://updates.productionaio.com/latest.yml | head -3` shows the new version
4. `curl -s https://updates.productionaio.com/latest-mac.yml | head -3` shows the new version
5. The `finalize-release` AND mirror-sync jobs in the workflow both succeeded

If any of these fail, walk back through sections 3–4 above.

### 8. Pushing releases from a sandbox with no GitHub credentials

The agent sandbox can write files to the repo mount but has **no stored git
credentials** — `git push` will hang or fail with an auth prompt. The `gh` CLI
device-flow (section 2) is the preferred fix, but when that is unavailable or
inconvenient, use a `.command` file to delegate the push to the Mac's own
environment (which has saved credentials / SSH keys).

**How it works:** macOS treats `.command` files as shell scripts that
double-clicking in Finder opens in a new Terminal window, inheriting the full
Mac user environment — including Keychain-stored GitHub tokens and SSH agents.

**Steps:**

1. From the sandbox, write a small script to the repo root:

   ```bash
   cat > /sessions/<sandbox>/mnt/productionaio/_push-v<version>.command << 'EOF'
   #!/bin/bash
   cd "$(dirname "$0")"
   echo "=== Pushing main + tags to origin ==="
   git push origin main --tags
   echo "Done. Exit code: $?"
   EOF
   chmod +x /sessions/<sandbox>/mnt/productionaio/_push-v<version>.command
   ```

   Name it `_push-v<version>.command` so it sorts to the top of Finder and is
   clearly temporary. The leading underscore makes it easy to spot and delete.

2. Use computer-use to open Finder at the repo root and double-click the file.
   This opens a new Terminal window on the Mac and runs the script with full
   Mac credentials.

   ```
   # Finder path: /Users/<user>/Documents/productionaio/productionaio/
   ```

3. Watch the Terminal output. A successful push looks like:

   ```
   === Pushing main + tags to origin ===
   Enumerating objects: ...
   To github.com:augusteye/productionaio.git
      abc1234..def5678  main -> main
    * [new tag]         v<version> -> v<version>
   Done. Exit code: 0
   ```

4. Once the push succeeds, delete the `.command` file from the sandbox:

   ```bash
   rm /sessions/<sandbox>/mnt/productionaio/_push-v<version>.command
   ```

**Why this works instead of `git push` in the sandbox:**
The repo mount is a bind-mount of the Mac filesystem — files written there
appear instantly on the Mac. The `.command` script runs *on the Mac* (not in
the sandbox), so it picks up macOS Keychain credentials, SSH agent, and the
real `git` config in `~/.gitconfig`.

**When to use this method:**
- `gh auth login --web` device flow is unavailable (e.g. no browser access from
  the sandbox, or GitHub rate-limiting)
- The tag was already created via `gh api` (section 1) and only a `git push
  origin main` is needed to sync commits
- Any time `git push` from the sandbox hangs without output

---

## Common Pitfalls

| Problem | Cause | Fix |
|---------|-------|-----|
| Release has no installers | Created release manually before workflow ran, OR a non-draft release pre-existed (see Playbook §4) | Delete the release (keep the tag), delete+repush the tag |
| Tag points at wrong commit | Tagged before merging the PR (see Playbook §3) | Delete tag remotely+locally, re-fetch main, re-tag against fetched SHA |
| `git push origin v<tag>` returns HTTP 403 | Local git remote is a proxy (see Playbook §1) | Use `gh api repos/.../git/refs` instead |
| `gh pr create` says "no known GitHub host" | Same proxy issue | Always pass `--repo augusteye/productionaio` |
| Windows build fails on `rcedit` with "Reserved header is not 0" | `icon.ico` is a renamed PNG (see Playbook §5) | Re-convert with ImageMagick `-define icon:auto-resize=...` |
| Update mirror shows old version | `.yml` manifests weren't re-downloaded | SSH into VPS and run `rm /var/www/updates/latest*.yml && systemctl start paio-update-mirror.service` |
| "Restart & Update" does nothing | `quitAndInstall()` missing `isForceRunAfter` param | Fixed in v0.6.5 — ensure `quitAndInstall(false, true)` |
| Auto-update check fails | Private repo, electron-updater can't access GitHub | Falls back to `updates.productionaio.com` — ensure mirror is synced |
| Packaged Mac app can't find ffmpeg / no devices show up | Packaged `.app` launches with PATH=`/usr/bin:/bin` (no Homebrew) | Fixed in v0.8.9 — `_find_ffmpeg()` checks `/opt/homebrew/bin`, `/usr/local/bin` explicitly |
| Rescan button doesn't pick up newly-locked SDI signal | AVFoundation device list cached for process lifetime | Fixed in v0.8.8 — `LIST_CAPTURE_DEVICES` handler now calls `refresh_capture_devices()` |
