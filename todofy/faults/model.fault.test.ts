/** Summaries and reports while the Model Router fails: the production bundle, its real SQLite object, D1 and R2. */
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { expect, expectCall, onCall, serviceTest, waitFor, type RunningService } from '@ziyixi/service-test';
import { aiFaultTests, answer, badAnswer, quotaUsedUp } from '@ziyixi/service-test/ai';
import { dailyPicks } from '../worker/ai/daily-picks.ts';
import { dailySummary } from '../worker/ai/daily-summary.ts';
import { mailSummary } from '../worker/ai/mail-summary.ts';
import {
  becomes,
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

const PICKS = [
  {
    rank: 1,
    kind: 'todo' as const,
    title: '缴纳水费',
    label: '水费',
    reason: '邮件要求周五前缴纳。',
    day: '',
    time: '',
    mails: [1],
  },
];

aiFaultTests(mailSummary, {
  says: SUMMARY,
  setUp: neighbours,
  trigger: mailArrives,
  pass,
  unharmed,
  done: summedUp,
});

/** The newsletter asks for a report until it gets one. */
const asked = (kind: 'summary' | 'recommendation') => ({
  setUp: neighbours,
  trigger: async (service: RunningService) => {
    await summaryOfLastNight(service);
    await report(service, kind);
  },
  pass,
  unharmed,
  done: async (service: RunningService) => {
    const { status, body } = await report(service, kind);
    expect(status).toBe(200);
    expect(body).toContain('水费');
  },
});
aiFaultTests(dailySummary, { says: `Urgent\n一、${SUMMARY}`, ...asked('summary') });
aiFaultTests(dailyPicks, { says: PICKS, ...asked('recommendation') });

serviceTest('keeps a mail and asks again, ever later, while no model answers', async (context) => {
  const { generate } = context.mock('model_router', ModelService);
  onCall(generate).willByDefault(quotaUsedUp());
  const set = neighbours(context);
  const service = await context.start();
  await mailArrives(service);
  await becomes(service, { state: 'pending', error_code: 'llm_quota' });
  // The chosen model and its backup were asked; the Router said to wait an hour.
  await pass(service, set, 30 * MINUTE);
  await unharmed(service);
  expect(generate.calls).toHaveLength(2);
  expectCall(generate).willOnce(answer(mailSummary, SUMMARY));
  await pass(service, set, 35 * MINUTE);
  await summedUp(service);
});

serviceTest('makes both reports of the morning although the model fails at first', async (context) => {
  const { generate } = context.mock('model_router', ModelService);
  const set = neighbours(context);
  onCall(generate).willByDefault(badAnswer());
  const service = await context.start({ env: { REPORT_PRECOMPUTE_UTC: '12:45' } });
  // At 12:47 the next such morning is almost a day away, and what came in by now would be too old for it.
  const morning = untilUtc(12, 46);
  await summaryOfLastNight(service, Date.now() + morning);
  await pass(service, set, morning);
  await service.logged(/"report":"summary"/u);
  await unharmed(service);
  expectCall(generate, { outputSchemaJson: '' }).willOnce(answer(dailySummary, `Urgent\n一、${SUMMARY}`));
  expectCall(generate, { outputSchemaJson: /items/u }).willOnce(answer(dailyPicks, PICKS));
  // It asks again every ten minutes, and copies the finished reports to the notes.
  await waitFor(
    async () => {
      await pass(service, set, 11 * MINUTE);
      expect(set.notes.calls.length).toBeGreaterThan(0);
    },
    { timeout: 20_000, interval: 1000 },
  );
  await service.logged(/"notes_archive":\{"outcome":"created"\}/u);
  for (const kind of ['summary', 'recommendation'] as const) expect((await report(service, kind)).status).toBe(200);
});

/** Milliseconds until this time of the day. */
function untilUtc(hours: number, minutes: number): number {
  const now = new Date();
  const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hours, minutes);
  return at > now.getTime() ? at - now.getTime() : at + 24 * 60 * MINUTE - now.getTime();
}
