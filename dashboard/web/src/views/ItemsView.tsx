/**
 * 事项 `#/items` (docs/design.md "Home's pages", §11): a record of what is broken and who is on it, and the one place for
 * the few things only the owner can say or do. First what waits for them, then what they are missing now, the rest that
 * is open, what was repaired lately, and the records: two weeks on one time axis, the switches, what was done, Home's own
 * reminders. One item in full at `#/items/M-17` (components/ItemDetail.tsx).
 */
import { Board, Facts, Panel } from '@ziyixi/ui-charts/react';
import { useEffect, useMemo, type ReactNode } from 'react';
import type { OpsInbox, OpsItemSummary } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { toApiError, type DomainId } from '../api/client';
import { useOpsItems, type useOpsInbox } from '../api/queries';
import { ItemDetail } from '../components/ItemDetail';
import { ItemRecords } from '../components/ItemRecords';
import { ItemsPast } from '../components/ItemsBoard';
import { BrokenItems, NotYet, OwnerItems } from '../components/OpenItems';
import { ActivityRecords, ChangesLine, PasskeyActivityLine, standingOf, SwitchRows } from '../components/OpsCards';
import { Parts, type Part } from '../components/Parts';
import { Button, Empty, Filters, Notice } from '../components/ui';
import { itemRecovered, openItems } from '../lib/items';
import { lastDays } from '../lib/overview';
import { domainOf, domainsOf, type Reg } from '../lib/registry';
import { routeHash, type RecordState } from '../router';

type InboxQuery = ReturnType<typeof useOpsInbox>;
type ItemsQuery = ReturnType<typeof useOpsItems>;

/** Home's own reminders: how many are open, and their list with its controls. */
interface Reminders {
  readonly count: number;
  readonly body: ReactNode;
}

interface PageProps {
  readonly registry: Reg;
  /** Which of the ended or set aside items the list shows. */
  readonly state: RecordState | undefined;
  /** Only this group's apps (Domain.id). */
  readonly domain: string | undefined;
  /** The inbox's query (the app shell's, which also asks what waits for the owner). */
  readonly inbox: InboxQuery;
  readonly reminders: Reminders;
  readonly now: Date;
}

const NO_ITEMS: readonly OpsItemSummary[] = [];
const NO_ACTIVITY: OpsInbox['activity'] = [];

export function ItemsView({ item, ...page }: PageProps & { readonly item: string | undefined }) {
  if (item === undefined) return <ItemsPage {...page} />;
  return (
    <div className="view">
      <ItemDetail key={item} reg={page.registry} id={item} open={page.inbox.data?.items ?? NO_ITEMS} now={page.now} />
    </div>
  );
}

const loaded = (query: ItemsQuery): OpsItemSummary[] => query.data?.pages.flatMap((page) => page.ops_items) ?? [];

/**
 * Reads a list on, page after page, while its last item can still be one of the days from `from` on: they come by when
 * they ended, the last one first. Whether every such item is read.
 */
function useReadBack(list: ItemsQuery, from: number): boolean {
  const { data, hasNextPage, isFetching, isError, fetchNextPage } = list;
  const last = loaded(list).at(-1);
  const more = hasNextPage && last !== undefined && Date.parse(last.state_at) >= from;
  // By `data` too: a page that came at once is never drawn as being fetched, and the next one still has to follow.
  useEffect(() => {
    if (data !== undefined && more && !isFetching && !isError) void fetchNextPage();
  }, [data, more, isFetching, isError, fetchNextPage]);
  return data !== undefined && !more;
}

/** The items that ended since `from`, closed or harmless; undefined until every one of them is read. */
function useEnded(domain: DomainId | null, from: number) {
  const closed = useOpsItems({ state: 'closed', domain }, true);
  const harmless = useOpsItems({ state: 'harmless', domain }, true);
  const whole = [useReadBack(closed, from), useReadBack(harmless, from)].every(Boolean);
  const items = useMemo(
    () =>
      whole
        ? [closed.data, harmless.data].flatMap((list) => list?.pages ?? []).flatMap((page) => page.ops_items)
        : undefined,
    [whole, closed.data, harmless.data],
  );
  return { items, failed: closed.isError || harmless.isError };
}

function ItemsPage({ registry: reg, state = 'closed', domain, inbox, reminders, now }: PageProps) {
  const data = inbox.data;
  const group = domainsOf(reg).find(({ id }) => id === domain) ?? null;
  const id = group?.id ?? null;
  // The chart's clock is the answer's: it repaints when the inbox is read again, not every few seconds.
  const generated = data?.generated_at;
  const at = useMemo(() => (generated === undefined ? new Date() : new Date(generated)), [generated]);
  const ended = useEnded(id, lastDays(at)[0]?.from ?? 0);
  const all = data?.items ?? NO_ITEMS;
  const items = useMemo(
    () => (id === null ? all : all.filter((item) => domainOf(reg, item.app)?.id === id)),
    [reg, all, id],
  );
  const acts = data?.activity ?? NO_ACTIVITY;
  const activity = useMemo(
    () => (id === null ? acts : acts.filter(({ app }) => app !== null && domainOf(reg, app)?.id === id)),
    [reg, acts, id],
  );
  const past = useMemo(
    () => (data === undefined || ended.items === undefined ? undefined : [...items, ...ended.items]),
    [data, items, ended.items],
  );
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">事项</h1>
      <Standing inbox={inbox} now={now} />
      <Board>
        {data === undefined ? null : (
          <>
            {/* Never narrowed: what waits for the owner is not hidden behind a group. */}
            <OwnerItems reg={reg} items={openItems(reg, all).owner} now={now} />
            <GroupChoice reg={reg} state={state} domain={id} />
            <BrokenItems
              reg={reg}
              open={openItems(reg, items)}
              group={group?.name ?? null}
              omitted={data.items_omitted ?? 0}
              now={now}
            />
          </>
        )}
        <EndedItems reg={reg} state={state} domain={id} inbox={data} open={items} now={now} />
        <ItemsPast reg={reg} items={past} failed={ended.failed} activity={activity} now={at} />
        <Parts parts={partsOf(reg, data, reminders, now)} first={reminders.count > 0 ? 'reminders' : 'activity'} />
      </Board>
      {data === undefined ? null : <NotYet reg={reg} signals={data.not_yet ?? []} />}
    </div>
  );
}

