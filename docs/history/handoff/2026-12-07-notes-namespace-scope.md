# Pin the private release scope's second application namespace

Branch: claude/project-thread-xh47t6
Status: merged
Archived: 2026-12-07

## Done

- The `private` gitlink moves to the private commit that adds a second application namespace to the routine release
  scope: the administrator-created namespace object (restricted Pod Security), the built-in `admin` role bound there
  for the Actions identity and its rehearsal user, and the matching cutover and release checks.

## Evidence

- The private unit tests for the scope, the cutover and the session pass; this branch's CI gate runs them through
  the pinned source.

## After release

- Dispatch `private-ops.yml` with `operation=k3s-apply` and `manifests=private/k3s/release-identity` (the identity
  still holds cluster-admin), then `k3s-plan` of the same directory shows no change. Sessions then report
  `K3S,SCOPE,REHEARSAL` again, and `k3s-cutover` may run.
