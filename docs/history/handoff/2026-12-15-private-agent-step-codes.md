# Pin the private release agent's step-named failure codes

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- Gitlink to the private head whose release agent step names where its install stops: the first release with the
  step reported only a generic failure code. `PRIVATE_AGENT=` now reads `AGENT_<step>_<detail>` (a fixed step name
  and a code or a standard exception's type name), which the release workflow's notice already admits.

## Remaining

None here. The next private release's notice names the step; the fix and the later stages are in the private
repository's handoff files.

## Merge order

Private pull request first, then this one.

## Evidence

The private agent, continuous integration and handoff checks pass locally.
