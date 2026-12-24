# Personal MCP is not released around the assistant's task times

Branch: claude/project-thread-k1q16a
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24
Area: personal-mcp

The owner asked on 2026-12-24 that no rollout of Personal MCP happens from ten minutes before to ten minutes after each
of the assistant's task times, set in a configuration file.

## Done

- `config/deploy.toml` has a `[[busy]]` for Personal MCP. The shared release waits in such a time, and Deploy resume has
  Deploy go on by itself afterwards ([CI/CD](../../ci-cd.md#busy-times)). Every other unit goes ahead, but for Home, which
  follows Personal MCP as always.
- Personal MCP writes the times of its alarms and tasks to its bucket
  ([contract](../../../contracts/busy-times-v1/README.md)), so nobody keeps a second list.
- Tests: windows that overlap or lie close together, both changes of clocks, a list that is missing, wrong or old, a day
  without a gap, the way through for an urgent release, and the waiting job's place outside Deploy's queue.
- An independent review from four angles was worked in: Home's order, the backoff of a release that only waited, a bucket
  that never answers, a write that fails or comes late, gaps too short to come back in, and the room a repair needs.

The live check: [first release that waits](2026-12-24-release-busy-times-live.md).
