# Converge the VPS runtime toward a declared intent

Branch: claude/project-thread-p818xu
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Why

On 2026-12-12 a Newsletter writer turn on the Codex gateway never answered; the node timeout cut it and the editor's
Close timed out. The step's activity stayed `uncertain`, which only a new Newsletter process settles, so the next VPS
release waited 10 min on the drain and was held, with the daily trigger suspended, until a person restarted Newsletter
and resumed the release. The owner asked for declared desired state that the system converges to by itself instead.

## Done

- `platform/intent.toml` declares the runtime's intent; the platform image bakes it beside the package and
  `deployment/intent.py` refuses any other shape. The controller continues a held or failed release by itself after
  `release.retry_seconds` (same ledger resume, its own UUIDv5 continuation), and when a drain sees only leftover
  activity for `drain.stale_seconds` it restarts the declared Deployments (Codex gateway, then Newsletter) through
  `Kube.restart` (one Pod template annotation, own apply manager, closed list), then keeps draining. Running work is
  never restarted. Platform deployment README "Convergence"; tests `deployment_test_convergence`, Kube and router tests.
- `tools/vps-release`: a held release is observed on within the budget (its code is the failure only if still stopped at
  the end), and a create that finds an earlier release holding the slot waits and asks again.
- Newsletter: a Close that fails with an ordinary error leaves the context open; the activity ends as `closing` and
  `retry_closes` repeats the idempotent Close every 60 s until the Router confirms (`newsletter/docs/deployment-drain.md`).
- Codex gateway: Close waits at most 10 s for a cancelled turn, then cleanup stops the Codex process.

## Remaining

None on this branch; the follow-up `handoff/vps-convergence-acceptance.md` holds the live checks.
