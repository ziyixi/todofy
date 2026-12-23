/** What the detail windows are made of: months, ranked bars, single transactions. */
import { bars, type Colour, type Share } from '@ziyixi/ui-charts';
import { Chart } from '@ziyixi/ui-charts/react';
import { LinkButton } from '@ziyixi/ui-kit';
import { useMemo, type ReactNode } from 'react';
import { balance } from './charts/balance.ts';
import { exact, percent, shortDay, usd } from './format.ts';
import { ranked, sumBy, type Row } from './model/book.ts';
import { monthsIn } from './model/months.ts';
import type { Open } from './model/views.ts';
import type { Page } from './page.ts';

export const paidCount = (rows: readonly Row[]) => rows.filter((row) => row.cents > 0).length;

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <h3>{title}</h3>
      {children}
    </>
  );
}

/** The amounts of each month of the window; a month opens when `pick` is given. */
export function Months(props: {
  page: Page;
  label: string;
  name: string;
  colour: Colour;
  values: readonly number[];
  pick?: (month: number) => void;
}) {
  const { page, label, name, colour, values, pick } = props;
  const drawing = useMemo(
    () =>
      balance({
        label,
        months: monthsIn(page.window),
        series: [{ name, colour, values }],
        chosen: page.chosen,
        sum: name,
        height: 210,
        ...(pick === undefined ? {} : { pick }),
      }),
    [label, page, name, colour, values, pick],
  );
  return <Chart drawing={drawing} />;
}

export function Ranking({ label, parts, columns = 2 }: { label: string; parts: readonly Share[]; columns?: 1 | 2 }) {
  const drawing = useMemo(() => bars({ label, parts, columns }), [label, parts, columns]);
  return parts.length === 0 ? <p className="quiet">没有</p> : <Chart drawing={drawing} />;
}

type Sums = readonly (readonly [name: string, cents: number])[];

/** What the names of `sums` cost, each with its share of it; the ones that got back more than they cost are Refunds. */
export function sharesOf(sums: Sums, more: (name: string) => Pick<Share, 'colour' | 'pick'>): Share[] {
  const cost = sums.filter(([, cents]) => cents > 0);
  const whole = cost.reduce((sum, [, cents]) => sum + cents, 0);
  return cost.map(([name, cents]) => ({
    name,
    value: cents,
    text: usd(cents),
    sub: percent(cents, whole),
    ...more(name),
  }));
}

/** What a list of costs leaves out: names that got back more than they cost. It explains the number over the list. */
export function Refunds({ sums }: { sums: Sums }) {
  const back = sums.filter(([, cents]) => cents < 0);
  const [first] = back;
  if (first === undefined) return null;
  const cents = back.reduce((sum, [, each]) => sum + each, 0);
  const names = back.length === 1 ? first[0] : `${back.length} 处，一共`;
  return (
    <p className="quiet">
      另有退款：{names} {usd(cents)}
    </p>
  );
}

const MOST_MERCHANTS = 8;

/** Who the money of `rows` went to, the largest first. */
export function Merchants(props: { rows: readonly Row[]; colour: Colour; open: Open; most?: number; columns?: 1 | 2 }) {
  const { rows, colour, open, most = MOST_MERCHANTS, columns = 2 } = props;
  const sums = useMemo(() => ranked(sumBy(rows, (row) => row.merchant)), [rows]);
  const parts = useMemo(() => {
    const names = sums.filter(([, cents]) => cents > 0);
    return names.slice(0, most).map(([name, cents]): Share => ({
      name,
      value: cents,
      text: usd(cents),
      sub: `${paidCount(rows.filter((row) => row.merchant === name))} 笔`,
      colour,
      pick: () => open({ view: 'merchant', name }),
    }));
  }, [sums, rows, colour, open, most]);
  return (
    <>
      <Ranking label="花在哪些地方" parts={parts} columns={columns} />
      <Refunds sums={sums} />
    </>
  );
}

interface EntriesProps {
  readonly rows: readonly Row[];
  /** What a row is called where they all come from one merchant. */
  readonly name?: (row: Row) => string;
  /** Opens the merchant of a row. */
  readonly open?: Open;
}

export const latest = (rows: readonly Row[], most: number) => [...rows].reverse().slice(0, most);
export const largest = (rows: readonly Row[], most: number) =>
  [...rows].sort((a, b) => b.cents - a.cents).slice(0, most);

/** Single transactions, a line each. */
export function Entries({ rows, name = (row) => row.merchant, open }: EntriesProps) {
  if (rows.length === 0) return <p className="quiet">没有</p>;
  return (
    <ul className="pc-detail-rows">
      {rows.map((row, index) => (
        <li key={`${row.day}-${row.merchant}-${row.cents}-${index}`}>
          <span>
            {open === undefined ? (
              name(row)
            ) : (
              <LinkButton onClick={() => open({ view: 'merchant', name: row.merchant })}>{name(row)}</LinkButton>
            )}
          </span>
          <span>
            {shortDay(row.day)} · {row.account}
          </span>
          <span>{exact(row.kind === 'income' ? -row.cents : row.cents)}</span>
        </li>
      ))}
    </ul>
  );
}
