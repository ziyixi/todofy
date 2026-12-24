/**
 * The fixture of the tests of Home's ops calls and pages (ops-agent, ops-calls, ops-brief, ops-home): a real HomeState
 * (home-fixture.ts) under the synthetic policy, with the synthetic private registration, whose app `demo-one` has cards
 * of its own. The repair run (`agent`) and the assistant (`owner`) call it through OpsAgentApi, each by a binding with
 * its role; Home's pages call `state`. Nothing here is the private policy's or a private app's.
 */
import privateCatalog from './fixtures/private-catalog.json';
import type { Env } from '../src/env.ts';
import { Ledger, type NewLedgerRow } from '../src/guardrails/ledger.ts';
import { SWITCHES_KEY, type SwitchName, type SwitchValue } from '../src/guardrails/switches.ts';
import type { ReadRows } from '../src/items/audit.ts';
import { NO_EVIDENCE, type AskKind, type Evidence, type Item, type Report } from '../src/items/schema.ts';
import { ItemStore, type ItemUpdate } from '../src/items/store.ts';
import { OpsAgentApi } from '../src/ops-agent.ts';
import { inboxPolicy, parseOpsPolicy } from '../src/ops-policy.ts';
import { hashProof, purposeKey, type PasskeyPurpose } from '../src/passkeys.ts';
import { REGISTRY } from '../src/registry.ts';
import type { SignalCard } from '../src/signal-cards.ts';
import type { HomeState } from '../src/state.ts';
import { toBase64Url } from '../src/webauthn.ts';
import { homeStore, type SqliteStore } from './backup-fixture.ts';
import { home, policyRow } from './home-fixture.ts';
import { at, edited, listAt, type JsonObject } from './ops-policy-fixture.ts';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** The tests' instant: in the morning of a UTC day, the caps' day. */
export const NOW = Date.parse('2026-11-28T09:40:00Z');
export const iso = (time: number): string => new Date(time).toISOString();
/** A request id, the `n`th. */
export const request = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The private app, and where its code is. */
export const APP = 'demo-one';
export const ROOT = 'private/demo';
/** A synthetic Ed25519 seed for the grants. */
export const GRANT_KEY = '5'.repeat(64);

/** The private app's cards: what is missing now, what follows from it, something later, and the owner's own steps. */
export const CARDS = {
  demo_down: {
    name: '合成：打不开',
    loss: 'now',
    loss_text: '合成：现在少一样东西',
    repair: 'claude',
    wait_minutes: 0,
    note: '合成：先看它的状态',
  },
  demo_echo: {
    name: '合成：跟着坏的',
    loss: 'later',
    loss_text: '合成：晚一点会少一样东西',
    repair: 'claude',
    wait_minutes: 0,
    caused_by: [{ source: APP, code: 'demo_down' }],
  },
  demo_slow: { name: '合成：变慢了', loss: 'later', loss_text: '合成：会越来越慢', repair: 'claude', wait_minutes: 0 },
  demo_login: {
    name: '合成：登录过期',
    loss: 'later',
    loss_text: '合成：过几天收不到新内容',
    repair: 'owner',
    owner_step: '合成：重新登录一次',
    wait_minutes: 0,
  },
  demo_key: {
    name: '合成：钥匙失效',
    loss: 'now',
    loss_text: '合成：现在收不到新内容',
    repair: 'owner',
    owner_step: '合成：换一把钥匙',
    wait_minutes: 0,
  },
} as const satisfies Readonly<Record<string, Omit<SignalCard, 'source' | 'code'>>>;

/** The synthetic policy approved, with the owner's commands the tests give. */
function basePolicy(value: JsonObject): void {
  value.status = 'approved';
  const policy = at(value, 'policy');
  policy.auto_read_only = { agent_mode: [], mcp_command: [] };
  at(policy, 'fix_run').merges_per_day = 3;
  at(policy, 'ops_command').ops = [
    { app: 'home', op: 'usage_window' },
    { app: 'mail-hero', op: 'shed' },
  ];
  listAt(value, 'ops').push({
    agent_per_day: 1,
    app: 'home',
    effects: [],
    op: 'usage_window',
    tier: 'T1',
    undo: 'expires',
    until_max_hours: 72,
  });
}

/** Home's D1 with these settings (src/settings.ts). */
const database = (settings: Readonly<Record<string, string>>): D1Database =>
  ({
    prepare: () => ({
      bind: (name: string) => ({
        first: () => Promise.resolve(settings[name] === undefined ? null : policyRow(settings[name])),
      }),
    }),
  }) as unknown as D1Database;

export interface Ops {
  readonly store: SqliteStore;
  readonly state: HomeState;
  /** The inbox and the ledger over the same store. */
  readonly inbox: ItemStore;
  readonly ledger: Ledger;
  readonly readRows: ReadRows;
  /** OpsAgentApi as the binding of `/ops` and of `/ops-owner` has it. */
  readonly agent: OpsAgentApi;
  readonly owner: OpsAgentApi;
  /** The instant of the next call. */
  now: number;
}

export interface OpsOptions {
  /** Edits the policy; null: Home has none. */
  readonly policy?: ((value: JsonObject) => void) | null;
  /** The switches as the owner set them on Home (default: both at their highest). */
  readonly switches?: Partial<Record<SwitchName, SwitchValue>>;
  readonly bindings?: Readonly<Record<string, unknown>>;
}

/** OpsAgentApi of a binding with `props`, over `ops`'s HomeState. */
export function bound(ops: Pick<Ops, 'state' | 'now'>, props: unknown): OpsAgentApi {
  const stub: Pick<HomeState, 'opsCall'> = {
    opsCall: (role, method, input) => ops.state.opsCall(role, method, input, ops.now),
  };
  const env = { HOME: { idFromName: () => ({}), get: () => stub } } as unknown as Env;
  return new OpsAgentApi({ props } as unknown as ConstructorParameters<typeof OpsAgentApi>[0], env);
}

