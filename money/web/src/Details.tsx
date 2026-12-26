/** The detail windows: one at a time, each with its own chart first; picking inside goes deeper, 返回 comes back. */
import { ring, type Share } from '@ziyixi/ui-charts';
import { Chart, Detail, Facts } from '@ziyixi/ui-charts/react';
import { LinkButton, Tag } from '@ziyixi/ui-kit';
import { useMemo } from 'react';
import { halves } from './charts/halves.ts';
import { payments } from './charts/payments.ts';
import { change, exact, longDay, moreOrLess, usd } from './format.ts';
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
import { isSalary } from './model/income-summary.ts';
import { monthName, monthOf, monthsIn, rangeName, within, yearOf } from './model/months.ts';
import { estimatedPlaces, placed } from './model/savings.ts';
import type { Open, View } from './model/views.ts';
import { chosenName, monthsOf, perMonth, type Page } from './page.ts';
import {
  Entries,
  largest,
  latest,
  Merchants,
  Months,
  paidCount,
  Ranking,
  Refunds,
  Section,
  sharesOf,
} from './parts.tsx';

interface Props<V extends View['view']> {
  readonly page: Page;
  readonly view: Extract<View, { view: V }>;
  readonly open: Open;
}

const spendingRows = (rows: readonly Row[]) => rows.filter((row) => row.kind === 'spending');
const named = (page: Page, month: number) => monthName(month, yearOf(monthOf(page.book.end)));

function rowsOfGroup(book: Book, group: string): Row[] {
  return spendingRows(book.rows).filter((row) => shownGroup(book, row.group) === group || row.group === group);
}

function GroupDetail({ page, view: { name }, open }: Props<'group'>) {
  const { book, chosen } = page;
  const colour = colourOf(book, name);
  const rows = useMemo(() => rowsOfGroup(book, name), [book, name]);
  const picked = useMemo(() => inRange(rows, chosen), [rows, chosen]);
  const values = useMemo(() => perMonth(page, rows, total), [page, rows]);
  const sums = useMemo(
    () => ranked(sumBy(picked, (row) => (name === REST ? row.group : row.category))),
    [picked, name],
  );
  const inside = useMemo(
    () =>
      sharesOf(sums, (part) => ({
        colour,
        pick: () => open(name === REST ? { view: 'group', name: part } : { view: 'category', group: name, name: part }),
      })),
    [sums, name, colour, open],
  );
  const pick = useMemo(() => (month: number) => open({ view: 'spent', month, group: name }), [open, name]);
  const cents = total(picked);
  const months = monthsOf(page);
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
          <Refunds sums={sums} />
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

const MOST_ENTRIES = 8;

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
      <Section title={rows.length > MOST_ENTRIES ? `最大的 ${MOST_ENTRIES} 笔` : '一笔一笔看'}>
        <Entries rows={largest(rows, MOST_ENTRIES)} open={open} />
      </Section>
    </>
  );
}

function MerchantDetail({ page, view: { name } }: Props<'merchant'>) {
  const { book, window, chosen } = page;
  const rows = useMemo(() => spendingRows(book.rows).filter((row) => row.merchant === name), [book, name]);
  const picked = inRange(rows, chosen);
  const last = rows.at(-1);
  const all = { from: rows[0]?.month ?? window.from, to: window.to };
  const drawing = useMemo(() => {
    const colour = last === undefined ? PLAIN : colourOf(book, last.group);
    const across = { from: Math.min(window.from, rows[0]?.month ?? window.from), to: window.to };
    return payments({ label: `${name}的每一笔`, rows, window: across, chosen, colour });
  }, [book, name, rows, window, chosen, last]);
  return (
    <>
      <Facts
        items={[
          { name: chosenName(page), value: usd(total(picked)) },
          { name: '笔数', value: String(paidCount(picked)) },
          ...(picked.length === rows.length ? [] : [{ name: rangeName(all, book.end), value: usd(total(rows)) }]),
          ...(last === undefined ? [] : [{ name: '最近一笔', value: longDay(last.day) }]),
        ]}
      />
      <Section title="每一笔，越高越贵">
        <Chart drawing={drawing} />
      </Section>
      <Section title="最近几笔">
        <Entries rows={latest(rows, 6)} name={(row) => row.category} />
      </Section>
    </>
  );
}

