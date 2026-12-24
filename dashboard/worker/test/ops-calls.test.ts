/**
 * What the repair run and the assistant read and write (src/ops-calls.ts), through OpsAgentApi over a real HomeState
 * under the synthetic policy (ops-agent-fixture.ts): the exact shape of the overview, the items, one item, the tickets,
 * a repair's report, a decision and a command. The rules behind them are in the guardrails' tests, the brief is in
 * ops-brief.test.ts.
 */
import { afterAll, describe, expect, it } from 'vitest';
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import { sha256 } from '../src/guardrails/tokens.ts';
import { TICKETS_MAX } from '../src/guardrails/gate.ts';
import type { Item } from '../src/items/schema.ts';
import { ITEMS_PAGE_MAX } from '../src/ops-calls.ts';
import { REGISTRY } from '../src/registry.ts';
import { closeStores } from './backup-fixture.ts';
import {
  APP,
  asking,
  CARDS,
  current,
  DAY,
  GRANT_KEY,
  HOUR,
  iso,
  MINUTE,
  NOW,
  open,
  report,
  request,
  ROOT,
  run,
  setUp,
  type Ops,
} from './ops-agent-fixture.ts';
import { at } from './ops-policy-fixture.ts';

afterAll(closeStores);

const EVIDENCE = {
  codes: ['synthetic_step'],
  metrics: { failures: 3 },
  times: { last_ok: iso(NOW - DAY) },
  ids: { run: 'run-7' },
};
const COMMIT = 'c'.repeat(40);

/** An item as a list has it. */
const summary = (item: Item, title: string, loss: string): W.ItemSummary =>
  ({
    id: item.id,
    etag: item.etag,
    app: item.app,
    code: item.code,
    object: '',
    state: 'new',
    active: true,
    opened_at: iso(NOW - HOUR),
    state_at: iso(NOW - HOUR),
    has_owner_note: false,
    title,
    loss,
    handler: 'claude',
  }) as W.ItemSummary;

/** `fields` without `keys`: a field without a value is left out. */
function without<T extends object, K extends keyof T>(fields: T, ...keys: readonly K[]): Omit<T, K> {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => !keys.includes(key as K))) as Omit<T, K>;
}

/** What a repair run is handed. */
const ticketsOf = async (ops: Ops): Promise<readonly W.Ticket[]> => (await ops.agent.readFixes({})).tickets ?? [];

describe('the overview', () => {
  it('counts the open items by state and by who has them', async () => {
    const ops = await setUp();
    open(ops, 'demo_down');
    open(ops, 'demo_echo', { handler: null, cause: `${APP}/demo_down` });
    open(ops, 'demo_login', { handler: 'owner' });
    open(ops, 'demo_slow', { handler: 'home', state: 'in_progress' });
    // The owner took the step: Home watches whether it helped.
    open(ops, 'consumers_overdue', { app: 'mail-hero', handler: 'owner', state: 'fixed_pending_verify' });
    open(ops, 'backup_stale', { app: 'mail-hero', state: 'shelved', handler: null, shelved_until: NOW + DAY });
    open(ops, 'app_down', { app: 'mail-hero', state: 'closed', handler: null, reason: 'recovered' });
    expect(await ops.agent.readOverview({})).toEqual({
      generated_at: iso(NOW),
      agent_mode: 'allow_t1',
      states: { fixed_pending_verify: 1, in_progress: 1, new: 3, shelved: 1 },
      headline: { usage: null, backups_overdue: 0, private: [], not_connected: ['usage', 'private'] },
      handlers: { claude: 1, home: 2, joined: 1, owner: 1 },
    });
  });

  it('tells the switch in effect: off without a policy, never above reading under a draft', async () => {
    const mode = async (ops: Ops): Promise<string> => (await ops.agent.readOverview({})).agent_mode;
    expect(await mode(await setUp({ policy: null }))).toBe('off');
    expect(await mode(await setUp({ policy: (value) => void (value.status = 'draft') }))).toBe('read_only');
    expect(await mode(await setUp({ switches: { agent_mode: 'off' } }))).toBe('off');
  });
});

