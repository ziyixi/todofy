import { useState, type FormEvent } from 'react';
import { Checkbox, Select } from '@ziyixi/ui-kit';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router';
import {
  ArrowRight,
  ArrowUpRight,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Filter,
  Inbox,
  Paperclip,
  RefreshCw,
  Search,
  Send,
  X,
} from 'lucide-react';
import { Delivery_State } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { Message_DeliveryState, Message_ParseState, type Message } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { api, enumName, filterOf, idOf, loadMessage, timeOf, type MessageView } from '../api/client';
import type { Overview } from '@ziyixi/proto/mailhero/ui/v2/settings_pb';
import { overviewQuery, settingsQuery } from '../api/queries';
import {
  Button,
  Card,
  CopyButton,
  Empty,
  ErrorState,
  formatBytes,
  formatDate,
  Loading,
  PageHead,
  Status,
} from '../components/UI';
import { messageParseNotice, messageSender, messageSubject } from '../components/messageDisplay';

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

function MessageRow({ message, active, onSelect }: { message: Message; active: boolean; onSelect: () => void }) {
  const parseNotice = messageParseNotice(message);
  return (
    <button
      type="button"
      className={`message-row ${active ? 'message-row-active' : ''} ${!message.read ? 'message-row-unread' : ''}`}
      onClick={onSelect}
    >
      <span className="avatar">{(message.sender || '?').trim().charAt(0).toUpperCase()}</span>
      <span className="message-row-main">
        <span className="message-row-top">
          <span className="sender">{messageSender(message)}</span>
          <time>{formatDate(timeOf(message.receiveTime))}</time>
        </span>
        <span className="message-subject">
          {messageSubject(message)}
          {message.hasAttachments && <Paperclip size={14} aria-label="有附件" />}
        </span>
        <span className="message-preview">{message.snippet || parseNotice?.detail || '点击查看邮件内容'}</span>
      </span>
      <span className="message-row-state">
        {parseNotice ? (
          <Status state={enumName(Message_ParseState, message.parseState)} kind="parse" />
        ) : (
          <Status state={enumName(Message_DeliveryState, message.deliveryState)} />
        )}
      </span>
    </button>
  );
}

/** The inbox's filter (ListMessages, mail_hero_ui_service.proto): the search box and the three selects. */
function inboxFilter(q: string, status: string, parseState: string, attachment: boolean): string {
  return filterOf(q, [
    status && `delivery_state = ${status.toUpperCase()}`,
    parseState && `parse_state = ${parseState.toUpperCase()}`,
    attachment && 'has_attachments = true',
  ]);
}

/** The inbox's place in the URL (filters, page and selection) and the page cursors that led there. */
function useInboxLocation() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [cursorHistory, setCursorHistory] = useState<string[]>([]);
  const cursor = params.get('page') || '';
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    next.delete('page');
    next.delete('selected');
    setCursorHistory([]);
    setParams(next);
  }
  function select(id: string) {
    if (window.matchMedia('(max-width: 900px)').matches) {
      void navigate(`/messages/${encodeURIComponent(id)}`);
      return;
    }
    const next = new URLSearchParams(params);
    next.set('selected', id);
    setParams(next);
  }
  function nextPage(nextCursor: string) {
    if (!nextCursor) return;
    setCursorHistory([...cursorHistory, cursor]);
    const next = new URLSearchParams(params);
    next.set('page', nextCursor);
    next.delete('selected');
    setParams(next);
  }
  function previousPage() {
    if (!cursorHistory.length) return;
    const stack = [...cursorHistory];
    const previous = stack.pop() || '';
    setCursorHistory(stack);
    const next = new URLSearchParams(params);
    if (previous) next.set('page', previous);
    else next.delete('page');
    next.delete('selected');
    setParams(next);
  }
  return { params, setParams, cursor, hasPrevious: cursorHistory.length > 0, update, select, nextPage, previousPage };
}

