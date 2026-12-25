import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { DragDropProvider, DragOverlay, useDragOperation } from '@dnd-kit/react';
import { useSortable } from '@dnd-kit/react/sortable';
import { SortableKeyboardPlugin } from '@dnd-kit/dom/sortable';
import { pointerIntersection } from '@dnd-kit/collision';
import { ArrowLeft, ChevronLeft, ChevronRight, GripVertical } from 'lucide-react';
import { Checkbox, KitLanguageScope, Select } from '@ziyixi/ui-kit';
import { addDays, displayedTitle, effectiveArea, formattedMinutes, taskIndex } from './domain';
import { unplannedDue, unplannedText } from './deadlines';
import { dragHandle, dragInstructions, spokenDrags, type SpokenName } from './drag-announcements';
import { FocusBlock, focusTitle, type FocusBlockProps } from './FocusBlock';
import { FocusDue } from './FocusDue';
import { FocusHero } from './FocusHero';
import type { RecordWrite } from './FocusEntries';
import { areaColor, outcomeForTask } from './planning-outcomes';
import { moved, pendingStep, predictMove, withRecord } from './plan-updates';
import { planVisibility } from './plan-visibility';
import { planningSensors } from './row-drag';
import { readableDate } from './PlanningCalendar';
import { LoggedTime } from './StatusMarks';
import { words } from './i18n';
import type { IdlePause } from './useIdlePause';
import type { TimerAsk } from './useTimerAsk';
import type {
  Area,
  DayPlan,
  DeletedEntry,
  FocusRange,
  FocusState,
  Language,
  PlanState,
  PlanningTask,
  PlusActions,
  RunOperation,
  SavedEntry,
} from './model';

/** What a Focus drag says: the dragged step's title, and the place it is over. */
export function focusDragName(language: Language): SpokenName {
  return (data, as) => {
    if (as === 'target' && typeof data?.position === 'number')
      return language === 'zh' ? `第 ${data.position + 1} 项` : `position ${data.position + 1}`;
    return typeof data?.title === 'string' ? data.title : undefined;
  };
}

interface Props {
  plan: PlanState;
  /** Tasks' today: its queue and records, and the timer. */
  focus: FocusState;
  /** The queues the quiet deadline line looks in: this week's, or only today's. */
  days?: readonly DayPlan[];
  /** Opens Plan › Review with Parked focused. */
  onShowStart?: () => void;
  /** The day the view is around; today unless another is chosen. */
  date?: string;
  /** Shows another day. */
  onNavigate?: (date: string) => void;
  /** Opens the host's statistics page, its GTD Time tab. */
  onOpenGtd?: (tab?: 'overview' | 'time') => void;
  language: Language;
  busy: boolean;
  /** Day cards whose queue write is not yet confirmed. */
  pending?: ReadonlySet<string>;
  /** Completed task IDs that wait for the re-read showing the result. */
  completing?: ReadonlySet<string>;
  /** Record writes go through the App's queue; other days are read with `readFocus`. */
  actions: PlusActions;
  run: RunOperation;
  /** Confirmed writes so far: each one reads the days shown again. */
  written?: number;
  /** The header's Completed checkbox: the day's completed steps follow the open ones. */
  showCompleted?: boolean;
  /** Opens Tasks' own task dialog, where a completed step can be reopened. */
  onOpenTask: (id: string) => void;
  editTask: (task: PlanningTask) => void;
  complete: (task: PlanningTask) => void;
  onOpenPlan: () => void;
  /** A timer command; Start sends the chosen pomodoro length, none to count up, and the task's area. */
  onTimer: (action: 'start' | 'pause' | 'resume' | 'stop', taskId: string, targetSeconds?: number, area?: Area) => void;
  /** The timer length to open with, in seconds, 0 to count up, and where a new choice goes. */
  timerSeconds?: number;
  onTimerSeconds?: (seconds: number) => void;
  /** Pause when away's toggle, shown after the Timer select; absent without the API or a host setting. */
  idlePause?: IdlePause['toggle'];
  /** The away question while it waits: the session's card answers it in Resume's place, as the timer bar does. */
  away?: IdlePause['question'];
  /** "Still going?" while the session asks: the session's card and the timer bar answer it. */
  ask?: TimerAsk;
}

