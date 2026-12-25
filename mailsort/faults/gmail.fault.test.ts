/** Sorting while Google fails: nothing is lost, and a mail gets its label once Google is back. */
import { MailsortUiService } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { Mode, ServiceStatus_AuthState, SettingsSchema } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { create } from '@ziyixi/proto/protobuf';
import {
  blackhole,
  crash,
  delay,
  expect,
  expectCall,
  onCall,
  reply,
  replyHttp,
  resetConnection,
  serviceTest,
  waitFor,
  type Action,
} from '@ziyixi/service-test';
import { answer } from '@ziyixi/service-test/ai';
import { reported } from '@ziyixi/service-test/status';
import { classify } from '../worker/ai/classify.ts';
import { GMAIL, mailArrives, mailbox, P2, pass, readyMailbox, sorted, unharmed } from './gmail.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SAYS_P2 = answer(classify, P2);

for (const [what, failure] of [
  ['answers 503', replyHttp(503, '{}')],
  ['never answers', blackhole()],
  ['drops the connection', resetConnection()],
] as [string, Action][])
  serviceTest(`labels the mail later when Gmail ${what}`, async (context) => {
    expectCall(context.mock('model_router', ModelService).generate).willOnce(SAYS_P2);
    const set = mailbox(context);
    expectCall(set.modify)
      .willOnce(failure)
      .willOnce(set.modify.fallback as Action);
    const service = await context.start({ timeScale: 0.05 });
    await mailArrives(service, set);
    await set.modify.called();
    await unharmed(service);
    await service.logged(/"code":"gmail_stopped"/);
    await pass(service, set, HOUR + 5 * MINUTE);
    await sorted(service, set);
  });

serviceTest('labels the mail once although the Worker died before Gmail’s answer', async (context) => {
  expectCall(context.mock('model_router', ModelService).generate).willOnce(SAYS_P2);
  const set = mailbox(context);
  expectCall(set.modify).willOnce(crash({ after: set.modify.fallback as Action }));
  const service = await context.start();
  await mailArrives(service, set).catch(() => undefined);
  await service.crashed();
  await service.restart();
  await unharmed(service);
  await pass(service, set, HOUR + 5 * MINUTE);
  await sorted(service, set);
});

serviceTest('stops asking Google once it has refused the grant three times', async (context) => {
  const { generate, listModels } = context.mock('model_router', ModelService);
  expectCall(generate).willOnce(SAYS_P2);
  onCall(listModels).willByDefault(reply({}));
  const set = mailbox(context);
  const service = await context.start();
  await mailArrives(service, set);
  await sorted(service, set);
  const tokens = () => set.gmail.calls.filter(({ url }) => url.endsWith('/token')).length;
  const granted = tokens();
  set.gmail.grants.clear();
  for (let refused = 1; refused <= 3; refused++) {
    await pass(service, set, 2 * HOUR);
    // The day's backup may come first: the pass waits for it.
    await waitFor(() => expect(tokens()).toBe(granted + refused), { timeout: 10_000 });
  }
  const asked = set.gmail.calls.length;
  await pass(service, set, 2 * HOUR);
  await unharmed(service);
  expect(set.gmail.calls).toHaveLength(asked);
  const { authState } = await service.client(MailsortUiService).getServiceStatus({ name: 'serviceStatus' });
  expect(authState).toBe(ServiceStatus_AuthState.FAILED);
  expect(await reported(service)).toContain('gmail_auth_failed');
});

serviceTest('goes on under a new mode at once although it came while a pass was at work', async (context) => {
  mailbox(context);
  const read = context.mockHost(GMAIL, 'GET', '/*');
  const service = await context.start();
  await readyMailbox(service);
  const owner = service.client(MailsortUiService);
  await owner.initializePriorities({ requestId: crypto.randomUUID() });
  // The pass this asks for has read the mode when it waits for Gmail; its own next time is minutes away.
  const asked = read.calls.length;
  expectCall(read).willOnce(delay(2000, read.fallback as Action));
  await read.called(asked + 1);
  await owner.updateSettings({
    settings: create(SettingsSchema, { name: 'settings', mode: Mode.LIVE }),
    updateMask: { paths: ['mode'] },
    requestId: crypto.randomUUID(),
  });
  await service.logged(/"event":"alarm","mode":"shadow".*"code":"ok"/u);
  await service.logged(/"event":"alarm","mode":"live"/u);
});
