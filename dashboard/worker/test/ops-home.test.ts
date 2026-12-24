/**
 * What HomeState answers Home's pages of the inbox (src/ops-home.ts), over a real HomeState under the synthetic policy
 * (ops-agent-fixture.ts): the inbox, a page of items, one item with what the owner may decide, an app's record, and the
 * owner's writes, a passkey proof's refusal told apart from the others. Every answer is checked against its
 * dashboard.ui.v1 schema by the module itself. The workerd suite (runtime/ops-home.test.ts) calls the same through the
 * owner API.
 */
import { afterAll, describe, expect, it } from 'vitest';
import type * as W from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { SWITCHES_KEY } from '../src/guardrails/switches.ts';
import { WAKE_KEY } from '../src/guardrails/wake.ts';
import { recordAudit } from '../src/items/audit.ts';
import type { Item } from '../src/items/schema.ts';
import { BRIEF_READS_KEY } from '../src/items/store.ts';
import { NOT_YET_KEY } from '../src/not-yet.ts';
import {
  ACTIVITY_MAX,
  APP_ITEMS_MAX,
  APP_RUNS_MAX,
  CHANGES_MAX,
  HISTORY_MAX,
  INBOX_MAX,
  NOT_YET_MAX,
  PASSKEY_ACTIVITY_MAX,
  type HomeAnswer,
  type HomeDecision,
} from '../src/ops-home.ts';
import type { PasskeyPurpose } from '../src/passkeys.ts';
import { REGISTRY } from '../src/registry.ts';
import { closeStores } from './backup-fixture.ts';
import {
  APP,
  asking,
  current,
  DAY,
  HOUR,
  iso,
  MINUTE,
  NOW,
  open,
  prove,
  putDoc,
  report,
  request,
  run,
  setUp,
  type Ops,
} from './ops-agent-fixture.ts';
import { at } from './ops-policy-fixture.ts';

afterAll(closeStores);

const HOME = { via: 'home', request_id: 'h-synthetic' } as const;
const nameOf = (item: Pick<Item, 'id'>): string => `opsItems/${item.id}`;
const refused = (code: string, proof = false) => ({ ok: false, code, proof });

/** An answer's value (HomeState answers it as wire JSON of no type). */
function value(answer: HomeAnswer<unknown>): unknown {
  if (!answer.ok) throw new Error(`synthetic answer refused: ${answer.code}`);
  return answer.value;
}

const inbox = async ({ state }: Ops): Promise<W.OpsInbox> => (await state.opsInbox(NOW)) as W.OpsInbox;
const list = async (
  { state }: Ops,
  only: { readonly state?: string; readonly domain?: string },
  size = 50,
  token = '',
): Promise<W.ListOpsItemsResponse> =>
  value(await state.opsItems({ state: only.state, domain: only.domain }, size, token)) as W.ListOpsItemsResponse;
const names = ({ ops_items }: W.ListOpsItemsResponse): string[] => ops_items.map((item) => item.name);
const page = async ({ state }: Ops, item: Pick<Item, 'id'>): Promise<W.OpsItem> =>
  value(await state.opsItem(nameOf(item), NOW)) as W.OpsItem;

