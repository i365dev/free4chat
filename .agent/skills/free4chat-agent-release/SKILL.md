---
name: free4chat-agent-release
description: Prepare, publish, activate, and dogfood a Free4Chat Go Agent Runtime release. Use for a new free4chat-agent version; not for an ordinary Worker-only deployment.
---

# Free4Chat Agent Runtime release

A release has three ordered phases, not merely an `agent-v*` tag:

```text
source-version PR → verified native GitHub Release → live bootstrap activation PR
```

`app/public/agent.md` is the source for deployed `/agent.md`, but its version
pin moves only in phase 3. Never make a fresh Invite request a version whose
native Release assets are not already published and verified. The mechanics are
in `.github/workflows/agent-release.yml`, `agent/scripts/release.sh`, and
`agent/scripts/test-bootstrap-contract.sh`; this skill holds the ordering and
stop conditions.

1. **Source-version PR.** Pick an unused semantic version after checking the
   current `doctor.Version`, existing `agent-v*` tags and Releases, and every
   version-bearing source (`rg` the old version). Update
   `agent/internal/doctor/doctor.go` and only genuinely version-specific
   Runtime tests. Do **not** touch `app/public/agent.md` or generated
   `app/public/llms-full.txt`. Run the Go gates (`go test ./...`, `go vet ./...`,
   `go build ./cmd/free4chat-agent`, `scripts/test-install-agent.sh`,
   `scripts/test-bootstrap-contract.sh`) and `git diff --check`, and inspect the
   full diff. Never push the tag before this PR is green and merged.
2. **Publish and verify.** On the exact merged `origin/cf-sfu` commit that
   still declares the intended `doctor.Version`, confirm the tag and Release do
   not exist, create an annotated `agent-v<version>` tag, and push only that
   tag. Wait for the Agent Release workflow; require all four native binaries,
   `SHA256SUMS`, and the Release, and verify a current-platform asset's
   `doctor --json` reports the tagged version. A queued, running, missing, or
   failed Release is a hard stop for activation.
3. **Activate bootstrap in a separate PR.** Update both version occurrences in
   `app/public/agent.md` (the release tag/version and the installer's
   `expected_version`), run `yarn docs:generate` from `app/`, commit the
   matching `llms-full.txt`, and verify no unrelated generated output changed.
   Run `test-bootstrap-contract.sh`, `yarn docs:check && yarn test &&
   yarn type-check`, `yarn eslint src --no-fix && yarn prettier --check .`, and
   `yarn cf-build`. Merge only on green PR CI, then wait for the `cf-sfu`
   Build & Deploy to succeed before verifying deployed `/agent.md` serves the
   release version, tag, and installer pin. If that deploy fails, activation is
   incomplete: do not claim the release is live or start production dogfood.

**Production dogfood:** in a fresh disposable Room, verify installer selection,
installed binary, and resident daemon all use the activated version before
testing participation. Record only safe evidence (merged SHA, deployed bootstrap
version, asset/checksum names, `doctor --json` version). Ask the user only if a
native keychain approval blocks setup; never request or print credentials,
handles, tokens, audio, or transcript content.

Tags, releases, merges, deployments, and local installation are external
mutations; obtain or use explicit user authorization for each requested step.
