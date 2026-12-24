/**
 * The guardrails' test harness (src/guardrails/): HomeState's real schema on node:sqlite (backup-fixture.ts), the inbox
 * and the guardrails over it, and a synthetic policy compiled from the policy fixture with synthetic operations, rules
 * and registry declarations of its own (none of its values is the private policy's). Instants are fixed: the fixture's
 * zone is Asia/Tokyo, its ops-round slots 06:10 and 18:40 (window 3 minutes before to 35 after, lease 17 minutes) and
 * its fix-run slot 09:20 (2 before, 25 after). The owner's passkey proofs are a stand-in (FakeProofs) with
 * src/passkeys.ts's rules: one purpose, spent at the first check, expiring.
 */
import { expect } from 'vitest';
import type { ReadRows } from '../src/items/audit.ts';
import type { OpsSeverity } from '../src/api-types.ts';
import { ITEMS_MAX, type Item } from '../src/items/schema.ts';
import { ItemStore } from '../src/items/store.ts';
import type { FixSplits } from '../src/fix-splits.ts';
import { Guardrails, type LeaseRef } from '../src/guardrails/gate.ts';
import type { MergedScopeEnv, ScopeFetch } from '../src/guardrails/fix-grant.ts';
import { SWITCHES_KEY, type DocStore, type SwitchesDoc } from '../src/guardrails/switches.ts';
import { RepairWake, type WakeFetch } from '../src/guardrails/wake.ts';
import { inboxPolicy, parseOpsPolicy, type PolicyState } from '../src/ops-policy.ts';
import { hashProof, purposeKey, type PasskeyProofs, type PasskeyPurpose, type ProofCheck } from '../src/passkeys.ts';
import { toBase64Url } from '../src/webauthn.ts';
import { REGISTRY } from '../src/registry.ts';
import type { OperationDef, RegistryDef } from '../src/registry-types.ts';
import { homeStore, type SqliteStore } from './backup-fixture.ts';
import { at, edited, listAt, type Json, type JsonObject } from './ops-policy-fixture.ts';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** 18:40 in Tokyo on 2026-11-28: an ops-round slot. */
export const ROUND = Date.parse('2026-11-28T09:40:00Z');
/** 06:10 in Tokyo on 2026-11-29: the next slot. */
export const NEXT_ROUND = Date.parse('2026-11-28T21:10:00Z');
/** 09:20 in Tokyo on 2026-11-29: a fix-run slot. */
export const FIX = Date.parse('2026-11-29T00:20:00Z');

/** Synthetic declarations the tests' registry adds to the real one. */
const declared = (
  def: Pick<OperationDef, 'entry' | 'id' | 'tier' | 'undo' | 'until_max_hours' | 'target' | 'expected_signals'>,
): OperationDef => ({
  title: '合成操作',
  description: '测试用的合成操作。',
  method: 'run_op',
  effect_mode: null,
  per_utc_day: null,
  via: null,
  cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
  ...def,
});
export const TEST_REGISTRY: RegistryDef = {
  ...REGISTRY,
  operations: [
    ...REGISTRY.operations,
    declared({
      entry: 'mail-hero',
      id: 'synthetic_pause',
      tier: 'T2',
      undo: 'expires',
      until_max_hours: 20,
      target: null,
      expected_signals: [{ source: 'mail-hero', code: 'synthetic_paused' }],
    }),
    declared({
      entry: 'mail-hero',
      id: 'synthetic_retry',
      tier: 'T1',
      undo: 'idempotent',
      until_max_hours: null,
      target: 'plan',
      expected_signals: [],
    }),
    declared({
      entry: 'home',
      id: 'synthetic_switch',
      tier: 'T2',
      undo: 'manual',
      until_max_hours: null,
      target: null,
      expected_signals: [],
    }),
    declared({
      entry: 'mail-hero',
      id: 'synthetic_hold',
      tier: 'T1',
      undo: 'expires',
      until_max_hours: 16,
      target: null,
      expected_signals: [],
    }),
  ],
};

const rule = (id: string, app: string, source: string, signals: string[], disposition: JsonObject): JsonObject => ({
  app,
  disposition,
  id,
  security: false,
  signals,
  source,
});

