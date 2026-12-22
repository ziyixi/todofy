/** The Router's batches, page and daily backup while it, Home or R2 fails. */
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { blackhole, callReal, crash, expect, expectCall, fail, replyHttp, serviceTest } from '@ziyixi/service-test';

const BATCH = {
  batchId: '3f8e4c1a-6f0b-4d52-9a55-0f6f2f0f7b11',
  entries: [{ id: 'one', request: { model: 'claude-haiku-5-5', input: 'Are you there?', maxOutputTokens: 1000 } }],
};
const submitted = replyHttp(
  200,
  JSON.stringify({ id: 'msgbatch_1', type: 'message_batch', processing_status: 'in_progress', request_counts: {} }),
  { 'content-type': 'application/json' },
);

serviceTest(
  'answers a repeated batch after a crash that lost the first answer, and submits it once',
  async (context) => {
    expectCall(context.mockHost('https://api.anthropic.com', 'POST', '/v1/messages/batches')).willOnce(submitted);
    const service = await context.start();
    const caller = service.client(ModelService, {
      binding: { entrypoint: 'Inference', props: { app: 'private-jobs' } },
    });
    expectCall(context.binding('DB'), { sql: /INSERT INTO batches/ }).willOnce(crash({ after: callReal() }));
    await expect(caller.createBatch(BATCH)).rejects.toThrow();
    await service.crashed();
    await service.restart();
    expect((await caller.createBatch(BATCH)).name).toBe(`batches/${BATCH.batchId}`);
  },
);

serviceTest('shows its page in time while Home is silent', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.02 });
  const page = await service.fetch('/', { signal: AbortSignal.timeout(2000) });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('</html>');
});

serviceTest('finishes the daily backup although R2 fails on the way', async ({ binding, start }) => {
  const service = await start();
  expectCall(binding('BACKUPS'), { method: 'put' }).willOnce(fail()).willRepeatedly(callReal());
  await service.cron();
  await service.advanceClock(60_000);
  await binding('BACKUPS').called(2);
});
