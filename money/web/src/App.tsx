import { queryOptions, useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Ledger, Transaction } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { Board, Facts } from '@ziyixi/ui-charts/react';
import { Button, EmptyState, Loading, Tag, useKit } from '@ziyixi/ui-kit';
import { AppSwitcher } from '@ziyixi/ui-shell/react';
import { useCallback, useEffect, useEffectEvent, useMemo, useState, type ReactNode } from 'react';
import {
  accountBalances,
  accountHoldings,
  ApiError,
  backupStatus,
  errorMessage,
  getLedger,
  netWorth,
  transactions,
} from './api.ts';
import { Details } from './Details.tsx';
import { FlowPanel } from './Flow.tsx';
import { percent, usd } from './format.ts';
import { ImportDialog } from './Import.tsx';
import { EarnedPanel, TransfersPanel } from './IncomeOverview.tsx';
import { check, Intake } from './Intake.tsx';
import {
  income,
  inRange,
  makeBook,
  spending,
  toBalancePoint,
  toHoldingPoint,
  type BalancePoint,
  type Book,
  type HoldingPoint,
} from './model/book.ts';
import { pairOf, reasonsOf, type Against } from './model/compare.ts';
import { buildThreePartSummary } from './model/income-summary.ts';
import {
  firstDay,
  lastDay,
  monthOf,
  rangeHash,
  rangeOfHash,
  sameRange,
  within,
  type MonthRange,
} from './model/months.ts';
import { moves } from './model/savings.ts';
import { detailKey, restoredDetail, type View } from './model/views.ts';
import { worthDays, worthMonths, type WorthDay } from './model/worth.ts';
import type { Page } from './page.ts';
import { StaleAccountsBar } from './StaleAccountsBar.tsx';
import { MonthsPanel } from './Strip.tsx';
import { WhyPanel } from './Why.tsx';
import { hasWorth, MarketPanel, WorthPanel, WorthWaits } from './Worth.tsx';

const YEAR = 12;
const REFRESH_MS = 300_000;
const PLAY_MS = 1500;
const NO_NAMES: readonly string[] = [];

const windowAt = (newest: number, back: number): MonthRange => {
  const to = newest - back * YEAR;
  return { from: to - YEAR + 1, to };
};

/** All that a book is made of. */
interface Pages {
  readonly rows: readonly Transaction[];
  readonly balances: readonly BalancePoint[];
  readonly holdings: readonly HoldingPoint[];
}

/**
 * What a strip needs: its own twelve months, and the twelve before them to compare with. The rows, balances and
 * holdings are one answer, which is there as a whole or not at all: rows without their balances add up to other sums.
 */
function pagesQuery(ledger: Ledger, window: MonthRange) {
  const days = { start: firstDay(window.from - YEAR), end: lastDay(window.to) };
  return queryOptions({
    // The rows are read again when any of them were replaced.
    queryKey: ['pages', days.start, ledger.updateTime === undefined ? 0 : timestampMs(ledger.updateTime)],
    queryFn: async (): Promise<Pages> => {
      const [rows, balances, holdings] = await Promise.all([
        transactions(days),
        accountBalances(days),
        accountHoldings(days),
      ]);
      return { rows, balances: balances.map(toBalancePoint), holdings: holdings.map(toHoldingPoint) };
    },
    staleTime: REFRESH_MS,
  });
}

function worthQuery(window: MonthRange) {
  const days = worthDays(window);
  return queryOptions({ queryKey: ['worth', days.start, days.end], queryFn: () => netWorth(days) });
}

/**
 * The pages of a window. After a new hand-over the last ones read stay until the new ones are there, also when those
 * cannot be read; the pages of another window are never shown in their place.
 */
function usePages(ledger: Ledger, window: MonthRange): { pages: Pages | undefined; error: Error | null } {
  const { data, error } = useQuery(pagesQuery(ledger, window));
  const [last, setLast] = useState<{ from: number; pages: Pages }>();
  if (data !== undefined && last?.pages !== data) setLast({ from: window.from, pages: data });
  return { pages: data ?? (last?.from === window.from ? last.pages : undefined), error };
}

