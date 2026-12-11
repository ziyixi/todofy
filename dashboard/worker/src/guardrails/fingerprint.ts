/**
 * Plan ids and fingerprints (docs/design.md §14): the agent writes a fix plan's text and options; Home gives every
 * option its id, version and fingerprint, never the caller. An option's id is server-random, its version one more
 * than the item's last plan's, and its fingerprint the SHA-256 of its id, version, type, operation, target,
 * parameters and scope (a code change's files) and of the item's condition signature. An approval names an id and its
 * fingerprint, and Home computes the fingerprint again from the stored option and the item's current signature: a new
 * plan (new ids), another scope or a changed condition (another signature) voids what the owner saw.
 */
import { checkPlan, type FixPlan, type Item, type PlanOption, type Scalar } from '../items/schema.ts';
import { newId, sha256 } from './tokens.ts';

/** The fingerprint's form: its first 32 hex digits (128 bits). */
export const FINGERPRINT_DIGITS = 32;
const FORMAT = 'ops-plan-v2';

/** The option fields the fingerprint covers. */
export type Fingerprinted = Pick<PlanOption, 'plan_id' | 'version' | 'type' | 'op' | 'target' | 'params' | 'scope'>;

/** The fingerprint of `option` on an item whose condition signature is `signature`; the scope's order does not count. */
export async function fingerprintOf(option: Fingerprinted, signature: string): Promise<string> {
  const params = Object.entries(option.params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const scope = [...option.scope].sort();
  const text = JSON.stringify([
    FORMAT,
    option.plan_id,
    option.version,
    option.type,
    option.op,
    option.target,
    params,
    scope,
    signature,
  ]);
  return (await sha256(text)).slice(0, FINGERPRINT_DIGITS);
}

/** Whether the stored `option` still has the fingerprint the item's current signature gives it. */
export async function fingerprintHolds(option: PlanOption, item: Pick<Item, 'signature'>): Promise<boolean> {
  return (await fingerprintOf(option, item.signature)) === option.fingerprint;
}

/** A placeholder fingerprint for the shape check before the real ones are known. */
const placeholder = (index: number): string => index.toString(16).padStart(16, '0');

function options(plan: FixPlan): PlanOption[] {
  return [plan.recommendation, ...plan.alternatives];
}

/**
 * The agent's plan `draft` (a fix plan whose options carry no id, version or fingerprint) sealed for `item`: every
 * option a new id, the next version and its fingerprint. Null when the draft is not a complete plan of the closed
 * schema (items/schema.ts checkPlan) or names an id, a version or a fingerprint itself.
 */
export async function sealPlan(draft: unknown, item: Pick<Item, 'signature' | 'plan'>): Promise<FixPlan | null> {
  if (typeof draft !== 'object' || draft === null || Array.isArray(draft)) return null;
  const raw = draft as Record<string, unknown>;
  const drafts = [raw.recommendation, ...(Array.isArray(raw.alternatives) ? (raw.alternatives as unknown[]) : [])];
  const given = (option: unknown): boolean =>
    typeof option === 'object' &&
    option !== null &&
    ['plan_id', 'version', 'fingerprint'].some((key) => Object.hasOwn(option, key));
  if (drafts.some(given)) return null;
  const version = 1 + Math.max(0, ...(item.plan === null ? [] : options(item.plan).map((option) => option.version)));
  const stamp = (option: unknown, index: number): unknown =>
    typeof option === 'object' && option !== null
      ? { ...option, plan_id: newId('p'), version, fingerprint: placeholder(index) }
      : option;
  const shaped = checkPlan({
    ...raw,
    recommendation: stamp(raw.recommendation, 0),
    alternatives: Array.isArray(raw.alternatives)
      ? (raw.alternatives as unknown[]).map((option, index) => stamp(option, index + 1))
      : raw.alternatives,
  });
  if (shaped === null) return null;
  const seal = async (option: PlanOption): Promise<PlanOption> => ({
    ...option,
    fingerprint: await fingerprintOf(option, item.signature),
  });
  return checkPlan({
    ...shaped,
    recommendation: await seal(shaped.recommendation),
    alternatives: await Promise.all(shaped.alternatives.map(seal)),
  });
}

/** The option `planId` of the item's plan, or undefined. */
export function optionOf(item: Pick<Item, 'plan'>, planId: string): PlanOption | undefined {
  return item.plan === null ? undefined : options(item.plan).find((option) => option.plan_id === planId);
}

/** The parameters an option of a timed operation may carry: only `hours`, a whole number. */
export function hoursOf(params: Readonly<Record<string, Scalar>>): number | null | 'invalid' {
  const keys = Object.keys(params);
  if (keys.length === 0) return null;
  const hours = params.hours;
  return keys.length === 1 && typeof hours === 'number' && Number.isSafeInteger(hours) && hours >= 1
    ? hours
    : 'invalid';
}
