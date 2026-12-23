/**
 * What HomeState answers Home's pages of the incident inbox (src/ops-home.ts), on HomeState's real schema and the
 * guardrails over it (guardrails-fixture.ts), under the synthetic policy only: the inbox (what needs the owner, the
 * agent's work, the changes, the switches, the incidents, the health), a page of items, one item in full, and the
 * owner's writes as the connection `home`, a passkey proof's refusal told apart from the others; an app's record (its
 * operations with their latest runs, and its items). Every answer is
 * checked against its dashboard.ui.v1 schema by the module itself. The workerd suite (runtime/ops-home.test.ts) calls
 * the same through the owner API.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { withSelftestOps } from '../src/guardrails/selftest.ts';
import { SWITCHES_KEY } from '../src/guardrails/switches.ts';
import { SELFTEST_CODE, type Item } from '../src/items/schema.ts';
import { BRIEF_READS_KEY } from '../src/items/store.ts';
import { APP_ITEMS_MAX, APP_RUNS_MAX, NEEDS_OWNER_MAX, OpsHome } from '../src/ops-home.ts';
import { closeStores } from './backup-fixture.ts';
import {
  checkIn,
  DAY,
  draft,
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

afterAll(closeStores);

interface Pages {
  readonly h: Harness;
  readonly home: OpsHome;
  tick: number | null;
}

async function setUp(): Promise<Pages> {
  const h = await harness();
  setSwitches(h, 'allow_t1', 'allow');
  const pages: Pages = { h, home: undefined as unknown as OpsHome, tick: ROUND - 10 * MINUTE };
  const home = new OpsHome({
    guardrails: h.guard,
    registry: TEST_REGISTRY,
    inbox: h.items,
    readRows: h.readRows,
    policy: () => h.state,
    lastTickAt: () => pages.tick,
  });
  return Object.assign(pages, { home });
}

function fresh(h: Harness, number: number): Item {
  const item = h.items.get(number);
  if (item === null) throw new Error('missing synthetic item');
  return item;
}

/** An item that needs the owner: a runtime proposal (synthetic_pause, 3 hours) and one alternative, its round ended. */
async function proposed(h: Harness, severity: 'warning' | 'critical' = 'warning', object = ''): Promise<Item> {
  const lease = await checkIn(h);
  let item = newItem(h, 'synthetic_slow', { severity, object });
  expect(
    (
      await h.guard.update(
        'ops',
        { ...lease, item_id: item.id, etag: item.etag, event: { kind: 'start' } },
        ROUND + MINUTE,
      )
    ).ok,
  ).toBe(true);
  item = fresh(h, item.number);
  const plan = draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 3 } }, [{}]);
  expect(
    (
      await h.guard.update(
        'ops',
        { ...lease, item_id: item.id, etag: item.etag, rule_id: 'R-mail-hero-47', event: { kind: 'escalate', plan } },
        ROUND + MINUTE,
      )
    ).ok,
  ).toBe(true);
  expect((await h.guard.checkin('ops', { action: 'end', ...lease, outcome: 'ok' }, ROUND + 2 * MINUTE)).ok).toBe(true);
  return fresh(h, item.number);
}

const value = <T>(answer: { ok: true; value: T } | { ok: false; code: string; proof: boolean }): T => {
  if (!answer.ok) throw new Error(`synthetic answer refused: ${answer.code}`);
  return answer.value;
};