const ESTIMATE_NOTES: Readonly<Partial<Record<NonNullable<Row['sourceKind']>, string>>> = {
  equity: '归属的股票没有流水：有股票账户的余额时按余额跳升估算，更早的按卖出股票后转进银行的钱算。',
  retirement: '工资直扣进 401(k) 的钱没有流水：按账户余额的跳升减去同一天的市场涨跌估算。',
  interest: '国债账户没有利息流水：按余额的增长减去转入转出估算。',
};

/** How the estimated rows of a source were found, one sentence for each way. */
function estimateNote(rows: readonly Row[]): string {
  const kinds = new Set(rows.flatMap((row) => (row.estimated === true ? [row.sourceKind] : [])));
  const notes = [...kinds].flatMap((kind) => (kind === undefined ? [] : (ESTIMATE_NOTES[kind] ?? [])));
  return notes.join('') || '没有逐笔流水，按账户余额的变化估算。';
}

function SourceDetail({ page, view: { name, of } }: Props<'source'>) {
  const { book, chosen } = page;
  const rows = useMemo(() => book.rows.filter((row) => row.kind === 'income' && of.includes(row.group)), [book, of]);
  const picked = inRange(rows, chosen);
  const estimated = picked.some((row) => row.estimated === true);
  const values = useMemo(() => perMonth(page, rows, income), [page, rows]);
  return (
    <>
      <Facts
        items={[
          { name: chosenName(page), value: usd(income(picked)) },
          { name: '笔数', value: String(picked.length) },
        ]}
      />
      {estimated ? (
        <p className="detail-tags">
          <Tag tone="info">估算</Tag>
          <span className="quiet">{estimateNote(picked)}</span>
        </p>
      ) : null}
      <Section title="每个月进来多少">
        <Months page={page} label={`${name}每个月进来多少`} name="进来" colour={PLAIN} values={values} />
      </Section>
      <Section title="最近几笔">
        <Entries rows={latest(rows, 6)} />
      </Section>
      {rows.some(isSalary) ? (
        <p className="quiet">
          这是到手的数。工资单里先扣掉的税不经过银行，账上看不到；直扣进 401(k) 的钱在「退休存入」里单列。
        </p>
      ) : null}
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
    const pickedMoves = moves.filter(({ row }) => within(row.month, chosen));
    const places = placed(pickedMoves);
    const estimated = estimatedPlaces(pickedMoves);
    const stayed = saved - places.reduce((sum, [, cents]) => sum + cents, 0);
    const all: [string, number, boolean][] = [
      ...places.map(([name, cents]): [string, number, boolean] => [name, cents, true]),
      ['留在活期', stayed, false],
    ];
    return all.map(([name, cents, known]): Share => {
      const label = estimated.has(name) && !name.includes('估算') ? `${name}（估算）` : name;
      return {
        name: label,
        value: Math.abs(cents),
        text: usd(cents),
        ...(cents < 0 ? { sub: '取出来用了' } : estimated.has(name) ? { sub: '含余额估算' } : {}),
        colour: SAVED,
        ...(known ? { pick: () => open({ view: 'place', name }) } : {}),
      };
    });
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
      <p className="quiet">
        去向按转账的名字认。还信用卡不算，利息算在它进的那个账户里，转账没说清的部分算在「留在活期」里。
      </p>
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
  const hasEstimated = own.some((move) => within(move.row.month, chosen) && move.estimated === true);
  return (
    <>
      <Facts items={[{ name: chosenName(page), value: usd(picked) }]} />
      {hasEstimated ? (
        <p className="detail-tags">
          <Tag tone="info">估算</Tag>
          <span className="quiet">包含根据账户每日余额变化估算的存入，绝不计入花销。</span>
        </p>
      ) : null}
      <Section title="每个月存进多少，掉到 0 以下就是从里面取了钱">
        <Months page={page} label={`每个月存进${name}多少`} name="存进" colour={SAVED} values={values} />
      </Section>
      <Section title="最近几笔进出">
        <ul className="pc-detail-rows">
          {[...own]
            .reverse()
            .slice(0, 6)
            .map(({ row, cents, estimated }, index) => (
              <li key={`${row.day}-${cents}-${index}`}>
                <span>
                  {row.merchant}
                  {estimated === true ? (
                    <>
                      {' '}
                      <Tag tone="info">估算</Tag>
                    </>
                  ) : null}
                </span>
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
  const sums = useMemo(() => {
    const rows = spendingRows(inRange(book.rows, chosen));
    return shownGroups(book).map(
      (name) => [name, total(rows.filter((row) => shownGroup(book, row.group) === name))] as const,
    );
  }, [book, chosen]);
  const drawing = useMemo(() => {
    const parts = sharesOf(sums, (name) => ({
      colour: colourOf(book, name),
      pick: () => open({ view: 'group', name }),
    }));
    const value = usd(sums.reduce((sum, [, cents]) => sum + cents, 0));
    return ring({ label: '花掉的钱，按类别', parts, columns: 1, centre: { value, lines: ['一共花掉'] } });
  }, [book, sums, open]);
  return (
    <>
      <Chart drawing={drawing} />
      <Refunds sums={sums} />
      <p className="quiet">{chosenName(page)}，点一类往下看。</p>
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
          ...(worth?.rest == null ? [] : [{ name: '账面涨跌（不算收入）', value: change(worth.rest) }]),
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
      <p className="quiet">
        看得出是归属股票或退休存入的，已经算在收入里；没有余额可看的养老账户存入的钱，也在「账面涨跌」里。
      </p>
    </>
  );
}

const MOST_ONE_OFFS = 7;

function OneOffs({ title, rows, open }: { title: string; rows: readonly Row[]; open: Open }) {
  const parts = useMemo(
    () =>
      [...rows]
        .sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents))
        .slice(0, MOST_ONE_OFFS)
        .map((row): Share => ({
          name: row.merchant,
          value: Math.abs(row.cents),
          text: usd(row.cents),
          sub: `${longDay(row.day)} · ${row.category}${row.cents < 0 ? ' · 退款' : ''}`,
          colour: PLAIN,
          pick: () => open({ view: 'merchant', name: row.merchant }),
        })),
    [rows, open],
  );
  return (
    <div>
      <h3>{rows.length > MOST_ONE_OFFS ? `${title}，最大的 ${MOST_ONE_OFFS} 笔` : title}</h3>
      <Ranking label={`${title}的一次性大额`} parts={parts} columns={1} />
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
        pick: (name) => {
          const row = [...pair.now, ...pair.then].find(
            (each) => each.category === name && shownGroup(book, each.group) === group,
          );
          // The remainder's lines are categories of its own top ones; some are such a top one themselves.
          const own = row?.group ?? group;
          open(group === REST && own === name ? { view: 'group', name } : { view: 'category', group: own, name });
        },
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
      <Section title="是去得更勤，还是每次更贵">
        <Chart drawing={drawing} />
      </Section>
      <p className="quiet">往右是多花，往左是少花。</p>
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
      <div className="pc-detail-columns">
        <OneOffs title={chosenName(page)} rows={pair.now.filter(reasons.isOneOff)} open={open} />
        <OneOffs title={pair.name} rows={pair.then.filter(reasons.isOneOff)} open={open} />
      </div>
      <p className="quiet">一笔 {usd(LARGE)} 以上的花费或退款，又不是每个月都有的，单独拿出来，免得盖住日常的变化。</p>
    </>
  );
}

function ReviewDetail({ page }: Props<'review'>) {
  const { book, chosen } = page;
  const inChosen = book.review.filter((item) => within(item.month, chosen));
  const items = inChosen.length > 0 ? inChosen : book.review;
  const totalAbs = items.reduce((sum, item) => sum + Math.abs(item.cents), 0);
  return (
    <>
      <Facts
        items={[
          { name: inChosen.length > 0 ? `${chosenName(page)}待查` : '全部待查', value: `${items.length} 条` },
          { name: '涉及金额', value: usd(totalAbs) },
        ]}
      />
      <Section title="未自动归类的项目（不计入收入和花销）">
        {items.length === 0 ? (
          <p className="quiet">没有待查条目。</p>
        ) : (
          <ul className="pc-detail-rows review-list">
            {items.map((item) => (
              <li key={item.id}>
                <span>
                  <Tag tone="warn">{item.source === 'balance_jump' ? '余额跳动' : '未识别'}</Tag> {item.title}
                </span>
                <span>
                  {longDay(item.day)} · {item.account} · {item.reason}
                </span>
                <span>{exact(item.cents)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <p className="quiet">这些条目既不算收入也不算花销。查清来源后补一条分类规则，全部历史会自动重算。</p>
    </>
  );
}

function titleOf(page: Page, view: View): string {
  switch (view.view) {
    case 'all':
      return '花掉的钱';
    case 'saved':
      return '存下来的钱';
    case 'review':
      return '待查条目';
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
    case 'review':
      return <ReviewDetail page={page} view={view} open={open} />;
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
