/** The months to choose from: a click takes one, a drag takes a stretch, and everything on the page follows. */
import { Chart, Panel } from '@ziyixi/ui-charts/react';
import { Button } from '@ziyixi/ui-kit';
import { useMemo, useRef, type PointerEvent } from 'react';
import { monthAt, strip, type StripMonth } from './charts/strip.ts';
import { colourOf, income, spending, total } from './model/book.ts';
import { shownGroup, shownGroups } from './model/flow.ts';
import { monthsIn, type MonthRange } from './model/months.ts';
import type { Page } from './page.ts';

function useMonths({ book, window }: Page): StripMonth[] {
  return useMemo(
    () =>
      monthsIn(window).map((month) => {
        const rows = book.rows.filter((row) => row.month === month);
        const spent = rows.filter((row) => row.kind === 'spending');
        return {
          month,
          income: income(rows),
          total: spending(rows),
          spent: shownGroups(book).map((name) => ({
            name,
            colour: colourOf(book, name),
            cents: total(spent.filter((row) => shownGroup(book, row.group) === name)),
          })),
        };
      }),
    [book, window],
  );
}

function Strip({ page, choose }: { page: Page; choose: (range: MonthRange) => void }) {
  const months = useMonths(page);
  const { window, chosen } = page;
  const drawing = useMemo(
    () => strip({ months, chosen, pick: (month) => choose({ from: month, to: month }) }),
    [months, chosen, choose],
  );
  /** The month a press began in, and whether it has moved to another one since. */
  const drag = useRef<{ readonly from: number; moved: boolean } | null>(null);
  const at = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return window.from + monthAt(event.clientX - box.left, box.width, months.length);
  };
  return (
    <div
      className="strip"
      onPointerDown={(event) => {
        if (event.button === 0) drag.current = { from: at(event), moved: false };
      }}
      onPointerMove={(event) => {
        const { current } = drag;
        if (current === null) return;
        const month = at(event);
        if (!current.moved && month === current.from) return;
        // From here on it is a drag, not a click: the press stays with the strip, whatever is drawn again under it.
        if (!current.moved) event.currentTarget.setPointerCapture(event.pointerId);
        current.moved = true;
        const next = { from: Math.min(current.from, month), to: Math.max(current.from, month) };
        if (next.from !== chosen.from || next.to !== chosen.to) choose(next);
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
    >
      <Chart drawing={drawing} />
    </div>
  );
}

export interface MonthsPanelProps {
  readonly page: Page;
  readonly choose: (range: MonthRange) => void;
  /** Moves the strip a year back or on; null where there is nothing more. */
  readonly earlier: (() => void) | null;
  readonly later: (() => void) | null;
  readonly span: number;
}

export function MonthsPanel({ page, choose, earlier, later, span }: MonthsPanelProps) {
  return (
    <Panel
      title="每个月的收支"
      span={span}
      aside={
        earlier === null && later === null ? undefined : (
          <div className="years">
            <Button size="s" kind="quiet" disabled={earlier === null} onClick={() => earlier?.()}>
              ‹ 早一年
            </Button>
            <Button size="s" kind="quiet" disabled={later === null} onClick={() => later?.()}>
              晚一年 ›
            </Button>
          </div>
        )
      }
    >
      <p className="note">左边收入，右边花掉。点一个月或拖一段，整页跟着换</p>
      <Strip page={page} choose={choose} />
    </Panel>
  );
}
