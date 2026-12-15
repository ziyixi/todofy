# Pin the private release agent's session fix

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- Gitlink to the private head whose release agent step opens its release session on the parent's checkout. The
  previous release's step-named code showed every install stopping there.

## Remaining

None here. The next private release's `PRIVATE_AGENT=` notice says whether the agent installs; later stages are in
the private repository's handoff files.

## Merge order

Private pull request first, then this one.

## Evidence

The private agent, type and handoff checks pass locally.
