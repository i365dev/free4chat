#!/usr/bin/env bash
# One path contract for both push classification and deployment freshness.
# Print deploy=true when the Worker build inputs changed; test-only changes
# still run verification but are not deployment candidates.
set -euo pipefail
BASE="${1:?usage: check-deploy-relevance.sh <base-sha> <head-sha>}"
HEAD="${2:?usage: check-deploy-relevance.sh <base-sha> <head-sha>}"

DEPLOY_PATHS=(
  "app"
  "docs"
  ".github/workflows/deploy-web.yml"
  ':(exclude,glob)app/e2e/**'
  ':(exclude,glob)app/src/**/*.test.*'
)

# A missing revision, shallow/incomplete fetch, or other git error is not a
# valid no-op. Keep the failure visible rather than silently skipping deploy.
set +e
git diff --quiet "$BASE" "$HEAD" -- "${DEPLOY_PATHS[@]}"
status=$?
set -e
case "$status" in
  0) echo "deploy=false" ;;
  1) echo "deploy=true" ;;
  *)
    echo "check-deploy-relevance: git diff failed (exit $status): $BASE..$HEAD" >&2
    exit 1
    ;;
esac
