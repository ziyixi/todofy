# Newsletter through Claude Message Batches

Branch: none
Status: follow-up
Updated: 2026-12-10

Owner decision 2026-12-10: cut Newsletter's API cost with the Batch API (half the token price) and keep every search and
fetch as it is (fewer searches or fetches would lower quality). Model Router's batch contexts landed first (archived as
`docs/history/handoff/2026-12-10-router-message-batches.md`); no caller uses them yet.

## Remaining

1. Live: one synthetic batch context through the owner console (create with `batch`, a turn with web research,
   `awaitTurn` until done) to measure queue time and confirm the half-price usage on the Console's cost page.
2. Newsletter PR: batch mode in `ModelEditor` (create with `batch`, poll `await_turn`, rerun streamed when the batch is
   not done within its patience), the same stage's map items submitted together, and a schedule and research budget
   that still deliver on time.
3. After the Newsletter release: the next runs' real cost, delivery time and published stories against the 12-08..10
   runs (~$1.7-2.2 a run, ~17 min, 5 of 6 published).
