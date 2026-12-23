import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { api, describeError, type Catalog, type Task, type TaskDraft } from './api';
import { archivedBy } from './archived';
import { todayDate } from './dates';
import { isPhone } from './phone';
import { removeQueryParameter, type Route } from './routes';
import { worthKeeping, type KeptDraft } from './task-draft';
import { useUnloadQuestion } from './useUnsaved';

/** The task dialog: an existing task, or a new one with the page's defaults; `previous` are the tasks it came from. */
export interface EditorState {
  task?: Task;
  defaults?: Partial<TaskDraft>;
  /** The title of `defaults.keyResultId`, for the goal picker. */
  goalTitle?: string;
  /** A new task's form as it was closed; `defaults` go over it. */
  kept?: KeptDraft;
  previous?: string[];
}
/** Quick add on a phone (QuickAddSheet), with the page's defaults; wider windows open the task dialog instead. */
export interface QuickAddState {
  defaults?: Partial<TaskDraft>;
  /** A kept draft's add whose answer was lost. */
  lost?: KeptDraft['lost'];
}

/** What opening the task dialog and Quick add needs from the app. */
interface OpeningOptions {
  route: Route;
  /** The first day Upcoming shows. */
  upcomingDate: string;
  catalog: Catalog;
  loadCatalog: () => Promise<Catalog | undefined>;
  setNotice: Dispatch<SetStateAction<string>>;
}

/**
 * What Add task fills in from the page it is on: its project, its label, today on Today, and on Upcoming the first day
 * shown (today, when that day is over).
 */
export function pageDefaults(route: Route, upcomingDate: string, today: string): Partial<TaskDraft> {
  return {
    ...(route.page === 'project' && { projectId: route.id }),
    ...(route.page === 'label' && { labelIds: [route.id] }),
    ...(route.page === 'today' && { dueDate: today }),
    ...(route.page === 'upcoming' && { dueDate: upcomingDate > today ? upcomingDate : today }),
  };
}

// feature: task.draft-kept
/**
 * The new task that was closed before it was added: kept in memory until the next Add task opens it again. A form
 * without words is nothing to keep.
 */
function useKeptDraft(setNotice: OpeningOptions['setNotice']) {
  const [kept, setKept] = useState<KeptDraft>();
  /** A new task's form closed with this in it. */
  const keepDraft = useCallback(
    (draft: KeptDraft) => {
      if (!worthKeeping(draft.draft)) return;
      setKept(draft);
      setNotice('Draft kept. Add task opens it again.');
    },
    [setNotice],
  );
  /** The kept draft, which the form it opens in now holds. */
  const takeDraft = useCallback(() => {
    setKept(undefined);
    return kept;
  }, [kept]);
  useUnloadQuestion(() => kept !== undefined);
  return { hasKept: kept !== undefined, keepDraft, takeDraft };
}

/** Reads a task and opens it, unless something else was opened (or closed) since. */
function useOpenTask(
  sequenceRef: RefObject<number>,
  setEditor: (state: EditorState) => void,
  setNotice: OpeningOptions['setNotice'],
) {
  return useCallback(
    (id: string, fromLink = false, previous?: string[]): Promise<void> => {
      const request = ++sequenceRef.current;
      // ListTasks omits full descriptions; GetTask answers the whole task, planning facts included.
      return api.getTask({ name: `tasks/${id}` }).then(
        (task) => {
          if (request === sequenceRef.current) setEditor({ task, previous });
        },
        (reason: unknown) => {
          // A link to a task that does not open, such as one deleted since, would otherwise fail on every reload.
          // An opened link stays until its editor closes, so a reload meanwhile reopens the task.
          if (fromLink) removeQueryParameter('task');
          if (request === sequenceRef.current) setNotice(describeError(reason));
        },
      );
    },
    [sequenceRef, setEditor, setNotice],
  );
}

/**
 * The task dialog and Quick add. Every open, close and route change moves `taskOpenSequence` on, so a task that is
 * still being read when the owner moves on never opens over what came next.
 */