describe('the inbox', () => {
  it('lists what is missing now first, then what waits for the owner, then the longest open', async () => {
    const ops = await setUp();
    const slow = open(ops, 'demo_slow', { at: NOW - 9 * HOUR });
    const echo = open(ops, 'demo_echo', { at: NOW - 8 * HOUR, handler: null, cause: `${APP}/demo_down` });
    const login = open(ops, 'demo_login', { handler: 'owner', at: NOW - 2 * HOUR });
    const down = open(ops, 'demo_down');
    // Something missing now that went away counts as the others.
    const gone = open(ops, 'demo_key', { active: false, at: NOW - 3 * HOUR });
    open(ops, 'synthetic_aside', { state: 'shelved', handler: null, shelved_until: NOW + DAY });
    open(ops, 'synthetic_done', { state: 'closed', handler: null });
    const { items, items_omitted, states } = await inbox(ops);
    expect(items.map((item) => item.name)).toEqual([down, login, slow, echo, gone].map(nameOf));
    expect(items_omitted).toBe(0);
    expect(states).toEqual({ new: 5, shelved: 1 });
    expect(items[3]).toEqual({
      name: nameOf(echo),
      etag: echo.etag,
      app: APP,
      code: 'demo_echo',
      state: 'new',
      active: true,
      opened_at: iso(NOW - 8 * HOUR),
      state_at: iso(NOW - 8 * HOUR),
      shelved_until: null,
      handler: null,
      cause: { app: APP, code: 'demo_down', object: '' },
      report: null,
    });
  });

  it('tells how Home and the repairs are, the switches and what is not set up yet', async () => {
    const ops = await setUp({ switches: { agent_mode: 'read_only' } });
    putDoc(ops, 'meta', { last_tick_at: NOW - 10 * MINUTE, last_tick_scheduled: null, last_refresh_at: null });
    putDoc(ops, BRIEF_READS_KEY, { last_read_at: NOW - HOUR });
    putDoc(ops, NOT_YET_KEY, { known: [], codes: [`${APP}/demo_down`] });
    const expected = {
      name: 'opsInbox',
      generated_at: iso(NOW),
      policy: 'active',
      items: [],
      items_omitted: 0,
      not_yet: [{ app: APP, code: 'demo_down', object: '' }],
      activity: [],
      changes: [],
      switches: [
        { name: 'opsSwitches/agent_mode', value: 'read_only', stored: 'read_only' },
        { name: 'opsSwitches/mcp_command', value: 'allow', stored: 'allow' },
      ].map((entry) => ({ ...entry, changed_at: iso(NOW - 30 * DAY), changed_via: 'home', reason: 'owner' })),
      health: {
        agent_stopped: true,
        brief_read_at: iso(NOW - HOUR),
        last_tick_at: iso(NOW - 10 * MINUTE),
        repair_seen_at: null,
        repair_unanswered: false,
      },
      states: {},
    };
    expect(await inbox(ops)).toEqual(expected);
    // Home's page is no read of the brief.
    expect(await inbox(ops)).toEqual(expected);
  });

  it('says that nobody answers the wakes, but not while repairs are stopped', async () => {
    for (const [agent_mode, expected] of [
      ['allow_t1', { agent_stopped: false, repair_unanswered: true, repair_seen_at: iso(NOW - DAY) }],
      ['off', { agent_stopped: true, repair_unanswered: false, repair_seen_at: iso(NOW - DAY) }],
    ] as const) {
      const ops = await setUp({
        policy: (json) => void (at(json, 'policy', 'fix_run').wake_task = 'trig_0Synthetic0Task'),
        switches: { agent_mode },
        bindings: { REPAIR_WAKE_TOKEN: 'synthetic-wake-token-0001' },
      });
      putDoc(ops, WAKE_KEY, { sent_at: NOW - HOUR, sends: 2, answered: false, missed: false, seen_at: NOW - DAY });
      expect((await inbox(ops)).health).toMatchObject(expected);
    }
  });

  it('says whether there is a policy', async () => {
    expect((await inbox(await setUp({ policy: null }))).policy).toBe('missing');
    expect((await inbox(await setUp({ policy: (json) => void (json.status = 'draft') }))).policy).toBe('draft');
  });

  it("shows what Home and the repair run did lately, not the owner's own writes nor a refusal", async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_down');
    const [ticket] = (await ops.agent.readFixes({})).tickets;
    const { lock_id = '', token = '' } = ticket?.lock ?? {};
    const merged = { result: 'merged', commit: 'c'.repeat(40), pull_request: 41, summary: '合成：改好了' } as const;
    await ops.agent.reportFix({ lock_id, token: 'b'.repeat(64), item_id: item.id, ...merged });
    await ops.agent.reportFix({ lock_id, token, item_id: item.id, ...merged });
    const closed = { kind: 'close', reason: 'not_needed' };
    const slow = open(ops, 'demo_slow');
    await ops.state.decideOpsItem({ name: nameOf(slow), etag: slow.etag, request_id: request(1), ...closed }, NOW);
    const late = open(ops, 'backup_failed', { app: 'mail-hero', state: 'in_progress', handler: 'home' });
    const ref = { ...HOME, item: late.number, params: {}, result: 'ok', verify: null, at: NOW + 1 };
    recordAudit(ops.store.storage.sql, { ...ref, ref: HOME, op: 'backup_now' });
    const row = { via: 'ops', item: nameOf(item), app: APP, code: 'demo_down', result: 'ok', verify: null };
    expect((await inbox(ops)).activity).toEqual([
      {
        at: iso(NOW + 1),
        via: 'home',
        item: nameOf(late),
        app: 'mail-hero',
        code: 'backup_failed',
        op: 'backup_now',
        result: 'ok',
        verify: null,
        op_title: '立即备份',
      },
      { ...row, at: iso(NOW), op: 'fix_merged', op_title: null },
      { ...row, at: iso(NOW), op: 'take', op_title: null },
    ]);
  });

  it('names each change in effect, and whether Home can put it back', async () => {
    const ops = await setUp();
    const until = NOW + 3 * HOUR;
    const timed = { undo: 'expires', until } as const;
    ops.ledger.record(run(null, { run_id: 'op-1', op: 'shed', ...timed }));
    ops.ledger.record(run(null, { run_id: 'op-2', op: 'pause_sending', ...timed, via: 'home', at: NOW - MINUTE }));
    // It ran and left nothing to put back.
    ops.ledger.record(run(null, { run_id: 'op-3' }));
    expect((await inbox(ops)).changes).toEqual([
      {
        name: 'opsChanges/op-1',
        app: 'mail-hero',
        op: 'shed',
        until: iso(until),
        undo: 'expires',
        undoable: true,
        op_title: '延后后台任务',
      },
      {
        name: 'opsChanges/op-2',
        app: 'mail-hero',
        op: 'pause_sending',
        until: iso(until),
        undo: 'home',
        undoable: false,
        op_title: '暂停投递',
      },
    ]);
  });

  it('bounds each list, and counts the items it leaves out', async () => {
    const ops = await setUp();
    for (let n = 0; n < INBOX_MAX + 3; n++) {
      const item = open(ops, 'demo_slow', { object: `part-${String(n)}` });
      recordAudit(ops.store.storage.sql, {
        at: NOW - n,
        ref: HOME,
        item: item.number,
        op: 'take',
        params: {},
        result: 'ok',
        verify: null,
      });
      const change = { run_id: `op-${String(n)}`, op: 'shed', undo: 'expires', until: NOW + HOUR } as const;
      ops.ledger.record(run(null, change));
    }
    const codes = Array.from({ length: NOT_YET_MAX + 3 }, (_, n) => `${APP}/synthetic_${String(n)}`);
    putDoc(ops, NOT_YET_KEY, { known: [], codes });
    const { items, items_omitted, activity, changes, not_yet } = await inbox(ops);
    expect([items.length, items_omitted]).toEqual([INBOX_MAX, 3]);
    expect([activity.length, changes.length, not_yet.length]).toEqual([ACTIVITY_MAX, CHANGES_MAX, NOT_YET_MAX]);
  });

  it("lists the passkeys' changes of a week and proofs of a day, the changes never crowded out", async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_down');
    const event = (op: string, ago: number, params: Record<string, string>, number: number | null = null): void => {
      const row = { ref: HOME, item: number, op, params, result: 'ok', verify: null };
      recordAudit(ops.store.storage.sql, { at: NOW - ago, ...row });
    };
    event('passkey_registered', 6 * DAY, { label: 'laptop' });
    event('passkey_removed', 8 * DAY, { label: 'phone' });
    event('passkey_proof', 2 * DAY, { label: 'laptop', purpose: 'quota_plan', value: 'paid' });
    event('passkey_proof', 2 * HOUR, { label: 'laptop', purpose: 'switch', setting: 'agent_mode', value: 'allow_t1' });
    event('passkey_proof', HOUR, { label: 'laptop', purpose: 'decide', decision: 'close' }, item.number);
    const listed = (await inbox(ops)).passkey_activity;
    const proof = { event: 'proof', label: 'laptop' };
    expect(listed).toEqual([
      { ...proof, at: iso(NOW - HOUR), purpose: 'decide', item: nameOf(item), target: 'close' },
      { ...proof, at: iso(NOW - 2 * HOUR), purpose: 'switch', item: null, target: 'allow_t1' },
      { at: iso(NOW - 6 * DAY), event: 'registered', label: 'laptop', purpose: null, item: null, target: null },
    ]);
    for (let n = 0; n < PASSKEY_ACTIVITY_MAX + 5; n++)
      event('passkey_proof', n, { label: 'phone', purpose: 'switch', value: 'off' });
    const full = (await inbox(ops)).passkey_activity ?? [];
    expect(full).toHaveLength(PASSKEY_ACTIVITY_MAX);
    expect(full.at(-1)?.event).toBe('registered');
  });
});

