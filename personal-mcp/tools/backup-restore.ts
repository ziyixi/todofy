#!/usr/bin/env node
/**
 * Copies of Personal MCP's daily backups (worker/src/backup.ts, docs/backup.md): download, verify, sqlite and upload, as
 * tools/backup-restore/object-kit.mts describes them (the restore itself is `POST /owner/restore`,
 * worker/src/restore.ts. A backup holds Work memory, callback URLs and signing secrets).
 */
import { objectTool } from '../../tools/backup-restore/object-kit.mts';

objectTool(import.meta.url, { format: 'personal-mcp-backup-v1', bucket: 'personal-mcp-backups' });