describe('the items', () => {
  it('are listed with their card and who has them, by state and app', async () => {
    const ops = await setUp();
    const down = open(ops, 'demo_down');
    const echo = open(ops, 'demo_echo', { handler: null, cause: `${APP}/demo_down` });
    const other = open(ops, 'synthetic_unknown', { app: 'mail-hero' });
    const closed = open(ops, 'demo_slow', { state: 'closed', handler: null, active: false });
    const { items, next } = await ops.agent.readItems({});
    expect(next).toBeNull();
    expect(items).toEqual([
      summary(down, CARDS.demo_down.name, 'now'),
      {
        ...without(summary(echo, CARDS.demo_echo.name, 'later'), 'handler'),
        cause: { source: APP, code: 'demo_down' },
      },
      // An error no card names has no words of its own.
      without(summary(other, '', ''), 'title', 'loss'),
    ]);
    const ids = async (input: W.ReadItemsRequest): Promise<string[]> =>
      (await ops.agent.readItems(input)).items.map((item) => item.id);
    expect(await ids({ app: 'mail-hero' })).toEqual([other.id]);
    expect(await ids({ state: 'closed' })).toEqual([closed.id]);
    expect(await ids({ state: 'closed', app: 'mail-hero' })).toEqual([]);
  });

  it('come a page at a time, each after the last item of the one before', async () => {
    const ops = await setUp();
    for (let n = 0; n <= ITEMS_PAGE_MAX; n++) open(ops, `synthetic_${String(n)}`);
    const first = await ops.agent.readItems({});
    expect([first.items.length, first.next]).toEqual([ITEMS_PAGE_MAX, `M-${String(ITEMS_PAGE_MAX)}`]);
    const last = await ops.agent.readItems({ after: first.next ?? '' });
    expect([last.items.map((item) => item.id), last.next]).toEqual([[`M-${String(ITEMS_PAGE_MAX + 1)}`], null]);
    const two = await ops.agent.readItems({ after: 'M-7', limit: 2 });
    expect([two.items.map((item) => item.id), two.next]).toEqual([['M-8', 'M-9'], 'M-9']);
  });
});

