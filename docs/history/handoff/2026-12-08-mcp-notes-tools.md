# Notes tools in Personal MCP

Branch: claude/project-thread-xh47t6
Status: merged
Archived: 2026-12-08

## Done

- `proto/notes/v1/notes_service.proto`: a binding-only contract (search, read, database list and query, inbox
  create) for the notes gateway's `NotesApi` entrypoint, registered for TypeScript and the wire validators.
- Personal MCP binds it as `NOTES` (props `source = "personal-mcp"`) and adds `notes_search`, `notes_read`,
  `notes_db_query` and `notes_append_inbox` on the main connection. Requests are checked strictly against the
  contract, answers leniently; refusals map to fixed codes and an unconfirmed save says to retry with the same
  `request_id`. Which notebooks answer is the gateway's rule, not the tools'.
- The Claude skill copy names the four tools. Events stay frozen, so no event subscription changes.
- Home's drift desired state lists the new `NOTES` binding (`drift_desired.py`), so this also redeploys Home.

## Evidence

- Unit tests (`personal-mcp/worker`): 135 pass, including 5 for the notes tools against a fake binding.
- `.github/scripts` config tests (Personal MCP bindings, Wrangler configs, drift desired state): 70 pass.
- Runtime gate tests: 14 pass (tool list 45; main connection's exact list includes the four tools).
- `tsc --noEmit` and ESLint clean; buf lint/format and api-linter clean for the new proto.
