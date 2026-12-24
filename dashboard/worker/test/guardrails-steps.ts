/**
 * The steps the guardrails tests share: a harness whose switches are up, a tick of Home (the projection, then what the
 * cards say), the repair run's tickets and reports, the owner's decisions and commands, and the queue's step.
 */
import type { GuardCode, Outcome, Ticket } from '../src/guardrails/gate.ts';
import { guardConditions } from '../src/guardrails/conditions.ts';
import type { LedgerRow } from '../src/guardrails/ledger.ts';
import { HOME_PATH } from '../src/guardrails/schema.ts';
import { projectItems, type InboxCondition } from '../src/items/project.ts';
import type { Item } from '../src/items/schema.ts';
import { OpQueue } from '../src/op-queue.ts';
import {
  audit,
  harness,
  HOUR,
  MINUTE,
  NOW,
  request,
  setSwitches,
  type Harness,
  type HarnessOptions,
} from './guardrails-fixture.ts';
import { at, type JsonObject } from './ops-policy-fixture.ts';

export const policyOf = (value: JsonObject): JsonObject => at(value, 'policy');

/** The policy with `merges` a day, so a test may hand out more than one ticket. */
export const merges = (count: number) => (value: JsonObject) => {
  at(policyOf(value), 'fix_run').merges_per_day = count;
};

/** A harness whose switches are up, as the owner set them on Home. */
export async function ready(edit?: (value: JsonObject) => void, options?: HarnessOptions): Promise<Harness> {
  const h = await harness(edit, undefined, options);
  setSwitches(h, 'allow_t1', 'allow');
  return h;
}

export function code(outcome: Outcome): GuardCode | 'ok' {
  return outcome.ok ? 'ok' : outcome.code;
}

/** The answer to what only Home takes. */
export const homeOnly = { ok: false, code: 'home_only', home_path: HOME_PATH };

// ---- Home ----------------------------------------------------------------------------------------------------------

