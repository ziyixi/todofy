# Pin private submodule: single-secret release RBAC and tunnel token sync

Branch: wave3b-pin-private-k3s-rbac
Status: merged
Archived: 2026-12-14

## Summary
- Updated the `private` gitlink to include the private submodule commit adding a single-secret `Role`/`RoleBinding` (`resourceNames: [platform-services-tunnel]`) in `personal-cloud` and the bounded `k3s-sync-services-tunnel` operation (details and verification live in the private repository handoff).

## Verification
- Verified locally via Bazel test suites before merging the private PR.
- Parent branch `CI gate` + private lane verification required before merge.
