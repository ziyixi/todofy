/**
 * The brief as the assistant reads it (src/ops-calls.ts readBrief, `/ops-owner`'s ops_brief), over a real HomeState
 * under the synthetic policy (ops-agent-fixture.ts): which of Home's facts it is made of, the window its reads move,
 * the policy's instructions, its size, and what it never tells. How its lists are made is in items-brief.test.ts.
 */
import { afterAll, describe, expect, it } from 'vitest';
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import { WAKE_KEY } from '../src/guardrails/wake.ts';
import { CHANGES_PATHS, NO_CHANGES, type ChangesDoc } from '../src/infra-changes.ts';
import { BRIEF_MAX_BYTES, type Brief } from '../src/items/brief.ts';
import { REPORT_PREFIX } from '../src/ops-calls.ts';
import { USAGE_FORECAST_KEY } from '../src/state.ts';
import { closeStores } from './backup-fixture.ts';
import {
  APP,
  asking,
  CARDS,
  current,
  DAY,
  HOUR,
  iso,
  MINUTE,
  NOW,
  open,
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
const SAID = { text: '合成：看过了', agent_authored: true };
const COMMIT = 'd'.repeat(40);
const NOTHING = { items: [], omitted: 0 };

/** The brief as Home answers it: every list there, though the wire lets a reader do without. */
const read = (ops: Ops, input: W.ReadBriefRequest = { mode: 'full' }) =>
  ops.owner.readBrief(input) as Promise<Brief & W.ReadBriefResponse>;

/** Home's list of merges, every path read just now. */
const merges = (commits: ChangesDoc['commits']): ChangesDoc => ({
  ...NO_CHANGES,
  configured: true,
  paths: Object.fromEntries(
    CHANGES_PATHS.map(({ path }) => [path, { checked_at: NOW, tried_at: NOW, failures: 0, truncated: false }]),
  ),
  commits,
});

describe("the assistant's brief", () => {
  it('is empty but for the health while nothing is wrong', async () => {
    expect(await read(await setUp())).toEqual({
      generated_at: iso(NOW),
      mode: 'full',
      window: { since: iso(NOW - 7 * DAY), until: iso(NOW) },
      broken: NOTHING,
      asks: NOTHING,
      repaired: NOTHING,
      others: 0,
      changes: { entries: [], omitted: 0 },
      health: {
        agent: 'normal',
        last_tick_at: null,
        brief_read_at: null,
        renewal_due: [],
        repair_unanswered: false,
      },
      headline: { usage: null, backups_overdue: 0, private: [], not_connected: ['usage', 'private'] },
      infra_changes: { status: 'not_configured', entries: [], omitted: 0, truncated: false },
    } satisfies W.ReadBriefResponse);
  });

  it("tells what is broken, what waits for the owner, what was repaired and Home's own facts", async () => {
    const ops = await setUp({
      policy: (value) => {
        at(value, 'policy', 'fix_run').wake_task = 'trig_0Synthetic0Task';
        const health = at(value, 'policy', 'health');
        health.grant_days = 365;
        health.connections_granted = { main: '2026-11-10', ops: '2025-11-20' };
      },
      bindings: { REPAIR_WAKE_TOKEN: 'synthetic-wake-token-0001' },
    });
    const down = open(ops, 'demo_down', { at: NOW - 3 * HOUR });
    open(ops, 'demo_echo', { handler: null, cause: `${APP}/demo_down` });
    const login = open(ops, 'demo_login', { handler: 'owner', at: NOW - 2 * HOUR });
    const full = open(ops, 'synthetic_full', asking('delete', '合成：删掉旧的，可以吗？', 30 * MINUTE));
    open(ops, 'backup_stale', { app: 'mail-hero' });
    // Repaired in the window: a merge and an operation's, both gone since.
    const merged = open(ops, 'demo_slow', { active: false, state: 'closed', handler: null });
    ops.inbox.update(merged, { report: report('merged', { pull_request: 41 }, 5 * HOUR) });
    const started = open(ops, 'demo_key', { state: 'in_progress', handler: 'home', active: false });
    ops.inbox.systemStep(started, { kind: 'op_done' }, HOME, NOW - 4 * HOUR);
    ops.ledger.record(
      run(null, {
        run_id: 'op-pause-1',
        op: 'pause_sending',
        undo: 'expires',
        until: NOW + 3 * HOUR,
        via: 'ops_owner',
      }),
    );
    putDoc(ops, 'meta', { last_tick_at: NOW - 10 * MINUTE, last_tick_scheduled: null, last_refresh_at: null });
    putDoc(ops, WAKE_KEY, { day: 0, count: 0, sent_at: null, sends: 0, answered: false, seen_at: NOW - 5 * HOUR });
    putDoc(ops, USAGE_FORECAST_KEY, {
      at: NOW,
      day: '2026-11-28',
      forecasts: [{ quota: 'do_requests', runs_out: true, days_left: 6.24, rate: 1, limit: 7, period_days: 30 }],
      anomalies: [],
    });
    putDoc(ops, `${REPORT_PREFIX}synthetic-reserved`, {
      received_at: NOW - HOUR,
      report: { headline: { synthetic_total: 3 } },
    });
    putDoc(ops, 'infra_changes', merges([{ sha: COMMIT, at: NOW - HOUR, pr: 40, areas: ['infra', 'private'] }]));
    expect(await read(ops)).toEqual({
      generated_at: iso(NOW),
      mode: 'full',
      window: { since: iso(NOW - 7 * DAY), until: iso(NOW) },
      broken: {
        items: [
          {
            id: down.id,
            app: APP,
            title: CARDS.demo_down.name,
            loss_text: CARDS.demo_down.loss_text,
            handler: 'claude',
            repaired: false,
            opened_at: iso(NOW - 3 * HOUR),
          },
        ],
        omitted: 0,
      },
      asks: {
        items: [
          {
            id: login.id,
            etag: login.etag,
            app: APP,
            title: CARDS.demo_login.name,
            kind: 'step',
            step: CARDS.demo_login.owner_step,
            summary: null,
            home_path: null,
            asked_at: iso(NOW - 2 * HOUR),
          },
          {
            id: full.id,
            etag: full.etag,
            app: APP,
            title: null,
            kind: 'delete',
            step: '合成：删掉旧的，可以吗？',
            summary: SAID,
            home_path: `/#/items/${full.id}`,
            asked_at: iso(NOW - 30 * MINUTE),
          },
        ],
        omitted: 0,
      },
      repaired: {
        items: [
          {
            id: started.id,
            app: APP,
            title: CARDS.demo_key.name,
            how: 'op',
            summary: null,
            pull_request: null,
            at: iso(NOW - 4 * HOUR),
            gone: true,
          },
          {
            id: merged.id,
            app: APP,
            title: CARDS.demo_slow.name,
            how: 'merged',
            summary: SAID,
            pull_request: 41,
            at: iso(NOW - 5 * HOUR),
            gone: true,
          },
        ],
        omitted: 0,
      },
      others: 2,
      changes: {
        entries: [
          { id: 'op-pause-1', app: 'mail-hero', op: 'pause_sending', until: iso(NOW + 3 * HOUR), undo: 'expires' },
        ],
        omitted: 0,
      },
      health: {
        agent: 'normal',
        last_tick_at: iso(NOW - 10 * MINUTE),
        brief_read_at: null,
        renewal_due: ['ops'],
        repair_seen_at: iso(NOW - 5 * HOUR),
        repair_unanswered: false,
      },
      headline: {
        usage: { row: 'do_requests', days_left: 6.2 },
        backups_overdue: 1,
        private: [{ code: 'synthetic_total', value: 3 }],
        not_connected: [],
      },
      infra_changes: {
        status: 'ok',
        entries: [{ at: iso(NOW - HOUR), commit: COMMIT, pull_request: 40, areas: ['infra'], more_areas: ['private'] }],
        omitted: 0,
        truncated: false,
      },
    } satisfies W.ReadBriefResponse);
  });

  it('says when repairs are stopped, or when nobody answers the wakes while they are not', async () => {
    const health = async (options: Parameters<typeof setUp>[0]): Promise<W.Health> => {
      const ops = await setUp({
        policy: (value) => void (at(value, 'policy', 'fix_run').wake_task = 'trig_0Synthetic0Task'),
        bindings: { REPAIR_WAKE_TOKEN: 'synthetic-wake-token-0001' },
        ...options,
      });
      putDoc(ops, WAKE_KEY, { sent_at: NOW - HOUR, sends: 2, answered: false, missed: false, seen_at: null });
      return (await read(ops)).health;
    };
    expect(await health({})).toMatchObject({ agent: 'normal', repair_unanswered: true });
    for (const agent_mode of ['off', 'read_only'] as const)
      expect(await health({ switches: { agent_mode } })).toMatchObject({ agent: 'stopped', repair_unanswered: false });
  });

  it('lists a switch the assistant lowered among the changes, which Home puts back', async () => {
    const ops = await setUp();
    const command = { kind: 'switch', switch: 'agent_mode', to: 'off' } as const;
    await ops.owner.command({ request_id: request(1), command });
    expect((await read(ops)).changes.entries).toEqual([
      { id: 'switch-agent_mode', app: 'dashboard', op: 'agent_mode_off', until: null, undo: 'home' },
    ]);
  });

  it('is read while the switch keeps the assistant from writing, and without a policy', async () => {
    for (const options of [{ switches: { mcp_command: 'off' } }, { policy: null }] as const) {
      const ops = await setUp(options);
      open(ops, 'demo_down');
      expect((await read(ops)).broken.items).toHaveLength(1);
    }
  });
});

describe('its window', () => {
  it('starts at the last full read, at most a week ago; a light read does not move it', async () => {
    const ops = await setUp();
    const seen = async (time: number, input: W.ReadBriefRequest): Promise<unknown[]> => {
      ops.now = time;
      const { window, health } = await read(ops, input);
      return [window.since, health.brief_read_at];
    };
    expect(await seen(NOW, { mode: 'light' })).toEqual([iso(NOW - 7 * DAY), null]);
    expect(await seen(NOW + HOUR, { mode: 'full' })).toEqual([iso(NOW + HOUR - 7 * DAY), iso(NOW)]);
    expect(await seen(NOW + 5 * HOUR, { mode: 'light' })).toEqual([iso(NOW + HOUR), iso(NOW + HOUR)]);
    expect(await seen(NOW + DAY, { mode: 'full' })).toEqual([iso(NOW + HOUR), iso(NOW + 5 * HOUR)]);
    expect(await seen(NOW + 9 * DAY, { mode: 'full' })).toEqual([iso(NOW + 2 * DAY), iso(NOW + DAY)]);
  });

  it('starts at the asked time instead, within the week and not after now', async () => {
    const ops = await setUp();
    const since = async (asked: number): Promise<string> =>
      (await read(ops, { mode: 'light', since: iso(asked) })).window.since;
    expect(await since(NOW - 2 * DAY)).toBe(iso(NOW - 2 * DAY));
    expect(await since(NOW - 30 * DAY)).toBe(iso(NOW - 7 * DAY));
    expect(await since(NOW + DAY)).toBe(iso(NOW));
  });

  it('holds only the repairs and merges since then', async () => {
    const ops = await setUp();
    open(ops, 'demo_slow', { active: false, state: 'closed', report: report('merged', { pull_request: 41 }, 2 * DAY) });
    open(ops, 'demo_down', { active: false, state: 'closed', report: report('merged', { pull_request: 42 }, HOUR) });
    putDoc(
      ops,
      'infra_changes',
      merges([
        { sha: COMMIT, at: NOW - HOUR, pr: 42, areas: ['release'] },
        { sha: 'e'.repeat(40), at: NOW - 2 * DAY, pr: 41, areas: ['release'] },
      ]),
    );
    const { repaired, infra_changes } = await read(ops, { mode: 'light', since: iso(NOW - DAY) });
    expect(repaired.items.map((entry) => entry.pull_request)).toEqual([42]);
    expect(infra_changes?.entries.map((entry) => entry.pull_request)).toEqual([42]);
  });

  it('is all a read changes: no item, no operation and no audit row', async () => {
    const ops = await setUp();
    const item = open(ops, 'demo_down');
    await read(ops);
    expect(current(ops, item)).toEqual(item);
    for (const table of ['ops_audit', 'ops_runs', 'ops_requests'])
      expect(ops.readRows(`SELECT * FROM ${table}`), table).toEqual([]);
  });
});

describe('its instructions', () => {
  it("are the policy's, whole and beside the bounded brief, for a full read only", async () => {
    const text = '合成：写日报。'.repeat(800);
    const ops = await setUp({ policy: (value) => void (value.prompts = { brief: text }) });
    expect((await read(ops)).instructions).toBe(text);
    expect(await read(ops, { mode: 'light' })).not.toHaveProperty('instructions');
    expect(await read(await setUp())).not.toHaveProperty('instructions');
  });
});

describe('its size', () => {
  it(`stays within ${String(BRIEF_MAX_BYTES)} bytes for an inbox full of long words, and counts what it left out`, async () => {
    const ops = await setUp();
    const long = { text: '长'.repeat(1000), agent_authored: true } as const;
    for (let n = 0; n < 30; n++) {
      const question = asking('delete', '问'.repeat(200));
      if (question.report === null) throw new Error('no synthetic question');
      open(ops, `synthetic_ask_${String(n)}`, { ...question, report: { ...question.report, summary: long } });
      open(ops, 'demo_down', { object: `part-${String(n)}` });
      open(ops, `synthetic_done_${String(n)}`, {
        active: false,
        state: 'closed',
        report: { ...report('merged', { pull_request: n + 1 }), summary: long },
      });
      open(ops, `synthetic_other_${String(n)}`);
    }
    const brief = await read(ops);
    expect(new TextEncoder().encode(JSON.stringify(brief)).byteLength).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
    const { broken, asks, repaired, others } = brief;
    for (const list of [broken, asks, repaired]) expect(list.items.length + list.omitted).toBe(30);
    // What is broken and what waits for the owner is told before what was repaired.
    expect(repaired.items).toEqual([]);
    expect(asks.items.length).toBeGreaterThan(0);
    expect(broken.items).toHaveLength(20);
    expect(others).toBe(30);
  });
});
