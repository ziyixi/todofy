# Pin private submodule: deterministic insights Go port

Branch: wave4b-pin-private-insights
Status: merged
Archived: 2026-12-14

## Summary
- Updated the `private` gitlink to include the private submodule commit that ports deterministic analytics and signpost evaluation to the bundled Go binary (details and verification live in the private repository handoff).

## Verification
- Verified locally via Bazel test suites before merging the private PR.
- Parent branch `CI gate` + private lane verification required before merge.
