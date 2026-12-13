# Storage

Follow the parent repository rules. Read README.md before changes.

- Only synthetic objects, OAuth responses and credentials in tests. Never log keys, paths, provider responses or tokens.
- Owner routes use edge-auth; machine routes require their independent namespace credential before reading any body.
- Dropbox is a separate App-folder connection. Do not import Recall code, use Recall's connection, or alter its files.
- Every object write is create-only or revision-matched. Keep provider streams bounded; never buffer file contents.
- Objects leave only through the manifest cleanup (README "Manifest cleanup"): an owning app's manifest, run from Home
  (`owner_home`) while its namespace allows it, moved into that namespace's trash first and deleted after the grace
  period, still only while the namespace allows it, at exactly the trashed revision. The one exception to the Home
  approval is a namespace `BACKUP_ROLLING_RETENTION` lists (owner decisions 2026-12-10 and 2026-12-13,
  `mail-hero-copies` and `kv-copies`): its own app publishes `.storage-cleanup/<id>.json` and starts the same cleanup
  (through BackupObjects `retire` or the fixed `KV_BACKUP_KEY` batch commit, pinning any drill-proven backup as a root),
  with the same checks, trash and grace period. Never delete by age, through an application key or another BackupObjects
  call, or outside `/namespaces/<namespace>/`.
- Provider requests go only to native Dropbox hosts; loopback fakes require the explicit local development bypass.
- Keep namespace/prefix binding on cursors and reject paths that could escape the credential's server-owned prefix.
