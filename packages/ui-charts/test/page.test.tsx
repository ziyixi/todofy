import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useMemo, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  board,
  chartBox,
  columns,
  facts,
  figure,
  legend,
  openDetail,
  panel,
  rangeBar,
  records,
  steps,
} from '../src/index.ts';
import { Board, Chart, Detail, Facts, Figure, Legend, Panel, Rail, RangeBar, Records, Steps } from '../src/react.tsx';

const DAYS = columns({ label: '每天', at: ['12/10', '12/11'], series: [{ name: '次', values: [1, 2] }] });
const FACTS = [{ name: '应用', value: '6' }];
const STEPS = [
  { name: '收取', text: '65 封' },
  { name: '分拣', text: '2 封重试过', state: 'warn', current: true, href: '#/sort' },
] as const;
const LETTERS = {
  label: '来信',
  figures: ['用时', '费用'],
  groups: [
    {
      title: '12/11 周五',
      note: '2 封',
      rows: [
        {
          id: 'a',
          time: '14:05',
          state: 'ok',
          name: '摘要',
          text: '一封信',
          kind: '小模型',
          size: 0.4,
          figures: ['3 秒', '$0.01'],
          pick: () => undefined,
        },
        { id: 'b', time: '13:00', state: 'warn', name: '分拣', figures: ['9 秒'], href: '#/b' },
      ],
    },
    { title: '12/10 周四', rows: [{ id: 'c', time: '08:00', name: '周报' }] },
  ],
} as const;
const PARTS = [{ name: '要看', colour: 3 }] as const;