function useBook(ledger: Ledger, window: MonthRange): { book: Book | undefined; error: Error | null } {
  const { startDay: start, endDay: end, missingRanges } = ledger;
  const latest = windowAt(monthOf(end), 0);
  const { pages: newest } = usePages(ledger, latest);
  const { pages: shown, error } = usePages(ledger, window);
  const isLatest = sameRange(window, latest);
  const first = useMemo(() => {
    // The newest year is in its own order already.
    if (newest === undefined || isLatest) return NO_NAMES;
    const { rows, balances, holdings } = newest;
    return makeBook(rows, { start, end, missing: [], balances, holdings }).groups.map((group) => group.name);
  }, [newest, isLatest, start, end]);
  const book = useMemo(() => {
    if (shown === undefined) return undefined;
    const { rows, balances, holdings } = shown;
    const missing = missingRanges.map((days) => ({ start: days.startDay, end: days.endDay }));
    return makeBook(rows, { start, end, missing, first, balances, holdings });
  }, [shown, start, end, missingRanges, first]);
  return { book, error };
}

const NO_DAYS: readonly WorthDay[] = [];

function Totals({ page }: { page: Page }) {
  const rows = inRange(page.book.rows, page.chosen);
  const [earned, spent] = [income(rows), spending(rows)];
  const saved = earned - spent;
  const hasEstimated = rows.some((row) => row.kind === 'income' && row.estimated === true);
  return (
    <div className="totals-wrap">
      <Facts
        items={[
          { name: hasEstimated ? '收入（含估算）' : '收入', value: usd(earned) },
          { name: '花掉', value: usd(spent) },
          { name: saved < 0 ? '比收入多花' : '存下', value: usd(Math.abs(saved)) },
          ...(saved > 0 ? [{ name: '存下的比例', value: percent(saved, earned) }] : []),
        ]}
      />
    </div>
  );
}

