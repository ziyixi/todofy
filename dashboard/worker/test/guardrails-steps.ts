/**
 * The steps the guardrails tests share (guardrails.test.ts and its cases): an agent-ready harness, a run, an escalation,
 * the end of a round, the owner's read and approval, and the queue's step.
 */
import { expect } from 'vitest';
import type { GuardCode, LeaseRef, Outcome } from '../src/guardrails/gate.ts';
import { guardConditions } from '../src/guardrails/conditions.ts';
import { HOME_PATH } from '../src/guardrails/schema.ts';
import type { FixPlan, Item, PlanOption } from '../src/items/schema.ts';
import { OpQueue, type QueueDeps } from '../src/op-queue.ts';
import {
  audit,
  checkIn,
  draft,
  FIX,
  harness,
  HOUR,
  MINUTE,
  newItem,
  request,
  ROUND,
  setSwitches,
  TEST_REGISTRY,
  type Harness,
} from './guardrails-fixture.ts';
import { at, type Json, type JsonObject } from './ops-policy-fixture.ts';

export const policyOf = (value: JsonObject): JsonObject => at(value, 'policy');

/** An agent-ready harness: both switches up (as the owner set them on Home). */
export async function ready(edit?: (value: JsonObject) => void): Promise<Harness> {
  const h = await harness(edit);
  setSwitches(h, 'allow_t1', 'allow');
  return h;
}

export function code(outcome: Outcome): GuardCode | 'ok' {
  return outcome.ok ? 'ok' : outcome.code;
}

/** A run's rule and operation, and its time and plan when not the defaults. */
interface RunStep {
  rule: string;
  op: string;
  now?: number;
  plan?: unknown;
}

/** The fixture's rules that run an operation, or propose one (synthetic_pause), on Mail Hero. */
export const BACKUP = { rule: 'R-mail-hero-41', op: 'backup_now' };
export const SHED = { rule: 'R-mail-hero-44', op: 'shed' };
export const PROPOSE = { rule: 'R-mail-hero-45', op: 'synthetic_pause' };
export const RETRY = { rule: 'R-mail-hero-46', op: 'synthetic_retry' };

/** Runs the rule's operation on `item` in round `lease`. */
export async function run(h: Harness, lease: LeaseRef, item: Item, { rule, op, now = ROUND + MINUTE, plan }: RunStep) {
  return h.guard.run(
    'ops',
    { ...lease, item_id: item.id, etag: item.etag, rule_id: rule, op_id: op, ...(plan === undefined ? {} : { plan }) },
    now,
  );
}

/** What the agent reads of `item` at `now`. */
export function seen(h: Harness, item: Item, now = ROUND + HOUR) {
  const view = h.guard.agentItem('ops', item.id, now);
  if (!view.ok) throw new Error(view.code);
  return view;
}

/** The item `number` now. */
export function fresh(h: Harness, number: number): Item {
  const item = h.items.get(number);
  if (item === null) throw new Error('missing synthetic item');
  return item;
}

/** The run ids, in the order they were recorded. */
export const runIds = (h: Harness): string[] =>
  h.readRows<{ run_id: string }>('SELECT run_id FROM ops_runs ORDER BY rowid').map((row) => row.run_id);

/** The queue's write (src/op-queue.ts) that run `run_id` ended at `ended`, succeeded unless `fields` say otherwise. */
export function finish(
  h: Harness,
  run_id: string,
  ended: number,
  fields: Partial<Parameters<Harness['guard']['ledger']['dispatch']>[1]> = {},
): void {
  h.guard.ledger.dispatch(run_id, {
    state: 'succeeded',
    next_at: null,
    calls: 1,
    sends: 1,
    code: null,
    started_at: ended,
    finished_at: ended,
    effect_until: null,
    counters: {},
    ...fields,
  });
}

/** A tick of Home at `now`. */
export function ticked(h: Harness, now: number): void {
  h.docs.putDoc('meta', { last_tick_at: now, last_tick_scheduled: now, last_refresh_at: null }, now);
}

