# No service listens on the host

Branch: claude/project-thread-2i38zi
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The admission policy lists no host port any more: `hostPorts` is empty and `RETIRING` with it. The Newsletter engine
  (8765) and the platform's runtime daemon (18765) are reached inside the cluster on `main`.
- The clean-host drill's delivery phase changes the allowlist of claims, since the one of ports has nothing to take out.
- The holds that kept the Newsletter, its gateway, its console, Todofy and the Model Router until the edition of
  December 22 was out have expired and are gone from `config/deploy.toml`.

## After the merge

An installed host keeps the policy it was installed with, so nothing changes there. The next clean-host drill applies the
new one on a real node.
