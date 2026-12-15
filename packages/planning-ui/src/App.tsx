import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  CalendarDays,
  Check,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  Square,
  SquareArrowOutUpRight,
} from 'lucide-react';
import { Checkbox } from '@ziyixi/ui-kit';
import { displayedTitle, duration, elapsed, isSchedulable, planningWeekStart } from './domain';
import { words } from './i18n';
import { readableDate, weekLabel } from './PlanningCalendar';
import { pendingTask } from './plan-updates';
import { ringProgress, TimerArcs, useTick } from './StatusMarks';
import { PlanView } from './PlanView';
import { FocusView } from './FocusView';
import { StepEditor } from './StepEditor';
import { TaskEditor } from './TaskEditor';
import { WeeklyGoals } from './WeeklyGoals';
import { MiniTimer } from './MiniTimer';
import { useAnnouncement } from './announce';
import type { IdleCommand } from './idle-pause';
import { useIdlePause, type IdlePause } from './useIdlePause';
import { canOpenMiniWindow, openMiniWindow, type MiniWindow } from './picture-in-picture';
import { outcomeForTask } from './planning-outcomes';
import { usePlusData, usePomodoroFinish, useReadTriggers, type QueuedRun } from './app-data';
import type { PlanViewPatch, PlanViewState } from './plan-view-state';
import type {
  Area,
  Language,
  PlanState,
  PlanningTask,
  PlusActions,
  PlusData,
  PlusSnapshot,
  RenderGoalPicker,
  TimerSnapshot,
  View,
} from './model';

export interface PlanningAppProps {
  actions: PlusActions;
  view: View;
  language: Language;
  onOpenTask: (id: string) => void;
  onSettings: () => void;
  renderGoalPicker?: RenderGoalPicker;
  onReady?: (plan?: PlanState) => void;
  externalTaskId?: string;
  /** A confirmed task write outside this planning surface requires a fresh snapshot. */
  refreshRevision?: number;
  onViewChange?: (view: View) => void;
  /** The weekly review's mail line opens the host's Mail page. */
  onOpenMail?: () => void;
  /** Focus opens the host's GTD page at its Time tab; the weekly review at Overview, with no tab. */
  onOpenGtd?: (tab?: 'overview' | 'time') => void;
  /** A selected statistics day opens Focus there; subsequent day navigation stays local. */
  focusDay?: string;
  /** Data from an earlier visit, shown at once while it is read again in the background. */
  snapshot?: PlusSnapshot;
  /** The last confirmed data, or undefined once a remembered board is dropped. */
  onSnapshot?: (snapshot?: PlusSnapshot) => void;
  /**
   * Each new positive value opens Plan's weekly review checklist: the host counts the weekly review task's
   * link, on load and each time it is launched into an open window.
   */
  review?: number;
  /** Plan's remembered view, and where its changes go. */
  planView?: PlanViewState;
  onPlanView?: (patch: PlanViewPatch) => void;
  /**
   * The host shows another page: nothing renders but the mini timer, which keeps working on its data, writes
   * and timer reads. Full reads wait until Plan or Focus shows again.
   */
  background?: boolean;
  /** Whether a Focus session exists, each time that changes in the confirmed data. */
  onSession?: (active: boolean) => void;
  /**
   * Pause when away, the owner's setting for this device, which the host keeps; with `onIdlePause`, Focus › Day
   * shows its toggle where the browser has the Idle Detection API.
   */
  idlePause?: boolean;
  onIdlePause?: (on: boolean) => void;
}
export function App(props: PlanningAppProps) {
  const { actions, language, background = false } = props;
  const text = words(language);
  const store = usePlusData({
    actions,
    language,
    snapshot: props.snapshot,
    background,
    onReady: props.onReady,
    onSnapshot: props.onSnapshot,
  });
  const { data, confirmed, run, busy, error, completing } = store;
  const views = useViewState(props);
  const timerTask = data?.plan.tasks.find((task) => task.id === data.focus.timer?.taskId);
  const timerSettling = Boolean(timerTask && completing.has(timerTask.id));
  const root = useRef<HTMLDivElement>(null);
  // The mini timer closes as the session ends: stopped, finished, completed once confirmed, or gone on a read;
  // also when it ended while the window was opening.
  const { mini, toggleMini } = useMiniWindow(Boolean(data?.focus.timer) && !timerSettling, root, language);
  useReadTriggers({ ...store, actions, background, refreshRevision: props.refreshRevision, mini });
  usePomodoroFinish({ confirmed, actions, busy, error, run });
  const { spoken, away } = useAway(props, store);
  const question = away.question;
  const session = confirmed && Boolean(confirmed.focus.timer);
  const { onSession } = props;
  useEffect(() => {
    if (session !== undefined) onSession?.(session);
  }, [session, onSession]);
  const complete = useCompletion(actions, run, data, store.setCompleting);
  /** One timer command; Start also sends its pomodoro length (none counts up) and the task's area. */
  function commandTimer(
    action: 'start' | 'pause' | 'resume' | 'stop' | 'finish',
    taskId: string,
    targetSeconds?: number,
    area?: Area,
  ) {
    if (!data) return;
    void run(() => actions.timer(action, taskId, data.focus, { targetSeconds, area }));
  }
  function refresh() {
    store.setError('');
    void store.revalidate();
  }
  const settling = busy || timerSettling;
  // While the away question waits it takes a line of its own above the bar's row, in place of the status, and its
  // answers take Pause/Resume's place.
  const timerBar = data?.focus.timer && (
    <TimerBar
      data={data}
      timer={data.focus.timer}
      timerTask={timerTask}
      question={question}
      language={language}
      busy={settling}
      miniOpen={Boolean(mini)}
      onTimer={commandTimer}
      onComplete={(task) => void complete(task)}
      onToggleMini={() => void toggleMini()}
      onOpenFocus={background || props.view !== 'focus' ? () => props.onViewChange?.('focus') : undefined}
    />
  );
  const shell = { ...store, props, views, text, refresh, complete, commandTimer, away };
  return (
    // The mini timer keeps its place in the tree, so moving to the background does not remount it.
    <>
      <p className="plus-sr-only" role="status">
        {spoken}
      </p>
      {/* Behind another page only the session's timer bar shows, as the Mac's bar on every page. */}
      {background && timerBar && (
        <div className="plus-root plus-root-background" ref={root}>
          {timerBar}
        </div>
      )}
      {!background && <MainPage {...shell} root={root} timerBar={timerBar} />}
      {mini && data?.focus.timer && (
        <MiniTimerPortal
          mini={mini}
          data={data}
          timer={data.focus.timer}
          timerTask={timerTask}
          language={language}
          busy={settling}
          failed={store.writeFailed && Boolean(error)}
          question={question}
          onTimer={commandTimer}
          onComplete={(task) => void complete(task)}
        />
      )}
    </>
  );
}

