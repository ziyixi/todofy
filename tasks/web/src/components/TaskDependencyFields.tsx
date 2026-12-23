import { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { api, changedElsewhere, describeError, type Task } from '../api';

/** Focuses a field as it mounts, as autoFocus would, without the attribute. */
const focusOnMount = (node: HTMLElement | null) => node?.focus();

/** Search results the task can wait for: not itself, nor a task it already waits for. */
function candidates(tasks: Task[], taskId: string, dependencies: Task['dependencies']) {
  return tasks.filter((value) => value.id !== taskId && !dependencies.some((edge) => edge.prerequisiteId === value.id));
}

/** The prerequisite search: Enter takes the first result, Escape or Cancel closes it. */
function DependencyPicker({
  query,
  setQuery,
  results,
  saving,
  close,
  choose,
}: {
  query: string;
  setQuery: (query: string) => void;
  results: Task[];
  saving: boolean;
  close: () => void;
  choose: (id: string) => void;
}) {
  return (
    <>
      <input
        className="task-dependency-search"
        aria-label="Search prerequisites"
        placeholder="Search tasks to wait for…"
        ref={focusOnMount}
        value={query}
        maxLength={200}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (results[0]) choose(results[0].id);
          }
        }}
      />
      <div className="task-dependency-results" role="listbox" aria-label="Prerequisite tasks">
        {results.map((value) => (
          <button
            type="button"
            role="option"
            aria-selected={false}
            key={value.id}
            disabled={saving}
            onClick={() => choose(value.id)}
          >
            {value.title}
          </button>
        ))}
      </div>
      {query.trim() && !results.length && <p className="muted child-empty">No matching tasks.</p>}
      <button type="button" className="text-button" onClick={close}>
        Cancel
      </button>
    </>
  );
}

/** The tasks that wait for this one, when there are any (the Mac app lists them the same way). */
function Dependents({ task, onOpen }: { task: Task; onOpen: (id: string) => void }) {
  if (!task.dependents.length) return null;
  return (
    <div className="task-dependents" aria-label="Dependent tasks">
      <h3>Dependents</h3>
      {task.dependents.map((dependent) => (
        <div className="task-dependency-row" key={dependent.taskId}>
          <button type="button" className="text-button" onClick={() => onOpen(dependent.taskId)}>
            {dependent.title || 'Referenced task'}
          </button>
        </div>
      ))}
    </div>
  );
}

// feature: task.dependencies
// ui: task.details/dependencies
/** What the task waits for, as GetTask answered it; each change is one write of the task's dependencies. */
export function TaskDependencyFields({
  task,
  busy,
  onOpen,
  onSaved,
  onChangedElsewhere,
}: {
  task: Task;
  busy: boolean;
  onOpen: (id: string) => void;
  /** The task as Tasks saved it: a dependency write changes its etag. */
  onSaved: (task: Task) => void;
  /** Reads the task again after a refusal, for the next try, and answers what to tell the owner. */
  onChangedElsewhere: () => Promise<string>;
}) {
  const [query, setQuery] = useState('');
  const [picking, setPicking] = useState(false);
  const [results, setResults] = useState<Task[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const dependencies = task.dependencies;
  // Results belong to a search: closing the picker or clearing the query drops them.
  const searching = picking && Boolean(query.trim());
  if (!searching && results.length) setResults([]);
  useEffect(() => {
    if (!searching) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void api
        .listTasks({ view: 'all', query: query.trim(), pageSize: 20 })
        .then((value) => {
          if (active) setResults(candidates(value.tasks, task.id, dependencies));
        })
        .catch((reason: unknown) => {
          if (active) setError(describeError(reason));
        });
    }, 220);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [searching, query, task.id, dependencies]);
  const blocked = dependencies.some((edge) => !edge.done);
  async function change(prerequisiteId: string, waits: boolean) {
    setSaving(true);
    setError('');
    try {
      const others = dependencies.map((edge) => edge.prerequisiteId).filter((id) => id !== prerequisiteId);
      const prerequisites = waits ? [...others, prerequisiteId] : others;
      const saved = await api.updateTask({
        requestId: crypto.randomUUID(),
        etag: task.etag,
        task: {
          name: task.name,
          dependencies: prerequisites.map((id) => ({ prerequisiteId: id })),
        },
        updateMask: { paths: ['dependencies'] },
      });
      setPicking(false);
      setQuery('');
      onSaved(saved);
    } catch (reason) {
      setError(changedElsewhere(reason) ? await onChangedElsewhere() : describeError(reason));
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="task-dependencies" aria-label="Task dependencies">
      <h3>
        Depends on {blocked && <span className="dependency-blocked">Blocked</span>}
        {!dependencies.length && <span className="task-dependencies-none">Nothing</span>}
        {!picking && (
          <button
            type="button"
            className="text-button task-dependency-add"
            aria-label="Add dependency"
            disabled={busy || saving || task.completed}
            onClick={() => {
              setError('');
              setPicking(true);
            }}
          >
            <Plus size={13} /> Add
          </button>
        )}
      </h3>
      {dependencies.map((edge) => (
        <div className={`task-dependency-row ${edge.done ? 'is-done' : ''}`} key={edge.prerequisiteId}>
          <button type="button" className="text-button" onClick={() => onOpen(edge.prerequisiteId)}>
            {edge.title || 'Referenced task'}
          </button>
          {edge.done && <span className="muted">Done</span>}
          <button
            type="button"
            className="icon-button"
            disabled={busy || saving}
            aria-label={`Remove dependency ${edge.title || edge.prerequisiteId}`}
            onClick={() => void change(edge.prerequisiteId, false)}
          >
            <X size={13} />
          </button>
        </div>
      ))}
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      {picking && (
        <DependencyPicker
          query={query}
          setQuery={setQuery}
          results={results}
          saving={saving}
          close={() => setPicking(false)}
          choose={(id) => void change(id, true)}
        />
      )}
      <Dependents task={task} onOpen={onOpen} />
    </section>
  );
}
