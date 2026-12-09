# Quieter morning brief: mail that needs the owner, stuck weeks only

Branch: claude/project-thread-m9kkwm
Status: merged
Archived: 2026-12-09

## Done

- Why: the owner found Duet's morning brief noisy. It asked about each listed mail whether to file it into Tasks or
  ignore it, and the list was mostly order confirmations, receipts and promotions: 162 of 254 pending mail counted
  as needing action. The summary model (since 2026-12-08) usually closes the second line with "无需操作。", while the
  needs-action rule read only the brief, the first sentence. The brief also named the private app's weekly cycle
  every morning even while the week ran on its own.
- Todofy (`core/mailbox.needs_action`, `core/sql/mailbox.no_action`): a mail needs no action when its brief ends with
  a `NO_ACTION` phrase, as before, or its stored summary ends with one or has one followed by `。.!！` or a line break.
  Wordings earlier summaries used were added (`无需处理事项`, `无必办事项`, `无需立即处理`, `无需立即操作`, `无需必须操作`, `无需必须处理`, `无需必须办理`,
  `无需必须处理的事项`, `无必须处理事项`, `无明确待办`, `无需回复`). The list query computes the flag in SQL (`needs_action` column), so an
  item, the filter, the count and the 72-hour auto-dismiss all read the same predicate; the terms are ORed as a
  balanced tree because D1 refuses an expression tree deeper than 100 (a flat chain failed the retention batch in the
  workerd runtime test), and every GLOB pattern stays within D1's 50-byte limit; a unit test runs the reads and the
  auto-dismiss under both limits. Existing summaries benefit at once: the retention tick dismisses the newly matched
  pending mail once it is 72 hours old.
- Summary prompt: automatically generated digests (daily briefs, news digests) only relay other mail's items and are
  written as needing no action (golden refreshed).
- Personal MCP `day_brief`: `action_notices.weekly_cycles` carries a private app's cycle only while it is `late` or
  held for a `reason`; the served instructions list mail one line each and no longer ask about each one. The Claude
  skill copy says the same. `action_notice_get` still returns every cycle.
- Local checks: Todofy host unit tests and ruff pass; Personal MCP day-brief vitest, tsc and eslint pass. The
  workerd Mail entry and runtime tests run in CI.

## Remaining

- Post-deploy checks are tracked in `handoff/quiet-brief-acceptance.md`.