// feature: plan.day-queue
/**
 * Daily execution and editable time records. Today uses the page's data; other days are read from
 * Tasks and kept while Focus is open. The previous day stays dimmed while the next one loads.
 */
export function FocusView(props: Props) {
  const { focus, onNavigate = () => {}, language, actions, run, written = 0 } = props;
  const text = words(language);
  const today = focus.date;
  const date = props.date ?? today;
  const onToday = date === today;
  const read = useFocusDay(actions, date, written, onToday);
  const todayRange = useMemo<FocusRange>(() => ({ days: [focus], tasks: focus.tasks, today }), [focus, today]);
  const current = onToday ? todayRange : read.range;
  // Keep the last day on screen while another one loads.
  const [last, setLast] = useState(current);
  if (current && current !== last) setLast(current);
  const shown = current ?? last;
  const waiting = !current && Boolean(shown);
  // Confirm-first: a record shows its new value once Tasks saved it; until then its row waits.
  const writeRecord: RecordWrite = (key, write) =>
    run(
      async () => {
        const result = await write();
        read.merge(result);
        return result;
      },
      { pending: [key] },
    );
  return (
    <>
      <FocusToolbar date={date} today={today} language={language} onNavigate={onNavigate} onOpenGtd={props.onOpenGtd} />
      {read.failed && (
        <div className="plus-error" role="alert">
          <span>{text.loadFailed}</span>
          <button onClick={read.retry}>{text.refresh}</button>
        </div>
      )}
      {shown ? (
        <div
          className={`plus-focus-range ${waiting ? 'is-loading' : ''}`}
          aria-busy={(!onToday && read.loading) || undefined}
          inert={waiting || undefined}
        >
          <FocusDay {...props} day={shown.days[0]!} tasks={shown.tasks} writeRecord={writeRecord} />
        </div>
      ) : (
        !read.failed && (
          <p className="plus-muted" role="status">
            {text.loadingDays}
          </p>
        )
      )}
    </>
  );
}

/** A day read from Tasks, and the confirmed write count it was read after. */
interface CachedDay {
  range: FocusRange;
  written: number;
}

/**
 * Other days from Tasks, cached while Focus is open. Confirmed writes refresh the displayed day;
 * record writes also merge into every cached day.
 */
function useFocusDay(actions: PlusActions, date: string, written: number, skip: boolean) {
  const [cache, setCache] = useState<ReadonlyMap<string, CachedDay>>(() => new Map());
  const [failed, setFailed] = useState('');
  const [attempt, setAttempt] = useState(0);
  const saved = skip ? undefined : cache.get(date);
  const fresh = saved?.written === written;
  useEffect(() => {
    if (skip || fresh) return;
    let current = true;
    actions.readFocus(date).then(
      (range) => {
        if (!current) return;
        setCache((days) => new Map(days).set(date, { range, written }));
        setFailed('');
      },
      () => {
        if (current) setFailed(date);
      },
    );
    return () => {
      current = false;
    };
  }, [actions, date, written, skip, fresh, attempt]);
  return {
    range: saved?.range,
    loading: !skip && !fresh && failed !== date,
    failed: !skip && failed === date,
    retry: () => {
      setFailed('');
      setAttempt((count) => count + 1);
    },
    merge: (result: SavedEntry | DeletedEntry) => {
      const entry = 'savedEntry' in result ? result.savedEntry : undefined;
      const removed = 'deletedEntry' in result ? result.deletedEntry : undefined;
      setCache(
        (days) =>
          new Map(
            [...days].map(([range, value]) => [
              range,
              {
                ...value,
                range: { ...value.range, days: value.range.days.map((day) => withRecord(day, entry, removed)) },
              },
            ]),
          ),
      );
    },
  };
}

