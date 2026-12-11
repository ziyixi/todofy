import { useEffect, useEffectEvent, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Plus, X } from 'lucide-react';
import { displayedTitle } from './domain';
import {
  candidates,
  dependencyIndex,
  doneText,
  MAX_ALL_DEPENDENCIES,
  MAX_DEPENDENCIES,
  waitersText,
  type Candidate,
} from './dependencies';
import { words } from './i18n';
import { PendingMark } from './StatusMarks';
import type { Language, PlanningTask, PlusActions, RunOperation, TaskDependency } from './model';

interface Props {
  task: PlanningTask;
  /** The complete read's active tasks, which the picker searches. */
  tasks: readonly PlanningTask[];
  dependencies: readonly TaskDependency[];
  language: Language;
  busy: boolean;
  run: RunOperation;
  actions: PlusActions;
  /** Opens a task a row names: its editor in Plan, its Todoist page on a native page. */
  onOpen: (id: string) => void;
  /** Reads a confirmed change out, in the editor's one status region. */
  announce: (text: string) => void;
}

// feature: plan.dependencies
/**
 * Task details' "依赖 / Depends on" section, after the deadline, in Plan's editor and the native
 * Steps & timing: what the task still waits for, one line for what is done (its remove action takes
 * the done ones away), who waits for it, and an inline picker that searches the loaded tasks as you
 * type. Each change is one confirm-first write of the task's whole set of dependencies in Tasks;
 * choosing a done one again restarts it, to wait for a recurring task's next completion. Only what
 * still holds fills the 5: a done dependency gives way to a new one.
 */
export function TaskDependencies({ task, tasks, dependencies, language, busy, run, actions, onOpen, announce }: Props) {
  const text = words(language);
  const plan = { tasks, dependencies };
  const index = dependencyIndex(plan);
  const open = index.waitingFor.get(task.id) ?? [];
  const done = index.done.get(task.id) ?? [];
  const waiters = index.waiters.get(task.id) ?? [];
  // Every prerequisite the task has, done or not: a write sends the whole set.
  const own = dependencies
    .filter((dependency) => dependency.taskId === task.id)
    .map((dependency) => dependency.prerequisiteId);
  const full = open.length >= MAX_DEPENDENCIES || (dependencies.length >= MAX_ALL_DEPENDENCIES && !done.length);
  const [picking, setPicking] = useState(false);
  // The chosen task, shown pending until Tasks confirms it.
  const [adding, setAdding] = useState<PlanningTask>();
  const heading = useRef<HTMLHeadingElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  // After a change, focus returns to "Add a dependency" once write controls are enabled again.
  const returnFocus = useReturnFocus(!busy && !picking, () =>
    (addButton.current?.disabled ? heading.current : addButton.current)?.focus(),
  );

  function close() {
    setPicking(false);
    returnFocus();
  }
  async function choose(match: Candidate) {
    if (match.refusal || busy) return;
    const title = displayedTitle(match.task.title);
    setPicking(false);
    setAdding(match.task);
    const id = match.task.id;
    const restart = done.some((dependency) => dependency.prerequisiteId === id);
    const saved = await run(() =>
      actions.setDependencies(task, [...own.filter((other) => other !== id), id], { id, restart }),
    );
    setAdding(undefined);
    if (saved) announce(`${text.addedDependency}: ${title}`);
    returnFocus();
  }
  /** Writes the kept prerequisites, and says what went once Tasks confirms it. */
  async function keepOnly(kept: string[], said: string) {
    if (await run(() => actions.setDependencies(task, kept))) announce(said);
    returnFocus();
  }
  const finished = new Set(done.map((dependency) => dependency.prerequisiteId));

  return (
    <div className="plus-dependencies">
      <div className="plus-section-title">
        <h3 ref={heading} tabIndex={-1}>
          {text.dependencies}
        </h3>
      </div>
      {(open.length > 0 || adding) && (
        <ul className="plus-dependency-list">
          {open.map((prerequisite) => (
            <OpenDependency
              key={prerequisite.id}
              prerequisite={prerequisite}
              language={language}
              busy={busy}
              onOpen={onOpen}
              onRemove={() =>
                void keepOnly(
                  own.filter((id) => id !== prerequisite.id),
                  `${text.removedDependency}: ${displayedTitle(prerequisite.title)}`,
                )
              }
            />
          ))}
          {adding && (
            <li className="plus-dependency is-pending">
              <span className="plus-dependency-title">{displayedTitle(adding.title)}</span>
              <PendingMark language={language} />
            </li>
          )}
        </ul>
      )}
      {done.length > 0 && (
        <div className="plus-dependency-done">
          <p className="plus-muted plus-dependency-note">
            {doneText(done.length, open.length + (adding ? 1 : 0), language)}
          </p>
          {/* Removes every done dependency in one write. */}
          <button
            className="plus-icon plus-dependency-remove"
            aria-label={text.removeDoneDependencies}
            title={text.removeDoneDependencies}
            disabled={busy}
            onClick={() =>
              void keepOnly(
                own.filter((id) => !finished.has(id)),
                text.removedDoneDependencies,
              )
            }
          >
            <X size={14} />
          </button>
        </div>
      )}
      {waiters.length > 0 && <p className="plus-muted plus-dependency-note">{waitersText(waiters, language)}</p>}
      {picking ? (
        <DependencyPicker
          plan={plan}
          task={task}
          language={language}
          onChoose={(match) => void choose(match)}
          onClose={close}
        />
      ) : (
        <button
          ref={addButton}
          className="plus-text-button plus-dependency-add"
          disabled={busy || full}
          title={full ? text.dependencyLimit : undefined}
          onClick={() => setPicking(true)}
        >
          <Plus size={12} />
          {text.addDependency}
        </button>
      )}
      <Dependents task={task} tasks={tasks} dependencies={dependencies} language={language} onOpen={onOpen} />
    </div>
  );
}

