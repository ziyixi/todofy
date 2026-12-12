# Retry unconfirmed model context closes instead of holding releases

Branch: claude/project-thread-p818xu
Status: in-progress
Updated: 2026-12-12

## Why

On 2026-12-12 a Newsletter writer turn on the Codex gateway never answered; the node timeout cut it and the editor's
Close timed out after 30 s. The editor marked the step's activity `uncertain`, which only a process restart clears, so
the next VPS release (the change archived as `docs/history/handoff/2026-12-12-newsletter-codex-effort-budgets.md`)
waited 10 min on the drain and was held (`RELEASE_HELD`), with the daily trigger suspended, until someone restarts the
Newsletter Deployment by hand.

## Done on this branch

- Newsletter: a Close that fails with an ordinary error (timeout, Router error) leaves the context open and no longer
  marks the activity `uncertain`. When the activity ends with an open context it becomes `closing`: still in flight
  (freeze refuses), and `DeploymentDrain.retry_closes` (started by the lifecycle in live mode) repeats the idempotent
  Close every 60 s, 30 s per attempt, then deletes the activity once the Router confirms. A context lives at most 840
  s, so confirmation always comes. Startup recovery deletes `closing` activities whose contexts it confirmed (their
  local work had ended), instead of counting them as `interrupted`. A cancelled Close still marks `uncertain`.
  `newsletter/docs/deployment-drain.md` and the platform deployment README say so; tests in
  `newsletter/tests/test_deployment_drain.py`.
- Codex gateway: Close cancels the running turn and waits at most `CANCEL_GRACE_SECONDS` (10 s) for it before cleanup
  stops the Codex process, so a turn stuck in the SDK's worker-thread read no longer holds Close until the context's
  lifetime ends. Test `test_close_returns_when_a_turn_ignores_cancellation`.

## Remaining

- Merge after the held release of 6e12b7a4 is resumed and finished (a new VPS release cannot start while it is held).
- After release: no `closing` activity lingers (`/api/v1/overview` service `inflight_count` 0 outside runs).
