# The Newsletter's hand commands are gone

Branch: claude/project-thread-5y0r81
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `newsletter admin retry-stories`, `newsletter admin send-verification`, the release's own drain steps (`begin`, `freeze`,
  `resume`, `status`), the provider schema smoke and `scripts/evaluate_prompts.py` are deleted with their tests. Nothing in
  either repository called them: Flux replaced the release steps, and the shared exams (`tools/evals`) are where a model or a
  prompt is compared.
- What stays: `newsletter admin status` (read only) and `newsletter admin drain stop`, the Pod's `preStop`. The stop has one
  route, `POST /internal/deployment/drain`; the next process always opens admission again.
- No table and no row changed. The console still shows an old story replay and an old verification send, and the ledger of
  verification sends keeps its migration, because a backup from an older engine can hold it.
- A corrected issue can no longer be sent on a day that already has one. That was only possible by hand, in a stopped
  service.

## Going back

An older engine reopens a gate whose key starts with `stop-`, which is the only key this version writes.

## Checks after the merge

- The Pod changes once and `/healthz` is 200; the console shows the past issues.
- The next daily issue goes out at 06:00 Pacific and the ledger shows one send.
