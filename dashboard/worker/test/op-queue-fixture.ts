/**
 * The operation queue's tests' fixture (op-queue.test.ts): a synthetic registry with Mail Hero's and a VPS app's
 * operations, the synthetic policy, fake apps and a fake HomeState part, and the queue over HomeState's real schema with
 * the ledger's queued runs.
 */
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { Ledger, type LedgerRow, type NewLedgerRow } from '../src/guardrails/ledger.ts';
import { Switches, SWITCHES_KEY } from '../src/guardrails/switches.ts';
import { ItemStore } from '../src/items/store.ts';
import type { ReadRows } from '../src/items/audit.ts';
import { OpQueue, type HomeOperation, type HomeOperations, type RunOutcome } from '../src/op-queue.ts';
import { parseOpsPolicy, POLICY_MISSING, type PolicyState } from '../src/ops-policy.ts';
import type { PlatformOps } from '../src/platform-ops-client.ts';
import { REGISTRY } from '../src/registry.ts';
import type { OperationDef, RegistryDef } from '../src/registry-types.ts';
import { homeStore } from './backup-fixture.ts';
import { bounds, NOW } from './items-fixture.ts';
import { edited, listAt, type JsonObject } from './ops-policy-fixture.ts';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const STATUS = { capabilities: ['canary_producer', 'guard', 'op_catalog'] };

/** A synthetic operation of Newsletter's that the deployment daemon runs (method `platform_op`). */
const platformOp = (id: string, tier: 'T1' | 'T2'): OperationDef => ({
  entry: 'newsletter',
  id,
  title: '合成操作',
  description: '测试用的合成操作。',
  method: 'platform_op',
  tier,
  undo: tier === 'T1' ? 'idempotent' : 'manual',
  until_max_hours: null,
  effect_mode: null,
  target: null,
  per_utc_day: null,
  via: null,
  cost: { source_requests: 10, storage_requests: null, model_microusd: 0 },
  expected_signals: [],
});

/** Synthetic declarations beside the real registry's: a timed pause of Mail Hero's, and the daemon's two operations. */
export const REG: RegistryDef = {
  ...REGISTRY,
  operations: [
    ...REGISTRY.operations.filter((op) => op.entry !== 'newsletter'),
    {
      entry: 'mail-hero',
      id: 'synthetic_pause',
      title: '合成暂停',
      description: '测试用的合成暂停。',
      method: 'run_op',
      tier: 'T2',
      undo: 'expires',
      until_max_hours: 20,
      effect_mode: null,
      target: null,
      per_utc_day: null,
      via: null,
      cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
      expected_signals: [{ source: 'mail-hero', code: 'synthetic_paused' }],
    } satisfies OperationDef,
    platformOp('newsletter_notion_reconcile', 'T1'),
    platformOp('newsletter_notion_retry', 'T2'),
  ],
};

/** A signed client that is never reached: a test without the daemon. */
const NO_PLATFORM: PlatformOps = {
  run: () => Promise.reject(new Error('unexpected platform call')),
  get: () => Promise.reject(new Error('unexpected platform call')),
};

/**
 * The synthetic policy (test/fixtures/ops-policy.json), approved, listing Home's own operations too, then `edit`ed: the
 * queue sends the agent's runs only while the agent may act. Its default agent mode is never above read-only: setup
 * stores allow_t1 as the owner raises it on Home.
 */
export async function policyState(edit: (value: JsonObject) => void = () => undefined): Promise<PolicyState> {
  const policy = await parseOpsPolicy(
    await edited((value) => {
      value.status = 'approved';
      for (const op of ['refresh', 'canary_run', 'website_sync'])
        listAt(value, 'ops').push({ agent_per_day: 7, app: 'home', effects: [], op, tier: 'T1', undo: 'idempotent' });
      listAt(value, 'ops').push(
        {
          agent_per_day: 5,
          app: 'newsletter',
          effects: [],
          op: 'newsletter_notion_reconcile',
          tier: 'T1',
          undo: 'idempotent',
        },
        { agent_per_day: 4, app: 'newsletter', effects: [], op: 'newsletter_notion_retry', tier: 'T2', undo: 'manual' },
      );
      edit(value);
    }),
    REG,
  );
  return { status: policy.status, policy };
}
/** The synthetic policy without edits, as loadPolicy parsed it: setup's default. */
let base: PolicyState = POLICY_MISSING;

/** Parses the synthetic policy without edits once, before a file's tests (basePolicy). */
export async function loadPolicy(): Promise<void> {
  base = await policyState();
}

/** The synthetic policy without edits. */
export const basePolicy = (): PolicyState => base;

type Answer = { value: unknown } | { throw: string };