// ui: focus/settings
/** Previous/next day, Today, and the statistics page. */
function FocusToolbar({
  date,
  today,
  language,
  onNavigate,
  onOpenGtd,
}: {
  date: string;
  today: string;
  language: Language;
  onNavigate: (date: string) => void;
  onOpenGtd?: (tab?: 'overview' | 'time') => void;
}) {
  const text = words(language);
  return (
    <div className="plus-focus-toolbar">
      <nav className="plus-focus-nav" aria-label={language === 'zh' ? '选择日期' : 'Choose dates'}>
        <button aria-label={text.previousDay} onClick={() => onNavigate(addDays(date, -1))}>
          <ChevronLeft size={18} />
        </button>
        <button aria-label={text.nextDay} onClick={() => onNavigate(addDays(date, 1))}>
          <ChevronRight size={18} />
        </button>
        <button className="plus-focus-today" disabled={date === today} onClick={() => onNavigate(today)}>
          {text.today}
        </button>
      </nav>
      {onOpenGtd && (
        <button className="plus-focus-statistics" onClick={() => onOpenGtd('time')}>
          {language === 'zh' ? '查看统计' : 'View statistics'}
        </button>
      )}
    </div>
  );
}

/** The day's queue, its time and its records, which the summary and the cards share. */
function dayFacts({
  plan,
  focus,
  day,
  tasks,
}: {
  plan: PlanState;
  focus: FocusState;
  day: DayPlan;
  tasks: FocusRange['tasks'];
}) {
  const byId = taskIndex(plan.tasks);
  const future = day.date > focus.date;
  const queue = day.taskIds.filter((id) => !day.completedTaskIds.includes(id));
  const minutesOf = (id: string) =>
    focus.estimates[id] ?? byId.get(id)?.estimatedMinutes ?? tasks[id]?.estimatedMinutes ?? 0;
  // Steps with records here that left the day's queue (moved on, removed): their time still counts
  // and stays editable, so every record of the day has a card.
  const others = future
    ? []
    : [...new Set(day.entries.map((entry) => entry.taskId))].filter(
        (id) => !day.taskIds.includes(id) && !day.completedTaskIds.includes(id),
      );
  return {
    byId,
    future,
    isToday: day.date === focus.date,
    queue,
    minutesOf,
    others,
    totalMinutes: queue.reduce((sum, id) => sum + minutesOf(id), 0),
    // The day's records, and the session when it counts on this day.
    logged: day.entries.reduce((sum, entry) => sum + entry.seconds, 0),
    session: focus.timer?.day === day.date ? focus : undefined,
    unknown: queue.filter((id) => !minutesOf(id) && !byId.get(id)?.planningFlags?.includes('quick')).length,
  };
}

type DayFacts = ReturnType<typeof dayFacts>;

/**
 * A step reordered keeps keyboard focus on its grip, though React moves its node. Returns the list's
 * ref and the call that names the moved step.
 */
function useGripFocus() {
  const list = useRef<HTMLOListElement>(null);
  const [focusMoved, setFocusMoved] = useState<string>();
  useEffect(() => {
    if (!focusMoved || !list.current) return;
    setFocusMoved(undefined);
    // Only where focus was lost or is still in the list; never pulled back from elsewhere.
    const active = (list.current.getRootNode() as Document | ShadowRoot).activeElement;
    if (active && active !== document.body && !list.current.contains(active)) return;
    [...list.current.querySelectorAll<HTMLElement>('.plus-focus-slot')]
      .find((slot) => slot.dataset.taskId === focusMoved)
      ?.querySelector<HTMLElement>('.plus-focus-grip')
      ?.focus();
  }, [focusMoved]);
  return { list, setFocusMoved };
}