function ReviewBar({ page, open }: { page: Page; open: (view: View) => void }) {
  const items = page.book.review.filter((item) => within(item.month, page.chosen));
  if (items.length === 0) return null;
  const totalAbs = items.reduce((sum, item) => sum + Math.abs(item.cents), 0);
  const first = items[0];
  return (
    <section className="review-bar" aria-label="待查条目">
      <div className="review-bar-text">
        <Tag tone="warn">待查</Tag>
        <span>
          <strong>{items.length} 条</strong>（涉及 {usd(totalAbs)}，未计入收入与花销）
          {first === undefined ? '' : `：${first.title}${items.length > 1 ? ' 等' : ''}`}
        </span>
      </div>
      <Button size="s" onClick={() => open({ view: 'review' })}>
        查看待查
      </Button>
    </section>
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

interface Place {
  /** How many years before the newest window. */
  readonly back: number;
  /** The months chosen in it; null for all of them, also when the ledger has moved on. */
  readonly picked: MonthRange | null;
  readonly asked: Against | null;
}

/** The place the address names, as long as the ledger has it. */
function placeOf(hash: string, { startDay, endDay }: Ledger): Place {
  const [months = '', option] = hash.split('?');
  const range = rangeOfHash(months);
  const newest = monthOf(endDay);
  if (range === null || range.to > newest || range.to < monthOf(startDay))
    return { back: 0, picked: null, asked: null };
  const back = Math.floor((newest - range.to) / YEAR);
  const asked = option === 'compare=before' ? 'before' : option === 'compare=year' ? 'year' : null;
  return { back, picked: sameRange(range, windowAt(newest, back)) ? null : range, asked };
}

/** What the window still holds of a choice: it moves on with the ledger. */
function heldBy(window: MonthRange, { from, to }: MonthRange): MonthRange {
  const held = { from: Math.max(from, window.from), to: Math.min(to, window.to) };
  return held.from > held.to ? window : held;
}

/** The twelve months on the strip and the chosen ones among them. A reload keeps them: they are in the address too. */
function useMonths(ledger: Ledger) {
  const client = useQueryClient();
  const { toast } = useKit();
  const newest = monthOf(ledger.endDay);
  const [{ back, picked, asked }, setPlace] = useState(() => placeOf(location.hash, ledger));
  const [playing, setPlaying] = useState(false);
  const window = useMemo(() => windowAt(newest, back), [newest, back]);
  const chosen = useMemo(() => (picked === null ? window : heldBy(window, picked)), [window, picked]);
  const show = useCallback(
    (range: MonthRange) => setPlace((current) => ({ ...current, picked: sameRange(range, window) ? null : range })),
    [window],
  );
  useEffect(() => {
    const whole = back === 0 && picked === null && asked === null;
    const address = rangeHash(chosen) + (asked === null ? '' : `?compare=${asked}`);
    history.replaceState(history.state, '', whole ? `${location.pathname}${location.search}` : address);
  }, [back, picked, chosen, asked]);
  useEffect(() => {
    const restore = () => {
      setPlaying(false);
      setPlace(placeOf(location.hash, ledger));
    };
    globalThis.addEventListener('popstate', restore);
    return () => globalThis.removeEventListener('popstate', restore);
  }, [ledger]);

  /** The next month of the window, and all of it after the last one. */
  const step = useEffectEvent(() => {
    if (chosen.to < window.to) show({ from: chosen.to + 1, to: chosen.to + 1 });
    else {
      setPlaying(false);
      show(window);
    }
  });
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(step, PLAY_MS);
    return () => clearInterval(timer);
  }, [playing]);

  /** Reads the other year first, so that the page goes from one full year to the other, or stays with the one it has. */
  const move = async (years: number) => {
    setPlaying(false);
    const next = windowAt(newest, back + years);
    try {
      await Promise.all([client.fetchQuery(pagesQuery(ledger, next)), client.prefetchQuery(worthQuery(next))]);
    } catch (error) {
      toast({ message: `读不到${years > 0 ? '早' : '晚'}一年的账：${errorMessage(error)}`, tone: 'danger' });
      return;
    }
    setPlace((current) => ({ ...current, back: back + years, picked: null }));
  };
  return {
    window,
    chosen,
    asked,
    compare: (against: Against) => setPlace((current) => ({ ...current, asked: against })),
    choose: useCallback(
      (range: MonthRange) => {
        setPlaying(false);
        show(range);
      },
      [show],
    ),
    playing,
    play: () => {
      setPlaying(!playing);
      if (!playing) show({ from: window.from, to: window.from });
    },
    stop: useCallback(() => setPlaying(false), []),
    earlier: monthOf(ledger.startDay) < window.from ? () => void move(1) : null,
    later: back > 0 ? () => void move(-1) : null,
  };
}

/** The windows opened one from the other; `onOpen` runs before one opens. */
function usePath(onOpen: () => void, months: MonthRange) {
  const [path, setPath] = useState<readonly View[]>(() => restoredDetail(history.state, months));
  useEffect(() => {
    // The kit's Dialog has already pushed a same-address entry and owns Back.
    const view = path.at(-1);
    const state: unknown = history.state;
    if (view && state && typeof state === 'object')
      history.replaceState({ ...state, moneyDetail: detailKey(view) }, '');
  }, [path]);
  useEffect(() => {
    const restore = (event: PopStateEvent) => setPath(restoredDetail(event.state, months));
    globalThis.addEventListener('popstate', restore);
    return () => globalThis.removeEventListener('popstate', restore);
  }, [months]);
  return {
    path,
    open: useCallback(
      (view: View) => {
        onOpen();
        setPath((before) => [...before, view]);
      },
      [onOpen],
    ),
    back: useCallback(() => setPath((before) => before.slice(0, -1)), []),
    close: useCallback(() => {
      const state: unknown = history.state;
      if (state && typeof state === 'object' && 'moneyDetail' in state)
        history.replaceState({ ...state, moneyDetail: null }, '');
      setPath([]);
    }, []),
  };
}

