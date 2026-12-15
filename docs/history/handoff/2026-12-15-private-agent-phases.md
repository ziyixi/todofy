# Give a private release the ledger key for the pulling agent's documents

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- The private half: a private application switched to the in-cluster release agent is released by phase documents
  that the release publishes and waits for; the first application's code is in, switched off.
- Public half: `private-release.yml` gives the release step the private ledger write key for the release operation
  only (the private entry point drops it for every other operation and for every application the agent does not
  apply; failure logs redact it by name). `docs/ci-cd.md` says so.
- Gitlink to the private head that holds it.

## Remaining

None here. The switch and its checks are in the private repository's handoff files; they wait for the private
ledger key.

## Merge order

Private pull request first, then this one.

## Evidence

`test_private_release_workflow` covers the key's two holders; the private unit, type and handoff checks pass locally.
