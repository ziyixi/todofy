# One memory instead of two

Branch: claude/project-thread-vsmugq
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

- The agreements that Personal MCP kept were saved into the memory with `memory_save` and compared one by one. Then the
  second place went: the four agreement tools, their part of `assistant.records.v1` and of Home's API, and Home's page for
  them. A scheduled run is handed the memory's list alone.
- The newsletter's context reads the memories marked for the newsletter and those that silence reminders, over the binding
  the memory tools use. Its wire form stays version 1, so the engine did not change. Of a memory that is not marked, only
  the silenced keys go out, never its text.
- Personal MCP's store is schema 14. The three old tables stay in the live store and nothing reads them; a restore leaves
  them out, also of an older backup (`RETIRED_TABLES`).
- `?` in the memory's list now says that none of the owner's own words are kept, no longer that an assistant inferred the
  memory: a memory taken over from an older note has none either.

## Checks after the merge

- `tools/list` of a new conversation has no `agreement*` tool, and a scheduled run's start carries `memory`.
- The next edition of the newsletter names no unavailable source.
