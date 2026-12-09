# Newsletter without Notion writes

Branch: claude/project-thread-1k97pm
Status: in-progress
Updated: 2026-12-09

## Done

- `NEWSLETTER_NOTION=journal`: the lifecycle builds the Notion journal with the same destination pair and runs only
  `NotionIntake.run` (no Notion client, no reads or writes); the notes archive copies from that journal. Settings
  refuse the mode without `NEWSLETTER_NOTES_ARCHIVE=todofy`, the Todofy relay, or the two data source IDs; live
  collection accepts it as persistence. Switching back to `notion` lets the sync catch up without a migration.
- Docs: `newsletter/docs/notion.md#只留日志不写-notion`, `.env.example`, README.
- Local checks: `test_notion_sync.py`, `test_notes_archive.py`, `test_preflight.py` pass; ruff, mypy clean.

## To do

- The production switch (`NEWSLETTER_NOTION=journal` in `platform/k3s/newsletter/deployment.yaml`, overriding the
  secret's `notion`) lands only after the owner decides to stop the Notion copy; existing Notion pages stay untouched.
