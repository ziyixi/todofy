import { useState } from 'react';
import { CheckCheck } from 'lucide-react';
import { api } from '../api';
import { LOCALE } from '../dates';
import { useLatestRead } from '../useLatestRead';
import { displayedTitle } from '@ziyixi/planning-ui/domain';
import type { Completion } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';

// feature: view.completed.history
// ui: lists/completed.history
export function CompletedHistory({ onOpen, timeZone }: { onOpen: (id: string) => void; timeZone: string }) {
  const [items, setItems] = useState<Completion[]>([]);
  const [nextPage, setNextPage] = useState('');
  const {
    loading: busy,
    error,
    run: read,
  } = useLatestRead({
    deps: [],
    read: (pageToken) => api.listCompletions({ pageSize: 100, pageToken }),
    settle: (result, pageToken) => {
      setItems((current) => (pageToken ? [...current, ...result.completions] : result.completions));
      setNextPage(result.nextPageToken);
    },
  });
  return (
    <section className="completion-history">
      <h2>Completion history</h2>
      <p className="muted">Includes every recorded occurrence of recurring tasks.</p>
      {error && (
        <p className="error-message" role="alert">
          {error}
          <button onClick={() => void read()} className="text-button">
            Retry
          </button>
        </p>
      )}
      {items.map((item) => (
        <button className="completion-row" key={item.id} onClick={() => onOpen(item.taskId)}>
          <CheckCheck size={17} />
          <span>{displayedTitle(item.title)}</span>
          <time>
            {item.completeTime
              ? new Date(Number(item.completeTime.seconds) * 1000).toLocaleString(LOCALE, {
                  timeZone: timeZone || undefined,
                })
              : ''}
          </time>
        </button>
      ))}
      {!busy && !error && !items.length && <p className="empty-copy">No recorded completions yet.</p>}
      {busy && (
        <p role="status" className="muted">
          Loading history…
        </p>
      )}
      {nextPage && (
        <button className="secondary-button" disabled={busy} onClick={() => void read(nextPage)}>
          Load more history
        </button>
      )}
    </section>
  );
}
