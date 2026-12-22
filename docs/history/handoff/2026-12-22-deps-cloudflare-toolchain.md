Branch: claude/deps-cloudflare-20261221
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: platform

## Done

- wrangler 4.176.0 with the workerd (1.20261216.1), Miniflare (5.20261216.0) and Workers types (5.20261216.1) it is
  released with; esbuild stays at 0.28.2, the version wrangler pins.
- Every Worker, its test config and its runtime test harness moved to compatibility date 2026-12-16. The private Workers
  keep their date on the new workerd; their own private pull request moves it and rides a later private pin.
- Links uses the runtime's URL class once while its isolate starts. Since workerd 1.20261216 that class is JavaScript,
  compiled at its first use, which added about 0.5 ms to an isolate's first redirect.

## What the new date turns on

- `enable_request_signal`: an incoming request's signal now fires when the client leaves. The code that hands it on only
  does so for reads. Model Router had the flag already; the date replaces it.
- `pipe_to_backward_propagation`: a pipe into a JavaScript stream now rejects and cancels its source when the sink fails.
  The pipes in the Workers end in a fixed-length stream or already handle the rejection.
- `cache_option_preserves_cache_control`: no Worker sets `cache` on an outbound fetch.
- `new_module_registry`, `temporal`, `durable_object_io_tasks_prevent_eviction`, `spec_compliant_dispatch_exceptions`,
  `nodejs_process_version_24`: covered by the runtime tests, which run on the new date.

## Verification

- Links' first redirect, 40 fresh isolates each on one machine, in the CPU test's reference milliseconds: 1.97 on the old
  workerd, 2.56 on the new one, 1.98 on the new one with the change above. It depends on the workerd build, not on the
  compatibility date. No bound was changed.
- Local: the lock, configuration, Links and Model Router tests.
- CI: `CI gate`.

## After the merge

- It merges alone. The canary Worker releases first, then the others; each release's own probes have to pass. The
  first failure is undone by reverting this commit.
