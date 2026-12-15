# Pin the private half's inert pulling release agent

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- The private half adds an in-cluster release agent (loop, image, manifests and its cluster bindings). Nothing
  installs it yet and it has no handler, so private releases are unchanged. Its follow-up and stages are in the
  private repository's handoff files.
- Public half: `python_scm_base` in `MODULE.bazel` (the pinned Python image with git and an SSH client, which the
  private image builds on; `docs/dependency-upgrades.md` moves it with `python_base`), and `//tools/hpke-tool` public
  so the private image can carry the binary. The visibility ledger rises by that one label, the case the rule allows
  for labels the private repository references.

## Remaining

None here. The private half merges on `PRIVATE_MERGE_READY`; this branch pins its head.

## Merge order

Private pull request first, then this one.

## Evidence

The private unit, manifest and type checks pass locally under Bazel; the private image builds for amd64.