describe('one item', () => {
  it('reads the same on both connections: the error, its card, what follows from it and what was tried', async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_down', {
      evidence: EVIDENCE,
      state: 'fixed_pending_verify',
      state_at: NOW - 20 * MINUTE,
      openings: [NOW - 9 * DAY, NOW - HOUR],
      owner_note: { text: '合成：我改过设置', at: NOW - 50 * MINUTE, relayed: true },
      report: report('merged', { pull_request: 41 }, 20 * MINUTE),
    });
    const echo = open(ops, 'demo_echo', { handler: null, cause: `${APP}/demo_down` });
    ops.ledger.record(run(item));
    const expected: W.ReadItemResponse = {
      ok: true,
      code: null,
      view: {
        item: {
          id: item.id,
          etag: item.etag,
          app: APP,
          code: 'demo_down',
          object: '',
          state: 'fixed_pending_verify',
          active: true,
          first_seen: iso(NOW - HOUR),
          opened_at: iso(NOW - HOUR),
          last_seen: iso(NOW - HOUR),
          state_at: iso(NOW - 20 * MINUTE),
          harmless_until: null,
          shelved_until: null,
          reason: null,
          evidence: EVIDENCE,
          owner_note: { text: '合成：我改过设置', at: iso(NOW - 50 * MINUTE), relayed: true },
          linked_to: null,
          linked_until: null,
          handler: 'claude',
          openings: [iso(NOW - 9 * DAY), iso(NOW - HOUR)],
          report: {
            at: iso(NOW - 20 * MINUTE),
            result: 'merged',
            summary: { text: '合成：看过了', agent_authored: true },
            pull_request: 41,
            ask: null,
            step: null,
            answer: null,
          },
        },
        card: {
          title: CARDS.demo_down.name,
          loss: 'now',
          loss_text: CARDS.demo_down.loss_text,
          repair: 'claude',
          owner_step: null,
          note: CARDS.demo_down.note,
        },
        joined: [
          {
            ...without(summary(echo, CARDS.demo_echo.name, 'later'), 'handler'),
            cause: { source: APP, code: 'demo_down' },
          },
        ],
        runs: [
          {
            run_id: 'op-synthetic-1',
            app: 'mail-hero',
            op: 'backup_now',
            state: 'queued',
            code: null,
            at: iso(NOW - 30 * MINUTE),
            finished_at: null,
            effect_until: null,
            counters: {},
            verify: 'pending',
          },
        ],
        root: ROOT,
      },
    };
    expect(await ops.agent.readItem({ item_id: item.id })).toEqual(expected);
    expect(await ops.owner.readItem({ item_id: item.id })).toEqual(expected);
  });

  it('lists the first 32 that follow from it, and its newest four operations', async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_down');
    for (let n = 0; n < 33; n++)
      open(ops, 'demo_echo', { object: `part-${String(n)}`, handler: null, cause: `${APP}/demo_down` });
    for (let n = 0; n < 5; n++) ops.ledger.record(run(item, { run_id: `op-${String(n)}`, at: NOW - (9 - n) * MINUTE }));
    const { view } = await ops.agent.readItem({ item_id: item.id });
    expect([view?.joined?.length, view?.joined?.[0]?.object]).toEqual([32, 'part-0']);
    expect(view?.runs.map((entry) => entry.run_id)).toEqual(['op-4', 'op-3', 'op-2', 'op-1']);
  });

  it("carries the repair run's question and the owner's answer to it", async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_slow', asking('money', '合成：换大一档，可以吗？'));
    const asked = async (): Promise<W.RepairReport | null | undefined> =>
      (await ops.owner.readItem({ item_id: item.id })).view?.item.report;
    expect(await asked()).toMatchObject({
      result: 'ask',
      ask: 'money',
      step: { text: '合成：换大一档，可以吗？', agent_authored: true },
      answer: null,
    });
    const decision = { kind: 'answer', yes: false } as const;
    await ops.owner.decide({ request_id: request(1), item_id: item.id, etag: item.etag, decision });
    expect(await asked()).toMatchObject({ answer: false });
  });

  it('says why there is none, and is closed to the assistant while its switch is off', async () => {
    const ops = await setUp({ switches: { mcp_command: 'off' } });
    const item = open(ops, 'demo_slow');
    expect(await ops.agent.readItem({ item_id: 'M-99' })).toEqual({ ok: false, code: 'item_not_found' });
    expect(await ops.owner.readItem({ item_id: item.id })).toEqual({ ok: false, code: 'switch_off' });
    expect((await ops.agent.readItem({ item_id: item.id })).ok).toBe(true);
  });

  it.each([...new Set(REGISTRY.signals.map(({ source }) => source))])(
    'has room for the cards of %s',
    async (source) => {
      const ops = await setUp();
      for (const { code } of REGISTRY.signals.filter((card) => card.source === source)) {
        const item = open(ops, code, { app: source === '*' ? 'mail-hero' : source });
        expect((await ops.owner.readItem({ item_id: item.id })).ok).toBe(true);
      }
    },
  );
});