describe('the overview frame', () => {
  it('is the same markup from the DOM builders and from React', () => {
    const plain = document.createElement('div');
    plain.append(
      facts(FACTS),
      steps('一封信的步骤', STEPS),
      board(
        panel({ title: '每天', note: '点一天', span: 8, aside: legend(PARTS) }, chartBox(DAYS)),
        figure({ title: '费用', number: '$62', unit: '/ $100', sub: '月底约 $91', span: 4 }, chartBox(DAYS)),
      ),
    );
    const { container } = render(
      <>
        <Facts items={FACTS} />
        <Steps label="一封信的步骤" items={STEPS} />
        <Board>
          <Panel title="每天" note="点一天" span={8} aside={<Legend items={PARTS} />}>
            <Chart drawing={DAYS} />
          </Panel>
          <Figure title="费用" number="$62" unit="/ $100" sub="月底约 $91" span={4}>
            <Chart drawing={DAYS} />
          </Figure>
        </Board>
      </>,
    );
    const shape = (root: Element) => root.innerHTML.replace(/style="([^"]*?);?"/g, 'style="$1"').replace(/: /g, ':');
    expect(shape(container)).toBe(shape(plain));
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain('分拣');
  });

  it('opens a detail over the page, changes what it shows, and gives the focus back', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const detail = openDetail('12/10', '第一天');
    expect(screen.getByRole('dialog', { name: '12/10' })).toHaveTextContent('第一天');
    detail.show('12/11', '第二天');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: '12/11' })).toHaveTextContent('第二天');
    screen.getByRole('button', { name: '关闭' }).click();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("closes the detail with the browser's Back, and stays on the page", async () => {
    window.history.pushState(null, '', '#/days');
    document.body.click();
    openDetail('12/10', '第一天');
    window.history.back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/days');
  });

  it('lets an app keep its own detail history without removing the close controls', () => {
    window.history.pushState({ key: 'day' }, '', '#/app-detail');
    document.body.click();
    const closeRoute = vi.fn();
    const detail = openDetail({ title: '第一天', buttonsOnly: false, closeRoute }, '当天记录');
    expect(window.history.state).toEqual({ key: 'day' });
    detail.show('第二天', '另一条记录');
    const dialog = screen.getByRole('dialog', { name: '第二天' });
    expect(dialog.getAttribute('closedby')).toBeNull();
    screen.getByRole('button', { name: '关闭' }).click();
    expect(closeRoute).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('returns to a mark that was repainted behind the open window', () => {
    const box = chartBox(DAYS);
    document.body.append(box);
    screen.getByRole('img', { name: '12/11，2' }).focus();
    const detail = openDetail('12/11', '那天');
    screen.getByRole('button', { name: '关闭' }).focus();
    box.chart.update(columns({ label: '每天', at: ['12/10', '12/11'], series: [{ name: '次', values: [1, 5] }] }));
    detail.close();
    expect(document.activeElement).toBe(screen.getByRole('img', { name: '12/11，5' }));
  });

  it('only allows a deliberate close after a form turns into a one-time key', () => {
    const detail = openDetail('新建密钥', '名称');
    detail.show({ title: '新密钥', buttonsOnly: true }, '只显示一次');
    const dialog = screen.getByRole('dialog', { name: '新密钥' });
    expect(dialog.getAttribute('closedby')).toBe('none');
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull();
    expect(dialog.dispatchEvent(new Event('cancel', { cancelable: true }))).toBe(false);
    fireEvent.pointerDown(dialog);
    fireEvent.click(dialog);
    expect(dialog).toBeInTheDocument();
    detail.close();
    expect(dialog).not.toBeInTheDocument();
  });

  it('keeps the detail when a press inside it is let go outside', () => {
    openDetail('新钥匙', '只显示一次');
    const dialog = screen.getByRole('dialog');
    fireEvent.pointerDown(screen.getByText('只显示一次'));
    fireEvent.click(dialog);
    expect(dialog).toBeInTheDocument();
    fireEvent.pointerDown(dialog);
    fireEvent.click(dialog);
    expect(dialog).not.toBeInTheDocument();
  });

  it('stays where a detail was scrolled to when the same thing is read again, not when it shows another', () => {
    const detail = openDetail('任务', '照常写入');
    const dialog = screen.getByRole('dialog', { name: '任务' });
    dialog.scrollTop = 120;
    detail.update('任务', '停止写入');
    expect([dialog.textContent, dialog.scrollTop]).toEqual(['任务停止写入', 120]);
    detail.show('书架', '照常写入');
    expect(dialog.scrollTop).toBe(0);
    detail.close();
  });

  it('keeps its height until the charts of the newest update are painted', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const detail = openDetail('任务', '照常写入');
    const content = document.querySelector<HTMLElement>('.pc-detail');
    detail.update('任务', '停止写入');
    vi.advanceTimersToNextFrame();
    detail.update('任务', '停止写入', '90 天');
    vi.advanceTimersToNextFrame();
    expect(content?.style.minHeight).toBe('0px');
    vi.advanceTimersToNextFrame();
    expect(content?.style.minHeight).toBe('');
    vi.useRealTimers();
    detail.close();
  });
});

describe('many records', () => {
  const shape = (root: Element) => root.innerHTML.replace(/style="([^"]*?);?"/g, 'style="$1"').replace(/: /g, ':');

  it('are the same markup from the DOM builders and from React', () => {
    const plain = document.createElement('div');
    const onRange = () => undefined;
    plain.append(records(LETTERS), rangeBar({ range: '7d', onRange, now: 0, note: '3 封' }));
    const { container } = render(
      <>
        <Records {...LETTERS} />
        <RangeBar range="7d" onRange={onRange} now={0} note="3 封" />
      </>,
    );
    const known = (html: string) => html.replaceAll(' type="button"', '').replaceAll(' class="pc-seg-option"', '');
    expect(known(shape(container))).toBe(known(shape(plain)));
  });

  it('open what they are about, and take no room for what none of them has', () => {
    const pick = vi.fn();
    render(<Records label="来信" groups={[{ title: '今天', rows: [{ id: 'a', name: '摘要', pick }] }]} />);
    screen.getByRole('button', { name: '摘要' }).click();
    expect(pick).toHaveBeenCalledOnce();
    expect(screen.getByRole('group', { name: '来信' }).style.getPropertyValue('--pc-records-grid')).toBe(
      'minmax(0, 1fr)',
    );
  });

  it('are read for a ready time or one picked by hand', () => {
    const onRange = vi.fn();
    render(<RangeBar range="2020-12-01_2020-12-07" onRange={onRange} now={0} />);
    expect(screen.getByRole('button', { name: '2020/12/1 – 2020/12/7' })).toHaveAttribute('aria-pressed', 'true');
    screen.getByRole('button', { name: '30 天' }).click();
    expect(onRange).toHaveBeenCalledExactlyOnceWith('30d');
  });
});

