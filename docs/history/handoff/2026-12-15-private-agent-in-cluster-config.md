# Pin the private release agent's own in-cluster configuration

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- Gitlink to the private head whose release agent writes its own kubeconfig for the in-cluster API. kubectl's
  in-cluster detection applies only while every flag keeps its default, so the agent's first call, which sets a
  request timeout, never reached the cluster.

## Remaining

None here. The next private release's `PRIVATE_AGENT=` notice says how far the agent got; later stages are in the
private repository's handoff files.

## Merge order

Private pull request first, then this one.

## Evidence

The image's own kubectl, run locally against a synthetic TLS API, fails with the timeout flag and no written
configuration, and answers with it. The private cluster client, agent, type, doc-link and handoff checks pass
locally (the cluster OIDC integration test fails the same way on the private main in this container).
