/**
 * What the handlers of an owner API ask of every request alike: the IDs in a resource name, the fields an update names,
 * a day of the calendar. A refusal is the common NOT_FOUND or BAD_REQUEST, which the app's transcoder puts into its words.
 */
import { FieldMaskError, updatePaths } from '@ziyixi/proto/field-mask';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { COMMON_REASONS } from './status.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function badRequest(message: string): never {
  throw new RpcError(COMMON_REASONS.BAD_REQUEST.code, 'BAD_REQUEST', message);
}

export function notFound(): never {
  const { code, message } = COMMON_REASONS.NOT_FOUND;
  throw new RpcError(code, 'NOT_FOUND', message);
}

/** The IDs of a resource name, where its pattern (`pieces/*`) has a star; each one as `id` wants it. */
export function namedIds(name: string, pattern: string, id: RegExp): string[] {
  const segments = name.split('/');
  const wanted = pattern.split('/');
  const fits = segments.every((segment, i) => (wanted[i] === '*' ? id.test(segment) : segment === wanted[i]));
  if (segments.length !== wanted.length || !fits) notFound();
  return segments.filter((_, i) => wanted[i] === '*');
}

/** The fields an update names (AIP-134), each one of `known`; all of them when it names none. */
export function namedFields<Field extends string>(
  mask: { readonly paths: readonly string[] } | undefined,
  known: readonly Field[],
): ReadonlySet<Field> {
  try {
    const paths = updatePaths(mask);
    const named = known.filter((field) => paths === '*' || paths.includes(field));
    if (paths !== '*' && named.length < paths.length) badRequest('update_mask names an unknown field');
    return new Set(named);
  } catch (error) {
    if (error instanceof FieldMaskError) badRequest(error.message);
    throw error;
  }
}

/** The first moment of a day written YYYY-MM-DD, in UTC (ms). */
export function dayStart(day: string): number {
  const at = DAY.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
  // Date.parse takes the 30th of February for a day of March.
  if (Number.isNaN(at) || !new Date(at).toISOString().startsWith(day)) badRequest('a day is not YYYY-MM-DD');
  return at;
}
