import { Check, Pause, Play, Square } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import { displayedTitle, formattedMinutes, hasPlanningFlag, taskAncestors, taskIndex } from './domain';
import { FocusLogged, recordArea, type RecordWrite } from './FocusEntries';
import { words } from './i18n';
import type { FocusEntry, FocusState, FocusTaskInfo, Language, PlanState, PlanningTask, PlusActions } from './model';
import { areaColor, outcomeForTask } from './planning-outcomes';
import { PendingMark, useTick } from './StatusMarks';
import type { IdlePause } from './useIdlePause';
import { askedTime, type TimerAsk } from './useTimerAsk';

/** A Focus card's title: Plan's, else Tasks' Focus read's, else that it is unavailable. */
export function focusTitle(
  task: PlanningTask | undefined,
  known: FocusTaskInfo | undefined,
  language: Language,
): string {
  return displayedTitle(task?.title ?? known?.title ?? words(language).missingTask);
}

export interface FocusBlockProps {
  /**
   * Today's open step: complete, Start and the timer. A read-only one, on another day: no
   * controls. A completed one: no timer, and its title opens Tasks' own dialog.
   */
  mode?: 'today' | 'readonly' | 'done';
  taskId: string;
  task?: PlanningTask;
  /** What Tasks' Focus read says of the task, which Plan may not list. */
  known?: FocusTaskInfo;
  plan: PlanState;
  focus: FocusState;
  /** The day the card is shown on. */
  date: string;
  index: number;
  minutes: number;
  /** The task's records on the day; absent on a future day, which has nothing to log yet. */
  records?: FocusEntry[];
  language: Language;
  busy: boolean;
  /** A queue change waits for confirmation, or a confirmed completion for its re-read. */
  settling?: boolean;
  /** Records whose write is not yet confirmed. */
  pending?: ReadonlySet<string>;
  actions: Pick<PlusActions, 'addEntry' | 'updateEntry' | 'deleteEntry'>;
  writeRecord: RecordWrite;
  onTimer: (action: 'start' | 'pause' | 'resume' | 'stop', taskId: string) => void;
  /** The away question while it waits: on the session's card, Keep and Discard take Resume's place. */
  away?: IdlePause['question'];
  /** "Still going?" while the session asks: its card names the shared choice; the away question goes first. */
  ask?: TimerAsk;
  editTask: (task: PlanningTask) => void;
  complete: (task: PlanningTask) => void;
  onOpenTask?: (id: string) => void;
  /** A sortable step's: its row, its grip, and whether it is dragged or a drop lands by it. */
  slotRef?: (element: Element | null) => void;
  grip?: ReactNode;
  dragging?: boolean;
  insert?: 'before' | 'after';
  /** Focus's session card shows this step: its timer controls are there, not on the card. */
  heroed?: boolean;
}

// feature: focus.timer
// ui: focus/queue
export function FocusBlock(props: FocusBlockProps) {
  const { mode = 'today', taskId, task, known, plan, focus, date, language, settling = false } = props;
  const { slotRef, grip, dragging = false, insert } = props;
  const done = mode === 'done';
  // A task Plan does not list has its title and parent from Tasks' Focus read.
  const title = focusTitle(task, known, language);
  // This card's session, whatever day it began; its time counts on that day alone.
  const timed = focus.timer?.taskId === taskId ? focus.timer : undefined;
  const session = timed?.day === date ? focus : undefined;
  const timer = mode === 'today' ? timed : undefined;
  const card = { ...props, title, timer };
  return (
    <li
      ref={slotRef}
      className={`plus-focus-slot ${dragging ? 'is-dragging' : ''} ${insert ? `is-insert-${insert}` : ''}`}
      data-task-id={taskId}
    >
      <article
        className={`plus-focus-block ${timer ? 'is-current' : ''} ${settling ? 'is-pending' : ''} ${done ? 'is-done' : ''}`}
        style={{ '--area-color': cardColor(task, known, plan) } as CSSProperties}
        aria-busy={settling || undefined}
      >
        {grip}
        <CardCheck {...card} />
        <div className="plus-focus-block-content">
          <CardTop {...card} />
          <CardParent {...card} />
          <CardFooter {...card} session={session} />
        </div>
        {task && mode === 'today' && !props.heroed && <CardTimerControls {...card} />}
      </article>
    </li>
  );
}

