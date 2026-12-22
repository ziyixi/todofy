import { useMemo, useState, type FormEvent } from 'react';
import { binTotals, isShort } from '@ziyixi/ui-charts';
import { DayHistory } from '@ziyixi/ui-charts/react';
import { Checkbox, IconButton, LinkButton, Select, TextField } from '@ziyixi/ui-kit';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, useNavigate } from 'react-router';
import { RefreshCw, Search } from 'lucide-react';
import type { Message } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { api, idOf, messageName, timeOf } from '../api/client';
import { notesQuery, settingsQuery } from '../api/queries';
import { letterBins, letterHours, messageDaysQuery, within } from '../components/days';
import { groupLetters, type LetterGroup } from '../components/letters';
import { useNarrow } from '../components/useNarrow';
import { Button, CopyButton, Empty, ErrorState, Loading } from '../components/UI';
import { LetterList } from './inboxList';
import { useInboxPlace, type Filters, type Place } from './inboxPlace';
import { LetterReader } from './inboxReader';

/** The inbox's filters ('' is every state). */
const DELIVERY_FILTERS = [
  { value: '', label: '全部投递状态' },
  { value: 'unarranged', label: '未安排' },
  { value: 'pending', label: '等待交付' },
  { value: 'retry_wait', label: '等待重试' },
  { value: 'failed', label: '已停止' },
  { value: 'delivered', label: '已交付' },
];
const PARSE_FILTERS = [
  { value: '', label: '全部解析状态' },
  { value: 'ready', label: '可阅读' },
  { value: 'failed', label: '需处理' },
  { value: 'pending', label: '待解析' },
];

const NO_MESSAGES: readonly Message[] = [];
const NO_GROUPS: readonly LetterGroup[] = [];

/** The page's letters, and what the neighbours know of them: the list waits for both, so it is grouped once. */
function useLetters({ filter, span, cursor }: Place) {
  const timed = [filter, ...within('receive_time', span)].filter(Boolean).join(' AND ');
  const list = useQuery({
    queryKey: ['messages', timed, cursor],
    queryFn: () => api.listMessages({ filter: timed, pageToken: cursor, pageSize: 100 }),
  });
  const messages = list.data?.messages ?? NO_MESSAGES;
  const notes = useQuery(notesQuery(messages.map((message) => message.name)));
  const groups = useMemo(() => groupLetters(messages, notes.data), [messages, notes.data]);
  const pending = list.isPending || (messages.length > 0 && notes.isPending);
  const after = list.data?.nextPageToken ?? '';
  return {
    list,
    messages,
    notes,
    pending,
    groups: pending ? NO_GROUPS : groups,
    /** The token of the next page, '' on the last one. */
    after,
    /** Every letter of the chosen time is on this page. */
    whole: list.isSuccess && after === '' && cursor === '',
    /** The clock the page reads by: when the list was answered. */
    now: list.dataUpdatedAt,
  };
}
type Letters = ReturnType<typeof useLetters>;

/** When the letters that match came: a search for a sender shows it at a glance. */
function LetterDays({ letters: { messages, whole }, place }: { letters: Letters; place: Place }) {
  const { filter, range, span, now, setRange } = place;
  const days = useQuery(messageDaysQuery(filter));
  const bins = useMemo(() => letterBins(days.data, now), [days.data, now]);
  const hours = useMemo(
    () =>
      whole && isShort(span)
        ? letterHours(
            span,
            messages.map((message) => Date.parse(timeOf(message.receiveTime) ?? '')),
          )
        : null,
    [whole, span, messages],
  );
  const counted = whole ? messages.length : binTotals(bins, span)?.[0];
  const all = binTotals(bins, null)?.[0] ?? 0;
  return (
    <DayHistory
      title={filter === '' ? '来信' : '符合条件的来信'}
      range={range}
      span={span}
      now={now}
      found={
        !days.isSuccess || counted === undefined
          ? undefined
          : span === null
            ? `${letterCount(all)}`
            : `${letterCount(counted)}，全部时间里有 ${letterCount(all)}`
      }
      failed={days.isError ? <ErrorState error={days.error} retry={() => void days.refetch()} /> : null}
      bins={bins}
      hours={hours}
      height={104}
      onRange={setRange}
    />
  );
}
const letterCount = (count: number) => `${count.toLocaleString('zh-CN')} 封`;

