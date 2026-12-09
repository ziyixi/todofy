# Notes archive copies: live checks

Branch: none
Status: merged
Archived: 2026-12-09

## Observed (2026-12-09)

- 1: the backfill finished about 19:02 UTC: 1,918 materials and 95 editions (through 2026-12-09) under `材料`/`简报`
  by month; chart images are served; the editions' 450 block references all resolve.
- 2: no document was created or updated after 19:05 UTC (checked 20:21 UTC).
- 3: `2026-12-09 邮件日报` arrived 18:40 UTC with its category headings and recommendation; later looks left it unchanged.

## Checks as written

1. After the notes application's release operation deploys its gateway and main deploys the Todofy gateway and the
   Newsletter image: the newsletter's archive notebook shows `材料`/`简报` folders by month, charts render, an
   edition lists its materials as block references, and the backfill drains (`notes_archive` errors empty, pending 0).
2. A later pass sends nothing for unchanged entities (no new documents, fingerprints unchanged).
3. After main deploys Todofy core with the `NOTES_ARCHIVE` binding: Todofy's archive notebook holds the day's
   `邮件日报` document (summary categories as headings, the recommendation as a numbered list), and a later look sends
   nothing for the same day.