type DayProps = Props & {
  day: DayPlan;
  tasks: FocusRange['tasks'];
  writeRecord: RecordWrite;
};

/**
 * One day's steps. Today they run: Start, the timer and completion. Any other day is read-only,
 * though records of today and past days can still be changed.
 */
function FocusDay(props: DayProps) {
  const { plan, focus, day, days = [focus], onShowStart, language, run, actions, showCompleted = false } = props;
  const text = words(language);
  // The drag instructions every grip names.
  const hintId = useId();
  const { list, setFocusMoved } = useGripFocus();
  // Counting up until another length is chosen: Start, work, then complete the step, which saves its time.
  const [targetSeconds, setTargetSeconds] = useState(props.timerSeconds ?? 0);
  const facts = dayFacts(props);
  const { queue, isToday, others } = facts;
  const completed = showCompleted ? day.completedTaskIds : [];
  // A hint only: something that should have started has nothing planned this week. Only what
  // Plan shows counts, so the jump to Review finds every one.
  const due = unplannedDue(planVisibility(plan).tasks, days, focus.date, plan.dependencies);
  const openPlan = (
    <button className="plus-button" onClick={props.onOpenPlan}>
      <ArrowLeft size={15} />
      {language === 'zh' ? '调整计划' : 'Adjust plan'}
    </button>
  );
  const hero = heroStep(props, facts);
  const block = blockProps(props, facts, targetSeconds, hero);
  const steps = (
    <ol
      ref={list}
      className={`plus-focus-stack ${isToday ? 'is-sortable' : ''}`}
      aria-label={stepsLabel(day.date, isToday, language)}
    >
      {queue.map((id, index) =>
        isToday ? (
          <SortableFocusBlock key={id} {...block(id, index, 'today')} hint={hintId} />
        ) : (
          <FocusBlock key={id} {...block(id, index, 'readonly')} />
        ),
      )}
    </ol>
  );
  return (
    <>
      <DayHero {...props} facts={facts} hero={hero} targetSeconds={targetSeconds} block={block} />
      <FocusSummary
        {...props}
        facts={facts}
        targetSeconds={targetSeconds}
        onTargetSeconds={(seconds) => {
          setTargetSeconds(seconds);
          props.onTimerSeconds?.(seconds);
        }}
        openPlan={openPlan}
      />
      {isToday && focus.finishedPomodoro && (
        <p className="plus-muted" role="status">
          {formattedMinutes(focus.finishedPomodoro.targetSeconds / 60)}{' '}
          {language === 'zh' ? '专注已完成' : 'focus completed'}
        </p>
      )}
      {isToday && due.past + due.window + due.dependencies > 0 && (
        <button className="planning-runway plus-focus-runway" title={text.showInPlan} onClick={onShowStart}>
          {unplannedText(due, language)}
        </button>
      )}
      {queue.length > 0 && !isToday && steps}
      {queue.length > 0 && isToday && (
        <FocusDragArea
          language={language}
          plan={plan}
          facts={facts}
          hintId={hintId}
          onDrop={(id, beforeId) => {
            // The step shows in its new place at once and waits there until Tasks confirms.
            void run(() => actions.moveTaskToDay(id, day, day, beforeId), {
              pending: [pendingStep(day.date, id)],
              predict: predictMove(id, day.date, day.date, beforeId),
            });
            setFocusMoved(id);
          }}
        >
          {steps}
        </FocusDragArea>
      )}
      {queue.length === 0 && completed.length === 0 && <EmptyDay {...props} isToday={isToday} openPlan={openPlan} />}
      {completed.length > 0 && (
        // Never inside the queue: completed steps are not reordered or started.
        <FocusSection className="plus-focus-done" heading={text.completed}>
          {completed.map((id, index) => (
            <FocusBlock key={id} {...block(id, index, 'done')} />
          ))}
        </FocusSection>
      )}
      {others.length > 0 && (
        // Read-only: only their records change here.
        <FocusSection className="plus-focus-other" heading={text.otherTime}>
          {others.map((id, index) => (
            <FocusBlock key={id} {...block(id, index, 'readonly')} />
          ))}
        </FocusSection>
      )}
    </>
  );
}

