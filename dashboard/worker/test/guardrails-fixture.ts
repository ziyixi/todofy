/**
 * The guardrails' test harness (src/guardrails/): HomeState's real schema on node:sqlite (backup-fixture.ts), the inbox
 * and the guardrails over it, a synthetic policy compiled from the policy fixture, and synthetic operations and error
 * cards beside the registry's (none of the values is the private policy's). The policy's bounds the tests lean on: two
 * operations an app and nine T1 a day (UTC days), seven owner writes a day with four closes or shelves among them, one
 * merge a day under a lock of 95 minutes, six days of shelving, 30 hours before an operation whose run the owner ended early runs again. The
 * owner's passkey proofs are a stand-in (FakeProofs) with src/passkeys.ts's rules: one purpose, spent at the first
 * check, expiring.
 */
import { expect } from 'vitest';
import type { ReadRows } from '../src/items/audit.ts';
import { ITEMS_MAX, type Item } from '../src/items/schema.ts';
import { ItemStore } from '../src/items/store.ts';
import { Guardrails } from '../src/guardrails/gate.ts';
import type { MergedScopeEnv, ScopeFetch } from '../src/guardrails/fix-grant.ts';
import { SWITCHES_KEY, type DocStore, type SwitchesDoc } from '../src/guardrails/switches.ts';
import { RepairWake } from '../src/guardrails/wake.ts';
import type { WakeFetch } from '../src/guardrails/wake-call.ts';
import { inboxPolicy, parseOpsPolicy, type PolicyState } from '../src/ops-policy.ts';
import { hashProof, purposeKey, type PasskeyProofs, type PasskeyPurpose, type ProofCheck } from '../src/passkeys.ts';
import { toBase64Url } from '../src/webauthn.ts';
import { REGISTRY } from '../src/registry.ts';
import type { OperationDef, RegistryDef } from '../src/registry-types.ts';
import type { SignalCard } from '../src/signal-cards.ts';
import { homeStore, type SqliteStore } from './backup-fixture.ts';
import { at, edited, listAt, type JsonObject } from './ops-policy-fixture.ts';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** The tests' instant: 09:40 of a UTC day, so an hour or a few of a test stay within one day of the caps. */
export const NOW = Date.parse('2026-11-28T09:40:00Z');

type SyntheticOp = Pick<OperationDef, 'entry' | 'id' | 'tier' | 'undo' | 'until_max_hours' | 'target'> &
  Partial<OperationDef>;

/** A synthetic operation as an app's app.toml declares it. */
const declared = (def: SyntheticOp): OperationDef => ({
  title: '合成操作',
  description: '测试用的合成操作。',
  method: 'run_op',
  per_utc_day: null,
  via: null,
  cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
  expected_signals: [],
  ...def,
});

/** Mail Hero's synthetic operations, and one of Home's: timed ones, one on the item's own object, one done by hand. */
const OPERATIONS: readonly OperationDef[] = [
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
    id: 'synthetic_hold',
    tier: 'T1',
    undo: 'expires',
    until_max_hours: 16,
    target: null,
    expected_signals: [{ source: 'mail-hero', code: 'synthetic_holding' }],
  }),
  declared({
    entry: 'mail-hero',
    id: 'synthetic_mute',
    tier: 'T1',
    undo: 'expires',
    until_max_hours: 5,
    target: 'plan',
  }),
  declared({
    entry: 'mail-hero',
    id: 'synthetic_retry',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: 'plan',
  }),
  declared({
    entry: 'home',
    id: 'synthetic_switch',
    tier: 'T2',
    undo: 'manual',
    until_max_hours: null,
    target: null,
  }),
];

/** An error's card: Mail Hero's, something missing later, the repair run's at once, unless `fields` say other. */
const card = (code: string, fields: Partial<SignalCard> = {}): SignalCard => ({
  source: 'mail-hero',
  code,
  name: '合成：一个错误',
  loss: 'later',
  loss_text: '合成：晚一点会少一样东西',
  repair: 'claude',
  wait_minutes: 0,
  ...fields,
});

const CARDS: readonly SignalCard[] = [
  // The repair run's: something missing now, something later, and one that follows from the first.
  card('synthetic_down', { loss: 'now', loss_text: '合成：现在少一样东西' }),
  card('synthetic_slow'),
  card('synthetic_echo', { caused_by: [{ source: '*', code: 'synthetic_down' }] }),
  // A ready operation's: Mail Hero's own, a timed one, and Home's refresh, named by a card for any app and by Mail Hero's.
  card('synthetic_late', { repair: 'op', op: 'backup_now' }),
  card('synthetic_load', { repair: 'op', op: 'synthetic_hold', loss: 'now' }),
  card('synthetic_unread', { source: '*', repair: 'op', op: 'refresh' }),
  card('synthetic_stale', {
    repair: 'op',
    op: 'refresh',
    op_app: 'dashboard',
    caused_by: [{ source: '*', code: 'synthetic_down' }],
  }),
  // Operations Home may not run by itself: on an object the item lacks, a T2 one, one planned only.
  card('synthetic_stuck', { repair: 'op', op: 'synthetic_retry' }),
  card('synthetic_held', { repair: 'op', op: 'synthetic_pause' }),
  card('synthetic_drift', { source: 'dashboard', repair: 'op', op: 'synthetic_refresh' }),
  // The owner's step, and one that passes by itself.
  card('synthetic_login', { repair: 'owner', owner_step: '合成：重新登录一次' }),
  card('synthetic_passing', { repair: 'self', loss: 'nothing' }),
];

