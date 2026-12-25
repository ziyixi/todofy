/** Sorting while the Model Router fails: the production bundle, its real SQLite object and R2, and a fake Gmail. */
import { ClassificationProvider } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { Code } from '@ziyixi/proto/rpc-status';
import { expect, expectCall, serviceTest } from '@ziyixi/service-test';
import { aiFaultTests, answer, failed } from '@ziyixi/service-test/ai';
import { reported } from '@ziyixi/service-test/status';
import { classify } from '../worker/ai/classify.ts';
import { mailArrives, mailbox, P2, pass, sorted, unharmed } from './gmail.ts';

aiFaultTests(classify, { says: P2, setUp: mailbox, trigger: mailArrives, pass, unharmed, done: sorted });

serviceTest('waits for the next month once the provider’s monthly cap is reached', async (context) => {
  const { generate } = context.mock('model_router', ModelService);
  expectCall(generate).willOnce(failed('MODEL_SPEND_LIMIT', Code.RESOURCE_EXHAUSTED)).willOnce(answer(classify, P2));
  const set = mailbox(context);
  const service = await context.start();
  await mailArrives(service, set, ClassificationProvider.CLAUDE);
  await service.logged(/"code":"claude_spend_limit"/);
  expect(await reported(service)).toContain('claude_spend_limit');
  const now = new Date(set.gmail.clock());
  const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  if (nextMonth - now.getTime() > 60 * 60_000) {
    await pass(service, set, 60 * 60_000);
    await unharmed(service);
    expect(generate.calls).toHaveLength(1);
  }
  await pass(service, set, nextMonth - set.gmail.clock());
  await sorted(service, set);
});
