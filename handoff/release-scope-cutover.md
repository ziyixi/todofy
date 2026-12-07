# Add the private cluster cutover operation

Branch: claude/project-thread-ahgvcp
Status: in-progress
Updated: 2026-12-07

## Done

- `private-ops.yml` offers `k3s-cutover`, and `private-release.yml` runs it like the other cluster operations
  (no Bazel, Node or OpenTofu setup). The private side removes the Actions cluster identity's cluster-admin binding
  after checking that its routine release scope holds it (security audit S12, last step of the owner's "shrink
  permissions and add alerts" plan).
- The `private` gitlink moves to the private commit that adds the operation.

## Evidence

- Since 2026-12-04 every private release, the platform release's observer grant, `k3s-check` and `k3s-plan` ran in
  the rehearsal scope (`PRIVATE_DIAGNOSTIC=K3S,SCOPE,REHEARSAL`) and passed: 26 runs, no permission failure.

## After merge

- Dispatch `private-ops.yml` with `operation=k3s-cutover`; its log shows `K3S,SCOPE,RELEASE` and
  `PRIVATE_OPERATION_COMPLETE`. The next `k3s-check` and release then report `K3S,SCOPE,RELEASE`.
