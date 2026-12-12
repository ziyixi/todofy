# Newsletter efforts and story budgets that fit Sol 6.2

Branch: claude/project-thread-p818xu
Status: merged
Archived: 2026-12-12

## Done

- The first scheduled run on `gpt-6.2-sol` with the efforts from
  `docs/history/handoff/2026-12-12-newsletter-codex-efforts.md` (discovery and selection `medium`, writing and review
  `high`) ran 57 min and delivered only 2 stories: 3 of 8 discovery turns ran past their 240 s budget, 4 of 6 brief
  writers and the deep reviewer past theirs (300 s and 420 s), and one high-effort writer never answered within the
  context's 840 s. The streamed run is sequential (map concurrency 1), so node budgets cut these turns.
- Same writer input replayed through the owner console: `low` answered in 58 s, `medium` in 62 s, `high` was still
  running after 9 min. The Codex-era runs (2026-12-01..04, model default `low`) finished every turn within 110 s.
- k3s `NEWSLETTER_EFFORTS`: discovery `low` (the model default), selection, writer, reviewer and both repairs
  `medium`.
- Content config `workflow.yaml`: brief budget 300 s -> 420 s (up to four turns of about a minute each at medium) and
  deep 420 s -> 600 s. Discovery stays 240 s and selection 420 s. Streamed runs stay sequential.

## Remaining

Live checks after release are in `handoff/newsletter-codex-sol-acceptance.md`.
