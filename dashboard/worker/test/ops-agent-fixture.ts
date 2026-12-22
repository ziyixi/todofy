/**
 * The fixture of the tests of OpsCalls and Home's self-test item (ops-agent.test.ts, ops-calls.test.ts): a harness with
 * the self-test rules and operations and OpsCalls over it, the calls of a round and a reset, synthetic plans and one
 * step of the operation queue with no app reachable.
 */
import { Switches } from '../src/guardrails/switches.ts';
import { SELFTEST_CHANGE, withSelftest, withSelftestOps } from '../src/guardrails/selftest.ts';
import { SELFTEST_CODE, type Item } from '../src/items/schema.ts';
import { OpQueue } from '../src/op-queue.ts';
import { OpsCalls, type OpsMethod, type OpsRole, type StoredReport } from '../src/ops-calls.ts';
import { harness, MINUTE, request, ROUND, TEST_REGISTRY, type Harness } from './guardrails-fixture.ts';
import type { JsonObject } from './ops-policy-fixture.ts';

const REGISTRY = withSelftestOps(TEST_REGISTRY);

export interface Calls {
  readonly h: Harness;
  readonly calls: OpsCalls;
  /** Home's last tick, as the brief and the verification read it. */
  tick: number | null;
  open: boolean;
}

/** A harness with the self-test rules and operations, as HomeState loads them, and OpsCalls over it. */
export async function setUp(edit?: (value: JsonObject) => void, open = false): Promise<Calls> {
  const h = await harness(edit, REGISTRY);
  h.state = withSelftest(h.state);
  const c: Calls = { h, calls: undefined as unknown as OpsCalls, tick: null, open };
  const calls = new OpsCalls({
    guardrails: h.guard,
    inbox: h.items,
    readRows: h.readRows,
    switches: new Switches(h.docs),
    policy: () => h.state,
    lastTickAt: () => c.tick,
    tickStaleMs: 75 * MINUTE,
    report: (app) => h.docs.doc(`report:${app}`) as StoredReport | null,
    putReport: (app, report, now) => {
      h.docs.putDoc(`report:${app}`, report, now);
    },
    fixRunsOpen: open,
  });
  return Object.assign(c, { calls });
}

export const draftPolicy = (value: JsonObject): void => {
  value.status = 'draft';
};

/** The lease maximum of a round checked in at ROUND (the fixture's 17 minutes): its plans are approvable from then. */
export const LEASE_END = ROUND + 17 * MINUTE;

type Answer = Record<string, unknown> & {
  ok?: boolean;
  code?: string | null;
  item?: { id: string; etag: string; state: string } | null;
};

export async function call(
  c: Calls,
  role: OpsRole,
  method: OpsMethod,
  input: unknown,
  now = ROUND + MINUTE,
): Promise<Answer> {
  return (await c.calls.call(role, method, input, now)) as Answer;
}

export const outcome = (answer: Answer): string => (answer.ok === true ? 'ok' : String(answer.code));

/** The outcome of a call: `ok`, or the code it was refused with. */
export const code = async (...args: Parameters<typeof call>): Promise<string> => outcome(await call(...args));

export function item(answer: Answer): { id: string; etag: string; state: string } {
  if (answer.item === null || answer.item === undefined) throw new Error(`no synthetic item: ${outcome(answer)}`);
  return answer.item;
}

interface Round {
  readonly lease_id: string;
  readonly token: string;
}
type Target = Pick<Item, 'id' | 'etag'>;

/** The agent writes `event` on `target` in its round, citing `rule` when given. */
export const write = (
  c: Calls,
  round: Round,
  { id, etag }: Target,
  event: unknown,
  { rule, now }: { rule?: string; now?: number } = {},
): Promise<Answer> =>
  call(
    c,
    'agent',
    'writeItem',
    { ...round, item_id: id, etag, ...(rule === undefined ? {} : { rule_id: rule }), event },
    now,
  );

/** The agent runs `op` on `target` by `rule` in its round, with a plan for a proposal. */
export const run = (
  c: Calls,
  round: Round,
  { id, etag }: Target,
  { rule, op, plan, now }: { rule: string; op: string; plan?: unknown; now?: number },
): Promise<Answer> =>
  call(
    c,
    'agent',
    'runItemOp',
    { ...round, item_id: id, etag, rule_id: rule, op_id: op, ...(plan === undefined ? {} : { plan }) },
    now,
  );