/** Home's read of Mail Hero's status at `now`: a good one, or with `good` a failed one after the good one then. */
export function statusRead(h: Harness, now: number, good = now): void {
  const failed = good !== now;
  h.docs.putDoc(
    'status:mail-hero',
    {
      checked_at: now,
      ok: !failed,
      error: failed ? 'unavailable' : null,
      consecutive_failures: failed ? 3 : 0,
      status: null,
      status_at: good,
    },
    now,
  );
}

/** Every run under way ended `succeeded` at `at`, and Home read Mail Hero's condition again a minute later. */
export function settle(h: Harness, at: number): void {
  for (const { run_id } of h.readRows<{ run_id: string }>(
    "SELECT run_id FROM ops_runs WHERE state IN ('queued','sent','running')",
  ))
    finish(h, run_id, at);
  ticked(h, at + MINUTE);
  statusRead(h, at + MINUTE);
}

/** The repository's top level as Home last read it. */
export function repoLayout(h: Harness, paths: string[]): void {
  const top = { checked_at: ROUND, tried_at: ROUND, failures: 0, truncated: false, policy: '', paths };
  h.docs.putDoc(
    'repo_layout',
    { version: 1, configured: true, entries: { '': top }, next_read_at: 0, consecutive_failures: 0 },
    ROUND,
  );
}

/** The operation queue (src/op-queue.ts) on `h`'s ledger, with Mail Hero's `env` or another `platform` than none. */
export function queueOf(
  h: Harness,
  { env = {}, platform }: { env?: object; platform?: QueueDeps['platform'] },
): OpQueue {
  const none = () => Promise.reject(new Error('not in this test'));
  return new OpQueue({
    storage: h.store.storage,
    readRows: h.readRows,
    registry: TEST_REGISTRY,
    env: env as never,
    inbox: h.items,
    status: () => ({ capabilities: ['op_catalog'] }) as never,
    home: { start: none, resume: none, shed: none, unshed: none },
    policy: () => h.state,
    switches: h.guard.switches,
    platform: platform ?? { run: none, get: none },
  });
}

/** One step of the operation queue on `h`'s ledger at `now`: the run ids it sent Mail Hero's runOp. */
export async function queueStep(h: Harness, now: number): Promise<string[]> {
  const sent: string[] = [];
  const runOp = async (input: { run_id: string; op: string }) => {
    await Promise.resolve();
    sent.push(input.run_id);
    return {
      run_id: input.run_id,
      op: input.op,
      state: 'queued',
      code: null,
      started_at: new Date(now).toISOString(),
      finished_at: null,
      effect_until: null,
      counters: {},
    };
  };
  const getOpRun = () => Promise.reject(new Error('not in this test'));
  await queueOf(h, { env: { MAIL_HERO: { runOp, getOpRun } } }).step(now);
  return sent;
}

/** An event of the agent on `item` in round `lease`, by default with the item's etag now: the answer's code. */
export async function update(
  h: Harness,
  lease: LeaseRef,
  item: Item,
  event: string | JsonObject,
  {
    rule,
    now = ROUND + MINUTE,
    etag = fresh(h, item.number).etag,
  }: { rule?: string; now?: number; etag?: string } = {},
): Promise<GuardCode | 'ok'> {
  return code(
    await h.guard.update(
      'ops',
      {
        ...lease,
        item_id: item.id,
        etag,
        ...(rule === undefined ? {} : { rule_id: rule }),
        event: (typeof event === 'string' ? { kind: event } : event) as never,
      },
      now,
    ),
  );
}

/** Escalates `item` with `plan` in round `lease` (starting it first when new). */
export async function escalate(
  h: Harness,
  lease: LeaseRef,
  item: Item,
  plan: unknown,
  step: { rule?: string; now?: number } = {},
): Promise<Item> {
  if (item.state === 'new')
    expect(await update(h, lease, item, 'start', step.now === undefined ? {} : { now: step.now })).toBe('ok');
  expect(await update(h, lease, item, { kind: 'escalate', plan: plan as Json }, step)).toBe('ok');
  return fresh(h, item.number);
}

