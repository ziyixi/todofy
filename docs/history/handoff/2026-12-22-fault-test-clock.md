# A busy machine no longer fails a fault test

Branch: claude/project-thread-dhdwco
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Why

`timeScale` shortens a service's limits, so that a test of a silent dependency does not wait 25 s. It shortened them for
the healthy dependencies of the same test as well: a local R2 call had 1.1 s, one busy runner missed that, and a Mailsort
test about the Model Router failed over its backup.

## Done

- In a Worker a shortened limit ends early only while every call under way is one the test holds back (`blackhole`,
  `delay`). When it is due, the shim asks the test about the calls it still waits for, over bindings and over HTTP. One
  that will be answered lets the limit go on, at most to its full length.
- In the programs on the VPS the first second of a declared limit stays, as it did in the Worker and in the book
  converter. It was a share of the whole before: 0.15 s for a healthy page beside a silent cluster. Production sets no
  `SERVICE_TIME_SCALE`, so its limits are the declared ones, to the nanosecond.
- `tools/service-kit/testing/test/clock.test.ts` proves both sides on Cloudflare's runtime and on workerd by itself: a
  silent or deliberately slow call ends early, a slow healthy one does not, and no wait is longer than in production. Ten
  of its cases fail with the old rule.
- The status API asks the cluster about one workload after the other within a budget of 12 s, which no test shortens. Its
  test now waits as long as the observer does.

## Checks after the merge

- The Go services run the merged commit's images; nothing else in production changed.
