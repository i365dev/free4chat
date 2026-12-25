#!/usr/bin/env bash
# Offline contract for the explicit checks on an autofixed PR branch.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cat > "$TMP/gh" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$DISPATCH_LOG"
MOCK
chmod +x "$TMP/gh"
export PATH="$TMP:$PATH" DISPATCH_LOG="$TMP/dispatch.log"
bash "$SCRIPT_DIR/dispatch-autofix-checks.sh" fix/example
cat > "$TMP/expected" <<'EXPECTED'
workflow run deploy-web.yml --ref fix/example -f deploy=false
workflow run homepage-ui-compat.yml --ref fix/example
workflow run docs-guard.yml --ref fix/example
workflow run go-agent.yml --ref fix/example
EXPECTED
diff -u "$TMP/expected" "$DISPATCH_LOG"
if bash "$SCRIPT_DIR/dispatch-autofix-checks.sh" cf-sfu; then
  echo "FAIL - production branch dispatch should be refused" >&2
  exit 1
fi
diff -u "$TMP/expected" "$DISPATCH_LOG"
echo "Autofix dispatch contract passed"
