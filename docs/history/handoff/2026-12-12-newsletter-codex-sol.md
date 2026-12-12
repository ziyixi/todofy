# Newsletter back on the Codex subscription (Sol 6.2)

Branch: claude/project-thread-p818xu
Status: merged
Archived: 2026-12-12

## Done

- The owner renewed the ChatGPT subscription and chose, on 2026-12-12, to run every Newsletter stage (discovery,
  selection, writing, review and their repairs) on the Codex subscription's `gpt-6.2-sol` through the VPS Codex
  gateway, with the existing ChatGPT login and no API key. Before 2026-12-04 the Newsletter ran on `gpt-6.1-sol` the
  same way; from 2026-12-04 to 2026-12-11 it ran on Claude through the Router (Haiku finding and reviewing, Sonnet
  writing, Message Batches from 2026-12-10).
- Codex gateway: the pinned SDK and bundled CLI move from `openai-codex==0.163.0` to `0.177.3` (the first CLI whose
  bundled model list has GPT-6.2 Sol, which OpenAI's pricing page lists for Plus). The executor now runs
  `gpt-6.2-sol` and `gpt-6.1-sol` (`runtime.MODELS`); a context or standalone call keeps the model it named. The new
  CLI bundles two more system skills (`create-statusline`, `match-settings-to-the-task`); both are disabled by path
  like the others, or `_assert_no_skills` would refuse every call. The SDK's hand-written modules are unchanged
  between the two versions; only generated protocol types grew, and the thread item kinds, `TurnError` and
  `SkillsListResponse` are the same.
- Model Router: catalog route `gpt-6.2-sol` (provider `codex`, the subscription; no `openai/` API route), its
  subscription reference price equal to Sol 6.1's ($2 / $10 / $0.10 per million), and the Newsletter caller may name
  it. Codex calls are not API spend, so they count against no `budget.json` cap.
- Newsletter: `DEFAULT_MODEL` and `DEFAULT_WRITING_MODEL` and the k3s `NEWSLETTER_MODEL` and
  `NEWSLETTER_WRITING_MODEL` are `gpt-6.2-sol`; `NEWSLETTER_BATCH` is `false` (batch is a Claude-only path), so map
  nodes run one item at a time as in the Codex era. No effort is sent, so the model's own default applies, as before
  2026-12-04. The 06:00 schedule, the 7200 s research budget and the trigger's hourly resumption stay.
- Live check before the change, released Router, owner console identity, current gateway (`0.163.0`, `gpt-6.1-sol`):
  a standalone generation answered with `billing_kind` subscription, and a research context with an output schema
  searched and returned schema-valid JSON in about 8 s; close returned OK. So the subscription login works.

## Remaining

Live checks after release are in `handoff/newsletter-codex-sol-acceptance.md`.