describe('the tickets', () => {
  it('hand out what the day has room for, what is missing now first, each with its lock', async () => {
    const ops = await setUp({ bindings: { OPS_FIX_GRANT_KEY: GRANT_KEY } });
    open(ops, 'demo_slow', { at: NOW - 3 * HOUR });
    const down = open(ops, 'demo_down');
    open(ops, 'demo_echo', { handler: null, cause: `${APP}/demo_down` });
    open(ops, 'demo_login', { handler: 'owner' });
    open(ops, 'synthetic_unknown', { at: NOW - 2 * HOUR });
    open(ops, 'synthetic_other');
    const answer = await ops.agent.readFixes({});
    expect(answer).toMatchObject({ ok: true, code: null, more: true });
    const tickets = answer.tickets ?? [];
    expect(tickets.map(({ why, view }) => [why, view.item.code])).toEqual([
      ['claude', 'demo_down'],
      ['claude', 'demo_slow'],
      ['no_card', 'synthetic_unknown'],
    ]);
    const [ticket] = tickets;
    expect(Object.keys(ticket ?? {}).sort()).toEqual(['lock', 'private_grant', 'public_grant', 'view', 'why']);
    expect(ticket?.view).toEqual((await ops.agent.readItem({ item_id: down.id })).view);
    expect(ticket?.view).toMatchObject({ item: { state: 'in_progress' }, joined: [{ code: 'demo_echo' }], root: ROOT });
    expect(ticket?.lock).toEqual({
      lock_id: expect.stringMatching(/^f-/) as string,
      token: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      expires_at: iso(NOW + 95 * MINUTE),
    });
    expect(new Set(tickets.map(({ lock }) => lock.token)).size).toBe(3);
    // The day's merges are given out.
    expect(await ops.agent.readFixes({})).toEqual({ ok: true, code: null, tickets: [], more: true });
  });

  it('say why the run has each item, and carry no grant without a key', async () => {
    const ops = await setUp({ policy: (value) => void (at(value, 'policy', 'fix_run').merges_per_day = 9) });
    const tried = open(ops, 'demo_down');
    ops.ledger.record(run(tried));
    open(ops, 'demo_slow', { openings: [NOW - 9 * DAY, NOW - 4 * DAY, NOW - HOUR] });
    open(ops, 'demo_login', { owner_note: { text: '合成：登录过了', at: NOW - MINUTE, relayed: true } });
    const { tickets = [], more } = await ops.agent.readFixes({});
    expect(more).toBe(false);
    expect(tickets.map((ticket) => [ticket.view.item.code, ticket.why])).toEqual([
      ['demo_down', 'op_failed'],
      ['demo_slow', 'recurs'],
      ['demo_login', 'owner'],
    ]);
    for (const ticket of tickets) expect(Object.keys(ticket).sort()).toEqual(['lock', 'view', 'why']);
  });

  it(`are ${String(TICKETS_MAX)} at most in one answer`, async () => {
    const ops = await setUp({ policy: (value) => void (at(value, 'policy', 'fix_run').merges_per_day = 12) });
    for (let n = 0; n < 10; n++) open(ops, `synthetic_${String(n)}`);
    const first = await ops.agent.readFixes({});
    expect([first.tickets?.length, first.more]).toEqual([TICKETS_MAX, true]);
  });

  it('are none while the repair run may not act', async () => {
    const refused = async (options: Parameters<typeof setUp>[0]): Promise<unknown> => {
      const ops = await setUp(options);
      const item = open(ops, 'demo_slow');
      const answer = await ops.agent.readFixes({});
      expect(current(ops, item)).toEqual(item);
      return answer;
    };
    const none = { ok: false, tickets: [], more: false };
    expect(await refused({ switches: { agent_mode: 'off' } })).toEqual({ ...none, code: 'agent_off' });
    expect(await refused({ switches: { agent_mode: 'read_only' } })).toEqual({ ...none, code: 'agent_read_only' });
    expect(await refused({ policy: (value) => void (value.status = 'draft') })).toEqual({
      ...none,
      code: 'agent_read_only',
    });
    expect(await refused({ policy: null })).toEqual({ ...none, code: 'agent_off' });
  });
});

