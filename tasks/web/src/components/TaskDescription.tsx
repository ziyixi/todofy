import { useState } from 'react';
import { AlignLeft, Pencil } from 'lucide-react';
import DescriptionMarkdown from './DescriptionMarkdown';

/** Focuses a field as it mounts, as autoFocus would, without the attribute. */
const focusOnMount = (node: HTMLElement | null) => node?.focus();

// ui: task.details/description
export function TaskDescription({
  value,
  onChange,
  onDone,
  busy,
}: {
  value: string;
  onChange: (value: string) => void;
  onDone: () => Promise<boolean>;
  busy: boolean;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <section className="task-description-detail" aria-label="Task description">
      {editing ? (
        <>
          <label className="visually-hidden" htmlFor="task-description">
            Description
          </label>
          {/* ui: task.details/description.lines */}
          <textarea
            id="task-description"
            className="description-input"
            aria-label="Description"
            ref={focusOnMount}
            placeholder="Description"
            value={value}
            disabled={busy}
            onChange={(event) => onChange(event.target.value)}
            rows={5}
          />
          <button
            type="button"
            className="text-button description-done"
            disabled={busy}
            onClick={() =>
              void onDone().then((done) => {
                if (done) setEditing(false);
              })
            }
          >
            Done
          </button>
        </>
      ) : (
        <>
          {value && (
            // A double-click on the text opens the editor, as Edit description does; a link still opens on its own.
            <div
              className="description-preview"
              title={busy ? undefined : 'Double-click to edit'}
              onDoubleClick={(event) => {
                if (busy || (event.target as Element).closest('a')) return;
                window.getSelection()?.removeAllRanges();
                setEditing(true);
              }}
            >
              <DescriptionMarkdown>{value}</DescriptionMarkdown>
            </div>
          )}
          <button
            type="button"
            className="text-button description-edit"
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            {value ? <Pencil size={13} /> : <AlignLeft size={15} />}
            {value ? 'Edit description' : 'Add description'}
          </button>
        </>
      )}
    </section>
  );
}
