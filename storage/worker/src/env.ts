import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import { ObjectMetadataSchema, ListObjectsResponseSchema } from '@ziyixi/proto/storage/objects/v1/objects_pb';
import { fieldRules } from '@ziyixi/proto/wire-json';

export const STATE_NAME = 'storage-v1';
const objectLimit = fieldRules(ObjectMetadataSchema.field.sizeBytes).maximum;
if (objectLimit === undefined) throw new Error('Storage object size bound is missing.');
export const MAX_OBJECT_BYTES = objectLimit;
export const MAX_CLIENTS = 64;
export const MAX_PAGE_SIZE = fieldRules(ListObjectsResponseSchema.field.objects).maxItems;
export const DOMAIN = 'storage.ziyixi.science';
/** The only Authorization form an application key can take. */
export const MACHINE_AUTHORIZATION = /^Bearer sto_[A-Za-z0-9_-]{43}$/;

export interface Env {
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  /** The console's built page and files (../../web/dist), which the Worker answers after its own owner check. */
  readonly ASSETS: Fetcher;
  readonly STORAGE: DurableObjectNamespace;
  /** The private bucket `storage-backups` of StorageState's own daily backup (backup.ts); absent, nothing is backed up. */
  readonly STORAGE_BACKUPS?: R2Bucket;
  /** BackupObjects' allowlist (backup-objects.ts): a JSON object of calling app to its namespace; absent, no caller. */
  readonly BACKUP_OBJECT_CALLERS?: string;
  /** Storage's internal second copy, separate from every service binding. */
  readonly STORAGE_COPY_NAMESPACE?: string;
  /** The copy namespaces whose app may start its own manifest cleanup (BackupObjects `retire`): a JSON array; absent, none. */
  readonly BACKUP_ROLLING_RETENTION?: string;
  /** `on`: the Alarm restores each second copy's (drill.ts) and its own (restore.ts) newest backup into a scratch object monthly. */
  readonly RESTORE_DRILLS?: string;
  /** The VPS backup job's machine key (vps-backup.ts), derived at deploy from the Fleet report key; absent, no such key. */
  readonly VPS_BACKUP_KEY?: string;
  /** The code backup workflow's machine key (code-backup.ts), derived at deploy from the Fleet report key; absent, none. */
  readonly CODE_BACKUP_KEY?: string;
  /** The KV store's backup key (kv-backup.ts), derived at deploy from the Fleet report key; create-only, absent none. */
  readonly KV_BACKUP_KEY?: string;
  /** While the Fleet key changes: the key derived from the previous one, also accepted; one space (cleared) otherwise. */
  readonly VPS_BACKUP_KEY_PREVIOUS?: string;
  /** The same for the code backup's key. */
  readonly CODE_BACKUP_KEY_PREVIOUS?: string;
  /** The same for the KV backup's key. */
  readonly KV_BACKUP_KEY_PREVIOUS?: string;
  readonly PUBLIC_HOST?: string;
  readonly ACCESS_ISSUER?: string;
  readonly ACCESS_AUDIENCE?: string;
  readonly ACCESS_OWNER?: string;
  readonly ACCESS_OWNER_ALIASES?: string;
  readonly BUILD_SHA?: string;
  readonly DEV_AUTH_BYPASS?: string;
  /** Loopback fake only, enabled together with loopback owner authentication. */
  readonly DEV_DROPBOX_ORIGIN?: string;
  /** Loopback tests only: a shorter counter write delay in milliseconds, honoured with the local bypass. */
  readonly DEV_USAGE_FLUSH_MS?: string;
}
