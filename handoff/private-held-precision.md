# Pin a private application's stricter link check, a queued-pin note and Fleet's failure reasons

Branch: claude/project-thread-p9u0ay
Status: in-progress
Updated: 2026-12-15

## Done

- The private gitlink moves to the private change that makes a private application's extraction check each relation
  by the same meanings its judges use, samples its held items in the daily review, checks them four times a day and
  reports peak memory for its backup jobs (details in the private repository's handoff file).
- `.github/scripts/private_lane.py`: `select` and `source` print a `PRIVATE_LANE_QUEUED revision=<sha> commit=<sha>
  source=<sha>` notice when main's head pins another private commit than the source the run works on (a newer pin
  still waiting for its own CI on main), so a run that releases an older pin says which one comes next. Tests in
  `test_private_lane.py`; `docs/ci-cd.md` describes it.
- Fleet web: a scheduled job's details show why its last failed run ended (`last_failure`, in Chinese) with the exit
  code (`WorkloadInventoryView.tsx`, test, `fleet/README.md`).

## Remaining

- None here once merged. The checks after the private release are in the private repository's follow-up file.

## Merge order

The private PR merges first; then this branch's gitlink moves to its squash commit and this file is archived.

## Evidence

- Local: `test_private_lane` (65 tests), ruff and mypy on `private_lane.py`, Prettier on the Fleet files. Fleet's
  vitest, tsc and ESLint run in CI.