/** The registry with the synthetic operations and cards. */
export const TEST_REGISTRY: RegistryDef = {
  ...REGISTRY,
  operations: [...REGISTRY.operations, ...OPERATIONS],
  signals: [...REGISTRY.signals, ...CARDS],
};

/** The synthetic policy's documents: the fixture's, approved, with Home's and the tests' operations and their lists. */
export function basePolicy(value: JsonObject): void {
  value.status = 'approved';
  const policy = at(value, 'policy');
  policy.auto_read_only = { agent_mode: [], mcp_command: ['forbidden_request'] };
  at(policy, 'home_only').ops = [
    { app: 'synthetic-infra', op: 'synthetic_repair' },
    { app: 'home', op: 'synthetic_switch' },
  ];
  at(policy, 'ops_command').ops = [
    { app: 'home', op: 'synthetic_refresh' },
    { app: 'home', op: 'usage_window' },
    { app: 'mail-hero', op: 'backup_now' },
    { app: 'mail-hero', op: 'synthetic_hold' },
    { app: 'mail-hero', op: 'synthetic_mute' },
    { app: 'mail-hero', op: 'synthetic_pause' },
  ];
  const t1 = { agent_per_day: 3, effects: [], tier: 'T1' };
  listAt(value, 'ops').push(
    { ...t1, app: 'home', op: 'refresh', undo: 'idempotent' },
    { ...t1, app: 'home', op: 'usage_window', undo: 'expires', until_max_hours: 72 },
    {
      ...t1,
      app: 'mail-hero',
      expected_signals: [{ code: 'synthetic_holding', source: 'mail-hero' }],
      op: 'synthetic_hold',
      undo: 'expires',
      until_max_hours: 16,
    },
    { ...t1, app: 'mail-hero', op: 'synthetic_mute', undo: 'expires', until_max_hours: 5 },
    { ...t1, app: 'mail-hero', op: 'synthetic_retry', undo: 'idempotent' },
    {
      ...t1,
      app: 'mail-hero',
      expected_signals: [{ code: 'synthetic_paused', source: 'mail-hero' }],
      op: 'synthetic_pause',
      tier: 'T2',
      undo: 'expires',
      until_max_hours: 20,
    },
    { ...t1, app: 'home', effects: ['synthetic_effect_a'], op: 'synthetic_switch', tier: 'T2', undo: 'manual' },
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
  /** The owner's passkey proofs the guardrails spend. */
  readonly proofs: FakeProofs;
  readonly items: ItemStore;
  readonly guard: Guardrails;
  readonly readRows: ReadRows;
  readonly docs: DocStore;
  readonly wake: RepairWake;
  readonly registry: RegistryDef;
  /** The policy state the inbox and the guardrails read; tests may replace it. */
  state: PolicyState;
}

export interface HarnessOptions {
  /** The private registration entries' app directories by entry id. */
  readonly fixRoots?: Readonly<Record<string, string>>;
  readonly fixGrantKey?: string | undefined;
  readonly mergedScopeEnv?: MergedScopeEnv | undefined;
  readonly scopeFetch?: ScopeFetch | undefined;
  /** REPAIR_WAKE_TOKEN (default: unset, no run is ever woken), and what answers the wake's POST. */
  readonly wakeToken?: string;
  readonly wakeFetch?: WakeFetch;
}

/** HomeState's `state` documents on `store`. */
function docStore(store: SqliteStore, readRows: ReadRows): DocStore {
  return {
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
  const docs = docStore(store, readRows);
  const proofs = new FakeProofs();
  const h: Harness = {
    store,
    readRows,
    docs,
    proofs,
    registry,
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
  const guard = new Guardrails({
    storage: store.storage,
    readRows,
    docs,
    inbox: items,
    policy: () => h.state,
    registry: () => registry,
    ...(options.fixRoots === undefined ? {} : { fixRoots: options.fixRoots }),
    proofs,
    fixGrantKey: options.fixGrantKey,
    wake,
    mergedScopeEnv: options.mergedScopeEnv,
    scopeFetch: options.scopeFetch,
  });
  return Object.assign(h, { items, guard, wake });
}

/** Stores the switches as the owner raised them on Home, well before the tests' instants. */
export function setSwitches(h: Harness, agent: string | null, command: string | null, set = NOW - 30 * DAY): void {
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

/** An item of `code` (Mail Hero's by default), created at `now`; nobody has it until Home goes through the inbox. */
export function newItem(
  h: Harness,
  code: string,
  options: { app?: string; object?: string; metrics?: Record<string, number> } = {},
  now = NOW - HOUR,
): Item {
  expect(h.items.count()).toBeLessThan(ITEMS_MAX);
  return h.items.create(
    {
      app: options.app ?? 'mail-hero',
      code,
      object: options.object ?? '',
      signature: JSON.stringify([code, options.object ?? '']),
      evidence: { codes: [], metrics: options.metrics ?? {}, times: {}, ids: {} },
      linked_to: null,
      linked_until: null,
    },
    now,
  );
}

export const text = (value: string) => ({ text: value, agent_authored: true as const });

/** A request id `n`. */
export const request = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The audit rows, oldest first. */
export function audit(h: Harness): {
  via: string;
  lease_id: string | null;
  request_id: string | null;
  item: number | null;
  op: string;
  params: string;
  result: string;
  verify: string | null;
}[] {
  return h.readRows('SELECT via, lease_id, request_id, item, op, params, result, verify FROM ops_audit ORDER BY rowid');
}

/** The stored switches. */
export function switches(h: Harness): SwitchesDoc {
  const doc = h.docs.doc(SWITCHES_KEY);
  return doc === null ? {} : (doc as SwitchesDoc);
}
