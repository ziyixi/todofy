# Show a probed app's status on Home's pages

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `dashboard/worker/src/views.ts`: the ops view has a card for a `public_http` entry whose probe answers an OpsStatus
  (`body: 'ops_v1'`), beside the ops_v1 entries' cards. Home already evaluated, digested and listed such a status in
  GetBackupOverview (`2026-12-10-probe-ops-status.md`), but its pages only drew cards for ops_v1 entries.
- `dashboard/web`: `readsStatus(entry, ops)` (an ops_v1 entry, or one with a card in the ops view) decides whether 备份
  gives an app a card and whether an app's page shows its backup, signals count and status; such an app is no longer
  named under "Home 不读状态".

## Evidence

- New cases in `dashboard/worker/test/views.test.ts` (a probed entry gets a card; a plain probe and a link-only entry do
  not) and `dashboard/web/src/views/BackupsView.test.tsx` (a probed app is a card, not under "Home 不读状态").

## Next

- After release: 备份 shows the private notes application's card (its probe answers an OpsStatus since the private
  pin of `2026-12-10-private-ops-status.md`).