describe("a repair's report", () => {
  /** The next ticket's item, and a report on it with these fields. */
  async function taken(ops: Ops): Promise<(fields: Partial<W.ReportFixRequest>) => Promise<W.ReportFixResponse>> {
    const [ticket] = await ticketsOf(ops);
    if (ticket === undefined) throw new Error('no synthetic ticket');
    const { lock_id, token } = ticket.lock;
    const told = { lock_id, token, item_id: ticket.view.item.id, result: 'failed', summary: '合成：做了什么' } as const;
    return (fields) => ops.agent.reportFix({ ...told, ...fields });
  }

  it.each([
    [{ result: 'merged', commit: COMMIT, pull_request: 7 }, 'fixed_pending_verify', { handler: 'claude' }],
    [{ result: 'explained', reason: 'expected', days: 2 }, 'harmless', { harmless_until: NOW + 2 * DAY }],
    [{ result: 'failed' }, 'new', { handler: 'claude', retry_at: NOW + DAY }],
    [{ result: 'ask', ask: 'login', step: '合成：登录一次' }, 'new', { handler: 'owner' }],
  ] as const)('%o moves the item on', async (fields, state, kept) => {
    const ops = await setUp();
    const item = open(ops, 'demo_slow');
    const tell = await taken(ops);
    const answer = await tell(fields);
    const now = current(ops, item);
    expect(answer).toEqual({ ok: true, code: null, item: { id: item.id, etag: now.etag, state } });
    expect(now).toMatchObject({
      ...kept,
      state,
      report: { at: NOW, result: fields.result, summary: { text: '合成：做了什么', agent_authored: true } },
    });
    // The lock is spent with it.
    expect(await tell(fields)).toEqual({ ok: false, code: 'lock_invalid', item: null });
  });

  it('is refused without its words, which the wire cannot ask for', async () => {
    const ops = await setUp();
    open(ops, 'demo_slow');
    const [ticket] = await ticketsOf(ops);
    if (ticket === undefined) throw new Error('no synthetic ticket');
    const { lock_id, token } = ticket.lock;
    const report = { lock_id, token, item_id: ticket.view.item.id, result: 'failed' } as const;
    expect(await ops.agent.reportFix(report)).toEqual({ ok: false, code: 'invalid_input', item: null });
  });

  it('is refused without what its result needs, or with another lock, and changes nothing', async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_slow');
    const tell = await taken(ops);
    const held = current(ops, item);
    const refused: [Partial<W.ReportFixRequest>, string][] = [
      [{ token: 'b'.repeat(64) }, 'lock_invalid'],
      [{ lock_id: 'f-other' }, 'lock_invalid'],
      [{ item_id: 'M-99' }, 'lock_invalid'],
      [{ result: 'merged' }, 'invalid_input'],
      [{ result: 'merged', commit: COMMIT }, 'invalid_input'],
      [{ result: 'merged', commit: COMMIT.slice(0, 9), pull_request: 41 }, 'invalid_input'],
      [{ result: 'explained', reason: 'expected' }, 'invalid_input'],
      [{ result: 'explained', days: 1 }, 'invalid_input'],
      // Longer than anything may be set aside.
      [{ result: 'explained', reason: 'expected', days: 7 }, 'invalid_input'],
      [{ result: 'ask', ask: 'money' }, 'invalid_input'],
      // A text without a letter, and one with a hidden character.
      [{ summary: '...' }, 'invalid_input'],
      [{ summary: '合成\u200b' }, 'invalid_input'],
    ];
    for (const [fields, code] of refused)
      expect([fields, await tell(fields)]).toEqual([fields, { ok: false, code, item: null }]);
    expect(current(ops, item)).toEqual(held);
    expect((await tell({})).ok).toBe(true);
  });
});

