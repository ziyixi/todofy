# Pin the private release agent's session retry

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- Gitlink to the private head whose release agent step opens its release session again after a transient failure
  and whose cluster session names the kind of a failed Actions token request. The previous release's agent step
  stopped once on that request.

## Remaining

None here. The next private release's `PRIVATE_AGENT=` notice says whether the agent installs; later stages are in
the private repository's handoff files.

## Merge order

Private pull request first, then this one.

## Evidence

The private agent, cluster client, type and handoff checks pass locally (the cluster OIDC integration test fails
the same way on the private main in this container: its fixture cannot start here).
