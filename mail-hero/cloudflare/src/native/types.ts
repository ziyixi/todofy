import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { MailTiersService } from '@ziyixi/proto/mailsort/tiers/v1/tiers_wire';

export interface Env {
  DB: D1Database;
  MAIL_STORE: R2Bucket;
  BACKUP_STORE?: R2Bucket;
  /** Storage's BackupObjects (second-copy.ts): the newest snapshot's second copy; unbound, nothing is copied. */
  BACKUP_COPIES?: BackupObjects;
  COORDINATOR: DurableObjectNamespace;
  ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  SHELL?: ShellAppsSource;
  /** Mailsort's MailTiers entrypoint (api-notes.ts): the tier it gave a letter; unbound, tiers are unknown. */
  TIERS?: MailTiersService;
  /** Todofy's Mail entrypoint, read-only (api-notes.ts): its sentence about a mail; unbound, briefs are unknown. */
  MAIL?: Pick<Fetcher, 'fetch'>;
  // RECEIVE_ADDRESS, ACCESS_OWNER and ACCESS_OWNER_ALIASES are Worker secrets in production (deploy/deploy-vars.mjs
  // --secrets-file) and .dev.vars entries locally; the Worker reads them like any var.
  RECEIVE_ADDRESS: string;
  ACCESS_ISSUER: string;
  ACCESS_AUDIENCE: string;
  ACCESS_OWNER: string;
  ACCESS_OWNER_ALIASES?: string;
  CREDENTIAL_KEY?: string;
  WEBHOOK_ALLOWED_HOSTS?: string;
  FORCE_SEND_PAUSED?: string;
  MAINTENANCE_MODE?: string;
  INGEST_DAILY_MESSAGE_LIMIT?: string;
  INGEST_DAILY_BYTE_LIMIT?: string;
  /** `observe` (the default) counts each mail's sender class; `enforce` also limits untrusted mail (intake.ts). */
  INGEST_SENDER_POLICY?: string;
  BACKUP_TOKEN?: string;
  BACKUP_RECEIPT_KEY?: string;
  NATIVE_BACKUP_ENABLED?: string;
  NATIVE_BACKUP_AT_UTC?: string;
  NATIVE_BACKUP_MAX_BYTES?: string;
  DEV_AUTH_BYPASS?: string;
  ACCESS_SERVICE_ORIGIN?: string;
  ACCESS_CLIENT_ID?: string;
  ACCESS_CLIENT_SECRET?: string;
  /** The owner UI's host name (the custom domain); ops-v1 status() links it as ui_url. */
  PUBLIC_HOST?: string;
  /** The deployed commit (deploy/deploy-vars.mjs adds it with --var; unset locally). */
  BUILD_SHA?: string;
}

export type Job = { type: 'parse'; key: string } | { type: 'deliver'; eventID: string };

export interface Address {
  address: string;
  name?: string;
}
export interface ParsedMail {
  subject: string;
  from: Address[];
  to: Address[];
  sent_at: string | null;
  rfc_message_id: string | null;
  text: string;
  html: string;
  headers: Array<{ key: string; value: string }>;
  attachments: Array<{
    part_id: string;
    filename: string;
    content_type: string;
    size: number;
    r2_key?: string;
    storage_status?: 'stored' | 'omitted';
    omitted_reason?: 'size_limit' | 'message_size_limit' | 'inline_image' | 'capacity';
  }>;
  text_truncated?: boolean;
  original_text_bytes?: number;
  html_omitted?: boolean;
  attachments_omitted_count?: number;
  content_policy_version?: string;
  needs_review?: boolean;
  warnings?: string[];
}
