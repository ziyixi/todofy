# Set an assistant up whatever it calls our connection

Branch: claude/project-thread-pqdzgf
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

- ChatGPT refuses the name "Personal Cloud" for a connection, so it is "Todofy Cloud" there. The server tells connections
  apart by address and never needed the name, but the alarm prompt did: an alarm runs without a conversation and could
  have looked for a connection that is called something else. The prompt now names the tool, `schedule_next`.
- `assistant_setup` says that any name will do and which connection the texts mean. The skill's text and version are
  unchanged.

## Evidence

- `bazel test //personal-mcp:check` passes; `assistant-tools.test.ts` holds the prompt to the tool's name.

## After the merge

- An assistant set up before the release was told in words to write its own name for the connection into its alarms, so
  its alarms need no change.