describe('the inbox', () => {
  it("lists what needs the owner (critical first, then the longest waiting), the agent's work, the switches and the health", async () => {
    const { h, home } = await setUp();
    const first = await proposed(h);
    // A later, critical item comes first; Home's self-test item is never listed.
    h.items.create(
      {
        app: 'dashboard',
        code: SELFTEST_CODE,
        object: '',
        severity: 'info',
        signature: '[]',
        evidence: { codes: [], metrics: {}, times: {}, ids: {} },
        linked_to: null,
        linked_until: null,
      },
      ROUND,
    );
    const second = newItem(h, 'synthetic_other', { severity: 'critical' });
    h.items.update(second, { state: 'needs_owner', state_at: ROUND + 5 * MINUTE, plan: first.plan });
    h.docs.putDoc(BRIEF_READS_KEY, { last_read_at: ROUND - HOUR, last_full_at: ROUND - HOUR }, ROUND - HOUR);
    const inbox = home.inbox(ROUND + HOUR);
    expect(inbox).toMatchObject({
      name: 'opsInbox',
      policy: 'active',
      needs_owner_omitted: 0,
      incidents: [],
      changes: [],
      health: {
        last_round_result: 'ok',
        round_running: false,
        agent_stopped: false,
        agent_missing: false,
        brief_read_at: '2026-11-28T08:40:00.000Z',
        last_tick_at: '2026-11-28T09:30:00.000Z',
      },
      states: { needs_owner: 2 },
    });
    expect(inbox.needs_owner.map((entry) => entry.name)).toEqual([`opsItems/${second.id}`, `opsItems/${first.id}`]);
    expect(inbox.needs_owner[1]).toMatchObject({
      app: 'mail-hero',
      code: 'synthetic_slow',
      severity: 'warning',
      state: 'needs_owner',
      security: false,
      conclusion: '合成：一个合成问题。',
      recommendation: {
        type: 'runtime_op',
        op: 'synthetic_pause',
        target: 'mail-hero',
        params: { hours: 3 },
        approvable: true,
        home_only: false,
        op_title: '合成操作',
      },
    });
    // The agent's writes on items, newest first: the escalation and its start.
    expect(inbox.activity.map((row) => [row.via, row.item, row.op])).toEqual([
      ['ops', `opsItems/${first.id}`, 'escalate'],
      ['ops', `opsItems/${first.id}`, 'start'],
    ]);
    expect(inbox.switches).toEqual([
      {
        name: 'opsSwitches/agent_mode',
        value: 'allow_t1',
        stored: 'allow_t1',
        changed_at: '2026-10-29T09:40:00.000Z',
        changed_via: 'home',
        reason: 'synthetic',
        blocked_by: [],
      },
      {
        name: 'opsSwitches/mcp_command',
        value: 'allow',
        stored: 'allow',
        changed_at: '2026-10-29T09:40:00.000Z',
        changed_via: 'home',
        reason: 'synthetic',
        blocked_by: [],
      },
    ]);
  });

  it('bounds what needs the owner and counts the rest, and says when the policy is missing', async () => {
    const { h, home } = await setUp();
    for (let n = 0; n < NEEDS_OWNER_MAX + 3; n++)
      h.items.update(newItem(h, 'synthetic_slow', { object: `plan-${String(n)}` }), { state: 'needs_owner' });
    const inbox = home.inbox(ROUND);
    expect(inbox.needs_owner).toHaveLength(NEEDS_OWNER_MAX);
    expect(inbox.needs_owner_omitted).toBe(3);
    h.state = { status: 'missing', policy: null };
    expect(home.inbox(ROUND)).toMatchObject({
      policy: 'missing',
      switches: [{ value: 'off' }, { value: 'read_only' }],
    });
  });

  it("lists the items whose condition recovered after the live ones, each by urgency, a security one too, and an owner's question among the live ones", async () => {
    const { h, home } = await setUp();
    const waits = (
      code: string,
      severity: 'warning' | 'critical',
      stateAt: number,
      active: boolean,
      object = '',
    ): Item =>
      h.items.update(newItem(h, code, { app: 'demo-weekly', severity, object }), {
        state: 'needs_owner',
        state_at: stateAt,
        active,
      });
    // The oldest and most severe ones recovered: they still come after every live one.
    const recoveredCritical = waits('synthetic_freeze_failed', 'critical', ROUND - 3 * HOUR, false);
    const recoveredWarning = waits('synthetic_source_down', 'warning', ROUND - 3 * HOUR, false);
    const liveWarning = waits('synthetic_overdue', 'warning', ROUND - HOUR, true);
    const liveCritical = waits('synthetic_stale', 'critical', ROUND, true);
    // An owner's question is never active: it has no condition of its own, so it never recovers.
    const question = waits(
      'owner_question',
      'warning',
      ROUND - 2 * HOUR,
      false,
      '00000000-0000-4000-8000-000000000003',
    );
    // Home closes a recovered security item (a code of the class by its name) like any other: it awaits that close.
    const security = waits('synthetic_token_rejected', 'warning', ROUND - 4 * HOUR, false);
    const inbox = home.inbox(ROUND + HOUR);
    expect(inbox.needs_owner.map((entry) => [entry.name, entry.active, entry.security])).toEqual([
      [`opsItems/${liveCritical.id}`, true, false],
      [`opsItems/${question.id}`, false, false],
      [`opsItems/${liveWarning.id}`, true, false],
      [`opsItems/${recoveredCritical.id}`, false, false],
      [`opsItems/${security.id}`, false, true],
      [`opsItems/${recoveredWarning.id}`, false, false],
    ]);
    expect(inbox).toMatchObject({ needs_owner_omitted: 0, states: { needs_owner: 6 } });
    // Without a valid policy Home closes nothing: every item is of the security class, and the list is by urgency alone.
    h.state = { status: 'missing', policy: null };
    expect(home.inbox(ROUND + HOUR).needs_owner.map((entry) => entry.name)).toEqual(
      [recoveredCritical, liveCritical, security, recoveredWarning, question, liveWarning].map(
        (item) => `opsItems/${item.id}`,
      ),
    );
  });

  it('cuts the list so that what it leaves out is recovered whenever it lists a recovered item, and live otherwise', async () => {
    const { h, home } = await setUp();
    const waits = (n: number, active: boolean): Item =>
      h.items.update(newItem(h, `synthetic_slow_${String(n)}`, { app: 'demo-weekly' }), {
        state: 'needs_owner',
        state_at: ROUND - n * MINUTE,
        active,
      });
    // Fewer live items than the list holds: it ends with recovered ones, and every one it left out recovered too.
    for (let n = 0; n < NEEDS_OWNER_MAX - 2; n++) waits(n, true);
    for (let n = 100; n < 105; n++) waits(n, false);
    let inbox = home.inbox(ROUND);
    expect(inbox.needs_owner.map((entry) => entry.active)).toEqual([
      ...Array.from({ length: NEEDS_OWNER_MAX - 2 }, () => true),
      false,
      false,
    ]);
    expect(inbox.needs_owner_omitted).toBe(3);
    // More live items than it holds: it lists live ones only, and leaves out the other live ones with the recovered ones.
    for (let n = 200; n < 205; n++) waits(n, true);
    inbox = home.inbox(ROUND);
    expect(inbox.needs_owner.every((entry) => entry.active)).toBe(true);
    expect(inbox.needs_owner_omitted).toBe(8);
  });

  it("lists an open incident with Home's own item, and a change with whether Home can undo it", async () => {
    const { h, home } = await setUp();
    // A lone check-in outside the windows is only refused; the second within a day opens the incident.
    expect((await h.guard.checkin('ops', { action: 'start' }, ROUND + 2 * HOUR)).ok).toBe(false);
    expect(home.inbox(ROUND + 2 * HOUR).incidents).toEqual([]);
    expect((await h.guard.checkin('ops', { action: 'start' }, ROUND + 3 * HOUR)).ok).toBe(false);
    const item = h.items.create(
      {
        app: 'dashboard',
        code: 'ops_out_of_window',
        object: '',
        severity: 'critical',
        signature: '[]',
        evidence: { codes: [], metrics: { calls: 1 }, times: {}, ids: {} },
        linked_to: null,
        linked_until: null,
      },
      ROUND + 3 * HOUR,
    );
    h.store.storage.sql.exec(
      `INSERT INTO ops_runs (run_id, at, via, request_id, kind, app, op, tier, undo, until, params, state)
      VALUES ('op-synthetic-shed', ?, 'ops', ?, 'run', 'mail-hero', 'shed', 'T1', 'expires', ?, '{}', 'queued')`,
      ROUND,
      request(91),
      ROUND + 5 * HOUR,
    );
    const inbox = home.inbox(ROUND + 3 * HOUR);
    expect(inbox.incidents).toEqual([
      {
        name: 'opsIncidents/out_of_window',
        first_at: '2026-11-28T12:40:00.000Z',
        last_at: '2026-11-28T12:40:00.000Z',
        count: 1,
        item: `opsItems/${item.id}`,
      },
    ]);
    expect(inbox.switches[0]).toMatchObject({
      value: 'read_only',
      changed_via: 'system',
      reason: 'out_of_window',
      blocked_by: ['out_of_window'],
    });
    // The switch Home lowered is answered in `switches` only: 首页 lists it among the changes in effect from there.
    expect(inbox.changes).toEqual([
      {
        name: 'opsChanges/op-synthetic-shed',
        app: 'mail-hero',
        op: 'shed',
        until: '2026-11-28T14:40:00.000Z',
        undo: 'expires',
        undoable: true,
        op_title: '延后后台任务',
      },
    ]);
    expect(value(home.item(`opsItems/${item.id}`, ROUND + 3 * HOUR))).toMatchObject({
      incidents: ['out_of_window'],
      decisions: [],
    });
  });
});

