import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agreement } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { changesBetween, dayOf, replacedCount, runningOut, subjectsOf, termsOf } from '../lib/agreements';
import { healthy, NOW } from '../test/fixtures';
import { freezeClock, instead, onlyOnce, PATHS, pending, renderApp, serve, shellRead } from '../test/harness';
import { agreementsView, schedulesView } from '../test/records-fixtures';

afterEach(() => {
  vi.useRealTimers();
});

const now = NOW.valueOf();
const { records } = agreementsView(now);

function agreement(key: string): Agreement {
  const found = records.agreements.find((each) => each.key === key);
  if (found === undefined) throw new Error(`no synthetic agreement ${key}`);
  return found;
}

describe('an agreement', () => {
  it('counts each wording until the day the next one was decided', () => {
    const terms = termsOf(agreement('length'), now);
    expect(terms.map((term) => term.current)).toEqual([false, false, true]);
    expect(terms[0]?.to).toBe(terms[1]?.from);
    expect(terms[2]?.to).toBe(now);
  });

  it('that ran out or was taken back no longer counts after that day', () => {
    const over: Agreement = { ...agreement('old-news'), state: 'expired', expires_on: '2026-09-20' };
    expect(termsOf(over, now)[0]).toMatchObject({ current: false, to: dayOf('2026-09-21') });
    expect(subjectsOf([over], now)).toEqual([]);
    expect(replacedCount({ agreements: [over, agreement('length')] })).toBe(3);
  });

  it('is counted by subject, the smallest ones together', () => {
    expect(subjectsOf(records.agreements, now)[0]).toMatchObject({ name: '汇总', fresh: 0 });
    const few = subjectsOf(records.agreements, now, 3);
    expect(few.map((each) => each.name).at(-1)).toBe('其他');
    expect(few.reduce((sum, each) => sum + each.agreements.length, 0)).toBe(records.agreements.length);
  });

  it('changes when it is first decided or gets another wording', () => {
    expect(changesBetween(records.agreements, 0, now + 1)).toEqual({ fresh: 12, replaced: 6 });
    // In Shanghai it is already the 30th.
    expect(runningOut(records.agreements, now).map(({ agreement: each, days }) => [each.key, days])).toEqual([
      ['quiet', 4],
      ['rebuild', 10],
    ]);
  });
});

describe('约定', () => {
  it('shows what counts, and opens an agreement with its earlier wordings from its subject', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/agreements');
    expect(await screen.findByText('12 条都关于什么')).toBeInTheDocument();
    const user = userEvent.setup();
    const subjects = screen.getByRole('region', { name: '12 条都关于什么' });
    await user.click(within(subjects).getByRole('button', { name: /汇总/ }));
    const subject = await screen.findByRole('dialog', { name: '汇总，3 条' });
    await user.click(within(subject).getAllByRole('button', { name: /汇总多长/ })[0] as Element);
    const one = await screen.findByRole('dialog', { name: '汇总多长' });
    expect(within(one).getByText('「还是一屏以内，不过每条最好带一个数字。」')).toBeInTheDocument();
    expect(within(one).getByText('每天写之前')).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('says that nothing was written down, that it was never compared, or that the read failed', async () => {
    freezeClock();
    serve({
      ...healthy(),
      agreements: { name: 'agreementsView', records: { ...records, reviews: [] } },
      schedules: null,
    });
    const first = renderApp('#/agreements');
    expect((await screen.findAllByText('还没对过')).length).toBeGreaterThan(1);
    expect(screen.getByText('还没有记录')).toBeInTheDocument();
    first.unmount();
    serve({ ...healthy(), agreements: { name: 'agreementsView', records: { ...records, agreements: [] } } });
    const second = renderApp('#/agreements');
    expect(await screen.findByText('还没有记下任何约定。')).toBeInTheDocument();
    second.unmount();
    serve({ ...healthy(), agreements: null });
    renderApp('#/agreements');
    expect(await screen.findByRole('alert')).toHaveTextContent('读不到约定：读取失败');
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('shows that it is reading, never an empty page', async () => {
    freezeClock();
    serve(healthy());
    instead(PATHS.agreements, pending);
    renderApp('#/agreements');
    await shellRead();
    expect(screen.getByText('正在加载')).toBeInTheDocument();
  });

  it('says that the agreements, or only the tasks that read them, could not be read again', async () => {
    freezeClock();
    const user = userEvent.setup();
    const old = {
      ...agreementsView(now),
      records: { ...records, generated_at: new Date(now - 7_200_000).toISOString() },
    };
    const base = healthy();
    const home = { ...base.home, refresh: { ...base.home.refresh, next_refresh_at: NOW.toISOString() } };
    serve({ ...base, home });
    instead(
      PATHS.agreements,
      onlyOnce(() => old),
    );
    const first = renderApp('#/agreements');
    await screen.findByText('12 条都关于什么');
    const refresh = screen.getByRole('button', { name: '刷新' });
    expect(refresh).toHaveAccessibleDescription(/^数据 ?2小时前$/);
    await user.click(refresh);
    expect(await screen.findByText(/自动更新失败：读取失败/)).toHaveTextContent('下面显示的是 2小时前 的数据。');
    first.unmount();
    serve({ ...base, home });
    instead(
      PATHS.schedules,
      onlyOnce(() => schedulesView(now - 3_600_000)),
    );
    renderApp('#/agreements');
    await screen.findByText('12 条都关于什么');
    await user.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText(/自动更新失败：读取失败/)).toHaveTextContent('下面显示的是 1小时前 的数据。');
  });
});
