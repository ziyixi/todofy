import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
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
import { displayedTitle, duration, elapsed, planningWeekStart } from './domain';
import { words } from './i18n';
import { readableDate, weekLabel } from './PlanningCalendar';
import { ringProgress, TimerArcs, useTick } from './StatusMarks';
import { PlanView } from './PlanView';
import { TimeChoices } from './FocusHero';
import { FocusView } from './FocusView';
import { WeeklyGoals } from './WeeklyGoals';
import { MiniTimer } from './MiniTimer';
import { useAnnouncement } from './announce';
import type { IdleCommand } from './idle-pause';
import { useIdlePause, type IdlePause } from './useIdlePause';
import { askedSeconds, askedTime, useTimerAsk, type TimerAsk } from './useTimerAsk';
import { canOpenMiniWindow, openMiniWindow, type MiniWindow } from './picture-in-picture';
import { outcomeForTask } from './planning-outcomes';
import { usePlusData, usePomodoroFinish, useReadTriggers, type QueuedRun } from './app-data';
import type { PlanViewPatch, PlanViewState } from './plan-view-state';
import type {
  Area,
  FocusState,
  Language,
  PlanState,
  PlanningTask,
  PlusActions,
  PlusData,
  PlusSnapshot,
  RenderGoalPicker,
  TimerAction,
  TimerOptions,
  TimerSnapshot,
  View,
} from './model';

export interface PlanningAppProps {
  actions: PlusActions;
  view: View;
  language: Language;
  onOpenTask: (id: string) => void;
  /** The host's words for a failed read or write, which it shows on its other pages too. */
  describeError: (failure: unknown) => string;
  renderGoalPicker?: RenderGoalPicker;
  onReady?: (plan?: PlanState) => void;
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
  /** Focus's timer length in seconds, 0 to count up: the last choice on this device, which the host keeps too. */
  timerSeconds?: number;
  onTimerSeconds?: (seconds: number) => void;
}
export function App(props: PlanningAppProps) {
  const { actions, language, background = false } = props;
  const text = words(language);
  const store = usePlusData({
    actions,
    language,
    describeError: props.describeError,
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
  const writeFailed = store.writeFailed && Boolean(error);
  usePomodoroFinish({ confirmed, actions, busy, failed: writeFailed, run });
  const { spoken, away, ask, commandTimer, complete } = useSession(props, store, mini);
  const question = away.question;
  const session = confirmed && Boolean(confirmed.focus.timer);
  const { onSession } = props;
  useEffect(() => {
    if (session !== undefined) onSession?.(session);
  }, [session, onSession]);
  function refresh() {
    store.setError('');
    void store.revalidate();
  }
  const settling = busy || timerSettling;
  // A question, the away one first, takes a line of its own above the bar's row, and its answers take Pause/Resume's
  // place.
  const timerBar = data?.focus.timer && (
    <TimerBar
      data={data}
      timer={data.focus.timer}
      timerTask={timerTask}
      question={question}
      ask={ask}
      language={language}
      busy={settling}
      miniOpen={Boolean(mini)}
      onTimer={commandTimer}
      onComplete={(task) => void complete(task)}
      onToggleMini={() => void toggleMini()}
      onOpenFocus={background || props.view !== 'focus' ? () => props.onViewChange?.('focus') : undefined}
    />
  );
  const shell = { ...store, props, views, text, refresh, complete, commandTimer, away, ask };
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
          failed={writeFailed}
          question={question}
          ask={ask}
          onTimer={commandTimer}
          onComplete={(task) => void complete(task)}
        />
      )}
    </>
  );
}

/**
 * What Plan and Focus show: Focus's day (today unless statistics chose one; an empty date follows Tasks' today at
 * midnight), its Completed checkbox, and Focus's quiet line opening Plan at Parked. Shown again after another page,
 * Plan and Focus open as on a first visit.
 */
