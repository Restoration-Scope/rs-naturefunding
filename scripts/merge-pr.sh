#!/usr/bin/env bash
# Merges the current branch's PR only after the data still validates on top of today's main:
# the daily refresh lands on main while PRs are open, and two clean diffs can join into invalid data.
#   bun run merge:pr
set -euo pipefail
git fetch -q origin main
git merge -q --no-edit origin/main
bun run validate
bun test scripts/data
git push -q
gh pr merge --squash
