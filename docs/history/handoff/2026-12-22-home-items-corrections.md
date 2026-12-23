# Four corrections to Home's items

Branch: claude/project-thread-qd3ply
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- **Home approved what only the owner may.** `autoApprove` (`dashboard/worker/src/guardrails/gate-round.ts`) looked at the
  plan, the security class, the guarded paths and the scope, but never at what the item's rule asks for. So an item whose
  rule leaves it to the owner (`plan: owner_only`: spending, credentials, host, quotas) was approved by Home as soon as a
  round wrote a code change for it, against the wording of the item machine and of the fix runs' prompt. `ownerOnly`
  (`ops-policy.ts`) keeps such items with the owner; a fix run may still explain them.
- **A reopened item kept its old plan** unless another job had failed. A reopen is a new episode: its plan goes with its
  verdict and its approval, and the reopen event's `joined` flag, which decided that, is deleted.
- **Fleet passed on only `error`** for a failed job whose own record says why. `workload_job_failed` now also carries
  `reason_<code>` with how many failed jobs recorded that code; the jobs' names stay as they were, because rules match
  them. The names come first within the 12 metrics of a signal.
- **The Router's cap warning did not name the caller.** `caller_spend_limit` keeps `count` and adds `caller_<caller>` with
  the percentage of its cap used.
- Home's item page shows both in words.

## Remaining

None.

## Evidence

One item is known to have been approved by Home against its rule: the Router's `caller_spend_limit` on 2026-12-22. Its
plan asked for exactly the third correction and changed no limit; no fix run merged anything for it.

Tests: `guardrails-round-cases.ts` (an owner-only rule's code change stays with the owner, on the escalation and at a fix
run's list), `items-machine.test.ts` (every reopen drops the plan), `failed-jobs.test.ts` (reasons beside unchanged
names), `spend.test.ts` (the callers with their shares), `ItemsView.test.tsx` (both in words).

## After the release

The next failed job on the framework shows 任务记下的原因 on its item's page.
