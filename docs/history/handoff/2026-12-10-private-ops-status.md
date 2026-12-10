# Pin the private notes app's ops-v1 status answer

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- Pins the private submodule: the private notes application's status probe answers with a contracts/ops-v1
  `OpsStatus`, and its catalogue entry marks that probe's body `ops_v1`, so Home (since the change that reads such a
  body, archived in `2026-12-10-probe-ops-status.md`) raises its signals as items and shows it in the backup overview.
  Details and checks are in the private handoff.

## Evidence

- The private gateway and catalogue tests pass at the pinned commit; the private catalogue still fits its parts.

## Next

- After the private release: Home's backup overview has a row for the private notes application, and its signals
  appear as items when raised.
