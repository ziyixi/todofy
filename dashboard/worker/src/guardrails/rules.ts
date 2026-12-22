/**
 * Item and rule (docs/design.md §14, the private policy's rule semantics): what the agent may do with an item is what
 * the rule that applies to it says (ops-policy.ts applicableRule: its source's rules first, then the any-app ones, the
 * first whose conditions and explaining codes hold), never what a call names. A T1 operation runs only under a `t1_op`
 * rule naming it; a T2 proposal only under a `t2_proposal` rule naming it; a fix plan's runtime operation only if the
 * rule names it (its proposal's operation or its plan's `ops`), in the app the rule says (`op_app`: the rule's own app
 * by default, or Home for Home's operations on any app's item). An operation acts on the item's own object, never on
 * one the agent names. The owner's questions (`owner_question`) match no rule: a plan for one may name a T2 operation
 * of the item's own app, approved only on Home.
 *
 * An operation is offered when the policy lists it, it is not `planned`, and the registry declares it for its app
 * (app.toml `[[operations]]`); one the policy does not list at all is outside the catalog (a T3 request).
 *
 * A code change that touches a guarded path is approved only on Home: one of its files (its `scope`) that an entry of
 * the policy's `guarded_paths` covers. An entry is a path pattern by segments: `**` matches any number of segments,
 * `*` any characters within one; it covers the files it matches and everything under them.
 */
import type { Item } from '../items/schema.ts';
import {
  applicableRule,
  isNotionReplicaOp,
  notionReplicaOnly,
  type OpsPolicy,
  type PolicyOp,
  type PolicyPlan,
  type PolicyRule,
} from '../ops-policy.ts';
import type { OperationDef, RegistryDef } from '../registry-types.ts';
import type { GuardRefusal } from './schema.ts';

/** Home's own app in the policy and the registry (its operations' and its rules' `app`), and its item source. */
export const HOME_APP = 'home';
export const HOME_SOURCE = 'dashboard';
/** The owner's questions relayed by the assistant (`ops_command`): an item no rule matches. */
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

/** Whether only Home, with the owner's passkey, may approve or run `app`'s `op`. */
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
 * is counted too, since a fix run might read it as everything under it.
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

/** The app a rule's operation runs in: its `op_app`, or the rule's own app. */
export function opAppOf(rule: PolicyRule): string {
  const what = rule.disposition;
  return (what.kind === 't1_op' || what.kind === 't2_proposal') && what.op_app !== null ? what.op_app : rule.app;
}

/**
 * The app an operation of the policy's `app` is recorded against on the item side (an option's `target`): the item
 * source Home writes for its own operations, the app otherwise.
 */
export function sourceOf(app: string): string {
  return app === HOME_APP ? HOME_SOURCE : app;
}

/** The policy app of an option's `target` (sourceOf's inverse). */
export function appOfSource(source: string): string {
  return source === HOME_SOURCE ? HOME_APP : source;
}

/** The rule that applies to `item` now (`open`: the codes of its source's other open items). */
export function ruleOf(
  policy: OpsPolicy,
  item: Pick<Item, 'app' | 'code' | 'evidence'>,
  open: ReadonlySet<string>,
): PolicyRule | null {
  return item.code === OWNER_QUESTION ? null : applicableRule(policy, item, open);
}

/** Checks that the cited `ruleId` is the rule that applies (or, with none applying, that none is cited). */
export function citesRule(rule: PolicyRule | null, ruleId: string | undefined): boolean {
  return rule === null ? ruleId === undefined : ruleId === rule.id;
}

/**
 * The runtime operations a fix plan for `item` may recommend (`<target>:<op>`, the target as items/schema.ts
 * PlanOption writes it): the proposal's operation of a `t2_proposal` rule, the plan `ops` of a `needs_owner` rule or of
 * a `t1_op` rule's fallback, in the rule's app; for an owner's question, the offered T2 operations of the item's own
 * app; none otherwise. Newsletter's Notion operations only on an item that holds Notion replica writes alone
 * (ops-policy.ts NOTION_REPLICA_OPS), an owner's question never.
 */
export function runtimeOps(
  policy: OpsPolicy,
  registry: RegistryDef,
  item: Pick<Item, 'app' | 'code' | 'evidence'>,
  rule: PolicyRule | null,
): Set<string> {
  const allowed = new Set<string>();
  const add = (app: string, op: string): void => {
    if (isNotionReplicaOp(app, op) && !notionReplicaOnly(item)) return;
    const found = lookupOp(policy, registry, app, op);
    if (found.ok && found.op.policy.tier === 'T2') allowed.add(`${sourceOf(app)}:${op}`);
  };
  if (rule === null) {
    if (item.code !== OWNER_QUESTION) return allowed;
    const app = appOfSource(item.app);
    for (const op of policy.ops) if (op.app === app) add(app, op.op);
    return allowed;
  }
  const what = rule.disposition;
  const plan: PolicyPlan | null = what.kind === 'needs_owner' ? what : what.kind === 't1_op' ? what.then : null;
  if (what.kind === 't2_proposal') add(opAppOf(rule), what.op);
  if (plan !== null) for (const op of plan.ops) add(rule.app, op);
  return allowed;
}

/**
 * The object an operation of `def` acts on for `item`: none (null) for an operation without a target kind, the item's
 * own object for one with (never one the caller names); undefined when such an operation meets an app-wide item.
 */
export function targetOf(def: OperationDef, item: Pick<Item, 'object'>): string | null | undefined {
  if (def.target === null) return null;
  return item.object === '' ? undefined : item.object;
}

/** The most automatic attempts per item and rule: the rule's own bound within the policy's. */
export function attemptsAllowed(policy: OpsPolicy, rule: PolicyRule): number {
  const what = rule.disposition;
  const own = what.kind === 't1_op' || what.kind === 't2_proposal' ? what.max_attempts : 0;
  return Math.min(own, policy.policy.attempts.max_per_item_rule);
}