describe('the rail', () => {
  it('lists what can be shown by group and marks what is', () => {
    render(
      <Rail
        label="应用"
        current="mail"
        all={{ name: '全部应用', href: '#/apps' }}
        groups={[
          { name: '邮件', items: [{ id: 'mail', name: '收件', href: '#/apps/mail', state: 'warn', text: '3 件' }] },
        ]}
      />,
    );
    const list = screen.getByRole('navigation', { name: '应用' });
    expect(list.querySelector('[aria-current="page"]')).toHaveTextContent('收件3 件');
    expect(screen.getByRole('link', { name: '全部应用' })).toHaveAttribute('href', '#/apps');
    expect(screen.getByRole('button', { name: /应用/ })).toHaveTextContent('收件');
  });

  it('shows the item it stands at when the list is longer than its room', () => {
    // jsdom lays nothing out: a room of 100 px, items 29 px high one under the other.
    const box = (name: string, get: (this: HTMLElement) => number) =>
      vi.spyOn(HTMLElement.prototype, name as 'offsetTop', 'get').mockImplementation(get);
    const place = (item: HTMLElement) => [...document.querySelectorAll('.pc-rail-item')].indexOf(item);
    const spies = [
      box('offsetHeight', () => 29),
      box('offsetTop', function () {
        return 29 * place(this);
      }),
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(100),
    ];
    const items = Array.from({ length: 20 }, (_, index) => ({ id: `r${index}`, name: `第 ${index} 条`, href: '#' }));
    const rail = (current: string) => <Rail label="规则" current={current} groups={[{ name: '规则', items }]} />;
    const { rerender } = render(rail('r10'));
    const list = screen.getByRole('navigation', { name: '规则' });
    expect(list.scrollTop).toBe(10 * 29 + 14.5 - 50);
    // One that can be seen already moves nothing.
    rerender(rail('r9'));
    expect(list.scrollTop).toBe(254.5);
    for (const spy of spies) spy.mockRestore();
  });
});

describe('React', () => {
  it.each([false, true])('returns focus to a mark after a React detail closes (repaint %s)', async (repaint) => {
    const close = vi.fn();
    function Page({ value }: { value: number }) {
      const [day, setDay] = useState<number | null>(null);
      const drawing = useMemo(
        () =>
          columns({
            label: '每天',
            at: ['12/10', '12/11'],
            series: [{ name: '次', values: [1, value] }],
            pick: setDay,
          }),
        [value],
      );
      const done = () => {
        close();
        setDay(null);
      };
      return (
        <>
          <Chart drawing={drawing} />
          {day === null ? null : (
            <Detail title={`第 ${day + 1} 天`} onClose={done}>
              <p>那天</p>
            </Detail>
          )}
        </>
      );
    }
    const { rerender } = render(<Page value={2} />);
    const mark = screen.getByRole('button', { name: '12/11，2' });
    mark.focus();
    mark.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(await screen.findByRole('dialog', { name: '第 2 天' })).toHaveTextContent('那天');
    screen.getByRole('button', { name: '关闭' }).focus();
    if (repaint) rerender(<Page value={5} />);
    screen.getByRole('button', { name: '关闭' }).click();
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(repaint ? screen.getByRole('button', { name: '12/11，5' }) : mark);
  });
});
