# Weekly audit runs: first runs

Branch: none
Status: follow-up
Updated: 2026-12-14
Area: ci, docs
Check: actions: branch-cleanup.yml since=2026-12-21

## Remaining

1. The Branch cleanup workflow's first scheduled run on `main` succeeds and its summary lists every branch with a
   reason (the probe above).
2. The first Monday runs of the [rules audit](../docs/rules-audit.md), [CI health](../docs/ci-health.md) and
   [branch hygiene](../docs/branch-hygiene.md) runbooks finish; a run that merged something leaves a `run_report`
   that the next morning brief relays.

Archive this file once both are observed (the probe archives it through the daily doc upkeep).
