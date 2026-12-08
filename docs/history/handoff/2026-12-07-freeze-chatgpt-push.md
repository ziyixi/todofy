# Freeze the ChatGPT push path

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-07

## Done

- Why: the owner's OpenAI subscription ended on 2026-12-04 and Personal MCP had no active subscription. The owner
  chose the recommended freeze (reversible) over retiring the code (Duet brainstorm item D3).
- `EVENTS_FROZEN = "true"` in `personal-mcp/wrangler.toml` (`worker/src/env.ts`): `events/list` answers no events
  (`server.ts`); `events/subscribe` refuses with `-32000` and reason `events_frozen` before any callback check
  (`store.ts`), and the reason is kept as the last subscription request. Unsubscribe, the tools, Work memory and the
  stored sources are unchanged; with no subscription the alarm polls no source.
- Docs: `docs/connection.md` "Subscription behavior" (state and the reopen steps), `AGENTS.md` (only Claude's skill
  copy is kept current while frozen), a frozen banner on ChatGPT's skill copy, README points at Claude's skill.
- `dashboard/worker/src/drift-desired.json` regenerated for the new var.

## Evidence

- `worker/test/runtime/gate.test.ts`: a frozen store lists no events, refuses a subscription with
  `events_frozen` and records it, still unsubscribes and lists tools, and sends no callback. The other runtime gate
  tests (open path) pass unchanged; local tsc, eslint and unit vitest pass.

## Remaining

- None. Reopening is the documented reverse.
