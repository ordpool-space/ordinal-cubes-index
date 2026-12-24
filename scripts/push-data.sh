#!/usr/bin/env bash
# Commits and pushes the index files when they changed. The grind workflow
# calls it once after the grind and once after the rarity step, so the cursor
# is safe before any image is probed.
#
# Usage:  scripts/push-data.sh <name of the step, for the commit message>
set -euo pipefail

STEP="${1:?name of the step}"
FILES=(data/cubes.json data/cursor.json data/unread.json data/sides.json data/rarity.json)

git config user.name "github-actions[bot]"
git config user.email "github-actions[bot]@users.noreply.github.com"

git add "${FILES[@]}"
if git diff --cached --quiet; then
  echo "No changes."
  exit 0
fi

cursor_of() { node -e "let s=''; process.stdin.on('data',d=>s+=d); process.stdin.on('end',()=>console.log(JSON.parse(s).lastScannedNumber))"; }

# The cursor this run started from: what the checkout holds before our commit.
started_from="$(git rev-parse HEAD:data/cursor.json)"

# Regression safety net: when the remote cursor is ahead of what this run
# produced, nothing is pushed. An old checkout must not overwrite a newer
# state committed by a backfill or by hand. A remote cursor that is still the
# very one this run started from is no newer state: then the run went back on
# purpose, behind replaced blocks.
stop_if_behind() {
  local remote
  if [ "$(git rev-parse origin/main:data/cursor.json)" = "$started_from" ]; then return; fi
  remote="$(git show origin/main:data/cursor.json | cursor_of)"
  if [ "$local_cursor" -lt "$remote" ]; then
    echo "Local cursor #$local_cursor is behind the remote's #$remote, nothing pushed."
    exit 0
  fi
}

local_cursor="$(cursor_of < data/cursor.json)"
git fetch --quiet origin main
stop_if_behind

total="$(node -p "JSON.parse(require('fs').readFileSync('data/cubes.json','utf8')).length")"
git commit --quiet -m "chore: $STEP run, $total cubes, cursor at #$local_cursor"

# A push that lands in between (code on main, a manual update) rejects ours:
# rebase onto it and try again.
for attempt in 1 2 3 4 5; do
  if git push --quiet origin HEAD:main; then
    echo "push succeeded on attempt $attempt"
    exit 0
  fi
  echo "attempt $attempt: push rejected, rebasing"
  git fetch --quiet origin main
  stop_if_behind
  git rebase --quiet --autostash origin/main
  sleep "${PUSH_RETRY_SECONDS:-3}"
done

echo "push failed after 5 attempts"
exit 1
