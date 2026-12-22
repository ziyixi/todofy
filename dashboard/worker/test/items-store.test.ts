/**
 * The inbox's storage (src/items/store.ts, audit.ts) and projection (project.ts) on HomeState's real schema in
 * node:sqlite (test/backup-fixture.ts): transitions with their audit rows, the attempts' window across a close and a
 * reopen, the projection from the digest's candidates() and the strip's observed reasons, its capacity and the expected
 * signals of an operation, the retention, the brief's read time, what a missing policy leaves undone, and HomeState
 * running the projection in its ticks (a failed one changing nothing else, its own items of the policy and of the
 * guardrails among them) and the retention in its Alarm. Synthetic statuses and synthetic policy bounds only
 * (items-fixture.ts, the policy fixture).
 */
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import newsletterOk from '../../../contracts/ops-v1/fixtures/OpsStatus/newsletter-ok.json';
import type { OpsReportItem, OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpsApp } from '../src/api-types.ts';
import { candidates, finalizeItems, type DigestInput } from '../src/digest.ts';
import { auditCounts, auditWindow, type AuditRef, type ReadRows } from '../src/items/audit.ts';
import type { ItemEvent } from '../src/items/machine.ts';
import {
  evidenceOf,
  observedConditions,
  projectItems,
  RECOVERED_CLOSE_MS,
  SEEN_STEP_MS,
  type InboxCondition,
  type Projection,
} from '../src/items/project.ts';
import { BRIEF_READS_KEY } from '../src/items/store.ts';
import { ITEMS_MAX, NO_EVIDENCE, type InboxPolicy, type Item } from '../src/items/schema.ts';
import { attemptsWithin, ItemStore } from '../src/items/store.ts';
import { OPS_APPS } from '../src/ops-client.ts';
import { OUT_OF_WINDOW_CODE } from '../src/guardrails/conditions.ts';
import { INCIDENTS_KEY } from '../src/guardrails/switches.ts';
import { parseOpsPolicy, POLICY_INVALID_CODE } from '../src/ops-policy.ts';
import { REGISTRY } from '../src/registry.ts';
import { ACCEPTED_POLICY_KEY } from '../src/settings.ts';
import { recoveredClosable } from '../src/state.ts';
import { closeStores, homeStore, MemoryBucket, type SqliteStore } from './backup-fixture.ts';
import { home } from './home-fixture.ts';
import { bounds, DAY, HARMLESS_DAYS, HARMLESS_RULE, item, NOW, plan } from './items-fixture.ts';
import { POLICY_RAW } from './ops-policy-fixture.ts';

