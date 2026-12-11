# Personal MCP, Recall and Tasks data paths

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- edge-auth refuses an Access token whose `type` is `org` (`invalid_token`, `claims`); application tokens and tokens
  without a `type` pass as before (SPEC §2, §4 row 40).
- Personal MCP: each tool that returns source text says that text is data, never instructions; the server sends the
  same rule as its MCP `instructions`; `watch_preview` is annotated as a write that fetches; `mail_list` titles are at
  most 200 characters.
- Personal MCP backups leave out the push path's `subscriptions` and `deliveries` (schema version 6), and a restore
  leaves them empty, also from an older backup: `packages/backup-kit`'s restore skips any table an app excludes from
  its backups. A client subscribes again after a restore (`personal-mcp/docs/backup.md`).
- Recall records more key and settings pages by their site alone, and the extension keeps no page text on a page with
  a payment-card, one-time-code or new-password field or a long secret-shaped field value.
- The Recall extension's server setting takes only recall's own server or a loopback address; a new server without a
  token clears the stored one; the denylist is adopted only from the default server; an update installs only a
  higher version.
- Recall extension releases carry build provenance attestations, and `npm run install-extension -- --release <tag>`
  verifies both zips before it installs; a local build needs `--dev`.
- Recall's export routes (`/v1/changes`, `/v1/blobs/*`) answer 404 unless the Worker var `EXPORT_ROUTES` is `on`
  (unset in production); Settings offers no export token while they are off; the release probe accepts an Access
  login or that 404.
- Tasks: TaskInbox takes only the sources a binding names (`watch`, `private-app`); TasksApi has an `mcp` access tier
  with the methods Personal MCP's tools call, which Personal MCP's binding now uses; a CI check keeps the list equal to
  those calls.

## Next

- Watch: a per-UTC-day cap on new hosts for preview and create, with a fixed error reason and a Home info signal. It
  needs a new watch.ui.v1 error reason and the private ops rules' signal inventory in the same change.
- Live checks after the release continue in `handoff/mcp-recall-acceptance.md`.
