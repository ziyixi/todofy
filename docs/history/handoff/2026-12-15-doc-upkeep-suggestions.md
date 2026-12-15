# The daily doc upkeep run's suggestions of 2026-12-15

Branch: claude/project-thread-wio1eh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: docs, service-catalog

## Goal

The doc upkeep run of 2026-12-15 (#788) left two things it may not change: generated text and its own runbook.

## Done

- `tools/service-catalog/rebuild_order.py`: the rebuild plan says Deploy releases in the binding order (it said CI,
  which releases nothing since #753); `docs/rebuild.md`'s `rebuild-plan` region regenerated with `--write`.
- `docs/doc-upkeep.md` step 7: when the private `main` holds a commit another open pin pull request carries, the run
  merges its private pull request when ready, merges its public one only after that other pull request, then takes
  `origin/main` in and waits for `CI gate` again.

## Not done

- `docs/ci-cd.md`'s "Know a delivery is done" row still says CI's release jobs verify the Workers they publish; an
  open pull request edits that file, so the next doc upkeep run takes it once that branch has merged.

## Evidence

- `python3 tools/service-catalog/rebuild_order.py --check`: current; `doc_links.py`: 0 problems; `handoff_check.py`:
  0 errors.
