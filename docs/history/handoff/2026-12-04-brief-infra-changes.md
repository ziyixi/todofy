# The ops brief lists CI and infrastructure merges

Branch: claude/brief-infra-changes-1796377417
Status: merged
Archived: 2026-12-04

## Done

- Home reads, one watched path a tick and each every two hours, the commits on `main` of the last eight days that
  changed `.github/workflows`, `.github/actions`, `infra` or `platform/k3s`, with the existing read-only Actions token
  (`dashboard/worker/src/infra-changes.ts`, design §4.2). It keeps only SHA, commit time, PR number and areas.
- The brief has a new optional `infra_changes` field (status, entries, omitted, truncated). It is information only:
  no digest item, no speak reason; a full read whose window holds a merge reports, a light read never does.
- No change to `Speak.reasons` or to the private ops policy, so the wire profile check passes without a reviewed rule.
- `ops_brief`'s tool description and the personal-cloud skill (report step 6) say how to report the list.

## Remaining

- None in this branch. It releases Home and the remote MCP Worker; no private release.

## Merge order

Independent of other branches.

## Evidence

- Local: `infra-changes` (11) and `items-brief` unit tests, the runtime digest suite (10), tsc and eslint pass;
  `buf lint`, `buf format`, `buf breaking` and `profile_breaking.py` against `origin/main` pass.
- Pull request CI green, including every Bazel shard and the private checks (the first run caught the missing Bazel
  target for the new module).

## After release

- After Home's next ticks, a full `ops_brief` shows `infra_changes.status: ok` and lists the week's CI and infrastructure
  merges with their PR numbers.
- The owner saves the updated personal-cloud skill (the account copy is separate from the repository's).
