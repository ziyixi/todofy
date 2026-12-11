/**
 * What an application key may write (README "Keys and write access"). A read-only key writes nothing; a read/write
 * key creates and replaces revision-matched; an append key creates (If-None-Match: * and batches) and replaces only a
 * key that matches one of its `update_keys` patterns (each `*` any run of characters, `/` included), which the owner
 * set when creating it: pointers such as a newest-backup marker, never the data they point at. Anything else is 403
 * WRITE_MODE_NOT_ALLOWED before an upload. The deployment's fixed keys, the VPS backup job's and the code backup's
 * (vps-backup.ts, code-backup.ts), are append keys without patterns.
 */
import { Code } from '@ziyixi/proto/rpc-status';
import { ClientSchema, Client_Access } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { formatMatches } from '@ziyixi/proto/wire-json';
import { failure } from './errors.ts';
import type { ClientRow } from './store.ts';

/** A key holds at most this many patterns (client.proto `update_keys`). */
export const MAX_UPDATE_KEYS = 8;

/** A pattern: the KeyPattern format, with a character other than `*` and `/`, and no empty, `.` or `..` segment. */
export function keyPattern(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    formatMatches(ClientSchema.file, 'KeyPattern', value) &&
    /[^*/]/.test(value) &&
    value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/** A list of distinct patterns, at most MAX_UPDATE_KEYS; null when it is not one. */
export function patternList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_UPDATE_KEYS || !value.every(keyPattern)) return null;
  return new Set(value).size === value.length ? value : null;
}

/** The patterns a row holds (JSON text); none when unreadable. */
export function updateKeys(row: { readonly update_keys?: string }): string[] {
  try {
    return patternList(JSON.parse(row.update_keys ?? '[]')) ?? [];
  } catch {
    return [];
  }
}

/** Whether `key` matches `pattern`: `*` stands for any run of characters, `/` included (a pattern's other characters,
 * KeyPattern's, are literal in a regular expression but `.`). */
export function keyMatches(pattern: string, key: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replaceAll('.', '\\.'))
    .join('.*');
  return new RegExp('^' + source + '$').test(key);
}

/** Whether the key writes at all (creates): read/write and append. */
export function canWrite(client: Pick<ClientRow, 'access'>): boolean {
  return client.access === Client_Access.READ_WRITE || client.access === Client_Access.APPEND;
}

/** Refuses a write the key may not make: READ_ONLY for a key that writes nothing, WRITE_MODE_NOT_ALLOWED for an append
 * key's replacement of a key none of its patterns match. */
export function refuseWrite(
  client: Pick<ClientRow, 'access'> & { readonly update_keys?: string },
  key: string,
  replacing: boolean,
): void {
  if (!canWrite(client)) throw failure(Code.PERMISSION_DENIED, 'READ_ONLY');
  if (
    replacing &&
    client.access === Client_Access.APPEND &&
    !updateKeys(client).some((pattern) => keyMatches(pattern, key))
  )
    throw failure(Code.PERMISSION_DENIED, 'WRITE_MODE_NOT_ALLOWED');
}
