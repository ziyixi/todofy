# Show the private cluster session's scope in public diagnostics

Branch: claude/cluster-scope-diagnostics-179637646326281
Status: merged
Archived: 2026-12-04

## Done

- `tools/bazel/ci/private_diagnostics.py` projects the private cluster session's scope as
  `PRIVATE_DIAGNOSTIC=K3S,SCOPE,<ADMINISTRATOR|REHEARSAL|RELEASE>` and each failed cluster command as
  `PRIVATE_DIAGNOSTIC=K3S,FAILURE,<OPERATION>_<REASON>`, from fixed word lists only. Unknown values project nothing.
- [CI/CD](../../ci-cd.md#private-checks) lists the new codes.

## Merge order

Independent of other open work and not a release input: it changes no gitlink and selects no publication. It is
useful once the pinned private revision reports its scope.

## Evidence

- Local: `test_private_diagnostics` passes, including scope and failure projection, rejection of unknown or
  free-text values, and de-duplication.

## After release

- The first private release on a revision that reports its scope prints one `PRIVATE_DIAGNOSTIC=K3S,SCOPE,...`
  notice; a rehearsal run that needs a permission outside the release scope also prints `K3S,FAILURE,..._PERMISSION`.
