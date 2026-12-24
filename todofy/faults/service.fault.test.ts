/** The core while D1, R2, Storage or the notes application fails: mail is taken in, summed up once, and never lost. */
import {
  act,
  blackhole,
  callReal,
  crash,
  delay,
  expect,
  expectCall,
  fail,
  onCall,
  reply,
  serviceTest,
  untilUtc,
  waitFor,
  type BindingMock,
  type RunningService,
} from '@ziyixi/service-test';
import {
  becomes,
  CORE,
  deliver,
  mailArrives,
  MINUTE,
  modelWell,
  neighbours,
  ownerAsks,
  pass,
  report,
  summaryOfLastNight,
  summedUp,
  unharmed,
} from './core.ts';

const KEPT = /INSERT INTO mail_events/u;
/** The start of a summary, its end, and a step taken back: each is one batch. */
const MOVED = /UPDATE mail_events SET state/u;
const STORED = /INSERT INTO summaries/u;
/** D1 does the work and its answer never comes: whoever waits cannot tell it from a write that was lost. */
const unheard = blackhole({ after: callReal() });
const UNCONFIRMED = /"summary":"unconfirmed"/u;
/** The model has answered, and D1 did not say that it has the summary. */
const UNSTORED = /"summary":"unstored"/u;
/** What D1 says when it is not the statement's fault. */
const LOST = 'D1_ERROR: Network connection lost.';
/** How often the core tries to store a summary that D1 does not reject: about an hour. */
const TRIES = 10;
/** The core waits 30 s for D1, here 2.5 s. */
const HURRY = { timeScale: 0.05 };

async function asked(database: BindingMock, sql: RegExp, times = 1): Promise<void> {
  const calls = () => database.calls.filter(({ input }) => sql.test(input.sql ?? '')).length;
  await waitFor(() => expect(calls()).toBeGreaterThanOrEqual(times), { timeout: 10_000 });
}

/** Mail 1 was summed up once: one summary, one end, and no step that counts as a crash. */
async function onlyOnce(service: RunningService): Promise<void> {
  await summedUp(service);
  expect(await service.sql('DB', 'SELECT count(*) AS summaries FROM summaries')).toEqual([{ summaries: 1 }]);
  expect(await service.sql('DB', 'SELECT state, crashes FROM mail_events')).toEqual([
    { state: 'complete', crashes: 0 },
  ]);
  const ends = "SELECT count(*) AS ends FROM event_transitions WHERE to_state = 'complete'";
  expect(await service.sql('DB', ends)).toEqual([{ ends: 1 }]);
}

serviceTest('refuses a mail that D1 cannot keep, so that it is delivered again', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start();
  expectCall(context.binding('DB'), { sql: KEPT }).willOnce(fail('D1_ERROR: synthetic outage'));
  expect(await deliver(service)).toBe(503);
  await mailArrives(service);
  await summedUp(service);
});

serviceTest('takes a mail once although the Worker died before it said so', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start();
  expectCall(context.binding('DB'), { sql: KEPT }).willOnce(crash({ after: callReal() }));
  await deliver(service).catch(() => undefined);
  await service.crashed();
  await service.restart();
  expect(await deliver(service)).toBe(204);
  await pass(service, undefined, 10 * MINUTE);
  await summedUp(service);
  expect(generate.calls).toHaveLength(1);
});

serviceTest('takes a mail once although D1 kept it and never said so', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start(HURRY);
  expectCall(context.binding('DB'), { sql: KEPT }).willOnce(unheard);
  // Mail Hero hears that it was not taken, and delivers it again.
  expect(await deliver(service)).toBe(503);
  expect(await deliver(service)).toBe(204);
  // No clock moved: the second delivery is what starts the work.
  await onlyOnce(service);
  expect(await deliver(service)).toBe(204);
  await pass(service, undefined, 10 * MINUTE);
  await onlyOnce(service);
  expect(generate.calls).toHaveLength(1);
});

for (const [what, sql, noted] of [
  ['began', MOVED, UNCONFIRMED],
  ['stored', STORED, UNSTORED],
] as const)
  serviceTest(`sums up a mail once although D1 never said that it ${what} the summary`, async (context) => {
    const generate = modelWell(context);
    neighbours(context);
    const service = await context.start(HURRY);
    expectCall(context.binding('DB'), { sql }).willOnce(unheard);
    await mailArrives(service);
    await service.logged(noted);
    await pass(service, undefined, 10 * MINUTE);
    await onlyOnce(service);
    // Began: the model was asked after the retry. Stored: the summary was there, and the model is not asked again.
    expect(generate.calls).toHaveLength(1);
  });

