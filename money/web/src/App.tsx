import { queryOptions, useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Ledger } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import { Board, Facts } from '@ziyixi/ui-charts/react';
import { Button, EmptyState, Loading } from '@ziyixi/ui-kit';
import { AppSwitcher } from '@ziyixi/ui-shell/react';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { ApiError, backupStatus, errorMessage, getLedger, netWorth, transactions } from './api.ts';
import { Details } from './Details.tsx';
import { FlowPanel } from './Flow.tsx';
import { percent, usd } from './format.ts';
import { ImportDialog } from './Import.tsx';
import { Intake } from './Intake.tsx';
import { income, inRange, makeBook, spending, type Book } from './model/book.ts';
import { pairOf, reasonsOf, type Against } from './model/compare.ts';
import { firstDay, lastDay, monthOf, type MonthRange } from './model/months.ts';
import { moves } from './model/savings.ts';
import type { View } from './model/views.ts';
import { worthDays, worthMonths, type WorthDay } from './model/worth.ts';
import type { Page } from './page.ts';
import { MonthsPanel } from './Strip.tsx';
import { WhyPanel } from './Why.tsx';
import { hasWorth, WorthPanel } from './Worth.tsx';

const YEAR = 12;
const REFRESH_MS = 300_000;

const windowAt = (newest: number, back: number): MonthRange => {
  const to = newest - back * YEAR;
  return { from: to - YEAR + 1, to };
};

/** The rows a strip needs: its own twelve months, and the twelve before them to compare with. */
function rowsQuery(ledger: Ledger, window: MonthRange) {
  const days = { start: firstDay(window.from - YEAR), end: lastDay(window.to) };
  return queryOptions({
    // The count and the last hand-over change when the rows do.
    queryKey: ['rows', days.start, ledger.transactionCount, ledger.feedTime?.seconds.toString() ?? ''],
    queryFn: () => transactions(days),
    staleTime: Infinity,
  });
}

function worthQuery(window: MonthRange) {
  const days = worthDays(window);
  return queryOptions({ queryKey: ['worth', days.start, days.end], queryFn: () => netWorth(days) });
}

function useBook(ledger: Ledger, window: MonthRange): { book: Book | undefined; error: Error | null } {
  const { startDay: start, endDay: end } = ledger;
  const keep = <T,>(before: T | undefined) => before;
  const newest = useQuery({ ...rowsQuery(ledger, windowAt(monthOf(end), 0)), placeholderData: keep });
  const shown = useQuery({ ...rowsQuery(ledger, window), placeholderData: keep });
  const first = useMemo(
    () => makeBook(newest.data ?? [], { start, end }).groups.map((group) => group.name),
    [newest.data, start, end],
  );
  const book = useMemo(
    () => (shown.data === undefined ? undefined : makeBook(shown.data, { start, end, first })),
    [shown.data, start, end, first],
  );
  return { book, error: shown.error };
}

const NO_DAYS: readonly WorthDay[] = [];

function Totals({ page }: { page: Page }) {
  const rows = inRange(page.book.rows, page.chosen);
  const [earned, spent] = [income(rows), spending(rows)];
  const saved = earned - spent;
  return (
    <Facts
      items={[
        { name: '收入', value: usd(earned) },
        { name: '花掉', value: usd(spent) },
        { name: saved < 0 ? '比收入多花' : '存下', value: usd(Math.abs(saved)) },
        ...(saved > 0 ? [{ name: '存下的比例', value: percent(saved, earned) }] : []),
      ]}
    />
  );
}

function Failure({ error }: { error: Error }) {
  const expired = error instanceof ApiError && error.reason === 'UNAUTHORIZED';
  return (
    <EmptyState
      title={expired ? '登录已过期' : '读不到账'}
      hint={expired ? '刷新页面，重新登录。' : errorMessage(error)}
    />
  );
}

/** The window's place: how many years before the newest one, and the months chosen in it. */
function useMonths(ledger: Ledger) {
  const client = useQueryClient();
  const newest = monthOf(ledger.endDay);
  const [back, setBack] = useState(0);
  const [picked, setPicked] = useState<MonthRange | null>(null);
  const window = useMemo(() => windowAt(newest, back), [newest, back]);
  /** Reads the other year first, so that the page goes from one full year to the other. */
  const move = async (years: number) => {
    const next = windowAt(newest, back + years);
    await Promise.all([client.prefetchQuery(rowsQuery(ledger, next)), client.prefetchQuery(worthQuery(next))]);
    setBack(back + years);
    setPicked(null);
  };
  return {
    window,
    chosen: picked ?? window,
    choose: setPicked,
    earlier: monthOf(ledger.startDay) < window.from ? () => void move(1) : null,
    later: back > 0 ? () => void move(-1) : null,
  };
}

