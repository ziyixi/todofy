# Storage

Follow the parent repository rules. Read README.md before changes.

- Only synthetic objects, OAuth responses and credentials in tests. Never log keys, paths, provider responses or tokens.
- Owner routes use edge-auth; machine routes require their independent namespace credential before reading any body.
- Dropbox is a separate App-folder connection. Do not import Recall code, use Recall's connection, or alter its files.
- Every object write is create-only or revision-matched. Keep provider streams bounded; never buffer file contents.
- Objects leave only through the manifest cleanup (README "Manifest cleanup"): an owning app's manifest, run from Home
  (`owner_home`) while its namespace allows it, moved into that namespace's trash first and deleted after the grace
  period, still only while the namespace allows it, at exactly the trashed revision. The exception to the Home approval
  is a namespace `BACKUP_ROLLING_RETENTION` lists (owner 2026-12-14: every second copy but the private one, `kv-copies`
  and `vps-copies`; README "Rolling retention"). Storage writes the plan of a copy in the shared `backups/<job start>/`
  layout itself (`copy-retention.ts`: the newest 7 complete backups and the drill-proven one kept, only folders older
  than the proven one and 2 days old retired); Mail Hero (BackupObjects `retire`) and the KV store (the fixed
  `KV_BACKUP_KEY` batch commit) publish their own, pinning any drill-proven backup as a root. Every plan goes through
  the same checks, trash and grace period. Never delete by age, through an application key or another BackupObjects
  call, or outside `/namespaces/<namespace>/`.
- Provider requests go only to native Dropbox hosts; loopback fakes require the explicit local development bypass.
- Keep namespace/prefix binding on cursors and reject paths that could escape the credential's server-owned prefix.