describe('the items', () => {
  const ALL = { state: undefined, domain: undefined };

  it('are paged by number, the open ones or those of one state', async () => {
    const ops = await setUp();
    const items = [0, 1, 2].map((n) => open(ops, 'demo_slow', { object: `part-${String(n)}` }));
    const [first, second, third] = items as [Item, Item, Item];
    ops.inbox.update(second, { state: 'shelved' });
    const one = await list(ops, {}, 1);
    expect([names(one), one.next_page_token]).toEqual([[nameOf(first)], first.id]);
    const rest = await list(ops, {}, 0, one.next_page_token);
    expect([names(rest), rest.next_page_token]).toEqual([[nameOf(third)], '']);
    expect(names(await list(ops, { state: 'shelved' }))).toEqual([nameOf(second)]);
    expect(await ops.state.opsItems(ALL, 10, 'not-a-token')).toEqual(refused('invalid_input'));
  });

  it('that ended are paged by when they did, the last one first', async () => {
    const ops = await setUp();
    const end = (object: string, minutes: number, state: Item['state'] = 'closed'): string =>
      nameOf(open(ops, 'demo_slow', { object, state, handler: null, state_at: NOW + minutes * MINUTE }));
    // An item keeps its number when it opens again: the first one closed last.
    const [last, oldest, twin, middle] = [end('a', 30), end('b', 10), end('c', 10), end('d', 20)];
    const harmless = end('e', 40, 'harmless');
    // Two that ended at once: the page between them neither skips nor repeats one.
    const newer = await list(ops, { state: 'closed' }, 3);
    const older = await list(ops, { state: 'closed' }, 3, newer.next_page_token);
    expect([names(newer), names(older), older.next_page_token]).toEqual([[last, middle, twin], [oldest], '']);
    expect(names(await list(ops, { state: 'harmless' }, 2))).toEqual([harmless]);
    for (const token of ['M-1', 'M-1@', 'M-0@1', 'not-a-token'])
      expect(await ops.state.opsItems({ ...ALL, state: 'closed' }, 2, token)).toEqual(refused('invalid_input'));
  });

  it("of one group are its apps', and Home's own and the account's under the platform", async () => {
    const ops = await setUp();
    const [mail, work, home, account] = ['mail-hero', 'tasks', 'dashboard', 'cloudflare'].map((app) =>
      nameOf(open(ops, 'synthetic_slow', { app })),
    );
    const own = nameOf(open(ops, 'demo_slow'));
    expect(names(await list(ops, { domain: 'mail' }))).toEqual([mail]);
    expect(names(await list(ops, { domain: 'work' }))).toEqual([work]);
    expect(names(await list(ops, { domain: 'platform' }))).toEqual([home, account]);
    expect(names(await list(ops, { domain: 'money' }))).toEqual([own]);
    expect(names(await list(ops, { domain: 'mail', state: 'closed' }))).toEqual([]);
  });
});

