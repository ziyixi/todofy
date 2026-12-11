/**
 * The VPS backup job's fixed machine client (docs/vps-backup.md). The VPS's daily `platform-backup` CronJob writes its
 * SQLite databases (Newsletter's and the release ledger) in the shared backup format into the namespace `vps-copies`,
 * through the ordinary machine route `POST /api/storage/v1/content`, with a key no owner console made: the deployment
 * derives it from the Fleet report key the VPS already holds (HKDF-SHA256, deploy-vars.mjs), and puts only the derived
 * key here as the Worker secret VPS_BACKUP_KEY. Storage never holds the Fleet key itself.
 *
 * The client may only create objects (a batch), stat, list and read them: no replacing PUT, and nothing deletes. It reads
 * so that a new server's installer restores the newest backup (`personal-cloud restore`): the VPS holds that data anyway.
 * A batch that commits a backup's `manifest.json` records the time; ops-v1 reports `vps_backup_age_hours` and the warning
 * `vps_backup_stale` once no backup committed for VPS_STALE_MS (counted from the first time the key was seen, before the
 * first backup).
 * Once one backup committed, the monthly restore drill (drill.ts) restores the newest like every other copy.
 * Kept free of `cloudflare:workers` so Node tests import it.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { Client_Access } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { digest } from './keys.ts';
import type { ClientRow } from './store.ts';
import type { Operation } from './usage.ts';

/** The drill's and the counters' name for the VPS's copies. */
export const VPS_APP = 'vps';
export const VPS_NAMESPACE = 'vps-copies';
/** The usage counters' client id: never a generated `clients/{uuid}` id. */
export const VPS_CLIENT_ID = 'vps-backup';
/** vps_backup_stale after this long without a committed backup: a missed day and a half. */
export const VPS_STALE_MS = 36 * 3_600_000;
/** The KV key of {since, at}. */
export const VPS_KEY = 'vps_backup';
const KEY = /^sto_[A-Za-z0-9_-]{43}$/;
const MANIFEST = /^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/manifest\.json$/;
const OPERATIONS: ReadonlySet<Operation> = new Set(['batch_create', 'stat', 'list', 'get']);

export interface VpsBackupState {
  /** When this object first saw the key: the stale clock's start before the first backup. */
  readonly since: number;
  /** When a batch last committed a backup's manifest; null before the first. */
  readonly at: number | null;
}

type Kv = Pick<DurableObjectStorage['kv'], 'get' | 'put'>;

export function vpsState(kv: Pick<Kv, 'get'>): VpsBackupState | null {
  return kv.get<VpsBackupState>(VPS_KEY) ?? null;
}

/** Starts the stale clock the first time the key is configured; leaves a started one alone. */
export function vpsConfigured(kv: Kv, key: string | undefined, now: number): void {
  if (key === undefined || !KEY.test(key) || vpsState(kv) !== null) return;
  kv.put(VPS_KEY, { since: now, at: null } satisfies VpsBackupState);
}

/** The fixed client when `hash` is the configured key's digest; null for any other key or without one. */
export async function vpsClient(key: string | undefined, hash: string): Promise<ClientRow | null> {
  if (key === undefined || !KEY.test(key) || hash !== (await digest(key))) return null;
  return {
    id: VPS_CLIENT_ID,
    label: 'VPS backup',
    namespace: VPS_NAMESPACE,
    access: Client_Access.READ_WRITE,
    token_sha256: hash,
    create_time: 0,
    revoked: 0,
    last_use_time: 0,
  };
}

export function vpsAllowed(operation: Operation): boolean {
  return OPERATIONS.has(operation);
}

/** Whether a committed batch held a backup's manifest: its X-Storage-Batch names `backups/<time>/manifest.json`. */
export function manifestCommitted(header: string | null): boolean {
  if (header === null) return false;
  try {
    const value = JSON.parse(header) as unknown;
    if (typeof value !== 'object' || value === null || !('objects' in value) || !Array.isArray(value.objects))
      return false;
    return (value.objects as unknown[]).some(
      (object) =>
        typeof object === 'object' &&
        object !== null &&
        'key' in object &&
        typeof object.key === 'string' &&
        MANIFEST.test(object.key),
    );
  } catch {
    return false;
  }
}

export function vpsCommitted(kv: Kv, now: number): void {
  const state = vpsState(kv);
  kv.put(VPS_KEY, { since: state?.since ?? now, at: now } satisfies VpsBackupState);
}

/** ops-v1: `vps_backup_age_hours` once a backup committed, and `vps_backup_stale` (warning, metric `has_backup`). */
export function vpsOps(state: VpsBackupState | null, now: number) {
  const counters: Record<string, number> = {};
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] = [];
  if (state === null) return { counters, signals };
  if (state.at !== null) counters.vps_backup_age_hours = Math.max(Math.floor((now - state.at) / 3_600_000), 0);
  if (now - (state.at ?? state.since) > VPS_STALE_MS) {
    signals.push({
      code: 'vps_backup_stale',
      severity: Severity.WARNING,
      metrics: { has_backup: state.at === null ? 0 : 1 },
    });
  }
  return { counters, signals };
}
