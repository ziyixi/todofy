# The Newsletter engine loses the code that wrote its issues to Notion

Branch: claude/project-thread-vy3bo2
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Why

Newsletter has written nothing to Notion since 2026-12-09: its materials and issues go to the owner's notes. The writer
stayed in the engine, switched off. This is the second of two changes; the
[first one](2026-12-22-newsletter-unknown-kinds.md) let Fleet and Home read an engine without the writer's counts.

## Done

- Gone from the engine: the client, the background writer and its command line (`notion_api.py`, `notion_sync.py`,
  `notion_cli.py`), their settings (`NEWSLETTER_NOTION`, `NOTION_TOKEN`, the two data source ids), their checks at
  start, the per-packet projection step of the worker, and their counts in the monitoring and drain answers.
- Kept: the journal (`notion_journal.py`, `notion_intake.py`, `notion_content.py`), because the notes archive is copied
  from it. Its tables, block format and digests are unchanged, so no stored copy is sent again. Old databases keep the
  writer's extra columns; nothing reads them.
- `NEWSLETTER_NOTES_ARCHIVE=todofy` alone turns the archive on (journal and copies), and a live collection needs it.
  `NEWSLETTER_NOTION_ARCHIVE_PRIVATE` keeps its name; the first start records its value under a key of its own and a
  later change of it stops the service, as before.
- The two operations of the signed operations channel only answer `notion_disabled`. They go with the channel.
- `newsletter/docs/notion.md` became `newsletter/docs/archive.md`.

Nothing stored in Notion is read or changed, and no production secret is removed: the old values are ignored.

## Checks

`//newsletter:check` (with the fault tests), `//newsletter-console:check`, `//dashboard/worker:check`,
`//dashboard/web:check`, `//platform:check`, `//contracts/...`, `//proto/...`, `//tools/cloud-bootstrap/...`,
`//tools/vps-bootstrap/...`, `//tools/service-catalog/...`, `//.github/scripts/...`.

## After the release

- Home and Fleet show the engine healthy with no unknown record, and the console's 备份 page still reads complete.
- The next daily issue appears there (`handoff/newsletter-live-checks.md`).

## Left

- Home's signed operations channel to the VPS lists only the two switched-off operations. Removing it takes away an
  access path and an approved rule, so it is a change of its own that waits for the owner.