/** A day without steps: on today with the tasks due today, each one click from the queue. */
function EmptyDay({
  plan,
  language,
  busy,
  run,
  actions: { planToday },
  editTask,
  isToday,
  openPlan,
}: DayProps & { isToday: boolean; openPlan: ReactNode }) {
  const nothing = language === 'zh' ? '今天还没有安排步骤。' : 'No steps planned for today.';
  return (
    <section className="plus-focus-empty">
      <p>{isToday ? nothing : words(language).noStepsDay}</p>
      {isToday && planToday && (
        <FocusDue
          plan={plan}
          language={language}
          busy={busy}
          onOpen={editTask}
          onAdd={(task, openChildren) => void run(() => planToday(task, openChildren))}
        />
      )}
      {openPlan}
    </section>
  );
}

/** The steps list's name: today's steps, or the steps of the day shown. */
function stepsLabel(date: string, isToday: boolean, language: Language) {
  if (isToday) return language === 'zh' ? '今天的步骤' : "Today's steps";
  return `${language === 'zh' ? '步骤' : 'Steps'}: ${readableDate(date, language)}`;
}

/** The session card of today's session, or of the day's first step before one starts. */
function DayHero(
  props: DayProps & {
    facts: DayFacts;
    hero: HeroStep | undefined;
    targetSeconds: number;
    block: ReturnType<typeof blockProps>;
  },
) {
  const { plan, focus, language, facts, hero, targetSeconds, block } = props;
  if (!hero) return null;
  return (
    <FocusHero
      plan={plan}
      focus={focus}
      taskId={hero.taskId}
      title={focusTitle(facts.byId.get(hero.taskId), props.tasks[hero.taskId], language)}
      minutes={facts.minutesOf(hero.taskId)}
      idleStart={hero.idle}
      targetSeconds={targetSeconds}
      language={language}
      busy={props.busy || Boolean(props.completing?.has(hero.taskId))}
      away={props.away}
      ask={props.ask}
      onTimer={block(hero.taskId, 0, 'today').onTimer}
      complete={props.complete}
    />
  );
}

/**
 * The step the session card shows today: the session's, running or paused, whatever day it began, else the day's
 * first open step, offered with Start. None on another day.
 */
type HeroStep = { taskId: string; idle: boolean };

function heroStep(props: DayProps, facts: DayFacts): HeroStep | undefined {
  if (!facts.isToday) return undefined;
  const timer = props.focus.timer;
  if (timer?.taskId) return { taskId: timer.taskId, idle: false };
  const first = facts.queue[0];
  return first ? { taskId: first, idle: true } : undefined;
}

/** The card props of one step on the day, in the given mode; the session card's step leaves its controls there. */
function blockProps(props: DayProps, facts: DayFacts, targetSeconds: number, hero?: HeroStep) {
  const { plan, focus, day, tasks, language, busy, pending, completing, actions, writeRecord, onTimer } = props;
  const { byId, future, minutesOf } = facts;
  return (id: string, index: number, mode: 'today' | 'readonly' | 'done'): FocusBlockProps => ({
    mode,
    taskId: id,
    task: byId.get(id),
    known: tasks[id],
    plan,
    focus,
    date: day.date,
    // A future day has nothing to log yet.
    records: future ? undefined : day.entries.filter((entry) => entry.taskId === id),
    language,
    busy,
    pending,
    actions,
    writeRecord,
    settling: mode === 'today' && Boolean(completing?.has(id) || pending?.has(pendingStep(day.date, id))),
    onTimer: (action, taskId) => {
      const task = byId.get(taskId);
      if (action !== 'start') onTimer(action, taskId);
      else if (task) onTimer(action, taskId, targetSeconds || undefined, effectiveArea(task, plan.tasks));
    },
    away: props.away,
    ask: props.ask,
    editTask: props.editTask,
    complete: props.complete,
    onOpenTask: props.onOpenTask,
    index,
    minutes: minutesOf(id),
    heroed: mode === 'today' && id === hero?.taskId,
  });
}

