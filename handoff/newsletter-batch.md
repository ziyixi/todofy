# Newsletter through Claude Message Batches

Branch: claude/project-thread-m1hsgw
Status: in-progress
Updated: 2026-12-10

Owner decision 2026-12-10: cut Newsletter's API cost with the Batch API (half the token price) and keep every search and
fetch as it is (fewer searches or fetches would lower quality). The Router change lands first; Newsletter moves to it
in a second PR once batch latency was measured live.

## Done on this branch (Router PR)

- `modelrouter.inference.v1`: `CreateConversationRequest.batch` (Claude only, lifetime up to 6 hours),
  `Generation.pending`, `AwaitTurn` on `conversations/*:awaitTurn`; console `RequestRecord.batch`.
- Router: a batch context's `Generate` registers the request, submits a one-request Message Batch and answers pending;
  `AwaitTurn` checks the batch at most once per 10 seconds per context, continues `pause_turn` and a refused
  constrained first turn in new batches, and returns the same `Generation` as a streamed turn (readable again until the
  next turn). Close and expiry cancel a running batch and keep the record (`cancelled` / `MODEL_TIMEOUT`). Batch usage
  is priced at half the token rates; the search fee stays whole. Maintenance and `pause_background_callers` let
  `AwaitTurn` through; the daily sweep and `model_execution_unknown` give batch rows 7 hours.
- Python client `await_turn`; design doc section "Batch context".
- Local checks: Router tsc, eslint and vitest (237 tests, incl. workerd runtime tests for submit, await, re-read,
  close-cancel and expiry); buf lint/format and api-linter on the changed protos; Python client unit tests.

## Remaining

1. Merge the Router PR after CI; check the Router release and the same-SHA reconcile.
2. Live: one synthetic batch context through the owner console (create with `batch`, a turn with web research,
   `awaitTurn` until done) to measure queue time and confirm the half-price usage on the Console's cost page.
3. Newsletter PR: batch mode in `ModelEditor` (create with `batch`, poll `await_turn`, fall back to a streamed context
   when the batch is not done within its patience), the same stage's map items submitted together, and a schedule and
   research budget that still deliver on time.
4. After the Newsletter release: the next runs' real cost, delivery time and published stories against the 12-08..10
   runs (~$1.7-2.2 a run, ~17 min, 5 of 6 published).
