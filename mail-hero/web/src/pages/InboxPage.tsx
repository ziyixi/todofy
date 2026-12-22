import { useMemo, useState, type FormEvent } from 'react';
import { Facts } from '@ziyixi/ui-charts/react';
import { Checkbox, IconButton, LinkButton, Select, TextField } from '@ziyixi/ui-kit';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { RefreshCw, Search } from 'lucide-react';
import type { Message } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { api, filterOf, idOf, messageName } from '../api/client';
import { notesQuery, overviewQuery, settingsQuery } from '../api/queries';
import { groupLetters, lettersToday, type LetterGroup } from '../components/letters';
import { useNarrow } from '../components/useNarrow';
import { Button, CopyButton, Empty, ErrorState, Loading } from '../components/UI';
import { LetterList } from './inboxList';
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

interface Filters {
  readonly q: string;
  readonly status: string;
  readonly parseState: string;
  readonly attachment: boolean;
}

/** The inbox's filter (ListMessages, mail_hero_ui_service.proto): the search box, the two selects and the checkbox. */
function inboxFilter({ q, status, parseState, attachment }: Filters): string {
  return filterOf(q, [
    status && `delivery_state = ${status.toUpperCase()}`,
    parseState && `parse_state = ${parseState.toUpperCase()}`,
    attachment && 'has_attachments = true',
  ]);
}

/** The inbox's place in the URL (filters, page and the open letter) and the page cursors that led there. */
function useInboxLocation() {
  const [params, setParams] = useSearchParams();
  const [cursorHistory, setCursorHistory] = useState<string[]>([]);
  const cursor = params.get('page') || '';
  const filters: Filters = {
    q: params.get('q') || '',
    status: params.get('status') || '',
    parseState: params.get('parse_state') || '',
    attachment: params.get('has_attachment') === 'true',
  };
  function go(changes: Record<string, string>) {
    const next = new URLSearchParams(params);
    next.delete('selected');
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next);
  }
  return {
    filters,
    filtered: inboxFilter(filters) !== '',
    cursor,
    selected: params.get('selected'),
    /** A changed filter starts at the first page. */
    update: (key: string, value: string) => {
      setCursorHistory([]);
      go({ [key]: value, page: '' });
    },
    clear: () => {
      setCursorHistory([]);
      setParams({});
    },
    select: (id: string) => go({ selected: id }),
    next: (nextCursor: string) => {
      setCursorHistory([...cursorHistory, cursor]);
      go({ page: nextCursor });
    },
    previous: cursorHistory.length
      ? () => {
          setCursorHistory(cursorHistory.slice(0, -1));
          go({ page: cursorHistory.at(-1) ?? '' });
        }
      : undefined,
  };
}

/** The page's letters, and what the neighbours know of them: the list waits for both, so it is grouped once. */
function useLetters(filters: Filters, cursor: string) {
  const list = useQuery({
    queryKey: ['messages', filters.q, filters.status, filters.parseState, filters.attachment, cursor],
    queryFn: () => api.listMessages({ filter: inboxFilter(filters), pageToken: cursor, pageSize: 100 }),
  });
  const messages = list.data?.messages ?? NO_MESSAGES;
  const notes = useQuery(notesQuery(messages.map((message) => message.name)));
  const groups = useMemo(() => groupLetters(messages, notes.data), [messages, notes.data]);
  const pending = list.isPending || (messages.length > 0 && notes.isPending);
  return {
    list,
    messages,
    notes,
    pending,
    groups: pending ? NO_GROUPS : groups,
    /** The token of the next page, '' on the last one. */
    after: list.data?.nextPageToken ?? '',
    /** The clock the page reads by: when the list was answered. */
    now: list.dataUpdatedAt,
  };
}
type Letters = ReturnType<typeof useLetters>;
type Place = ReturnType<typeof useInboxLocation>;

function InboxFacts({ letters, place }: { letters: Letters; place: Place }) {
  const { list, messages, after, now } = letters;
  const overview = useQuery(overviewQuery);
  // A filtered or an older page says nothing about today.
  const whole = !place.filtered && !place.cursor && list.isSuccess;
  return (
    <Facts
      items={[
        ...(whole ? [{ name: '今天', value: lettersToday(messages, after !== '', now) }] : []),
        ...(overview.data ? [{ name: '一共', value: `${overview.data.messageCount.toLocaleString('zh-CN')} 封` }] : []),
        { name: '要动手的', value: '在 Tasks 里' },
      ]}
    />
  );
}

/** What stands in for the letters while they load, when they cannot be read and when there are none. */
function NoLetters({ letters: { list, messages, pending }, place }: { letters: Letters; place: Place }) {
  const settings = useQuery(settingsQuery);
  if (list.isError) return <ErrorState error={list.error} retry={() => void list.refetch()} />;
  if (pending) return <Loading label="正在读取邮件…" />;
  if (messages.length > 0) return null;
  return <InboxEmpty filtered={place.filtered} receiveAddress={settings.data?.receiveAddress} clear={place.clear} />;
}

export default function InboxPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const narrow = useNarrow();
  const place = useInboxLocation();
  const letters = useLetters(place.filters, place.cursor);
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
      <InboxFacts letters={letters} place={place} />
      <InboxToolbar
        filters={place.filters}
        update={place.update}
        clear={place.filtered ? place.clear : undefined}
        refresh={() => {
          void list.refetch();
          void notes.refetch();
          // The open letter is read on its own.
          void queryClient.invalidateQueries({ queryKey: ['message'] });
        }}
        refreshing={list.isFetching}
      />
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
