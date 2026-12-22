/** Why the chosen months cost more or less than another stretch: each category a step, one-off large payments apart. */
import { Chart, Panel } from '@ziyixi/ui-charts/react';
import { Segmented } from '@ziyixi/ui-kit';
import { useMemo, type ReactNode } from 'react';
import { bridge } from './charts/bridge.ts';
import { longDay, moreOrLess } from './format.ts';
import { colourOf, inRange, PLAIN } from './model/book.ts';
import { halvesOf, halfWords, type Against } from './model/compare.ts';
import type { Open } from './model/views.ts';
import type { Page } from './page.ts';
import { Merchants } from './parts.tsx';

const ONE_OFF = '一次性大额';

/** What moved most in the everyday spending, and whether by number or by price. */
export function summary({ book, pair, reasons }: Page): string {
  const oneOff = reasons.changes.find(({ group }) => group === null)?.cents ?? 0;
  const side = Math.sign(reasons.after - reasons.before - oneOff);
  const groups = reasons.changes.filter(({ group, cents }) => group !== null && Math.sign(cents) === side);
  const top = groups.sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents))[0];
  if (top === undefined || top.group === null) return '日常花费几乎没有变';
  const part = halvesOf(book, pair, reasons, top.group).find(
    ({ now, then }) => Math.sign(now.cents - then.cents) === side,
  );
  const inside = part === undefined ? '' : `，${part.name}${halfWords(part)}`;
  return `日常里变化最大的是「${top.group}」${inside}`;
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
  readonly span: number;
}

/** With nothing to compare with yet: where the money went, instead of an empty box. */
function Places({ page, open, aside, span }: Pick<WhyPanelProps, 'page' | 'open' | 'span'> & { aside: ReactNode }) {
  const { book, chosen, pair } = page;
  const rows = useMemo(() => inRange(book.rows, chosen).filter((row) => row.kind === 'spending'), [book, chosen]);
  return (
    <Panel title="花得最多的地方" span={span} aside={aside}>
      <p className="note">
        账从 {longDay(book.start)} 开始，还不能和{pair.name}比；导入历史以后就能比
      </p>
      <Merchants rows={rows} colour={PLAIN} open={open} most={4} columns={1} />
    </Panel>
  );
}

export function WhyPanel({ page, compare, open, span }: WhyPanelProps) {
  const { pair, reasons, chosen } = page;
  const difference = reasons.after - reasons.before;
  const aside = page.comparable ? (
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
  ) : null;
  if (!pair.known) return <Places page={page} open={open} aside={aside} span={span} />;
  return (
    <Panel title={`比${pair.name}${moreOrLess(difference).replace(' ', '花 ')}`} span={span} aside={aside}>
      <p className="note" title={summary(page)}>
        {summary(page)}
      </p>
      <Bridge page={page} open={open} />
    </Panel>
  );
}
