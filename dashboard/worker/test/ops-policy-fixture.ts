/**
 * Synthetic compiled OPS_POLICY values for the tests. fixtures/ops-policy.json was written by the private generator's own
 * serialization from synthetic documents (none of its values is the private policy's): Python's json.dumps with sorted
 * keys and compact separators, and the SHA-256 of the rest. Edits of it are compiled again here, as the generator would.
 */
import raw from './fixtures/ops-policy.json?raw';
import { canonicalJson } from '../src/ops-policy.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = Record<string, Json>;

/** The committed fixture, byte for byte. */
export const POLICY_RAW: string = raw;

/** The fixture's content without its hash. */
export function content(): JsonObject {
  const value = JSON.parse(POLICY_RAW) as JsonObject;
  delete value.sha256;
  return value;
}

/** The object at `path` below `value` (keys and indexes); throws when there is none. */
export function at(value: Json, ...path: (string | number)[]): JsonObject {
  let current: Json | undefined = value;
  for (const key of path) {
    current =
      Array.isArray(current) && typeof key === 'number'
        ? current[key]
        : current !== null && typeof current === 'object' && !Array.isArray(current) && typeof key === 'string'
          ? current[key]
          : undefined;
  }
  if (current === null || current === undefined || typeof current !== 'object' || Array.isArray(current))
    throw new Error('no synthetic object there');
  return current;
}

/** The list at `path` below `value`. */
export function listAt(value: Json, ...path: (string | number)[]): Json[] {
  const key = path[path.length - 1];
  const parent = at(value, ...path.slice(0, -1));
  const found = typeof key === 'string' ? parent[key] : undefined;
  if (!Array.isArray(found)) throw new Error('no synthetic list there');
  return found;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** `value` compiled as the generator writes it: sorted, compact, with the hash of the rest. */
export async function compile(value: JsonObject): Promise<string> {
  const body = { ...value };
  delete body.sha256;
  return canonicalJson({ ...body, sha256: await sha256(canonicalJson(body)) });
}

/** The fixture edited by `edit`, compiled again. */
export async function edited(edit: (value: JsonObject) => void): Promise<string> {
  const value = content();
  edit(value);
  return compile(value);
}