/**
 * What Plan and Focus show: Focus's day (today unless statistics chose one; an empty date follows Tasks' today at
 * midnight), its Completed checkbox, the task whose panel is open, and Focus's quiet line opening Plan at Parked.
 * Shown again after another page, Plan and Focus open as on a first visit; their dialog closed with them.
 */
function useViewState({ view, background = false, focusDay, externalTaskId }: PlanningAppProps) {
  const [selectedId, setSelectedId] = useState(externalTaskId ?? '');
  const [shownExternal, setShownExternal] = useState(externalTaskId);
  if (shownExternal !== externalTaskId) {
    setShownExternal(externalTaskId);
    if (externalTaskId) setSelectedId(externalTaskId);
  }
  const [showStart, setShowStart] = useState(false);
  const [focusDate, setFocusDate] = useState(focusDay ?? '');
  const [requestedFocusDay, setRequestedFocusDay] = useState(focusDay);
  const [showCompleted, setShowCompleted] = useState(false);
  const shownView = background ? undefined : view;
  const [visited, setVisited] = useState(shownView);
  if (visited !== shownView) {
    setVisited(shownView);
    setFocusDate(shownView === 'focus' ? (focusDay ?? '') : '');
    setShowCompleted(false);
    if (!shownView) setSelectedId('');
  }
  if (requestedFocusDay !== focusDay) {
    setRequestedFocusDay(focusDay);
    if (shownView === 'focus') setFocusDate(focusDay ?? '');
  }
  return {
    selectedId,
    setSelectedId,
    showStart,
    setShowStart,
    focusDate,
    setFocusDate,
    showCompleted,
    setShowCompleted,
  };
}

