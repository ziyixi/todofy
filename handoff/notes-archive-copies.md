# Newsletter archive copies in the notes

Branch: claude/project-thread-1k97pm
Status: in-progress
Updated: 2026-12-09

## Done

- notes.v1 `ArchiveDocument` (`proto/notes/v1/notes_service.proto`): one copy of a calling app's record in its own
  zone-40 archive notebook, keyed by the app's stable key; replaced when its content changes, `unchanged` when not,
  `skipped` once the owner deleted it; at most 3,000 written copies a source and UTC day. The notes application's
  gateway implements it in the private submodule (gitlink in this branch).
- Todofy gateway: `POST /api/newsletter/archive` on the hooks hosts, behind the private digest's Basic credential,
  relays to the `NEWSLETTER_ARCHIVE` binding (service `notes`, entrypoint `NotesApi`, source `newsletter`). 415/413/400
  before the binding, `invalid_input` 400, `daily_limit` 429 until the next UTC day, any other failure 503. The machine
  OpenAPI, gateway contract and wrangler pin test list it.
- Newsletter `notes_archive.py`: with `NEWSLETTER_NOTES_ARCHIVE=todofy` (set in the k3s manifest; needs
  `NEWSLETTER_NOTION=notion` and `NEWSLETTER_TODOFY=todofy`, both live) a background task renders each journal entity's
  newest projection as Markdown (header of its columns, body, chart image, an edition's material block references) and
  sends it; a fingerprint per entity in `notes_archive` means only changes are sent again. Materials before editions;
  relay failures stop the batch with backoff (1 min doubling to 6 h), refusals wait a day, a draining deployment sends
  nothing. Notion keeps running unchanged. Docs: `newsletter/docs/notion.md#思源笔记副本`.
- Local checks: Newsletter `tests/test_notes_archive.py` 17 passed, related suites (lifecycle, notion sync, reader notes,
  service, structure) show only this container's known subprocess-import failures; Ruff and mypy clean on the changed
  modules. Todofy gateway vitest 130 passed, tsc clean; `test_machine_api.py` 7 passed; wrangler pin test 50 passed;
  cloud config and drift checks clean. Personal MCP's notes fake gained the new method.

## To do

- Merge order: the private submodule's gateway PR first, then re-pin `private/` to its main commit and merge this.
- After merge: the notes application's release operation deploys the gateway (main CI green first); the Todofy gateway
  and Newsletter deploy with main.

## Post-release checks

- The newsletter's archive notebook shows `材料`/`简报` folders by month, charts render, and the backfill drains
  (`notes_archive` errors empty, pending 0).
- A second pass sends nothing (fingerprints unchanged), and an edition lists its materials as block references.
- Then: the daily mail report as a second writer, and the owner's decision on retiring the Notion copy.
