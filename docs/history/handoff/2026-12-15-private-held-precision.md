# Pin a private application's stricter link check, a queued-pin note and Fleet's failure reasons

Branch: claude/project-thread-p9u0ay
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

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

- None here. The checks after the private release are in the private repository's follow-up file.

## Merge order

After the private PR, which merged first. Another branch's pin reached main first with a private commit that already
contains it, so this branch kept main's newer gitlink and lands the lane note, Fleet's failure reasons and this record.

## Evidence

- Local: `test_private_lane` (65 tests), ruff and mypy on `private_lane.py`, Prettier on the Fleet files.
- CI on the first pin: the public checks (Fleet's included), the private plan and all three private test shards
  passed; only the pinned-commit-on-private-main requirement and its aggregator failed, as before the private merge.
