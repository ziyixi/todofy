/** The core while D1, R2, Storage or the notes application fails: mail is taken in, summed up once, and never lost. */
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import {
  blackhole,
  callReal,
  crash,
  expect,
  expectCall,
  fail,
  onCall,
  serviceTest,
  waitFor,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { answer } from '@ziyixi/service-test/ai';
import { mailSummary } from '../worker/ai/mail-summary.ts';
import {
  deliver,
  mailArrives,
  MINUTE,
  neighbours,
  pass,
  report,
  summaryOfLastNight,
  summedUp,
  SUMMARY,
  unharmed,
} from './core.ts';

const STORED = /INSERT INTO summaries/u;

/** The model answers every request. */
function modelWell({ mock }: ServiceTestContext) {
  const { generate } = mock('model_router', ModelService);
  onCall(generate).willByDefault(answer(mailSummary, SUMMARY));
  return generate;
}

serviceTest('refuses a mail that D1 cannot keep, so that it is delivered again', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start();
  expectCall(context.binding('DB'), { sql: /INSERT INTO mail_events/u }).willOnce(fail('D1_ERROR: synthetic outage'));
  expect(await deliver(service)).toBe(503);
  await mailArrives(service);
  await summedUp(service);
});

serviceTest('takes a mail once although the Worker died before it said so', async (context) => {
  const generate = modelWell(context);
  neighbours(context);
  const service = await context.start();
  expectCall(context.binding('DB'), { sql: /INSERT INTO mail_events/u }).willOnce(crash({ after: callReal() }));
  await deliver(service).catch(() => undefined);
  await service.crashed();
  await service.restart();
  expect(await deliver(service)).toBe(204);
  await pass(service, undefined, 10 * MINUTE);
  await summedUp(service);
  expect(generate.calls).toHaveLength(1);
});

serviceTest('sums up a mail although D1 failed to store the answer', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start();
  expectCall(context.binding('DB'), { sql: STORED }).willOnce(fail('D1_ERROR: synthetic outage'));
  await mailArrives(service);
  const database = context.binding('DB');
  await waitFor(() => expect(database.calls.some(({ input }) => STORED.test(input.sql ?? ''))).toBe(true), {
    timeout: 10_000,
  });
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

serviceTest('goes on with the mail while the backup and its second copy fail', async (context) => {
  modelWell(context);
  neighbours(context);
  onCall(context.binding('BACKUPS')).willByDefault(fail('synthetic R2 outage'));
  onCall(context.binding('BACKUP_COPIES')).willByDefault(blackhole());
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
