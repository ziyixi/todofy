# Home's error-rate items keep the day's numbers and their split

Branch: claude/project-thread-x0dfze
Status: merged
Archived: 2026-12-12

## Done

- Home's error-rate items (a probed tile, a flow stage or a Worker row of the strip, and the inbox item projected from
  them) carry their Workers' numbers of the UTC day so far as metrics: `requests`, `errors`, `error_percent` (from the
  minimum sample on), the errors split by Analytics status into `script_exception`, `client_disconnected` and
  `exceeded_resources`, and the same for their Durable Objects as `do_*` when they have any
  (`dashboard/worker/src/evaluate.ts` `errorRateMetrics`). The item keeps them as its evidence, so the ops agent and
  the scheduled fix run read which kind of error it was, also after 00:00 UTC when the Cloudflare view has moved on to
  the new day.
- The numbers are not part of the condition's signature (attention-state.ts), so they never reopen a harmless or
  closed item; the item is written at each tick while the error rate lasts (one row per tick).
- Test: `dashboard/worker/test/evaluate.test.ts` "keeps an error rate's requests, errors and their split by status as
  the item's metrics" (Worker row with Durable Objects, probed tile, unregistered Worker, other observed items without
  metrics). `dashboard/docs/design.md` §11 says what the evidence holds.

## After release

- The next error-rate item in the inbox shows the metrics in `ops_item_get` (evidence.metrics).