/** The fixture's rule that takes each code to the owner. */
const RULES: Readonly<Record<string, string>> = {
  synthetic_capacity: 'R-mail-hero-43',
  synthetic_drift: 'R-home-44',
  synthetic_gap: 'R-home-42',
  synthetic_slow: 'R-mail-hero-47',
};

/** A plan for the fixture's operation on Mail Hero that the owner approves (three hours, unless `params` say other). */
export const pause = (params: JsonObject = { hours: 3 }): JsonObject => ({
  type: 'runtime_op',
  op: 'synthetic_pause',
  target: 'mail-hero',
  params,
});

/** A new item of `itemCode` that its rule took to the owner with `plan` in round `lease`. */
export function raise(
  h: Harness,
  lease: LeaseRef,
  itemCode: string,
  plan: unknown = draft(),
  fields: Parameters<typeof newItem>[2] = {},
): Promise<Item> {
  const preset =
    itemCode === 'synthetic_capacity'
      ? { metrics: { percent: 99 } }
      : itemCode === 'synthetic_gap'
        ? { app: 'dashboard' }
        : {};
  return escalate(h, lease, newItem(h, itemCode, { ...preset, ...fields }), plan, { rule: RULES[itemCode] ?? '' });
}

/** The same in a round of its own, which ended two minutes after its slot. */
export async function raised(
  h: Harness,
  itemCode: string,
  plan?: unknown,
  fields?: Parameters<typeof newItem>[2],
): Promise<Item> {
  const lease = await checkIn(h);
  const item = await raise(h, lease, itemCode, plan, fields);
  await end(h, lease, ROUND + 2 * MINUTE);
  return item;
}

/** The answer's code to a check-in at `now`. */
export const start = async (h: Harness, now: number): Promise<GuardCode | 'ok'> =>
  code(await h.guard.checkin('ops', { action: 'start' }, now));

/** Ends round `lease` normally. */
export async function end(h: Harness, lease: LeaseRef, now: number, outcome = 'ok'): Promise<void> {
  expect(code(await h.guard.checkin('ops', { action: 'end', ...lease, outcome }, now))).toBe('ok');
}

/** The owner's read of `item` and its token. */
export async function read(h: Harness, item: Item, now = ROUND + HOUR): Promise<string> {
  const view = await h.guard.ownerItem('ops_owner', item.id, now);
  if (!view.ok || view.security || view.token === null) throw new Error('no synthetic token');
  return view.token.token;
}

/** The approval of an option of `item`'s plan: the recommendation, unless given. */
export const approval = (
  item: Item,
  option: Pick<PlanOption, 'plan_id' | 'fingerprint'> = planOf(item).recommendation,
) => ({
  kind: 'approve' as const,
  plan_id: option.plan_id,
  fingerprint: option.fingerprint,
});

/** The owner's view of `item` an hour after the round's slot. */
export const owned = (h: Harness, item: Item, via: 'ops_owner' | 'home' = 'ops_owner') =>
  h.guard.ownerItem(via, item.id, ROUND + HOUR);

/** The owner's decision on `item` as request `n`, by default through the connection and with the item's etag now. */
export function decide(
  h: Harness,
  item: Item,
  n: number,
  decision: JsonObject,
  {
    via = 'ops_owner',
    now = ROUND + HOUR,
    etag = fresh(h, item.number).etag,
    proof,
  }: { via?: 'ops_owner' | 'home'; now?: number; etag?: string; proof?: string } = {},
) {
  return h.guard.decide(
    via,
    {
      request_id: request(n),
      item_id: item.id,
      etag,
      decision: decision as never,
      ...(proof === undefined ? {} : { proof }),
    },
    now,
  );
}

