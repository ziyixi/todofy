# Newsletter without Notion writes

Branch: claude/project-thread-1k97pm
Status: merged
Archived: 2026-12-09

## Done

- `NEWSLETTER_NOTION=journal`: the lifecycle builds the Notion journal with the same destination pair and runs only
  `NotionIntake.run` (no Notion client, no reads or writes); the notes archive copies from that journal. Settings
  refuse the mode without `NEWSLETTER_NOTES_ARCHIVE=todofy`, the Todofy relay, or the two data source IDs; live
  collection accepts it as persistence. Switching back to `notion` lets the sync catch up without a migration.
- Docs: `newsletter/docs/notion.md#只留日志不写-notion`, `.env.example`, README.
- Local checks: `test_notion_sync.py`, `test_notes_archive.py`, `test_preflight.py` pass; ruff, mypy clean.

## Switch

- Owner, 2026-12-09 (decision card): stop the Notion copy. `platform/k3s/newsletter/deployment.yaml` sets
  `NEWSLETTER_NOTION=journal`, overriding the settings secret's `notion`. Existing Notion pages stay untouched; removing
  the entry writes Notion again and catches up.
- Before the switch Home showed `unknown_notion_entities`/`unknown_notion_versions` at 0, so no uncertain Notion write
  is left behind. The notes archive acceptance (`2026-12-09-notes-archive-acceptance.md`) was observed first.

## Follow-up

- `handoff/newsletter-notion-journal-acceptance.md`.
