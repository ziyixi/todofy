# Operations automation live checks

Branch: none
Status: follow-up
Updated: 2026-12-04

## Done

- 2026-12-03 10:37 PT: the first round ran `newsletter_notion_reconcile` through Home's signed VPS operations channel
  (run succeeded); Duet's scheduled reads show on Home (Duet 上次读取).
- 2026-12-04 10:34 PT: the Newsletter item for two 2026-11-19 Notion replica pages in body conflict closed. #251
  records where a conflicting body differs; #252 accepts the API's readback of a link without its `source` parameter,
  and both pages cleared at 08:18 PT; #257 lets Home recover a Newsletter batch once its own records are gone
  (`docs/history/handoff/2026-12-04-newsletter-batch-recovery.md`). The item recovered on the 10:30 PT tick and the
  ops round verified it.

## Remaining

- The service token stays unused while the round runs in Duet; fix runs answer `not_yet_available`; Mail Hero's second
  copy waits for a rolling retention.