/** The synthetic policy's documents: the fixture's, approved, with the tests' operations, rules and lists. */
export function basePolicy(value: JsonObject): void {
  value.status = 'approved';
  const policy = at(value, 'policy');
  policy.auto_read_only = { agent_mode: ['out_of_window', 'cap_exhausted'], mcp_command: ['forbidden_request'] };
  at(policy, 'home_only').ops = [
    { app: 'synthetic-infra', op: 'synthetic_repair' },
    { app: 'home', op: 'synthetic_switch' },
  ];
  at(policy, 'ops_command').ops = [
    { app: 'home', op: 'synthetic_refresh' },
    { app: 'mail-hero', op: 'synthetic_hold' },
    { app: 'mail-hero', op: 'synthetic_pause' },
  ];
  listAt(value, 'ops').push(
    {
      agent_per_day: 2,
      app: 'mail-hero',
      effects: [],
      expected_signals: [{ code: 'synthetic_paused', source: 'mail-hero' }],
      op: 'synthetic_pause',
      tier: 'T2',
      undo: 'expires',
      until_max_hours: 20,
    },
    { agent_per_day: 3, app: 'mail-hero', effects: [], op: 'synthetic_retry', tier: 'T1', undo: 'idempotent' },
    {
      agent_per_day: 1,
      app: 'home',
      effects: ['synthetic_effect_a'],
      op: 'synthetic_switch',
      tier: 'T2',
      undo: 'manual',
    },
    {
      agent_per_day: 2,
      app: 'mail-hero',
      effects: [],
      op: 'synthetic_hold',
      tier: 'T1',
      undo: 'expires',
      until_max_hours: 16,
    },
  );
  const then = { hint: 'Synthetic: read the step that failed.', plan: 'code_change' };
  listAt(value, 'rules').push(
    rule('R-mail-hero-44', 'mail-hero', 'mail-hero', ['synthetic_load'], {
      hours: 5,
      kind: 't1_op',
      max_attempts: 2,
      op: 'shed',
      then,
      verify: { expect: 'cleared' },
    }),
    rule('R-mail-hero-45', 'mail-hero', 'mail-hero', ['synthetic_stuck'], {
      hint: 'Synthetic: pause, then look.',
      hours: 6,
      kind: 't2_proposal',
      max_attempts: 1,
      op: 'synthetic_pause',
    }),
    rule('R-mail-hero-46', 'mail-hero', 'mail-hero', ['synthetic_plan_fail'], {
      kind: 't1_op',
      max_attempts: 2,
      op: 'synthetic_retry',
      then,
      verify: { expect: 'cleared' },
    }),
    rule('R-mail-hero-47', 'mail-hero', 'mail-hero', ['synthetic_slow'], {
      hint: 'Synthetic: pause it a while.',
      kind: 'needs_owner',
      ops: ['synthetic_pause'],
      plan: 'runtime_op',
    }),
    rule('R-home-44', 'home', '*', ['synthetic_drift'], {
      hint: 'Synthetic: switch it on Home.',
      kind: 'needs_owner',
      ops: ['synthetic_switch'],
      plan: 'runtime_op',
    }),
    rule('R-home-45', 'home', 'dashboard', ['ops_selftest'], {
      hint: 'Synthetic: the self-test path.',
      kind: 'needs_owner',
      plan: 'code_change',
    }),
  );
}

/** The compiled synthetic policy, `edit` applied after basePolicy, as Home reads it against `registry`. */
export async function policyState(
  edit: (value: JsonObject) => void = () => undefined,
  registry: RegistryDef = TEST_REGISTRY,
): Promise<PolicyState> {
  const policy = await parseOpsPolicy(
    await edited((value) => {
      basePolicy(value);
      edit(value);
    }),
    registry,
  );
  return { status: policy.status, policy };
}

/**
 * The owner's passkey proofs as the guardrails see them (PasskeyProofs): a proof this test issued for one purpose, valid
 * until its end and once; the first check spends it, a mismatched one too (src/passkeys.ts consumeProof). `checks`
 * lists the purposes the guardrails built, in order.
 */
export class FakeProofs implements PasskeyProofs {
  private readonly issued = new Map<string, { key: string | null; until: number; used: boolean }>();
  readonly checks: PasskeyPurpose[] = [];

