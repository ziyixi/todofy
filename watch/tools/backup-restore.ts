#!/usr/bin/env node
/**
 * Copies of Watch's daily backups (worker/src/backup.ts, docs/backup.md) with the page texts and pictures they name:
 * download, verify, sqlite and upload, as tools/backup-restore/object-kit.mts describes them (the restore itself is
 * BackupService's RestoreBackup, worker/src/restore.ts).
 */
import { objectTool } from '../../tools/backup-restore/object-kit.mts';

objectTool(import.meta.url, { format: 'watch-backup-v2', bucket: 'watch-backups' });
