# Per-mail models move to Haiku; the comparison run ends

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-08

## Done

- The comparison run (#309) counted 13 mail by 2026-12-08: 10 agreed, no P1 missed, no P1 added, none failed. The owner
  asked for no waiting periods, so the switch happened the same day instead of after a week.
- Settings changed in the apps' own pages (no code): Mailsort's classification model is Claude Haiku 5.5, medium
  effort (was Sonnet 5.5); Todofy's per-mail summary model is Claude Haiku 5.5 (was Sonnet 5.5) and its daily report
  model is Claude Sonnet 5.5 (was Opus 5.5). Both apply from the next batch; nothing is re-judged.
- `COMPARISON_MODEL` is removed from mailsort/wrangler.toml (and drift-desired), so Mailsort sends one request per
  batch again. The comparison code stays for a later run. Closes `handoff/mailsort-comparison-acceptance.md`.

## Evidence

- Home's Mailsort tile before the switch: `comparison_7d_total` 13, `_agree` 10, `_p1_missed` 0, `_p1_extra` 0,
  `_failed` 0. Mailsort settings show `claude-haiku-5-5 · medium`; Todofy's settings show Haiku 5.5 and Sonnet 5.5.
- drift-desired regenerated; Mailsort deploy-config and handoff checks pass.

## Left

- If Haiku mislabels P1 mail, pick Sonnet 5.5 again on Mailsort's settings page (takes effect from the next batch).