describe('one item', () => {
  it('is shown in full: its evidence, what follows from it, its operations and its history', async () => {
    const ops = await setUp();
    const evidence = { codes: ['synthetic_step'], metrics: { failures: 3 }, times: {}, ids: {} };
    const item = open(ops, 'demo_down', { evidence, openings: [NOW - 9 * DAY, NOW - HOUR], at: NOW - HOUR });
    const echo = open(ops, 'demo_echo', { handler: null, cause: `${APP}/demo_down` });
    ops.ledger.record(run(item));
    const [ticket] = (await ops.agent.readFixes({})).tickets;
    const { lock_id = '', token = '' } = ticket?.lock ?? {};
    const told = { lock_id, token, item_id: item.id, summary: '合成：改好了' };
    await ops.agent.reportFix({ ...told, result: 'merged', commit: 'c'.repeat(40), pull_request: 41 });
    const { etag } = current(ops, item);
    const row = { at: iso(NOW), via: 'ops', item: nameOf(item), app: APP, code: 'demo_down', result: 'ok' };
    const done = { ...row, verify: null, op_title: null };
    const shown = await page(ops, item);
    expect(shown).toEqual({
      name: nameOf(item),
      etag,
      app: APP,
      code: 'demo_down',
      state: 'fixed_pending_verify',
      active: true,
      opened_at: iso(NOW - HOUR),
      state_at: iso(NOW),
      shelved_until: null,
      handler: 'claude',
      cause: null,
      report: {
        at: iso(NOW),
        result: 'merged',
        summary: '合成：改好了',
        pull_request: 41,
        ask: null,
        step: null,
        answer: null,
      },
      object: '',
      first_seen: iso(NOW - HOUR),
      last_seen: iso(NOW - HOUR),
      harmless_until: null,
      reason: null,
      evidence,
      owner_note: null,
      runs: [
        {
          run_id: 'op-synthetic-1',
          app: 'mail-hero',
          op: 'backup_now',
          state: 'queued',
          code: null,
          at: iso(NOW - 30 * MINUTE),
          finished_at: null,
          verify: 'pending',
          op_title: '立即备份',
        },
      ],
      history: ['fix_merged', 'fix_lock', 'take'].map((op) => ({ ...done, op })),
      decisions: ['shelve', 'close'],
      passkey_decisions: ['close', 'shelve'],
      shelve_until_max: iso(NOW + 6 * DAY),
      joined: [expect.objectContaining({ name: nameOf(echo) })],
      openings: [iso(NOW - 9 * DAY), iso(NOW - HOUR)],
      retry_at: null,
    });
    // The lock is the repair run's alone.
    for (const secret of [lock_id, token]) expect(JSON.stringify(shown)).not.toContain(secret);
  });

  it('offers what the owner may decide now, and which of it takes their passkey', async () => {
    const ops = await setUp();
    const offered = async (item: Item): Promise<unknown[]> => {
      const { decisions, passkey_decisions } = await page(ops, item);
      return [decisions, passkey_decisions];
    };
    const later = open(ops, 'demo_slow');
    expect(await offered(later)).toEqual([['note', 'shelve', 'close'], []]);
    const now = open(ops, 'demo_down');
    expect(await offered(now)).toEqual([
      ['note', 'shelve', 'close'],
      ['close', 'shelve'],
    ]);
    const step = open(ops, 'demo_login', { handler: 'owner' });
    expect(await offered(step)).toEqual([
      ['owner_done', 'note', 'shelve', 'close'],
      ['close', 'shelve'],
    ]);
    const spending = open(ops, 'synthetic_money', { active: false, ...asking('money', '合成：可以吗？') });
    expect(await offered(spending)).toEqual([['answer', 'note', 'shelve', 'close'], []]);
    const access = open(ops, 'synthetic_access', { active: false, ...asking('access', '合成：可以吗？') });
    expect(await offered(access)).toEqual([['answer', 'note', 'shelve', 'close'], ['yes']]);
    const held = open(ops, 'synthetic_held', { state: 'in_progress' });
    expect(await offered(held)).toEqual([['shelve', 'close'], []]);
    for (const state of ['shelved', 'harmless', 'closed'] as const) {
      const ended = open(ops, `synthetic_${state}`, { state, handler: null });
      expect([state, await offered(ended), (await page(ops, ended)).shelve_until_max]).toEqual([state, [[], []], null]);
    }
  });

  it('is never set aside without a policy, which bounds for how long', async () => {
    const ops = await setUp({ policy: null });
    const { decisions, shelve_until_max } = await page(ops, open(ops, 'demo_slow'));
    expect([decisions, shelve_until_max]).toEqual([['note', 'close'], null]);
  });

  it('keeps the newest of a long history, and is found by its name only', async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_slow');
    for (let n = 0; n < HISTORY_MAX + 2; n++)
      recordAudit(ops.store.storage.sql, {
        at: NOW - n * MINUTE,
        ref: HOME,
        item: item.number,
        op: 'note',
        params: {},
        result: 'ok',
        verify: null,
      });
    const { history } = await page(ops, item);
    expect([history.length, history[0]?.at]).toEqual([HISTORY_MAX, iso(NOW)]);
    expect(await ops.state.opsItem('opsItems/M-99', NOW)).toEqual(refused('item_not_found'));
    expect(await ops.state.opsItem(item.id, NOW)).toEqual(refused('invalid_input'));
  });
});

