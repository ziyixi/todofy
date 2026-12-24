# Personal MCP is not released around the assistant's task times

Branch: claude/project-thread-k1q16a
Status: active
Updated: 2026-12-24
Area: personal-mcp, deploy

The owner asked on 2026-12-24 that no rollout of Personal MCP happens from ten minutes before to ten minutes after each
of the assistant's task times, set in a configuration file.

## Done

- `config/deploy.toml` has a `[[busy]]` for Personal MCP; the shared release waits in such a time and Deploy goes on by
  itself afterwards ([CI/CD](../docs/ci-cd.md#busy-times)).
- Personal MCP writes the times of the assistant's alarms to its bucket ([contract](../contracts/busy-times-v1/README.md)).

## Remaining

1. Green `CI gate`, then merge with `tools/bazel/ci/merge_ready.py`.
2. After the release: any `schedule_*` call of the main connection writes the first `busy-times.json`. Until then a
   release warns `RELEASE_BUSY_TIMES_UNREADABLE personal-mcp PROVIDER_HTTP_404` and goes on.
3. See one real release wait and go on: dispatch CI with `app=personal-mcp` so that Deploy reaches the release in a busy
   time. Expect `RELEASE_WAITS` in its preflight, a run of Deploy resume, and the release after the time is over.
