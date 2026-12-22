import { render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { board, chartBox, columns, facts, figure, legend, openDetail, panel, steps } from '../src/index.ts';
import { Board, Chart, Detail, Facts, Figure, Legend, Panel, Steps } from '../src/react.tsx';

const DAYS = columns({ label: '每天', at: ['12/10', '12/11'], series: [{ name: '次', values: [1, 2] }] });
const FACTS = [{ name: '应用', value: '6' }];
const STEPS = [
  { name: '收取', text: '65 封' },
  { name: '分拣', text: '2 封重试过', state: 'warn', href: '#/sort' },
] as const;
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
});

describe('React', () => {
  it('opens the detail of a mark and returns the focus to it', async () => {
    const close = vi.fn();
    function Page() {
      const [day, setDay] = useState<number | null>(null);
      const [drawing] = useState(() =>
        columns({ label: '每天', at: ['12/10', '12/11'], series: [{ name: '次', values: [1, 2] }], pick: setDay }),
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
    render(<Page />);
    const mark = screen.getByRole('button', { name: '12/11，2' });
    mark.focus();
    mark.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(await screen.findByRole('dialog', { name: '第 2 天' })).toHaveTextContent('那天');
    screen.getByRole('button', { name: '关闭' }).click();
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(mark);
  });
});
