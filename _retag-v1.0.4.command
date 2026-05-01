#!/bin/bash
set -e
REPO="/Users/jordanbethel/Documents/productionaio/productionaio"
cd "$REPO"

echo "=== _retag-v1.0.4.command ==="
echo ""

# ── 0. Clear any stale git lock files ────────────────────────────────────────
for lockfile in .git/index.lock .git/refs/heads.lock .git/HEAD.lock; do
    if [ -f "$lockfile" ]; then
        echo "[ 0 ] Removing stale lock: $lockfile"
        rm -f "$lockfile"
    fi
done

# ── 1. Stash any uncommitted WIP ─────────────────────────────────────────────
echo "[ 1/8 ] Stashing uncommitted working-tree changes..."
git stash push -m "_retag-v1.0.4: auto-stash WIP before merge" -- \
    src/App.jsx src/components/V1Workspace.jsx src/styles/workspace.css \
    2>/dev/null || true

# ── 2. Ensure main is current ────────────────────────────────────────────────
echo "[ 2/8 ] Checking out main and pulling..."
git checkout main
git pull origin main

# ── 3. Merge claude/clean-shutdown ───────────────────────────────────────────
echo "[ 3/8 ] Merging origin/claude/clean-shutdown → main (no-ff)..."
git merge origin/claude/clean-shutdown --no-ff \
    -m "merge: claude/clean-shutdown — graceful shutdown IPC, CSS polish, relay status fix"

echo ""
echo "Merge commit:"
git log --oneline -1
echo ""

# ── 4. Drop the auto-stash (its changes are now in the merge) ────────────────
echo "[ 4/8 ] Dropping auto-stash (changes now included in merge)..."
git stash list | grep -q "_retag-v1.0.4: auto-stash WIP" \
    && git stash drop || echo "  (nothing to drop)"

# ── 5. Delete the premature v1.0.4 tag locally and on origin ─────────────────
echo "[ 5/8 ] Deleting old v1.0.4 tag locally and on origin..."
git tag -d v1.0.4 2>/dev/null && echo "  local tag deleted" || echo "  (no local tag to delete)"
git push origin :refs/tags/v1.0.4 && echo "  remote tag deleted" || echo "  (no remote tag to delete)"

# ── 6. Re-tag at the new HEAD ────────────────────────────────────────────────
echo "[ 6/8 ] Creating v1.0.4 at new HEAD..."
git tag v1.0.4
echo "  $(git log --oneline -1)"

# ── 7. Push main + new tag ───────────────────────────────────────────────────
echo "[ 7/8 ] Pushing main and v1.0.4 tag to origin..."
git push origin main
git push origin v1.0.4

# ── 8. Delete claude/clean-shutdown locally and on origin ────────────────────
echo "[ 8/8 ] Deleting claude/clean-shutdown branch..."
git branch -d claude/clean-shutdown 2>/dev/null && echo "  local branch deleted" || echo "  (no local branch)"
git push origin --delete claude/clean-shutdown && echo "  remote branch deleted" || echo "  (remote branch not found)"

# ── Final report ─────────────────────────────────────────────────────────────
echo ""
echo "======================================================"
echo "  Done."
echo "  Tag v1.0.4 → $(git rev-parse --short v1.0.4)"
echo "  HEAD       → $(git log --oneline -1)"
echo "======================================================"
echo ""
read -p "Press Enter to close..."