  /** A proof for `purpose`, valid until `until`. */
  async issue(purpose: PasskeyPurpose, until = Number.MAX_SAFE_INTEGER): Promise<string> {
    const proof = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await hashProof(proof);
    if (hash === null) throw new Error('synthetic proof refused');
    this.issued.set(hash, { key: purposeKey(purpose), until, used: false });
    return proof;
  }

  consumeProof(hash: string, purpose: PasskeyPurpose, now: number): ProofCheck {
    this.checks.push(purpose);
    const entry = this.issued.get(hash);
    if (entry === undefined) return 'proof_unknown';
    if (entry.used) return 'proof_used';
    if (entry.until <= now) return 'proof_expired';
    entry.used = true;
    return entry.key !== null && entry.key === purposeKey(purpose) ? 'ok' : 'purpose_mismatch';
  }
}

export interface Harness {
  readonly store: SqliteStore;
  /** The owner's passkey proofs the guardrails spend (Home's approvals, switches up, incidents cleared). */
  readonly proofs: FakeProofs;
  readonly items: ItemStore;
  readonly guard: Guardrails;
  readonly readRows: ReadRows;
  readonly docs: DocStore;
  readonly wake: RepairWake;
  /** The policy state the inbox and the guardrails read; tests may replace it. */
  state: PolicyState;
}

export interface HarnessOptions {
  /** The private registration entries' app directories by entry id. */
  readonly fixRoots?: Readonly<Record<string, string>>;
  readonly fixSplits?: FixSplits;
  readonly fixGrantKey?: string | undefined;
  readonly mergedScopeEnv?: MergedScopeEnv | undefined;
  readonly scopeFetch?: ScopeFetch | undefined;
  /** REPAIR_WAKE_TOKEN (default: unset, no run is ever woken), and what answers the wake's POST. */
  readonly wakeToken?: string;
  readonly wakeFetch?: WakeFetch;
}

/** A new HomeState store with the inbox and the guardrails under the synthetic policy (`edit`ed). */
export async function harness(
  edit?: (value: JsonObject) => void,
  registry: RegistryDef = TEST_REGISTRY,
  options: HarnessOptions = {},
): Promise<Harness> {
  const store = homeStore();
  const readRows: ReadRows = <T extends Record<string, SqlStorageValue>>(
    query: string,
    ...values: SqlStorageValue[]
  ): T[] => store.storage.sql.exec<T>(query, ...values).toArray();
  const docs: DocStore = {
    doc: (key) => {
      const row = readRows<{ doc: string }>('SELECT doc FROM state WHERE key = ?', key)[0];
      return row === undefined ? null : (JSON.parse(row.doc) as unknown);
    },
    putDoc: (key, value, now) => {
      store.storage.sql.exec(
        'INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at',
        key,
        JSON.stringify(value),
        now,
      );
    },
  };
  const proofs = new FakeProofs();
  const h: Harness = {
    store,
    readRows,
    docs,
    proofs,
    state: await policyState(edit, registry),
    items: undefined as unknown as ItemStore,
    guard: undefined as unknown as Guardrails,
    wake: undefined as unknown as RepairWake,
  };
  const wake = new RepairWake({
    storage: store.storage,
    docs,
    policy: () => h.state,
    token: options.wakeToken,
    waiting: (now) => h.guard.repairsWaiting(now),
    ...(options.wakeFetch === undefined ? {} : { fetcher: options.wakeFetch }),
  });
  const items = new ItemStore(store.storage, readRows, () => inboxPolicy(h.state));
  const guard = observed(
    new Guardrails({
      storage: store.storage,
      readRows,
      docs,
      inbox: items,
      policy: () => h.state,
      registry,
      ...(options.fixRoots === undefined ? {} : { fixRoots: options.fixRoots }),
      ...(options.fixSplits === undefined ? {} : { fixSplits: () => options.fixSplits ?? {} }),
      proofs,
      fixGrantKey: options.fixGrantKey,
      wake,
      mergedScopeEnv: options.mergedScopeEnv,
      scopeFetch: options.scopeFetch,
    }),
  );
  return Object.assign(h, { items, guard, wake });
}

/** Every refusal code a harness's guardrails answered in this file's tests (guardrails.test.ts checks they cover all). */
export const OBSERVED = new Set<string>();

