/**
 * The KV store's fixed create-only machine client: writes content-addressed objects (`objects/<sha256>`), immutable
 * manifests (`manifests/<YYYY-MM-DDTHHMMSSZ>-<base|delta>.json`), and rolling deletion manifests
 * (`.storage-cleanup/<manifest id>.json`) into the `kv-copies` namespace using a key derived at deploy from the Fleet
 * report key (deploy-vars.mjs, HKDF-SHA256). Like `vps-backup.ts` and `code-backup.ts`, this client can only create
 * batches, stat, list, and read — never replace (`PUT`) and never delete directly. When `BACKUP_ROLLING_RETENTION`
 * lists `kv-copies`, committing `.storage-cleanup/<manifest id>.json` starts `cleanup.ts` (verifying any drill-proven
 * backup is rooted and moving retired objects through the 14-day `.storage-trash/` grace period).
 * Kept free of `cloudflare:workers` so Node tests import it.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type { ClientRow } from './store.ts';
import { batchKeys, fixedClient, machineKey } from './vps-backup.ts';

export const KV_APP = 'kv';
export const KV_NAMESPACE = 'kv-copies';
export const KV_CLIENT_ID = 'kv-backup';
export const KV_KEY = 'kv_backup';
/** kv_backup_stale after this long without a committed base or delta manifest: a missed day and a half. */
export const KV_STALE_MS = 36 * 3_600_000;
export const KV_MANIFEST_FORMAT = 'kv-backup-v1';

export const KV_BASE_MANIFEST = /^manifests\/\d{4}-\d{2}-\d{2}T\d{6}Z-base\.json$/;
export const KV_DELTA_MANIFEST = /^manifests\/\d{4}-\d{2}-\d{2}T\d{6}Z-delta\.json$/;
export const KV_ANY_MANIFEST = /^manifests\/\d{4}-\d{2}-\d{2}T\d{6}Z-(?:base|delta)\.json$/;
export const KV_OBJECT_KEY = /^objects\/[0-9a-f]{64}$/;
export const KV_CLEANUP_MANIFEST = /^\.storage-cleanup\/([a-z0-9][a-z0-9-]{7,63})\.json$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface KvBackupState {
  readonly since: number;
  readonly at: number | null;
}

export interface KvManifestObject {
  readonly key: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface KvManifest {
  readonly format: typeof KV_MANIFEST_FORMAT;
  readonly kind: 'base' | 'delta';
  readonly created_at: string;
  readonly base_manifest: string | null;
  readonly objects: readonly KvManifestObject[];
}

type Kv = Pick<DurableObjectStorage['kv'], 'get' | 'put'>;

export function kvState(kv: Pick<Kv, 'get'>): KvBackupState | null {
  return kv.get<KvBackupState>(KV_KEY) ?? null;
}

/** Starts the stale clock the first time the key is configured; leaves a started one alone. */
export function kvConfigured(kv: Kv, key: string | undefined, now: number): void {
  if (!machineKey(key) || kvState(kv) !== null) return;
  kv.put(KV_KEY, { since: now, at: null } satisfies KvBackupState);
}

/** The fixed create-only client for `kv-copies`; null for any other key or when unconfigured. */
export function kvClient(key: string | undefined, hash: string, previous?: string): Promise<ClientRow | null> {
  return fixedClient(key, hash, { id: KV_CLIENT_ID, label: 'KV store backup', namespace: KV_NAMESPACE }, previous);
}

/** Returns `'base'`, `'delta'`, or `null` according to whether a committed batch wrote a KV backup manifest. */
export function kvManifestCommitted(header: string | null): 'base' | 'delta' | null {
  const keys = batchKeys(header);
  if (keys.some((key) => KV_BASE_MANIFEST.test(key))) return 'base';
  if (keys.some((key) => KV_DELTA_MANIFEST.test(key))) return 'delta';
  return null;
}

/** Returns the manifest id when a committed batch wrote `.storage-cleanup/<manifest id>.json`, else `null`. */
export function kvCleanupCommitted(header: string | null): string | null {
  for (const key of batchKeys(header)) {
    const match = KV_CLEANUP_MANIFEST.exec(key);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

export function kvCommitted(kv: Kv, now: number): void {
  const state = kvState(kv);
  kv.put(KV_KEY, { since: state?.since ?? now, at: now } satisfies KvBackupState);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseKvManifestObject(item: unknown): KvManifestObject | null {
  if (!isRecord(item)) return null;
  if (typeof item.key !== 'string' || !KV_OBJECT_KEY.test(item.key)) return null;
  if (typeof item.bytes !== 'number' || !Number.isSafeInteger(item.bytes) || item.bytes < 0) return null;
  if (typeof item.sha256 !== 'string' || !SHA256.test(item.sha256) || item.key !== `objects/${item.sha256}`)
    return null;
  return { key: item.key, bytes: item.bytes, sha256: item.sha256 };
}

/** Parses and strictly validates a `kv-backup-v1` manifest JSON object; returns null if malformed. */
export function parseKvManifest(value: unknown): KvManifest | null {
  if (!isRecord(value) || value.format !== KV_MANIFEST_FORMAT) return null;
  if (value.kind !== 'base' && value.kind !== 'delta') return null;
  if (typeof value.created_at !== 'string' || Number.isNaN(Date.parse(value.created_at))) return null;
  const base = value.base_manifest ?? null;
  if (base !== null && (typeof base !== 'string' || !KV_BASE_MANIFEST.test(base))) return null;
  if (!Array.isArray(value.objects)) return null;
  const objects: KvManifestObject[] = [];
  for (const item of value.objects as unknown[]) {
    const parsed = parseKvManifestObject(item);
    if (parsed === null) return null;
    objects.push(parsed);
  }
  return { format: KV_MANIFEST_FORMAT, kind: value.kind, created_at: value.created_at, base_manifest: base, objects };
}

/** Parses UTF-8 bytes of a `kv-backup-v1` manifest; returns null on decode/parse/validation error. */
export function parseKvManifestBytes(bytes: Uint8Array): KvManifest | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
    return parseKvManifest(parsed);
  } catch {
    return null;
  }
}

/** ops-v1: `kv_backup_age_hours` once a backup committed, and `kv_backup_stale` (warning, metric `has_backup`). */
export function kvOps(state: KvBackupState | null, now: number) {
  const counters: Record<string, number> = {};
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] = [];
  if (state === null) return { counters, signals };
  if (state.at !== null) counters.kv_backup_age_hours = Math.max(Math.floor((now - state.at) / 3_600_000), 0);
  if (now - (state.at ?? state.since) > KV_STALE_MS) {
    signals.push({
      code: 'kv_backup_stale',
      severity: Severity.WARNING,
      metrics: { has_backup: state.at === null ? 0 : 1 },
    });
  }
  return { counters, signals };
}
