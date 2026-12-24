import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { DeclaredJob } from '@ziyixi/proto/dashboard/ui/v1/job_overview_wire';
import { everyText, keptSince, reasonText, recordsReadAt, runsOf, standingOf, tookText } from '../lib/jobs';
import { healthy, NOW } from '../test/fixtures';
import { freezeClock, instead, onlyOnce, PATHS, renderApp, serve, shellRead } from '../test/harness';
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

  it('knows from when a record is whole: a full one may have lost what ran before', () => {
    const runs = Array.from({ length: 8 }, (_, back) => jobRun('home-backup', now - back * HOUR, 5000));
    expect(keptSince(withRuns(runs))).toBe(now - 7 * HOUR);
    // Fewer than it may hold, or the time before the job was there among them: nothing is gone.
    expect(keptSince(withRuns(runs.slice(1)))).toBeNull();
    const first = jobRun('home-backup', now - 8 * HOUR, 0, { error: { reason: 'job_first_seen', retryable: false } });
    expect(keptSince(withRuns([...runs.slice(1), first]))).toBeNull();
    expect(keptSince(declared('store-backup'))).toBeNull();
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
    // Mail Hero's snapshot after its second try: its slot is still open, and no try follows.
    expect(label(withRuns([run({ ...open, attempt_count: 2, error: { ...error, retryable: false } })]))).toBe(
      '上次没做成',
    );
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
    expect(facts()).toHaveTextContent('晚了 网页监视备份');
    expect(facts()).toHaveTextContent('看不到记录 整库备份');
    const troubles = screen.getByRole('region', { name: '不顺利的几次' });
    expect(troubles).toHaveTextContent('没做成，试了 5 次，过了时限还没做成');
    expect(troubles).toHaveTextContent('重试后做完，试了 2 次');

    const mail = await openJob(user, '邮件 › 收件的快照备份');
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
    expect(await screen.findByRole('alert')).toHaveTextContent('读不到后台任务的记录：读取失败');
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('says in the header how old the records are, by the newest status that held one, not by when Home was read', async () => {
    freezeClock();
    const base = jobOverview(now);
    const at = (hours: number) => new Date(now - hours * HOUR).toISOString();
    // Home reads its own record with every answer.
    const jobs = (base.jobs ?? []).map((job) =>
      job.read_time === undefined ? job : { ...job, read_time: job.entry === 'home' ? at(0) : at(3) },
    );
    expect(recordsReadAt(jobs, 'home')).toBe(at(3));
    expect(recordsReadAt([declared('home-backup')], 'home')).toBeNull();
    serve({ ...healthy(), jobs: { ...base, jobs } });
    renderApp('#/jobs');
    await waitFor(() => expect(facts()).toHaveTextContent('任务 5 个'));
    expect(screen.getByRole('button', { name: '刷新' })).toHaveAccessibleDescription(/^数据 ?3小时前/);
  });

  it('says that the records could not be read again, and keeps what it has', async () => {
    freezeClock();
    const base = healthy();
    serve({ ...base, home: { ...base.home, refresh: { ...base.home.refresh, next_refresh_at: NOW.toISOString() } } });
    instead(
      PATHS.jobOverview,
      onlyOnce(() => jobOverview(now)),
    );
    renderApp('#/jobs');
    await waitFor(() => expect(facts()).toHaveTextContent('任务 5 个'));
    await userEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText(/自动更新失败：读取失败/)).toHaveTextContent('下面显示的是 刚刚 的数据。');
    expect(facts()).toHaveTextContent('任务 5 个');
  });

  it('says from when on an hourly job has a record, so that the days before do not read as not run', async () => {
    freezeClock();
    const hourly = Array.from({ length: 8 }, (_, back) => jobRun('home-backup', now - back * HOUR, 5000));
    serve({ ...healthy(), jobs: { name: 'jobOverview', jobs: [withRuns(hourly), declared('mail-backup')] } });
    renderApp('#/jobs');
    const chart = await screen.findByRole('region', { name: '最近 7 天跑得怎样' });
    // 17:00Z less seven hours is 18:00 in Shanghai.
    expect(
      within(chart).getByRole('button', { name: /^个人控制台备份，9\/29 18:00.*这以前的没有保留，只留最近 8 次/ }),
    ).toBeInTheDocument();
    // The daily job's eight runs fill the seven days.
    expect(within(chart).getAllByRole('button', { name: /没有保留/ })).toHaveLength(1);
    expect(chart).toHaveTextContent('更早的没有保留');
    expect(screen.getByRole('region', { name: '不顺利的几次' })).toHaveTextContent('每个任务只留最近 8 次');
  });

  it('draws the runs again only when the records are read again, not with the clock', async () => {
    freezeClock();
    const timers = vi.spyOn(window, 'setInterval');
    serve(healthy());
    renderApp('#/jobs');
    const chart = await screen.findByRole('region', { name: '最近 7 天跑得怎样' });
    const drawn = await waitFor(() => {
      const svg = chart.querySelector('svg');
      if (svg === null) throw new Error('no chart yet');
      return svg;
    });
    await shellRead();
    const age = () => document.getElementById('refresh-note')?.textContent;
    const before = age();
    // The page's clock, which goes on every 15 seconds.
    const tick = timers.mock.calls.find(([, every]) => every === 15_000)?.[0] as () => void;
    timers.mockRestore();
    vi.setSystemTime(now + 5 * 60_000);
    act(tick);
    expect(age()).not.toBe(before);
    expect(chart.querySelector('svg')).toBe(drawn);
  });
});
