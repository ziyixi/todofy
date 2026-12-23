/** The windows as the page opens them: what they say of an old report, of one day of a job, and before the answer is there. */
import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { client } from '../api.ts';
import { dayKey } from '../links.ts';
import { JOB_RUNS } from '../test/nodes.ts';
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
