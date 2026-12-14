# Weekly audit runbooks, branch cleanup and their reports

Branch: claude/project-thread-9zsch6
Status: in-progress
Updated: 2026-12-14

## Done

- Runbooks for three weekly scheduled Claude runs: [rules audit](../docs/rules-audit.md),
  [CI health](../docs/ci-health.md), [branch hygiene](../docs/branch-hygiene.md); linked from the root AGENTS index,
  the documentation guide and the CI/CD workflow table.
- Branch cleanup workflow and `tools/branch-cleanup/cleanup.py` (with tests): deletes finished branches weekly and on
  dispatch, since agent sessions cannot delete refs.
- Personal MCP `run_report` accepts the new runs (`rules_audit`, `ci_health`, `branch_hygiene`, `security_recheck`);
  the morning brief relays up to six reports.

## Remaining

- Private runbooks for the private additions and the monthly security recheck (private repository first, then pin).

## Merge order

Private pull request first, then this one with the private merge commit pinned.

## Evidence

- `tools/branch-cleanup`: unit tests pass locally; zizmor (offline, pedantic) and actionlint report nothing on the
  new workflow; rule DOCS passes locally.

## After release

- The Personal MCP release serves the new `run_report` values; the scheduled tasks start on the next Monday.