describe("an app's record", () => {
  const recordOf = async (ops: Ops, entry: string): Promise<W.AppRecord> =>
    value(await ops.state.appRecord(`appRecords/${entry}`, NOW)) as W.AppRecord;

  it("lists the app's operations with their latest runs, and its items in any state, the newest first", async () => {
    const ops = await setUp();
    const first = open(ops, 'backup_failed', { app: 'mail-hero', state: 'closed', handler: null });
    const second = open(ops, 'synthetic_slow', { app: 'mail-hero', report: report('failed') });
    open(ops, 'synthetic_slow', { app: 'todofy' });
    for (let n = 0; n < APP_RUNS_MAX + 2; n++)
      ops.ledger.record(run(first, { run_id: `op-backup-${String(n)}`, at: NOW - (9 - n) * HOUR }));
    ops.ledger.record(run(null, { run_id: 'op-retry', op: 'retry_failed_deliveries' }));
    const refusal = "state = 'refused', code = 'daily_cap', finished_at = at + 60000";
    ops.store.storage.sql.exec(`UPDATE ops_runs SET ${refusal} WHERE run_id = 'op-retry'`);
    ops.ledger.record(run(null, { run_id: 'op-undo', op: 'shed', kind: 'undo', undo_of: 'op-shed' }));
    const record = await recordOf(ops, 'mail-hero');
    expect([record.name, record.generated_at]).toEqual(['appRecords/mail-hero', iso(NOW)]);
    const declared = REGISTRY.operations.filter((operation) => operation.entry === 'mail-hero');
    expect(record.operations.map((operation) => operation.id)).toEqual(declared.map((operation) => operation.id));
    const operation = (id: string): W.AppOperation | undefined => record.operations.find((entry) => entry.id === id);
    expect(operation('backup_now')).toMatchObject({
      title: '立即备份',
      tier: 'T1',
      undo: 'idempotent',
      until_max_hours: null,
      per_utc_day: 1,
      home_only: false,
    });
    const runs = operation('backup_now')?.runs ?? [];
    expect(runs.map((entry) => entry.run_id)).toEqual(['op-backup-4', 'op-backup-3', 'op-backup-2']);
    expect(runs[0]?.item).toBe(nameOf(first));
    expect(operation('retry_failed_deliveries')?.runs).toEqual([
      {
        run_id: 'op-retry',
        via: 'ops',
        item: null,
        state: 'refused',
        code: 'daily_cap',
        at: iso(NOW - 30 * MINUTE),
        finished_at: iso(NOW - 29 * MINUTE),
      },
    ]);
    // An undo is no run of its operation.
    expect(operation('shed')).toMatchObject({ undo: 'expires', until_max_hours: 36, runs: [] });
    expect(record.items.map((item) => [item.name, item.state])).toEqual([
      [nameOf(second), 'new'],
      [nameOf(first), 'closed'],
    ]);
    expect(record.items_omitted).toBe(0);
  });

  it("has Home's own under its entry, bounds the items, and is refused for an unknown app", async () => {
    const ops = await setUp();
    for (let n = 0; n < APP_ITEMS_MAX + 2; n++)
      open(ops, 'synthetic_slow', { app: 'dashboard', object: `part-${String(n)}` });
    const own = await recordOf(ops, 'home');
    expect([own.items.length, own.items_omitted]).toEqual([APP_ITEMS_MAX, 2]);
    expect(own.operations.find((operation) => operation.id === 'switch_quota_plan')?.home_only).toBe(true);
    // A private app has a record too.
    expect(await recordOf(ops, APP)).toMatchObject({ operations: [], items: [] });
    for (const name of ['appRecords/no-such-app', 'opsItems/M-1', 'mail-hero'])
      expect(await ops.state.appRecord(name, NOW)).toEqual(refused('not_found'));
  });
});