/** What stands in for the letters while they load, when they cannot be read and when there are none. */
function NoLetters({ letters: { list, messages, pending }, place }: { letters: Letters; place: Place }) {
  const settings = useQuery(settingsQuery);
  const days = useQuery(messageDaysQuery(place.filter));
  if (list.isError) return <ErrorState error={list.error} retry={() => void list.refetch()} />;
  if (pending) return <Loading label="正在读取邮件…" />;
  if (messages.length > 0) return null;
  // The chart's counts know whether another time has any.
  if (place.span !== null && (days.data?.days.length ?? 0) > 0)
    return (
      <Empty
        title={place.filter === '' ? '这段时间没有来信' : '这段时间没有符合条件的来信'}
        detail="图下面的窄带是全部时间，哪天有信一眼能看到。"
        action={
          <Button variant="secondary" onClick={() => place.setRange('all')}>
            看全部时间
          </Button>
        }
      />
    );
  return (
    <InboxEmpty filtered={place.filter !== ''} receiveAddress={settings.data?.receiveAddress} clear={place.clear} />
  );
}

export default function InboxPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const narrow = useNarrow();
  const place = useInboxPlace();
  const letters = useLetters(place);
  const { list, notes, groups, after, now } = letters;
  const { selected } = place;

  // A phone has no room for the reader: a letter opens as its own page there.
  if (narrow && selected !== null) return <Navigate to={`/messages/${encodeURIComponent(selected)}`} replace />;
  // Beside the list the first letter stands open until one is picked.
  const first = narrow ? undefined : groups[0]?.letters[0]?.message.name;
  const openName = selected === null ? (first ?? null) : messageName(selected);

  return (
    <>
      <h1 className="pc-visually-hidden">来信</h1>
      <InboxToolbar
        filters={place.filters}
        update={place.update}
        clear={place.filter === '' ? undefined : place.clear}
        refresh={() => {
          place.tick();
          void list.refetch();
          void queryClient.invalidateQueries({ queryKey: ['message-days'] });
          void notes.refetch();
          // The open letter is read on its own.
          void queryClient.invalidateQueries({ queryKey: ['message'] });
        }}
        refreshing={list.isFetching}
      />
      <LetterDays letters={letters} place={place} />
      <div className="letters">
        <LetterList
          groups={groups}
          now={now}
          openName={openName}
          onOpen={(name) => {
            if (narrow) void navigate(`/messages/${encodeURIComponent(idOf(name))}`);
            else place.select(idOf(name));
          }}
          paging={{ previous: place.previous, next: after ? () => place.next(after) : undefined }}
        >
          <NoLetters letters={letters} place={place} />
        </LetterList>
        {!narrow && (
          <LetterReader
            id={openName === null ? null : idOf(openName)}
            note={notes.data?.notes.find((note) => note.message === openName)}
          />
        )}
      </div>
    </>
  );
}

/** The search box and the filters, each kept in the URL. */
function InboxToolbar({
  filters,
  update,
  clear,
  refresh,
  refreshing,
}: {
  filters: Filters;
  update: (key: string, value: string) => void;
  clear: (() => void) | undefined;
  refresh: () => void;
  refreshing: boolean;
}) {
  // The search box follows the URL's query whenever that changes (back, forward, a cleared filter).
  const [search, setSearch] = useState(filters.q);
  const [searchOf, setSearchOf] = useState(filters.q);
  if (searchOf !== filters.q) {
    setSearchOf(filters.q);
    setSearch(filters.q);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    update('q', search.trim());
  }
  return (
    <form className="letter-tools" role="search" onSubmit={submit}>
      <TextField
        aria-label="搜索邮件"
        type="search"
        enterKeyHint="search"
        placeholder="搜主题、发件人或正文开头，按回车"
        icon={<Search size={16} aria-hidden="true" />}
        value={search}
        onChange={setSearch}
      />
      <Select<string>
        label="投递状态"
        size="s"
        value={filters.status}
        options={DELIVERY_FILTERS}
        onChange={(value) => update('status', value)}
      />
      <Select<string>
        label="解析状态"
        size="s"
        value={filters.parseState}
        options={PARSE_FILTERS}
        onChange={(value) => update('parse_state', value)}
      />
      <Checkbox checked={filters.attachment} onChange={(checked) => update('has_attachment', checked ? 'true' : '')}>
        有附件
      </Checkbox>
      {clear && <LinkButton onClick={clear}>清除筛选</LinkButton>}
      <IconButton label="刷新" icon={<RefreshCw size={16} />} disabled={refreshing} onClick={refresh} />
    </form>
  );
}

/** An empty inbox: nothing matched the filters, or no mail has arrived yet. */
function InboxEmpty({
  filtered,
  receiveAddress,
  clear,
}: {
  filtered: boolean;
  receiveAddress: string | undefined;
  clear: () => void;
}) {
  return (
    <Empty
      title={filtered ? '没有符合条件的邮件' : '等待第一封邮件'}
      detail={filtered ? '调整搜索词或筛选条件后再试。' : '复制收信地址，并在 Gmail 或 Exchange 中设置转发。'}
      action={
        filtered ? (
          <Button variant="secondary" onClick={clear}>
            清除筛选
          </Button>
        ) : receiveAddress ? (
          <CopyButton value={receiveAddress} label="复制收信地址" />
        ) : undefined
      }
    />
  );
}
