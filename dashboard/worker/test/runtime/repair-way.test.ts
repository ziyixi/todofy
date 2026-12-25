/**
 * An app's error from its first sighting to its end, through the real Worker in workerd (docs/design.md §11 and §14;
 * repairs.ts): Home waits as the error's card says, runs the card's operation over the app's binding, and closes the
 * item once the error stayed away. An operation that does not help runs once more, then the repair run gets the item:
 * Home wakes it from its Alarm, hands it the ticket with its lock and takes its report, and the merged fix is verified
 * like the operation was. Each step leaves the object's Alarm armed for the next one. A repair nobody reported is taken
 * back, and what a run set aside wakes nobody while it stays as it is. The questions a run asks the owner are in
 * runtime/owner-way.test.ts. Synthetic values only.
 */
import { afterEach, expect, it } from 'vitest';
import { HOUR, MIN, quiet, Repairs, signal, T } from './repairs.ts';

let r: Repairs;
afterEach(async () => {
  await r.flows.dispose();
});

/** What was done about the item, as its page has it, the oldest first. */
const history = async (id: string): Promise<(string | null)[][]> =>
  (await r.page(id)).history.map((row) => [row.via, row.op, row.result]).reverse();

it("waits, runs the card's operation, and closes the item once the error stayed away, with nobody woken", async () => {
  r = await Repairs.start();
  await r.reports('mail-hero', signal('backup_stale'));
  await r.tick(T);
  // Seen, and held for its card's half hour: nothing is open yet.
  expect(await r.held('backup_stale')).toBeNull();
  await r.tick(T + 30 * MIN);
  expect(await r.held('backup_stale')).toBe('home in_progress');
  // The tick itself queued the operation: the Alarm is armed for it now, not at the next tick.
  expect(await r.home.probeArmed()).toBe(T + 30 * MIN);
  expect(await r.runs(T + 31 * MIN)).toMatchObject({ op: 'backup_now', reason: 'error_card', via: 'agent' });

  await r.reports('mail-hero');
  await r.tick(T + HOUR);
  expect(await r.held('backup_stale')).toBe('home fixed_pending_verify');
  await r.tick(T + 6.5 * HOUR);
  expect(await r.held('backup_stale')).toBe('home fixed_pending_verify');
  await r.tick(T + 7 * HOUR);
  const item = await r.item('backup_stale');
  expect(item).toMatchObject({ state: 'closed', handler: null, active: 0, reason: 'recovered' });
  // The owner reads that it is done, and no repair run was started for it.
  expect((await r.brief(T + 7 * HOUR)).repaired.items).toMatchObject([
    { id: item.id, app: 'mail-hero', how: 'op', gone: true, summary: null, pull_request: null },
  ]);
  expect(await r.wakes(T + 7 * HOUR + MIN)).toBe(0);
  expect(await history(item.id)).toEqual([
    ['ops', 'run_op', 'ok'],
    ['ops', 'backup_now', 'queued'],
    ['ops', 'run_result', 'ok'],
    ['home', 'op_done', 'ok'],
  ]);
});

