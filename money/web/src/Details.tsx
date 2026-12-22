/** The detail windows: one at a time, each with its own chart first; picking inside goes deeper, 返回 comes back. */
import { bars, ring, type Colour, type Share } from '@ziyixi/ui-charts';
import { Chart, Detail, Facts } from '@ziyixi/ui-charts/react';
import { LinkButton } from '@ziyixi/ui-kit';
import { useMemo, type ReactNode } from 'react';
import { balance } from './charts/balance.ts';
import { halves } from './charts/halves.ts';
import { payments } from './charts/payments.ts';
import { change, exact, longDay, moreOrLess, percent, shortDay, usd } from './format.ts';
import {
  colourOf,
  income,
  inRange,
  PLAIN,
  ranked,
  SAVED,
  spending,
  sumBy,
  total,
  type Book,
  type Row,
} from './model/book.ts';
import { halvesOf, LARGE } from './model/compare.ts';
import { REST, shownGroup, shownGroups } from './model/flow.ts';
import { monthName, monthOf, monthsIn, within, yearOf } from './model/months.ts';
import { placed } from './model/savings.ts';
import type { Open, View } from './model/views.ts';
import { chosenName, perMonth, type Page } from './page.ts';

interface Props<V extends View['view']> {
  readonly page: Page;
  readonly view: Extract<View, { view: V }>;
  readonly open: Open;
}

const spendingRows = (rows: readonly Row[]) => rows.filter((row) => row.kind === 'spending');
const named = (page: Page, month: number) => monthName(month, yearOf(monthOf(page.book.end)));
const paidCount = (rows: readonly Row[]) => rows.filter((row) => row.cents > 0).length;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <h3>{title}</h3>
      {children}
    </>
  );
}

