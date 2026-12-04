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
  (`NOTION_PROJECTION_CONFLICT`, 355 attempts); the reconcile cannot clear them and email is unaffected. Next: a
  read-only engine diagnostic of the differing blocks, then make the replica match.
