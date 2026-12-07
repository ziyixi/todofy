# Add the private cluster cutover operation

Branch: claude/project-thread-ahgvcp
Status: merged
Archived: 2026-12-07

## Done

- `private-ops.yml` offers `k3s-cutover`, and `private-release.yml` runs it like the other cluster operations
  (no Bazel, Node or OpenTofu setup). The private side removes the Actions cluster identity's cluster-admin binding
  after checking that its routine release scope holds it (security audit S12, last step of the owner's "shrink
  permissions and add alerts" plan).
- `private-release.yml` shows the cutover's one irreversible step as `PRIVATE_K3S_CUTOVER_BINDING_REMOVED` when the
  private log has its fixed line, also when a later check fails, so a failed run says whether the binding is gone.
- The `private` gitlink moves to the private merge commit that adds the operation (private PR #175). Before its
  only write, that operation also requires the live scope to match its checked manifests and no other grant of the
  identity, and the delete names the checked object version.

## Evidence

- Since 2026-12-04 every private release, the platform release's observer grant, `k3s-check` and `k3s-plan` ran in
  the rehearsal scope (`PRIVATE_DIAGNOSTIC=K3S,SCOPE,REHEARSAL`) and passed: 26 runs, no permission failure.
- Workflow tests: the removal notice shows only for the cutover and only for the exact fixed line, with or without
  a later failure.
- A pre-merge review of the operation found no defect; its hardening suggestions are in the pinned commit.

## After merge

- Dispatch `private-ops.yml` with `operation=k3s-cutover`; its log shows `PRIVATE_K3S_CUTOVER_BINDING_REMOVED`,
  `K3S,SCOPE,RELEASE` and `PRIVATE_OPERATION_COMPLETE`. The next `k3s-check` and release then report
  `K3S,SCOPE,RELEASE`.
