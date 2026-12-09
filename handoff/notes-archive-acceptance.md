# Notes archive copies: live checks

Branch: none
Status: follow-up
Updated: 2026-12-09

## Remaining

1. After the notes application's release operation deploys its gateway and main deploys the Todofy gateway and the
   Newsletter image: the newsletter's archive notebook shows `材料`/`简报` folders by month, charts render, an
   edition lists its materials as block references, and the backfill drains (`notes_archive` errors empty, pending 0).
2. A later pass sends nothing for unchanged entities (no new documents, fingerprints unchanged).
3. After main deploys Todofy core with the `NOTES_ARCHIVE` binding: Todofy's archive notebook holds the day's
   `邮件日报` document (summary categories as headings, the recommendation as a numbered list), and a later look sends
   nothing for the same day.

Archive this file once 1 to 3 are observed.