it('gives the item to the repair run when the operation did not help, wakes it, and verifies the merged fix', async () => {
  r = await Repairs.start();
  await r.reports('mail-hero', signal('backup_stale'));
  await r.tick(T, T + 30 * MIN);
  await r.runs(T + 31 * MIN);
  await r.tick(T + HOUR);
  expect(await r.held('backup_stale')).toBe('home fixed_pending_verify');
  // Read again after it ended, the error is still there: the second try starts in the same tick, and fails.
  await r.tick(T + 90 * MIN);
  expect(await r.held('backup_stale')).toBe('home in_progress');
  await r.runs(T + 91 * MIN, 'busy');
  expect(await r.home.probeArmed()).toBeNull();
  await r.tick(T + 2 * HOUR);
  expect(await r.held('backup_stale')).toBe('claude new');

  // The tick left the wake to the Alarm, which sends it once; the run takes the item with what was tried.
  expect(await r.home.probeArmed()).not.toBeNull();
  expect(await r.wakes(T + 2 * HOUR + MIN)).toBe(1);
  expect(await r.wakes(T + 2 * HOUR + 2 * MIN)).toBe(0);
  const taken = T + 2 * HOUR + 5 * MIN;
  const ticket = await r.ticket(taken);
  expect(ticket).toMatchObject({
    why: 'op_failed',
    view: {
      item: { app: 'mail-hero', code: 'backup_stale', state: 'in_progress', handler: 'claude' },
      card: { repair: 'op', loss: 'later' },
      runs: [
        { op: 'backup_now', state: 'failed', code: 'busy', verify: 'run_failed' },
        { op: 'backup_now', state: 'succeeded', verify: 'failed' },
      ],
    },
    // The policy's 95 minutes.
    lock: { expires_at: new Date(taken + 95 * MIN).toISOString() },
  });
  // Held by this run, it is nobody else's, and no other run is woken for it.
  expect(await r.tickets(taken + MIN)).toEqual([]);
  expect(await r.wakes(taken + 30 * MIN)).toBe(0);

  const merged = taken + 40 * MIN;
  const summary = 'Synthetic: the backup read the wrong table.';
  const report = { result: 'merged' as const, summary, pull_request: 41, commit: 'a'.repeat(40) };
  expect(await r.report(ticket, report, merged)).toMatchObject({
    ok: true,
    item: { id: ticket.view.item.id, state: 'fixed_pending_verify' },
  });
  // The lock ended with the report.
  expect(await r.report(ticket, report, merged + MIN)).toEqual({ ok: false, code: 'lock_invalid', item: null });
  await r.tick(T + 3 * HOUR);
  expect(await r.held('backup_stale')).toBe('claude fixed_pending_verify');
  await r.reports('mail-hero');
  await r.tick(T + 4 * HOUR);
  // The brief says at once what was done, and that the error is gone.
  const repaired = { id: ticket.view.item.id, how: 'merged', gone: true, pull_request: 41, summary: { text: summary } };
  expect((await r.brief(T + 4 * HOUR + MIN)).repaired.items).toMatchObject([repaired]);
  await r.tick(T + 10 * HOUR);
  const item = await r.item('backup_stale');
  expect(item).toMatchObject({ state: 'closed', handler: null, reason: 'recovered' });
  expect(await r.brief(T + 10 * HOUR + MIN)).toMatchObject({
    broken: { items: [] },
    asks: { items: [] },
    repaired: { items: [repaired] },
    others: 0,
    health: { agent: 'normal', repair_unanswered: false },
  });
  // The item's page keeps the whole way.
  expect((await r.page(item.id)).report).toMatchObject({ result: 'merged', pull_request: 41, summary });
  expect(await history(item.id)).toEqual([
    ['ops', 'run_op', 'ok'],
    ['ops', 'backup_now', 'queued'],
    ['ops', 'run_result', 'ok'],
    ['home', 'op_done', 'ok'],
    ['home', 'verify_failed', 'ok'],
    ['ops', 'run_op', 'ok'],
    ['ops', 'backup_now', 'queued'],
    ['ops', 'run_result', 'busy'],
    ['home', 'op_failed', 'ok'],
    ['ops', 'take', 'ok'],
    ['ops', 'fix_lock', 'ok'],
    ['ops', 'fix_merged', 'ok'],
    ['ops', 'fix_report', 'lock_invalid'],
  ]);
});

