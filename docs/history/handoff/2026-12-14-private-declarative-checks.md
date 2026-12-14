# Update private submodule pin for declarative rule checks

Branch: wave2a-declarative-checks
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done
- Advanced the `private` submodule pin to the merged private `main` commit that moves automated rule evaluation to a schema-validated declarative JSON rule file with matching Python and Go evaluators and tightens the automated review loop scope to the JSON rule file only (details tracked in the private repository's archived handoff).

## Remaining
- Wait for branch `CI gate` on this parent pin PR and squash-merge to public `main`.

## Merge order
1. Squash-merged the private repository PR into private `main` after all parent branch CI test shards passed.
2. Rebased this parent pin PR onto `main`, advanced the `private` gitlink to the private merge commit, archived this handoff, and squash-merged after branch `CI gate` passed.

## Evidence
- Parent branch CI verified all private test shards (shards 0/1/2 including rollback drill) and `Bazel (python)` before the private PR merged; branch `CI gate` re-verifies the merged private `main` pin here.

## After release
- Confirm same-SHA `CI and deploy`, `Private lane`, and `Personal cloud reconcile` succeed on `main`.
