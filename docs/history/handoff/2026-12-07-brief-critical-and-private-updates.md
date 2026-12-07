# Add open new_critical summary to ops_brief and pin private submodule updates

Branch: fix/brief-critical-and-private-updates
Status: merged
Archived: 2026-12-07

## Done

- Added additive `CriticalItemEntry` / `NewCritical` (`new_critical = 13`) to `proto/dashboard/ops/v1/ops_agent.proto` so `ops_brief` carries the exact open critical items (`id`, `app`, `code`, `state`, `age_seconds`, max 20) and `security` count (`home_only`) that triggered `speak.reasons = ["new_critical"]`, even before an ops round escalates them to `needs_owner`.
- Updated `dashboard/worker/src/items/brief.ts` (shared `isNewCritical` predicate, `new_critical` population, `fit()` trimming within 16 KiB), `dashboard/worker/test/items-brief.test.ts`, `dashboard/docs/design.md` (§11), `personal-mcp/worker/src/ops-owner-tools.ts`, `personal-mcp/worker/test/ops-answers.ts`, and `personal-mcp/claude/skills/personal-cloud/SKILL.md`.
- Pinned the `private` gitlink to private `main` (`9a3cf5528e862e8dd5eb39d77f3d057c16f95685`); private implementation and verification details remain in the private repository's archived handoff.

## Verification

- `bazel test //proto:check //dashboard:check //personal-mcp:check //handoff:check`: all passed locally.
- `python3 private/ci/handoff_privacy.py --public-root .`: 0 findings.
- `python3 private/ops/check_paths.py --parent . --cases dashboard/worker/test/fixtures/guarded-path-cases.json`: `GUARDED_PATHS_OK`.
