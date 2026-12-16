Branch: claude/project-thread-xewl80
Status: merged
Archived: 2026-12-16

# Clear the daily dependency audit's semver finding

The daily Dependency audit on `main` failed with new findings: a ReDoS advisory on the transitive `semver` 6.3.1 and
7.8.5 in `pnpm-lock.yaml` (dev tooling only: Babel, ESLint plugins, Puppeteer's browser fetcher). The fixed 6.3.2 and
7.8.6 sit inside every dependent's range. Renovate opened no pull request, because its OSV alerts cover direct
dependencies only.

## Done

- `pnpm-lock.yaml`: only `semver` entries changed. `pnpm update semver --recursive --lockfile-only --ignore-scripts`
  (pinned pnpm 11.29.1) moved the 7.8.5 user and three 6.3.1 users but left two Babel packages on 6.3.1 on two runs;
  their references were pointed at 6.3.2 and the stale entries dropped, then `pnpm install --lockfile-only` and
  `--frozen-lockfile` accepted the lock unchanged. The integrity of 6.3.2 matches the registry.
- `tools/dependency-audit/known.json`: `audit.py scan --show` gave `new=0 gone=116`; `--write-baseline` dropped the
  116 keys earlier upgrades had fixed and added none (12 remain).
- `docs/dependency-upgrades.md`, "What Renovate does": transitive pnpm advisories open no Renovate pull request; the
  daily audit's failure becomes a Home item and is fixed by step 1 of the weekly run the same day.

## Evidence

- Local OSV scan with the pinned scanner after the change: `findings=12 known=12 new=0`, `DEPENDENCY_AUDIT_OK`.
- The branch's `CI gate`; after merge, the next daily Dependency audit on `main` should pass.