/** A card's props with its title, and its running or paused session today. */
type CardProps = FocusBlockProps & { title: string; timer: FocusState['timer'] | undefined };

/** The card's area colour; a task Plan does not list takes its parent's when Plan lists the parent. */
function cardColor(task: PlanningTask | undefined, known: FocusTaskInfo | undefined, plan: PlanState): string {
  if (task) return areaColor(task, plan.tasks);
  const parent = known?.parentId ? taskIndex(plan.tasks).get(known.parentId) : undefined;
  return parent ? areaColor(parent, plan.tasks) : 'var(--plus-area-none)';
}

/** The card's status word, and the action its timer button takes. */
function cardStatus({ index, mode = 'today', timer, language }: CardProps) {
  let status = '';
  if (index === 0 && mode === 'today') status = language === 'zh' ? '下一步' : 'Up next';
  let timerAction: 'start' | 'pause' | 'resume' = 'start';
  if (timer) {
    status = words(language).paused;
    if (timer.status === 'running') status = language === 'zh' ? '正在做' : 'Now';
    timerAction = timer.status === 'running' ? 'pause' : 'resume';
  }
  return { status, timerAction };
}

/** Completed, the complete button of today's open step, or an empty slot that keeps the title in line. */
function CardCheck({ mode = 'today', task, title, language, busy, settling = false, complete }: CardProps) {
  const text = words(language);
  if (mode === 'done')
    return (
      <span className="plus-checkbox is-done" role="img" aria-label={text.completed}>
        <Check size={13} />
      </span>
    );
  if (task && mode === 'today')
    return (
      <button
        className="plus-checkbox"
        // Todoist's priority ring: the API's priority 4 is P1.
        data-priority={task.priority}
        aria-label={`${text.complete}: ${title}${settling ? `, ${text.updating}` : ''}`}
        disabled={busy || settling}
        onClick={() => complete(task)}
      >
        {settling ? <PendingMark language={language} /> : <Check size={13} />}
      </button>
    );
  // A task Plan does not list, or another day's, keeps its title in line.
  return <span className="plus-checkbox-slot" aria-hidden="true" />;
}

/** The card's title, which opens the task, and its status. */
function CardTop(props: CardProps) {
  const { mode, task, taskId, title, timer, editTask, onOpenTask } = props;
  const { status } = cardStatus(props);
  let heading = <span className="plus-focus-title">{title}</span>;
  if (mode === 'done')
    // A done step Plan no longer lists still opens in Tasks' details, by its ID.
    heading = (
      <button className="plus-focus-title" onClick={() => onOpenTask?.(taskId)}>
        {title}
      </button>
    );
  else if (task)
    heading = (
      <button className="plus-focus-title" onClick={() => editTask(task)}>
        {title}
      </button>
    );
  return (
    <div className="plus-focus-block-top">
      {heading}
      {status && <span className={`plus-focus-status ${timer ? 'is-current' : ''}`}>{status}</span>}
    </div>
  );
}

/** The step's outcome, with its whole path as the tooltip; else the parent Tasks' Focus read names. */
function CardParent({ task, known, taskId, plan, language }: CardProps) {
  if (!task)
    return known?.parentTitle ? <span className="plus-focus-parent">{displayedTitle(known.parentTitle)}</span> : null;
  const outcome = outcomeForTask(task, plan.tasks);
  if (outcome.id === taskId) return null;
  const parentPath = taskAncestors(task, plan.tasks)
    .map((parent) => displayedTitle(parent.title))
    .join(' › ');
  return (
    <span className="plus-focus-parent" aria-label={language === 'zh' ? '父任务' : 'Parent task'} title={parentPath}>
      {displayedTitle(outcome.title)}
    </span>
  );
}

