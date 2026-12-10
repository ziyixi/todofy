# Model Router batches for the private callers

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

Owner decision 2026-12-10: the private batch application gets a larger monthly budget and runs its model calls through
the Batch API (half the token price), and the other private caller's bulk extraction moves to the same route. Mailsort
and Todofy keep normal calls. Batch contexts (Newsletter) keep their content in the Router, so
the private callers, which must leave no content behind, get their own stateless batch interface.

## Done

- `CreateBatch` / `GetBatch` / `CancelBatch` on `modelrouter.inference.v1.ModelService`, only on the private route:
  up to 100 standalone Claude generations under the caller's own entry IDs, one model per batch, object-root output
  schemas, no deadline per entry. Other callers answer `METHOD_NOT_ALLOWED`.
- Spend: each batch reserves its most cost at half price (token estimate plus 500 per entry, output cap) against the
  Anthropic monthly limit and the caller's own stops, on a running request row; the first read after the provider
  ends it settles the row to the real usage and moves the cached month estimate by the difference.
- D1 migration `0007_private_batches.sql` maps batch UUID to the provider's batch ID, caller and entry count (90 days,
  not backed up). Sweep and `model_execution_unknown` use 25 hours for private batches (provider ends a batch within
  24 hours), 7 hours for batch contexts as before.
- The private batch caller's own caps: $30 a month and yield at an account-wide $90 (were $10 and $75).
- Docs: `model-router/docs/design.md` "私有批处理", `docs/backup.md` scope line, `ModelError.reason` comment.
- Mailsort's Worker bundle budget 168 → 172 KiB gzip: the batch messages ride in the inference descriptor every Router
  client carries (167.9 → 168.3 KiB in Linux CI).
- The private gitlink moves to the merged private PR that sends the private batch application's model calls through
  these batches: its gateway forwards CreateBatch, GetBatch and CancelBatch, and its jobs submit their calls
  together, read them until the provider ends the batch and reserve at the batch price.

## After release

1. The Router release on `main` applies migration `0007_private_batches.sql` and serves the batch routes.
2. Then the private application's release operation, so its jobs use the batches; its next scheduled run is the live
   check: the caller's request rows settle at half-price usage and no call falls back.
3. The other private caller's switch is tracked in the private repository's own handoff files.

## Evidence

- Local Bazel 2026-12-10: `//model-router/worker:check` (lint, typecheck, 9 test targets incl. 4 new runtime tests and
  a reservation unit test) passed; `//proto:api_lint_test`, `//proto:lint_test`, `//proto:format_test` passed;
  `bazel run //proto:breaking -- origin/main` reported no breaking change.
