# Daily fresh-account drill

Branch: claude/project-thread-x003io
Status: in progress
Updated: 2026-12-10

## Done

- `tools/cloud-bootstrap/fresh_drill.py`: renders the bootstrap's own files, plans the committed HCL from empty state
  under `fresh-drill/terraform.tfstate` (absent before and after, never written), and accepts only creates.
- `Personal cloud reconcile` runs it in the Infrastructure job after the comparison (daily, after CI, on check/repair).
- `infra_state.state_key` accepts the drill key; the other commands keep their production-only choices.

## Remaining

- After merge: dispatch `check` and read the step's `fresh_drill` line (`status ok`, `creates` count).

## Evidence

- `//tools/cloud-bootstrap/tests:test_fresh_drill` (creates pass; import, update, no-op, empty, outside types, an
  existing or written drill key and a failed plan each fail with a code); infra, cloud-config and workflow tests pass.
