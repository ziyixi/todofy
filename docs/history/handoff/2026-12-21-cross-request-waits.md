# Requests that wait for another request's promise

Branch: claude/project-thread-p27af4
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

The weekly rules audit asked whether the two remaining places where a Worker shares one request's promise with others can
fail the way the owner sign-in did (#848). workerd ends a request once its caller has gone; its promises then never
settle and its `finally` never runs.

- Model Router's private route kept a queue of admissions and an in-flight count in module scope. It never hung: the
  queue's `catch` skipped a dead promise. It failed in two other ways. A call whose caller stopped waiting never gave
  its slot back, so after two such calls (the callers' limit) the isolate refused every further ordinary call. A call
  cut while it queued let the next one pass before the first was recorded, so two batches could both take the same
  room. `private-holds.ts` replaces both: calls count the ones before them, none waits, and a hold lapses at its call's
  own deadline.
- Mail Hero shares the promise of its derived signing key. It cannot fail: Web Crypto derives in memory, so the promise
  settles before the request that made it can end. Only the comment changed.
- The third place is in the private repository, with its own note there.

No other Worker keeps a promise across requests in either repository; Durable Object fields are not affected.

## Evidence

- `runtime-spend.test.ts` ("Private calls at the same time") drives the real Router in workerd. Against the old code the
  first test never got a slot back in 10 seconds; the cut queue admitted two batches where one fits.
- `//model-router/worker/...` passed locally on 2026-12-21.

## After the merge

Nothing to watch beyond the ordinary release. A call whose caller stops waiting still leaves no cost record
(`contracts/model-budget-v1/README.md`, premises).