type PlusStore = ReturnType<typeof usePlusData>;

/**
 * Pause when away: its commands run in the one write queue against the latest confirmed timer, read when they
 * run rather than when they were queued. Returns what it reads out, and the toggle and question.
 */
function useAway(props: PlanningAppProps, store: Pick<PlusStore, 'run' | 'ledgerRef' | 'confirmed'>) {
  const { language, idlePause, onIdlePause, actions } = props;
  const { run, ledgerRef, confirmed } = store;
  const text = words(language);
  const sendIdle = useCallback(
    async (command: IdleCommand, quiet: boolean) => {
      let saved: TimerSnapshot | undefined;
      const sent = await run(
        async () => {
          const focus = ledgerRef.current.latestData?.focus;
          // The session ended meanwhile: nothing to send; the read that follows shows what changed.
          if (!focus?.timer) return undefined;
          saved = await actions.timer(command.action, focus.timer.taskId, focus, {
            at: command.at === undefined ? undefined : new Date(command.at).toISOString(),
          });
          return saved;
        },
        undefined,
        quiet,
      );
      return sent ? saved : undefined;
    },
    [actions, run, ledgerRef],
  );
  const [spoken, announce] = useAnnouncement();
  const away = useIdlePause({
    enabled: idlePause,
    onEnabled: onIdlePause,
    timer: confirmed?.focus.timer,
    send: sendIdle,
    onAnswered: (kept) => announce(kept ? text.awayCounted : text.resumedFromNow),
  });
  const askedMinutes = away.question?.minutes;
  useEffect(() => {
    if (askedMinutes) announce(text.away(askedMinutes));
  }, [announce, askedMinutes, text]);
  return { spoken, away };
}

/**
 * Completes in Tasks, which marks the task done in `focusDay`'s queue: Focus's day by default, a calendar card's
 * own day, and Tasks' today for an empty one (the weekly review task). A related timer settles on its own day.
 * Each task's completion keeps its first request ID and Focus day until it is confirmed, so a retry, from any
 * view, resends both and a lost answer replays instead of completing again.
 */
function useCompletion(
  actions: PlusActions,
  run: QueuedRun,
  data: PlusData | undefined,
  setCompleting: PlusStore['setCompleting'],
) {
  const completionIds = useRef(new Map<string, { requestId: string; focusDay: string }>());
  return function complete(task: PlanningTask, focusDay = data?.focus.date ?? '') {
    let completion = completionIds.current.get(task.id);
    if (!completion) {
      completion = { requestId: crypto.randomUUID(), focusDay };
      completionIds.current.set(task.id, completion);
    }
    const { requestId, focusDay: day } = completion;
    return run(async () => {
      await actions.completeTask(task, requestId, day);
      // Tasks may advance a recurring task, so only the following re-read shows the result.
      completionIds.current.delete(task.id);
      setCompleting((current) => new Set(current).add(task.id));
    });
  };
}