/** How the repairs themselves are in one line, or why the inbox cannot be read. */
function Standing({ inbox, now }: { inbox: InboxQuery; now: Date }) {
  const data = inbox.data;
  if (data !== undefined) return <Facts items={standingOf(data, now)} />;
  return inbox.isError ? (
    <div className="load-error">
      <Notice tone="danger" alert>
        无法读取事项：{toApiError(inbox.error).message}
      </Notice>
      <Button onClick={() => void inbox.refetch()}>重试</Button>
    </div>
  ) : (
    <div className="skeleton-block" aria-hidden="true" />
  );
}

/** The page's address with one of its two choices changed; what was repaired lately needs no word there. */
const listHash = (state: RecordState, domain: string | null): string =>
  routeHash({ view: 'items', ...(state === 'closed' ? {} : { state }), ...(domain === null ? {} : { domain }) });

function GroupChoice({ reg, state, domain }: { reg: Reg; state: RecordState; domain: string | null }) {
  return (
    <Filters
      label="按组筛选"
      items={[{ id: null, name: '全部' }, ...domainsOf(reg)].map(({ id, name }) => ({
        href: listHash(state, id),
        label: name,
        current: id === domain,
      }))}
    />
  );
}

/** The lists of what is not open any more, and what an empty one says. */
const ENDED: Readonly<Record<RecordState, { readonly title: string; readonly none: string }>> = {
  closed: { title: '最近修好的', none: '还没有修好过什么。' },
  shelved: { title: '先放着的', none: '没有先放着的。' },
  harmless: { title: '看过不用改的', none: '没有看过不用改的。' },
};
const ENDED_STATES = Object.keys(ENDED) as RecordState[];

/** 最近修好的: what ended, the last one first, after what recovered just now; or what is set aside or needs no change. */
function EndedItems({
  reg,
  state,
  domain,
  inbox,
  open,
  now,
}: {
  reg: Reg;
  state: RecordState;
  domain: DomainId | null;
  inbox: OpsInbox | undefined;
  open: readonly OpsItemSummary[];
  now: Date;
}) {
  const items = useOpsItems({ state, domain }, true);
  const recovered = state === 'closed' ? open.filter(itemRecovered) : [];
  const rows = [...recovered, ...loaded(items)];
  return (
    <Panel
      title={ENDED[state].title}
      aside={
        <Filters
          label="看哪些"
          items={ENDED_STATES.map((each) => ({
            href: listHash(each, domain),
            label: ENDED[each].title,
            ...(each === 'closed' || domain !== null ? {} : { count: inbox?.states[each] ?? 0 }),
            current: each === state,
          }))}
        />
      }
    >
      {items.isPending ? <div className="skeleton-block" aria-hidden="true" /> : null}
      {items.isError ? (
        <Notice tone="danger" alert>
          无法读取这些事项：{toApiError(items.error).message}
        </Notice>
      ) : null}
      {items.data && rows.length === 0 ? <Empty>{ENDED[state].none}</Empty> : null}
      {rows.length > 0 ? <ItemRecords reg={reg} items={rows} now={now} label={ENDED[state].title} /> : null}
      {items.hasNextPage ? (
        <Button onClick={() => void items.fetchNextPage()} disabled={items.isFetchingNextPage}>
          {items.isFetchingNextPage ? '正在加载…' : '再看更早的'}
        </Button>
      ) : null}
    </Panel>
  );
}

/** 明细: what was done, the switches and what is in effect because of them, and Home's own reminders. */
function partsOf(reg: Reg, data: OpsInbox | undefined, reminders: Reminders, now: Date): Part[] {
  const reminded = {
    id: 'reminders',
    label: reminders.count === 0 ? '提醒' : `提醒 ${String(reminders.count)}`,
    body: reminders.body,
  };
  if (data === undefined) return [reminded];
  const passkeys = data.passkey_activity ?? [];
  return [
    { id: 'activity', label: '最近做了什么', body: <ActivityRecords reg={reg} activity={data.activity} /> },
    {
      id: 'switches',
      label: '开关',
      body: (
        <div className="stack">
          <ChangesLine reg={reg} changes={data.changes} switches={data.switches} now={now} />
          <SwitchRows switches={data.switches} />
        </div>
      ),
    },
    reminded,
    ...(passkeys.length === 0
      ? []
      : [{ id: 'passkeys', label: '通行密钥', body: <PasskeyActivityLine reg={reg} activity={passkeys} now={now} /> }]),
  ];
}
