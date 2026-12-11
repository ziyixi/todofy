# Release from the newest green commit while main moves on

Branch: claude/project-thread-d5vbra
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Why

The Private lane ran only for the CI completion of `main`'s current head. Threads merge every few minutes and main CI
takes 15–25 minutes, so on 2026-12-11 every lane run from about 10:00Z to 13:30Z was skipped and merges had to pause.
`admit` also deferred whenever any CI run on main was in flight, and Home's lane deploy needed main unchanged.

## Done

- The lane picks a source: the newest commit on its history whose own CI run on main succeeded, the released parent
  or a descendant (`private_lane.py select`, reasons `ci_not_green` / `superseded`). Plan, release and Home's deploy all
  use it; a `Private lane source <sha>` job names it for `private_revision.py`.
- `admit` defers only for a Private operations run or a CI run that reached `Observer workload access`.
- Private release: `source` + `require_forward` replace `require_current_main`; the in-lock step runs
  `private_source.py forward` (`PRIVATE_SOURCE_NOT_ON_MAIN` / `PRIVATE_SOURCE_SUPERSEDED`); the entry point gets
  `GITHUB_SHA` = the source.
- Home's lane deploy: Worker release `forward_only` (`control.py prepare --forward`); a Home already on a newer commit
  is `superseded` and left alone.
- Private operations and Private administration select the newest green commit (`private_lane.py source`);
  `release` and `finish-worker` require the forward check. Private pin: `finish_worker` requires the source on main's
  history instead of equal to main's head.

## Next

- Watch the next lane runs on a busy main settle (`PRIVATE_LANE_SETTLED`) with a source older than the run's commit.

Rollback: revert the squash commit.