describe('the items', () => {
  it('pages the open items or those of one state, by number', async () => {
    const { h, home } = await setUp();
    const items = Array.from({ length: 3 }, (_, n) => newItem(h, 'synthetic_slow', { object: `plan-${String(n)}` }));
    h.items.update(items[1] as Item, { state: 'closed' });
    const open = { state: undefined, domain: undefined };
    const page = value(home.list(open, 1, ''));
    expect(page.ops_items.map((entry) => entry.name)).toEqual([`opsItems/${items[0]?.id ?? ''}`]);
    expect(page.next_page_token).toBe(items[0]?.id);
    expect(value(home.list(open, 0, page.next_page_token)).ops_items.map((entry) => entry.name)).toEqual([
      `opsItems/${items[2]?.id ?? ''}`,
    ]);
    expect(value(home.list({ ...open, state: 'closed' }, 50, '')).ops_items.map((entry) => entry.state)).toEqual([
      'closed',
    ]);
    expect(home.list(open, 10, 'not-a-token')).toEqual({ ok: false, code: 'invalid_input', proof: false });
  });

  it('pages the ended items by when they ended, the last one first', async () => {
    const { h, home } = await setUp();
    const end = (object: string, minutes: number, state: Item['state'] = 'closed') => {
      const item = newItem(h, 'synthetic_slow', { object });
      h.items.update(item, { state, state_at: ROUND + minutes * MINUTE });
      return `opsItems/${item.id}`;
    };
    // Its number says when an item was found, not when it ended: the first one was opened again and closed last.
    const [last, oldest, twin, middle] = [end('a', 30), end('b', 10), end('c', 10), end('d', 20)];
    const harmless = end('e', 40, 'harmless');
    const closed = { state: 'closed', domain: undefined };
    // Two that ended at once: the page between them neither skips nor repeats one.
    const newer = value(home.list(closed, 3, ''));
    const older = value(home.list(closed, 3, newer.next_page_token));
    expect(newer.ops_items.map((entry) => entry.name)).toEqual([last, middle, twin]);
    expect(older.ops_items.map((entry) => entry.name)).toEqual([oldest]);
    expect(older.next_page_token).toBe('');
    expect(value(home.list({ ...closed, state: 'harmless' }, 2, '')).ops_items.map((entry) => entry.name)).toEqual([
      harmless,
    ]);
    expect(value(home.list({ ...closed, domain: 'work' }, 2, '')).ops_items).toEqual([]);
    for (const token of ['M-1', 'M-1@', 'M-0@1', 'not-a-token'])
      expect(home.list(closed, 2, token)).toEqual({ ok: false, code: 'invalid_input', proof: false });
  });

  it('pages one group’s items: its apps’, and the account’s and Home’s own under the platform', async () => {
    const { h, home } = await setUp();
    const at = (source: string) => newItem(h, 'synthetic_slow', { app: source, object: source }).id;
    const [mail, tasks, account] = [at('mail-hero'), at('tasks'), at('cloudflare')];
    const names = (domain: string, state?: string) =>
      value(home.list({ state, domain }, 50, '')).ops_items.map((entry) => entry.name);
    expect(names('mail')).toEqual([`opsItems/${mail}`]);
    expect(names('work')).toEqual([`opsItems/${tasks}`]);
    expect(names('platform')).toEqual([`opsItems/${account}`]);
    expect(names('money')).toEqual([]);
    expect(names('mail', 'closed')).toEqual([]);
  });

  it('shows one item in full with its plan, history and the decisions open to the owner', async () => {
    const { h, home } = await setUp();
    const item = await proposed(h);
    const full = value(home.item(`opsItems/${item.id}`, ROUND + HOUR));
    expect(full).toMatchObject({
      name: `opsItems/${item.id}`,
      etag: item.etag,
      state: 'needs_owner',
      security: false,
      attempts: 0,
      runs: [],
      incidents: [],
      decisions: ['approve', 'reject', 'shelve', 'close', 'owner_done'],
      shelve_until_max: new Date(ROUND + HOUR + 6 * DAY).toISOString(),
      plan: {
        conclusion: '合成：一个合成问题。',
        root_cause: 'Synthetic: the step fails at its second call.',
        consequence: 'Synthetic: it keeps failing.',
      },
    });
    expect(full.plan?.options.map((option) => [option.type, option.approvable, option.home_only])).toEqual([
      ['runtime_op', true, false],
      ['code_change', true, false],
    ]);
    expect(full.plan?.options[1]?.scope).toEqual(['synthetic/app/step.ts', 'synthetic/app/step.test.ts']);
    expect(full.history.map((row) => [row.via, row.op, row.result])).toEqual([
      ['ops', 'escalate', 'ok'],
      ['ops', 'start', 'ok'],
    ]);
    expect(home.item('opsItems/M-999', ROUND)).toEqual({ ok: false, code: 'item_not_found', proof: false });
    expect(home.item('M-1', ROUND)).toEqual({ ok: false, code: 'invalid_input', proof: false });
  });
});