serviceTest('ends with one summary although D1 stores the first one late', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start(HURRY);
  expectCall(context.binding('DB'), { sql: STORED }).willOnce(delay(3500, callReal()));
  await mailArrives(service);
  await service.logged(UNSTORED);
  await pass(service, undefined, 10 * MINUTE);
  await onlyOnce(service);
  expect(generate.calls).toHaveLength(1);
});

serviceTest('gives up on no mail although D1 stays silent five times', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start(HURRY);
  const storing = expectCall(context.binding('DB'), { sql: STORED });
  for (let silent = 1; silent <= 5; silent++) storing.willOnce(blackhole());
  await mailArrives(service);
  for (let silent = 1; silent <= 5; silent++) {
    await service.logged(UNSTORED, silent);
    await pass(service, undefined, 10 * MINUTE);
  }
  await onlyOnce(service);
  expect(generate.calls).toHaveLength(1);
});

serviceTest('stores a summary that D1 failed to store five times, and pays for it once', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start();
  const database = context.binding('DB');
  const storing = expectCall(database, { sql: STORED });
  for (let failed = 1; failed <= 5; failed++) storing.willOnce(fail(LOST));
  await mailArrives(service);
  for (let failed = 1; failed <= 5; failed++) {
    await asked(database, STORED, failed);
    await pass(service, undefined, 10 * MINUTE);
  }
  await onlyOnce(service);
  expect(generate.calls).toHaveLength(1);
});

serviceTest('counts no attempt when D1 stores the start of a summary and says it failed', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start();
  // The start, and then its taking back, four times.
  const database = context.binding('DB');
  const moving = expectCall(database, { sql: MOVED });
  for (let failed = 1; failed <= 4; failed++) moving.willOnce(fail(LOST, { after: callReal() })).willOnce(callReal());
  moving.willRepeatedly(callReal());
  await mailArrives(service);
  for (let failed = 1; failed <= 4; failed++) {
    await asked(database, MOVED, 2 * failed - 1);
    await pass(service, undefined, 10 * MINUTE);
  }
  await onlyOnce(service);
  expect(generate.calls).toHaveLength(1);
});

serviceTest('counts no attempt when D1 fails to say which model to ask', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start();
  const reading = /FROM model_settings/u;
  const database = context.binding('DB');
  const settings = expectCall(database, { sql: reading });
  for (let failed = 1; failed <= 4; failed++) settings.willOnce(fail(LOST));
  settings.willRepeatedly(callReal());
  await mailArrives(service);
  for (let failed = 1; failed <= 4; failed++) {
    await asked(database, reading, failed);
    await pass(service, undefined, 10 * MINUTE);
  }
  await onlyOnce(service);
  expect(generate.calls).toHaveLength(1);
});

serviceTest('an operation counts the summary that D1 stored at the second try', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start({ env: { PROCESSING_PAUSED: 'true' } });
  await mailArrives(service);
  await service.sql('DB', "UPDATE mail_events SET state = 'failed_summary', last_error_code = 'summary_failed'");
  await service.restart({});
  expectCall(context.binding('DB'), { sql: STORED }).willOnce(fail(LOST));
  const runId = '0b9f6c1e-6d0f-4a52-9c1e-2f4f0a6d7e11';
  const run = { run_id: runId, op: 'retry_stuck_events', target: null, until: null, reason: 'synthetic', via: 'agent' };
  expect(await service.call(CORE, 'ops_run_op', JSON.stringify(run))).toMatchObject({ ok: { state: 'queued' } });
  await service.logged(UNSTORED);
  await pass(service, undefined, 10 * MINUTE);
  await onlyOnce(service);
  await waitFor(async () => {
    const seen = await service.call(CORE, 'ops_get_op_run', runId);
    expect(seen).toMatchObject({ ok: { state: 'succeeded', counters: { events: 1, completed: 1 } } });
  });
  expect(generate.calls).toHaveLength(1);
});

serviceTest('stores the summary it was about to store when it died', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start();
  expectCall(context.binding('DB'), { sql: STORED }).willOnce(crash());
  await mailArrives(service);
  await service.crashed();
  await service.restart();
  await pass(service, undefined, 10 * MINUTE);
  await onlyOnce(service);
  expect(generate.calls).toHaveLength(1);
});

serviceTest('keeps a summary through an outage of D1 that is longer than its patience', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start();
  const database = context.binding('DB');
  // A failed store can also try to mark the mail failed. Keep that write in the same outage:
  // the database recovers at the start of the next store, never between the two writes.
  const outage = TRIES + 4;
  let stores = 0;
  expectCall(database, { sql: MOVED })
    .willOnce(callReal())
    .willRepeatedly(
      act(({ sql }) => {
        if (STORED.test(sql ?? '')) stores++;
        return stores > outage ? callReal() : fail(LOST);
      }),
    );
  await mailArrives(service);
  for (let failed = 1; failed <= outage; failed++) {
    await asked(database, STORED, failed);
    await pass(service, undefined, 10 * MINUTE);
  }
  await onlyOnce(service);
  expect(stores).toBe(outage + 1);
  expect(generate.calls).toHaveLength(1);
});

