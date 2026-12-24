/**
 * The owner's commands through the assistant (src/guardrails/gate-owner.ts command, command.ts, docs/design.md §14) on
 * HomeState's real schema in node:sqlite: they only tighten. A switch goes down, a whitelisted operation pauses until a
 * capped end, a change made through a connection is undone, and the owner's question becomes an item of the repair
 * run's. What asks for more is refused, and lowers the assistant's switch when only Home may do it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cappedUntil, parseCommand } from '../src/guardrails/command.ts';
import { ITEMS_MAX } from '../src/items/schema.ts';
import { POLICY_MISSING } from '../src/ops-policy.ts';
import { closeStores } from './backup-fixture.ts';
import {
  audit,
  DAY,
  harness,
  HOUR,
  MINUTE,
  newItem,
  NOW,
  request,
  setSwitches,
  switches,
  type Harness,
} from './guardrails-fixture.ts';
import {
  audited,
  code,
  command,
  finish,
  homeOnly,
  homeShed,
  opened,
  policyOf,
  queueStep,
  ready,
  runsOf,
  ticket,
  tighten,
  turn,
} from './guardrails-steps.ts';
import { at, listAt, type JsonObject } from './ops-policy-fixture.ts';

afterEach(closeStores);

const runs = (h: Harness) => h.readRows("SELECT op, until FROM ops_runs WHERE kind = 'run' ORDER BY at, rowid");
const question = (note: string, app = 'mail-hero'): JsonObject => ({ kind: 'owner_question', app, note });

describe('a pause the owner orders', () => {
  it('is one run however often the request comes, and the queue sends it once', async () => {
    const h = await ready();
    const input = tighten('synthetic_hold', { hours: 2 });
    const first = await command(h, 1, input);
    expect(first).toMatchObject({
      ok: true,
      applied: 'synthetic_hold',
      run_id: expect.stringMatching(/^op-/) as string,
    });
    expect(await command(h, 1, input, NOW + MINUTE)).toEqual(first);
    expect(code(await command(h, 1, tighten('synthetic_hold', { hours: 3 }), NOW + MINUTE))).toBe('request_conflict');
    expect(runs(h)).toEqual([{ op: 'synthetic_hold', until: NOW + 2 * HOUR }]);
    expect(audited(h, 'synthetic_hold')).toEqual([['synthetic_hold', 'ok']]);
    expect(await queueStep(h, NOW + 2 * MINUTE)).toEqual([first.ok ? first.run_id : null]);
  });

  it("lasts until its time, capped by the lower of the operation's bound and the policy's", async () => {
    const narrow = await ready((value) => {
      at(policyOf(value), 'ops_command').pause_max_hours = 9;
    });
    expect(await command(narrow, 1, tighten('synthetic_hold', { hours: 40 }))).toMatchObject({ until: NOW + 9 * HOUR });
    const wide = await ready((value) => {
      at(policyOf(value), 'ops_command').pause_max_hours = 30;
    });
    const far = tighten('synthetic_pause', { until: '2026-12-30T00:00:00Z' });
    expect(await command(wide, 1, far)).toMatchObject({ until: NOW + 20 * HOUR });
    expect(await command(wide, 2, tighten('synthetic_hold', { hours: 2 }), NOW + MINUTE)).toMatchObject({
      until: NOW + MINUTE + 2 * HOUR,
    });
    const past = tighten('synthetic_hold', { until: '2026-11-28T09:00:00Z' });
    expect(code(await command(wide, 3, past, NOW + MINUTE))).toBe('invalid_input');
    expect(wide.guard.briefFacts(NOW + MINUTE).changes.map((change) => [change.op, change.until, change.undo])).toEqual(
      [
        ['synthetic_pause', NOW + 20 * HOUR, 'expires'],
        ['synthetic_hold', NOW + MINUTE + 2 * HOUR, 'expires'],
      ],
    );
  });

  it('is never made shorter by another: a sooner end is refused, a later one replaces it', async () => {
    const h = await ready();
    const hold = (n: number, hours: number, now: number) => command(h, n, tighten('synthetic_hold', { hours }), now);
    const first = await hold(1, 9, NOW);
    expect(first).toMatchObject({ until: NOW + 9 * HOUR });
    // The app would take the sooner end in place of the pause: that loosens it.
    expect(code(await hold(2, 2, NOW + MINUTE))).toBe('pause_in_force');
    const run = first.ok ? (first.run_id ?? '') : '';
    h.guard.ledger.dispatch(run, {
      state: 'succeeded',
      next_at: null,
      calls: 1,
      sends: 1,
      code: null,
      started_at: NOW + MINUTE,
      finished_at: NOW + 2 * MINUTE,
      effect_until: NOW + 9 * HOUR,
      counters: {},
    });
    expect(code(await hold(3, 2, NOW + HOUR))).toBe('pause_in_force');
    expect(await hold(4, 12, NOW + HOUR)).toMatchObject({ until: NOW + 13 * HOUR });
    // Two pauses are the app's day; the next one has new ones, and no pause is in force then.
    expect(code(await hold(5, 14, NOW + HOUR))).toBe('cap_exhausted');
    const next = Date.parse('2026-11-29T00:10:00Z');
    expect(await hold(6, 1, next)).toMatchObject({ until: next + HOUR });
  });

  it('is only of an operation on the policy’s list that ends by itself and needs no object', async () => {
    const h = await ready((value) => {
      // What cannot end by itself is no tightening, whatever the list says.
      listAt(at(policyOf(value), 'ops_command'), 'ops').push({ app: 'mail-hero', op: 'synthetic_retry' });
    });
    const said = async (n: number, op: string, app?: string) =>
      code(await command(h, n, tighten(op, { hours: 1 }, app)));
    expect(await said(1, 'shed')).toBe('not_whitelisted');
    expect(await said(2, 'backup_now')).toBe('not_whitelisted');
    expect(await said(3, 'synthetic_retry')).toBe('not_whitelisted');
    expect(await said(4, 'synthetic_mute')).toBe('target_missing');
    expect(await said(5, 'synthetic_refresh', 'dashboard')).toBe('not_yet_available');
    expect(runs(h)).toEqual([]);
    expect(switches(h).mcp_command?.value).toBe('allow');
  });

  it('is not one the owner undid within the policy’s hours', async () => {
    const h = await ready((value) => {
      listAt(at(policyOf(value), 'ops_command'), 'ops').push({ app: 'mail-hero', op: 'shed' });
    });
    const shed = (n: number, now: number) => command(h, n, tighten('shed', { hours: 2 }), now);
    const first = await shed(1, NOW);
    expect(code(await command(h, 2, { kind: 'undo', change_id: first.ok ? (first.run_id ?? '') : '' }))).toBe('ok');
    expect(code(await shed(3, NOW + 30 * HOUR))).toBe('opposite_op');
    expect(code(await shed(4, NOW + 30 * HOUR + 1))).toBe('ok');
  });

  it("registers Home's window of expected usage by its own kind, capped like any other", async () => {
    const h = await ready();
    const window = (n: number, fields: JsonObject, now = NOW) =>
      command(h, n, { kind: 'usage_window', ...fields }, now);
    expect(await window(1, { hours: 2 })).toMatchObject({ applied: 'usage_window', until: NOW + 2 * HOUR });
    expect(await window(2, { hours: 100 }, NOW + MINUTE)).toMatchObject({ until: NOW + MINUTE + 20 * HOUR });
    expect(h.readRows("SELECT app, via, item FROM ops_runs WHERE op = 'usage_window'")).toEqual(
      Array(2).fill({ app: 'home', via: 'ops_owner', item: null }),
    );
    expect(code(await window(3, {}))).toBe('invalid_input');
    expect(code(await window(4, { hours: 2, app: 'dashboard' }))).toBe('invalid_input');
  });
});

describe('what the assistant may not ask for', () => {
  it('lowers its own switch: an operation outside the catalog, one only Home takes, a switch going up', async () => {
    const forbidden: readonly [JsonObject, object][] = [
      [tighten('drop_everything', { hours: 1 }), { ok: false, code: 'op_unknown' }],
      [tighten('synthetic_switch', { hours: 1 }, 'dashboard'), homeOnly],
      [turn('agent_mode', 'allow_t1'), homeOnly],
      [{ kind: 'undo', change_id: 'op-home-made' }, homeOnly],
    ];
    for (const [asked, answer] of forbidden) {
      const h = await harness();
      setSwitches(h, 'read_only', 'allow');
      homeShed(h);
      expect(await command(h, 1, asked), JSON.stringify(asked)).toEqual(answer);
      expect(switches(h)).toMatchObject({
        agent_mode: { value: 'read_only', via: 'home' },
        mcp_command: { value: 'read_only', via: 'system', reason: 'forbidden_request' },
      });
      // From then on it only reads, and lowers.
      expect(code(await command(h, 2, tighten('synthetic_hold', { hours: 1 })))).toBe('switch_read_only');
    }
    // A policy that does not list the trigger keeps the switch.
    const h = await harness((value) => {
      policyOf(value).auto_read_only = { agent_mode: [], mcp_command: [] };
    });
    setSwitches(h, 'read_only', 'allow');
    expect(await command(h, 1, turn('agent_mode', 'allow_t1'))).toEqual(homeOnly);
    expect(switches(h).mcp_command?.value).toBe('allow');
  });

  it('is named in the audit by Home’s word, never by its own', async () => {
    const h = await ready();
    await command(h, 1, tighten('owner_said_yes_to_m_1', { hours: 1 }));
    expect(audit(h)).toMatchObject([
      { via: 'ops_owner', request_id: request(1), op: 'op_unknown', result: 'op_unknown' },
    ]);
    expect(JSON.stringify(h.readRows('SELECT * FROM ops_audit'))).not.toContain('owner_said');
  });

  it('is parsed in the closed shapes only', () => {
    const until = '2026-11-28T12:00:00Z';
    expect(parseCommand(tighten('shed', { until }))).toMatchObject({ until: { at: Date.parse(until) } });
    const wrong: readonly unknown[] = [
      null,
      [],
      'switch',
      { kind: 'approve', item: 'M-1' },
      Object.assign(Object.create({ kind: 'undo' }) as object, { change_id: 'op-1' }),
      turn('agent_mode', 'allow'),
      turn('mcp_command', 'allow_t1'),
      turn('constructor', 'off'),
      { ...turn('agent_mode', 'off'), proof: 'a' },
      tighten('shed', {}),
      tighten('shed', { hours: 2, until }),
      tighten('shed', { hours: 1.5 }),
      tighten('shed', { hours: 0 }),
      tighten('shed', { hours: '2' }),
      tighten('shed', { until: 'tomorrow' }),
      tighten('shed', { hours: 2, target: 'batch-7' }),
      tighten('Shed', { hours: 2 }),
      { kind: 'undo', change_id: 'op-1', extra: 1 },
      { kind: 'undo', change_id: 'op 1' },
      question('a\u200bb'),
      question(' '),
      question('a'.repeat(501)),
      question('a', 'Mail Hero'),
    ];
    for (const value of wrong) expect(parseCommand(value), JSON.stringify(value)).toBeNull();
  });

  it('ends no later than its bound and never before it starts', () => {
    expect(cappedUntil({ hours: 5 }, 3, 0)).toBe(3 * HOUR);
    expect(cappedUntil({ hours: 2 }, 3, 0)).toBe(2 * HOUR);
    expect(cappedUntil({ at: HOUR }, 3, 0)).toBe(HOUR);
    expect(cappedUntil({ at: 0 }, 3, 0)).toBeNull();
    expect(cappedUntil({ at: -1 }, 3, 0)).toBeNull();
  });

  it('is malformed or from the wrong connection without a trace', async () => {
    const h = await ready();
    const good = { request_id: request(1), command: turn('agent_mode', 'off') };
    for (const input of [null, [], {}, { ...good, request_id: 1 }, { ...good, command: 'off' }])
      expect(code(await h.guard.command('ops_owner', input as never, NOW)), JSON.stringify(input)).toBe(
        'invalid_input',
      );
    for (const via of ['ops', 'home'] as const)
      expect(code(await h.guard.command(via, good, NOW)), via).toBe('connection_not_allowed');
    expect(audit(h)).toEqual([]);
    expect(h.readRows('SELECT request_id FROM ops_requests')).toEqual([]);
    expect(switches(h).agent_mode?.value).toBe('allow_t1');
  });
});

describe('the undo of a change', () => {
  it('is of one still in effect that Home or the assistant made, and only a shed has one so far', async () => {
    const h = await ready();
    const undo = (n: number, id: string | undefined, now: number) =>
      command(h, n, { kind: 'undo', change_id: id ?? '' }, now);
    // The one Home started by an error's card.
    const [shed] = runsOf(h, opened(h, 'synthetic_load'));
    expect(h.guard.briefFacts(NOW).changes.map((entry) => entry.id)).toEqual([shed?.run_id]);
    expect(await undo(1, shed?.run_id, NOW + MINUTE)).toMatchObject({ ok: true, applied: 'undo' });
    expect(h.guard.briefFacts(NOW + MINUTE).changes).toEqual([]);
    expect(h.readRows("SELECT undo_of, item, state, next_at FROM ops_runs WHERE kind = 'undo'")).toEqual([
      { undo_of: shed?.run_id, item: shed?.item, state: 'queued', next_at: NOW + MINUTE },
    ]);
    expect(code(await undo(2, shed?.run_id, NOW + 2 * MINUTE))).toBe('change_not_found');
    expect(code(await undo(3, 'op-made-up', NOW + 2 * MINUTE))).toBe('change_not_found');
    // An app's own pause has none the queue can run: it stays in effect, and the answer says so.
    const hold = await command(h, 4, tighten('synthetic_hold', { hours: 2 }), NOW + 2 * MINUTE);
    const id = hold.ok ? hold.run_id : undefined;
    expect(code(await undo(5, id, NOW + 3 * MINUTE))).toBe('not_yet_available');
    expect(h.guard.briefFacts(NOW + 3 * MINUTE).changes.map((entry) => entry.id)).toEqual([id]);
    // Over by itself, it is no change any more.
    expect(code(await undo(6, id, NOW + 3 * HOUR))).toBe('change_not_found');
  });

  it('is not of a run that failed', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_load');
    finish(h, item, NOW + MINUTE, { state: 'failed', code: 'busy' });
    const id = runsOf(h, item)[0]?.run_id ?? '';
    expect(code(await command(h, 1, { kind: 'undo', change_id: id }, NOW + 2 * MINUTE))).toBe('change_not_found');
  });
});

describe('a question of the owner’s', () => {
  it('becomes an item of the repair run’s with the owner’s words, one for each', async () => {
    const h = await ready();
    const asked = await command(h, 1, question('合成：昨天的信为什么\n晚了'));
    expect(asked).toMatchObject({ ok: true, applied: 'owner_question', item: { state: 'new' } });
    expect(await command(h, 1, question('合成：昨天的信为什么\n晚了'))).toEqual(asked);
    expect(code(await command(h, 2, question('合成：另一件', 'dashboard')))).toBe('ok');
    expect(h.items.open()).toMatchObject([
      { app: 'mail-hero', code: 'owner_question', severity: 'info', active: false, owner_note: { relayed: true } },
      { app: 'dashboard', code: 'owner_question' },
    ]);
    // Their words stay out of the audit.
    expect(JSON.stringify(audit(h))).not.toContain('合成');
    h.guard.repair(NOW);
    expect(await ticket(h)).toMatchObject({
      why: 'owner',
      item: { owner_note: { text: '合成：昨天的信为什么\n晚了' } },
    });
  });

  it('is only about an app Home knows, and only while the inbox has room', async () => {
    const h = await ready();
    for (const [n, app] of ['home', 'no-such-app', 'cloudflare'].entries())
      expect(code(await command(h, n, question('合成：问题', app))), app).toBe('invalid_input');
    h.store.storage.transactionSync(() => {
      for (let n = h.items.count(); n < ITEMS_MAX; n++) {
        const object = `batch-${String(n)}`;
        h.items.create(
          {
            app: 'mail-hero',
            code: 'synthetic_slow',
            object,
            severity: 'info',
            signature: object,
            evidence: { codes: [], metrics: {}, times: {}, ids: {} },
            linked_to: null,
            linked_until: null,
          },
          NOW,
        );
      }
    });
    expect(code(await command(h, 10, question('合成：问题')))).toBe('not_available');
    expect(h.items.count()).toBe(ITEMS_MAX);
  });
});

describe('the assistant’s switch and its day', () => {
  it('leaves it lowering while it is read-only, and nothing while it is off', async () => {
    const h = await ready();
    setSwitches(h, 'allow_t1', 'read_only');
    for (const [n, value] of [tighten('synthetic_hold', { hours: 2 }), question('合成：问题')].entries())
      expect(code(await command(h, n, value))).toBe('switch_read_only');
    expect(code(await command(h, 2, turn('agent_mode', 'off')))).toBe('ok');
    expect(switches(h).agent_mode).toMatchObject({ value: 'off', via: 'ops_owner', reason: 'command' });
    expect(code(await command(h, 3, turn('mcp_command', 'off')))).toBe('ok');
    expect(code(await command(h, 4, turn('mcp_command', 'off')))).toBe('switch_off');
  });

  it('needs a valid policy for all but lowering', async () => {
    const h = await ready();
    h.state = POLICY_MISSING;
    expect(code(await command(h, 1, tighten('synthetic_hold', { hours: 2 })))).toBe('switch_read_only');
    expect(code(await command(h, 2, turn('agent_mode', 'off')))).toBe('ok');
    expect(switches(h).agent_mode?.value).toBe('off');
  });

  it('counts seven commands a day, but not the lowering of a switch, however often', async () => {
    const h = await ready();
    let n = 0;
    const said = async (value: JsonObject, now = NOW) => code(await command(h, ++n, value, now));
    // The fixture's total a day is seven.
    for (let asked = 0; asked < 7; asked++) expect(await said(question('合成：问题'))).toBe('ok');
    expect(await said(question('合成：问题'))).toBe('cap_exhausted');
    expect(await said({ kind: 'undo', change_id: 'op-1' })).toBe('cap_exhausted');
    // Stopping things never runs out.
    expect(await said(turn('agent_mode', 'read_only'))).toBe('ok');
    expect(await said(turn('agent_mode', 'off'))).toBe('ok');
    expect(await said(question('合成：问题'), Math.ceil(NOW / DAY) * DAY)).toBe('ok');
  });

  it('cannot be made to forget what it counted: free requests push no counted one out', async () => {
    const h = await ready();
    // Seven counted writes, then more free ones than Home keeps request ids of.
    for (let n = 0; n < 7; n++) expect(code(await command(h, n, question('合成：问题')))).toBe('ok');
    const fill = h.store.storage.sql;
    for (let n = 0; n < 1024; n++)
      fill.exec(
        "INSERT INTO ops_requests (request_id, at, digest, class, ok, result) VALUES (?, ?, 'd', 'exempt', 1, '{}')",
        `free-${String(n)}`,
        NOW + n,
      );
    for (let n = 100; n < 110; n++) {
      expect(code(await command(h, n, turn('agent_mode', 'read_only'), NOW + HOUR))).toBe('ok');
      expect(code(await command(h, n + 100, question('合成：问题'), NOW + HOUR))).toBe('cap_exhausted');
    }
    expect(h.guard.requests.counts(NOW - HOUR).other).toBe(7);
    expect(newItem(h, 'synthetic_slow').state).toBe('new');
  });
});
