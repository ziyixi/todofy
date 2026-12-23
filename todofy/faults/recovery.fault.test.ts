/** An empty ledger stays untouched until the core has accounted for its backup. */
import { expect, expectCall, fail, serviceTest } from '@ziyixi/service-test';
import { CORE, deliver, mailEvent, modelWell, neighbours, report } from './core.ts';

serviceTest(
  'recovery waits for Storage before intake, auth counters, owner, Mail and report calls',
  async (context) => {
    const model = modelWell(context);
    neighbours(context);
    expectCall(context.binding('BACKUP_COPIES'), { method: 'list' }).willRepeatedly(fail('NOT_CONFIGURED'));
    const service = await context.start();
    expect(await deliver(service)).toBe(503);
    expect(await service.call(CORE, 'newsletter_auth_failure')).toMatchObject({ status: 503 });
    expect(await report(service, 'summary')).toMatchObject({ status: 503 });
    expect(await service.call(CORE, 'owner_ui', 'owner@example.com', 'ListMailEvents', '{}', null)).toMatchObject({
      error: 'UNAVAILABLE',
    });
    expect(await service.call(CORE, 'owner_ui', 'owner@example.com', 'UpdateModelSettings', '{}', null)).toMatchObject({
      error: 'BAD_REQUEST',
    });
    const change = JSON.stringify({
      settings: { name: 'modelSettings', email_model: 'gemini-3.5-flash-lite', report_model: 'gemini-3.8-flash' },
      etag: '0',
    });
    expect(
      await service.call(CORE, 'owner_ui', 'owner@example.com', 'UpdateModelSettings', change, null),
    ).toMatchObject({ error: 'UNAVAILABLE' });
    expect(await service.call(CORE, 'mail', 'ListMailItems', '{}')).toMatchObject({
      error: 'UNAVAILABLE',
      retry_after: 30,
    });
    expect(
      await service.call(CORE, 'mail', 'DismissMailItems', JSON.stringify({ event_ids: [mailEvent().event_id] })),
    ).toMatchObject({ error: 'UNAVAILABLE', retry_after: 30 });
    const run = {
      run_id: '00000000-0000-4000-8000-000000000001',
      op: 'retry_stuck_events',
      target: null,
      until: null,
      reason: 'synthetic',
      via: 'agent',
    };
    expect(await service.call(CORE, 'ops_run_op', JSON.stringify(run))).toEqual({ error: 'unavailable' });
    const guard = { level: 'shed', reason: 'd1_reads_high', until: new Date(Date.now() + 3_600_000).toISOString() };
    expect(await service.call(CORE, 'ops_set_guard', JSON.stringify(guard))).toMatchObject({ ok: guard });
    const checked = await service.call(CORE, 'ops_status');
    expect(checked).toMatchObject({ ok: { modes: { maintenance: true }, guard } });
    await service.call(CORE, 'wake');
    await service.advanceClock(3 * 3_600_000);
    expect(await deliver(service)).toBe(503);
    expect(model.calls).toHaveLength(0);
    for (const table of [
      'mail_events',
      'event_transitions',
      'owner_actions',
      'summaries',
      'daily_reports',
      'auth_failures',
      'daily_metrics',
      'model_settings',
    ])
      expect(await service.sql('DB', `SELECT count(*) AS n FROM ${table}`), table).toEqual([{ n: 0 }]);
  },
);

serviceTest('keeps an empty summary ledger closed if the bucket cannot answer at startup', async (context) => {
  modelWell(context);
  neighbours(context);
  expectCall(context.binding('BACKUPS'), { method: 'get', key: 'latest.json' }).willRepeatedly(
    fail('synthetic R2 outage'),
  );
  const service = await context.start();
  expect(await deliver(service)).toBe(503);
  expect(await service.sql('DB', 'SELECT count(*) AS n FROM mail_events')).toEqual([{ n: 0 }]);
});

serviceTest('keeps mail unavailable before resuming a partial summary ledger after a power loss', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start();
  await service.sql('DB', 'CREATE TABLE restore_running (backup TEXT NOT NULL, found INTEGER NOT NULL CHECK(found=0))');
  await service.sql('DB', "INSERT INTO restore_running VALUES ('backups/2026-11-28T100000Z/',0)");
  await service.kill();
  await service.restart();
  expect(await deliver(service)).toBe(503);
  expect(await service.call(CORE, 'ops_canary_result', mailEvent().event_id)).toMatchObject({ error: 'unavailable' });
  expect(await service.sql('DB', 'SELECT count(*) AS n FROM mail_events')).toEqual([{ n: 0 }]);
});
