# Pin private submodule: deterministic Go core cutover

Branch: wave3a-pin-private-derivation-cutover
Status: merged
Archived: 2026-12-14

## Summary
- Updated the `private` gitlink to include the private submodule commit that cuts over deterministic processing to the bundled Go binary and removes the superseded legacy implementation (details and verification live in the private repository handoff).

## Verification
- Verified locally via Bazel test suites before merging the private PR.
- Parent branch `CI gate` + private lane verification required before merge.