/** The open mini timer (Document Picture-in-Picture), one per page, and the call that opens or closes it. */
function useMiniWindow(sessionOpen: boolean, root: RefObject<HTMLDivElement | null>, language: Language) {
  const [mini, setMini] = useState<MiniWindow>();
  if (mini && !sessionOpen) setMini(undefined);
  const opening = useRef(false);
  const mounted = useRef(true);
  // Whether the session is still open when a window that was asked for opens. Kept in a layout effect, so it is
  // current before anyone can press the button the same render shows.
  const session = useRef(sessionOpen);
  useLayoutEffect(() => {
    session.current = sessionOpen;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The mini timer's window closes with this page (and on a reload, with the browser's).
  useEffect(() => {
    if (!mini) return;
    const closed = () => setMini(undefined);
    mini.window.addEventListener('pagehide', closed);
    return () => {
      mini.window.removeEventListener('pagehide', closed);
      mini.window.close();
    };
  }, [mini]);
  async function toggleMini() {
    if (mini) return setMini(undefined);
    if (opening.current || !root.current) return;
    opening.current = true;
    const opened = await openMiniWindow(root.current, language);
    opening.current = false;
    if (opened && mounted.current && session.current) setMini(opened);
    else opened?.window.close();
  }
  return { mini, toggleMini };
}

/** What the page's header, content and dialog share. */
interface Shell extends PlusStore {
  props: PlanningAppProps;
  views: ReturnType<typeof useViewState>;
  text: ReturnType<typeof words>;
  refresh: () => void;
  complete: ReturnType<typeof useCompletion>;
  commandTimer: (
    action: 'start' | 'pause' | 'resume' | 'stop',
    taskId: string,
    targetSeconds?: number,
    area?: Area,
  ) => void;
  away: IdlePause;
}

/** The foreground page: its header, what failed, its content, the timer bar and the task dialog. */
function MainPage(shell: Shell & { root: RefObject<HTMLDivElement | null>; timerBar: ReactNode }) {
  const { props, text, data, error, busy, run, views, refresh, root, timerBar } = shell;
  const { view, language, actions } = props;
  return (
    <div className={`plus-root plus-root-${view}`} ref={root}>
      <PageHeader {...shell} />
      {error && (
        // Above every page's content: what failed.
        <div className="plus-error" role="alert">
          <span>{error}</span>
          <button onClick={refresh}>{text.refresh}</button>
          <button onClick={props.onSettings}>{text.manage}</button>
        </div>
      )}
      {!data && !error && (
        <p className="plus-muted" role="status">
          {text.loading}
        </p>
      )}
      {data && (
        <fieldset className="plus-content-fieldset">
          {view === 'plan' ? <PlanContent {...shell} data={data} /> : <FocusContent {...shell} data={data} />}
        </fieldset>
      )}
      {timerBar}
      <TaskDialog
        data={data}
        selectedId={views.selectedId}
        onSelect={views.setSelectedId}
        pendingCards={shell.pendingCards}
        language={language}
        busy={busy}
        run={run}
        actions={shell.planActions}
        onOpenTask={props.onOpenTask}
        addFocus={(id) => {
          // Today's queue, as Focus shows it: a step already there is not added again.
          if (data && !data.focus.taskIds.includes(id)) void run(() => actions.addToDay(id, data.focus.date));
        }}
      />
    </div>
  );
}

/** The page's title, its week or day and time zone, Focus's Completed checkbox, and Refresh. */
function PageHeader({ props, views, text, data, waiting, weekLoading, reading, refresh }: Shell) {
  const { view, language } = props;
  let subtitle = '';
  if (data && view === 'plan') subtitle = weekLabel(data.days[0]?.date ?? planningWeekStart(data.plan.week), language);
  else if (data) subtitle = readableDate(views.focusDate || data.focus.date, language);
  return (
    <header className="plus-page-header">
      <div>
        <h1>{view === 'plan' ? text.plan : text.focus}</h1>
        <div className="plus-subtitle">
          <CalendarDays size={13} />
          {subtitle}
          {data && <span> · {data.plan.timezone}</span>}
        </div>
      </div>
      <div className="plus-header-actions">
        {view === 'focus' && (
          <span className="plus-completed-toggle">
            <Checkbox checked={views.showCompleted} onChange={views.setShowCompleted}>
              {text.completed}
            </Checkbox>
          </span>
        )}
        <button className="plus-icon plus-refresh" aria-label={text.refresh} disabled={waiting > 0} onClick={refresh}>
          <RefreshCw size={17} className={waiting || weekLoading || reading ? 'plus-spin' : ''} />
        </button>
      </div>
    </header>
  );
}

/** Plan: the weekly goals, then the Review board or the Week. */
function PlanContent({
  props,
  views,
  data,
  busy,
  weekLoading,
  pendingCards,
  run,
  planActions,
  changeWeek,
  complete,
}: Shell & {
  data: PlusData;
}) {
  const { language, renderGoalPicker } = props;
  return (
    <>
      <WeeklyGoals
        plan={data.plan}
        language={language}
        busy={busy}
        run={run}
        actions={planActions}
        renderGoalPicker={renderGoalPicker}
      />
      <PlanView
        plan={data.plan}
        days={data.days}
        focusTasks={data.focus.tasks}
        timer={data.focus.timer}
        currentDate={data.plan.today}
        onWeekChange={(week) => void changeWeek(week)}
        language={language}
        busy={busy || weekLoading}
        pending={pendingCards}
        run={run}
        actions={planActions}
        renderGoalPicker={renderGoalPicker}
        editTask={(task) => views.setSelectedId(task.id)}
        completeReview={(task) => complete(task, '')}
        completeTask={(task, day) => void complete(task, day)}
        onOpenTask={props.onOpenTask}
        onOpenMail={props.onOpenMail}
        onOpenGtd={props.onOpenGtd}
        reviewing={props.review}
        planView={props.planView}
        onPlanView={props.onPlanView}
        showStart={views.showStart}
        onStartShown={() => views.setShowStart(false)}
      />
    </>
  );
}

/** Focus: the chosen day's steps and records. */
function FocusContent({
  props,
  views,
  data,
  busy,
  pendingCards,
  completing,
  run,
  planActions,
  written,
  complete,
  commandTimer,
  away,
}: Shell & { data: PlusData }) {
  const { language, onViewChange } = props;
  return (
    <FocusView
      plan={data.plan}
      focus={data.focus}
      // The quiet line looks at this week's queues; while Plan shows another week, at today's.
      days={data.days[0]?.date === planningWeekStart(data.plan.week) ? data.days : [data.focus]}
      onShowStart={() => {
        views.setShowStart(true);
        onViewChange?.('plan');
      }}
      language={language}
      busy={busy}
      pending={pendingCards}
      completing={completing}
      date={views.focusDate || data.focus.date}
      onNavigate={(date) => {
        views.setFocusDate(date === data.focus.date ? '' : date);
      }}
      onOpenGtd={props.onOpenGtd}
      actions={planActions}
      run={run}
      written={written}
      showCompleted={views.showCompleted}
      onOpenTask={props.onOpenTask}
      editTask={(task) => views.setSelectedId(task.id)}
      complete={(task) => void complete(task)}
      onOpenPlan={() => onViewChange?.('plan')}
      onTimer={commandTimer}
      idlePause={away.toggle}
      away={away.question}
    />
  );
}

/** What the timer bar and the mini timer show of the session, and what they act through. */
interface SessionProps {
  data: PlusData;
  timer: NonNullable<PlusData['focus']['timer']>;
  timerTask: PlanningTask | undefined;
  question: IdlePause['question'];
  language: Language;
  /** A write waits, or the session's step completes: every control is disabled. */
  busy: boolean;
  onTimer: (action: 'pause' | 'resume' | 'stop', taskId: string) => void;
  onComplete: (task: PlanningTask) => void;
}

/** The step the session runs: its title, and the task it belongs to when it is a step. */
function sessionNames(
  data: PlusData,
  timer: SessionProps['timer'],
  timerTask: PlanningTask | undefined,
  focus: string,
) {
  const known = data.focus.tasks[timer.taskId];
  const title = timerTask ? displayedTitle(timerTask.title) : known ? displayedTitle(known.title) : focus;
  const outcome = timerTask && outcomeForTask(timerTask, data.plan.tasks);
  return { title, parent: outcome && outcome.id !== timer.taskId ? displayedTitle(outcome.title) : '' };
}

// feature: focus.timer
// ui: focus/mini-timer
/**
 * The session's bar under the page, as the Mac's glass pill: a ring, the step over its status and task, the clock
 * counting up, Pause or Resume, Stop, Complete, Open Focus away from Focus, and the mini timer.
 */
function TimerBar({
  data,
  timer,
  timerTask,
  question,
  language,
  busy,
  miniOpen,
  onTimer,
  onComplete,
  onToggleMini,
  onOpenFocus,
}: SessionProps & { miniOpen: boolean; onToggleMini: () => void; onOpenFocus?: () => void }) {
  const text = words(language);
  const running = timer.status === 'running';
  useTick(running);
  const seconds = elapsed(data.focus);
  const target = timer.mode === 'pomodoro' ? (timer.targetSeconds ?? 0) : 0;
  const { title, parent } = sessionNames(data, timer, timerTask, text.focus);
  return (
    <aside
      className={question ? 'plus-timer-bar is-asking' : 'plus-timer-bar'}
      aria-label={text.focus}
      data-status={timer.status}
    >
      {question && <small className="plus-away-question">{text.away(question.minutes)}</small>}
      <span className="plus-timer-ring">
        <TimerArcs progress={ringProgress(seconds, target)} />
      </span>
      <div>
        <strong>{title}</strong>
        {!question && (
          <span className="plus-timer-line">
            <small>{running ? text.inFocus : text.paused}</small>
            {parent && <span> · {parent}</span>}
          </span>
        )}
      </div>
      <output>{duration(seconds)}</output>
      <TimerBarActions
        timer={timer}
        timerTask={timerTask}
        question={question}
        text={text}
        busy={busy}
        miniOpen={miniOpen}
        onTimer={onTimer}
        onComplete={onComplete}
        onToggleMini={onToggleMini}
        onOpenFocus={onOpenFocus}
      />
    </aside>
  );
}

/** The bar's buttons: the away question's answers or Pause/Resume (the accent circle), then Stop, Complete, Open
 *  Focus and the mini timer. */
function TimerBarActions({
  timer,
  timerTask,
  question,
  text,
  busy,
  miniOpen,
  onTimer,
  onComplete,
  onToggleMini,
  onOpenFocus,
}: Pick<SessionProps, 'timer' | 'timerTask' | 'question' | 'busy' | 'onTimer' | 'onComplete'> & {
  text: ReturnType<typeof words>;
  miniOpen: boolean;
  onToggleMini: () => void;
  onOpenFocus?: () => void;
}) {
  const running = timer.status === 'running';
  return (
    <>
      {question ? (
        <span className="plus-away-answers">
          <button disabled={busy} onClick={question.keep}>
            {text.keep}
          </button>
          <button disabled={busy} onClick={question.discard}>
            {text.discard}
          </button>
        </span>
      ) : (
        <button
          className="plus-icon plus-timer-play"
          disabled={busy}
          aria-label={running ? text.pause : text.resume}
          title={running ? text.pause : text.resume}
          onClick={() => onTimer(running ? 'pause' : 'resume', timer.taskId)}
        >
          {running ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
        </button>
      )}
      <button
        className="plus-icon"
        disabled={busy}
        aria-label={text.stop}
        title={text.stop}
        onClick={() => onTimer('stop', timer.taskId)}
      >
        <Square size={15} />
      </button>
      {timerTask && (
        <button
          className="plus-icon"
          disabled={busy}
          aria-label={text.complete}
          title={text.complete}
          onClick={() => onComplete(timerTask)}
        >
          <Check size={18} />
        </button>
      )}
      {onOpenFocus && (
        <button className="plus-icon" aria-label={text.openFocus} title={text.openFocus} onClick={onOpenFocus}>
          <SquareArrowOutUpRight size={16} />
        </button>
      )}
      {canOpenMiniWindow() && (
        <button
          className="plus-icon plus-pip-toggle"
          aria-label={text.miniTimer}
          title={text.miniTimer}
          aria-pressed={miniOpen}
          onClick={onToggleMini}
        >
          <PictureInPicture2 size={17} />
        </button>
      )}
    </>
  );
}

/** The mini timer, in its own window; it acts through the timer bar's own functions, so the one write queue. */
function MiniTimerPortal({
  mini,
  data,
  timer,
  timerTask,
  question,
  language,
  busy,
  failed,
  onTimer,
  onComplete,
}: SessionProps & { mini: MiniWindow; failed: boolean }) {
  const known = data.focus.tasks[timer.taskId];
  const outcome = timerTask && outcomeForTask(timerTask, data.plan.tasks);
  // The step's records on the session's day: today's, or that day's in the shown week.
  const day = timer.day === data.focus.date ? data.focus : data.days.find((item) => item.date === timer.day);
  return createPortal(
    <MiniTimer
      clock={mini.window}
      language={language}
      focus={{ ...data.focus, timer }}
      title={timerTask ? displayedTitle(timerTask.title) : known && displayedTitle(known.title)}
      outcome={outcome && outcome.id !== timer.taskId ? displayedTitle(outcome.title) : undefined}
      estimate={data.focus.estimates[timer.taskId] ?? timerTask?.estimatedMinutes ?? known?.estimatedMinutes ?? 0}
      recorded={(day?.entries ?? [])
        .filter((entry) => entry.taskId === timer.taskId)
        .reduce((sum, entry) => sum + entry.seconds, 0)}
      busy={busy}
      failed={failed}
      onTimer={(action) => onTimer(action, timer.taskId)}
      onComplete={timerTask && (() => onComplete(timerTask))}
      away={question}
    />,
    mini.container,
  );
}

/**
 * The open task's panel, as a modal dialog. The first available task read for this open chooses the panel: an
 * Execution write must not replace the editor and discard its draft; closing and opening again chooses from the
 * saved task. When it closes, focus goes back to what had it when it opened.
 */
interface TaskDialogProps {
  data: PlusData | undefined;
  selectedId: string;
  onSelect: (id: string) => void;
  pendingCards: ReadonlySet<string>;
  language: Language;
  busy: boolean;
  run: QueuedRun;
  actions: PlusActions;
  onOpenTask: (id: string) => void;
  addFocus: (id: string) => void;
}

function TaskDialog(props: TaskDialogProps) {
  const { data, selectedId, onSelect, addFocus } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  // The open panel's heading, which names the dialog.
  const dialogTitle = useId();
  const { swallowSecondClick, restoreFocus } = useDialogOpening(dialog, selectedId);
  const selected = data?.plan.tasks.find((task) => task.id === selectedId);
  const panel = useDialogPanel(selectedId, selected);
  const close = () => {
    dialog.current?.close();
    onSelect('');
  };
  // A task whose stage drag waits still carries its old etag, so its editor waits too.
  const pending = Boolean(selected && props.pendingCards.has(pendingTask(selected.id)));
  const editor = { ...editorProps({ ...props, selected, pending }), titleId: dialogTitle, onClose: close };
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- A click on the backdrop closes the modal dialog; Escape closes it through the native cancel event.
    <dialog
      className="plus-dialog"
      ref={dialog}
      aria-labelledby={selected && data ? dialogTitle : undefined}
      onClose={() => {
        onSelect('');
        restoreFocus();
      }}
      onCancel={() => onSelect('')}
      onClickCapture={swallowSecondClick}
      onMouseDownCapture={swallowSecondClick}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      {selected && data && panel?.executable && (
        // Not keyed by its pending estimate: a save keeps the panel and its focus.
        <StepEditor key={selected.id} {...editor} task={selected} />
      )}
      {selected && data && !panel?.executable && (
        <TaskEditor
          // Once the drag settles, the fields show what the server kept.
          key={`${selected.id}:${pending}`}
          {...editor}
          task={selected}
          dependencies={data.plan.dependencies}
          todayTaskIds={data.focus.taskIds}
          today={data.plan.today}
          addFocus={addFocus}
          onOpenDependency={onSelect}
        />
      )}
    </dialog>
  );
}

/** The panel for this open, chosen from the first available task read and kept until the dialog closes. */
function useDialogPanel(selectedId: string, selected: PlanningTask | undefined) {
  const [panel, setPanel] = useState<{ id: string; executable: boolean }>();
  if (!selectedId && panel) setPanel(undefined);
  else if (selected && panel?.id !== selected.id)
    setPanel({ id: selected.id, executable: Boolean(selected.kind && isSchedulable(selected)) });
  return panel;
}

/** What either panel takes. */
function editorProps({
  data,
  language,
  busy,
  run,
  actions,
  onOpenTask,
  selected,
  pending,
}: TaskDialogProps & { selected: PlanningTask | undefined; pending: boolean }) {
  return {
    task: selected,
    tasks: data?.plan.tasks ?? [],
    language,
    busy: busy || pending,
    pending,
    run,
    actions,
    onOpenTask,
  };
}

/**
 * Opens the dialog as a modal when a task is chosen, remembering what had focus then, which `restoreFocus` gives
 * it back when the dialog closes. `swallowSecondClick` swallows a double-click's second press and click when its
 * first click opened the dialog: they land on the backdrop, which would close it, or on a control in the panel,
 * which would write. A double click that opens the dialog itself (Week's commitments) has no presses after it.
 */
function useDialogOpening(dialog: RefObject<HTMLDialogElement | null>, selectedId: string) {
  const openedAt = useRef(0);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (selectedId && dialog.current && !dialog.current.open) {
      const focused = document.activeElement;
      opener.current = focused instanceof HTMLElement && focused !== document.body ? focused : null;
      dialog.current.showModal();
      openedAt.current = performance.now();
    }
  }, [selectedId, dialog]);
  return {
    swallowSecondClick: (event: MouseEvent) => {
      if (event.detail > 1 && performance.now() - openedAt.current < 600) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    restoreFocus: () => {
      if (opener.current?.isConnected) opener.current.focus();
      opener.current = null;
    },
  };
}
