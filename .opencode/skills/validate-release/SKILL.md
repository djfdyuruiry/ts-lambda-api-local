---
name: Validate Release
description: Validate a tagged ts-lambda-api-local release - check out the tag, run the full build and test suite (lint, tsc, typedoc docs, audit gate, acceptance tests), and confirm the build reproduces the committed state with zero git drift. Use when the user asks to validate or verify a release tag, or to confirm a tag builds and tests cleanly.
---

# Validate Release

Validate a tagged release of ts-lambda-api-local: check out the tag, run the
full build and test suite, and confirm the build reproduces the committed state
exactly (zero git drift). This is a READ-ONLY validation — never commit, never
fix, never push. Report findings and let the user decide.

**Input:** the tag name (e.g. `v2.6.0`). If the user did not provide one, list
recent tags (`git tag --sort=-creatordate | head -10`) and ask.

## Conventions

- Yarn is pinned via the `packageManager` field (yarn 1 classic). Always run it
  through corepack:
  `COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack yarn <cmd>`
- Use the Node version the tag pins in `.nvmrc` (`nvm use`); confirm `node -v`
  matches before testing.
- Prerequisites: network access (npm registry + yarn audit), Unix shell, and
  Docker — the `ContainerAcceptanceTests` run the real AWS Lambda runtime
  container, which needs working Docker bridge networking (a missing `veth`
  kernel module fails every container run with "operation not supported").

## Workflow

1. **Sync and confirm the tag exists**:
   - `git fetch origin --tags --prune`
   - `git rev-parse <tag>^{commit}` — if this fails the tag does not exist;
     report and stop.

2. **Check out** — record the current branch first (`git rev-parse
   --abbrev-ref HEAD`) so you can offer to return to it later. If the working
   tree is dirty, STOP and ask the user — never discard changes. Then
   `git checkout <tag>` (detached HEAD is expected).

3. **Node baseline** — `nvm use` reads the tag's `.nvmrc`; verify `node -v`
   matches it.

4. **Run the full suite** —
   `COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack yarn test` with output tee'd to
   `/tmp/opencode/validate-<tag>.log`. Expect exit 0. Verify each stage in the
   output:
   - Build: lint, tsc, typedoc docs regeneration, test compilation.
   - Audit gate: "Found 0 vulnerabilities" (exclusions reported as ignored).
   - Acceptance tests: jest — expect zero failures in its output; the JUnit
     report lands in `.test_results/results.xml`. These boot the real express
     app on localhost:8080 (and the real Lambda runtime container), so a green
     suite is this package's runtime verification. A Docker failure here
     (e.g. "operation not supported" creating veth interfaces) is
     environmental — say so explicitly in the report rather than calling the
     suite broken.
   On failure: report the first failing stage with a log excerpt. Do not
   attempt fixes without the user.

5. **Drift check** — the build must leave ZERO git changes:
   - `git status --porcelain` must be empty. Build artifacts (`dist/`,
     `tests/js/`, `coverage/`, `.test_results/`) are gitignored
     and must NOT appear.
   - `git diff --stat` must be empty. In particular:
     - `docs/` — typedoc output is committed; it must regenerate
       byte-identically from the tag.
     - `yarn.lock` / `package.json` — a plain install must not touch them.
   Any drift is a finding: list the changed files, diagnose the cause (tooling
   version mismatch, lockfile out of sync with package.json, etc.) and report.
   NEVER commit drift.

6. **Report and return** — summarise: tag + commit SHA, Node version, audit
   result, test pass/fail counts, and the drift-check outcome. Offer to return
   to the branch recorded in step 2.

## Known pitfalls

- The yarn audit database has moved on since older tags were released —
  historical tags (before the `.iyarc` exclusions landed in v2.6.0) will likely
  fail the audit stage today because advisories published after their release
  now match their lockfiles. Report this as an expected finding, not a defect
  to fix.
- The acceptance tests bind port 8080 — make sure nothing else is listening on
  it, or the suite fails for environmental reasons.
- Running `scripts/runTests.sh` directly requires
  `PATH="$PWD/node_modules/.bin:$PATH"` or jest is not found and the test run
  fails. Via `yarn test` yarn adds it automatically. The script also sets the
  required `NODE_OPTIONS="--experimental-vm-modules"` — always go through it
  rather than running a bare `npx jest`.
- Detached HEAD after checkout is expected; `git status -sb` shows
  `## HEAD (no branch)`.
- `improved-yarn-audit` prints harmless "Unable to parse yarn audit output"
  noise (Node DEP0169 leaks into yarn's output) — judge by exit code and the
  Found/ignored counts.