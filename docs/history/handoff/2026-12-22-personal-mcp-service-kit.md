# Personal MCP is built with the service kit, and waits only so long for what it calls

Branch: claude/project-thread-pqdzgf
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Personal MCP's build files are the service kit's macros, about 1500 lines fewer. Its TypeScript now extends the shared
  Worker configuration, so browser and Node types no longer reach the Worker's code. The bundle has the size guard the
  other Workers have. `worker_deploy(steps)` names the scripts a release runs besides the deploy wrapper.
- `personal-mcp/worker/src/dependencies.ts` limits every call of a binding: 30 seconds, 60 for Home's operations and for
  the tools an app declares. `personal-mcp/app.toml` declares the same limits, and a unit test compares the two.
- `personal-mcp/faults/` runs the production bundle while an app, the backup bucket or Storage never answers. Without the
  limits three of the four tests fail: one silent app held a tool's call without end, and a silent event source or
  backup bucket held the object's alarm, and with it every delivery, check and backup.
- The catalog's declaration check leaves out the bindings the catalog writes itself (`ASSISTANT_<APP>`).

## Checks after the merge

- Personal MCP runs the merged commit or a newer one, and Home shows no drift for it.
- `connection_status` answers from a connected assistant, and the next daily backup and its second copy are recorded.
