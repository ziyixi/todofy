# Weekly audit runbooks, branch cleanup and their reports

Branch: claude/project-thread-9zsch6
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Runbooks for three weekly scheduled Claude runs: [rules audit](../docs/rules-audit.md),
  [CI health](../docs/ci-health.md), [branch hygiene](../docs/branch-hygiene.md); linked from the root AGENTS index,
  the documentation guide and the CI/CD workflow table.
- Branch cleanup workflow and `tools/branch-cleanup/cleanup.py` (with tests): deletes finished branches weekly and on
  dispatch, since agent sessions cannot delete refs.
- Personal MCP `run_report` accepts the new runs (`rules_audit`, `ci_health`, `branch_hygiene`, `security_recheck`);
  the morning brief relays up to six reports.

- Private runbooks for the private additions and the monthly security recheck, merged in the private repository
  first. They are documentation only, so this branch keeps main's gitlink; the next pin carries them, and the
  scheduled runs read the private `origin/main` directly.

## Remaining

- None on this branch. The first runs and the first cleanup workflow run are tracked in
  the `scheduled-audits-acceptance` follow-up.

## Merge order

Private pull request first (documentation only, not pinned here), then this one.

## Evidence

- `tools/branch-cleanup`: unit tests pass locally; zizmor (offline, pedantic) and actionlint report nothing on the
  new workflow; rule DOCS passes locally.

## After release

- The Personal MCP release serves the new `run_report` values; the scheduled tasks start on the next Monday.
