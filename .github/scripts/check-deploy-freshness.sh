#!/usr/bin/env bash
# A build remains fresh across later test-only or unrelated changes. Use the
# same path contract as push classification: docs are production build inputs.
set -euo pipefail
BUILT_SHA="${1:?usage: check-deploy-freshness.sh <built-sha> <latest-sha>}"
LATEST_SHA="${2:?usage: check-deploy-freshness.sh <built-sha> <latest-sha>}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
result="$(bash "$SCRIPT_DIR/check-deploy-relevance.sh" "$BUILT_SHA" "$LATEST_SHA")"
case "$result" in
  deploy=false) echo "stale=false" ;;
  deploy=true) echo "stale=true" ;;
  *) echo "Unexpected deployment relevance result: $result" >&2; exit 1 ;;
esac
