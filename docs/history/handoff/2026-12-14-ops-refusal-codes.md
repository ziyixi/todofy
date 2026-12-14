# Name an ops write's refusal and a failed probe's status code

Branch: claude/project-thread-v5wi3j
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- `ops_item_update` names the field that does not fit the event's kind instead of a bare `invalid_input`:
  `reason_missing`, `reason_not_allowed` (for example a `verified` sent with a reason), `plan_missing` and
  `plan_not_allowed` (`dashboard/worker/src/ops-calls.ts` `agentEventOf`).
- A plan whose runtime options carry parameters their operation does not take, or hours past the rule's bound, is
  refused as `plan_out_of_bounds` (a new guardrail code) by `ops_run`, `ops_item_update`'s escalation and a fix run's
  new plan, where all three answered `invalid_input` before.
- A failed probe's observed item (tile or flow stage) carries the status code it answered as `metrics.http_status`, so
  the item's evidence says what the endpoint answered; a timeout or a network error has none. The endpoint is the
  item's source entry's probe in the registry; evidence stays codes, numbers, times and ids only.

## Remaining

- None.

## Evidence

- Dashboard worker unit suite (49 files, 851 tests) and the runtime views, canary, attention, ops-home and guard suites
  pass locally; `tsc --noEmit` and ESLint clean.
