#!/usr/bin/env node
/**
 * Copies of Mailsort's daily backups (worker/src/backup.ts, docs/backup.md): download, verify, sqlite and upload, as
 * tools/backup-restore/object-kit.mts describes them (the restore itself is BackupService's RestoreBackup,
 * worker/src/restore.ts).
 */
import { objectTool } from '../../tools/backup-restore/object-kit.mts';

objectTool(import.meta.url, { format: 'mailsort-backup-v2', bucket: 'mailsort-backups' });
