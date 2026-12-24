# workerd CPU checks

Worker CPU tests import [`workerd-cpu.mts`](workerd-cpu.mts) as test tooling. It is absent from application bundles;
Bazel selects the CPU checks that declare it. Its fake-inspector unit checks run with:

```sh
bazel test //tools/workerd-cpu:check
```

App CPU tests use their own declared `cpu` targets, tagged `exclusive` and `external`: they run alone and Bazel never
serves a cached result for them. Their bounds remain in the original test files. The meter estimates workerd isolate CPU through DevTools sampling; it is not Cloudflare's
production CPU meter. Storage and outbound I/O outside the isolate do not count as isolate CPU.

## Measurement

A session runs in three fresh isolates, one after another, with an OS-assigned inspector port. Each request records
its first run and subsequent warm runs. After all measured paths, a deterministic workload calibrates the same
isolate against the 4.8 ms reference warm median from an Apple M1 Max. Calibrating afterwards preserves real first-run
behavior. A result is divided by its isolate's speed factor, never below one; bounds use the median of three scaled
isolates, in reference milliseconds.

Sampling uses 100 µs intervals and caps one sample at four intervals, so a descheduled sampling thread cannot count a
long gap as application CPU. A calibration with wall/profile CPU ratio above 1.2 is disturbed, and its isolate is
replaced. Inspector timeouts also permit a replacement, within the same three-extra-isolate limit; when fewer than three
undisturbed isolates finish, all finished ones count. Other errors fail immediately. Every inspector call times out
after 30 seconds; fewer than three completed isolates fails with named timeouts. Median speed above five fails instead
of scaling away a regression. The overall test allowance is 300 seconds.

Tests compare a scaled number with its bound through `assertBelow(name, value, bound)`, which first appends
`{"name", "value", "bound", "unit"}` to `bounds.jsonl` in the test's undeclared outputs. After a CI group, `run.py`
prints every number that an executed test recorded as `TEST_BOUND <label> <share>% <value>/<bound> ...`, and
`TEST_BOUND_NEAR` from 90% of the bound, so the weekly [CI health](../../docs/ci-health.md) run sees a number creep
towards its bound before it fails a run. A new bound in an app's CPU test uses `assertBelow`, not a bare comparison.

## Changing the workload or bounds

Changing the calibration workload or workerd version requires measuring its reference again; the unit test pins the
calibration output size.

A bound is there to catch code that became slower, not to stand for a platform limit: on Workers Paid an invocation may
take 30 s of CPU. Set it from the `TEST_BOUND` lines of the last CI runs. A first run gets about twice the slowest reading,
because unchanged code reads up to one and a half times its usual first run on a slow runner. A warm median varies less, so
its bound stays below the usual reading plus 5 ms, and an injected 5 ms still fails there. Three isolates reduce cold-run outliers but do not remove every machine-specific cold/warm
difference, so those assertions keep their measured headroom.

Historical per-run timings and rejected calibration experiments remain in Git history; current changes require fresh
measurements rather than treating those old timings as acceptance.