/** The card's one time number: what is logged, ticking while its session runs. */
function CardFooter({
  taskId,
  task,
  known,
  title,
  plan,
  date,
  minutes,
  records,
  session,
  language,
  busy,
  pending,
  actions,
  writeRecord,
}: CardProps & { session: FocusState | undefined }) {
  const text = words(language);
  let estimate = text.unknown;
  if (minutes) estimate = text.est(formattedMinutes(minutes));
  else if (task && hasPlanningFlag(task, 'quick')) estimate = text.executionQuick;
  return (
    <div className="plus-focus-block-footer">
      <span className="plus-focus-estimate">{estimate}</span>
      {records && (
        <>
          <span aria-hidden="true">·</span>
          <FocusLogged
            taskId={taskId}
            title={title}
            date={date}
            records={records}
            session={session}
            area={recordArea(taskId, plan, known, records)}
            timezone={plan.timezone}
            language={language}
            busy={busy}
            pending={pending}
            actions={actions}
            write={writeRecord}
          />
        </>
      )}
    </div>
  );
}

// feature: focus.still-going
/** While the session asks: Still going, and Stop and Done with the time they save, chosen on the bar or the session card. */
function CardAskControls({ ask, ...props }: CardProps & { ask: TimerAsk }) {
  const { taskId, task, title, focus, language, busy, settling = false, onTimer, complete } = props;
  const text = words(language);
  // All goes on counting while the session runs, on this card alone.
  useTick(focus.timer?.status === 'running');
  const time = askedTime(ask, focus);
  const waiting = busy || settling;
  return (
    <div className="plus-focus-timer-controls">
      {ask.keep && (
        <button
          className="plus-focus-timer-action is-primary"
          aria-label={`${text.keepGoing}: ${title}`}
          disabled={waiting}
          onClick={ask.keep}
        >
          {text.keepGoing}
        </button>
      )}
      <button
        className="plus-focus-timer-action"
        aria-label={`${text.stopSaving(time)}: ${title}`}
        title={text.stopSaving(time)}
        disabled={waiting}
        onClick={() => onTimer('stop', taskId)}
      >
        <Square size={13} />
        {time}
      </button>
      {task && (
        <button
          className="plus-focus-timer-action"
          aria-label={`${text.doneSaving(time)}: ${title}`}
          title={text.doneSaving(time)}
          disabled={waiting}
          onClick={() => complete(task)}
        >
          <Check size={15} />
          {time}
        </button>
      )}
    </div>
  );
}

/** Start, Pause or Resume and Stop; while the away question waits, Keep and Discard take Resume's place. */
function CardTimerControls(props: CardProps) {
  const { taskId, title, focus, timer, away, ask, language, busy, settling = false, onTimer } = props;
  const text = words(language);
  const { timerAction } = cardStatus(props);
  const waiting = busy || settling;
  if (timer && ask && !away) return <CardAskControls {...props} ask={ask} />;
  return (
    <div className="plus-focus-timer-controls">
      {timer && away ? (
        <>
          <button
            className="plus-focus-timer-action is-primary"
            aria-label={`${text.keep}: ${title}`}
            disabled={waiting}
            onClick={away.keep}
          >
            {text.keep}
          </button>
          <button
            className="plus-focus-timer-action"
            aria-label={`${text.discard}: ${title}`}
            disabled={waiting}
            onClick={away.discard}
          >
            {text.discard}
          </button>
        </>
      ) : (
        <button
          className="plus-focus-timer-action is-primary"
          aria-label={`${text[timerAction]}: ${title}`}
          disabled={waiting || Boolean(focus.timer && !timer)}
          onClick={() => onTimer(timerAction, taskId)}
        >
          {timer?.status === 'running' ? <Pause size={17} /> : <Play size={17} />}
          {text[timerAction]}
        </button>
      )}
      {timer && (
        <button
          className="plus-focus-timer-action"
          aria-label={`${text.stop}: ${title}`}
          disabled={waiting}
          onClick={() => onTimer('stop', taskId)}
        >
          <Square size={13} />
          {language === 'zh' ? '结束计时' : 'Stop'}
        </button>
      )}
    </div>
  );
}
