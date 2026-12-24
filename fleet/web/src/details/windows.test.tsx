/** The windows as the page opens them: what they say of an old report, of one day of a job, and before the answer is there. */
import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { client } from '../api.ts';
import { time } from '../format.ts';
import { dayKey } from '../links.ts';
import { INVENTORY, JOB_RUNS } from '../test/nodes.ts';
import { enter, leave, mock, OLD_STATUS, REPORT, show, STATUS } from '../test/page.tsx';

beforeEach(enter);
afterEach(leave);

const dialog = () => screen.findByRole('dialog');
const states = (box: HTMLElement) =>
  [...box.querySelectorAll<HTMLElement>('.pc-state')].map((mark) => mark.dataset['state']);
const texts = (box: Element, selector: string) => [...box.querySelectorAll(selector)].map((node) => node.textContent);

describe('a window over an old report', () => {
  const WINDOWS = ['host', 'services', 'tunnel', 'jobs', 'backups', 'releases', 'app/newsletter'];
  it.each(WINDOWS)('%s says from when it is, and nothing of now', async (name) => {
    mock({ status: OLD_STATUS });
    show(`#/${name}`);
    const box = await dialog();
    expect(within(box).getByText(/最近一次上报在 4 小时前：下面是当时的样子/)).toBeVisible();
    await vi.waitFor(() => expect(states(box).length).toBeGreaterThan(0));
    expect(new Set(states(box))).toEqual(new Set(['unknown']));
  });
  it('is not taken for one over a new report', async () => {
    mock();
    show('#/services');
    const box = await dialog();
    expect(within(box).queryByText(/最近一次上报/)).toBeNull();
    expect(states(box)).toContain('ok');
  });
});

it('the window of the services says how the cluster is, and what the report could not read', async () => {
  const inventory = { state: 'unavailable', workloads: [], jobs: [] };
  mock({
    status: { ...STATUS, report: { ...REPORT, cluster: { state: 'unavailable' }, workload_inventory: inventory } },
  });
  show('#/services');
  const box = await dialog();
  expect(box).toHaveTextContent('集群连不上。这次上报里没有读到清单。');
  expect(within(box).queryByRole('heading', { name: '有没有就绪' })).toBeNull();
});