/**
 * Each call asks for focus to move once `ready` holds; `move` moves it. Returns the call that asks.
 */
function useReturnFocus(ready: boolean, move: () => void) {
  const [asked, setAsked] = useState(0);
  const moved = useRef(0);
  const moveFocus = useEffectEvent(move);
  useEffect(() => {
    if (asked === moved.current || !ready) return;
    moved.current = asked;
    moveFocus();
  }, [asked, ready]);
  return () => setAsked((count) => count + 1);
}

/** A prerequisite the task still waits for: its title opens it, and it can be removed. */
function OpenDependency({
  prerequisite,
  language,
  busy,
  onOpen,
  onRemove,
}: {
  prerequisite: PlanningTask;
  language: Language;
  busy: boolean;
  onOpen: (id: string) => void;
  onRemove: () => void;
}) {
  const text = words(language);
  const title = displayedTitle(prerequisite.title);
  return (
    <li className="plus-dependency">
      <button className="plus-dependency-title" onClick={() => onOpen(prerequisite.id)}>
        {title}
      </button>
      {prerequisite.recurring && <span className="plus-muted">{text.afterNextCompletion}</span>}
      <button
        className="plus-icon plus-dependency-remove"
        aria-label={`${text.removeDependency}: ${title}`}
        title={text.removeDependency}
        disabled={busy}
        onClick={onRemove}
      >
        <X size={14} />
      </button>
    </li>
  );
}

/**
 * The inline picker: a combobox that searches the loaded tasks as you type. Arrows move among the
 * options that can be chosen, Enter chooses, and Escape closes only the picker.
 */
