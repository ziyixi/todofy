# Newsletter on Codex Sol 6.2: live checks after release

Branch: none
Status: merged
Archived: 2026-12-13
Area: newsletter, codex-gateway
Check: owner: observe natural daily Newsletter run on Codex Sol 6.2

## Done

- Gateway release (2026-12-12): the Router catalog lists `gpt-6.2-sol` and `gpt-6.1-sol` on the codex provider; a
  standalone `gpt-6.2-sol` generation and a `gpt-6.2-sol` research context with an output schema (effort `high`, two
  turns, then close) answered with `billing_kind` subscription, searched and returned schema-valid JSON.
- First scheduled run (2026-12-12, efforts medium/high): delivered, but only 2 stories after 7 calls were cut by node
  budgets; the change archived as `docs/history/handoff/2026-12-12-newsletter-codex-effort-budgets.md` lowered the
  efforts and widened the story budgets.

## Checked

- The next scheduled run after that change (06:00 PT): ready and delivered, no model call lost to `interrupted`,
  `MODEL_INVALID_ANSWER`, `MODEL_UNSUPPORTED_TOOL`, `MODEL_AUTH`, `MODEL_QUOTA` or `MODEL_TIMEOUT`, published stories
  near the Codex level of 2026-12-01..04 (5-6 a day with one deep read), run time near the 17-21 min of those days.

Released by the change archived in `docs/history/handoff/2026-12-12-newsletter-codex-sol.md`.

## Result

- 2026-12-13 scheduled run (efforts discovery low, the rest medium): 14:00 to 14:26 UTC (26 min), ready and
  delivered; 25 model calls, all completed, none interrupted or failed, every turn at most 103 s, all billed as
  `subscription`; 29 candidates, 6 selected, 6 topics published.
