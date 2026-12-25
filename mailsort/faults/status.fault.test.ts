/** What Mailsort tells Home of itself: each error raised by what causes it, and gone with it. */
import { create } from '@ziyixi/proto/protobuf';
import { ClassificationPromptSchema } from '@ziyixi/proto/mailsort/ui/v2/prompt_pb';
import { MailsortUiService } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { Code } from '@ziyixi/proto/rpc-status';
import {
  expect,
  expectCall,
  onCall,
  reply,
  replyHttp,
  serviceTest,
  waitFor,
  type RunningService,
} from '@ziyixi/service-test';
import { answer, failed, quotaUsedUp } from '@ziyixi/service-test/ai';
import { causes, reported } from '@ziyixi/service-test/status';
import { classify } from '../worker/ai/classify.ts';
import { mailArrives, mailbox, P2, pass, readyMailbox, sorted } from './gmail.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const tells = (service: RunningService, code: string): Promise<void> =>
  waitFor(async () => expect(await reported(service)).toContain(code), { timeout: 10_000 });

const unset = () => failed('MODEL_NOT_CONFIGURED', Code.FAILED_PRECONDITION);
const refused = () => failed('MODEL_AUTH', Code.FAILED_PRECONDITION);
const away = () => failed('MODEL_UNAVAILABLE', Code.UNAVAILABLE);
const MODEL = 'synthetic-model';

for (const [provider, says] of Object.entries({
  anthropic: { claude_not_configured: unset, claude_auth: refused, claude_unavailable: away },
  codex: { codex_not_configured: unset, codex_auth: refused, codex_unavailable: away, codex_quota: quotaUsedUp },
  openai: { openai_not_configured: unset, openai_auth: refused, openai_unavailable: away },
  google: { google_not_configured: unset, google_auth: refused, google_unavailable: away },
}))
  serviceTest(`says why ${provider} does not answer, until it does`, async (context) => {
    const failures = Object.entries(says);
    const { generate, listModels } = context.mock('model_router', ModelService);
    onCall(listModels).willByDefault(reply({ models: [{ id: MODEL, provider, kind: 'text', configured: true }] }));
    const asked = expectCall(generate);
    for (const [, failure] of failures) asked.willOnce(failure());
    asked.willRepeatedly(answer(classify, P2));
    const set = mailbox(context);
    const service = await context.start();
    await mailArrives(service, set, { model: MODEL });
    for (const [code] of failures) {
      await tells(service, code);
      await pass(service, set, HOUR + 5 * MINUTE);
    }
    await sorted(service, set);
    expect(await reported(service)).not.toContain(failures.at(-1)?.[0]);
  });

serviceTest('says that it reads no mail while Gmail is down, or once its login is gone', async (context) => {
  const set = mailbox(context);
  onCall(context.mock('model_router', ModelService).generate).willByDefault(answer(classify, P2));
  const service = await context.start();
  await mailArrives(service, set);
  await sorted(service, set);
  expect(await reported(service)).not.toContain('sync_stale');
  onCall(context.mockHost('https://gmail.googleapis.com', 'GET', '/*')).willByDefault(replyHttp(503, '{}'));
  await pass(service, set, 4 * HOUR);
  await tells(service, 'sync_stale');
  // The clock alone makes it stale; the reason is there once a pass has asked Gmail.
  await waitFor(async () => expect(await causes(service, 'sync_stale')).toEqual(['history_503']), { timeout: 10_000 });
  await service.restart({ env: { GMAIL_REFRESH_TOKEN: '' } });
  expect(await reported(service)).toContain('gmail_not_configured');
});

serviceTest('says for a week that the prompt is another one', async (context) => {
  const set = mailbox(context);
  const service = await context.start();
  await readyMailbox(service);
  const owner = service.client(MailsortUiService);
  const { etag } = await owner.getClassificationPrompt({ name: 'classificationPrompt' });
  expect(await reported(service)).not.toContain('prompt_changed');
  await owner.updateClassificationPrompt({
    classificationPrompt: create(ClassificationPromptSchema, {
      name: 'classificationPrompt',
      personalRules: 'Synthetic rule.',
      etag,
    }),
    updateMask: { paths: ['personal_rules'] },
    requestId: crypto.randomUUID(),
  });
  expect(await reported(service)).toContain('prompt_changed');
  await pass(service, set, 7 * DAY + HOUR);
  expect(await reported(service)).not.toContain('prompt_changed');
});
