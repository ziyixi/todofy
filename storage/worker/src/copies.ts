/**
 * The second copies Storage holds and what their restore drills say, for the console: those of the apps
 * BACKUP_OBJECT_CALLERS admits (Storage's own among them), the fixed backup clients' and, last, Storage's own backup in
 * its bucket, which its own restore drills. Read from the drills' own state (drill.ts, restore.ts, code-backup.ts);
 * nothing here reaches the provider.
 */
import type { DrillRecord } from '@ziyixi/backup-kit';
import { CODE_CLIENT_ID, CODE_NAMESPACE, type CodeBackupState } from './code-backup.ts';
import { DRILL_EXCLUDED, INCONCLUSIVE, provenBackup, SELF, type DrillState } from './drill.ts';
import { KV_APP, KV_NAMESPACE, type KvBackupState } from './kv-backup.ts';
import { VPS_APP, VPS_NAMESPACE, type VpsBackupState } from './vps-backup.ts';

export type CopyDrill = 'waiting' | 'passed' | 'failed' | 'elsewhere';

export interface CopyFacts {
  readonly app: string;
  /** Empty for Storage's own backup in its bucket. */
  readonly namespace: string;
  readonly drill: CopyDrill;
  /** Milliseconds; 0 before the first. */
  readonly drillTime: number;
  readonly passTime: number;
  /** The backup the last passed drill restored; empty when not known. */
  readonly proven: string;
  readonly reason: string;
  readonly tables: number;
  readonly rows: number;
  readonly files: number;
  readonly bytes: number;
}

export interface CopySources {
  /** App to namespace (backup-callers.ts). */
  readonly callers: ReadonlyMap<string, string>;
  /** Absent for a fixed client the deployment has no key for. */
  readonly vps?: VpsBackupState | null;
  readonly kv?: KvBackupState | null;
  readonly code?: CodeBackupState | null;
  readonly drills: DrillState | null;
  /** Storage's own drill; undefined when it does not run. */
  readonly own?: DrillRecord | undefined;
}

const NONE = { drillTime: 0, passTime: 0, proven: '', reason: '', tables: 0, rows: 0, files: 0, bytes: 0 } as const;

/** What drill.ts keeps of one app; a drill that could not run says nothing of the copy. */
function drilled(drills: DrillState | null, app: string, namespace: string): CopyFacts {
  const result = drills?.apps[app];
  if (result === undefined) return { ...NONE, app, namespace, drill: 'waiting' };
  const inconclusive = result.reason !== null && INCONCLUSIVE.has(result.reason);
  const passed = result.ok || (inconclusive && result.ok_at !== null);
  let drill: CopyDrill = passed ? 'passed' : 'failed';
  if (inconclusive && !passed) drill = 'waiting';
  return {
    app,
    namespace,
    drill,
    drillTime: result.at,
    passTime: result.ok_at ?? 0,
    proven: provenBackup(drills, app) ?? '',
    reason: result.reason ?? '',
    tables: result.tables,
    rows: result.rows,
    files: result.parts,
    bytes: result.bytes,
  };
}

/** The code backup's own workflow drills it and commits a marker, which only a passed drill writes. */
function codeCopy(state: CodeBackupState | null): CopyFacts {
  const at = state?.drill ?? 0;
  return {
    ...NONE,
    app: CODE_CLIENT_ID,
    namespace: CODE_NAMESPACE,
    drill: at > 0 ? 'passed' : 'waiting',
    drillTime: at,
    passTime: at,
  };
}

function ownCopy(record: DrillRecord): CopyFacts {
  const { last } = record;
  const code = last?.code ?? '';
  let drill: CopyDrill = 'waiting';
  if (last !== null) drill = code === '' ? 'passed' : 'failed';
  return {
    ...NONE,
    app: SELF,
    namespace: '',
    drill,
    drillTime: last?.finished_at ?? 0,
    passTime: record.last_passed_at ?? 0,
    proven: record.passed_backup ?? '',
    reason: code,
    rows: last?.rows ?? 0,
  };
}

/** Every copy in app order, then Storage's own backup in its bucket. */
export function copyFacts(sources: CopySources): CopyFacts[] {
  const { callers, drills, vps, kv, code, own } = sources;
  const copies = [...callers].map(([app, namespace]) =>
    DRILL_EXCLUDED.has(app)
      ? { ...NONE, app, namespace, drill: 'elsewhere' as const }
      : drilled(drills, app, namespace),
  );
  if (vps !== undefined) copies.push(drilled(drills, VPS_APP, VPS_NAMESPACE));
  if (kv !== undefined) copies.push(drilled(drills, KV_APP, KV_NAMESPACE));
  if (code !== undefined) copies.push(codeCopy(code));
  copies.sort((a, b) => (a.app < b.app ? -1 : 1));
  return own === undefined ? copies : [...copies, ownCopy(own)];
}