it('takes back a repair nobody reported and wakes the next run, and one that did not show is open again', async () => {
  r = await Repairs.start();
  // Something missing now, which only a repair run can find: it is the run's as soon as its half hour is over.
  await r.reports('mail-hero', signal('parse_failed'));
  await r.tick(T, T + 30 * MIN);
  expect(await r.held('parse_failed')).toBe('claude new');
  expect((await r.brief(T + 31 * MIN)).broken.items).toMatchObject([
    { app: 'mail-hero', handler: 'claude', repaired: false },
  ]);
  expect(await r.wakes(T + 32 * MIN)).toBe(1);
  const first = await r.ticket(T + 35 * MIN);
  expect(first).toMatchObject({ why: 'claude', view: { card: { repair: 'claude', loss: 'now' }, runs: [] } });
  // Its lock ran out 95 minutes later; the next tick takes the item back and leaves the next wake to the Alarm.
  await r.tick(T + 2 * HOUR);
  expect(await r.held('parse_failed')).toBe('claude in_progress');
  await r.tick(T + 150 * MIN);
  expect(await r.held('parse_failed')).toBe('claude new');
  expect(await r.wakes(T + 151 * MIN)).toBe(1);
  const second = await r.ticket(T + 155 * MIN);
  expect(second.lock.lock_id).not.toBe(first.lock.lock_id);
  const report = {
    result: 'merged' as const,
    summary: 'Synthetic: a parser fix.',
    pull_request: 42,
    commit: 'b'.repeat(40),
  };
  expect(await r.report(first, report, T + 156 * MIN)).toMatchObject({ ok: false, code: 'lock_invalid' });
  expect(await r.report(second, report, T + 3 * HOUR)).toMatchObject({ ok: true });
  // Merged, and still there three hours later: it did not help, and the next run gets it with that report.
  await r.tick(T + 4 * HOUR, T + 5.5 * HOUR);
  expect((await r.brief(T + 5.5 * HOUR)).broken.items).toMatchObject([{ handler: 'claude', repaired: true }]);
  await r.tick(T + 6 * HOUR);
  expect(await r.held('parse_failed')).toBe('claude new');
  expect(await r.wakes(T + 6 * HOUR + MIN)).toBe(1);
  expect(await r.ticket(T + 6 * HOUR + 5 * MIN)).toMatchObject({
    view: { item: { report: { result: 'merged', pull_request: 42 } } },
  });
});

it('wakes nobody for what a run set aside, while it stays as it is, until its time is over', async () => {
  r = await Repairs.start();
  const blocked = signal('endpoint_blocked');
  // Mail Hero's failed deliveries follow from its blocked endpoint.
  const failed = signal('delivery_failed');
  const both = [blocked, failed];
  await r.reports('mail-hero', ...both);
  await r.tick(T, T + 30 * MIN);
  expect(await r.wakes(T + 31 * MIN)).toBe(1);
  const ticket = await r.ticket(T + 32 * MIN);
  expect(ticket.view.item).toMatchObject({ code: 'endpoint_blocked' });
  const report = {
    result: 'explained' as const,
    reason: 'expected' as const,
    days: 5,
    summary: 'Synthetic: known, and waiting.',
  };
  expect(await r.report(ticket, report, T + 40 * MIN)).toMatchObject({ ok: true, item: { state: 'harmless' } });

  // The hours after: as it was, called worse by its app, with other numbers, gone for one tick, and after a release.
  const worse = { ...blocked, severity: 'critical' as const };
  const counted = { ...blocked, metrics: { blocked_minutes: 240 } };
  const hours = [both, [worse, failed], [counted, failed], [failed], both];
  for (const [n, signals] of hours.entries()) {
    const at = T + (n + 1) * HOUR;
    await r.reports('mail-hero', ...signals);
    await r.tick(at);
    if (n === 3) await r.openHome(at + MIN);
    await quiet(r.flows, at);
    await r.reports('mail-hero', ...signals);
    expect([await r.wakes(at + 2 * MIN), await r.tickets(at + 3 * MIN)], `hour ${String(n + 1)}`).toEqual([0, []]);
    expect(await r.held('endpoint_blocked')).toBe('nobody harmless');
  }

  // Five days are over and it is still there: it is a run's again.
  const over = T + 40 * MIN + 5 * 24 * HOUR;
  await quiet(r.flows, over);
  await r.reports('mail-hero', ...both);
  await r.tick(over);
  expect(await r.wakes(over + MIN)).toBe(1);
  expect(await r.ticket(over + 2 * MIN)).toMatchObject({ view: { item: { code: 'endpoint_blocked' } } });
});
