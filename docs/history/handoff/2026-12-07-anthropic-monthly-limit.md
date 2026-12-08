# Router: a monthly limit for Claude API calls

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-07

## Done

- Why: every app now calls Claude through the Router, and the owner's budget is about $100 a month for all of them,
  but only OpenAI had a Router-side monthly stop (`OPENAI_MONTHLY_LIMIT_USD`).
- `ANTHROPIC_MONTHLY_LIMIT_USD` (wrangler var, 150; fallback 150 when unset or not positive) stops new Claude API
  calls once the current UTC month's recorded estimate reaches it, with the same `MODEL_SPEND_LIMIT` refusal before
  anything is registered or sent. OpenAI and Anthropic are counted separately (`Store.monthlyCost(provider)`,
  `pendingPrivateCost(provider)`, per-provider private-app caches; Durable Object keys
  `<provider>_monthly:<month>`, so OpenAI's keep their old names).
- Migration `0006_claude_started_index.sql`: the Anthropic twin of 0005's partial index; the total's GLOB stays a
  literal so SQLite uses it.
- 150 sits above the Console's monthly spend limit on purpose: the Router's Claude estimate runs above the bill (Haiku tool
  loops about 2x), so the Console limit is the real cap and the Router stop catches a runaway caller. The Console
  organization limit was already $90 a month on 2026-12-07 ($9.01 spent, Dec 1-7); Claude kept it and added an email
  to admins at $70.
- Docs (`model-router/docs/design.md`, `deployment.md`), `drift-desired.json` regenerated (new var), and
  `handoff/newsletter-claude-acceptance.md` no longer asks whether Claude needs this.
- Tests: `backup.test.ts` (each provider's total and query plan), `runtime.test.ts` (a Claude call stops at the limit,
  an OpenAI call is unaffected). Local tsc, eslint and the Router unit suite pass.

## Remaining

- Post-deploy checks are in `handoff/anthropic-limit-acceptance.md`.
