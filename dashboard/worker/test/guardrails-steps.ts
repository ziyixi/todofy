/**
 * The steps the guardrails tests share (guardrails.test.ts and its cases): an agent-ready harness, a run, an escalation,
 * the end of a round, the owner's read and approval, and the queue's step.
 */
import { expect } from 'vitest';
import type { GuardCode, LeaseRef, Outcome } from '../src/guardrails/gate.ts';
import type { FixPlan, Item } from '../src/items/schema.ts';
import { OpQueue } from '../src/op-queue.ts';
import {
  harness,
  HOUR,
  MINUTE,
  request,
  ROUND,
  setSwitches,
  TEST_REGISTRY,
  type Harness,
} from './guardrails-fixture.ts';
import { at, type JsonObject } from './ops-policy-fixture.ts';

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

/** Runs the rule's operation on `item` in round `lease`. */
export async function run(h: Harness, lease: LeaseRef, item: Item, { rule, op, now = ROUND + MINUTE, plan }: RunStep) {
  return h.guard.run(
    'ops',
    { ...lease, item_id: item.id, etag: item.etag, rule_id: rule, op_id: op, ...(plan === undefined ? {} : { plan }) },
    now,
  );
}

/** The item `number` now. */
export function fresh(h: Harness, number: number): Item {
  const item = h.items.get(number);
  if (item === null) throw new Error('missing synthetic item');
  return item;
}

/**
 * As the operation queue (src/op-queue.ts) and the next tick would leave it: every run under way ended `succeeded` at
 * `at`, and Home read Mail Hero's condition again a minute later.
 */
export function settle(h: Harness, at: number): void {
  for (const { run_id } of h.readRows<{ run_id: string }>(
    "SELECT run_id FROM ops_runs WHERE state IN ('queued','sent','running')",
  )) {
    h.guard.ledger.dispatch(run_id, {
      state: 'succeeded',
      next_at: null,
      calls: 1,
      sends: 1,
      code: null,
      started_at: at,
      finished_at: at,
      effect_until: null,
      counters: {},
    });
  }
  h.docs.putDoc(
    'meta',
    { last_tick_at: at + MINUTE, last_tick_scheduled: at + MINUTE, last_refresh_at: null },
    at + MINUTE,
  );
  h.docs.putDoc(
    'status:mail-hero',
    { checked_at: at + MINUTE, ok: true, error: null, consecutive_failures: 0, status: null, status_at: at + MINUTE },
    at + MINUTE,
  );
}

/** One step of the operation queue (src/op-queue.ts) on `h`'s ledger at `now`: the run ids it sent Mail Hero's runOp. */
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
  const none = () => Promise.reject(new Error('not in this test'));
  const queue = new OpQueue({
    storage: h.store.storage,
    readRows: h.readRows,
    registry: TEST_REGISTRY,
    env: { MAIL_HERO: { runOp, getOpRun: none } } as never,
    inbox: h.items,
    status: () => ({ capabilities: ['op_catalog'] }) as never,
    home: { start: none, resume: none, shed: none, unshed: none },
    policy: () => h.state,
    switches: h.guard.switches,
    platform: { run: none, get: none },
  });
  await queue.step(now);
  return sent;
}

/** Escalates `item` with `plan` in round `lease` (starting it first when new). */
export async function escalate(
  h: Harness,
  lease: LeaseRef,
  item: Item,
  plan: unknown,
  { rule, now = ROUND + MINUTE }: { rule?: string; now?: number } = {},
): Promise<Item> {
  let current = item;
  if (current.state === 'new') {
    const started = await h.guard.update(
      'ops',
      { ...lease, item_id: current.id, etag: current.etag, event: { kind: 'start' } },
      now,
    );
    expect(code(started)).toBe('ok');
    current = fresh(h, item.number);
  }
  const outcome = await h.guard.update(
    'ops',
    {
      ...lease,
      item_id: current.id,
      etag: current.etag,
      ...(rule === undefined ? {} : { rule_id: rule }),
      event: { kind: 'escalate', plan },
    },
    now,
  );
  expect(code(outcome)).toBe('ok');
  return fresh(h, item.number);
}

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

/** Approves the option `plan_id` of `item` (with its `fingerprint`) with a fresh token, as request `n`. */
export async function approve(
  h: Harness,
  item: Item,
  { plan_id, fingerprint }: { plan_id: string; fingerprint: string },
  n: number,
  now = ROUND + HOUR,
) {
  const token = await read(h, item, now);
  return h.guard.decide(
    'ops_owner',
    {
      request_id: request(n),
      item_id: item.id,
      etag: fresh(h, item.number).etag,
      decision: { kind: 'approve', plan_id, fingerprint, token },
    },
    now,
  );
}

export const planOf = (item: Item): FixPlan => {
  if (item.plan === null) throw new Error('no synthetic plan');
  return item.plan;
};
