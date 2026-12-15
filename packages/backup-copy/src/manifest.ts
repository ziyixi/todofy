/**
 * Reading an app's manifest for a copy (copy.ts `CopySource.objects`): its JSON of the app's own format, and the parts
 * its families (tables, the KV keys) name, in order, or the parts its backup-kit verification already read. A copy
 * needs only each part's key and size; the app's verification checks the rest.
 */
import type { SourceObject } from './copy.ts';

/** A JSON object (an app reads its own manifest's sections with it too). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;
/** A size or count in a manifest: a safe integer, not negative. */
export const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The manifest's object when its text is JSON of `format`; null otherwise. */
export function manifestJson(text: string, format: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(value) && value.format === format ? value : null;
}

/**
 * The parts of `families` (a list of objects with `parts: [{key, bytes}]`) in their order, or `manifest_invalid` when it
 * is not such a list or a part's key is not under `prefix` (no part of this backup).
 */
export function familyParts(families: unknown, prefix: string): SourceObject[] | 'manifest_invalid' {
  if (!Array.isArray(families)) return 'manifest_invalid';
  const parts: SourceObject[] = [];
  for (const family of families as unknown[]) {
    if (!isRecord(family) || !Array.isArray(family.parts)) return 'manifest_invalid';
    for (const part of family.parts as unknown[]) {
      if (!isRecord(part) || typeof part.key !== 'string' || !part.key.startsWith(prefix) || !isCount(part.bytes))
        return 'manifest_invalid';
      parts.push({ key: part.key, bytes: part.bytes });
    }
  }
  return parts;
}

/**
 * The parts an app's backup-kit verification read from a manifest (`manifestParts`, each with its key and size), as
 * the copy's objects in their order; or its code of what is wrong, `too_many_parts` being the copy's
 * `too_many_objects`.
 */
export function partObjects(
  parts: readonly { readonly key: string; readonly bytes: number }[] | string,
): SourceObject[] | string {
  if (typeof parts === 'string') return parts === 'too_many_parts' ? 'too_many_objects' : parts;
  return parts.map((part) => ({ key: part.key, bytes: part.bytes }));
}
