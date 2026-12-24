/**
 * Operations and paths (docs/design.md §14): what may run, and what a change touches.
 *
 * An operation is offered when the policy lists it, it is not `planned`, and the registry declares it for its app
 * (app.toml `[[operations]]`); one the policy does not list at all is outside the catalog. It acts on the item's own
 * object, never on one a caller names.
 *
 * The policy's `guarded_paths` name what a repair never changes by itself: who may log in, what a key may do, the
 * repair system's own brakes, budgets and deletion of data are the owner's. (What another Claude reviews before a repair
 * merges is the private gate's own list, docs/ci-cd.md "Repairs without the owner".) An entry is
 * a path pattern by segments: `**` matches any number of segments, `*` any characters within one; it covers the files it
 * matches and everything under them.
 */
import type { Item } from '../items/schema.ts';
import type { OpsPolicy, PolicyOp } from '../ops-policy.ts';
import type { OperationDef, RegistryDef } from '../registry-types.ts';
import type { GuardRefusal } from './schema.ts';

/** Home's own app in the policy and the registry (its operations' `app`), and its item source. */
export const HOME_APP = 'home';
export const HOME_SOURCE = 'dashboard';
/** The owner's questions relayed by the assistant (`ops_command`): an item without a condition or a card. */
export const OWNER_QUESTION = 'owner_question';

/** An operation the policy lists and the registry declares: what may run. */
export interface Offered {
  readonly policy: PolicyOp;
  readonly def: OperationDef;
}

export type OpLookup =
  | { readonly ok: true; readonly op: Offered }
  | { readonly ok: false; readonly code: Extract<GuardRefusal, 'op_unknown' | 'not_available'> };

/** Operation `op` of `app`: offered, not yet available (planned or not declared), or unknown (outside the catalog). */
export function lookupOp(policy: OpsPolicy, registry: RegistryDef, app: string, op: string): OpLookup {
  const listed = policy.ops.find((entry) => entry.app === app && entry.op === op);
  if (listed === undefined) return { ok: false, code: 'op_unknown' };
  const def = registry.operations.find((operation) => operation.entry === app && operation.id === op);
  if (listed.planned || def === undefined) return { ok: false, code: 'not_available' };
  return { ok: true, op: { policy: listed, def } };
}

/** Whether only the owner on Home, with the passkey, may run `app`'s `op`. */
export function isHomeOnly(policy: OpsPolicy, app: string, op: string): boolean {
  return policy.policy.home_only.ops.some((entry) => entry.app === app && entry.op === op);
}

/** Whether one segment pattern (`*`: any characters) matches a path segment. */
function segmentMatches(pattern: string, segment: string): boolean {
  if (!pattern.includes('*')) return pattern === segment;
  const parts = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`).test(segment);
}

/** Whether the pattern's segments match the path's first segments (all of them, or a directory the rest is under). */
function coversSegments(pattern: readonly string[], path: readonly string[]): boolean {
  const [head, ...rest] = pattern;
  if (head === undefined) return true;
  if (head === '**') return coversSegments(rest, path) || (path.length > 0 && coversSegments(pattern, path.slice(1)));
  const [first, ...after] = path;
  return first !== undefined && segmentMatches(head, first) && coversSegments(rest, after);
}

/** Whether the guarded-path entry `pattern` covers the repository file `path`. */
export function coversPath(pattern: string, path: string): boolean {
  return coversSegments(pattern.split('/'), path.split('/'));
}

/**
 * Whether the guarded-path entry `pattern` covers the scope entry `path`, or `path` names a directory on the way to what
 * it covers: its segments begin the entry's fixed start (the segments before its first `**`, a `*` within one
 * matching), which goes on past them. A scope entry names a file; one that names a directory leading to a guarded entry
 * is counted too, since a repair run might read it as everything under it.
 */
export function touchesPath(pattern: string, path: string): boolean {
  if (coversPath(pattern, path)) return true;
  const segments = pattern.split('/');
  const fixed = segments.indexOf('**') === -1 ? segments : segments.slice(0, segments.indexOf('**'));
  const parts = path.split('/');
  return (
    parts.length <= fixed.length &&
    segments.length > parts.length &&
    parts.every((part, index) => segmentMatches(fixed[index] ?? '', part))
  );
}

/** Whether a code change's `scope` touches a guarded path of the policy (touchesPath). */
export function touchesGuarded(policy: OpsPolicy, scope: readonly string[]): boolean {
  return scope.some((path) => policy.policy.home_only.guarded_paths.some((pattern) => touchesPath(pattern, path)));
}

/** The item source of the policy's `app`: Home's own for its operations, the app otherwise. */
export function sourceOf(app: string): string {
  return app === HOME_APP ? HOME_SOURCE : app;
}

/** The policy app of an item source (sourceOf's inverse). */
export function appOfSource(source: string): string {
  return source === HOME_SOURCE ? HOME_APP : source;
}

/**
 * The object an operation of `def` acts on for `item`: none (null) for an operation without a target kind, the item's
 * own object for one with (never one the caller names); undefined when such an operation meets an app-wide item.
 */
export function targetOf(def: OperationDef, item: Pick<Item, 'object'>): string | null | undefined {
  if (def.target === null) return null;
  return item.object === '' ? undefined : item.object;
}
