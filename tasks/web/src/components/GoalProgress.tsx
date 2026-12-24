import { useRef, useState } from 'react';
import { ExternalLink, Pencil, Trash2 } from 'lucide-react';
import type { GoalProgress as Progress } from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import { api, changedElsewhere, describeError, ReadAgain } from '../api';
import { dateLabel, todayDate } from '../dates';
import { useGoalForm } from '../useGoalForm';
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
  /** One request ID for each version of a note, so a delete whose answer was lost is sent again as the same one. */
  const request = useRef({ version: '', id: '' });
  /** After a refusal because the note changed elsewhere: the next press deletes it as it is now, if it still exists. */
  async function readAgain(note: Progress) {
    const latest = await currentNote(keyResultId, note);
    await onChanged();
    setDeleting(latest);
    throw new ReadAgain();
  }
  async function remove() {
    if (!deleting) return;
    setBusy(true);
    setError('');
    // The list may have been read again since the card opened.
    const note = entries.find((entry) => entry.id === deleting.id) ?? deleting;
    const version = `${note.name} ${note.etag}`;
    if (request.current.version !== version) request.current = { version, id: crypto.randomUUID() };
    try {
      await api
        .deleteGoalProgress({ name: note.name, etag: note.etag, requestId: request.current.id })
        .catch((reason: unknown) => {
          if (changedElsewhere(reason)) return readAgain(note);
          throw reason;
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

interface NoteDraft {
  note: string;
  evidenceUrl: string;
}

/** Progress is paged newest first. A note being edited may be on a later page. */
async function currentNote(keyResultId: string, entry: Progress) {
  let pageToken = '';
  do {
    const page = await api.listGoalProgress({ keyResultId, pageSize: 50, pageToken });
    const current = page.goalProgress.find((note) => note.id === entry.id);
    if (current) return current;
    const oldest = page.goalProgress.at(-1)?.createTime;
    if (oldest && entry.createTime && oldest.seconds < entry.createTime.seconds) break;
    pageToken = page.nextPageToken;
  } while (pageToken);
  return undefined;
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
  const { draft, change, busy, error, save, close, cancel } = useGoalForm<NoteDraft, Progress>({
    id: entry ? `note/${entry.id}` : `progress/${keyResultId}`,
    start: (current) => ({ note: current?.note ?? '', evidenceUrl: current?.evidenceUrl ?? '' }),
    reload: (current) => currentNote(keyResultId, current),
    original: entry,
    send: async (form, original, requestId) => {
      const goalProgress = { ...form, note: form.note.trim(), name: original?.name, keyResultId };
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
    },
    onClose,
  });
  return (
    // surface: progress.editor
    <Dialog title={entry ? 'Edit progress' : 'Record progress'} className="goal-editor" onClose={close}>
      <form className="goal-form" onSubmit={(event) => void save(event)}>
        <label>
          Progress note
          <textarea
            data-autofocus
            required
            rows={5}
            maxLength={4000}
            value={draft.note}
            onChange={(event) => change({ note: event.target.value })}
          />
        </label>
        <label>
          Evidence link (optional)
          <input
            type="url"
            maxLength={2000}
            placeholder="https://"
            value={draft.evidenceUrl}
            onChange={(event) => change({ evidenceUrl: event.target.value })}
          />
        </label>
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        <footer className="goal-form-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={cancel}>
            Cancel
          </button>
          <button className="primary-button" disabled={busy || !draft.note.trim()}>
            {busy ? 'Saving…' : 'Save progress'}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