/** Home's read of Mail Hero's status at `now`: a good one, or with `good` a failed one after the good one then. */
function statusRead(h: Harness, now: number, good = now): void {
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

type Present = readonly (string | (Partial<InboxCondition> & Pick<InboxCondition, 'code'>))[];

/**
 * A tick of Home at `now` that sees `present` (Mail Hero's codes, or conditions) and nothing else: Mail Hero's status
 * read (`good`: when it last could be), the inbox brought up to date, then what the cards say, in HomeState's order
 * (state-tick.ts projectInbox).
 */
export function tick(h: Harness, now: number, present: Present = [], good = now): void {
  statusRead(h, now, good);
  h.docs.putDoc('meta', { last_tick_at: now, last_tick_scheduled: now, last_refresh_at: null }, now);
  const conditions = present.map((entry): InboxCondition => ({
    source: 'mail-hero',
    severity: 'warning',
    since: null,
    metrics: {},
    ...(typeof entry === 'string' ? { code: entry } : entry),
  }));
  projectItems(h.items, conditions, now, () => true, {
    closable: (item) => h.guard.closable(item, now),
    cards: h.registry.signals,
  });
  h.guard.repair(now);
}

/** The item of `itemCode` now. */
export function itemOf(h: Harness, itemCode: string, app = 'mail-hero'): Item {
  const item = h.items.find(app, itemCode);
  if (item === null) throw new Error(`no synthetic item ${app}/${itemCode}`);
  return item;
}

/** The item of Mail Hero's `itemCode` that a tick at `now` opened. */
export function opened(h: Harness, itemCode: string, now = NOW): Item {
  tick(h, now, [itemCode]);
  return itemOf(h, itemCode);
}

/** `item` now. */
export function fresh(h: Harness, { number }: Pick<Item, 'number'>): Item {
  const item = h.items.get(number);
  if (item === null) throw new Error('missing synthetic item');
  return item;
}

/** Opens Mail Hero's `itemCode` `times` times until `now`, each gone at the next tick and closed six hours later. */
export function cameBack(h: Harness, itemCode: string, times: number, now = NOW): Item {
  for (let n = times - 1; n > 0; n--) {
    const at = now - n * 10 * HOUR;
    tick(h, at, [itemCode]);
    tick(h, at + HOUR);
    tick(h, at + 7 * HOUR);
  }
  return opened(h, itemCode, now);
}

// ---- operations ----------------------------------------------------------------------------------------------------

/** The item's operations, the newest first. */
export const runsOf = (h: Harness, item: Pick<Item, 'number'>): LedgerRow[] => h.guard.ledger.runsOf(item.number, 16);

/** The queue's write (src/op-queue.ts) that the item's newest operation ended at `ended`: succeeded, unless `fields` say. */
export function finish(
  h: Harness,
  item: Pick<Item, 'number'>,
  ended: number,
  fields: Partial<Parameters<Harness['guard']['ledger']['dispatch']>[1]> = {},
): void {
  const run = runsOf(h, item)[0];
  if (run === undefined) throw new Error('no synthetic run');
  h.guard.ledger.dispatch(run.run_id, {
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
  const none = () => Promise.reject(new Error('not in this test'));
  const queue = new OpQueue({
    storage: h.store.storage,
    readRows: h.readRows,
    registry: h.registry,
    env: { MAIL_HERO: { runOp, getOpRun: none } } as never,
    inbox: h.items,
    status: () => ({ capabilities: ['op_catalog'] }) as never,
    home: { start: none, resume: none, shed: none, unshed: none },
    policy: () => h.state,
    switches: h.guard.switches,
  });
  await queue.step(now);
  return sent;
}

/** A shed of Mail Hero that the owner started on Home at NOW, for `hours`. */
export function homeShed(h: Harness, hours = 1): string {
  const run_id = 'op-home-made';
  h.guard.ledger.record({
    run_id,
    at: NOW,
    via: 'home',
    lease_id: null,
    request_id: request(90),
    item: null,
    kind: 'run',
    app: 'mail-hero',
    op: 'shed',
    tier: 'T1',
    undo: 'expires',
    target: null,
    until: NOW + hours * HOUR,
    params: {},
    undo_of: null,
  });
  return run_id;
}

// ---- the repair run ------------------------------------------------------------------------------------------------

/** What ops_fix_list hands out at `now`. */
export async function tickets(h: Harness, now = NOW): Promise<Ticket[]> {
  const listed = await h.guard.fixList('ops', now);
  if (!listed.ok) throw new Error(`no synthetic tickets: ${listed.code}`);
  return listed.tickets;
}

/** The one ticket ops_fix_list hands out at `now`. */
export async function ticket(h: Harness, now = NOW): Promise<Ticket> {
  const [first, ...rest] = await tickets(h, now);
  if (first === undefined || rest.length > 0) throw new Error('not one synthetic ticket');
  return first;
}

const SUMMARY = 'Synthetic: the step read the wrong table.';
export const COMMIT = 'a'.repeat(40);
/** The four results a run may report, each with the fields it needs. */
export const MERGED = { result: 'merged', summary: SUMMARY, pull_request: 41, commit: COMMIT };
export const EXPLAINED = { result: 'explained', summary: SUMMARY, reason: 'handed_off', days: 3 };
export const FAILED = { result: 'failed', summary: SUMMARY };
export const ASK = { result: 'ask', summary: SUMMARY, ask: 'step', step: '合成：打开开关' };

/** The run's report under the lock of `held`, by default on the ticket's own item. */
export const report = (h: Harness, held: Pick<Ticket, 'item' | 'lock'>, fields: JsonObject, now = NOW + MINUTE) =>
  h.guard.fixReport(
    'ops',
    { item_id: held.item.id, lock_id: held.lock.lock_id, token: held.lock.token, ...fields } as never,
    now,
  );

/** An item of the repair run's that it handed to the owner with `ask` at NOW. */
export async function asked(h: Harness, ask: string, itemCode = 'synthetic_slow'): Promise<Item> {
  const item = opened(h, itemCode);
  const outcome = await report(h, await ticket(h), { ...ASK, ask });
  if (!outcome.ok) throw new Error(`no synthetic question: ${outcome.code}`);
  return fresh(h, item);
}

// ---- the owner -----------------------------------------------------------------------------------------------------

interface DecideStep {
  readonly via?: 'ops_owner' | 'home';
  readonly now?: number;
  readonly etag?: string;
  readonly proof?: string;
}

/** The owner's decision on `item` as request `n`, by default through the assistant and with the item's etag now. */
export const decide = (
  h: Harness,
  item: Item,
  n: number,
  decision: JsonObject,
  { via = 'ops_owner', now = NOW + HOUR, etag = fresh(h, item).etag, proof }: DecideStep = {},
) =>
  h.guard.decide(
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

/** Home's owner request `n`, with the passkey proof if any. */
export const signed = <T extends object>(n: number, fields: T, proof?: string) => ({
  request_id: request(n),
  ...fields,
  ...(proof === undefined ? {} : { proof }),
});

/** The owner's command as request `n` through the assistant. */
export const command = (h: Harness, n: number, value: JsonObject, now = NOW) =>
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

// ---- what is left of it --------------------------------------------------------------------------------------------

/** The codes of the guardrails' own conditions at `now`. */
export const conditions = (h: Harness, now: number): string[] =>
  guardConditions(h.guard.switches, h.wake, h.state, now).map((entry) => entry.code);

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