describe("an app's record", () => {
  /** A ledger row of mail-hero's `op` at `at`: a run that succeeded, of no item, unless the options say otherwise. */
  function ledger(
    h: Harness,
    id: string,
    op: string,
    at: number,
    { kind = 'run', state = 'succeeded', item = null }: { kind?: string; state?: string; item?: number | null } = {},
  ): void {
    h.store.storage.sql.exec(
      `INSERT INTO ops_runs (run_id, at, via, request_id, item, kind, app, op, tier, undo, params, state, code, finished_at)
      VALUES (?, ?, 'ops', ?, ?, ?, 'mail-hero', ?, 'T1', 'idempotent', '{}', ?, ?, ?)`,
      id,
      at,
      request(at % 997),
      item,
      kind,
      op,
      state,
      state === 'refused' ? 'daily_cap' : null,
      state === 'queued' ? null : at + MINUTE,
    );
  }

  it("lists the app's operations with their latest runs, newest first, and its items in any state", async () => {
    const { h, home } = await setUp();
    const first = newItem(h, 'synthetic_slow', { object: 'plan-a' });
    const second = newItem(h, 'synthetic_other', { object: 'plan-b' });
    h.items.update(first, { state: 'closed' });
    newItem(h, 'synthetic_slow', { app: 'todofy' });
    for (let n = 0; n < APP_RUNS_MAX + 2; n++)
      ledger(h, `op-backup-${String(n)}`, 'backup_now', ROUND + n * HOUR, { item: first.number });
    ledger(h, 'op-retry-proposal', 'retry_failed_deliveries', ROUND, { kind: 'proposal', state: 'proposed' });
    ledger(h, 'op-retry-refused', 'retry_failed_deliveries', ROUND + MINUTE, { state: 'refused' });
    ledger(h, 'op-shed-undo', 'shed', ROUND, { kind: 'undo' });

    const record = value(home.record('appRecords/mail-hero', ROUND + DAY));
    expect(record.name).toBe('appRecords/mail-hero');
    // Every operation mail-hero declares, in its app.toml's order (the tests' synthetic declarations after them).
    expect(record.operations.map((operation) => operation.id)).toEqual(
      TEST_REGISTRY.operations.filter((operation) => operation.entry === 'mail-hero').map((operation) => operation.id),
    );
    const backup = record.operations.find((operation) => operation.id === 'backup_now');
    expect(backup).toMatchObject({
      title: '立即备份',
      tier: 'T1',
      undo: 'idempotent',
      until_max_hours: null,
      per_utc_day: 1,
      home_only: false,
    });
    // Its latest runs only, newest first, with the item each was run for.
    expect(backup?.runs.map((run) => run.run_id)).toEqual(['op-backup-4', 'op-backup-3', 'op-backup-2']);
    expect(backup?.runs[0]).toMatchObject({
      via: 'ops',
      item: `opsItems/${first.id}`,
      state: 'succeeded',
      code: null,
      finished_at: new Date(ROUND + 4 * HOUR + MINUTE).toISOString(),
    });
    // A refused run is a run; a proposal and an undo are not.
    expect(record.operations.find((operation) => operation.id === 'retry_failed_deliveries')?.runs).toEqual([
      {
        run_id: 'op-retry-refused',
        via: 'ops',
        item: null,
        state: 'refused',
        code: 'daily_cap',
        at: new Date(ROUND + MINUTE).toISOString(),
        finished_at: new Date(ROUND + 2 * MINUTE).toISOString(),
      },
    ]);
    expect(record.operations.find((operation) => operation.id === 'shed')).toMatchObject({
      undo: 'expires',
      until_max_hours: 36,
      runs: [],
    });
    // The app's items in any state, newest first; another app's are not listed.
    expect(record.items.map((item) => [item.name, item.state])).toEqual([
      [`opsItems/${second.id}`, 'new'],
      [`opsItems/${first.id}`, 'closed'],
    ]);
    expect(record.items_omitted).toBe(0);
  });

  it("answers Home's own operations without the self-test's, bounds the items, and refuses an unknown entry", async () => {
    const { h } = await setUp();
    // As HomeState builds it: the registry with the self-test item's synthetic operations declared on Home's entry.
    const home = new OpsHome({
      guardrails: h.guard,
      registry: withSelftestOps(TEST_REGISTRY),
      inbox: h.items,
      readRows: h.readRows,
      policy: () => h.state,
      lastTickAt: () => null,
    });
    h.items.create(
      {
        app: 'dashboard',
        code: SELFTEST_CODE,
        object: '',
        severity: 'info',
        signature: '[]',
        evidence: { codes: [], metrics: {}, times: {}, ids: {} },
        linked_to: null,
        linked_until: null,
      },
      ROUND,
    );
    for (let n = 0; n < APP_ITEMS_MAX + 2; n++)
      newItem(h, 'synthetic_slow', { app: 'dashboard', object: `plan-${String(n)}` });
    const own = value(home.record('appRecords/home', ROUND));
    expect(own.operations.map((operation) => operation.id)).toContain('usage_window');
    expect(own.operations.some((operation) => operation.title === '自检')).toBe(false);
    expect(own.operations.find((operation) => operation.id === 'switch_quota_plan')).toMatchObject({
      tier: 'T2',
      undo: 'manual',
      home_only: true,
    });
    // Home's items are its source's (`dashboard`); the self-test item is never listed.
    expect(own.items).toHaveLength(APP_ITEMS_MAX);
    expect(own.items_omitted).toBe(2);
    expect(own.items.every((item) => item.app === 'dashboard' && item.code !== SELFTEST_CODE)).toBe(true);
    expect(home.record('appRecords/no-such-app', ROUND)).toEqual({ ok: false, code: 'not_found', proof: false });
    expect(home.record('opsItems/M-1', ROUND)).toEqual({ ok: false, code: 'not_found', proof: false });
  });
});