describe("the owner's word on an item", () => {
  /** The answer to `decision` on `item`, and the item then. */
  const decide = async (ops: Ops, item: Item, decision: W.Decision, n = 1): Promise<W.DecideResponse> =>
    ops.owner.decide({ request_id: request(n), item_id: item.id, etag: current(ops, item).etag, decision });

  it.each([
    [{ kind: 'owner_done' }, 'fixed_pending_verify', { handler: 'owner' }],
    [{ kind: 'note', note: '合成：先看设置' }, 'new', { owner_note: { text: '合成：先看设置', relayed: true } }],
    [{ kind: 'shelve', until: iso(NOW + 5 * DAY) }, 'shelved', { shelved_until: NOW + 5 * DAY, handler: null }],
    [{ kind: 'close', reason: 'not_needed' }, 'closed', { reason: 'not_needed', handler: null }],
  ] as const)('%o moves the item on', async (decision, state, kept) => {
    const ops = await setUp();
    const item = open(ops, 'demo_login', { handler: 'owner', active: false });
    const answer = await decide(ops, item, decision);
    const now = current(ops, item);
    expect(now).toMatchObject({ state, ...kept });
    expect(answer).toEqual({ ok: true, code: null, home_path: null, item: { id: item.id, etag: now.etag, state } });
  });

  it("takes exactly its kind's fields", async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_slow', asking('money', '合成：可以吗？'));
    const until = iso(NOW + DAY);
    const malformed: W.Decision[] = [
      { kind: 'owner_done', yes: true },
      { kind: 'owner_done', note: '合成' },
      { kind: 'answer' },
      { kind: 'answer', yes: true, note: '合成' },
      { kind: 'note' },
      { kind: 'note', note: '合成', reason: 'not_needed' },
      { kind: 'shelve' },
      { kind: 'shelve', until, reason: 'not_needed' },
      { kind: 'close' },
      { kind: 'close', reason: 'not_needed', until },
    ];
    for (const decision of malformed)
      expect([decision, await decide(ops, item, decision)]).toEqual([
        decision,
        { ok: false, code: 'invalid_input', home_path: null, item: null },
      ]);
    expect(current(ops, item)).toEqual(item);
  });

  it('sends the owner to Home for what only their passkey may do there', async () => {
    const ops = await setUp();
    const home = { ok: false, code: 'home_only', home_path: '/#/items', item: null };
    const access = open(ops, 'demo_slow', asking('access', '合成：开这个权限，可以吗？'));
    const deleting = open(ops, 'synthetic_full', asking('delete', '合成：删掉旧的，可以吗？'));
    const down = open(ops, 'demo_down');
    const login = open(ops, 'demo_login', { handler: 'owner' });
    const close = { kind: 'close', reason: 'not_needed' } as const;
    const shelve = { kind: 'shelve', until: iso(NOW + DAY) } as const;
    let n = 0;
    for (const [item, decision] of [
      [access, { kind: 'answer', yes: true }],
      [deleting, { kind: 'answer', yes: true }],
      [down, close],
      [down, shelve],
      [login, close],
      [login, shelve],
    ] as const) {
      expect([item.code, decision.kind, await decide(ops, item, decision, ++n)]).toEqual([
        item.code,
        decision.kind,
        home,
      ]);
      expect(current(ops, item)).toEqual(item);
    }
    // A no widens nothing.
    expect(await decide(ops, access, { kind: 'answer', yes: false }, n + 1)).toMatchObject({ ok: true });
  });

  it('is refused for an item that changed since it was read, and while the switch keeps the assistant from writing', async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_login', { handler: 'owner' });
    const input = { item_id: item.id, etag: item.etag, decision: { kind: 'owner_done' } } as const;
    expect((await ops.owner.decide({ ...input, request_id: request(1) })).ok).toBe(true);
    const refused = { ok: false, home_path: null, item: null };
    expect(await ops.owner.decide({ ...input, request_id: request(2) })).toEqual({ ...refused, code: 'item_changed' });
    const reading = await setUp({ switches: { mcp_command: 'read_only' } });
    expect(await decide(reading, open(reading, 'demo_slow'), { kind: 'owner_done' })).toEqual({
      ...refused,
      code: 'switch_read_only',
    });
  });
});

