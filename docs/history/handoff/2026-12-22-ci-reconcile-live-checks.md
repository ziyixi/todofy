# CI, release records and reconciliation

Branch: none
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: ci, private-lane, dashboard, reconcile, infra
Check: owner: verify a transient read, a sharded run, a no-release pin and a superseded comparison

## Observed on natural runs

- **A pin without a private release.** On 2026-12-21 the pin moved twice and the private lane settled `release=false`
  each time. Home's two releases after that (12:52 and 13:04 UTC) kept the newest released private revision and not the
  pin, and the reconcile after each read the same revision for the account's inventory (`PRIVATE_REVISION_MATCHES_RELEASE`).
- **Sharded private checks.** In two runs of 2026-12-22 the shards' targets added up to the plan's count (73 and 45),
  every shard ran as many as it had planned, each list had its digest, nothing was retried, and no passing job printed a
  private label. A red sharded run kept, of the private checks, only the target index and the sealed failure logs.
- **A newer main under the lock.** Several full comparisons of 2026-12-22 passed over Workers (`reconcile_superseded`)
  and concluded `success`; a later one the same day compared every Worker.
- **Unresolved drift.** `Require resolved infrastructure drift` failed the runs whose plan was `needs_manual`.

## Not seen live, and closed all the same

- A retried GitHub read or tool download prints nothing when the retry succeeds, so no log can show it. The unit tests
  hold the retry, and a downloaded tool is installed only after its checksum passes.
- An owner's `record` that refuses a changed main: the release tests hold it (`RECONCILE_MAIN_CHANGED`). The `resume`
  operation is gone.
