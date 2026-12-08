# Newsletter headlines and feedback in Personal MCP

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-08

## Done

- `personal-mcp/worker/src/newsletter-notes.ts`: `newsletter_today` (the newest edition's or one date's title and
  headlines with one line each, plus the active feedback), `newsletter_feedback_add` (more / less / wrong / note in
  the owner's words, idempotent by `request_id`) and `newsletter_feedback_remove`. Tables `newsletter_editions`
  (newest 14) and `newsletter_feedback`, in the backup (schema 4).
- The `NewsletterBridge` entrypoint (`index.ts`) for Todofy's relay: `putEdition` and `feedback` (not retired, at most
  90 days old, the newest 30). Nothing binds it yet; it ships before its binding.
- `day_brief` full read names the newest edition (`newsletter`: issue date, title, topic count) from the object's own
  store; its instructions say when to read headlines and record feedback. Claude's skill copy and
  `personal-mcp/docs/connection.md` describe the tools.

## Evidence

- Personal MCP unit suite (140 tests, `newsletter-notes.test.ts` included) and runtime suite (gate tool lists and the
  backup table pin updated), tsc and eslint pass.

## Left

- Tracked in `handoff/newsletter-relay.md`.