function useViewState({ view, background = false, focusDay }: PlanningAppProps) {
  const [showStart, setShowStart] = useState(false);
  const [focusDate, setFocusDate] = useState(focusDay ?? '');
  const [requestedFocusDay, setRequestedFocusDay] = useState(focusDay);
  // A dated Focus link comes from GTD Time. Include the completed steps whose time it counted.
  const [showCompleted, setShowCompleted] = useState(Boolean(focusDay));
  const shownView = background ? undefined : view;
  const [visited, setVisited] = useState(shownView);
  if (visited !== shownView) {
    setVisited(shownView);
    setFocusDate(shownView === 'focus' ? (focusDay ?? '') : '');
    setShowCompleted(shownView === 'focus' && Boolean(focusDay));
  }
  if (requestedFocusDay !== focusDay) {
    setRequestedFocusDay(focusDay);
    if (shownView === 'focus') {
      setFocusDate(focusDay ?? '');
      setShowCompleted(Boolean(focusDay));
    }
  }
  return {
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
 * The Focus session's two questions, Pause when away's and "Still going?", its timer commands and the completion of
 * its step. While the mini timer is open, its window notices that the time to ask has come. Returns what is read out too.
 */
function useSession(props: PlanningAppProps, store: PlusStore, mini: MiniWindow | undefined) {
  const { actions, language } = props;
  const { data, run } = store;
  const [spoken, announce] = useAnnouncement();
  const away = useAway(props, store, announce);
  const ask = useTimerAsk(data, language, mini?.window ?? window, () => {
    if (data?.focus.timer) commandTimer('keep', data.focus.timer.taskId);
  });
  /** Every command a surface gives is made here, so each Stop saves the time chosen while the session asks. */
  function command(action: TimerAction, taskId: string, focus: FocusState, options: TimerOptions = {}) {
    const recorded = action === 'stop' && ask ? { recordedSeconds: askedSeconds(ask, focus) } : {};
    return () => actions.timer(action, taskId, focus, { ...options, ...recorded });
  }
  /** One timer command; Start also sends its pomodoro length (none counts up) and the task's area. */
  function commandTimer(action: TimerAction, taskId: string, targetSeconds?: number, area?: Area) {
    if (data) void run(command(action, taskId, data.focus, { targetSeconds, area }));
  }
  // Completing the step alone would save Tasks' suggestion, so the chosen time is saved by a Stop first, made when Done
  // is pressed: the page does not render each second, and All goes on counting.
  const asked = ask && data?.focus.timer;
  const complete = useCompletion(
    actions,
    run,
    data,
    store.setCompleting,
    asked && { ...asked, stop: () => command('stop', asked.taskId, data.focus) },
  );
  // Read out once as it appears: after the away question when both wait.
  const question = away.question ? undefined : ask?.question;
  useEffect(() => {
    if (question) announce(question);
  }, [announce, question]);
  return { spoken, away, ask, commandTimer, complete };
}

/**
 * Pause when away: its commands run in the one write queue against the latest confirmed timer, read when they
 * run rather than when they were queued. Returns the toggle and question.
 */
function useAway(
  props: PlanningAppProps,
  store: Pick<PlusStore, 'run' | 'ledgerRef' | 'confirmed'>,
  announce: (message: string) => void,
): IdlePause {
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
  return away;
}

/**
 * Completes in Tasks, which marks the task done in `focusDay`'s queue: Focus's day by default, a calendar card's
 * own day, and Tasks' today for an empty one (the weekly review task). A related timer settles on its own day.
 * Each task's completion keeps its first request ID and Focus day until it is confirmed, so a retry, from any
 * view, resends both and a lost answer replays instead of completing again. `asked` is the session while "Still
 * going?" asks, with the Stop that saves the chosen time: its step is completed only once that is saved, and a retry
 * does not stop the same session again.
 */
function useCompletion(
  actions: PlusActions,
  run: QueuedRun,
  data: PlusData | undefined,
  setCompleting: PlusStore['setCompleting'],
  asked: { taskId: string; etag: string; stop: () => () => Promise<TimerSnapshot> } | undefined,
) {
  const completionIds = useRef(new Map<string, { requestId: string; focusDay: string; stopped?: string }>());
  return function complete(task: PlanningTask, focusDay = data?.focus.date ?? '') {
    let completion = completionIds.current.get(task.id);
    if (!completion) {
      completion = { requestId: crypto.randomUUID(), focusDay };
      completionIds.current.set(task.id, completion);
    }
    const kept = completion;
    const { requestId, focusDay: day } = kept;
    const stop = asked?.taskId === task.id && kept.stopped !== asked.etag ? asked.stop() : undefined;
    return run(async () => {
      if (stop) {
        await stop();
        kept.stopped = asked?.etag;
      }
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
  commandTimer: (action: TimerAction, taskId: string, targetSeconds?: number, area?: Area) => void;
  away: IdlePause;
  ask: TimerAsk | undefined;
}

/**
 * The foreground page: its header, what failed, its content and the timer bar. A task opens in the host's own task
 * dialog (`onOpenTask`), as on the Mac; Plan and Focus have no editor of their own.
 */
function MainPage(shell: Shell & { root: RefObject<HTMLDivElement | null>; timerBar: ReactNode }) {
  const { props, text, data, error, refresh, root, timerBar } = shell;
  const { view } = props;
  return (
    <div className={`plus-root plus-root-${view}`} ref={root}>
      <PageHeader {...shell} />
      {error && (
        // Above every page's content: what failed.
        <div className="plus-error" role="alert">
          <span>{error}</span>
          <button onClick={refresh}>{text.refresh}</button>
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
        // feature: plan.dependencies
        // Plan's cards and steps open Tasks' task details, whose Depends on picks dependencies from every task, as
        // on the Mac.
        editTask={(task) => props.onOpenTask(task.id)}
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
  ask,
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
      editTask={(task) => props.onOpenTask(task.id)}
      complete={(task) => void complete(task)}
      onOpenPlan={() => onViewChange?.('plan')}
      onTimer={commandTimer}
      timerSeconds={props.timerSeconds}
      onTimerSeconds={props.onTimerSeconds}
      idlePause={away.toggle}
      away={away.question}
      ask={ask}
    />
  );
}

/** What the timer bar and the mini timer show of the session, and what they act through. */
interface SessionProps {
  data: PlusData;
  timer: NonNullable<PlusData['focus']['timer']>;
  timerTask: PlanningTask | undefined;
  question: IdlePause['question'];
  ask: TimerAsk | undefined;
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

/** The session's step's estimate in minutes, 0 for none. */
function sessionMinutes({ data, timer, timerTask }: Pick<SessionProps, 'data' | 'timer' | 'timerTask'>): number {
  const { estimates, tasks } = data.focus;
  return estimates[timer.taskId] ?? timerTask?.estimatedMinutes ?? tasks[timer.taskId]?.estimatedMinutes ?? 0;
}

// feature: focus.timer
// feature: focus.still-going
// ui: focus/mini-timer
/**
 * The session's bar under the page, as the Mac's glass pill: a ring, the step over its status and task, the clock
 * counting up, Pause or Resume, Stop, Complete, Open Focus away from Focus, and the mini timer. While the session asks
 * "Still going?", the question and its times stand above the row, and the time to log in the status's place instead of
 * the clock.
 */
function TimerBar({
  data,
  timer,
  timerTask,
  question,
  ask,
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
  const seconds = ask ? askedSeconds(ask, data.focus) : elapsed(data.focus);
  const target = timer.mode === 'pomodoro' ? (timer.targetSeconds ?? 0) : 0;
  const { title, parent } = sessionNames(data, timer, timerTask, text.focus);
  return (
    <aside
      className={question || ask ? 'plus-timer-bar is-asking' : 'plus-timer-bar'}
      aria-label={text.focus}
      data-status={timer.status}
    >
      {question && !ask && <small className="plus-away-question">{text.away(question.minutes)}</small>}
      {ask && (
        // The row below has no clock then, whichever question shows; the times wait until the away one is answered.
        <div className="plus-timer-ask">
          <small className="plus-away-question">{question ? text.away(question.minutes) : ask.question}</small>
          {!question && <TimeChoices ask={ask} focus={data.focus} language={language} busy={busy} />}
        </div>
      )}
      <span className="plus-timer-ring">
        <TimerArcs progress={ringProgress(seconds, target, sessionMinutes({ data, timer, timerTask }))} />
      </span>
      <div className="plus-timer-step">
        <strong>{title}</strong>
        {(ask || !question) && (
          <span className="plus-timer-line">
            <small>{ask ? text.timeToLogIs(askedTime(ask, data.focus)) : running ? text.inFocus : text.paused}</small>
            {parent && <span> · {parent}</span>}
          </span>
        )}
      </div>
      {!ask && <output>{duration(seconds)}</output>}
      <TimerBarActions
        timer={timer}
        timerTask={timerTask}
        question={question}
        ask={ask}
        saves={ask && askedTime(ask, data.focus)}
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

/** The bar's buttons: the away question's answers, Still going, or Pause/Resume (the accent circle), then Stop,
 *  Complete, Open Focus and the mini timer. `saves` is the time a Stop saves while the session asks. */
function TimerBarActions({
  timer,
  timerTask,
  question,
  ask,
  saves,
  text,
  busy,
  miniOpen,
  onTimer,
  onComplete,
  onToggleMini,
  onOpenFocus,
}: Pick<SessionProps, 'timer' | 'timerTask' | 'question' | 'ask' | 'busy' | 'onTimer' | 'onComplete'> & {
  saves: string | undefined;
  text: ReturnType<typeof words>;
  miniOpen: boolean;
  onToggleMini: () => void;
  onOpenFocus?: () => void;
}) {
  return (
    <>
      <TimerBarAnswers timer={timer} question={question} ask={ask} text={text} busy={busy} onTimer={onTimer} />
      <button
        className="plus-icon"
        disabled={busy}
        aria-label={text.stop}
        title={saves ? text.stopSaving(saves) : text.stop}
        onClick={() => onTimer('stop', timer.taskId)}
      >
        <Square size={15} />
      </button>
      {timerTask && (
        <button
          className="plus-icon"
          disabled={busy}
          aria-label={text.complete}
          title={saves ? text.doneSaving(saves) : text.complete}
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
      {/* ui: focus/mini-timer.window */}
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

/** What stands first among the bar's buttons: Pause or Resume, or the answers of the question that waits. */
function TimerBarAnswers({
  timer,
  question,
  ask,
  text,
  busy,
  onTimer,
}: Pick<SessionProps, 'timer' | 'question' | 'ask' | 'busy' | 'onTimer'> & { text: ReturnType<typeof words> }) {
  if (question)
    return (
      <span className="plus-away-answers">
        <button disabled={busy} onClick={question.keep}>
          {text.keep}
        </button>
        <button disabled={busy} onClick={question.discard}>
          {text.discard}
        </button>
      </span>
    );
  if (ask)
    return ask.keep ? (
      <span className="plus-away-answers">
        <button disabled={busy} onClick={ask.keep}>
          {text.keepGoing}
        </button>
      </span>
    ) : null;
  const running = timer.status === 'running';
  return (
    <button
      className="plus-icon plus-timer-play"
      disabled={busy}
      aria-label={running ? text.pause : text.resume}
      title={running ? text.pause : text.resume}
      onClick={() => onTimer(running ? 'pause' : 'resume', timer.taskId)}
    >
      {running ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
    </button>
  );
}

/** The mini timer, in its own window; it acts through the timer bar's own functions, so the one write queue. */
function MiniTimerPortal({
  mini,
  data,
  timer,
  timerTask,
  question,
  ask,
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
      estimate={sessionMinutes({ data, timer, timerTask })}
      recorded={(day?.entries ?? [])
        .filter((entry) => entry.taskId === timer.taskId)
        .reduce((sum, entry) => sum + entry.seconds, 0)}
      busy={busy}
      failed={failed}
      onTimer={(action) => onTimer(action, timer.taskId)}
      onComplete={timerTask && (() => onComplete(timerTask))}
      away={question}
      ask={ask}
    />,
    mini.container,
  );
}
