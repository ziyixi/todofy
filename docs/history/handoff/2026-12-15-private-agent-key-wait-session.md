# Pin the private release agent's key wait in a fresh session

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- Gitlink to the private head whose release agent step waits for the agent's key in its own cluster session,
  reads again after a transient failure, and names tunnel and token failures with fixed kinds. The previous release's
  agent step lost its connection while waiting, after a long install session.

## Remaining

None here. The next private release's `PRIVATE_AGENT=` notice says how far the agent got; later stages are in the
private repository's handoff files.

## Merge order

Private pull request first, then this one.

## Evidence

The private agent, cluster client, type, doc-link and handoff checks pass locally (the cluster OIDC integration test
fails the same way on the private main in this container: its fixture cannot start here).
