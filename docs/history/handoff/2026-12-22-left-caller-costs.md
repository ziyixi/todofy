# Costs of model calls whose caller left

Branch: claude/project-thread-p27af4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- A private call to Model Router ended when its caller stopped waiting, and its cost was never recorded. It now runs on
  for up to 20 seconds after that (`waitUntil`) and records its actual usage if the provider answers in time; else it
  is recorded once at its reserved amount, with usage left unavailable and an error message that says the cost is an
  estimate. The in-flight slot comes back at the same moment instead of at the call's deadline.
- A call the runtime ended before either is booked at its reserved amount by the next private request of the same
  isolate, a minute after the call's deadline. `private-holds.ts` lets each call be booked once, by itself or by that
  request, so a late answer cannot count it again.
- An estimate counts toward the monthly totals but is never evidence that a caller's `per_call_usd` was broken.
- A call whose caller left before it was sent is not sent. A batch whose caller left during its submission is cancelled
  at the provider and keeps its reservation as an estimate, since nobody learned its name.
- `enable_request_signal` in `model-router/wrangler.toml` tells the Worker that a caller left. It is the default from
  compatibility date 2026-11-17: whoever moves the date past that drops the flag, in the runtime harness too.
- The request page says when a cost is the reserved estimate.

## Evidence

- `runtime-left-calls.test.ts` runs a real caller Worker that leaves: its three accounting tests failed on the old code.
  Letting a call be booked twice, or counting an estimate as missing from D1, makes them fail again.
- Not seen locally: the runtime's own 30-second limit, which workerd does not enforce on a developer's machine.

## Checks after the merge

- Model Router's deployed version is the merged commit's or newer.
