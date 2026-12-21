# Personal MCP, Recall and Tasks data paths: live checks

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: personal-mcp, recall, tasks
Check: owner: run live Personal MCP Recall and Tasks read checks

## Remaining

- Personal MCP after its release (it deploys after Tasks in the same run): a Tasks tool (`tasks_list`, `plan_get`)
  answers through the connector, and `connection_status` shows no Tasks error.
- Personal MCP's next scheduled backup: its manifest says `schema_version` 6 and lists neither `subscriptions` nor
  `deliveries`; the next monthly restore drill passes (Home shows no `restore_drill_failed`).
- Recall's release probe passes with the export routes off, and Settings shows no export token to generate.
- The next Recall extension release: its zips have build provenance attestations, and
  `npm run install-extension -- --release <tag>` installs it after verifying them.
- Signing in to an Access-protected app still works after the edge-auth change reaches each app's release.

Archive this file under `docs/history/handoff/` once each check has passed.

## Disposition

The outstanding checks moved to `handoff/mail-mcp-brief-checks.md`. Consolidation does not establish live acceptance.
