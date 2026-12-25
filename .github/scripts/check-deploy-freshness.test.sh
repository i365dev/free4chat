#!/usr/bin/env bash
# Deterministic scenario tests for check-deploy-freshness.sh. No network,
# no GitHub Actions — each scenario builds a throwaway local git repo.
#
# Run: .github/scripts/check-deploy-freshness.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/check-deploy-freshness.sh"
RELEVANCE="$SCRIPT_DIR/check-deploy-relevance.sh"
FAIL=0

# Emits results as it goes; caller checks $FAIL at the end. Every temp repo
# is removed even if an assertion fails, so a bad run doesn't leave litter.
check() {
  local name="$1" expected="$2" actual="$3"
  if [ "$actual" = "$expected" ]; then
    echo "ok   - $name"
  else
    echo "FAIL - $name (expected '$expected', got '$actual')"
    FAIL=1
  fi
}

new_repo() {
  local dir
  dir="$(mktemp -d)"
  git -C "$dir" init -q
  git -C "$dir" config user.email test@example.com
  git -C "$dir" config user.name test
  mkdir -p "$dir/app" "$dir/.github/workflows"
  echo "init" > "$dir/README.md"
  echo "init" > "$dir/app/index.js"
  echo "init" > "$dir/.github/workflows/deploy-web.yml"
  git -C "$dir" add -A
  git -C "$dir" commit -qm init
  echo "$dir"
}

commit_change() {
  local dir="$1" file="$2" message="$3"
  mkdir -p "$(dirname "$dir/$file")"
  echo "changed $message" > "$dir/$file"
  git -C "$dir" add -A
  git -C "$dir" commit -qm "$message"
  git -C "$dir" rev-parse HEAD
}

# --- Scenario 1: A app change; B README-only after it => A deploys ---
repo="$(new_repo)"
A="$(commit_change "$repo" app/index.js "A: app change")"
B="$(commit_change "$repo" README.md "B: README-only")"
result="$(cd "$repo" && bash "$SCRIPT" "$A" "$B")"
check "A app-only, B README-only after => A deploys" "stale=false" "$result"
rm -rf "$repo"

# --- Scenario 2: A app change; B README-only; C app change => A skips, C deploys ---
repo="$(new_repo)"
A="$(commit_change "$repo" app/index.js "A: app change")"
B="$(commit_change "$repo" README.md "B: README-only")"
C="$(commit_change "$repo" app/index.js "C: app change")"
result_a="$(cd "$repo" && bash "$SCRIPT" "$A" "$C")"
check "A skips once C (app change) lands" "stale=true" "$result_a"
result_c="$(cd "$repo" && bash "$SCRIPT" "$C" "$C")"
check "C deploys (it IS the latest)" "stale=false" "$result_c"
rm -rf "$repo"

# --- Scenario 3: A app change; B changes deploy-web.yml => A skips, B deploys ---
repo="$(new_repo)"
A="$(commit_change "$repo" app/index.js "A: app change")"
B="$(commit_change "$repo" .github/workflows/deploy-web.yml "B: workflow change")"
result="$(cd "$repo" && bash "$SCRIPT" "$A" "$B")"
check "A skips once B changes deploy-web.yml (B's own run deploys)" "stale=true" "$result"
rm -rf "$repo"

# --- Pure tests still verify, but neither trigger nor invalidate a deployment. ---
repo="$(new_repo)"
A="$(commit_change "$repo" app/index.js "A: production input")"
B="$(commit_change "$repo" app/e2e/room.spec.ts "B: E2E-only")"
C="$(commit_change "$repo" app/src/common/protocol.test.ts "C: unit-test-only")"
D="$(commit_change "$repo" app/src/root.test.ts "D: root unit-test-only")"
check "E2E-only push is verify-only" "deploy=false" "$(cd "$repo" && bash "$RELEVANCE" "$A" "$B")"
check "nested unit-test-only push is verify-only" "deploy=false" "$(cd "$repo" && bash "$RELEVANCE" "$B" "$C")"
check "root unit-test-only push is verify-only" "deploy=false" "$(cd "$repo" && bash "$RELEVANCE" "$C" "$D")"
check "test-only pushes do not stale a pending production build" "stale=false" "$(cd "$repo" && bash "$SCRIPT" "$A" "$D")"
E="$(commit_change "$repo" docs/en/guide.md "E: docs-only")"
check "docs-only push requires deployment" "deploy=true" "$(cd "$repo" && bash "$RELEVANCE" "$D" "$E")"
check "docs-only push stales an older production build" "stale=true" "$(cd "$repo" && bash "$SCRIPT" "$A" "$E")"
F="$(commit_change "$repo" app/e2e/room.spec.ts "F: another E2E change")"
G="$(commit_change "$repo" app/src/common/protocol.ts "G: production code")"
check "mixed test and production input push requires deployment" "deploy=true" "$(cd "$repo" && bash "$RELEVANCE" "$E" "$G")"
check "mixed push stales old build" "stale=true" "$(cd "$repo" && bash "$SCRIPT" "$E" "$G")"
check "latest production build remains fresh" "stale=false" "$(cd "$repo" && bash "$SCRIPT" "$G" "$G")"
rm -rf "$repo"

# --- Scenario 4: freshness lookup fails => must fail loudly, not print stale=true and succeed ---
if bash "$SCRIPT" "only-one-arg" 2>/dev/null; then
  echo "FAIL - missing second arg should exit non-zero, not succeed"
  FAIL=1
else
  echo "ok   - missing second arg exits non-zero (set -euo pipefail + \${:?})"
fi
if bash "$SCRIPT" "0000000000000000000000000000000000000000" "1111111111111111111111111111111111111111" 2>/dev/null; then
  echo "FAIL - unresolvable SHAs should exit non-zero, not silently print stale=true"
  FAIL=1
else
  echo "ok   - unresolvable SHAs make git diff fail, propagating as a non-zero exit"
fi

if [ "$FAIL" -ne 0 ]; then
  echo "One or more scenarios FAILED"
  exit 1
fi
echo "All scenarios passed"