/** The day's totals, and today's timer length and Pause when away toggle. */
function FocusSummary({
  language,
  focus,
  busy,
  idlePause,
  facts,
  targetSeconds,
  onTargetSeconds,
  openPlan,
}: DayProps & {
  facts: DayFacts;
  targetSeconds: number;
  onTargetSeconds: (seconds: number) => void;
  openPlan: ReactNode;
}) {
  const text = words(language);
  const { queue, totalMinutes, unknown, logged, session, isToday } = facts;
  let stepLabel = language === 'zh' ? '个步骤' : 'steps';
  if (language === 'en' && queue.length === 1) stepLabel = 'step';
  return (
    <div className="plus-focus-summary">
      <div className="plus-focus-totals">
        <strong>{formattedMinutes(totalMinutes)}</strong>
        <span>
          {queue.length} {stepLabel}
        </span>
        {unknown > 0 && (
          <span>
            {unknown} {text.unknown.toLowerCase()}
          </span>
        )}
        {(logged > 0 || session) && (
          <span>
            · <LoggedTime seconds={logged} session={session} label={text.logged} />
          </span>
        )}
      </div>
      {queue.length > 0 && (
        <div className="plus-focus-controls">
          {isToday && (
            <span className="plus-focus-duration">
              <span aria-hidden="true">{language === 'zh' ? '计时' : 'Timer'}</span>
              <KitLanguageScope language={language}>
                <Select
                  label={language === 'zh' ? '计时方式' : 'Timer duration'}
                  size="s"
                  value={targetSeconds}
                  disabled={busy || Boolean(focus.timer)}
                  options={[
                    { value: 0, label: language === 'zh' ? '正计时' : 'Count up' },
                    { value: 25 * 60, label: language === 'zh' ? '25 分钟' : '25 min' },
                    { value: 50 * 60, label: language === 'zh' ? '50 分钟' : '50 min' },
                  ]}
                  onChange={onTargetSeconds}
                />
              </KitLanguageScope>
            </span>
          )}
          {isToday && idlePause && (
            <span className="plus-completed-toggle" title={text.pauseWhenAwayHint}>
              <Checkbox checked={idlePause.checked} onChange={idlePause.onChange}>
                {text.pauseWhenAway}
              </Checkbox>
            </span>
          )}
          {isToday && idlePause?.refused && <span className="plus-idle-refused">{text.awayRefused}</span>}
          {openPlan}
        </div>
      )}
    </div>
  );
}

/** Where a dragged Focus step came from or is over. */
type FocusDragData = { taskId?: string; position?: number } | undefined;

/**
 * Today's open steps reorder: one MoveFocusStep within the day per drop, named by the moved step and
 * the step it now comes before.
 */
