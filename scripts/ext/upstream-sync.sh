#!/usr/bin/env bash
# Upstream sync rehearsal (MASTER_PROMPT §6.12, T-14).
#
# Adds an `upstream` remote when it can, otherwise fetches by URL (this sandbox's
# .git/config is read-only, so the remote may not persist). Merges upstream master
# into a throwaway branch, prints the conflicting files, and optionally runs tests.
#
# Usage:
#   scripts/ext/upstream-sync.sh            # rehearsal only
#   scripts/ext/upstream-sync.sh --test     # also run the suite on the merge result
set -uo pipefail

UPSTREAM_URL="${UPSTREAM_URL:-https://github.com/TriDefender/zcode-api.git}"
BRANCH="upstream-sync/$(date +%Y%m%d-%H%M%S)"
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

if ! git remote get-url upstream >/dev/null 2>&1; then
  git remote add upstream "$UPSTREAM_URL" 2>/dev/null || true
fi
if git remote get-url upstream >/dev/null 2>&1; then
  echo "[sync] fetching upstream remote"
  git fetch --no-tags upstream master || exit 1
  UPSTREAM_REF="upstream/master"
else
  echo "[sync] no persistent upstream remote; fetching by URL"
  git fetch --no-tags "$UPSTREAM_URL" master:refs/remotes/upstream-sync/master || exit 1
  UPSTREAM_REF="upstream-sync/master"
fi

git branch -f "$BRANCH" HEAD
git checkout -q "$BRANCH" || exit 1
echo "[sync] merging $UPSTREAM_REF into $BRANCH"
if git merge --no-edit "$UPSTREAM_REF"; then
  echo "[sync] clean merge"
else
  echo "[sync] CONFLICTS in:"
  git diff --name-only --diff-filter=U | sed 's/^/  /'
fi

# Touch budget (§6.12): count only files that EXIST in upstream and were modified
# by this fork. New files (deploy/, new fixtures, new docs, src/ext) cost nothing
# at merge time, so they are not charged against the budget.
echo "[sync] modified upstream-owned files (new files excluded; budget 12):"
changed=$(git diff --diff-filter=M --name-only "$UPSTREAM_REF"..HEAD -- \
  ':!src/ext' ':!tests/ext' ':!scripts/ext' ':!bun.lock' ':!FORK_PATCHES.md' ':!README.fork.md' \
  | while read -r f; do git cat-file -e "$UPSTREAM_REF:$f" 2>/dev/null && echo "$f"; done)
echo "$changed" | sed '/^$/d; s/^/  /'
COUNT=$(printf '%s\n' "$changed" | sed '/^$/d' | wc -l)
echo "[sync] touched upstream files: $COUNT (budget: 12)"

if [ "${1:-}" = "--test" ]; then
  bun test || echo "[sync] tests FAILED on the merge result"
fi

echo "[sync] returning to the previous branch"
git checkout -q - || true