describe("the owner's commands", () => {
  const command = (ops: Ops, given: W.OwnerCommand, n = 1): Promise<W.CommandResponse> =>
    ops.owner.command({ request_id: request(n), command: given });
  const DONE = { ok: true, code: null, home_path: null, until: null, item: null, run_id: null };

  it('lower a switch, and send the owner to Home to raise one', async () => {
    const ops = await setUp();
    const lower = { kind: 'switch', switch: 'agent_mode', to: 'read_only' } as const;
    expect(await command(ops, lower)).toEqual({ ...DONE, applied: 'agent_mode' });
    expect((await ops.agent.readOverview({})).agent_mode).toBe('read_only');
    expect(await command(ops, { ...lower, to: 'allow_t1' }, 2)).toEqual({
      ...DONE,
      ok: false,
      code: 'home_only',
      home_path: '/#/items',
      applied: null,
    });
    expect((await ops.agent.readOverview({})).agent_mode).toBe('read_only');
  });

  it('hold an operation for hours or until a time, within its bound, and undo it', async () => {
    const ops = await setUp();
    const shed = { kind: 'tighten', app: 'mail-hero', op: 'shed' } as const;
    const held = await command(ops, { ...shed, hours: 4 });
    expect(held).toEqual({ ...DONE, applied: 'shed', until: iso(NOW + 4 * HOUR), run_id: held.run_id });
    expect(held.run_id).toMatch(/^op-/);
    expect(await command(ops, { kind: 'undo', change_id: held.run_id ?? '' }, 2)).toMatchObject({
      ok: true,
      applied: 'undo',
    });
    // The policy's longest pause is 20 hours.
    expect(await command(ops, { kind: 'usage_window', until: iso(NOW + 9 * DAY) }, 3)).toMatchObject({
      ok: true,
      applied: 'usage_window',
      until: iso(NOW + 20 * HOUR),
    });
  });

  it("write the owner's question down as an item of the repair run's", async () => {
    const ops = await setUp();
    const note = '合成：昨天为什么慢？';
    const answer = await command(ops, { kind: 'owner_question', app: APP, note });
    const [item] = ops.inbox.open();
    expect(answer).toEqual({
      ...DONE,
      applied: 'owner_question',
      item: { id: item?.id, etag: item?.etag, state: 'new' },
    });
    expect(item).toMatchObject({ app: APP, code: 'owner_question', owner_note: { text: note, relayed: true } });
  });

  it("take exactly their kind's fields", async () => {
    const ops = await setUp();
    const malformed: W.OwnerCommand[] = [
      { kind: 'switch', switch: 'agent_mode' },
      { kind: 'switch', switch: 'agent_mode', to: 'allow' },
      { kind: 'switch', switch: 'agent_mode', to: 'off', hours: 1 },
      { kind: 'tighten', app: 'mail-hero', op: 'shed' },
      { kind: 'tighten', app: 'mail-hero', op: 'shed', hours: 1, until: iso(NOW + HOUR) },
      { kind: 'tighten', app: 'mail-hero', op: 'shed', hours: 1, note: '合成' },
      { kind: 'undo' },
      { kind: 'undo', change_id: 'op-1', app: APP },
      { kind: 'owner_question', app: APP },
      { kind: 'owner_question', app: APP, note: '合成？', op: 'shed' },
      { kind: 'usage_window' },
      { kind: 'usage_window', hours: 1, app: 'mail-hero' },
    ];
    for (const given of malformed)
      expect([given, await command(ops, given)]).toEqual([
        given,
        { ...DONE, ok: false, code: 'invalid_input', applied: null },
      ]);
    expect(ops.readRows('SELECT * FROM ops_audit')).toEqual([]);
  });
});

describe('what never leaves', () => {
  it("a lock's token but in its ticket, its grants, the policy's limits and keys, and what an item is told apart by", async () => {
    const WAKE_TOKEN = 'synthetic-wake-token-0001';
    const TASK = 'trig_0Synthetic0Task';
    const ops = await setUp({
      policy: (value) => void (at(value, 'policy', 'fix_run').wake_task = TASK),
      bindings: { OPS_FIX_GRANT_KEY: GRANT_KEY, REPAIR_WAKE_TOKEN: WAKE_TOKEN },
    });
    const item = open(ops, 'demo_down', { signature: 'synthetic-signature', evidence: EVIDENCE });
    const [ticket] = await ticketsOf(ops);
    if (ticket === undefined) throw new Error('no synthetic ticket');
    const { token, lock_id } = ticket.lock;
    const hidden = [
      token,
      await sha256(token),
      lock_id,
      ticket.public_grant ?? 'no grant',
      ticket.private_grant ?? 'no grant',
      GRANT_KEY,
      WAKE_TOKEN,
      TASK,
      'synthetic/guarded',
      'synthetic-signature',
    ];
    const read = { item_id: item.id };
    const brief = JSON.stringify(await ops.owner.readBrief({ mode: 'full' }));
    const lists = JSON.stringify([await ops.agent.readOverview({}), await ops.agent.readItems({})]);
    const items = JSON.stringify([await ops.agent.readItem(read), await ops.owner.readItem(read)]);
    for (const text of [brief, lists, items]) for (const secret of hidden) expect(text).not.toContain(secret);
    // Where its code is and the raw evidence are for whoever looks at the item itself.
    for (const detail of [ROOT, 'synthetic_step', 'run-7']) {
      expect(items).toContain(detail);
      expect(lists).not.toContain(detail);
      expect(brief).not.toContain(detail);
    }
    expect(JSON.stringify(ticket)).not.toContain(GRANT_KEY);
  });
});