describe("the owner's writes on Home", () => {
  let requests = 0;
  const decide = (
    ops: Ops,
    item: Item,
    decision: Omit<HomeDecision, 'name' | 'etag' | 'request_id'>,
  ): Promise<HomeAnswer<unknown>> => {
    const { etag } = current(ops, item);
    return ops.state.decideOpsItem({ name: nameOf(item), etag, request_id: request(++requests), ...decision }, NOW);
  };

  it.each([
    ['owner_done', {}, 'fixed_pending_verify'],
    ['note', { note: '合成：先看设置' }, 'new'],
    ['shelve', { until: iso(NOW + 5 * DAY) }, 'shelved'],
    ['close', { reason: 'fixed_elsewhere' }, 'closed'],
  ] as const)('%s moves an item on', async (kind, fields, state) => {
    const ops = await setUp();
    const item = open(ops, 'demo_slow', { handler: 'owner' });
    const answer = await decide(ops, item, { kind, ...fields });
    expect(answer).toEqual({ ok: true, value: { etag: current(ops, item).etag, state } });
    expect(current(ops, item).etag).not.toBe(item.etag);
  });

  it("take exactly a decision's own fields, and a reason of Home's own", async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_slow', asking('money', '合成：可以吗？'));
    const until = iso(NOW + DAY);
    for (const decision of [
      { kind: 'approve' },
      { kind: 'owner_done', note: '合成' },
      { kind: 'owner_done', proof: 'A'.repeat(43) },
      { kind: 'answer' },
      { kind: 'answer', yes: true, reason: 'not_needed' },
      { kind: 'note' },
      { kind: 'note', note: '合成', proof: 'A'.repeat(43) },
      { kind: 'shelve' },
      { kind: 'shelve', until: 'tomorrow' },
      { kind: 'close' },
      { kind: 'close', reason: 'recovered' },
      { kind: 'close', reason: 'not_needed', until },
    ])
      expect([decision, await decide(ops, item, decision)]).toEqual([decision, refused('invalid_input')]);
    expect(
      await ops.state.decideOpsItem({ name: item.id, etag: item.etag, kind: 'owner_done', request_id: request(0) }),
    ).toEqual(refused('invalid_input'));
    expect(current(ops, item)).toEqual(item);
  });

  it('take the passkey for exactly the decision that needs one, a proof told apart from any other refusal', async () => {
    const ops = await setUp();
    const access = open(ops, 'demo_slow', asking('access', '合成：开这个权限，可以吗？'));
    const down = open(ops, 'demo_down');
    const yes = { kind: 'answer', yes: true };
    const purpose = (item: Item, decision: 'yes' | 'close'): PasskeyPurpose => ({
      kind: 'decide',
      item: item.id,
      decision,
    });
    expect(await decide(ops, access, yes)).toEqual(refused('passkey_required', true));
    expect(await decide(ops, access, { ...yes, proof: 'A'.repeat(43) })).toEqual(refused('proof_unknown', true));
    const old = await prove(ops, purpose(access, 'yes'), NOW - 1);
    expect(await decide(ops, access, { ...yes, proof: old })).toEqual(refused('proof_expired', true));
    const other = await prove(ops, purpose(down, 'close'));
    expect(await decide(ops, access, { ...yes, proof: other })).toEqual(refused('purpose_mismatch', true));
    // One given for another decision is spent all the same.
    expect(await decide(ops, down, { kind: 'close', reason: 'not_needed', proof: other })).toEqual(
      refused('proof_used', true),
    );
    expect([current(ops, access), current(ops, down)]).toEqual([access, down]);
    const proof = await prove(ops, purpose(access, 'yes'));
    expect(await decide(ops, access, { ...yes, proof })).toMatchObject({ ok: true, value: { state: 'new' } });
    expect(current(ops, access)).toMatchObject({ handler: 'claude', report: { answer: { yes: true, via: 'home' } } });
    const changed = { name: nameOf(down), etag: 'i1-old', request_id: request(++requests) };
    expect(await ops.state.decideOpsItem({ ...changed, kind: 'owner_done' }, NOW)).toEqual(refused('item_changed'));
  });

  it('put a switch down at once and up with the passkey', async () => {
    const ops = await setUp();
    const set = (to: string, proof?: string): Promise<HomeAnswer<unknown>> =>
      ops.state.setOpsSwitch('opsSwitches/agent_mode', to, proof, request(++requests), NOW);
    const shown = { name: 'opsSwitches/agent_mode', changed_at: iso(NOW), changed_via: 'home', reason: 'owner' };
    expect(await set('off')).toEqual({ ok: true, value: { ops_switch: { ...shown, value: 'off', stored: 'off' } } });
    expect(await set('allow_t1')).toEqual(refused('passkey_required', true));
    const proof = await prove(ops, { kind: 'switch', setting: 'agent_mode', value: 'allow_t1' });
    expect(await set('allow_t1', proof)).toEqual({
      ok: true,
      value: { ops_switch: { ...shown, value: 'allow_t1', stored: 'allow_t1' } },
    });
    expect(await set('allow')).toEqual(refused('invalid_input'));
    expect(await ops.state.setOpsSwitch('agent_mode', 'off', undefined, request(++requests), NOW)).toEqual(
      refused('invalid_input'),
    );
    expect(ops.readRows('SELECT doc FROM state WHERE key = ?', SWITCHES_KEY)).toHaveLength(1);
  });

  it('put a change back and restore a batch with the passkey, each as an operation of its own', async () => {
    const ops = await setUp();
    ops.ledger.record(run(null, { run_id: 'op-shed', op: 'shed', undo: 'expires', until: NOW + 3 * HOUR }));
    const undo = (name: string, proof?: string): Promise<HomeAnswer<unknown>> =>
      ops.state.undoOpsChange(name, proof, request(++requests), NOW);
    expect(await undo('opsChanges/op-shed')).toEqual(refused('passkey_required', true));
    const undoing = await undo('opsChanges/op-shed', await prove(ops, { kind: 'undo', change: 'op-shed' }));
    const { run_id } = value(undoing) as W.UndoOpsChangeResponse;
    expect(ops.ledger.get(run_id)).toMatchObject({ kind: 'undo', undo_of: 'op-shed', via: 'home' });
    expect((await inbox(ops)).changes).toEqual([]);
    expect(await undo('opsChanges/op-shed')).toEqual(refused('change_not_found'));
    expect(await undo('op-shed')).toEqual(refused('invalid_input'));

    const batch = 'synthetic:20261128-batch';
    const restore = (proof?: string): Promise<HomeAnswer<unknown>> =>
      ops.state.restoreStorageBatch(batch, proof, request(++requests), NOW);
    expect(await restore()).toEqual(refused('passkey_required', true));
    const restoring = await restore(await prove(ops, { kind: 'restore_trash', batch }));
    const restored = value(restoring) as W.RestoreStorageBatchResponse;
    expect(ops.ledger.get(restored.run_id)).toMatchObject({ app: 'storage', op: 'restore_trash', target: batch });
  });
});
