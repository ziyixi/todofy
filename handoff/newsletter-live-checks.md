# Newsletter delivery and retrieval

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: newsletter, todofy, platform
Check: owner: check a natural edition and the next delivery that overlaps a release

## Delivery

- Confirm healthy journal mode on Home, zero unknown Notion outcomes and Notion backup off in the console.
  Check for the edition and its materials in the notes archive without a Notion write.
- Confirm the delivered edition reaches `newsletter_today`. Check for `reader_feedback` in inputs frozen after
  feedback was added. Keep published and delivered evidence separate.
- On a release overlap, check that the next eligible hourly trigger delivers once and Fleet returns to ready.
  A normal 06:00 PT delivery should leave later invocations with nothing to send. Verify one
  `provider_accepted` per date. Do not replay a real delivery.
- After a run that ended without an edition, check that the next hour starts the date's next run (`daily-<date>-2`),
  that the console shows it as the date's scheduled run, and that it delivers once.

## Retrieval

On a natural run, check the mapped node item budgets, must-know candidates and early reference-page notices.
Keep Law and crime and International relations in the reference. Verify Nature and Nature Machine Intelligence
results follow the [configured ISSNs and abstract filter](../newsletter/docs/content-config.md#研究员订阅源).
