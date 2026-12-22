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
- pnpm 13 will not read `peerDependencyRules`: the three ESLint 10 exceptions are now `:peer` overrides, which change the
  declared peer range and install nothing else.
- Renovate: the TypeScript group waits for the weekly run (rules_ts refuses a version it does not list), and infra's
  provider lock left the lock file maintenance, whose shared branch waited for approval because of it.

## What the new date turns on

- `enable_request_signal`: an incoming request's signal now fires when the client leaves. The code that hands it on only
  does so for reads. Model Router had the flag already; the date replaces it.
- `pipe_to_backward_propagation`: a pipe into a JavaScript stream now rejects and cancels its source when the sink fails.
  The pipes in the Workers end in a fixed-length stream or already handle the rejection.
- `cache_option_preserves_cache_control`: no Worker sets `cache` on an outbound fetch.
- `new_module_registry`, `temporal`, `durable_object_io_tasks_prevent_eviction`, `spec_compliant_dispatch_exceptions`,
  `nodejs_process_version_24`: covered by the runtime tests, which run on the new date.

## Verification

- Local: the workerd, CPU and config tests of every public Worker. The new workerd takes about half a millisecond longer
  for an isolate's first request (measured on the same machine, same code, old and new), so the two tightest first-request
  bounds are close on a slow machine; the CPU shard passes on GitHub's runners, and no bound was changed.
- CI: `CI gate`.

## After the merge

- It merges last and alone. The canary Worker releases first, then the others; each release's own probes have to pass. The
  first failure is undone by reverting this commit.
