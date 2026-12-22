import { useState, type FormEvent } from 'react';
import { ExternalLink, Pencil, Trash2 } from 'lucide-react';
import type { GoalProgress as Progress } from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import { api, describeError } from '../api';
import { dateLabel, todayDate } from '../dates';
import { useRetriedWrite } from '../useRetriedWrite';
import { ConfirmCard } from './ConfirmCard';
import { Dialog } from './Dialog';
import DescriptionMarkdown from './DescriptionMarkdown';

export function goalDate(time?: { seconds: bigint }, timeZone?: string) {
  if (!time) return '';
  const zone = timeZone || undefined;
  return dateLabel(todayDate(new Date(Number(time.seconds) * 1000), zone), todayDate(new Date(), zone));
}

/** One progress note: its date with Edit and Delete, the note, and its evidence link. */
function ProgressEntry({
  entry,
  timeZone,
  onEdit,
  onDelete,
}: {
  entry: Progress;
  timeZone: string;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <li>
      <div className="goal-progress-date">
        <time>{goalDate(entry.createTime, timeZone)}</time>
        <div className="goal-progress-actions">
          <button
            className="icon-button"
            aria-label={`Edit progress from ${goalDate(entry.createTime, timeZone)}`}
            onClick={onEdit}
          >
            <Pencil size={13} />
          </button>
          <button
            className="icon-button"
            aria-label={`Delete progress from ${goalDate(entry.createTime, timeZone)}`}
            onClick={onDelete}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      <div className="goal-progress-note description-preview">
        <DescriptionMarkdown>{entry.note}</DescriptionMarkdown>
      </div>
      {entry.evidenceUrl && (
        <a className="goal-evidence" href={entry.evidenceUrl} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={13} />
          View evidence
        </a>
      )}
    </li>
  );
}

// feature: goals.progress
// feature: goals.progress.edit
// ui: goals/notes
export function GoalProgress({
  keyResultId,
  entries,
  nextPage,
  loading,
  timeZone,
  onMore,
  onChanged,
}: {
  keyResultId: string;
  entries: readonly Progress[];
  nextPage: string;
  loading: boolean;
  timeZone: string;
  onMore: () => void;
  onChanged: () => Promise<void>;
}) {
  const [editor, setEditor] = useState<{ entry?: Progress }>();
  const [deleting, setDeleting] = useState<Progress>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deleteRequest, setDeleteRequest] = useState('');
  async function remove() {
    if (!deleting) return;
    setBusy(true);
    setError('');
    try {
      await api.deleteGoalProgress({
        name: deleting.name,
        etag: deleting.etag,
        requestId: deleteRequest,
      });
      await onChanged();
      setDeleting(undefined);
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="goal-progress" aria-labelledby="goal-progress-heading">
      <h3 id="goal-progress-heading">Recent progress</h3>
      {!entries.length && (
        <p className="goal-muted" role={loading ? 'status' : undefined}>
          {loading ? 'Loading progress…' : 'No progress recorded yet. Add a note when you have something to report.'}
        </p>
      )}
      <ol className="goal-progress-list">
        {entries.map((entry) => (
          <ProgressEntry
            key={entry.id}
            entry={entry}
            timeZone={timeZone}
            onEdit={() => setEditor({ entry })}
            onDelete={() => {
              setError('');
              setDeleteRequest(crypto.randomUUID());
              setDeleting(entry);
            }}
          />
        ))}
      </ol>
      {nextPage && (
        <button className="text-button" onClick={onMore} disabled={loading}>
          {loading ? 'Loading…' : 'More progress'}
        </button>
      )}
      <button className="primary-button goal-record-progress" onClick={() => setEditor({})}>
        Record progress
      </button>
      <p className="goal-footnote">Task completion is recorded separately. Confirm results here.</p>
      {editor && (
        <ProgressEditor
          keyResultId={keyResultId}
          entry={editor.entry}
          onClose={() => setEditor(undefined)}
          onSaved={onChanged}
        />
      )}
      {deleting && (
        // surface: confirm.delete-progress
        <ConfirmCard
          title="Delete progress note?"
          remove={busy ? 'Deleting…' : 'Delete note'}
          busy={busy}
          error={error}
          onKeep={() => setDeleting(undefined)}
          onRemove={() => void remove()}
        >
          This removes the note and its evidence link.
        </ConfirmCard>
      )}
    </section>
  );
}

function ProgressEditor({
  keyResultId,
  entry,
  onClose,
  onSaved,
}: {
  keyResultId: string;
  entry?: Progress;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [note, setNote] = useState(entry?.note ?? '');
  const [evidenceUrl, setEvidenceUrl] = useState(entry?.evidenceUrl ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const retried = useRetriedWrite<{ note: string; evidenceUrl: string }, Progress>();
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await retried.write({ note: note.trim(), evidenceUrl }, entry, async (form, original, requestId) => {
        const goalProgress = { ...form, name: original?.name, keyResultId };
        const saved = original
          ? await api.updateGoalProgress({
              goalProgress,
              requestId,
              etag: original.etag,
              updateMask: { paths: ['note', 'evidence_url'] },
            })
          : await api.createGoalProgress({ goalProgress, requestId });
        await onSaved();
        return saved;
      });
      onClose();
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    // surface: progress.editor
    <Dialog title={entry ? 'Edit progress' : 'Record progress'} className="goal-editor" onClose={onClose}>
      <form className="goal-form" onSubmit={(event) => void save(event)}>
        <label>
          Progress note
          <textarea
            data-autofocus
            required
            rows={5}
            maxLength={4000}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <label>
          Evidence link (optional)
          <input
            type="url"
            maxLength={2000}
            placeholder="https://"
            value={evidenceUrl}
            onChange={(event) => setEvidenceUrl(event.target.value)}
          />
        </label>
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        <footer className="goal-form-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="primary-button" disabled={busy || !note.trim()}>
            {busy ? 'Saving…' : 'Save progress'}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