/** A synthetic app: runOp and getOpRun answer from their queues (the last answer repeats), every call recorded. */
export function app(runOp: Answer[] = [], getOpRun: Answer[] = []) {
  const calls: { method: string; args: unknown[] }[] = [];
  const next = (list: Answer[]) => (list.length > 1 ? list.shift() : list[0]);
  const answer =
    (method: string, list: Answer[]) =>
    async (...args: unknown[]): Promise<unknown> => {
      await Promise.resolve();
      calls.push({ method, args });
      const entry = next(list);
      if (entry === undefined) throw new Error('unavailable');
      if ('throw' in entry) throw new Error(entry.throw);
      return structuredClone(entry.value);
    };
  return { calls, binding: { runOp: answer('runOp', runOp), getOpRun: answer('getOpRun', getOpRun) } };
}

/** HomeState's part as a fake: what it was asked, and what it answers. */
export function home(answers: Partial<Record<'start' | 'resume' | 'shed' | 'unshed', RunOutcome>> = {}) {
  const asked: { method: string; op?: HomeOperation; run: string; of?: string | null }[] = [];
  const ops: HomeOperations = {
    start: (op, run) => {
      asked.push({ method: 'start', op, run: run.run_id });
      return Promise.resolve(answers.start ?? { state: 'succeeded' });
    },
    resume: (op, run) => {
      asked.push({ method: 'resume', op, run: run.run_id });
      return Promise.resolve(answers.resume ?? { state: 'lost', code: 'interrupted' });
    },
    shed: (run) => {
      asked.push({ method: 'shed', run: run.run_id });
      return Promise.resolve(answers.shed ?? { state: 'succeeded', effect_until: run.until });
    },
    unshed: (run, of) => {
      asked.push({ method: 'unshed', run: run.run_id, of: of?.run_id ?? null });
      return Promise.resolve(answers.unshed ?? { state: 'succeeded' });
    },
  };
  return { asked, ops };
}

export function setup(
  mailHero = app(),
  homeOps = home(),
  status: unknown = STATUS,
  policy: PolicyState = basePolicy(),
  platform: PlatformOps = NO_PLATFORM,
) {
  const store = homeStore();
  const readRows: ReadRows = <T extends Record<string, SqlStorageValue>>(
    query: string,
    ...values: SqlStorageValue[]
  ): T[] => store.storage.sql.exec<T>(query, ...values).toArray();
  const inbox = new ItemStore(store.storage, readRows, () => bounds());
  // The agent mode as the owner raised it on Home; lowerAgent stores a lower one.
  const docs = new Map<string, unknown>([
    [SWITCHES_KEY, { agent_mode: { value: 'allow_t1', at: NOW, via: 'home', reason: 'synthetic' } }],
  ]);
  const switches = new Switches({
    doc: (key) => docs.get(key) ?? null,
    putDoc: (key, value) => {
      docs.set(key, value);
    },
  });
  const queue = new OpQueue({
    storage: store.storage,
    readRows,
    registry: REG,
    env: { MAIL_HERO: mailHero.binding } as never,
    inbox,
    status: (name) => (name === 'mail-hero' ? (status as never) : null),
    home: homeOps.ops,
    platform,
    policy: () => policy,
    switches,
  });
  const ledger = new Ledger(store.storage.sql, readRows, REG);
  /** The agent mode as the owner's command or Home's trigger leaves it. */
  const lowerAgent = (value: 'off' | 'read_only') => {
    docs.set(SWITCHES_KEY, { agent_mode: { value, at: NOW, via: 'ops_owner', reason: 'command' } });
  };
  return { store, readRows, inbox, queue, ledger, mailHero, homeOps, lowerAgent };
}
export type Setup = ReturnType<typeof setup>;

let runs = 0;
/** A run id as the guardrails make them. */
const runId = (): string => `op-00000000-0000-4000-8000-${String(++runs).padStart(12, '0')}`;

/** A queued run as the guardrails record it (Mail Hero's backup_now by the agent, by default). */
export function queued(t: Setup, fields: Partial<NewLedgerRow> = {}): LedgerRow {
  return t.ledger.record({
    run_id: runId(),
    at: NOW,
    via: 'ops',
    lease_id: 'l-1',
    request_id: null,
    item: null,
    rule_id: 'R-mail-hero-41',
    kind: 'run',
    app: 'mail-hero',
    op: 'backup_now',
    tier: 'T1',
    undo: 'idempotent',
    target: null,
    until: null,
    params: {},
    undo_of: null,
    state: 'queued',
    ...fields,
  });
}

export const opRun = (id: string, state: string, fields: Partial<catalog.OpRun> = {}): catalog.OpRun => ({
  run_id: id,
  op: 'backup_now',
  state,
  code: null,
  started_at: '2026-11-28T12:00:05.000Z',
  finished_at: null,
  effect_until: null,
  counters: {},
  ...fields,
});

export const row = (t: Setup, id: string): LedgerRow => {
  const found = t.ledger.get(id);
  if (found === null) throw new Error('missing synthetic run');
  return found;
};
export const results = (t: Setup) =>
  t.readRows<{
    via: string;
    lease_id: string | null;
    request_id: string | null;
    item: number | null;
    rule_id: string | null;
    op: string;
    params: string;
    result: string;
  }>(
    "SELECT via, lease_id, request_id, item, rule_id, op, params, result FROM ops_audit WHERE op = 'run_result' ORDER BY rowid",
  );
