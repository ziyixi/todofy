# CI's Worker release jobs follow the bindings

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `tools/service-catalog/ci_jobs.py` writes CI's plain Worker release jobs (`.github/workflows/ci.yml`, region
  `worker-deploys`) and the Changes job's outputs for them (region `worker-deploy-outputs`); `catalog.py` regenerates
  and checks both. Each release unit's job waits for every other unit one of its Workers binds (rebuild_order's edges),
  except Home (it binds every app and releases last) and a binding that closes a cycle (a placeholder on a fresh
  account). A new Worker app no longer edits `ci.yml`. Home, Model Router, the Newsletter console and the website keep
  hand-written jobs; `ci_jobs.HAND_KEPT` says why.
- Same jobs, same order constraints as before. Visible changes: display names are the unit id (`storage deploy`), and
  Personal MCP now holds when a selected Recall release is skipped, like every other predecessor (it went ahead
  before).
- `rebuild_order.py` and `ci_jobs.py` joined `//tools/service-catalog:catalog` (they import each other);
  `:rebuild_order` is an alias.
- `.github/scripts/test_bazel_ci.py`'s predecessor test reads the derived order instead of a hand map, and covers the
  hand-written jobs too. docs/ci-cd.md "Production ordering" and docs/service-catalog.md generated outputs.
