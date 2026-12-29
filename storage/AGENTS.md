# Storage

Follow the parent repository rules. Read README.md before changes.

- Only synthetic objects, OAuth responses and credentials in tests. Never log keys, paths, provider responses or tokens.
- Owner routes use edge-auth; machine routes require their independent namespace credential before reading any body.
- Dropbox is a separate App-folder connection. Do not import Recall code, use Recall's connection, or alter its files.
- Every object write is create-only or revision-matched. Keep provider streams bounded; never buffer file contents.
- Storage's own second copy uses the internal `storage-copies` namespace. Give it no application key or
  `BackupObjects` binding. Keep the original R2 backup and the owner restore separate from this copy.
  No active credentials, connection grants or cursor secrets go into a second copy or return from one.
  Preserve the fresh connection and historical accounting. Recheck both paths with synthetic data and
  `//tools/rebuild-drill:drill`. Never print sample rows.
- Every commit goes through the write queue (README "Write queue"), one at a time; only an application key's writes go
  straight to Dropbox. Keep that path's requests and answers unchanged unless the task is to change it.
- Objects leave only through the manifest cleanup (README "Manifest cleanup"), and only in a namespace
  `BACKUP_ROLLING_RETENTION` lists, by rule with no approval per run (owner 2026-12-14: every second copy but the
  private one, plus `storage-copies`, `vps-copies` and `code-copies`; README "Rolling retention"): moved into that namespace's
  trash first and deleted after the grace period, still only while the namespace allows it, at exactly the trashed
  revision. Storage writes the plan of a copy in the shared `backups/<job start>/` layout itself (`copy-retention.ts`:
  the newest 7 complete backups and the drill-proven one kept, only folders older than the proven one and 2 days old
  retired) and of the code backup (`code-retention.ts`: the same keep, and never a file a staying run's manifest
  names); Mail Hero (BackupObjects `retire`) publishes its own, pinning any drill-proven backup as a root. Every plan goes through the same checks, trash and grace period. No
  operation starts a cleanup. The console's 移回 links to Home. Only the owner on Home may confirm `restore_trash`
  for that batch with a passkey. The namespace then rests until the owner switches its cleanup on. One more case: in a
  namespace whose cleanup the owner switched on in the console, a plan the app's own key creates starts too, only for
  objects in the folder its first root (the copy's pointer, under `backups/`, `copies/` or `local-backups/`) lies in
  (README "An app's own backups"); Storage never switches it on. The one other delete is of an emptied backup folder
  a plan might retire (`copy-retention.ts`), and for now the old backups of a removed service that the owner let go
  (`retired-copy.ts`, temporary). Never delete by age, through any other use of an application key or
  BackupObjects call, or outside
  `/namespaces/<namespace>/`.
- Provider requests go only to native Dropbox hosts; loopback fakes require the explicit local development bypass.
- Keep namespace/prefix binding on cursors and reject paths that could escape the credential's server-owned prefix.
