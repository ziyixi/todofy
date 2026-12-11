/**
 * The code backup's fixed machine client (docs/code-backup.md). The daily GitHub Actions workflow `code-backup.yml`
 * writes both code repositories (git bundles, their GitHub records and release assets) into the namespace
 * `code-copies`, through the ordinary machine route, with a key no owner console made: like the VPS backup's
 * (vps-backup.ts), the deployment derives it from the Fleet report key under its own info string and puts only the
 * result here as the Worker secret CODE_BACKUP_KEY. It has the VPS key's rights: create batches, stat, list and read in
 * its namespace; nothing it does replaces or deletes an object.
 *
 * A batch that commits a run's manifest (`backups/<month>/<time>/manifest.json`) records the backup's time, one that
 * commits a drill marker (`drills/<year>/<time>.json`, written only after the job restored that run from Storage) the
 * drill's. ops-v1 reports `code_backup_age_hours` and `code_drill_age_hours`, and the warnings `code_backup_stale` (no
 * backup for CODE_STALE_MS) and `code_drill_stale` (no passed drill for CODE_DRILL_STALE_MS), each counted from the first
 * time this object saw the key. Kept free of `cloudflare:workers` so Node tests import it.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type { ClientRow } from './store.ts';
import { batchKeys, fixedClient, machineKey } from './vps-backup.ts';

export const CODE_NAMESPACE = 'code-copies';
/** The usage counters' client id: never a generated `clients/{uuid}` id. */
export const CODE_CLIENT_ID = 'code-backup';
/** code_backup_stale after this long without a committed run: a missed day and a half. */
export const CODE_STALE_MS = 36 * 3_600_000;
/** code_drill_stale after this long without a passed drill (every run drills; a failed one fails the run at once). */
export const CODE_DRILL_STALE_MS = 8 * 86_400_000;
/** The KV key of {since, at, drill}. */
export const CODE_KEY = 'code_backup';
const RUN = /^backups\/\d{4}-\d{2}\/\d{4}-\d{2}-\d{2}T\d{6}Z\/manifest\.json$/;
const DRILL = /^drills\/\d{4}\/\d{4}-\d{2}-\d{2}T\d{6}Z\.json$/;

export interface CodeBackupState {
  /** When this object first saw the key: both stale clocks' start before the first commit. */
  readonly since: number;
  /** When a batch last committed a run's manifest; null before the first. */
  readonly at: number | null;
  /** When a batch last committed a drill marker; null before the first. */
  readonly drill: number | null;
}

type Kv = Pick<DurableObjectStorage['kv'], 'get' | 'put'>;

export function codeState(kv: Pick<Kv, 'get'>): CodeBackupState | null {
  return kv.get<CodeBackupState>(CODE_KEY) ?? null;
}

/** Starts the stale clocks the first time the key is configured; leaves started ones alone. */
export function codeConfigured(kv: Kv, key: string | undefined, now: number): void {
  if (!machineKey(key) || codeState(kv) !== null) return;
  kv.put(CODE_KEY, { since: now, at: null, drill: null } satisfies CodeBackupState);
}

/**
 * The fixed client when `hash` is the digest of the configured key or, beside it, of the previous one (while the Fleet
 * key changes, CODE_BACKUP_KEY_PREVIOUS); null for any other key or without a configured one.
 */
export function codeClient(key: string | undefined, hash: string, previous?: string): Promise<ClientRow | null> {
  return fixedClient(key, hash, { id: CODE_CLIENT_ID, label: 'Code backup', namespace: CODE_NAMESPACE }, previous);
}

/** Records what a committed batch held: a run's manifest, a drill marker, both or neither. */
export function codeCommitted(kv: Kv, header: string | null, now: number): void {
  const keys = batchKeys(header);
  const run = keys.some((key) => RUN.test(key));
  const drill = keys.some((key) => DRILL.test(key));
  if (!run && !drill) return;
  const state = codeState(kv);
  kv.put(CODE_KEY, {
    since: state?.since ?? now,
    at: run ? now : (state?.at ?? null),
    drill: drill ? now : (state?.drill ?? null),
  } satisfies CodeBackupState);
}

const hours = (ms: number) => Math.max(Math.floor(ms / 3_600_000), 0);

/** ops-v1: the two ages once each committed, and code_backup_stale / code_drill_stale (warnings). */
export function codeOps(state: CodeBackupState | null, now: number) {
  const counters: Record<string, number> = {};
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] = [];
  if (state === null) return { counters, signals };
  if (state.at !== null) counters.code_backup_age_hours = hours(now - state.at);
  if (state.drill !== null) counters.code_drill_age_hours = hours(now - state.drill);
  if (now - (state.at ?? state.since) > CODE_STALE_MS)
    signals.push({ code: 'code_backup_stale', severity: Severity.WARNING, metrics: { has_backup: state.at ? 1 : 0 } });
  if (now - (state.drill ?? state.since) > CODE_DRILL_STALE_MS)
    signals.push({ code: 'code_drill_stale', severity: Severity.WARNING, metrics: { has_drill: state.drill ? 1 : 0 } });
  return { counters, signals };
}
