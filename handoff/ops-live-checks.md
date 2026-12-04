# Operations automation live checks

Branch: none
Status: follow-up
Updated: 2026-12-04

## Done

- 2026-12-03 10:37 PT: the first round ran `newsletter_notion_reconcile` through Home's signed VPS operations channel
  (run succeeded); Duet's scheduled reads show on Home (Duet 上次读取).

## Remaining

- The service token stays unused while the round runs in Duet; fix runs answer `not_yet_available`; Mail Hero's second
  copy waits for a rolling retention.
- Newsletter: two Notion replica pages of 2026-11-19 (a material and that day's brief) are in body conflict
  (`NOTION_PROJECTION_CONFLICT`, 360 attempts by 2026-12-04); the reconcile cannot clear them and email is unaffected.
  Both pages hold exactly what the engine wrote. The engine now records where a body differs (#251,
  `notion_entities.conflict`, shown on the console's backup page and by `notion_cli status`): both stop at a link
  whose `source` query parameter the API leaves out on readback, now an accepted equivalence (#252). Both pages
  cleared on the 08:18 PT read of 2026-12-04. Home's item stayed active: its batch rule waited for a status without
  `unknown_revision` and with `unknown_count` 0, but the engine always reports a revision and five interrupted
  activities (which never warn) keep the count above 0. Home now recovers a batch once its own records are gone
  (`docs/history/handoff/2026-12-04-newsletter-batch-recovery.md`). Next: confirm the item turns inactive and closes
  after Home's release.