function record(outcome: unknown): void {
  if (typeof outcome === 'object' && outcome !== null && (outcome as { ok?: unknown }).ok === false)
    OBSERVED.add(String((outcome as { code?: unknown }).code));
}

/** `guard` with every method's answer recorded in OBSERVED. */
function observed(guard: Guardrails): Guardrails {
  return new Proxy(guard, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result: unknown = (value as (...inner: unknown[]) => unknown).apply(target, args);
        if (result instanceof Promise)
          return result.then((answer: unknown) => {
            record(answer);
            return answer;
          });
        record(result);
        return result;
      };
    },
  });
}

/** Stores the switches as the owner would on Home (with the passkey of a later release), well before the tests' instants. */
export function setSwitches(h: Harness, agent: string | null, command: string | null, set = ROUND - 30 * DAY): void {
  const doc: SwitchesDoc = {
    ...(agent === null
      ? {}
      : { agent_mode: { value: agent as 'allow_t1', at: set, via: 'home', reason: 'synthetic' } }),
    ...(command === null
      ? {}
      : { mcp_command: { value: command as 'allow', at: set, via: 'home', reason: 'synthetic' } }),
  };
  h.docs.putDoc(SWITCHES_KEY, doc, set);
}

/** An item of `code` (Mail Hero's by default), created at `now`. */
export function newItem(
  h: Harness,
  code: string,
  options: { app?: string; object?: string; severity?: OpsSeverity; metrics?: Record<string, number> } = {},
  now = ROUND - HOUR,
): Item {
  expect(h.items.count()).toBeLessThan(ITEMS_MAX);
  return h.items.create(
    {
      app: options.app ?? 'mail-hero',
      code,
      object: options.object ?? '',
      severity: options.severity ?? 'warning',
      signature: JSON.stringify([code, options.object ?? '', options.severity ?? 'warning']),
      evidence: { codes: [], metrics: options.metrics ?? {}, times: {}, ids: {} },
      linked_to: null,
      linked_until: null,
    },
    now,
  );
}

/** Checks in a round at `now` (ROUND by default) and answers its lease. */
export async function checkIn(h: Harness, now = ROUND): Promise<LeaseRef> {
  const outcome = await h.guard.checkin('ops', { action: 'start' }, now);
  if (!outcome.ok || outcome.token === undefined)
    throw new Error(`synthetic check-in refused: ${outcome.ok ? 'no token' : outcome.code}`);
  return { lease_id: outcome.lease_id, token: outcome.token };
}

export const text = (value: string) => ({ text: value, agent_authored: true as const });

/** The files a synthetic code change touches: none of them under the fixture's guarded path. */
export const FIX_SCOPE = ['synthetic/app/step.ts', 'synthetic/app/step.test.ts'];

/** A plan draft as the agent writes it: no ids, versions or fingerprints; a code change (the default) names FIX_SCOPE. */
export function draft(recommendation: JsonObject = {}, alternatives: JsonObject[] = []): Record<string, Json> {
  const option = (fields: JsonObject): JsonObject => ({
    type: 'code_change',
    op: '',
    target: 'mail-hero',
    params: {},
    summary: text('Synthetic: change the step.'),
    ...((fields.type ?? 'code_change') === 'code_change' ? { scope: FIX_SCOPE } : {}),
    ...fields,
  });
  return {
    conclusion: text('合成：一个合成问题。'),
    root_cause: text('Synthetic: the step fails at its second call.'),
    recommendation: option(recommendation),
    alternatives: alternatives.map(option),
    consequence: text('Synthetic: it keeps failing.'),
  };
}

/** A request id `n`. */
export const request = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The audit rows, oldest first. */
export function audit(h: Harness): {
  via: string;
  lease_id: string | null;
  request_id: string | null;
  item: number | null;
  rule_id: string | null;
  op: string;
  params: string;
  result: string;
  verify: string | null;
}[] {
  return h.readRows(
    'SELECT via, lease_id, request_id, item, rule_id, op, params, result, verify FROM ops_audit ORDER BY rowid',
  );
}

/** The stored switches. */
export function switches(h: Harness): SwitchesDoc {
  const doc = h.docs.doc(SWITCHES_KEY);
  return doc === null ? {} : (doc as SwitchesDoc);
}
