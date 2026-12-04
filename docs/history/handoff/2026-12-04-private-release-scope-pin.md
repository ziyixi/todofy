# Pin the private release scope

Branch: claude/project-thread-ahgvcp
Status: merged
Archived: 2026-12-04

## Done

- The `private` gitlink moves from the revision #261 pinned to the merge commit of the private change that declares the routine release
  scope of the Actions cluster identity (security audit S12, step 2 of the owner's "shrink permissions and add
  alerts" plan). It adds the scope's manifests (applied only by an administrator), makes the cluster session report
  its scope (`administrator`, `rehearsal` or `release`), and, once the scope is bound while cluster-admin remains,
  runs every command as a rehearsal user so a missing permission fails exactly as it would after cluster-admin goes.
- Until the scope is applied, releases run as before with scope `administrator`.

## Merge order

- The coordinator gave this pin the private release slot after #256. Its merge releases the private application.

## Evidence

- Branch CI on the pre-merge pin of the same tree: 25 selected private test targets passed (one flaky, passed on
  retry); only the expected "pinned commit on private main" check failed before the private merge.
- An independent trace of every cluster call in the release, check, runtime and migration operations, the session
  setup, the k3s operations and the observer apply found none outside the scope or its admission policy.

## After release

- The `main` run's private release passes, still as `administrator`. Then the private operations workflow runs
  `k3s-plan` and `k3s-apply` with `manifests=private/k3s/release-identity`; the following releases run as
  `rehearsal`. The private follow-up handoff tracks removing cluster-admin.
