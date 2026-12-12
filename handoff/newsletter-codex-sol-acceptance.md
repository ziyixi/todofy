# Newsletter on Codex Sol 6.2: live checks after release

Branch: none
Status: follow-up
Updated: 2026-12-12

## Remaining

- After the gateway release: the Codex gateway's `/healthz` shows the new source SHA; through the owner console a
  standalone `gpt-6.2-sol` generation and a `gpt-6.2-sol` research context with an output schema answer with
  `billing_kind` subscription, search, return schema-valid JSON and close.
- The first scheduled run on `gpt-6.2-sol` (06:00 PT after the release): ready and delivered, no model call lost to
  `MODEL_INVALID_ANSWER`, `MODEL_UNSUPPORTED_TOOL`, `MODEL_AUTH`, `MODEL_QUOTA` or `MODEL_TIMEOUT`, published stories
  near the Codex level of 2026-12-01..04 (5-6 a day with one deep read). Those runs took 17-21 min at the model's
  default effort; with the per-job efforts (change archived as
  `docs/history/handoff/2026-12-12-newsletter-codex-efforts.md`) expect longer, well inside the 7200 s budget.

Released by the change archived in `docs/history/handoff/2026-12-12-newsletter-codex-sol.md`.