/** The amounts of each month of the window; a month opens when `pick` is given. */
function Months(props: {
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

function Ranking({ label, parts, columns = 2 }: { label: string; parts: readonly Share[]; columns?: 1 | 2 }) {
  const drawing = useMemo(() => bars({ label, parts, columns }), [label, parts, columns]);
  return parts.length === 0 ? <p className="quiet">没有</p> : <Chart drawing={drawing} />;
}

const MOST_MERCHANTS = 8;

/** Who the money of `rows` went to, the largest first. */
function Merchants({ rows, colour, open }: { rows: readonly Row[]; colour: Colour; open: Open }) {
  const parts = useMemo(() => {
    const names = ranked(sumBy(rows, (row) => row.merchant)).filter(([, cents]) => cents > 0);
    return names.slice(0, MOST_MERCHANTS).map(([name, cents]): Share => ({
      name,
      value: cents,
      text: usd(cents),
      sub: `${paidCount(rows.filter((row) => row.merchant === name))} 笔`,
      colour,
      pick: () => open({ view: 'merchant', name }),
    }));
  }, [rows, colour, open]);
  return <Ranking label="花在哪些地方" parts={parts} />;
}

interface EntriesProps {
  readonly rows: readonly Row[];
  readonly most: number;
  /** What a row is called where they all come from one merchant. */
  readonly name?: (row: Row) => string;
  /** Opens the merchant of a row. */
  readonly open?: Open;
}

/** Single transactions, the latest first. */
function Entries({ rows, most, name = (row) => row.merchant, open }: EntriesProps) {
  const shown = [...rows].reverse().slice(0, most);
  if (shown.length === 0) return <p className="quiet">没有</p>;
  return (
    <ul className="pc-detail-rows">
      {shown.map((row, index) => (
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

function rowsOfGroup(book: Book, group: string): Row[] {
  return spendingRows(book.rows).filter((row) => shownGroup(book, row.group) === group || row.group === group);
}

function GroupDetail({ page, view: { name }, open }: Props<'group'>) {
  const { book, chosen } = page;
  const colour = colourOf(book, name);
  const rows = useMemo(() => rowsOfGroup(book, name), [book, name]);
  const picked = useMemo(() => inRange(rows, chosen), [rows, chosen]);
  const values = useMemo(() => perMonth(page, rows, total), [page, rows]);
  const inside = useMemo(() => {
    const sums = ranked(sumBy(picked, (row) => (name === REST ? row.group : row.category)));
    return sums
      .filter(([, cents]) => cents > 0)
      .map(([part, cents]): Share => ({
        name: part,
        value: cents,
        text: usd(cents),
        sub: percent(cents, total(picked)),
        colour,
        pick: () => open(name === REST ? { view: 'group', name: part } : { view: 'category', group: name, name: part }),
      }));
  }, [picked, name, colour, open]);
  const pick = useMemo(() => (month: number) => open({ view: 'spent', month, group: name }), [open, name]);
  const cents = total(picked);
  const months = chosen.to - chosen.from + 1;
  return (
    <>
      <Facts
        items={[
          { name: chosenName(page), value: usd(cents) },
          { name: '笔数', value: String(paidCount(picked)) },
          ...(months > 1 ? [{ name: '平均每月', value: usd(cents / months) }] : []),
        ]}
      />
      <Section title="每个月花多少，点一个月看那个月的账">
        <Months page={page} label={`${name}每个月的花费`} name="花掉" colour={colour} values={values} pick={pick} />
      </Section>
      {inside.length < 2 ? null : (
        <Section title="分到哪些小类">
          <Ranking label={`${name}的小类`} parts={inside} />
        </Section>
      )}
      <Section title={`${chosenName(page)}花在哪些地方`}>
        <Merchants rows={picked} colour={colour} open={open} />
      </Section>
    </>
  );
}

function CategoryDetail({ page, view: { group, name }, open }: Props<'category'>) {
  const { book, chosen } = page;
  const colour = colourOf(book, group);
  const rows = useMemo(
    () => spendingRows(book.rows).filter((row) => row.group === group && row.category === name),
    [book, group, name],
  );
  const picked = useMemo(() => inRange(rows, chosen), [rows, chosen]);
  const values = useMemo(() => perMonth(page, rows, total), [page, rows]);
  const pick = useMemo(
    () => (month: number) => open({ view: 'spent', month, group, category: name }),
    [open, group, name],
  );
  return (
    <>
      <Facts
        items={[
          { name: chosenName(page), value: usd(total(picked)) },
          { name: '笔数', value: String(paidCount(picked)) },
          { name: '属于', value: group },
        ]}
      />
      <Section title="每个月花多少，点一个月看那个月的账">
        <Months page={page} label={`${name}每个月的花费`} name="花掉" colour={colour} values={values} pick={pick} />
      </Section>
      <Section title={`${chosenName(page)}花在哪些地方`}>
        <Merchants rows={picked} colour={colour} open={open} />
      </Section>
    </>
  );
}

function SpentDetail({ page, view: { month, group, category }, open }: Props<'spent'>) {
  const { book } = page;
  const rows = useMemo(
    () =>
      rowsOfGroup(book, group).filter(
        (row) => row.month === month && (category === undefined || row.category === category),
      ),
    [book, group, category, month],
  );
  return (
    <>
      <Facts
        items={[
          { name: '一共', value: usd(total(rows)) },
          { name: '笔数', value: String(paidCount(rows)) },
        ]}
      />
      <Section title="花在哪些地方">
        <Merchants rows={rows} colour={colourOf(book, group)} open={open} />
      </Section>
      <Section title="一笔一笔看">
        <Entries rows={rows} most={20} open={open} />
      </Section>
    </>
  );
}

function MerchantDetail({ page, view: { name } }: Props<'merchant'>) {
  const { book, window, chosen } = page;
  const rows = useMemo(() => book.rows.filter((row) => row.merchant === name), [book, name]);
  const last = rows.at(-1);
  const drawing = useMemo(() => {
    const colour = last?.kind === 'spending' ? colourOf(book, last.group) : last?.kind === 'income' ? PLAIN : SAVED;
    const across = { from: Math.min(window.from, rows[0]?.month ?? window.from), to: window.to };
    return payments({ label: `${name}的每一笔`, rows, window: across, chosen, colour });
  }, [book, name, rows, window, chosen, last]);
  return (
    <>
      <Facts
        items={[
          { name: '一共', value: usd(Math.abs(total(rows))) },
          { name: '笔数', value: String(rows.length) },
          ...(last === undefined ? [] : [{ name: '最近一笔', value: longDay(last.day) }]),
        ]}
      />
      <Section title="每一笔，越高越贵">
        <Chart drawing={drawing} />
      </Section>
      <Section title="最近几笔">
        <Entries rows={rows} most={6} name={(row) => row.category} />
      </Section>
    </>
  );
}

function SourceDetail({ page, view: { name } }: Props<'source'>) {
  const { book, chosen } = page;
  const rows = useMemo(() => {
    const earned = book.rows.filter((row) => row.kind === 'income');
    const own = earned.filter((row) => row.group === name);
    return own.length > 0 ? own : earned;
  }, [book, name]);
  const values = useMemo(() => perMonth(page, rows, income), [page, rows]);
  return (
    <>
      <Facts
        items={[
          { name: chosenName(page), value: usd(income(inRange(rows, chosen))) },
          { name: '笔数', value: String(inRange(rows, chosen).length) },
        ]}
      />
      <p className="quiet">这是到手的数。工资单里先扣掉的税和养老金不经过银行，账上看不到。</p>
      <Section title="每个月进来多少">
        <Months page={page} label={`${name}每个月进来多少`} name="进来" colour={PLAIN} values={values} />
      </Section>
      <Section title="最近几笔">
        <Entries rows={rows} most={8} />
      </Section>
    </>
  );
}

function AccountDetail({ page, view: { name }, open }: Props<'account'>) {
  const { book, chosen } = page;
  const rows = useMemo(() => spendingRows(book.rows).filter((row) => row.account === name), [book, name]);
  const picked = useMemo(() => inRange(rows, chosen), [rows, chosen]);
  const values = useMemo(() => perMonth(page, rows, total), [page, rows]);
  return (
    <>
      <Facts
        items={[
          { name: `${chosenName(page)}付出去`, value: usd(total(picked)) },
          { name: '笔数', value: String(paidCount(picked)) },
        ]}
      />
      <Section title="每个月付出去多少">
        <Months page={page} label={`${name}每个月付出去多少`} name="付出去" colour={PLAIN} values={values} />
      </Section>
      <Section title="付给了谁">
        <Merchants rows={picked} colour={PLAIN} open={open} />
      </Section>
    </>
  );
}

function SavedDetail({ page, open }: Props<'saved'>) {
  const { book, chosen, moves } = page;
  const values = useMemo(() => perMonth(page, book.rows, (rows) => income(rows) - spending(rows)), [page, book]);
  const rows = inRange(book.rows, chosen);
  const saved = income(rows) - spending(rows);
  const parts = useMemo(() => {
    const places = placed(moves.filter(({ row }) => within(row.month, chosen)));
    const stayed = saved - places.reduce((sum, [, cents]) => sum + cents, 0);
    const all: [string, number, boolean][] = [
      ...places.map(([name, cents]): [string, number, boolean] => [name, cents, true]),
      ['留在活期', stayed, false],
    ];
    return all.map(([name, cents, known]): Share => ({
      name,
      value: Math.abs(cents),
      text: usd(cents),
      ...(cents < 0 ? { sub: '取出来用了' } : {}),
      colour: SAVED,
      ...(known ? { pick: () => open({ view: 'place', name }) } : {}),
    }));
  }, [moves, chosen, saved, open]);
  return (
    <>
      <Facts items={[{ name: chosenName(page), value: usd(saved) }]} />
      <Section title="每个月存下多少，掉到 0 以下就是花得比挣得多">
        <Months page={page} label="每个月存下多少" name="存下" colour={SAVED} values={values} />
      </Section>
      <Section title={`${chosenName(page)}存到了哪里`}>
        <Ranking label="存到了哪里" parts={parts} />
      </Section>
      <p className="quiet">去向按转账的名字认。还信用卡不算，转账没说清的部分算在「留在活期」里。</p>
    </>
  );
}

function PlaceDetail({ page, view: { name } }: Props<'place'>) {
  const { chosen, moves, window } = page;
  const own = useMemo(() => moves.filter((move) => move.place === name), [moves, name]);
  const values = useMemo(
    () =>
      monthsIn(window).map((month) =>
        own.filter(({ row }) => row.month === month).reduce((sum, { cents }) => sum + cents, 0),
      ),
    [own, window],
  );
  const picked = own.filter(({ row }) => within(row.month, chosen)).reduce((sum, { cents }) => sum + cents, 0);
  return (
    <>
      <Facts items={[{ name: chosenName(page), value: usd(picked) }]} />
      <Section title="每个月存进多少，掉到 0 以下就是从里面取了钱">
        <Months page={page} label={`每个月存进${name}多少`} name="存进" colour={SAVED} values={values} />
      </Section>
      <Section title="认出来的转账">
        <ul className="pc-detail-rows">
          {[...own]
            .reverse()
            .slice(0, 10)
            .map(({ row, cents }, index) => (
              <li key={`${row.day}-${cents}-${index}`}>
                <span>{row.merchant}</span>
                <span>
                  {longDay(row.day)} · {row.account}
                </span>
                <span>{change(cents)}</span>
              </li>
            ))}
        </ul>
      </Section>
    </>
  );
}

function AllDetail({ page, open }: Props<'all'>) {
  const { book, chosen } = page;
  const drawing = useMemo(() => {
    const rows = spendingRows(inRange(book.rows, chosen));
    const cost = total(rows);
    const parts = shownGroups(book)
      .map((name): Share => {
        const cents = total(rows.filter((row) => shownGroup(book, row.group) === name));
        return {
          name,
          value: Math.max(0, cents),
          text: usd(cents),
          sub: percent(cents, cost),
          colour: colourOf(book, name),
          pick: () => open({ view: 'group', name }),
        };
      })
      .filter((part) => part.value > 0);
    return ring({ label: '花掉的钱，按类别', parts, columns: 1, centre: { value: usd(cost), lines: ['一共花掉'] } });
  }, [book, chosen, open]);
  return (
    <>
      <p className="pc-detail-lead">{chosenName(page)}，点一类往下看</p>
      <Chart drawing={drawing} />
    </>
  );
}

function WorthDetail({ page, view: { month }, open }: Props<'worth'>) {
  const rows = useMemo(() => page.book.rows.filter((row) => row.month === month), [page.book, month]);
  const spent = useMemo(() => spendingRows(rows), [rows]);
  const worth = page.worth.find((each) => each.month === month);
  const all = worth?.change ?? null;
  return (
    <>
      <Facts
        items={[
          { name: '净资产变化', value: all === null ? '还不知道' : change(all) },
          { name: '自己存下的', value: change(income(rows) - spending(rows)) },
          ...(worth?.rest == null ? [] : [{ name: '其余，主要是市场', value: change(worth.rest) }]),
        ]}
      />
      <Facts
        items={[
          { name: '收入', value: usd(income(rows)) },
          { name: '花掉', value: usd(spending(rows)) },
        ]}
      />
      <Section title="这个月花得最多的地方">
        <Merchants rows={spent} colour={1} open={open} />
      </Section>
    </>
  );
}

function OneOffs({ title, rows }: { title: string; rows: readonly Row[] }) {
  const largest = [...rows].sort((a, b) => b.cents - a.cents);
  return (
    <div>
      <h3>{title}</h3>
      {rows.length === 0 ? <p className="quiet">没有</p> : null}
      <ul className="pc-detail-rows">
        {largest.map((row, index) => (
          <li key={`${row.day}-${row.merchant}-${index}`}>
            <span>{row.merchant}</span>
            <span>
              {longDay(row.day)} · {row.category}
            </span>
            <span>{usd(row.cents)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const MOST_CHANGED = 6;

function GroupChange({ page, group, open }: { page: Page; group: string; open: Open }) {
  const { book, pair, reasons } = page;
  const colour = colourOf(book, group);
  const drawing = useMemo(
    () =>
      halves({
        label: `${group}里每一类的变化，分成次数和每次的价钱`,
        items: halvesOf(book, pair, reasons, group),
        colour,
        pick: (name) => open(group === REST ? { view: 'group', name: group } : { view: 'category', group, name }),
      }),
    [book, pair, reasons, group, colour, open],
  );
  const parts = useMemo(() => {
    const own = (rows: readonly Row[]) =>
      sumBy(
        rows.filter((row) => shownGroup(book, row.group) === group && !reasons.isOneOff(row)),
        (row) => row.merchant,
      );
    const [then, now] = [own(pair.then), own(pair.now)];
    return [...new Set([...then.keys(), ...now.keys()])]
      .map((name) => ({ name, before: then.get(name) ?? 0, after: now.get(name) ?? 0 }))
      .sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before))
      .slice(0, MOST_CHANGED)
      .map(({ name, before, after }): Share => ({
        name,
        value: Math.abs(after - before),
        text: change(after - before),
        sub: `${usd(before)} 变 ${usd(after)}`,
        colour,
        pick: () => open({ view: 'merchant', name }),
      }));
  }, [book, pair, reasons, group, colour, open]);
  return (
    <>
      <p className="pc-detail-lead">是去得更勤，还是每次更贵？往右是多花，往左是少花。</p>
      <Chart drawing={drawing} />
      <Section title="变化最大的几家">
        <Ranking label="变化最大的几家" parts={parts} />
      </Section>
    </>
  );
}

function ChangeDetail({ page, view: { group }, open }: Props<'change'>) {
  const { pair, reasons } = page;
  if (group !== null) return <GroupChange page={page} group={group} open={open} />;
  return (
    <>
      <p className="pc-detail-lead">一笔 {usd(LARGE)} 以上、又不是每个月都有的，单独拿出来，免得盖住日常的变化。</p>
      <div className="pc-detail-columns">
        <OneOffs title={chosenName(page)} rows={pair.now.filter(reasons.isOneOff)} />
        <OneOffs title={pair.name} rows={pair.then.filter(reasons.isOneOff)} />
      </div>
    </>
  );
}

function titleOf(page: Page, view: View): string {
  switch (view.view) {
    case 'all':
      return '花掉的钱';
    case 'saved':
      return '存下来的钱';
    case 'place':
      return `存到${view.name}`;
    case 'spent':
      return `${named(page, view.month)} · ${view.category ?? view.group}`;
    case 'worth':
      return `${named(page, view.month)}的净资产变化`;
    case 'change': {
      if (view.group === null) return '一次性大额';
      const cents = page.reasons.changes.find((each) => each.group === view.group)?.cents ?? 0;
      return `${view.group}：比${page.pair.name}${moreOrLess(cents)}`;
    }
    default:
      return view.name;
  }
}

function Body({ page, view, open }: { page: Page; view: View; open: Open }) {
  switch (view.view) {
    case 'all':
      return <AllDetail page={page} view={view} open={open} />;
    case 'source':
      return <SourceDetail page={page} view={view} open={open} />;
    case 'group':
      return <GroupDetail page={page} view={view} open={open} />;
    case 'category':
      return <CategoryDetail page={page} view={view} open={open} />;
    case 'account':
      return <AccountDetail page={page} view={view} open={open} />;
    case 'saved':
      return <SavedDetail page={page} view={view} open={open} />;
    case 'place':
      return <PlaceDetail page={page} view={view} open={open} />;
    case 'merchant':
      return <MerchantDetail page={page} view={view} open={open} />;
    case 'spent':
      return <SpentDetail page={page} view={view} open={open} />;
    case 'worth':
      return <WorthDetail page={page} view={view} open={open} />;
    case 'change':
      return <ChangeDetail page={page} view={view} open={open} />;
  }
}

export interface DetailsProps {
  readonly page: Page;
  /** The way here, the view shown last. */
  readonly path: readonly View[];
  readonly open: Open;
  readonly back: () => void;
  readonly close: () => void;
}

export function Details({ page, path, open, back, close }: DetailsProps) {
  const view = path.at(-1);
  if (view === undefined) return null;
  return (
    <Detail title={titleOf(page, view)} onClose={close}>
      {path.length < 2 ? null : (
        <p className="back">
          <LinkButton onClick={back}>‹ 返回</LinkButton>
        </p>
      )}
      <Body key={path.length} page={page} view={view} open={open} />
    </Detail>
  );
}
