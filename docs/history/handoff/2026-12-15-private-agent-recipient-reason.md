# Pin the private release agent's missing-key reason

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- Gitlink to the private head whose release agent step, when the agent makes no key in time, names why from the
  agent's own fixed-code log or its container state. The previous release's agent step got through install and
  rollout and then stopped there without a reason.

## Remaining

None here. The next private release's `PRIVATE_AGENT=` notice carries the reason; later stages are in the private
repository's handoff files.

## Merge order

Private pull request first, then this one.

## Evidence

The private agent, type, doc-link and handoff checks pass locally.
