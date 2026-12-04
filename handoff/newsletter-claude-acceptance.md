# Newsletter on Claude: live checks after release

Branch: none
Status: follow-up
Updated: 2026-12-04

## Remaining

- The first scheduled Newsletter run on `claude-sonnet-5-5`: completed and sent, every collection context's
  observations accepted, at most one correction turn per context, and the run's Router cost compared with the
  Codex runs before it (Codex was a subscription; Claude is billed per token, with web searches at $10 per thousand).
- Mailsort and Todofy choose their model in their own settings pages (runtime, not code). They moved from the OpenAI
  API to Claude Opus 5.5 on 2026-12-04; once Sonnet 5.5 is in the catalog, compare per-call cost (Mailsort keeps its
  own monthly Claude limit) and choose per app.
- Only OpenAI has a Router-side monthly limit (`OPENAI_MONTHLY_LIMIT_USD`); Claude spend relies on the provider's
  limit. Decide whether Claude needs the same Router-side limit now that it carries the daily Newsletter.

## Done

- 2026-12-04 15:07 PT, released Router (main `fdf35928`), owner console identity, `claude-sonnet-5-5` research
  context on a public question: turn 1 searched and opened two pages (7 s, 93.5K input of which 50.0K cache reads and
  43.5K cache writes, 340 output); turn 2 corrected the answer from the kept history (3 s, 43.5K cache reads, 103
  writes, 55 output, about $0.005); close returned OK and a later turn got `CONVERSATION_CLOSED`. Turn 1 showed no
  cost estimate: a streamed tool loop's cache-write split stays at message_start, fixed in the Router change archived
  as `docs/history/handoff/2026-12-04-claude-stream-cache-cost.md`.
Released by the Router/Newsletter change archived in `docs/history/handoff/2026-12-04-newsletter-claude-model.md`.