function Overview({ ledger }: { ledger: Ledger }) {
  const { window, chosen, choose, playing, play, stop, earlier, later, asked, compare } = useMonths(ledger);
  const { path, open, back, close } = usePath(stop, window);
  const { book, error } = useBook(ledger, window);
  const worth = useQuery(worthQuery(window));
  const days = worth.data ?? NO_DAYS;
  const backups = useQuery({ queryKey: ['backup'], queryFn: backupStatus });
  const page = useMemo((): Page | null => {
    if (book === undefined) return null;
    const [year, before] = [pairOf(book, chosen, 'year'), pairOf(book, chosen, 'before')];
    // Until someone asks for one of them: the year before when the ledger reaches back to it, else the stretch before.
    const against = asked ?? (!year.known && before.known ? 'before' : 'year');
    const pair = against === 'year' ? year : before;
    return {
      book,
      moves: moves(book.rows, book.accountKinds),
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
  const summary = buildThreePartSummary(page.book, page.moves, page.worth, page.chosen);
  const showWorth = hasWorth(page);
  return (
    <>
      <div className="facts">
        <Totals page={page} />
        <Intake ledger={ledger} book={page.book} backups={backups.data} now={new Date()} />
      </div>
      {error === null ? null : <p className="problem">刚交来的账没读到：{errorMessage(error)}。下面还是原来的账</p>}
      <StaleAccountsBar accounts={ledger.staleAccounts} />
      <ReviewBar page={page} open={open} />
      <Board>
        <FlowPanel page={page} choose={choose} playing={playing} play={play} open={open} />
        <EarnedPanel page={page} summary={summary} open={open} span={8} />
        <TransfersPanel page={page} summary={summary} open={open} span={4} />
        <MonthsPanel page={page} choose={choose} earlier={earlier} later={later} span={6} />
        <WhyPanel page={page} compare={compare} open={open} span={6} />
        {worth.data === undefined ? <WorthWaits error={worth.error} span={8} /> : null}
        {showWorth ? <WorthPanel page={page} open={open} span={8} /> : null}
        {worth.data === undefined || showWorth ? <MarketPanel page={page} summary={summary} span={4} /> : null}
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

function Empty({ ledger, start }: { ledger: Ledger; start: () => void }) {
  const refused = ledger.refusal === undefined ? null : check(ledger, new Date());
  const hint = (
    <>
      助理每天读一次 Copilot，对上总数后交到这里；以前的年份可以自己导入一次。
      {refused === null ? null : (
        <>
          <br />
          <span className="problem">
            {refused.name}：{refused.text}
          </span>
        </>
      )}
    </>
  );
  return (
    <EmptyState title="还没有账" hint={hint}>
      <Button kind="primary" onClick={start}>
        导入历史
      </Button>
    </EmptyState>
  );
}

export function App() {
  const client = useQueryClient();
  const { toast } = useKit();
  const fetching = useIsFetching() > 0;
  const ledger = useQuery({ queryKey: ['ledger'], queryFn: getLedger, refetchInterval: REFRESH_MS });
  const [importing, setImporting] = useState(false);
  const { data } = ledger;
  const start = () => setImporting(true);
  const refresh = async () => {
    await client.refetchQueries({ type: 'active' });
    const failed = client
      .getQueryCache()
      .findAll({ type: 'active' })
      .find(({ state }) => state.status === 'error');
    // Without a ledger the page itself says what is wrong.
    if (failed === undefined || data === undefined) return;
    toast({ message: `没有刷新成功：${errorMessage(failed.state.error)}。下面还是原来的账`, tone: 'danger' });
  };
  return (
    <>
      <Bar>
        {data === undefined ? null : (
          <Button kind="quiet" onClick={start}>
            导入历史
          </Button>
        )}
        <Button disabled={fetching} onClick={() => void refresh()}>
          {fetching ? '正在刷新' : '刷新'}
        </Button>
      </Bar>
      <main className="page">
        <h1 className="pc-visually-hidden">钱的流向</h1>
        {data === undefined && ledger.error === null ? <Loading text="正在读账" /> : null}
        {data === undefined && ledger.error !== null ? <Failure error={ledger.error} /> : null}
        {data === undefined ? null : data.endDay === '' ? (
          <Empty ledger={data} start={start} />
        ) : (
          <Overview ledger={data} />
        )}
      </main>
      {importing && data !== undefined ? <ImportDialog ledger={data} onClose={() => setImporting(false)} /> : null}
    </>
  );
}
