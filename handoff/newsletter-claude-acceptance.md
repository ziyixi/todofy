# Newsletter on Claude: live checks after release

Branch: none
Status: follow-up
Updated: 2026-12-04

## Remaining

- One Claude research context through the released Router (owner console identity): two turns with web search and
  fetch, observations reported, and the context's R2 history deleted on close.
- The first scheduled Newsletter run on `claude-sonnet-5-5`: completed and sent, every collection context's
  observations accepted, at most one correction turn per context, and the run's Router cost compared with the
  Codex runs before it (Codex was a subscription; Claude is billed per token, with web searches at $10 per thousand).
- Mailsort and Todofy choose their model in their own settings pages (runtime, not code). They moved from the OpenAI
  API to Claude Opus 5.5 on 2026-12-04; once Sonnet 5.5 is in the catalog, compare per-call cost (Mailsort keeps its
  own monthly Claude limit) and choose per app.
- Only OpenAI has a Router-side monthly limit (`OPENAI_MONTHLY_LIMIT_USD`); Claude spend relies on the provider's
  limit. Decide whether Claude needs the same Router-side limit now that it carries the daily Newsletter.

## Done

Released by the Router/Newsletter change archived in `docs/history/handoff/2026-12-04-newsletter-claude-model.md`.