describe('the days of the jobs', () => {
  const [failed] = JOB_RUNS;
  const at = Date.parse(failed.schedule_time);

  it('keep each job’s own word beside its app, however narrow the page is', async () => {
    mock();
    show('#/jobs');
    const box = await dialog();
    await vi.waitFor(() => expect(texts(box, '.pc-chart-name')).toEqual(['备份', '每日运行']));
    expect(texts(box, '.pc-chart-group')).toEqual(['Newsletter 引擎']);
  });

  it('open one day: its runs, and why one failed, though newer runs went well', async () => {
    const newer = Array.from({ length: 14 }, (_, index) => {
      const start = at + (30 + index) * 3_600_000;
      return {
        name: `jobs/newsletter-daily/runs/${String(start / 1000)}`,
        schedule_time: new Date(start).toISOString(),
        end_time: new Date(start + 60_000).toISOString(),
        state: 'succeeded',
      };
    });
    vi.setSystemTime(at + 48 * 3_600_000);
    mock({ runs: [...newer.toReversed(), ...JOB_RUNS] });
    const user = show('#/jobs');
    const cell = await screen.findByRole('button', { name: /^Newsletter 引擎 · 每日运行 .*失败$/ });
    await user.click(cell);
    expect(window.location.hash).toBe(`#/job/newsletter-daily/${dayKey(at)}`);
    const box = await screen.findByRole('dialog', { name: /^Newsletter 引擎 · 每日运行 · \d+\/\d+$/ });
    expect(await within(box).findByText(/超出内存上限被终止/)).toBeVisible();
    expect(box).toHaveTextContent('用了 12 分');
    await user.click(within(box).getByRole('button', { name: '看最近几次' }));
    expect(window.location.hash).toBe('#/job/newsletter-daily');
    expect(await screen.findByText(/最近 14 次用了多久/)).toBeVisible();
    expect(screen.queryByText(/超出内存上限被终止/)).toBeNull();
  });

  it('tell of a job with its own record when it last worked, not when it last looked', async () => {
    const jobs = INVENTORY.jobs.map((job) =>
      job.workload_key === 'newsletter-backup'
        ? {
            ...job,
            last_schedule_time: '2026-10-02T23:35:00Z',
            last_success_time: '2026-10-02T23:35:04Z',
            job: {
              name: 'jobs/newsletter-backup',
              late: false,
              recent_runs: [
                {
                  name: 'operations/newsletter-backup-20261002t0900',
                  state: 'succeeded',
                  create_time: '2026-10-02T09:00:00Z',
                  start_time: '2026-10-02T09:00:01Z',
                  end_time: '2026-10-02T09:04:00Z',
                },
              ],
            },
          }
        : job,
    );
    mock({ status: { ...STATUS, report: { ...REPORT, workload_inventory: { ...INVENTORY, jobs } } } });
    const user = show('#/backups');
    const box = await dialog();
    const list = await within(box).findByRole('list', { name: '上次跑得怎么样' });
    expect(list).toHaveTextContent('15 小时前成功');
    await user.click(within(list).getByRole('button', { name: /备份$/ }));
    expect(
      within(await dialog())
        .getByText('最近一次成功')
        .closest('li'),
    ).toHaveTextContent(time('2026-10-02T09:04:00Z'));
  });

  it('say why a run that is tried again did not end yet', async () => {
    const open = {
      name: 'jobs/newsletter-backup/runs/1791018000',
      schedule_time: '2026-10-02T21:00:00Z',
      state: 'running',
      failure: 'job_timeout',
    };
    mock({ runs: [open, ...JOB_RUNS] });
    show('#/job/newsletter-backup');
    const box = await dialog();
    await vi.waitFor(() =>
      expect(box).toHaveTextContent(
        `${time(open.schedule_time)} 的这一次还没做成（超过一次能用的时间），之后会接着试。`,
      ),
    );
    expect(box).not.toHaveTextContent('正在跑');
  });

  it('say of a late job why its last run was not done, not how its last look exited', async () => {
    const [first] = INVENTORY.jobs;
    const late = {
      ...first,
      workload_key: 'newsletter-backup',
      state: 'degraded',
      last_failure: 'error',
      last_exit_code: 1,
      job: {
        name: 'jobs/newsletter-backup',
        late: true,
        recent_runs: [
          { state: 'queued', create_time: '2026-10-03T00:00:00Z' },
          { state: 'failed', create_time: '2026-10-02T09:00:00Z', error: { reason: 'job_too_late' } },
        ],
      },
    };
    mock({ status: { ...STATUS, report: { ...REPORT, workload_inventory: { ...INVENTORY, jobs: [late] } } } });
    show('#/backups');
    const list = await within(await dialog()).findByRole('list', { name: '上次跑得怎么样' });
    expect(list).toHaveTextContent('过了时限还没做成');
    expect(list).not.toHaveTextContent('退出码');
  });

  it('say that a job gave up on a run instead of how long it took', async () => {
    const lost = {
      name: 'jobs/newsletter-backup/runs/1790931600',
      schedule_time: '2026-10-02T09:00:00Z',
      state: 'failed',
      failure: 'job_too_late',
    };
    const good = {
      name: 'jobs/newsletter-backup/runs/1790845200',
      schedule_time: '2026-10-01T09:00:00Z',
      state: 'succeeded',
      end_time: '2026-10-01T09:04:00Z',
    };
    mock({ runs: [lost, good] });
    show('#/job/newsletter-backup');
    const box = await dialog();
    await vi.waitFor(() =>
      expect(box).toHaveTextContent(`${time(lost.schedule_time)} 的这一次放弃了（过了时限还没做成）。`),
    );
    expect(box).not.toHaveTextContent('没有看到它怎么结束');
    expect(within(box).getByText('一般用时').closest('li')).toHaveTextContent('4 分');
    const [, column] = within(box).getAllByRole('img');
    expect(column).toHaveAccessibleName(`10/2，${time(lost.schedule_time)} 开始，放弃了`);
  });

  it('leave out the observer, whose every run is a report, and its window says so', async () => {
    const observer = {
      ...INVENTORY.jobs[0],
      workload_key: 'platform-observer',
      app: 'platform',
      last_schedule_time: '2026-10-03T00:05:00Z',
      last_success_time: '2026-10-03T00:05:03Z',
    };
    const inventory = { ...INVENTORY, jobs: [...INVENTORY.jobs, observer] };
    mock({ status: { ...STATUS, report: { ...REPORT, workload_inventory: inventory } } });
    const user = show('#/jobs');
    const box = await dialog();
    await vi.waitFor(() => expect(texts(box, '.pc-chart-name')).toEqual(['备份', '每日运行']));
    await user.click(within(box).getByRole('button', { name: '平台运行时 · 上报' }));
    const own = await screen.findByRole('dialog', { name: /上报$/ });
    expect(own).toHaveTextContent('它跑一次就上报一次，不另外记录。最近一次上报：刚刚。');
    expect(own).not.toHaveTextContent('还没有运行记录');
  });

  it('say of a day without runs that nothing was recorded', async () => {
    mock();
    show('#/job/newsletter-daily/2026-10-03');
    expect(await screen.findByText('10/3 没有运行记录。')).toBeVisible();
  });
});

describe('a window whose answer is not there yet', () => {
  it.each(['jobs', 'backups', 'job/newsletter-daily', 'job/newsletter-daily/2026-10-02'])(
    '%s says that it is reading, not that nothing ever ran',
    async (name) => {
      mock();
      vi.spyOn(client, 'listJobRuns').mockReturnValue(new Promise(() => undefined));
      show(`#/${name}`);
      const box = await dialog();
      expect(box).toHaveTextContent('正在读取运行记录…');
      expect(box).not.toHaveTextContent(/没有运行记录/);
    },
  );
});

describe('the amounts through the tunnels', () => {
  it('say which part of a day’s column came in and which went out', async () => {
    mock();
    show('#/tunnel');
    const box = await dialog();
    const heading = await within(box).findByRole('heading', { name: '最近 30 天每天的流量' });
    expect(texts(heading.nextElementSibling ?? heading, 'li')).toEqual(['收', '发']);
  });
});