function DependencyPicker({
  plan,
  task,
  language,
  onChoose,
  onClose,
}: {
  plan: { tasks: readonly PlanningTask[]; dependencies: readonly TaskDependency[] };
  task: PlanningTask;
  language: Language;
  onChoose: (match: Candidate) => void;
  onClose: () => void;
}) {
  const text = words(language);
  const [query, setQuery] = useState('');
  // The highlighted option, by task ID; a greyed one is never highlighted.
  const [activeId, setActiveId] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  // The picker opens from "Add a dependency", so its search takes focus.
  useEffect(() => input.current?.focus(), []);
  const matches = candidates(plan, task, query);
  const choosable = matches.filter((match) => !match.refusal);
  const current = choosable.find((match) => match.task.id === activeId) ?? choosable[0];
  const active = current ? matches.indexOf(current) : -1;
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      // Arrows move among the options that can be chosen; the greyed ones stay visible with why.
      if (!current) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = choosable[(choosable.indexOf(current) + step + choosable.length) % choosable.length];
      if (next) setActiveId(next.task.id);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (current) onChoose(current);
    } else if (event.key === 'Escape') {
      // Only the picker closes, not Plan's dialog or Todoist's task modal around it.
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }
  return (
    <div className="plus-dependency-picker">
      <div className="plus-dependency-search">
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={matches.length > 0}
          aria-controls={matches.length ? listId : undefined}
          aria-activedescendant={matches[active] ? `${listId}-${active}` : undefined}
          aria-label={text.searchTasks}
          placeholder={text.searchTasks}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveId('');
          }}
          onKeyDown={onKeyDown}
        />
        <button className="plus-text-button" onClick={onClose}>
          {text.cancel}
        </button>
      </div>
      {matches.length > 0 && (
        <ul id={listId} role="listbox" aria-label={text.dependencies} className="plus-dependency-options">
          {matches.map((match, position) => (
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- The search field keeps focus and chooses by keyboard through aria-activedescendant, as the WAI-ARIA combobox pattern asks.
            <li
              key={match.task.id}
              id={`${listId}-${position}`}
              role="option"
              aria-selected={position === active}
              aria-disabled={match.refusal ? true : undefined}
              className={position === active ? 'is-active' : undefined}
              // The search field keeps focus, so arrows and Enter keep working.
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => {
                if (!match.refusal) setActiveId(match.task.id);
              }}
              onClick={() => onChoose(match)}
            >
              <span className="plus-dependency-option-title">{displayedTitle(match.task.title)}</span>
              <span className="plus-dependency-option-note">
                {match.refusal === 'cycle' ? text.wouldCycle : match.path}
              </span>
            </li>
          ))}
        </ul>
      )}
      {query.trim() && !matches.length && <p className="plus-muted plus-dependency-note">{text.noMatches}</p>}
    </div>
  );
}

/** The tasks that wait for this one, each opening its own editor. */
function Dependents({
  task,
  tasks,
  dependencies,
  language,
  onOpen,
}: {
  task: PlanningTask;
  tasks: readonly PlanningTask[];
  dependencies: readonly TaskDependency[];
  language: Language;
  onOpen: (id: string) => void;
}) {
  const dependentIds = new Set(
    dependencies.filter((edge) => edge.prerequisiteId === task.id).map((edge) => edge.taskId),
  );
  const dependents = tasks.filter((candidate) => dependentIds.has(candidate.id));
  return (
    <div className="plus-dependents" aria-label={language === 'zh' ? '依赖此任务' : 'Dependent tasks'}>
      <div className="plus-section-title">
        <h3>{language === 'zh' ? '依赖此任务' : 'Dependents'}</h3>
      </div>
      {dependents.length ? (
        <ul className="plus-dependency-list">
          {dependents.map((dependent) => (
            <li className="plus-dependency" key={dependent.id}>
              <button
                type="button"
                className="plus-text-button plus-dependency-title"
                onClick={() => onOpen(dependent.id)}
              >
                {displayedTitle(dependent.title)}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="plus-muted plus-dependency-note">
          {language === 'zh' ? '没有任务依赖此任务。' : 'No tasks depend on this task.'}
        </p>
      )}
    </div>
  );
}
