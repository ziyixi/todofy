/** Why the chosen months cost more or less than another stretch: each category a step, one-off large payments apart. */
import { Chart, Panel } from '@ziyixi/ui-charts/react';
import { Segmented } from '@ziyixi/ui-kit';
import { useMemo } from 'react';
import { bridge } from './charts/bridge.ts';
import { moreOrLess } from './format.ts';
import { colourOf, PLAIN } from './model/book.ts';
import { halvesOf, halfWords, type Against } from './model/compare.ts';
import type { Open } from './model/views.ts';
import type { Page } from './page.ts';

const ONE_OFF = '一次性大额';

/** The whole change in a sentence: the one-off part, the everyday part, and what moved most inside it. */
export function summary({ book, pair, reasons }: Page): string {
  const oneOff = reasons.changes.find(({ group }) => group === null)?.cents ?? 0;
  const daily = reasons.after - reasons.before - oneOff;
  const words = oneOff === 0 ? '' : `${ONE_OFF}${moreOrLess(oneOff)}，日常${moreOrLess(daily)}。`;
  const side = Math.sign(daily);
  const groups = reasons.changes.filter(({ group, cents }) => group !== null && Math.sign(cents) === side);
  const top = groups.sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents))[0];
  if (top === undefined || top.group === null) return words;
  const part = halvesOf(book, pair, reasons, top.group).find(
    ({ now, then }) => Math.sign(now.cents - then.cents) === side,
  );
  const inside = part === undefined ? '' : `：${part.name}${halfWords(part)}`;
  return `${words}日常里变化最大的是「${top.group}」${inside}。`;
}

function Bridge({ page, open }: { page: Page; open: Open }) {
  const { book, pair, reasons } = page;
  const drawing = useMemo(
    () =>
      bridge({
        label: `从${pair.name}到这一段，每一类多花或少花多少`,
        from: { name: pair.name, cents: reasons.before },
        to: { name: '这一段', cents: reasons.after },
        steps: reasons.changes.map(({ group, cents }) => ({
          name: group ?? ONE_OFF,
          cents,
          colour: group === null ? PLAIN : colourOf(book, group),
          pick: () => open({ view: 'change', group }),
        })),
      }),
    [book, pair, reasons, open],
  );
  return <Chart drawing={drawing} />;
}

export interface WhyPanelProps {
  readonly page: Page;
  readonly compare: (against: Against) => void;
  readonly open: Open;
}

export function WhyPanel({ page, compare, open }: WhyPanelProps) {
  const { pair, reasons, chosen } = page;
  const change = reasons.after - reasons.before;
  const title = pair.known
    ? `为什么比${pair.name}${change < 0 ? '少' : '多'}花了 ${moreOrLess(change).slice(2)}`
    : `和${pair.name}比`;
  return (
    <Panel
      title={title}
      span={6}
      {...(pair.known ? { note: summary(page) } : {})}
      aside={
        <div className="controls">
          <Segmented
            label="和哪一段比"
            size="s"
            value={page.against}
            onChange={compare}
            options={[
              { value: 'year', label: '去年同期' },
              { value: 'before', label: chosen.from === chosen.to ? '上个月' : '前一段' },
            ]}
          />
        </div>
      }
    >
      {pair.known ? (
        <Bridge page={page} open={open} />
      ) : (
        <p className="quiet">账里还没有{pair.name}的日子。用右上角的「导入历史」补上以后就能比。</p>
      )}
    </Panel>
  );
}