afterEach(() => {
  closeStores();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const AGENT: AuditRef = { via: 'ops', lease_id: 'lease-1', rule_id: HARMLESS_RULE };
const OWNER: AuditRef = { via: 'ops_owner', request_id: '00000000-0000-4000-8000-000000000001' };

/** An inbox on `store` (a new HomeState store by default) under `policy` (synthetic bounds by default), and its row reader. */
function inbox(
  store = homeStore(),
  policy: InboxPolicy | null = bounds(),
): { store: SqliteStore; items: ItemStore; readRows: ReadRows } {
  const readRows: ReadRows = <T extends Record<string, SqlStorageValue>>(
    query: string,
    ...values: SqlStorageValue[]
  ): T[] => store.storage.sql.exec<T>(query, ...values).toArray();
  return { store, items: new ItemStore(store.storage, readRows, () => policy), readRows };
}

/** A digest condition as finalizeItems writes it. */
function condition(code: string, overrides: Partial<OpsReportItem> = {}): OpsReportItem {
  return {
    source: 'mail-hero',
    code,
    severity: 'warning',
    since: '2026-11-27T00:00:00.000Z',
    metrics: {},
    ...overrides,
  };
}

/** A projection's counts: `some` and zero for the rest. */
const counts = (some: Partial<Projection>): Projection => ({
  created: 0,
  reopened: 0,
  unavailable: 0,
  recovered: 0,
  held: 0,
  ...some,
});

/** `conditions` seen at `at`, or by their codes, with no fresh evidence that any other recovered. */
const seen = (items: ItemStore, at: number, ...conditions: (string | InboxCondition)[]): Projection =>
  projectItems(
    items,
    conditions.map((entry) => (typeof entry === 'string' ? condition(entry) : entry)),
    at,
    () => false,
  );

/** Every condition found recovered at `at`; the items `closable` allows close once theirs stayed away. */
const recovered = (items: ItemStore, at: number, closable?: (item: Item) => boolean): number =>
  projectItems(items, [], at, () => true, closable === undefined ? {} : { closable }).recovered;

function found(item: Item | null): Item {
  if (item === null) throw new Error('missing synthetic item');
  return item;
}

function created(items: ItemStore, code: string, at = NOW): Item {
  expect(seen(items, at, code).created).toBe(1);
  return found(items.find('mail-hero', code));
}

/** The agent's `event` on `item` as it is stored, which is taken: the item then. */
function moved(items: ItemStore, item: Item, event: ItemEvent, at: number, ref = AGENT): Item {
  const result = items.transition(item.number, item.etag, event, ref, at);
  if (!result.ok) throw new Error(result.code);
  return result.item;
}

const HARMLESS = { kind: 'harmless', reason: 'expected_growth' } as const;

const refused = (code: string) => ({ ok: false, code });

const rowCount = (store: SqliteStore, table: string): unknown =>
  store.database.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;

/** The digest's input for a healthy system but `apps` (the same shape HomeState builds). */
function digestInput(apps: Partial<Record<OpsApp, OpsStatus>>, now = NOW): DigestInput {
  return {
    now,
    usage: { configured: true, fresh: true, rows: [], fetched_at: now, consecutive_failures: 0, last_http_status: 200 },
    desired: { level: 'normal', reason: 'quota_normal', until: null, source: 'auto' },
    guardFailures: Object.fromEntries(OPS_APPS.map((app) => [app, 0])) as Record<OpsApp, number>,
    latestFinished: null,
    lastTickAt: now,
    apps: Object.fromEntries(
      OPS_APPS.map((app) => [
        app,
        { consecutive_failures: 0, status: apps[app] ?? null, status_at: apps[app] === undefined ? null : now },
      ]),
    ) as DigestInput['apps'],
  };
}

describe('transitions and their audit', () => {
  it('writes each change with a new etag and its audit row; a refusal changes nothing and is audited', () => {
    const { store, items } = inbox();
    const first = created(items, 'backup_stale');
    expect(first).toMatchObject({
      number: 1,
      id: 'M-1',
      state: 'new',
      active: true,
      first_seen: NOW,
      opened_at: NOW,
      attempts: [],
    });
    const started = moved(items, first, { kind: 'start' }, NOW + 1);
    expect(started).toMatchObject({ state: 'in_progress', state_at: NOW + 1 });
    expect(started.etag).not.toBe(first.etag);
    expect(items.get(1)).toEqual(started);
    // An older etag, an unknown item, the owner doing the agent's step, and needs_owner without a plan.
    const refusals: [Item, ItemEvent, AuditRef, string][] = [
      [first, { kind: 'fixed' }, AGENT, 'item_changed'],
      [{ ...first, number: 9 }, { kind: 'fixed' }, AGENT, 'item_not_found'],
      [started, { kind: 'fixed' }, OWNER, 'actor_not_allowed'],
      [started, { kind: 'escalate', plan: {} }, AGENT, 'plan_incomplete'],
    ];
    for (const [target, event, ref, code] of refusals)
      expect(items.transition(target.number, target.etag, event, ref, NOW + 2), code).toEqual(refused(code));
    expect(items.get(1)).toEqual(started);
    const escalated = moved(items, started, { kind: 'escalate', plan: plan() }, NOW + 3);
    const approve = { kind: 'approve', plan_id: 'p-1', fingerprint: '0000000000000001' } as const;
    const approved = moved(items, escalated, approve, NOW + 4, OWNER);
    const fixed = moved(items, approved, { kind: 'fixed' }, NOW + 5);
    // Verified only once Home saw the condition recover; the recovery keeps the etag.
    const verified = { kind: 'verified' } as const;
    expect(items.transition(1, fixed.etag, verified, AGENT, NOW + 5)).toEqual(refused('condition_present'));
    recovered(items, NOW + 5);
    expect(moved(items, fixed, verified, NOW + 6)).toMatchObject({
      state: 'closed',
      active: false,
      plan: plan(),
      approved: { plan_id: 'p-1', type: 'runtime_op', at: NOW + 4 },
    });
    const lease = { via: 'ops', lease_id: 'lease-1', request_id: null, rule_id: HARMLESS_RULE };
    const request = { via: 'ops_owner', lease_id: null, request_id: OWNER.request_id, rule_id: null };
    const audited: [number, object, string, string, { item?: number; params?: string; verify?: string }?][] = [
      [1, lease, 'start', 'ok'],
      [2, lease, 'fixed', 'item_changed'],
      [2, lease, 'fixed', 'item_not_found', { item: 9 }],
      [2, request, 'fixed', 'actor_not_allowed'],
      [2, lease, 'escalate', 'plan_incomplete'],
      [3, lease, 'escalate', 'ok', { params: '{"plan_id":"p-1","options":3}' }],
      [4, request, 'approve', 'ok', { params: '{"plan_id":"p-1"}' }],
      [5, lease, 'fixed', 'ok'],
      [5, lease, 'verified', 'condition_present'],
      [6, lease, 'verified', 'ok', { verify: 'passed' }],
    ];
    expect(store.database.prepare('SELECT * FROM ops_audit ORDER BY rowid').all()).toMatchObject(
      audited.map(([after, via, op, result, rest]) => ({
        at: NOW + after,
        ...via,
        item: 1,
        op,
        params: '{}',
        result,
        verify: null,
        ...rest,
      })),
    );
    expect(rowCount(store, 'ops_audit')).toBe(audited.length);
  });

  it('writes nothing for a reference or an event kind outside the audit schema', () => {
    const { store, items } = inbox();
    const item = created(items, 'backup_stale');
    const inputs: [object, string][] = [
      [{ via: 'ops' }, 'start'],
      [{ via: 'cli', lease_id: 'lease-1' }, 'start'],
      [{ via: 'ops', lease_id: 'has spaces' }, 'start'],
      [{ via: 'ops', lease_id: 'l', rule_id: 'r 1' }, 'start'],
      [AGENT, 'Explode now'],
      [AGENT, 'explode'],
    ];
    for (const [ref, kind] of inputs)
      expect(
        items.transition(1, item.etag, { kind } as unknown as ItemEvent, ref as AuditRef, NOW),
        JSON.stringify([ref, kind]),
      ).toEqual(refused('invalid_input'));
    expect(rowCount(store, 'ops_audit')).toBe(0);
    expect(items.get(1)).toEqual(item);
  });

  it('reads a window of the audit with its items, and counts the successful rows by event', () => {
    const { items, readRows } = inbox();
    const item = created(items, 'backup_stale');
    items.transition(1, 'stale', { kind: 'start' }, AGENT, NOW);
    items.transition(1, item.etag, { kind: 'start' }, AGENT, NOW + 1);
    const row = { via: 'ops', item: 1, app: 'mail-hero', code: 'backup_stale', op: 'start', verify: null };
    expect(auditWindow(readRows, NOW, 10)).toEqual([
      { ...row, at: NOW + 1, result: 'ok' },
      { ...row, at: NOW, result: 'item_changed' },
    ]);
    expect(auditWindow(readRows, NOW, 1)).toHaveLength(1);
    expect(auditCounts(readRows, NOW)).toEqual({ start: 1 });
    expect(auditCounts(readRows, NOW + 2)).toEqual({});
  });
});

describe('attempts', () => {
  it("counts attempts in the policy's rolling window, which survives a close and a reopen", () => {
    const { items } = inbox();
    const window = bounds().attempt_window_ms;
    created(items, 'backup_stale', NOW - 11 * DAY);
    for (const at of [NOW - 10 * DAY, NOW - 2 * DAY, NOW - DAY]) items.recordAttempt(1, at);
    const before = found(items.get(1));
    // The attempt ten days back left the nine-day window when the last one was recorded; the window rolls on with time.
    expect(before.attempts).toEqual([NOW - 2 * DAY, NOW - DAY]);
    expect(attemptsWithin(before, NOW, window)).toBe(2);
    expect(attemptsWithin(before, NOW + 7 * DAY + 1, window)).toBe(1);
    // Closed, its condition recovered, then back: the same item, opened again, with its attempts.
    items.update(before, { state: 'closed', state_at: NOW - DAY });
    recovered(items, NOW - DAY);
    expect(seen(items, NOW, 'backup_stale')).toEqual(counts({ reopened: 1 }));
    const after = found(items.get(1));
    expect(after).toMatchObject({
      number: 1,
      state: 'new',
      opened_at: NOW,
      first_seen: NOW - 11 * DAY,
      attempts: before.attempts,
    });
    expect(attemptsWithin(after, NOW, window)).toBe(2);
    // The window drops what is older than nine days on the next attempt.
    expect(items.recordAttempt(1, NOW + DAY)?.attempts).toEqual([NOW - 2 * DAY, NOW - DAY, NOW + DAY]);
    expect(items.recordAttempt(99, NOW)).toBeNull();
  });
});

describe('projection from the digest', () => {
  it("opens an item per digest condition of candidates(), with the condition's evidence, and nothing again for the same", () => {
    const { items } = inbox();
    const digest = finalizeItems(
      candidates(digestInput({ 'mail-hero': mailHeroDegraded as OpsStatus })),
      new Map(),
      NOW,
    );
    expect(digest.map((entry) => entry.code)).toEqual(['endpoint_blocked', 'capacity_70']);
    expect(seen(items, NOW, ...digest)).toEqual(counts({ created: 2 }));
    const open = items.open();
    expect(
      open.map((item) => [item.id, item.app, item.code, item.object, item.severity, item.critical_at, item.state]),
    ).toEqual([
      ['M-1', 'mail-hero', 'endpoint_blocked', '', 'critical', NOW, 'new'],
      ['M-2', 'mail-hero', 'capacity_70', '', 'warning', null, 'new'],
    ]);
    expect(open.map((item) => item.evidence)).toEqual(digest.map(evidenceOf));
    expect(open[0]?.evidence).toEqual({
      codes: [],
      metrics: { waiting_deliveries: 3, current_blocked: 1, auto_recheck: 1 },
      times: { since: '2026-09-29T10:02:11.000Z' },
      ids: {},
    });
    // The same conditions later: no new item and no new etag. Changed evidence is written with its sighting; an unchanged
    // condition writes nothing until its sighting is SEEN_STEP_MS old.
    const later = digest.map((entry) =>
      entry.code === 'capacity_70' ? { ...entry, metrics: { ...entry.metrics, percent: 74 } } : entry,
    );
    expect(seen(items, NOW + 1, ...later)).toEqual(counts({}));
    const again = items.open();
    expect(again.map((item) => item.etag)).toEqual(open.map((item) => item.etag));
    expect(again.map((item) => item.last_seen)).toEqual([NOW, NOW + 1]);
    expect(again[1]?.evidence.metrics.percent).toBe(74);
    seen(items, NOW + SEEN_STEP_MS - 1, ...later);
    expect(items.open().map((item) => item.last_seen)).toEqual([NOW, NOW + 1]);
    seen(items, NOW + SEEN_STEP_MS, ...later);
    expect(items.open().map((item) => item.last_seen)).toEqual([NOW + SEEN_STEP_MS, NOW + 1]);
    expect(items.open().map((item) => item.etag)).toEqual(open.map((item) => item.etag));
  });

  it('takes a changed signature of an open item with a new etag and keeps its state; a rise to critical sets critical_at', () => {
    const { items } = inbox();
    const item = created(items, 'delivery_failed');
    expect(item.critical_at).toBeNull();
    items.update(item, { state: 'needs_owner', plan: plan() });
    seen(items, NOW + 1, condition('delivery_failed', { severity: 'critical' }));
    expect(items.get(1)).toMatchObject({
      state: 'needs_owner',
      severity: 'critical',
      critical_at: NOW + 1,
      opened_at: NOW,
    });
    expect(items.get(1)?.signature).not.toBe(item.signature);
    expect(items.get(1)?.etag).not.toBe(item.etag);
    // Still critical with another signature (a semantic count): the rise keeps its time. Below critical: none.
    seen(items, NOW + 2, condition('delivery_failed', { severity: 'critical', metrics: { count: 9 } }));
    expect(items.get(1)).toMatchObject({ critical_at: NOW + 1, last_seen: NOW + 2 });
    seen(items, NOW + 3, 'delivery_failed');
    expect(items.get(1)).toMatchObject({ severity: 'warning', critical_at: null });
  });

  it('opens a closed item again on a changed signature, or after its condition recovered, never while it persists', () => {
    const { items } = inbox();
    const item = created(items, 'endpoint_blocked');
    items.update(item, { state: 'closed', state_at: NOW, reason: 'not_worth_fixing' });
    // Still present, same signature: the owner's close holds; absent without fresh recovery evidence too.
    seen(items, NOW + 1, 'endpoint_blocked');
    seen(items, NOW + 2);
    seen(items, NOW + 3, 'endpoint_blocked');
    expect(items.get(1)).toMatchObject({ state: 'closed', active: true, reason: 'not_worth_fixing' });
    // Recovered, then back: a new episode.
    recovered(items, NOW + 4);
    expect(items.get(1)?.active).toBe(false);
    seen(items, NOW + 5, 'endpoint_blocked');
    expect(items.get(1)).toMatchObject({ number: 1, state: 'new', opened_at: NOW + 5, active: true, reason: null });
    // Closed again while present, then a changed signature (a semantic count).
    const reopened = found(items.get(1));
    items.update(reopened, { state: 'closed', state_at: NOW + 6 });
    seen(items, NOW + 7, 'endpoint_blocked');
    expect(items.get(1)?.state).toBe('closed');
    seen(items, NOW + 8, condition('endpoint_blocked', { severity: 'critical' }));
    expect(items.get(1)).toMatchObject({ state: 'new', opened_at: NOW + 8, severity: 'critical' });
  });

  it('closes an item whose condition stayed away from its recovery on, when it is closable; its return opens it again', () => {
    const { items } = inbox();
    const stale = created(items, 'backup_stale');
    const lag = created(items, 'second_copy_stale');
    const held = created(items, 'endpoint_paused');
    const started = moved(items, lag, { kind: 'start' }, NOW + 1);
    moved(items, started, { kind: 'escalate', plan: plan() }, NOW + 2);
    const closable = (item: Item) => item.code !== 'endpoint_paused';
    // Seen recovering only now, long after its last sighting: the recovery is recorded and nothing closes yet.
    const recovery = NOW + 10 * RECOVERED_CLOSE_MS;
    expect(recovered(items, recovery, closable)).toBe(0);
    expect(items.get(stale.number)?.evidence.times).toEqual({
      since: '2026-11-27T00:00:00.000Z',
      recovered: new Date(recovery).toISOString(),
    });
    expect(recovered(items, recovery + RECOVERED_CLOSE_MS - 1, closable)).toBe(0);
    // Stayed away: the closable ones close as recovered, whoever held them; the one `closable` keeps stays open.
    expect(recovered(items, recovery + RECOVERED_CLOSE_MS, closable)).toBe(2);
    expect(items.get(stale.number)).toMatchObject({ state: 'closed', reason: 'recovered', active: false });
    expect(items.get(lag.number)).toMatchObject({ state: 'closed', reason: 'recovered', plan: plan() });
    expect(items.get(held.number)).toMatchObject({ state: 'new', active: false });
    // Without `closable` nothing closes; a closed item's return opens it again with the condition's own evidence.
    const later = recovery + 2 * RECOVERED_CLOSE_MS;
    expect(recovered(items, later)).toBe(0);
    expect(seen(items, later, 'backup_stale').reopened).toBe(1);
    expect(items.get(stale.number)).toMatchObject({
      state: 'new',
      active: true,
      reason: null,
      evidence: evidenceOf(condition('backup_stale')),
    });
  });

  it('dates a critical condition that comes back on its open item from its return, for the brief', () => {
    const { items } = inbox();
    const critical = [condition('unreachable', { severity: 'critical' })];
    projectItems(items, critical, NOW, () => false);
    // Present all along, it keeps the time it opened.
    projectItems(items, critical, NOW + SEEN_STEP_MS, () => false);
    expect(items.get(1)).toMatchObject({ opened_at: NOW, critical_at: NOW, active: true });
    // It recovers, a full brief names nothing of it, and it is back before Home closed the item.
    projectItems(items, [], NOW + 2 * SEEN_STEP_MS, () => true);
    const back = NOW + 3 * SEEN_STEP_MS;
    projectItems(items, critical, back, () => false);
    expect(items.get(1)).toMatchObject({ state: 'new', opened_at: NOW, critical_at: back, active: true });
    projectItems(items, critical, back + SEEN_STEP_MS, () => false);
    expect(items.get(1)?.critical_at).toBe(back);
  });

  it("closes an item that recovered before its time was recorded from its last sighting, and never an owner's question", () => {
    const { items } = inbox();
    const old = created(items, 'backup_stale');
    items.update(old, { active: false });
    const question = items.create(
      {
        app: 'dashboard',
        code: 'owner_question',
        object: '00000000-0000-4000-8000-000000000002',
        severity: 'info',
        signature: 'q',
        evidence: NO_EVIDENCE,
        linked_to: null,
        linked_until: null,
      },
      NOW,
    );
    items.update(question, { active: false });
    expect(recovered(items, NOW + RECOVERED_CLOSE_MS - 1, () => true)).toBe(0);
    expect(recovered(items, NOW + RECOVERED_CLOSE_MS, () => true)).toBe(1);
    expect(items.get(old.number)).toMatchObject({ state: 'closed', reason: 'recovered' });
    expect(recovered(items, NOW + 10 * RECOVERED_CLOSE_MS, () => true)).toBe(0);
    expect(items.get(question.number)).toMatchObject({ state: 'new', active: false });
  });

  it('keeps a harmless item until its signature changes or its verdict expires', () => {
    const { items } = inbox();
    const item = created(items, 'capacity_70');
    items.update(item, { state: 'harmless', state_at: NOW, harmless_until: NOW + 30 * DAY, reason: 'expected_growth' });
    seen(items, NOW + DAY, 'capacity_70');
    expect(items.get(1)?.state).toBe('harmless');
    seen(items, NOW + 30 * DAY, 'capacity_70');
    expect(items.get(1)).toMatchObject({ state: 'new', harmless_until: null, reason: null });
    const second = created(items, 'parse_failed');
    items.update(second, { state: 'harmless', state_at: NOW, harmless_until: NOW + 30 * DAY });
    seen(items, NOW + DAY, condition('parse_failed', { metrics: { count: 4 } }));
    expect(items.get(second.number)?.state).toBe('new');
  });

  it('returns a shelved item to needs_owner when its shelving ends, with a new etag', () => {
    const { items } = inbox();
    const item = created(items, 'backup_stale');
    items.update(item, { state: 'shelved', shelved_until: NOW + DAY, plan: plan() });
    seen(items, NOW + DAY - 1);
    expect(items.get(1)?.state).toBe('shelved');
    seen(items, NOW + DAY);
    expect(items.get(1)).toMatchObject({ state: 'needs_owner', state_at: NOW + DAY, shelved_until: null });
    expect(items.get(1)?.etag).not.toBe(item.etag);
  });

  it('returns a shelved item before its time when its condition turns critical, not for any other change', () => {
    const { items } = inbox();
    const item = created(items, 'backup_stale');
    items.update(item, { state: 'shelved', shelved_until: NOW + 5 * DAY, plan: plan() });
    const see = (severity: OpsReportItem['severity'], at: number) =>
      projectItems(items, [condition('backup_stale', { severity })], at, () => false);
    see('info', NOW + 1);
    expect(items.get(1)).toMatchObject({ state: 'shelved', severity: 'info', critical_at: null });
    see('critical', NOW + DAY);
    expect(items.get(1)).toMatchObject({
      state: 'needs_owner',
      state_at: NOW + DAY,
      severity: 'critical',
      critical_at: NOW + DAY,
      shelved_until: null,
    });
    // One the owner shelved while it was critical stays aside until its time.
    items.update(items.get(1) as Item, { state: 'shelved', shelved_until: NOW + 5 * DAY });
    see('critical', NOW + 2 * DAY);
    expect(items.get(1)?.state).toBe('shelved');
  });

  it("keeps a run's expected signals as its own, their time following the run's end", () => {
    const { items } = inbox();
    created(items, 'backup_stale');
    const signals = [
      { app: 'mail-hero', code: 'backup_active' },
      { app: 'dashboard', code: 'guard_shed' },
    ];
    expect(items.expect(1, signals, NOW + DAY, NOW, 'op-1')).toBe(true);
    expect(items.get(1)?.expects).toEqual(signals.map((signal) => ({ ...signal, until: NOW + DAY, run_id: 'op-1' })));
    // Another run's end changes nothing; this run's moves both, within the retention; one that never started removes them.
    const etag = items.get(1)?.etag;
    const retimed = (run: string, end: number | null) => {
      items.retime(1, run, end, NOW);
      return items.get(1)?.expects.map((entry) => entry.until);
    };
    expect(retimed('op-2', NOW + 60_000)).toEqual([NOW + DAY, NOW + DAY]);
    expect(retimed('op-1', NOW + 3_600_000)).toEqual([NOW + 3_600_000, NOW + 3_600_000]);
    expect(retimed('op-1', NOW + 400 * DAY)).toEqual([NOW + 190 * DAY, NOW + 190 * DAY]);
    expect(retimed('op-1', null)).toEqual([]);
    expect(items.get(1)?.etag).toBe(etag);
    // A run id outside the closed format is refused.
    expect(items.expect(1, [{ app: 'mail-hero', code: 'backup_active' }], NOW + DAY, NOW, 'not an id')).toBe(false);
  });

  it("links an item an operation's expected signal opens to that operation's item, while the expectation holds", () => {
    const { items } = inbox();
    const operation = created(items, 'backup_stale');
    expect(items.expect(1, [{ app: 'mail-hero', code: 'delivery_paused' }], NOW + 3_600_000, NOW)).toBe(true);
    expect(items.get(1)?.etag).toBe(operation.etag);
    seen(items, NOW + 60_000, 'delivery_paused');
    expect(items.find('mail-hero', 'delivery_paused')).toMatchObject({ linked_to: 1, linked_until: NOW + 3_600_000 });
    // Past its time the expectation is dropped, and the next item is not linked.
    seen(items, NOW + 3_600_000, 'delivery_paused', 'jobs_stuck');
    expect(items.get(1)?.expects).toEqual([]);
    expect(items.find('mail-hero', 'jobs_stuck')).toMatchObject({ linked_to: null, linked_until: null });
    // Bounds: an item that exists and is not closed, one to eight signals of the closed formats, a future time within the retention.
    const closed = found(items.get(2));
    items.update(closed, { state: 'closed' });
    const hour = NOW + 3_600_000;
    const one = [{ app: 'mail-hero', code: 'x' }];
    const nine = Array.from({ length: 9 }, (_unused, n) => ({ app: 'mail-hero', code: `c${String(n)}` }));
    const outside: [number, { app: string; code: string }[], number][] = [
      [2, one, hour],
      [9, one, hour],
      [1, [], hour],
      [1, nine, hour],
      [1, [{ app: 'Mail Hero', code: 'x' }], hour],
      [1, one, NOW],
      [1, one, NOW + bounds().closed_item_ms + 1],
    ];
    for (const [number, signals, until] of outside)
      expect(items.expect(number, signals, until, NOW), JSON.stringify([number, signals, until])).toBe(false);
  });

  it('makes room at ITEMS_MAX with the oldest recovered closed item, and waits when there is none', () => {
    const { store, items } = inbox();
    const insert = store.database
      .prepare(`INSERT INTO ops_items (app, code, object, severity, state, etag, signature, active, first_seen, opened_at,
      last_seen, state_at, attempts, evidence) VALUES ('watch', ?, '', 'warning', ?, 'i1', '[]', ?, 0, 0, 0, ?, '[]', '{"codes":[],"metrics":{},"times":{},"ids":{}}')`);
    // The oldest closed one is still present: it stays. The next oldest recovered closed one makes room.
    insert.run('closed_present', 'closed', 1, 1);
    insert.run('closed_recovered', 'closed', 0, 2);
    // Closed within the attempt window: its attempts would be lost, so it stays.
    insert.run('closed_recently', 'closed', 0, NOW - 9 * DAY + 1);
    for (let n = 3; n < ITEMS_MAX; n++) insert.run(`open_${String(n)}`, 'new', 1, 3);
    expect(seen(items, NOW, 'first_new')).toEqual(counts({ created: 1 }));
    expect(items.find('watch', 'closed_recovered')).toBeNull();
    expect(items.find('watch', 'closed_present')).not.toBeNull();
    expect(items.count()).toBe(ITEMS_MAX);
    expect(seen(items, NOW, 'second_new')).toEqual(counts({ unavailable: 1 }));
    expect(items.find('mail-hero', 'second_new')).toBeNull();
    expect(items.find('watch', 'closed_recently')).not.toBeNull();
    // Once it closed a full window ago, it makes room.
    expect(seen(items, NOW + 1, 'second_new')).toEqual(counts({ created: 1 }));
    expect(items.find('watch', 'closed_recently')).toBeNull();
  });
});

describe('retention and the brief read', () => {
  it("prunes recovered closed and harmless items and audit rows after the policy's retentions, and keeps the rest", () => {
    const { store, items } = inbox();
    for (const code of ['closed_old', 'closed_present', 'harmless_old', 'open_old', 'closed_new'])
      created(items, code, NOW - 220 * DAY);
    const set = (code: string, changes: Parameters<ItemStore['update']>[1]) => {
      items.update(found(items.find('mail-hero', code)), changes);
    };
    set('closed_old', { state: 'closed', state_at: NOW - 191 * DAY, active: false });
    set('closed_present', { state: 'closed', state_at: NOW - 191 * DAY });
    set('harmless_old', { state: 'harmless', state_at: NOW - 191 * DAY, active: false });
    set('open_old', { state: 'in_progress', state_at: NOW - 191 * DAY, active: false });
    set('closed_new', { state: 'closed', state_at: NOW - 189 * DAY, active: false });
    // Audit rows have their own retention (210 days here).
    for (const days of [211, 209, 195]) items.transition(1, 'stale', { kind: 'start' }, AGENT, NOW - days * DAY);
    items.prune(NOW);
    expect(
      store.database
        .prepare('SELECT code FROM ops_items ORDER BY number')
        .all()
        .map((row) => row.code),
    ).toEqual(['closed_present', 'open_old', 'closed_new']);
    expect(store.database.prepare('SELECT at FROM ops_audit ORDER BY at').all()).toEqual([
      { at: NOW - 209 * DAY },
      { at: NOW - 195 * DAY },
    ]);
  });

  it('without a valid policy deletes nothing, records no attempt or expectation and evicts nothing', () => {
    const { store, items } = inbox(homeStore(), null);
    const old = created(items, 'closed_old', NOW - 400 * DAY);
    items.update(old, { state: 'closed', state_at: NOW - 400 * DAY, active: false });
    items.transition(1, 'stale', { kind: 'start' }, AGENT, NOW - 400 * DAY);
    items.prune(NOW);
    expect(rowCount(store, 'ops_items')).toBe(1);
    expect(rowCount(store, 'ops_audit')).toBe(1);
    expect(items.recordAttempt(1, NOW)).toBeNull();
    expect(items.get(1)?.attempts).toEqual([]);
    const open = created(items, 'backup_stale');
    expect(items.expect(open.number, [{ app: 'mail-hero', code: 'x' }], NOW + DAY, NOW)).toBe(false);
    expect(items.evict(NOW)).toBe(false);
    // The machine refuses what needs a bound, and audits the refusal.
    items.update(open, { state: 'in_progress' });
    expect(items.transition(open.number, open.etag, HARMLESS, AGENT, NOW)).toEqual(refused('policy_unavailable'));
  });

  it("dates a harmless verdict by the cited rule's validity", () => {
    const { items } = inbox();
    const item = created(items, 'capacity_70');
    items.update(item, { state: 'in_progress' });
    expect(items.transition(item.number, item.etag, HARMLESS, AGENT, NOW)).toMatchObject({
      ok: true,
      item: { state: 'harmless', harmless_until: NOW + HARMLESS_DAYS * DAY },
    });
  });

  it("judges a harmless verdict with the other open items, another source's by its name", () => {
    // Synthetic: harmless only while an open synthetic_explaining item of the same source explains it.
    const { items } = inbox(
      homeStore(),
      bounds({ harmlessMs: (_rule, _target, open) => (open.has('synthetic_explaining') ? DAY : null) }),
    );
    const target = created(items, 'synthetic_target');
    const explaining = created(items, 'synthetic_explaining');
    const verdict = () => {
      const { number, etag } = found(items.find('mail-hero', 'synthetic_target'));
      return items.transition(number, etag, HARMLESS, AGENT, NOW);
    };
    items.update(target, { state: 'in_progress' });
    // The explaining item no longer open (harmless, shelved or closed): refused.
    for (const state of ['harmless', 'shelved', 'closed'] as const) {
      items.update(explaining, { state });
      expect(verdict(), state).toEqual(refused('rule_mismatch'));
    }
    items.update(explaining, { state: 'new' });
    // For an item of another source the same open item goes by its source and code, never by its code alone.
    expect(items.openCodes({ number: target.number, app: 'watch' })).toEqual(
      new Set(['mail-hero/synthetic_explaining']),
    );
    expect(items.openCodes(target)).toEqual(new Set(['synthetic_explaining']));
    // An item's own code is never among them.
    expect(items.openCodes(explaining)).toEqual(new Set(['synthetic_target']));
    expect(verdict()).toMatchObject({ ok: true, item: { state: 'harmless', harmless_until: NOW + DAY } });
  });

  it('records the time of a brief read and answers the previous ones, the last full read apart', () => {
    const { items } = inbox();
    expect(items.briefRead(NOW)).toEqual({ last_read_at: null, last_full_at: null });
    expect(items.briefRead(NOW + 1, 'light')).toEqual({ last_read_at: NOW, last_full_at: NOW });
    expect(items.briefRead(NOW + 2, 'light')).toEqual({ last_read_at: NOW + 1, last_full_at: NOW });
    expect(items.briefRead(NOW + 3, 'full')).toEqual({ last_read_at: NOW + 2, last_full_at: NOW });
    expect(items.briefRead(NOW + 4, 'light')).toEqual({ last_read_at: NOW + 3, last_full_at: NOW + 3 });
  });

  it("reads an earlier release's brief document, which kept only the last read, as no full read yet", () => {
    const { items, store } = inbox();
    store.storage.sql.exec(
      "INSERT INTO state (key, doc, updated_at) VALUES ('brief_reads', ?, ?)",
      JSON.stringify({ last_read_at: NOW }),
      NOW,
    );
    expect(items.briefRead(NOW + 1, 'light')).toEqual({ last_read_at: NOW, last_full_at: null });
    expect(items.briefRead(NOW + 2, 'light')).toEqual({ last_read_at: NOW + 1, last_full_at: null });
  });
});

describe('HomeState', () => {
  // Every anonymous page probe of a tick finds a page.
  beforeEach(() => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
  });

  /** What is logged from now on. */
  function logged(): string[] {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    return logs;
  }

  /** The state document `key`, as Home wrote it at `at`. */
  const putState = (store: SqliteStore, key: string, doc: object, at = NOW) =>
    store.database
      .prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)')
      .run(key, JSON.stringify(doc), at);
  const dropState = (store: SqliteStore, key: string) =>
    store.database.prepare('DELETE FROM state WHERE key = ?').run(key);

  /** An incident of `count` check-ins outside their windows. */
  const incident = (count: number) => ({ out_of_window: { first_at: NOW, last_at: NOW, count } });

  /** The inbox row of `app`'s `code`. */
  const rowOf = (store: SqliteStore, app: string, code: string) =>
    store.database
      .prepare('SELECT severity, state, active, reason, evidence FROM ops_items WHERE app = ? AND code = ?')
      .get(app, code) as Record<'severity' | 'state' | 'reason' | 'evidence', string> & { active: number };
  const evidence = (fields: object) => JSON.stringify({ codes: [], metrics: {}, times: {}, ids: {}, ...fields });

  const rowsOf = (store: SqliteStore) =>
    store.database.prepare('SELECT app, code, severity, state, active FROM ops_items ORDER BY app, code').all();

  it("projects its digest's items and the strip's observed reasons into the inbox in every tick", async () => {
    const store = homeStore();
    const state = home(store, undefined, POLICY_RAW);
    await state.tick(NOW);
    await state.tick(NOW + 30 * 60_000);
    const digest = JSON.parse(
      (store.database.prepare("SELECT doc FROM state WHERE key = 'digest'").get() as { doc: string }).doc,
    ) as { items: OpsReportItem[] };
    const rows = rowsOf(store);
    const fromDigest = digest.items.map((entry) => ({
      app: entry.source,
      code: entry.code,
      severity: entry.severity,
      state: 'new',
      active: 1,
    }));
    expect(rows).toEqual(expect.arrayContaining(fromDigest));
    expect(fromDigest.length).toBeGreaterThan(2);
    // The rest are the strip's observed reasons (an anonymous probe's answer, here), one per source and code.
    const observed = rows.filter(
      (row) => !digest.items.some((entry) => entry.source === row.app && entry.code === row.code),
    );
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((row) => row.state === 'new' && row.app !== 'dashboard')).toBe(true);
    expect(rows.some((row) => row.code === POLICY_INVALID_CODE)).toBe(false);
  });

  it('keeps one item per source and code of the observed reasons, the most severe', () => {
    const rate = (severity: 'warning' | 'critical') =>
      ({ source: 'cloudflare', code: 'error_rate', severity, since: null, metrics: {}, observed: severity }) as const;
    const conditions = observedConditions([
      { ...rate('warning'), target: { view: 'cloudflare', script: 'a' } },
      { ...rate('critical'), target: { view: 'cloudflare', script: 'b' } },
      { ...condition('capacity_70'), target: { view: 'home' } },
    ]);
    expect(conditions).toEqual([rate('critical')]);
    const { items } = inbox();
    expect(seen(items, NOW, ...conditions)).toEqual(counts({ created: 1 }));
    expect(items.find('cloudflare', 'error_rate')).toMatchObject({
      severity: 'critical',
      evidence: { codes: [], metrics: {}, times: {}, ids: {} },
    });
  });

  it('opens its own critical item while the ops policy is missing or invalid, and recovers it once a valid one is read', async () => {
    const logs = logged();
    const store = homeStore();
    await home(store).tick(NOW);
    const policyItem = () => rowOf(store, 'dashboard', POLICY_INVALID_CODE);
    expect(policyItem()).toMatchObject({
      severity: 'critical',
      state: 'new',
      active: 1,
      evidence: evidence({ metrics: { missing: 1 } }),
    });
    await home(store, undefined, `${POLICY_RAW} `).tick(NOW + 30 * 60_000);
    expect(policyItem()).toMatchObject({ active: 1, evidence: evidence({ metrics: { missing: 0 } }) });
    expect(logs.join('\n')).not.toContain(POLICY_RAW.slice(0, 40));
    await home(store, undefined, POLICY_RAW).tick(NOW + 60 * 60_000);
    expect(policyItem()).toMatchObject({ state: 'new', active: 0 });
  });

  it('closes a recovered item only after a full brief read since it opened, a security item too, never a returned one, one a fix run holds or without a policy', async () => {
    const policy = await parseOpsPolicy(POLICY_RAW, REGISTRY);
    const critical = { critical_at: NOW + 5 };
    const token = { code: 'oauth_token_expired' };
    // One the owner returned with a note stays open for the round.
    const returned = {
      state: 'in_progress',
      owner_note: { text: 'Synthetic note.', at: NOW + 1, relayed: true },
    } as const;
    const approved = { state: 'approved_pending_fix' } as const;
    const cases: [string, typeof policy | null, number | null, Partial<Item>, boolean, number?][] = [
      ['without a policy', null, NOW + 1, {}, false],
      ['never read', policy, null, {}, false],
      ['read as it opened', policy, NOW, {}, false],
      ['read after it opened', policy, NOW + 1, {}, true],
      ['read before its rise to critical', policy, NOW + 1, critical, false],
      ['read after its rise to critical', policy, NOW + 6, critical, true],
      // A security item by its rule or by its code's name closes like any other: nobody need close what went away.
      ['a security rule', policy, NOW + 1, { app: 'dashboard', code: 'synthetic_gap' }, true],
      ['a security code', policy, NOW + 1, token, true],
      ['a security code read as it opened', policy, NOW, token, false],
      ['returned with a note', policy, NOW + 9, { ...returned, state_at: NOW + 1 }, false],
      ['moved on since the note', policy, NOW + 9, { ...returned, state_at: NOW + 2 }, true],
      // An approved fix is no longer wanted once its problem is gone, but the owner's for a security gap still is.
      ['approved', policy, NOW + 1, approved, true],
      ['approved, of a security code', policy, NOW + 1, { ...approved, ...token }, false],
      ['approved, and a fix run holds it', policy, NOW + 1, approved, false, 1],
      ['approved, and a fix run holds another', policy, NOW + 1, approved, true, 2],
      ['a fix run looks at it', policy, NOW + 1, { state: 'needs_owner' }, false, 1],
    ];
    for (const [name, rules, read, fields, closes, held] of cases) {
      const recovered = item({ number: 1, opened_at: NOW, state_at: NOW, ...fields });
      expect(recoveredClosable(rules, read, recovered, new Set(held === undefined ? [] : [held])), name).toBe(closes);
    }
  });

  it('closes its own recovered item in a tick once it stayed away and a full brief read came after it opened', async () => {
    const recovery = NOW + 30 * 60_000;
    /** A store whose incident opened Home's own item, gone since `recovery`. */
    const cleared = async () => {
      const store = homeStore();
      putState(store, INCIDENTS_KEY, incident(1));
      await home(store, undefined, POLICY_RAW).tick(NOW);
      dropState(store, INCIDENTS_KEY);
      await home(store, undefined, POLICY_RAW).tick(recovery);
      return store;
    };
    const fullRead = (store: SqliteStore) =>
      putState(store, BRIEF_READS_KEY, { last_read_at: recovery + 1, last_full_at: recovery + 1 }, recovery + 1);
    const store = await cleared();
    // Stayed away, but no full brief read yet: it stays open.
    await home(store, undefined, POLICY_RAW).tick(recovery + RECOVERED_CLOSE_MS);
    const own = (from: SqliteStore) => rowOf(from, 'dashboard', OUT_OF_WINDOW_CODE);
    expect(own(store)).toMatchObject({ state: 'new', active: 0, reason: null });
    fullRead(store);
    await home(store, undefined, POLICY_RAW).tick(recovery + RECOVERED_CLOSE_MS + 30 * 60_000);
    expect(own(store)).toMatchObject({ state: 'closed', active: 0, reason: 'recovered' });
    // An approved fix no longer wanted closes too, but not while a fix run holds the item: its report is to come.
    const approved = await cleared();
    fullRead(approved);
    const later = recovery + RECOVERED_CLOSE_MS;
    approved.storage.sql.exec("UPDATE ops_items SET state = 'approved_pending_fix' WHERE code = ?", OUT_OF_WINDOW_CODE);
    approved.storage.sql.exec(
      `INSERT INTO ops_fix_locks SELECT number, 'f-1', 'synthetic', ?, ?, 'approval-1', 0 FROM ops_items WHERE code = ?`,
      later - 1,
      later + 1,
      OUT_OF_WINDOW_CODE,
    );
    await home(approved, undefined, POLICY_RAW).tick(later);
    expect(own(approved)).toMatchObject({ state: 'approved_pending_fix' });
    await home(approved, undefined, POLICY_RAW).tick(later + 30 * 60_000);
    expect(own(approved)).toMatchObject({ state: 'closed', reason: 'recovered' });
    // Without a policy, nor one HomeState kept, nothing closes.
    const other = await cleared();
    fullRead(other);
    other.kv.delete(ACCEPTED_POLICY_KEY);
    await home(other).tick(recovery + RECOVERED_CLOSE_MS + 30 * 60_000);
    expect(own(other)).toMatchObject({ state: 'new' });
  });

  it('recovers a Newsletter side-effect batch once a fresh status shows none of its records, whatever interrupted activities remain', async () => {
    const store = homeStore();
    const SIGNAL = 'newsletter_side_effect_unknown';
    // Fleet's counters by kind (fleet/worker/src/health.ts): five interrupted activities stay throughout and never warn.
    const kinds = {
      unknown_delivery: 0,
      unknown_packets: 0,
      unknown_workflow_attempts: 0,
      unknown_interrupted_activities: 5,
    };
    const newsletter = (packets: number, revision: number): OpsStatus => ({
      ...(newsletterOk as OpsStatus),
      signals:
        packets === 0
          ? []
          : [
              {
                code: SIGNAL,
                severity: 'warning',
                metrics: { count: packets, delivery: packets, unknown_revision: revision },
              },
            ],
      counters: {
        heartbeat_age_seconds: 0,
        ...kinds,
        unknown_packets: packets,
        unknown_count: 5 + packets,
        unknown_revision: revision,
      },
    });
    let current = newsletter(2, 45);
    const bindings = { NEWSLETTER: { status: () => Promise.resolve(current) } };
    const batch = () => rowOf(store, 'newsletter', SIGNAL);
    await home(store, undefined, POLICY_RAW, bindings).tick(NOW);
    expect(batch()).toMatchObject({ state: 'new', active: 1 });
    // A status whose counters still hold a delivery record keeps the item, even without the signal.
    current = {
      ...newsletter(0, 46),
      counters: { ...newsletter(0, 46).counters, unknown_delivery: 1, unknown_count: 6 },
    };
    await home(store, undefined, POLICY_RAW, bindings).tick(NOW + 15 * 60_000);
    expect(batch()).toMatchObject({ state: 'new', active: 1 });
    // The records recovered: the batch's own records are gone, the interrupted activities are not.
    current = newsletter(0, 47);
    const recovery = NOW + 30 * 60_000;
    await home(store, undefined, POLICY_RAW, bindings).tick(recovery);
    expect(batch()).toMatchObject({ state: 'new', active: 0 });
    expect(JSON.parse(batch().evidence)).toMatchObject({
      times: { recovered: new Date(recovery).toISOString() },
    });
  });

  it("opens Home's own items of the guardrails from their state, and their absence is recovery", async () => {
    const store = homeStore();
    putState(store, INCIDENTS_KEY, incident(2));
    await home(store, undefined, POLICY_RAW).tick(NOW);
    const own = () => rowOf(store, 'dashboard', OUT_OF_WINDOW_CODE);
    expect(own()).toMatchObject({
      severity: 'critical',
      state: 'new',
      active: 1,
      evidence: evidence({ metrics: { calls: 2 } }),
    });
    // Cleared (on Home, in a later release): the next digest finds it recovered.
    dropState(store, INCIDENTS_KEY);
    await home(store, undefined, POLICY_RAW).tick(NOW + 30 * 60_000);
    expect(own()).toMatchObject({ state: 'new', active: 0 });
  });

  it('logs a failed projection and goes on with the same digest and strip', async () => {
    const logs = logged();
    const digestAndStrip = async (failing: boolean) => {
      const store = homeStore();
      const state = home(store);
      if (failing) store.database.exec('DROP TABLE ops_items');
      await state.tick(NOW);
      return {
        digest: store.database.prepare("SELECT doc FROM state WHERE key = 'digest'").get(),
        strip: store.database
          .prepare('SELECT name, signature, occurrence_seq FROM attention_occurrences ORDER BY occurrence_seq')
          .all(),
      };
    };
    const expected = await digestAndStrip(false);
    expect(logs).not.toContain(JSON.stringify({ event: 'items', outcome: 'exception' }));
    expect(await digestAndStrip(true)).toEqual(expected);
    expect(logs).toContain(JSON.stringify({ event: 'items', outcome: 'exception' }));
    expect(expected.strip.length).toBeGreaterThan(0);
  });

  it("prunes the inbox in its Alarm, before the backup step, by the ops policy's retentions; without a policy it keeps all", async () => {
    const { store, items } = inbox();
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const old = created(items, 'closed_old', NOW - 300 * DAY);
    // The fixture keeps closed items 190 days and audit rows 210.
    items.update(old, { state: 'closed', state_at: NOW - 191 * DAY, active: false });
    items.transition(1, 'stale', { kind: 'start' }, AGENT, NOW - 211 * DAY);
    // An `/ops-owner` request id past its two days goes whatever the policy (guardrails/idempotency.ts).
    store.database
      .prepare(
        "INSERT INTO ops_requests (request_id, at, digest, class, ok, result) VALUES ('r-old', ?, 'd', 'other', 1, '{}')",
      )
      .run(NOW - 3 * DAY);
    const bucket = new MemoryBucket();
    await home(store, bucket).alarm();
    expect(rowCount(store, 'ops_items')).toBe(1);
    expect(rowCount(store, 'ops_requests')).toBe(0);
    await home(store, bucket, POLICY_RAW).alarm();
    expect(rowCount(store, 'ops_items')).toBe(0);
    expect(rowCount(store, 'ops_audit')).toBe(0);
  });
});