function FocusDragArea({
  language,
  plan,
  facts,
  hintId,
  onDrop,
  children,
}: {
  language: Language;
  plan: PlanState;
  facts: DayFacts;
  hintId: string;
  onDrop: (id: string, beforeId: string | undefined) => void;
  children: ReactNode;
}) {
  const plugins = useMemo(() => spokenDrags(language, focusDragName(language)), [language]);
  const { queue, byId } = facts;
  return (
    <DragDropProvider
      key={language}
      plugins={plugins}
      sensors={planningSensors}
      onDragEnd={({ canceled, operation }) => {
        if (canceled) return;
        const source = operation.source?.data as FocusDragData;
        const target = operation.target?.data as FocusDragData;
        if (
          !source?.taskId ||
          source.position === undefined ||
          target?.position === undefined ||
          source.taskId === target.taskId
        )
          return;
        const id = source.taskId;
        const next = moved(queue, source.position, target.position);
        onDrop(id, next[next.indexOf(id) + 1]);
      }}
    >
      {/* Hidden, like dnd-kit's own: read only as the grips' description. */}
      <span id={hintId} hidden>
        {dragInstructions(language)}
      </span>
      {children}
      {/* Finish preview cleanup at once, keeping dnd-kit's keyboard focus restoration. */}
      <DragOverlay style={{ pointerEvents: 'none' }} dropAnimation={() => undefined}>
        {(source) => {
          const id = String(source.data?.taskId ?? '');
          const task = byId.get(id);
          const outcome = task ? outcomeForTask(task, plan.tasks) : undefined;
          return (
            <div
              className="planning-step-overlay plus-focus-overlay"
              aria-hidden="true"
              inert
              style={
                {
                  '--area-color': task ? areaColor(task, plan.tasks) : 'var(--plus-area-none)',
                } as CSSProperties
              }
            >
              <strong>{String(source.data?.title ?? '')}</strong>
              {outcome && outcome.id !== id && <small>{displayedTitle(outcome.title)}</small>}
            </div>
          );
        }}
      </DragOverlay>
    </DragDropProvider>
  );
}

/** A titled list of read-only cards below the day's queue. */
function FocusSection({ className, heading, children }: { className: string; heading: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <section className={className} aria-labelledby={headingId}>
      <h2 id={headingId} className="plus-focus-divider">
        {heading}
      </h2>
      <ul className="plus-focus-stack">{children}</ul>
    </section>
  );
}

/**
 * One of today's open steps, which drags by its whole row to another step's place, or by its grip
 * with the keyboard. A step waiting for a write, or with a session, stays where it is.
 */
function SortableFocusBlock({
  hint,
  ...props
}: FocusBlockProps & {
  /** The ID of the drag instructions, which every grip names. */
  hint: string;
}) {
  const { taskId, index: position, language, busy, settling = false } = props;
  const title = focusTitle(props.task, props.known, language);
  const timed = props.focus.timer?.taskId === taskId;
  const { ref, handleRef, isDragSource } = useSortable({
    id: `focus:${taskId}`,
    index: position,
    group: `focus:${props.date}`,
    type: 'focus-step',
    accept: 'focus-step',
    // As in Week: the arrows step between steps, and nothing moves the DOM while dragging.
    plugins: [SortableKeyboardPlugin],
    collisionDetector: pointerIntersection,
    disabled: busy || settling || timed,
    data: { taskId, title, position },
  });
  // A step dragged over this one draws the line where it will land: before it moving earlier,
  // after it moving later.
  const { source, target } = useDragOperation();
  const from = source?.data?.position as number | undefined;
  const insert =
    target?.id === `focus:${taskId}` && source?.id !== target.id && from !== undefined
      ? position < from
        ? 'before'
        : 'after'
      : undefined;
  return (
    <FocusBlock
      {...props}
      slotRef={ref}
      dragging={isDragSource}
      insert={insert}
      grip={
        <button
          ref={handleRef}
          type="button"
          className="plus-focus-grip"
          {...dragHandle(language, hint)}
          // A waiting grip stays focusable, so a keyboard drop keeps focus on the step.
          disabled={busy || timed}
          aria-disabled={settling || undefined}
          title={
            timed
              ? language === 'zh'
                ? '先结束当前计时再移动'
                : 'Stop the current session before moving this step'
              : undefined
          }
          aria-label={`${language === 'zh' ? '移动步骤：' : 'Move step: '}${title}${settling ? `, ${words(language).updating}` : ''}`}
        >
          <GripVertical size={14} />
        </button>
      }
    />
  );
}
