/** The core while D1, R2, Storage or the notes application fails: mail is taken in, summed up once, and never lost. */
import {
  blackhole,
  callReal,
  crash,
  delay,
  expect,
  expectCall,
  fail,
  onCall,
  serviceTest,
  waitFor,
  type BindingMock,
  type RunningService,
} from '@ziyixi/service-test';
import {
  deliver,
  mailArrives,
  MINUTE,
  modelWell,
  neighbours,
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
/** The core waits 30 s for D1, here 2.5 s. */
const HURRY = { timeScale: 0.05 };

async function asked(database: BindingMock, sql: RegExp): Promise<void> {
  await waitFor(() => expect(database.calls.some(({ input }) => sql.test(input.sql ?? ''))).toBe(true), {
    timeout: 10_000,
  });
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

for (const [what, sql] of [
  ['began', MOVED],
  ['stored', STORED],
] as const)
  serviceTest(`sums up a mail once although D1 never said that it ${what} the summary`, async (context) => {
    const generate = modelWell(context);
    neighbours(context);
    const service = await context.start(HURRY);
    expectCall(context.binding('DB'), { sql }).willOnce(unheard);
    await mailArrives(service);
    await service.logged(UNCONFIRMED);
    await pass(service, undefined, 10 * MINUTE);
    await onlyOnce(service);
    // Began: the model was asked after the retry. Stored: the summary was there, and the model is not asked again.
    expect(generate.calls).toHaveLength(1);
  });

serviceTest('ends with one summary although D1 stores the first one late', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start(HURRY);
  expectCall(context.binding('DB'), { sql: STORED }).willOnce(delay(3500, callReal()));
  await mailArrives(service);
  await service.logged(UNCONFIRMED);
  await pass(service, undefined, 10 * MINUTE);
  await onlyOnce(service);
});

serviceTest('gives up on no mail although D1 stays silent five times', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start(HURRY);
  const storing = expectCall(context.binding('DB'), { sql: STORED });
  for (let silent = 1; silent <= 5; silent++) storing.willOnce(blackhole());
  await mailArrives(service);
  for (let silent = 1; silent <= 5; silent++) {
    await service.logged(UNCONFIRMED, silent);
    await pass(service, undefined, 10 * MINUTE);
  }
  await onlyOnce(service);
});

serviceTest('sums up a mail although D1 failed to store the answer', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start();
  expectCall(context.binding('DB'), { sql: STORED }).willOnce(fail('D1_ERROR: synthetic outage'));
  await mailArrives(service);
  await asked(context.binding('DB'), STORED);
  await pass(service, undefined, 10 * MINUTE);
  await summedUp(service);
});

serviceTest('goes on with the mail while the notes application is silent', async (context) => {
  modelWell(context);
  const { notes } = neighbours(context);
  onCall(notes).willByDefault(blackhole());
  const service = await context.start({ timeScale: 0.1 });
  await summaryOfLastNight(service);
  expect((await report(service, 'summary')).status).toBe(200);
  await pass(service, undefined, 31 * MINUTE);
  await notes.called();
  await mailArrives(service);
  await pass(service, undefined, 10 * MINUTE);
  await summedUp(service);
});

for (const [what, outage] of [
  ['fails', fail('synthetic R2 outage')],
  ['never answers', blackhole()],
] as const)
  serviceTest(`goes on with the mail while the backup's bucket ${what}`, async (context) => {
    modelWell(context);
    neighbours(context);
    onCall(context.binding('BACKUPS')).willByDefault(outage);
    const service = await context.start({ timeScale: 0.1 });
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