describe("the owner's writes on Home", () => {
  it('approves with a proof for exactly the option, and tells a proof refusal apart', async () => {
    const { h, home } = await setUp();
    const item = await proposed(h);
    const { plan_id, fingerprint } = item.plan?.recommendation ?? { plan_id: '', fingerprint: '' };
    const base = { name: `opsItems/${item.id}`, etag: item.etag, kind: 'approve', plan_id, fingerprint };
    expect(await home.decide({ ...base, request_id: request(1) }, ROUND + HOUR)).toEqual({
      ok: false,
      code: 'passkey_required',
      proof: true,
    });
    expect(await home.decide({ ...base, until: '2026-12-01T00:00:00Z', request_id: request(2) }, ROUND + HOUR)).toEqual(
      { ok: false, code: 'invalid_input', proof: false },
    );
    const proof = await h.proofs.issue({ kind: 'approve', item: item.id, plan_id, fingerprint });
    expect(await home.decide({ ...base, proof, request_id: request(3) }, ROUND + HOUR)).toMatchObject({
      ok: true,
      value: { state: 'in_progress', run_id: expect.stringMatching(/^op-/) as string },
    });
    expect(
      await home.decide({ ...base, etag: fresh(h, item.number).etag, proof, request_id: request(4) }, ROUND + HOUR),
    ).toEqual({ ok: false, code: 'invalid_transition', proof: false });
  });

  it('shelves within the bound, closes only with a reason of its own, and says done', async () => {
    const { h, home } = await setUp();
    const item = await proposed(h);
    const decide = (n: number, fields: Record<string, string>) =>
      home.decide(
        {
          name: `opsItems/${item.id}`,
          etag: fresh(h, item.number).etag,
          request_id: request(n),
          kind: 'close',
          ...fields,
        },
        ROUND + HOUR,
      );
    expect(await decide(1, { reason: 'synthetic_reason' })).toEqual({ ok: false, code: 'invalid_input', proof: false });
    expect(await decide(2, { kind: 'shelve', until: new Date(ROUND + HOUR + 7 * DAY).toISOString() })).toEqual({
      ok: false,
      code: 'invalid_input',
      proof: false,
    });
    expect(await decide(3, { kind: 'shelve', until: new Date(ROUND + 2 * DAY).toISOString() })).toMatchObject({
      ok: true,
      value: { state: 'shelved' },
    });
    const other = await proposed(h, 'warning', 'plan-other');
    expect(
      await home.decide(
        { name: `opsItems/${other.id}`, etag: other.etag, kind: 'close', reason: 'not_needed', request_id: request(4) },
        ROUND + HOUR,
      ),
    ).toMatchObject({ ok: true, value: { state: 'closed' } });
  });

  it('sets a switch, clears an incident and undoes a change through the guardrails as Home', async () => {
    const { h, home } = await setUp();
    expect(await home.setSwitch('opsSwitches/agent_mode', 'off', undefined, request(1), ROUND)).toMatchObject({
      ok: true,
      value: {
        ops_switch: {
          name: 'opsSwitches/agent_mode',
          value: 'off',
          stored: 'off',
          changed_via: 'home',
          reason: 'owner',
        },
      },
    });
    expect(await home.setSwitch('opsSwitches/agent_mode', 'allow_t1', undefined, request(2), ROUND)).toEqual({
      ok: false,
      code: 'passkey_required',
      proof: true,
    });
    expect(await home.setSwitch('opsSwitches/other', 'off', undefined, request(3), ROUND)).toEqual({
      ok: false,
      code: 'invalid_input',
      proof: false,
    });
    expect((h.docs.doc(SWITCHES_KEY) as Record<string, { value: string }>).agent_mode?.value).toBe('off');
    expect(await home.clear('opsIncidents/owner_cap', undefined, request(4), ROUND)).toEqual({
      ok: false,
      code: 'incident_not_found',
      proof: false,
    });
    h.store.storage.sql.exec(
      `INSERT INTO ops_runs (run_id, at, via, request_id, kind, app, op, tier, undo, until, params, state)
      VALUES ('op-synthetic-shed', ?, 'home', ?, 'run', 'mail-hero', 'shed', 'T1', 'expires', ?, '{}', 'queued')`,
      ROUND,
      request(90),
      ROUND + HOUR,
    );
    // Undoing ends a shed early: the owner's passkey confirms exactly that change.
    expect(await home.undo('opsChanges/op-synthetic-shed', undefined, request(5), ROUND)).toEqual({
      ok: false,
      code: 'passkey_required',
      proof: true,
    });
    const proof = await h.proofs.issue({ kind: 'undo', change: 'op-synthetic-shed' });
    expect(await home.undo('opsChanges/op-synthetic-shed', proof, request(7), ROUND)).toMatchObject({
      ok: true,
      value: { run_id: expect.stringMatching(/^op-/) as string },
    });
    expect(await home.undo('opsChanges/op-synthetic-shed', undefined, request(6), ROUND)).toEqual({
      ok: false,
      code: 'change_not_found',
      proof: false,
    });
  });
});