export default function InboxPage() {
  const { params, setParams, cursor, hasPrevious, update, select, nextPage, previousPage } = useInboxLocation();
  const selected = params.get('selected');
  const q = params.get('q') || '';
  const status = params.get('status') || '';
  const parseState = params.get('parse_state') || '';
  const attachment = params.get('has_attachment') === 'true';
  const filtered = !!(q || status || parseState || attachment);
  // The search box follows the URL's query whenever that changes (back, forward, a cleared filter).
  const [search, setSearch] = useState(q);
  const [searchOf, setSearchOf] = useState(q);
  if (searchOf !== q) {
    setSearchOf(q);
    setSearch(q);
  }
  const messages = useQuery({
    queryKey: ['messages', q, status, parseState, attachment, cursor],
    queryFn: () =>
      api.listMessages({ filter: inboxFilter(q, status, parseState, attachment), pageToken: cursor, pageSize: 50 }),
  });
  const overview = useQuery(overviewQuery);
  const settings = useQuery(settingsQuery);
  // The preview pane: the message, its content and its latest delivery (whose effective state says whether it waits paused).
  const detail = useQuery({
    queryKey: ['message', selected, 'preview'],
    queryFn: () => loadMessage(selected!, 1),
    enabled: !!selected,
  });
  const items = messages.data?.messages || [];
  const nextCursor = messages.data?.nextPageToken || '';
  function submitSearch(event: FormEvent) {
    event.preventDefault();
    update('q', search.trim());
  }

  return (
    <>
      <PageHead
        eyebrow="INBOX · 个人邮件入口"
        title="收件箱"
        description="转发到你的专属地址，所有邮件与投递结果都在这里。"
        action={
          <div className="head-actions">
            <Button
              variant="secondary"
              disabled={messages.isFetching || overview.isFetching}
              onClick={() => {
                void messages.refetch();
                void overview.refetch();
                if (selected) void detail.refetch();
              }}
            >
              <RefreshCw size={16} /> 刷新
            </Button>
            <Link to="/setup" className="button button-secondary">
              <ArrowUpRight size={16} /> 接入邮箱
            </Link>
          </div>
        }
      />
      <MetricGrid overview={overview.data} />
      <InboxToolbar
        search={search}
        setSearch={setSearch}
        submit={submitSearch}
        update={update}
        status={status}
        parseState={parseState}
        attachment={attachment}
      />
      <p id="mail-search-scope" className="muted small">
        搜索主题、发件人及正文前 16 KiB；邮件详情保留完整正文。
      </p>
      <div className="inbox-grid">
        <Card className="inbox-list-card">
          <div className="list-caption">
            <div>
              <h2>邮件列表</h2>
              <span>{filtered ? '筛选结果' : '最近收到的邮件'}</span>
            </div>
            <span>{items.length} 封</span>
          </div>
          {messages.isPending ? (
            <Loading label="正在读取邮件…" />
          ) : messages.isError ? (
            <ErrorState error={messages.error} retry={() => void messages.refetch()} />
          ) : items.length === 0 ? (
            <InboxEmpty
              filtered={filtered}
              receiveAddress={settings.data?.receiveAddress}
              clear={() => {
                setSearch('');
                setParams({});
              }}
            />
          ) : (
            <div className="message-list">
              {items.map((message) => (
                <MessageRow
                  key={message.name}
                  message={message}
                  active={selected === idOf(message.name)}
                  onSelect={() => select(idOf(message.name))}
                />
              ))}
            </div>
          )}
          <Pager
            hasPrevious={hasPrevious}
            hasNext={!!nextCursor}
            previous={previousPage}
            next={() => nextPage(nextCursor)}
          />
        </Card>
        <PreviewPane selected={selected} detail={detail} />
      </div>
    </>
  );
}

/** The mailbox totals from the overview. */
function MetricGrid({ overview }: { overview: Overview | undefined }) {
  return (
    <div className="metric-grid">
      <div className="metric-card">
        <span className="metric-label">已收邮件</span>
        <strong>{overview?.messageCount ?? '—'}</strong>
        <span>原件与处理状态已保存</span>
        <Inbox size={21} />
      </div>
      <div className="metric-card">
        <span className="metric-label">等待交付</span>
        <strong>{overview?.pendingDeliveryCount ?? '—'}</strong>
        <span>按限流计划处理</span>
        <Send size={21} />
      </div>
      <div className="metric-card">
        <span className="metric-label">需要处理</span>
        <strong>{overview?.failedDeliveryCount ?? '—'}</strong>
        <span>失败邮件和投递</span>
        <Filter size={21} />
      </div>
      <div className="metric-card">
        <span className="metric-label">邮件存储</span>
        <strong>{formatBytes(overview?.logicalBytes)}</strong>
        <span>
          {overview?.logicalLimitBytes ? `上限 ${formatBytes(overview.logicalLimitBytes)}` : '原件与投递记录'}
        </span>
        <CalendarDays size={21} />
      </div>
    </div>
  );
}