export function useTaskOpening({ route, upcomingDate, catalog, loadCatalog, setNotice }: OpeningOptions) {
  const [editor, setEditor] = useState<EditorState>();
  const [quickAdd, setQuickAdd] = useState<QuickAddState>();
  const { hasKept, keepDraft, takeDraft } = useKeptDraft(setNotice);
  const taskOpenSequence = useRef(0);
  const current = useRef({ route, upcomingDate });
  useLayoutEffect(() => {
    current.current = { route, upcomingDate };
  });
  useEffect(
    () => () => {
      taskOpenSequence.current++;
    },
    [],
  );
  const cancelOpening = useCallback(() => {
    taskOpenSequence.current++;
  }, []);
  /**
   * A new task: the kept draft, else the page's `defaults`. Quick add on a phone shows no planning or goal, so a form
   * with either opens in the dialog.
   */
  const openNew = useCallback(
    (defaults: Partial<TaskDraft> = {}, goalTitle?: string) => {
      const kept = takeDraft();
      if (isPhone() && !goalTitle && !kept?.planning && !kept?.goalTitle)
        setQuickAdd({ defaults: { ...kept?.draft, ...defaults }, lost: kept?.lost });
      else setEditor({ defaults, goalTitle, kept });
    },
    [takeDraft],
  );
  const addTask = useCallback(async () => {
    const request = ++taskOpenSequence.current;
    const page = current.current;
    const settings = catalog.timeZone ? catalog : await loadCatalog();
    if (!settings || request !== taskOpenSequence.current) return;
    const today = todayDate(new Date(), settings.timeZone || undefined);
    // An archived project takes no tasks: one added from its page starts in Inbox.
    const archived = page.route.page === 'project' && archivedBy(settings.projects, page.route.id);
    // A kept draft comes back as it was closed, wherever the owner is now.
    openNew(hasKept || archived ? {} : pageDefaults(page.route, page.upcomingDate, today));
  }, [catalog, loadCatalog, openNew, hasKept]);
  /** Add task in one place: a day of Upcoming's board, a project's section or a goal. It goes over a kept draft. */
  const addTaskIn = useCallback(
    (defaults: Partial<TaskDraft>, goalTitle?: string) => {
      ++taskOpenSequence.current;
      openNew(defaults, goalTitle);
    },
    [openNew],
  );
  const openTask = useOpenTask(taskOpenSequence, setEditor, setNotice);
  function closeTaskEditor() {
    taskOpenSequence.current++;
    setEditor(undefined);
    removeQueryParameter('task');
  }
  /** Quick add's More: the same draft in the task dialog. */
  function expandQuickAdd(kept: KeptDraft) {
    ++taskOpenSequence.current;
    setQuickAdd(undefined);
    setEditor({ kept });
  }
  /** After a save that keeps the dialog: back to the task it came from, read fresh, or closed. */
  async function returnAfterSave(state: EditorState, sequence: number) {
    if (sequence !== taskOpenSequence.current) return;
    const previous = state.previous?.at(-1);
    if (!previous) {
      closeTaskEditor();
      return;
    }
    // Return on a fresh reply so edited children and the parent's write baseline are current.
    const request = ++taskOpenSequence.current;
    const task = await api.getTask({ name: `tasks/${previous}` });
    if (request === taskOpenSequence.current) setEditor({ task, previous: state.previous?.slice(0, -1) });
  }
  return {
    editor,
    quickAdd,
    closeQuickAdd: () => setQuickAdd(undefined),
    keepDraft,
    taskOpenSequence,
    cancelOpening,
    addTask,
    addTaskIn,
    openTask,
    closeTaskEditor,
    expandQuickAdd,
    /**
     * Quick add from the Dock, which has no page context: Inbox with no date wherever the window is. It opens while
     * rendering, so the caller moves the sequence on (cancelOpening) as it commits.
     */
    openQuickAdd: () => openNew(),
    returnAfterSave,
  };
}
export type TaskOpening = ReturnType<typeof useTaskOpening>;
