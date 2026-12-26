import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { Inbox, RefreshCw, Settings } from 'lucide-react';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import type { MailCategory } from '@ziyixi/proto/tasks/ui/v1/mail_pb';
import type { MailItem } from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';
import { MailCategoriesDialog } from '@ziyixi/planning-ui/MailCategories';
import { closeOnBack, onScrimPress } from '@ziyixi/ui-kit/plain';
import { api, type Catalog, describeError } from './api';
import { categoryActions, mailApi } from './mail-api';
import { removeQueryParameter } from './routes';
import type { NoticeOptions } from './useTaskActions';
import { ConfirmCard } from './components/ConfirmCard';
import { Dialog } from './components/Dialog';
import { MailRow, type MailSummary } from './components/MailRow';
import './mail.css';

function Categories({ catalog, onClose, onSaved }: { catalog: Catalog; onClose: () => void; onSaved: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const dismiss = useEffectEvent(() => onClose());
  useEffect(() => {
    if (!dialog.current) return;
    dialog.current.showModal();
    const stop = onScrimPress(dialog.current, () => dismiss());
    const release = closeOnBack(() => dismiss());
    return () => {
      stop();
      release();
    };
  }, []);
  return (
    // surface: mail.categories
    <dialog ref={dialog} className="dialog native-mail-categories" aria-labelledby={heading} onCancel={onClose}>
      <MailCategoriesDialog
        headingId={heading}
        labels={catalog.labels.map((label) => ({
          id: label.id,
          name: label.title,
        }))}
        language="en"
        busy={false}
        actions={categoryActions}
        describeError={describeError}
        onClose={onClose}
        onSaved={onSaved}
      />
    </dialog>
  );
}

/** A later page adds only the mail the list does not hold yet. */
function appendNew(current: MailItem[], incoming: MailItem[]) {
  return [...current, ...incoming.filter((item) => !current.some((old) => old.id === item.id))];
}

type ConvertRequest = Parameters<typeof api.convertMailItem>[0];
type Summaries = Map<string, MailSummary>;
type Report = (message: string, options?: NoticeOptions) => void;

/** On return, read the pages the owner had opened, keeping them in place until all results arrive. */
async function readMail(pageToken: string, pages: number) {
  let page = await mailApi.listMailItems({ pageSize: 50, pageToken });
  let items = page.mailItems;
  let read = 1;
  while (read < pages && page.nextPageToken) {
    page = await mailApi.listMailItems({ pageSize: 50, pageToken: page.nextPageToken });
    items = appendNew(items, page.mailItems);
    read++;
  }
  return { items, nextPage: page.nextPageToken, pages: read };
}

/**
 * The mail and the categories. The mail is Todofy's and the categories Tasks': read together; a later page reads
 * only mail, and only the latest read lands.
 */
function useMailList() {
  const [items, setItems] = useState<MailItem[]>([]);
  const [categories, setCategories] = useState<MailCategory[]>([]);
  const [categoriesEtag, setCategoriesEtag] = useState('');
  const [nextPage, setNextPage] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [moreError, setMoreError] = useState('');
  const pages = useRef(1);
  const readGeneration = useRef(0);
  // Only the latest read lands; the first one starts in the loading state the page opens with.
  const fetchPage = useCallback((pageToken: string) => {
    const generation = ++readGeneration.current;
    // The mail is Todofy's and the categories Tasks': read together; a later page reads only mail.
    return Promise.all([
      readMail(pageToken, pageToken ? 1 : pages.current),
      pageToken ? undefined : api.getMailCategories({ name: 'mailCategories' }),
    ])
      .then(([result, saved]) => {
        if (generation !== readGeneration.current) return false;
        pages.current = pageToken ? pages.current + 1 : result.pages;
        setItems((current) => (pageToken ? appendNew(current, result.items) : result.items));
        if (saved) {
          setCategories(saved.categories);
          setCategoriesEtag(saved.etag);
        }
        setNextPage(result.nextPage);
        return true;
      })
      .catch((reason: unknown) => {
        if (generation === readGeneration.current) {
          if (pageToken) setMoreError(describeError(reason));
          else setError(describeError(reason));
        }
        return false;
      })
      .finally(() => {
        if (generation === readGeneration.current) setLoading(false);
      });
  }, []);
  const read = useCallback(
    (pageToken = '') => {
      setLoading(true);
      setError('');
      setMoreError('');
      return fetchPage(pageToken);
    },
    [fetchPage],
  );
  useEffect(() => {
    void fetchPage('');
    return () => {
      readGeneration.current += 1;
    };
  }, [fetchPage]);
  return { items, setItems, categories, categoriesEtag, nextPage, loading, error, moreError, setError, read };
}

/** Each mail's summary, read when it is first expanded or linked; a failed read can be retried. */
function useSummaries() {
  const [summaries, setSummaries] = useState<Summaries>(new Map());
  const readSummary = useCallback(async (id: string, quiet = false) => {
    if (!quiet) setSummaries((current) => new Map(current).set(id, { loading: true }));
    try {
      const result = await mailApi.getMailItem({ name: `mailItems/${id}` });
      setSummaries((current) => new Map(current).set(id, { text: result.summary }));
    } catch (reason) {
      setSummaries((current) => new Map(current).set(id, { error: describeError(reason) }));
    }
  }, []);
  return { summaries, setSummaries, readSummary };
}

/**
 * Filing a mail creates (or moves) its Inbox task under a request ID kept for a retry until the server rejects it;
 * deleting removes mail and summaries, never tasks.
 */
function useMailActions({
  list,
  setSummaries,
  onTaskCreated,
  report,
}: {
  list: ReturnType<typeof useMailList>;
  setSummaries: Dispatch<SetStateAction<Summaries>>;
  onTaskCreated: () => void;
  report: Report;
}) {
  const { categoriesEtag, setItems, setError } = list;
  const [busy, setBusy] = useState('');
  const [deletion, setDeletion] = useState<string[]>();
  const fileRequests = useRef(new Map<string, ConvertRequest>());
  async function file(item: MailItem, category?: MailCategory) {
    if (busy) return;
    const request = fileRequests.current.get(item.id) ?? {
      eventId: item.id,
      etag: item.etag,
      requestId: crypto.randomUUID(),
      categoryId: category?.id ?? '',
      categoriesEtag: category ? categoriesEtag : '',
    };
    fileRequests.current.set(item.id, request);
    setBusy(item.id);
    report('');
    setError('');
    try {
      const task = await api.convertMailItem(request);
      if (!task.id) throw new Error('Unconfirmed task creation');
      setItems((current) => current.filter((value) => value.id !== item.id));
      fileRequests.current.delete(item.id);
      setSummaries((current) => {
        const next = new Map(current);
        next.delete(item.id);
        return next;
      });
      report(item.taskId ? 'Task moved to Inbox.' : 'Task created in Inbox.', { taskId: task.id });
      onTaskCreated();
    } catch (reason) {
      if (reason instanceof RpcStatusError && [400, 409].includes(reason.status.httpStatus))
        fileRequests.current.delete(item.id);
      report(describeError(reason), { failed: true });
    } finally {
      setBusy('');
    }
  }
  async function remove() {
    if (!deletion || busy) return;
    setBusy('delete');
    report('');
    setError('');
    try {
      const result = await mailApi.deleteMailSummaries({ eventIds: deletion });
      const deleted = new Set(result.deletedEventIds);
      setItems((current) => current.filter((item) => !deleted.has(item.id)));
      setSummaries((current) => new Map([...current].filter(([id]) => !deleted.has(id))));
      setDeletion(undefined);
      report(
        result.keptEventIds.length
          ? 'Some emails changed. Refresh before deleting them.'
          : 'Mail deleted. Existing tasks were kept.',
      );
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setBusy('');
    }
  }
  return { busy, deletion, setDeletion, fileRequests, file, remove };
}

/** The categories a mail can be filed under: those whose label still exists. */
function categoryChoices(categories: MailCategory[], catalog: Catalog) {
  return categories.flatMap((category) => {
    const label = catalog.labels.find((value) => value.id === category.labelId);
    return label ? [{ category, label }] : [];
  });
}

/** Mail categories, Refresh and Delete shown (at most 200 at once). */
function MailToolbar({
  busy,
  loading,
  count,
  onSettings,
  onRefresh,
  onDeleteShown,
}: {
  busy: boolean;
  loading: boolean;
  count: number;
  onSettings: () => void;
  onRefresh: () => void;
  onDeleteShown: () => void;
}) {
  return (
    <div className="native-mail-toolbar">
      <button className="icon-button" aria-label="Mail categories" disabled={busy} onClick={onSettings}>
        <Settings size={17} />
      </button>
      <button
        className="icon-button view-refresh"
        aria-label="Refresh mail"
        disabled={loading || busy}
        onClick={onRefresh}
      >
        <RefreshCw size={17} />
      </button>
      <button className="text-button" disabled={!count || busy} onClick={onDeleteShown}>
        Delete shown
      </button>
    </div>
  );
}

/** While the first read runs, a loading line; once it is done with nothing to show, the empty state. */
function MailEmpty({ loading, error }: { loading: boolean; error: string }) {
  if (loading) return <p className="loading-state">Loading mail…</p>;
  if (error) return null;
  return (
    <div className="empty-state">
      <Inbox />
      <h2>No mail to review</h2>
      <p>Incoming email stays here until you decide what to do.</p>
    </div>
  );
}

function DeleteMailDialog({
  count,
  error,
  busy,
  deleting,
  onCancel,
  onDelete,
}: {
  count: number;
  error: string;
  busy: boolean;
  deleting: boolean;
  onCancel: () => void;
  onDelete: () => void;
}) {
  return (
    // surface: confirm.delete-mail
    <ConfirmCard
      title={`Delete ${count === 1 ? 'email' : `${count} emails`}?`}
      remove={deleting ? 'Deleting…' : 'Delete mail'}
      busy={busy}
      error={error}
      onKeep={onCancel}
      onRemove={onDelete}
    >
      This removes the mail and its summary. Existing tasks stay.
    </ConfirmCard>
  );
}

function SummaryBody({ summary, onRetry }: { summary: MailSummary | undefined; onRetry: () => void }) {
  if (!summary || summary.loading) return <p role="status">Loading summary…</p>;
  if (summary.error)
    return (
      <p className="error-message" role="alert">
        {summary.error}
        <button className="text-button" onClick={onRetry}>
          Retry summary
        </button>
      </p>
    );
  return (
    <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{summary.text || 'No summary is available.'}</div>
  );
}

/** A mail opened from a link (`?mail=`): its summary alone, in a dialog. */
function LinkedSummary({
  summary,
  onRetry,
  onClose,
}: {
  summary: MailSummary | undefined;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    // surface: mail.summary
    <Dialog title="Mail summary" onClose={onClose}>
      <div className="task-edit-main">
        <SummaryBody summary={summary} onRetry={onRetry} />
      </div>
      <footer className="dialog-footer">
        <span className="spacer" />
        <button className="secondary-button" onClick={onClose}>
          Close
        </button>
      </footer>
    </Dialog>
  );
}

interface MailPageProps {
  catalog: Catalog;
  onTaskCreated: () => void;
  refreshRevision: number;
  report: Report;
}

/** Refresh in place, including an open summary. A pending filing or deletion finishes first. */
function useMailPage({ onTaskCreated, report, refreshRevision }: MailPageProps) {
  const list = useMailList();
  const { read } = list;
  const [expanded, setExpanded] = useState('');
  const { summaries, setSummaries, readSummary } = useSummaries();
  const actions = useMailActions({ list, setSummaries, onTaskCreated, report });
  const { busy } = actions;
  const seen = useRef(refreshRevision);
  const refresh = useCallback(
    (pageToken = '') => {
      report('');
      if (!pageToken && expanded) void readSummary(expanded, true);
      return read(pageToken);
    },
    [report, expanded, readSummary, read],
  );
  useEffect(() => {
    if (busy || seen.current === refreshRevision) return;
    seen.current = refreshRevision;
    void refresh();
  }, [busy, refreshRevision, refresh]);
  async function showSummary(item: MailItem) {
    if (expanded === item.id) {
      setExpanded('');
      return;
    }
    setExpanded(item.id);
    if (summaries.get(item.id)?.text !== undefined) return;
    await readSummary(item.id);
  }
  return { list, actions, expanded, summaries, readSummary, refresh, showSummary };
}

// feature: mail.review
// feature: mail.convert
// feature: mail.delete
export default function MailPage(props: MailPageProps) {
  const { catalog, report } = props;
  const { list, actions, expanded, summaries, readSummary, refresh, showSummary } = useMailPage(props);
  const { items, categories, nextPage, loading, error, moreError, setError } = list;
  const { busy, deletion, setDeletion, fileRequests, file, remove } = actions;
  const [settings, setSettings] = useState(false);
  const [linkedMail, setLinkedMail] = useState(() => new URL(window.location.href).searchParams.get('mail') || '');
  useEffect(() => {
    if (linkedMail) void readSummary(linkedMail);
  }, [linkedMail, readSummary]);
  function closeLinkedSummary() {
    setLinkedMail('');
    removeQueryParameter('mail');
  }
  const choices = categoryChoices(categories, catalog);
  return (
    <section className="list-view native-mail">
      <header className="view-header">
        <div>
          <h1>Mail</h1>
          <p className="view-subtitle">Read first. Create an Inbox task when you need one.</p>
        </div>
        <MailToolbar
          busy={Boolean(busy)}
          loading={loading}
          count={items.length}
          onSettings={() => setSettings(true)}
          onRefresh={() => void refresh()}
          onDeleteShown={() => setDeletion(items.slice(0, 200).map((item) => item.id))}
        />
      </header>
      {error && !deletion && (
        <p className="error-message" role="alert">
          {error}
          <button className="text-button" onClick={() => void refresh()}>
            Refresh
          </button>
        </p>
      )}
      {!items.length && <MailEmpty loading={loading} error={error} />}
      <ul className="native-mail-list">
        {items.map((item) => (
          <MailRow
            key={item.id}
            item={item}
            choices={choices}
            expanded={expanded === item.id}
            summary={summaries.get(item.id)}
            busy={Boolean(busy) || loading}
            saving={busy === item.id}
            pendingCategory={fileRequests.current.get(item.id)?.categoryId}
            onToggle={() => void showSummary(item)}
            onRetrySummary={() => void readSummary(item.id)}
            onFile={(category) => void file(item, category)}
            onDelete={() => {
              setError('');
              setDeletion([item.id]);
            }}
          />
        ))}
      </ul>
      {moreError && (
        <p className="error-message" role="alert">
          {moreError}
        </p>
      )}
      {nextPage && (
        <button
          className="text-button native-mail-more"
          disabled={loading || Boolean(busy)}
          onClick={() => void refresh(nextPage)}
        >
          {loading ? 'Loading…' : 'Load more'}
        </button>
      )}
      {settings && (
        <Categories
          catalog={catalog}
          onClose={() => setSettings(false)}
          onSaved={() => {
            setSettings(false);
            void refresh().then((ok) => {
              if (ok) report('Mail categories saved.');
            });
          }}
        />
      )}
      {deletion && (
        <DeleteMailDialog
          count={deletion.length}
          error={error}
          busy={Boolean(busy)}
          deleting={busy === 'delete'}
          onCancel={() => {
            setDeletion(undefined);
            setError('');
          }}
          onDelete={() => void remove()}
        />
      )}
      {linkedMail && (
        <LinkedSummary
          summary={summaries.get(linkedMail)}
          onRetry={() => void readSummary(linkedMail)}
          onClose={closeLinkedSummary}
        />
      )}
    </section>
  );
}