function usePath() {
  const [path, setPath] = useState<readonly View[]>([]);
  return {
    path,
    open: useCallback((view: View) => setPath((before) => [...before, view]), []),
    back: useCallback(() => setPath((before) => before.slice(0, -1)), []),
    close: useCallback(() => setPath([]), []),
  };
}

function Overview({ ledger }: { ledger: Ledger }) {
  const { window, chosen, choose, earlier, later } = useMonths(ledger);
  const [asked, compare] = useState<Against | null>(null);
  const { path, open, back, close } = usePath();
  const { book, error } = useBook(ledger, window);
  const days = useQuery(worthQuery(window)).data ?? NO_DAYS;
  const backups = useQuery({ queryKey: ['backup'], queryFn: backupStatus });
  const page = useMemo((): Page | null => {
    if (book === undefined) return null;
    const [year, before] = [pairOf(book, chosen, 'year'), pairOf(book, chosen, 'before')];
    // Until someone asks for one of them: the year before when the ledger reaches back to it, else the stretch before.
    const against = asked ?? (!year.known && before.known ? 'before' : 'year');
    const pair = against === 'year' ? year : before;
    return {
      book,
      moves: moves(book.rows),
      window,
      chosen,
      against,
      comparable: year.known || before.known,
      pair,
      reasons: reasonsOf(book, pair),
      worth: worthMonths(book, days, window),
    };
  }, [book, window, chosen, asked, days]);
  if (page === null) return error === null ? <Loading text="正在读账" /> : <Failure error={error} />;
  const worth = hasWorth(page);
  const span = worth ? 4 : 6;
  return (
    <>
      <div className="facts">
        <Totals page={page} />
        <Intake ledger={ledger} book={page.book} backups={backups.data} now={new Date()} />
      </div>
      <Board>
        <FlowPanel page={page} choose={choose} open={open} />
        <MonthsPanel page={page} choose={choose} earlier={earlier} later={later} span={span} />
        <WhyPanel page={page} compare={compare} open={open} span={span} />
        {worth ? <WorthPanel page={page} open={open} span={span} /> : null}
      </Board>
      <Details page={page} path={path} open={open} back={back} close={close} />
    </>
  );
}

function Bar({ children }: { children?: ReactNode }) {
  return (
    <header className="pc-appbar">
      <div className="pc-appbar-inner">
        <AppSwitcher app="money" />
        <div className="pc-appbar-end">{children}</div>
      </div>
    </header>
  );
}

function Empty({ start }: { start: () => void }) {
  return (
    <EmptyState title="还没有账" hint="助理每天读一次 Copilot，对上总数后交到这里；以前的年份可以自己导入一次。">
      <Button kind="primary" onClick={start}>
        导入历史
      </Button>
    </EmptyState>
  );
}

export function App() {
  const client = useQueryClient();
  const fetching = useIsFetching() > 0;
  const ledger = useQuery({ queryKey: ['ledger'], queryFn: getLedger, refetchInterval: REFRESH_MS });
  const [importing, setImporting] = useState(false);
  const { data } = ledger;
  const start = () => setImporting(true);
  return (
    <>
      <Bar>
        {data === undefined ? null : (
          <Button kind="quiet" onClick={start}>
            导入历史
          </Button>
        )}
        <Button disabled={fetching} onClick={() => void client.refetchQueries({ type: 'active' })}>
          {fetching ? '正在刷新' : '刷新'}
        </Button>
      </Bar>
      <main className="page">
        <h1 className="pc-visually-hidden">钱的流向</h1>
        {data === undefined && ledger.error === null ? <Loading text="正在读账" /> : null}
        {data === undefined && ledger.error !== null ? <Failure error={ledger.error} /> : null}
        {data === undefined ? null : data.endDay === '' ? <Empty start={start} /> : <Overview ledger={data} />}
      </main>
      {importing && data !== undefined ? <ImportDialog ledger={data} onClose={() => setImporting(false)} /> : null}
    </>
  );
}
