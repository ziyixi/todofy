# Rehearse a rebuild on a new account and keep it green

Branch: claude/project-thread-2pzb61
Status: merged
Archived: 2026-12-11

## Done

- Rehearsed docs/rebuild.md steps 2 to 4 offline for a synthetic account: the example private input through
  `prepare` and `check`, the bootstrap HCL planned from empty state with a local backend (63 creates), that plan
  "applied" with made-up ids and exported as `cloud` exports it, the VPS private file read by the installer's own
  reader, then every test whose inputs changed.
- Found and fixed: the example private input still named a retired Worker secret (`prepare` refused it); two Workers
  added after bootstrap was written got no owner identity; Home's account inventory crashed while no Durable Object
  namespace is recorded (between `cloud` and `finalize`) and neither `cloud` nor `finalize` regenerated it; `cloud`'s
  export ran the configuration writer with the catalogue's files only, which removed every secret manifest as stale;
  seven Durable Object rows of Home's registry had no first-deploy note; several tests named the current account's
  values, and the regeneration check required the legacy application's id on an account that has none.
- `cloud` now records every machine identity's service token in the private file and fills Home's platform
  operations token and Personal MCP's accepted operations token id into their Worker secrets (a new account's replace
  earlier values; an adopted account keeps configured ones); Home's operations bearer is seeded from the VPS private
  input, never a second value.
- `tools/cloud-bootstrap/account_drill.py` (Bazel `//tools/cloud-bootstrap:account_drill`) and the workflow
  `account-drill.yml` keep this running: on rebuild-path pushes, weekly and on demand; Home reports a failed run on
  main (`actions_account_drill_failed`). The drill also fails when regeneration deletes a tracked file or leaves an
  old-account identity outside the reviewed exceptions.

## Remaining

- What stays outside the code on a real move (keys from the offline copy, steps on a new host, private applications,
  account-independent repository secrets, cross-account web steps) is tracked in the private notes.

## Evidence

- Local: before the fixes, 14 of the 120 tests that depend on config/ failed on the synthetic account; after them the
  drill passes locally (`status: ok`, 63 creates, 16 audiences, 5 databases, 24 changed files), and its
  regeneration step passed on GitHub on the branch's first run; the branch's last run is the merge evidence.
- The first full run on GitHub also ran every test the regenerated files reach (305): one failed, the stylesheet
  check on Fleet's workload table rule that main already carried; the branch writes that rule so the check holds.
