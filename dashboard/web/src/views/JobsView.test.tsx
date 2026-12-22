import { screen, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { DeclaredJob } from '@ziyixi/proto/dashboard/ui/v1/job_overview_wire';
import { everyText, reasonText, runsOf, standingOf, tookText } from '../lib/jobs';
import { healthy, NOW } from '../test/fixtures';
import { freezeClock, PATHS, renderApp, serve } from '../test/harness';
import { jobOverview, jobRun } from '../test/jobs-fixtures';

const now = NOW.valueOf();
const HOUR = 3_600_000;

function declared(id: string): DeclaredJob {
  const found = jobOverview(now).jobs?.find((job) => job.id === id);
  if (found === undefined) throw new Error(`no synthetic job ${id}`);
  return found;
}

/** The Home backup's job with other runs. */
function withRuns(runs: NonNullable<DeclaredJob['job']>['recent_runs'], late = false): DeclaredJob {
  const home = declared('home-backup');
  return { ...home, job: { name: 'jobs/home-backup', late, recent_runs: runs } };
}

describe('a job in words', () => {
  it('reads each run by how it ended, oldest first, and leaves out a time before the job was there', () => {
    const run = (hours: number, patch = {}) => jobRun('home-backup', now - hours * HOUR, 5000, patch);
    const tried = { state: 'running', attempt_count: 1, end_time: undefined } as const;
    const runs = runsOf(
      withRuns([
        run(1, { state: 'queued', attempt_count: 0, end_time: undefined }),
        run(2, tried),
        run(3, { ...tried, error: { reason: 'storage_unavailable', retryable: true } }),
        run(4, { state: 'failed', error: { reason: 'job_timeout', retryable: false } }),
        run(5, { attempt_count: 2 }),
        run(6),
        run(7, { state: 'failed', attempt_count: 0, error: { reason: 'job_first_seen', retryable: false } }),
      ]),
    );
    expect(runs.map((each) => each.kind)).toEqual(['ok', 'retried', 'failed', 'waiting', 'running', 'due']);
    expect(runs.map((each) => each.took)).toEqual([5000, 5000, 5000, null, null, null]);
    expect(runs[3]?.reason).toBe('storage_unavailable');
  });

  it('stands by whether it is late first, then by its newest run', () => {
    const run = (patch = {}) => jobRun('home-backup', now - HOUR, 5000, patch);
    const open = { state: 'running', end_time: undefined } as const;
    const error = { reason: 'internal', retryable: true };
    const label = (job: DeclaredJob) => standingOf(job).label;
    expect(label(declared('store-backup'))).toBe('看不到记录');
    expect(label(withRuns([run()], true))).toBe('晚了');
    expect(label(withRuns([]))).toBe('还没跑过');
    expect(label(withRuns([run({ ...open, error })]))).toBe('等着再试');
    expect(label(withRuns([run({ state: 'failed', error })]))).toBe('上次没做成');
    expect(label(withRuns([run(open)]))).toBe('在做');
    expect(label(withRuns([run()]))).toBe('正常');
  });

  it("tells a daily time in the browser's clock (Shanghai in the tests), one by the hour by its minute", () => {
    const home = declared('home-backup');
    expect(everyText(home)).toBe('每天 13:47');
    expect(everyText({ ...home, schedule: '47 5,21 * * *' })).toBe('每天 05:47、13:47');
    expect(everyText({ ...home, schedule: '17 * * * *' })).toBe('每小时第 17 分');
    expect(everyText({ ...home, schedule: '15 */2 * * *' })).toBe('每 2 小时第 15 分');
    expect(everyText({ ...home, schedule: '40 18 5,20 * *' })).toBe('每月 5、20 日 18:40（Etc/UTC）');
    expect(everyText(declared('store-backup'))).toBe('每天 11:35（Etc/UTC）');
    expect(everyText({ ...home, schedule: '0 6 * * 1' })).toBe('0 6 * * 1（Etc/UTC）');
    expect(everyText({ ...home, schedule: '0 9-17 * * *' })).toBe('0 9-17 * * *（Etc/UTC）');
  });

  it("puts a failure into words, and keeps a job's own code beside them", () => {
    expect(reasonText('job_too_late')).toBe('过了时限还没做成');
    expect(reasonText('storage_unavailable')).toBe('对方没有回应（storage_unavailable）');
    expect(reasonText('model_unusable')).toBe('对方拒绝了调用（model_unusable）');
    expect(reasonText('chain_broken')).toBe('chain_broken');
  });

  it('says how long in the unit that fits', () => {
    expect([400, 4000, 7 * 60_000, 1.5 * HOUR].map(tookText)).toEqual(['不到 1 秒', '4 秒', '7 分钟', '1.5 小时']);
  });
});

const facts = () => document.querySelector('.pc-facts') as HTMLElement;
const openJob = async (user: UserEvent, title: string) => {
  const chart = await screen.findByRole('region', { name: '最近 7 天跑得怎样' });
  await user.click((await within(chart).findAllByRole('button', { name: new RegExp(`^${title}`) }))[0] as HTMLElement);
  return screen.findByRole('dialog', { name: title });
};

describe('后台任务', () => {
  it('names the late jobs and those without a record, and opens one with its last runs', async () => {
    freezeClock();
    const user = userEvent.setup();
    const calls = serve(healthy());
    renderApp('#/jobs');
    expect(await screen.findByRole('heading', { level: 1, name: '后台任务' })).toBeInTheDocument();
    expect(facts()).toHaveTextContent('任务 5 个');
    expect(facts()).toHaveTextContent('晚了 监视备份');
    expect(facts()).toHaveTextContent('看不到记录 整库备份');
    const troubles = screen.getByRole('region', { name: '不顺利的几次' });
    expect(troubles).toHaveTextContent('没做成，试了 5 次，过了时限还没做成');
    expect(troubles).toHaveTextContent('重试后做完，试了 2 次');

    const mail = await openJob(user, '收件备份');
    expect(mail).toHaveTextContent('每天 12:17');
    expect(mail).toHaveTextContent('到点后 20 小时');
    expect(mail).toHaveTextContent('9/29 12:17做完，用了 7 分钟');
    expect(within(mail).getByRole('link', { name: /的应用页 →$/ })).toHaveAttribute('href', '#/apps/mail-hero');
    expect(calls.filter((call) => call.path === PATHS.jobOverview)).toHaveLength(1);
  });

  it('says plainly that a job has no record', async () => {
    freezeClock();
    const user = userEvent.setup();
    serve(healthy());
    renderApp('#/jobs');
    const silent = await openJob(user, '整库备份');
    expect(silent).toHaveTextContent('这个应用还没有把任务的记录报给这里');
    expect(silent).toHaveTextContent('每天 11:35（Etc/UTC）');
  });

  it('says when the records could not be read', async () => {
    freezeClock();
    serve({ ...healthy(), jobs: null });
    renderApp('#/jobs');
    expect(await screen.findByText(/后台任务的记录这次没有读到/)).toBeInTheDocument();
  });
});
