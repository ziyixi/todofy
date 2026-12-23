# Books backup fixture clocks

Branch: codex/books-fault-time
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: books

## Done

- The Books fault suite advances to noon UTC before filling the synthetic shelf. The shared scenario still advances by a day, refuses the first manifest, drops the second reply and advances one minute for each retry. Both retries now fall inside the original 07:29 job's 24-hour window.
- In the isolated runtime fixture, asking for a backup after filling the shelf advances the test Worker clock and its alarms by one minute. The empty shelf's completed slot is left intact. The next request has a distinct minute.
- Production scheduling, timeouts, retry behavior, shared helpers and all original assertions are unchanged.

## Evidence

- On the branch base, `bazel test --nocache_test_results --test_env=SERVICE_TEST_TIME=07:27 //books/faults:fault_test_vps` logged the injected finish error and timeout, then `job_too_late` at the second minute. The replacement job succeeded but the original no-failure assertion correctly failed.
- `SERVICE_TEST_TIME` sets the service fault fixtures only. The separate Miniflare runtime suite does not read that variable. A temporary offset for its test Worker and alarms started it at 07:29 UTC. The empty shelf had completed that minute, so `owe` returned the finished slot and the original copy check timed out. Advancing the fixture one minute passed the same check. The three backup and restore cases also passed with a temporary 07:28:21 start. The temporary offsets and diagnostic output were removed.
- Both Books fault suites passed all 27 cases each at 07:27, 07:28 and 07:29 UTC with test-result caching disabled. The complete `//books:check` at 07:27 passed 19 of 20 targets. A separate oversize upload in `pages.test.ts` saw a client write fail with EPIPE. The original three backup tests had passed. A fresh standalone `//books/worker/test:runtime_test` passed all 49 cases. The upload race needs its own change.

## Merge order

- Independent of reader changes.

## After release

- Test and documentation changes only. No production action is required.
