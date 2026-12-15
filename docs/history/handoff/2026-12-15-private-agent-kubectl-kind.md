# Pin the private release agent's kubectl failure kinds

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- Gitlink to the private head whose cluster session names a fixed kind for a failed kubectl command (the API's
  status reason or a known client or network phrase, never the text), which the release agent's codes carry. The
  previous release's agent step reported an unclassified failure of the agent's first cluster call.

## Remaining

None here. The next private release's `PRIVATE_AGENT=` notice carries the kind; later stages are in the private
repository's handoff files.

## Merge order

Private pull request first, then this one.

## Evidence

The private agent, cluster client, type, doc-link and handoff checks pass locally (the cluster OIDC integration test
fails the same way on the private main in this container: its fixture cannot start here).