for (const [what, message, tries] of [
  ['rejects', 'D1_ERROR: string or blob too big: SQLITE_TOOBIG', 3],
  ['never manages to store', LOST, TRIES],
] as const)
  serviceTest(`stops at a summary that D1 ${what}, shows it and goes on with the next mail`, async (context) => {
    const generate = modelWell(context);
    neighbours(context);
    const service = await context.start();
    const database = context.binding('DB');
    const storing = expectCall(database, { sql: STORED });
    for (let failed = 1; failed <= tries; failed++) storing.willOnce(fail(message));
    await mailArrives(service);
    await asked(database, STORED);
    // The next mail waits: whatever keeps D1 from storing the first summary may cost the second one as well.
    expect(await deliver(service, 2)).toBe(204);
    for (let failed = 2; failed <= tries; failed++) {
      await pass(service, undefined, 10 * MINUTE);
      await asked(database, STORED, failed);
    }
    await becomes(service, { state: 'failed_summary', error_code: 'processing_interrupted_limit' });
    await becomes(service, { state: 'complete' }, 2);
    // One question for each mail, and none for the tries in between.
    expect(generate.calls).toHaveLength(2);
    const status = (await service.call(CORE, 'ops_status')) as { ok: { signals: { code: string }[] } };
    expect(status.ok.signals.map(({ code }) => code)).toContain('attention');
    expect(service.output).not.toMatch(/water|水费/u);
  });

serviceTest('goes on with the mail while the notes application is silent', async (context) => {
  modelWell(context);
  const { notes } = neighbours(context);
  onCall(notes).willByDefault(blackhole());
  const service = await context.start(HURRY);
  await summaryOfLastNight(service);
  expect((await report(service, 'summary')).status).toBe(200);
  await pass(service, undefined, 31 * MINUTE);
  await notes.called();
  await mailArrives(service);
  await pass(service, undefined, 10 * MINUTE);
  await summedUp(service);
});

serviceTest('sends the copy of a report once although the notes application writes for a minute', async (context) => {
  modelWell(context);
  const { notes } = neighbours(context);
  const done = reply({ document_id: '20261222000000-abcdefg', outcome: 'created' });
  // 3.5 s are 70 s of the core's own time: longer than a write usually takes, and still a write that ends well.
  onCall(notes).willByDefault(delay(3500, done));
  const service = await context.start(HURRY);
  await summaryOfLastNight(service);
  expect((await report(service, 'summary')).status).toBe(200);
  await pass(service, undefined, 31 * MINUTE);
  await notes.called();
  await service.logged(/"notes_archive":\{"outcome":"created"\}/u);
  expect(notes.calls).toHaveLength(1);
});

for (const [what, outage] of [
  ['fails', fail('synthetic R2 outage')],
  ['never answers', blackhole()],
] as const)
  serviceTest(`goes on with the mail while the backup's bucket ${what}`, async (context) => {
    modelWell(context);
    neighbours(context);
    const service = await context.start({ timeScale: 0.1 });
    // Keep the two retries in the same daily slot even at 09:58 UTC.
    await service.advanceClock(untilUtc('12:00'));
    // Establish that the empty account has no backup before R2 goes away. A fresh account must wait for that check.
    await ownerAsks(service, 'ListMailEvents');
    onCall(context.binding('BACKUPS')).willByDefault(outage);
    await mailArrives(service);
    // The mail waits for three tries of the backup, a minute apart.
    for (let tries = 1; tries < 3; tries++) {
      await service.logged(new RegExp(`"step":"\\w+","errors":${String(tries)}`, 'u'));
      await pass(service, undefined, 2 * MINUTE);
    }
    await service.logged(/"backup":\{"failed":"storage_error"/u);
    await summedUp(service);
    await unharmed(service);
  });

serviceTest('goes on with the mail after D1 did not answer what is to be done', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start(HURRY);
  const reading = /WHERE state = 'summarizing'/u;
  const database = context.binding('DB');
  expectCall(database, { sql: reading }).willOnce(blackhole());
  await mailArrives(service);
  await asked(database, reading);
  await pass(service, undefined, 10 * MINUTE);
  await onlyOnce(service);
});

serviceTest('serves a report that D1 stored without saying so, and does not write it again', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start(HURRY);
  await summaryOfLastNight(service);
  expectCall(context.binding('DB'), { sql: /INTO daily_reports/u }).willOnce(unheard);
  expect((await report(service, 'summary')).status).toBe(503);
  expect((await report(service, 'summary')).status).toBe(200);
  expect(generate.calls).toHaveLength(1);
});