/** The agent ends its round. */
export const end = (c: Calls, round: Round, now: number): Promise<string> =>
  code(c, 'agent', 'checkin', { action: 'end', ...round, outcome: 'ok' }, now);

/** The agent starts `target` and escalates it with `plan` by `rule`: the item then. */
export async function escalate(
  c: Calls,
  round: Round,
  target: Target,
  rule: string,
  plan: unknown,
): Promise<{ id: string; etag: string; state: string }> {
  const started = item(await write(c, round, target, { kind: 'start' }));
  return item(await write(c, round, started, { kind: 'escalate', plan }, { rule }));
}

/** The owner reads item `id` and approves its first option with that read's token, as request `n`. */
export async function approve(c: Calls, id: string, n: number, now: number): Promise<Answer> {
  const owner = (await call(c, 'owner', 'readItem', { item_id: id }, now)).owner as {
    etag: string;
    approvable: { plan_id: string; fingerprint: string }[];
    token: { token: string } | null;
  };
  const option = owner.approvable[0];
  if (option === undefined || owner.token === null) throw new Error('no synthetic option');
  const { plan_id, fingerprint } = option;
  const decision = { kind: 'approve', plan_id, fingerprint, token: owner.token.token };
  return call(c, 'owner', 'decide', { request_id: request(n), item_id: id, etag: owner.etag, decision }, now + MINUTE);
}

/** A reset to `scenario` by the agent in its round `by`, or by the owner, with request id `n`. */
export async function reset(
  c: Calls,
  scenario: string,
  by: Round | 'owner',
  n = 1,
  now = ROUND + MINUTE,
): Promise<{ id: string; etag: string; state: string }> {
  const input = by === 'owner' ? { request_id: request(n), scenario } : { request_id: request(n), scenario, ...by };
  return item(await call(c, by === 'owner' ? 'owner' : 'agent', 'resetSelftest', input, now));
}

export async function lease(c: Calls, now = ROUND): Promise<Round> {
  const answer = await call(c, 'agent', 'checkin', { action: 'start' }, now);
  if (answer.ok !== true) throw new Error(`synthetic check-in refused: ${outcome(answer)}`);
  return { lease_id: String(answer.lease_id), token: String(answer.token) };
}

export const PLAN = {
  conclusion: '合成：自检。',
  root_cause: 'Synthetic: the self-test path.',
  consequence: 'Synthetic: nothing happens.',
  recommendation: {
    type: 'runtime_op',
    op: SELFTEST_CHANGE,
    target: 'dashboard',
    summary: 'Synthetic: change nothing.',
  },
};
export const CODE_PLAN = {
  ...PLAN,
  recommendation: {
    type: 'code_change',
    target: 'dashboard',
    scope: ['synthetic/app/step.ts'],
    summary: 'Synthetic: edit nothing.',
  },
};

/** One step of the operation queue at `now` with no app reachable: the calls it tried to make. */
export async function queueStep(c: Calls, now: number): Promise<string[]> {
  const tried: string[] = [];
  const refuse = (name: string) => () => {
    tried.push(name);
    return Promise.reject(new Error('no call in this test'));
  };
  const queue = new OpQueue({
    storage: c.h.store.storage,
    readRows: c.h.readRows,
    registry: TEST_REGISTRY,
    env: { MAIL_HERO: { runOp: refuse('runOp'), getOpRun: refuse('getOpRun') } } as never,
    inbox: c.h.items,
    status: () => ({ capabilities: ['op_catalog'] }) as never,
    home: { start: refuse('start'), resume: refuse('resume'), shed: refuse('shed'), unshed: refuse('unshed') },
    policy: () => c.h.state,
    switches: c.h.guard.switches,
    platform: { run: refuse('run'), get: refuse('get') },
  });
  await queue.step(now);
  return tried;
}

export function selftestItem(c: Calls): Item {
  const found = c.h.items.find('dashboard', SELFTEST_CODE);
  if (found === null) throw new Error('no synthetic self-test item');
  return found;
}