export async function setUp({ policy, switches, bindings }: OpsOptions = {}): Promise<Ops> {
  const store = homeStore();
  const readRows: ReadRows = <T extends Record<string, SqlStorageValue>>(
    query: string,
    ...values: SqlStorageValue[]
  ): T[] => store.storage.sql.exec<T>(query, ...values).toArray();
  const compiled =
    policy === null
      ? null
      : await edited((value) => {
          basePolicy(value);
          policy?.(value);
        });
  const cards = Object.entries(CARDS).map(([code, card]) => ({ source: APP, code, ...card }));
  const parsed = compiled === null ? null : await parseOpsPolicy(compiled, REGISTRY);
  const bounds = parsed === null ? null : inboxPolicy({ status: parsed.status, policy: parsed });
  const state = home(store, undefined, undefined, {
    DB: database({
      ...(compiled === null ? {} : { ops_policy: compiled }),
      private_signals: JSON.stringify({ cards, version: 1 }),
    }),
    PRIVATE_CATALOG: JSON.stringify({ ...privateCatalog, fix_roots: [{ entry: APP, root: ROOT }] }),
    ...bindings,
  });
  const set = { at: NOW - 30 * DAY, via: 'home', reason: 'owner' };
  const values = { agent_mode: 'allow_t1', mcp_command: 'allow', ...switches };
  const ops = {
    store,
    state,
    readRows,
    inbox: new ItemStore(store.storage, readRows, () => bounds),
    ledger: new Ledger(store.storage.sql, readRows, REGISTRY),
    now: NOW,
  };
  putDoc(ops, SWITCHES_KEY, {
    agent_mode: { ...set, value: values.agent_mode },
    mcp_command: { ...set, value: values.mcp_command },
  });
  return Object.assign(ops, { agent: bound(ops, { role: 'agent' }), owner: bound(ops, { role: 'owner' }) });
}

/** Writes one of HomeState's `state` documents. */
export function putDoc({ store }: Pick<Ops, 'store'>, key: string, value: unknown): void {
  store.storage.sql.exec(
    'INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET doc = excluded.doc',
    key,
    JSON.stringify(value),
    NOW,
  );
}

export interface Opening extends ItemUpdate {
  readonly app?: string;
  readonly object?: string;
  readonly evidence?: Evidence;
  /** When it opened (default: an hour before NOW). */
  readonly at?: number;
}

/** An open item of the private app's `code` as the projection and the rules left it: the repair run's, unless `given`. */
export function open({ inbox }: Pick<Ops, 'inbox'>, code: string, given: Opening = {}): Item {
  const { app = APP, object = '', evidence = NO_EVIDENCE, at: opened = NOW - HOUR, ...changes } = given;
  const item = inbox.create(
    { app, code, object, severity: 'warning', signature: code, evidence, linked_to: null, linked_until: null },
    opened,
  );
  return inbox.update(item, { handler: 'claude', ...changes });
}

/** The item as it is now. */
export function current({ inbox }: Pick<Ops, 'inbox'>, { number }: Pick<Item, 'number'>): Item {
  const item = inbox.get(number);
  if (item === null) throw new Error('no synthetic item');
  return item;
}

/** A repair run's report, `ago` before NOW. */
export const report = (result: Report['result'], fields: Partial<Report> = {}, ago = HOUR): Report => ({
  at: NOW - ago,
  result,
  summary: { text: '合成：看过了', agent_authored: true },
  ...fields,
});

/** What an item with the open question `ask` has: the owner is its handler. */
export const asking = (ask: AskKind, step: string, ago = HOUR): Pick<Item, 'handler' | 'report'> => ({
  handler: 'owner',
  report: report('ask', { ask, step: { text: step, agent_authored: true } }, ago),
});

/** An operation of `item` as Home started it, waiting for the queue. */
export const run = (item: Item | null, fields: Partial<NewLedgerRow> = {}): NewLedgerRow => ({
  run_id: 'op-synthetic-1',
  at: NOW - 30 * MINUTE,
  via: 'ops',
  lease_id: null,
  request_id: 'h-synthetic-1',
  item: item?.number ?? null,
  kind: 'run',
  app: 'mail-hero',
  op: 'backup_now',
  tier: 'T1',
  undo: 'idempotent',
  target: null,
  until: null,
  params: {},
  undo_of: null,
  ...fields,
});

/** The owner's passkey proof on Home for exactly `purpose`, as a verified assertion of a registered passkey leaves it. */
export async function prove(
  { store }: Pick<Ops, 'store'>,
  purpose: PasskeyPurpose,
  until = NOW + DAY,
): Promise<string> {
  const { sql } = store.storage;
  const credential = 'c3ludGhldGlj';
  sql.exec(
    'INSERT OR IGNORE INTO passkeys (credential_id, public_key, sign_count, label, created_at) VALUES (?, ?, 0, ?, ?)',
    credential,
    'A'.repeat(87),
    'laptop',
    NOW - DAY,
  );
  const proof = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  sql.exec(
    `INSERT INTO passkey_challenges (challenge_hash, ceremony, purpose, issued_at, expires_at, used_at, credential_id,
      proof_hash, proof_expires_at) VALUES (?, 'assert', ?, ?, ?, ?, ?, ?, ?)`,
    `challenge-${proof}`,
    purposeKey(purpose),
    NOW,
    until,
    NOW,
    credential,
    await hashProof(proof),
    until,
  );
  return proof;
}