/** Approves an option of `item`'s plan (the recommendation, unless given) with a fresh token, as request `n`. */
export async function approve(
  h: Harness,
  item: Item,
  n: number,
  { now = ROUND + HOUR, option }: { now?: number; option?: Pick<PlanOption, 'plan_id' | 'fingerprint'> } = {},
) {
  const token = await read(h, item, now);
  return decide(h, item, n, { ...approval(fresh(h, item.number), option), token }, { now });
}

/** Home's owner request `n`, with the passkey proof if any. */
export const signed = <T extends object>(n: number, fields: T, proof?: string) => ({
  request_id: request(n),
  ...fields,
  ...(proof === undefined ? {} : { proof }),
});

/** The owner's command as request `n` through the connection. */
export const command = (h: Harness, n: number, value: JsonObject, now = ROUND) =>
  h.guard.command('ops_owner', { request_id: request(n), command: value }, now);

/** The owner's tightening of an app's operation. */
export const tighten = (op: string, fields: JsonObject, app = 'mail-hero'): JsonObject => ({
  kind: 'tighten',
  app,
  op,
  ...fields,
});

/** The owner's command to set the switch `name` to `to`. */
export const turn = (name: string, to: string): JsonObject => ({ kind: 'switch', switch: name, to });

export const planOf = (item: Item): FixPlan => {
  if (item.plan === null) throw new Error('no synthetic plan');
  return item.plan;
};

/** The answer to what only Home takes. */
export const homeOnly = (answer = 'home_only') => ({ ok: false, code: answer, home_path: HOME_PATH });

/** What a fix run's list at `now` handed out: the ids of the approved fixes and of the items to explain. */
export async function handed(h: Harness, now: number): Promise<[string[], string[]]> {
  const listed = await h.guard.fixList('ops', now);
  if (!listed.ok) throw new Error(listed.code);
  return [listed.fixes.map((entry) => entry.item.id), listed.explain.map((entry) => entry.item.id)];
}

/** The codes of the guardrails' own conditions at `now`. */
export const conditions = (h: Harness, now: number): string[] =>
  guardConditions(h.guard.switches, h.readRows, h.state, now).map((entry) => entry.code);

/** The lock a fix run's list at `now` gave with its first entry. */
export async function lockOf(h: Harness, now = FIX, list: 'fixes' | 'explain' = 'fixes') {
  const listed = await h.guard.fixList('ops', now);
  const lock = listed.ok ? listed[list][0]?.lock : undefined;
  if (lock === undefined) throw new Error('no lock');
  return lock;
}

/** The fix run's report on `item` under `lock`, by default with the item's etag now. */
export const report = (
  h: Harness,
  { lock_id, token }: { lock_id: string; token: string },
  item: Item,
  fields: JsonObject,
  now = FIX + MINUTE,
) =>
  h.guard.fixReport(
    'ops',
    { lock_id, token, item_id: item.id, etag: fresh(h, item.number).etag, ...fields } as never,
    now,
  );

/** A shed of Mail Hero, for an hour from the round's slot, that the owner started on Home. */
export function homeShed(h: Harness): void {
  h.store.storage.sql.exec(
    `INSERT INTO ops_runs (run_id, at, via, request_id, kind, app, op, tier, undo, until, params, state)
    VALUES ('op-home-made', ?, 'home', ?, 'run', 'mail-hero', 'shed', 'T1', 'expires', ?, '{}', 'queued')`,
    ROUND,
    request(90),
    ROUND + HOUR,
  );
}

/** The audited rows, of `ops` alone when given, as [operation, result]. */
export const audited = (h: Harness, ...ops: string[]) =>
  audit(h)
    .filter((row) => ops.length === 0 || ops.includes(row.op))
    .map((row) => [row.op, row.result]);

/** The parameters audited with each `op` taken. */
export const params = (h: Harness, op: string): unknown[] =>
  audit(h)
    .filter((row) => row.op === op && row.result === 'ok')
    .map((row) => JSON.parse(row.params) as unknown);