/** The search box and the filters, each kept in the URL. */
function InboxToolbar({
  search,
  setSearch,
  submit,
  update,
  status,
  parseState,
  attachment,
}: {
  search: string;
  setSearch: (value: string) => void;
  submit: (event: FormEvent) => void;
  update: (key: string, value: string) => void;
  status: string;
  parseState: string;
  attachment: boolean;
}) {
  return (
    <div className="inbox-toolbar">
      <form onSubmit={submit} className="search-box">
        <Search size={18} />
        <input
          aria-label="搜索邮件"
          aria-describedby="mail-search-scope"
          placeholder="搜索主题、发件人或正文开头…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        {search && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => {
              setSearch('');
              update('q', '');
            }}
          >
            <X size={16} />
          </button>
        )}
        <button type="submit" className="search-submit">
          搜索
        </button>
      </form>
      <div className="filter-row">
        <Select<string>
          label="投递状态"
          size="s"
          value={status}
          options={DELIVERY_FILTERS}
          onChange={(value) => update('status', value)}
        />
        <Select<string>
          label="解析状态"
          size="s"
          value={parseState}
          options={PARSE_FILTERS}
          onChange={(value) => update('parse_state', value)}
        />
        <Checkbox checked={attachment} onChange={(checked) => update('has_attachment', checked ? 'true' : '')}>
          有附件
        </Checkbox>
      </div>
    </div>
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
        !filtered && receiveAddress ? (
          <CopyButton value={receiveAddress} label="复制收信地址" />
        ) : (
          <Button variant="secondary" onClick={clear}>
            清除筛选
          </Button>
        )
      }
    />
  );
}

function Pager({
  hasPrevious,
  hasNext,
  previous,
  next,
}: {
  hasPrevious: boolean;
  hasNext: boolean;
  previous: () => void;
  next: () => void;
}) {
  if (!hasPrevious && !hasNext) return null;
  return (
    <div className="pagination">
      <Button variant="quiet" disabled={!hasPrevious} onClick={previous}>
        <ChevronLeft size={16} /> 上一页
      </Button>
      <span>每页最多 50 封</span>
      <Button variant="quiet" disabled={!hasNext} onClick={next}>
        下一页 <ChevronRight size={16} />
      </Button>
    </div>
  );
}

/** The selected message's preview, or a hint to select one. */
function PreviewPane({ selected, detail }: { selected: string | null; detail: UseQueryResult<MessageView> }) {
  return (
    <Card className="preview-card">
      {!selected ? (
        <div className="preview-placeholder">
          <div className="preview-placeholder-icon">
            <MailPreviewIcon />
          </div>
          <h2>选择一封邮件</h2>
          <p>
            这里会显示正文、附件和投递状态。
            <br />
            邮件详情中还有原件与完整时间线。
          </p>
        </div>
      ) : detail.isPending ? (
        <Loading label="正在读取邮件…" />
      ) : detail.isError ? (
        <ErrorState error={detail.error} retry={() => void detail.refetch()} />
      ) : (
        <MessagePreview id={selected} view={detail.data} />
      )}
    </Card>
  );
}

function MessagePreview({ id, view }: { id: string; view: MessageView }) {
  const previewNotice = messageParseNotice(view.message);
  const latest = view.deliveries[0];
  const previewState = latest
    ? enumName(Delivery_State, latest.effectiveState)
    : enumName(Message_DeliveryState, view.message.deliveryState);
  return (
    <>
      <div className="preview-top">
        <Status state={enumName(Message_ParseState, view.message.parseState)} kind="parse" />
        <Link to={`/messages/${encodeURIComponent(id)}`} className="text-link">
          完整详情 <ArrowRight size={15} />
        </Link>
      </div>
      <h2 className="preview-subject">{messageSubject(view.message)}</h2>
      <div className="preview-meta">
        <div>
          <strong>发件人</strong>
          <span>{messageSender(view.message)}</span>
        </div>
        <div>
          <strong>收到时间</strong>
          <span>{formatDate(timeOf(view.message.receiveTime))}</span>
        </div>
      </div>
      <div className="preview-body">
        {view.message.contentDeleteTime ? (
          <p>内容已删除。</p>
        ) : view.content.text ? (
          <pre>{view.content.text}</pre>
        ) : (
          <p>{previewNotice?.detail || '暂无可显示的纯文本正文。请打开完整详情查看原件或安全 HTML。'}</p>
        )}
      </div>
      <div className="preview-bottom">
        <Status state={previewState} />
        {view.content.attachments.length ? (
          <span>
            <Paperclip size={15} /> {view.content.attachments.length} 个附件
          </span>
        ) : (
          <span>{previewNotice ? '附件信息尚未解析' : '无附件'}</span>
        )}
      </div>
    </>
  );
}

function MailPreviewIcon() {
  return <Inbox size={29} strokeWidth={1.6} />;
}
