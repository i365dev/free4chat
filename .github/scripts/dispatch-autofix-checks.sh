#!/usr/bin/env bash
# An autofix commit made with GITHUB_TOKEN needs explicit checks against its
# feature branch. Never dispatch a production deployment from this helper.
set -euo pipefail
branch="${1:?usage: dispatch-autofix-checks.sh <feature-branch>}"
if [ "$branch" = cf-sfu ]; then
  echo "Refusing autofix checks on the production branch" >&2
  exit 1
fi
git check-ref-format --branch "$branch" > /dev/null

# CI / Deploy includes the reusable host gate. Other independent checks are
# also dispatched so any changed paths in the PR still have current evidence.
gh workflow run deploy-web.yml --ref "$branch" -f deploy=false
gh workflow run homepage-ui-compat.yml --ref "$branch"
gh workflow run docs-guard.yml --ref "$branch"
gh workflow run go-agent.yml --ref "$branch"
