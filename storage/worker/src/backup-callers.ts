/**
 * BackupObjects' allowlist (backup-objects.ts): who may bind it and which namespace each caller gets. Kept free of
 * `cloudflare:workers` so Node tests import it directly.
 */
import { ClientSchema } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { formatMatches } from '@ziyixi/proto/wire-json';

/** At most this many callers in the allowlist. */
export const MAX_CALLERS = 32;
export const OWN_NAMESPACE = 'storage-copies';
const APP = /^[a-z][a-z0-9-]{0,31}$/;

/** What a caller's binding props say about it. */
export interface CallerProps {
  readonly app?: unknown;
  readonly namespace?: unknown;
}

/**
 * The allowlist from BACKUP_OBJECT_CALLERS: app name to namespace, one namespace per app and one app per namespace. A
 * value that is not exactly that admits no caller.
 */
export function callers(value: string | undefined): ReadonlyMap<string, string> {
  if (value === undefined || value === '') return new Map();
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (
      entries.length > MAX_CALLERS ||
      new Set(entries.map(([, namespace]) => namespace)).size !== entries.length ||
      !entries.every(
        ([app, namespace]) =>
          app !== 'storage' &&
          namespace !== OWN_NAMESPACE &&
          APP.test(app) &&
          typeof namespace === 'string' &&
          formatMatches(ClientSchema.file, 'Namespace', namespace),
      )
    ) {
      throw new Error('not an allowlist');
    }
    return new Map(entries as [string, string][]);
  } catch {
    console.error(JSON.stringify({ event: 'backup_objects_callers_invalid' }));
    return new Map();
  }
}

/** The local namespace joins drills and retention, without granting another BackupObjects caller. */
export function heldNamespaces(external: string | undefined, own: string | undefined): ReadonlyMap<string, string> {
  const allowed = callers(external);
  if (own === undefined) return allowed;
  if (own !== OWN_NAMESPACE) throw new Error('invalid_storage_copy_namespace');
  return new Map([...allowed, ['storage', own]]);
}

/** The caller's namespace: its props' app and namespace exactly as the allowlist pairs them; null otherwise. */
export function callerNamespace(allowlist: ReadonlyMap<string, string>, props: CallerProps | undefined): string | null {
  const app = props?.app,
    namespace = props?.namespace;
  // Storage uses the local copy reader directly. No service binding can act as Storage.
  if (typeof app !== 'string' || typeof namespace !== 'string' || app === 'storage' || namespace === OWN_NAMESPACE)
    return null;
  return allowlist.get(app) === namespace ? namespace : null;
}

/**
 * The namespaces whose old backups leave by rule, with no approval per run (Storage's own plan, copy-retention.ts, or
 * the owning app's: BackupObjects `retire` or a fixed backup client's `.storage-cleanup/` commit):
 * BACKUP_ROLLING_RETENTION, a JSON array of namespaces the allowlist or `extra` fixed backup namespaces admit. Each
 * batch still waits its grace period in the trash. A value that is not exactly that admits none.
 */
export function retentionNamespaces(
  value: string | undefined,
  allowlist: ReadonlyMap<string, string>,
  extra: Iterable<string> = [],
): ReadonlySet<string> {
  if (value === undefined || value === '') return new Set();
  try {
    const parsed = JSON.parse(value) as unknown;
    const given = new Set([...allowlist.values(), ...extra]);
    if (
      !Array.isArray(parsed) ||
      new Set(parsed).size !== parsed.length ||
      !parsed.every((namespace) => typeof namespace === 'string' && given.has(namespace))
    )
      throw new Error('not a list');
    return new Set(parsed as string[]);
  } catch {
    console.error(JSON.stringify({ event: 'backup_objects_retention_invalid' }));
    return new Set();
  }
}
