# Pin the private release scope

Branch: claude/project-thread-ahgvcp
Status: in-progress
Updated: 2026-12-04

## Done

- The `private` gitlink moves from the revision #261 pinned to the private change that declares the routine release
  scope of the Actions cluster identity (security audit S12, step 2 of the owner's "shrink permissions and add
  alerts" plan). It adds the scope's manifests (applied only by an administrator), makes the cluster session report
  its scope (`administrator`, `rehearsal` or `release`), and, once the scope is bound while cluster-admin remains,
  runs every command as a rehearsal user so a missing permission fails exactly as it would after cluster-admin goes.
- Until the scope is applied, releases run as before with scope `administrator`.

## Remaining

- Pin the private merge commit once the private PR merges (the branch pin's "pinned commit on private main" check
  fails until then), then archive this file.
