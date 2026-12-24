/**
 * The two switches (docs/design.md §14), a document of HomeState's `state` table.
 *
 * - The agent mode (`off`, `read_only`, `allow_t1`) covers the repair run and the operations Home runs by an error's
 *   card; the MCP command switch (`off`, `read_only`, `allow`) covers `/ops-owner`'s writes. Each holds the value last stored, the policy's default
 *   until then; the value in effect is never above what the policy's state allows (ops-policy.ts effectiveAgentMode,
 *   effectiveCommandSwitch).
 * - Through a connection a switch only goes down. Up is a Home-only change that takes the owner's passkey on Home
 *   (gate.ts setSwitch, `raise`): no connection raises one.
 * - Home lowers a switch to read-only by itself for the policy's automatic triggers (READ_ONLY_TRIGGERS): it never
 *   raises one doing so.
 */
import {
  effectiveAgentMode,
  effectiveCommandSwitch,
  type AgentMode,
  type CommandSwitch,
  type PolicyState,
} from '../ops-policy.ts';
import type { Via } from '../items/schema.ts';

export type SwitchName = 'agent_mode' | 'mcp_command';
export type SwitchValue = AgentMode | CommandSwitch;

/** The order of each switch's values, lowest first. */
export const SWITCH_ORDER: Readonly<Record<SwitchName, readonly SwitchValue[]>> = {
  agent_mode: ['off', 'read_only', 'allow_t1'],
  mcp_command: ['off', 'read_only', 'allow'],
};

/**
 * What lowers a switch to read-only by itself, when the policy's `auto_read_only` list for that switch names it: a
 * request only Home may make, through a connection.
 */
export const READ_ONLY_TRIGGERS = ['forbidden_request'] as const;
export type ReadOnlyTrigger = (typeof READ_ONLY_TRIGGERS)[number];

export const SWITCHES_KEY = 'ops_switches';

/** A stored switch value: when, through which connection (`system`: Home's own trigger) and why. */
export interface StoredSwitch {
  readonly value: SwitchValue;
  readonly at: number;
  readonly via: Via | 'system';
  readonly reason: string;
}

/** Who lowers a switch and why, as a stored switch keeps them. */
export type SwitchChange = Pick<StoredSwitch, 'via' | 'reason'>;

export type SwitchesDoc = Partial<Record<SwitchName, StoredSwitch>>;

export function isSwitchName(value: unknown): value is SwitchName {
  return value === 'agent_mode' || value === 'mcp_command';
}

/** The lower of two values of `name`. */
export function lowerOf(name: SwitchName, a: SwitchValue, b: SwitchValue): SwitchValue {
  const order = SWITCH_ORDER[name];
  return order.indexOf(a) <= order.indexOf(b) ? a : b;
}

export function isSwitchValue(name: SwitchName, value: unknown): value is SwitchValue {
  return typeof value === 'string' && (SWITCH_ORDER[name] as readonly string[]).includes(value);
}

/** HomeState's `state` documents: the stored JSON value of a key (null: none), and its write. */
export interface DocStore {
  doc(key: string): unknown;
  putDoc(key: string, value: unknown, now: number): void;
}

export class Switches {
  private readonly docs: DocStore;

  constructor(docs: DocStore) {
    this.docs = docs;
  }

  stored(): SwitchesDoc {
    const doc = this.docs.doc(SWITCHES_KEY);
    return doc === null ? {} : (doc as SwitchesDoc);
  }

  /** The value of `name` in effect under the policy's `state`. */
  effective(name: SwitchName, state: PolicyState): SwitchValue {
    const stored = this.stored()[name]?.value;
    return name === 'agent_mode'
      ? effectiveAgentMode(state, stored as AgentMode | undefined)
      : effectiveCommandSwitch(state, stored as CommandSwitch | undefined);
  }

  /**
   * Stores `name` as the lower of `to` and its value now (stored, or the policy's default), so lowering never raises
   * it. Without a valid policy and nothing stored there is no value to lower from: only the lowest (`off`) is stored,
   * since any other could stand above the default of the policy that comes back. Nothing is stored when it equals the
   * stored value: when, through which connection and why the switch last changed stay.
   */
  lower(name: SwitchName, to: SwitchValue, state: PolicyState, { via, reason }: SwitchChange, now: number): void {
    const doc = this.stored();
    const stored = doc[name]?.value;
    const base = stored ?? state.policy?.policy.defaults[name];
    if (base === undefined && to !== 'off') return;
    const value = base === undefined ? to : lowerOf(name, base, to);
    if (value !== stored) this.docs.putDoc(SWITCHES_KEY, { ...doc, [name]: { value, at: now, via, reason } }, now);
  }

  /**
   * Stores `name` at `value`, above its value now too: only the owner's change on Home with a passkey for exactly it
   * (gate.ts setSwitch). The value in effect stays within what the policy's state allows.
   */
  raise(name: SwitchName, value: SwitchValue, via: Via, reason: string, now: number): void {
    const doc = this.stored();
    this.docs.putDoc(SWITCHES_KEY, { ...doc, [name]: { value, at: now, via, reason } }, now);
  }

  /** Lowers `name` to read-only for `trigger` when the policy lists it for that switch; answers whether it lists it. */
  trigger(name: SwitchName, trigger: ReadOnlyTrigger, state: PolicyState, now: number): boolean {
    const listed = state.policy?.policy.auto_read_only[name].includes(trigger) ?? false;
    if (listed) this.lower(name, 'read_only', state, { via: 'system', reason: trigger }, now);
    return listed;
  }
}
