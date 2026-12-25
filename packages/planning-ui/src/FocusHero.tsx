import type { CSSProperties } from 'react';
import { Check, Pause, Play, Square } from 'lucide-react';
import { Button, Segmented, Tag } from '@ziyixi/ui-kit';
import { displayedTitle, duration, elapsed, formattedMinutes, taskIndex } from './domain';
import { words } from './i18n';
import type { FocusState, Language, PlanState, PlanningTask } from './model';
import { areaColor, outcomeSteps } from './planning-outcomes';
import { ringProgress, TimerArcs, useTick } from './StatusMarks';
import { ALL, recordedSeconds } from './timer-ask';
import type { IdlePause } from './useIdlePause';
import { askedSeconds, askedTime, type TimerAsk } from './useTimerAsk';

export interface FocusHeroProps {
  plan: PlanState;
  focus: FocusState;
  taskId: string;
  /** The step's title, as its card writes it. */
  title: string;
  /** The step's estimate in minutes, 0 for none. */
  minutes: number;
  /** Before a session starts: the day's first step, offered with Start. */
  idleStart: boolean;
  /** The chosen timer length in seconds, 0 to count up; an idle start's ring and caption use it. */
  targetSeconds: number;
  language: Language;
  /** A write waits, or the step's change settles: every control is disabled. */
  busy: boolean;
  away?: IdlePause['question'];
  /** "Still going?" while the session asks; the away question goes first. */
  ask?: TimerAsk;
  onTimer: (action: 'start' | 'pause' | 'resume' | 'stop', taskId: string) => void;
  complete: (task: PlanningTask) => void;
}

/** The step's task and where it stands among that task's steps ("Draft the review · step 2 of 3"). */
function lineage(task: PlanningTask | undefined, plan: PlanState, language: Language): string {
  if (!task?.parentId) return '';
  const owner = taskIndex(plan.tasks).get(task.parentId);
  if (!owner) return '';
  const parent = displayedTitle(owner.title);
  const steps = outcomeSteps(owner, plan.tasks);
  const index = steps.findIndex((step) => step.id === task.id);
  if (index < 0) return parent;
  return `${parent} · ${words(language).stepOf(index + 1, steps.length)}`;
}

// feature: focus.still-going
// ui: focus/still-going
/**
 * How long the session really was: the choices of "Still going?", in the bar and on the session card. One choice is no
 * question, so ALL alone (the clock went no further than the suggestion) shows none.
 */
export function TimeChoices({
  ask,
  focus,
  language,
  busy,
}: {
  ask: TimerAsk;
  focus: FocusState;
  language: Language;
  busy: boolean;
}) {
  const text = words(language);
  if (ask.choices.length < 2) return null;
  const all = formattedMinutes(recordedSeconds(ALL, elapsed(focus)) / 60);
  return (
    <Segmented
      label={text.timeToLog}
      size="s"
      options={ask.choices.map((minutes) =>
        minutes === ALL
          ? { value: ALL, label: text.allOfIt, name: `${text.allOfIt}: ${all}` }
          : { value: minutes, label: formattedMinutes(minutes) },
      )}
      value={ask.minutes}
      disabled={busy}
      onChange={ask.choose}
    />
  );
}

// feature: focus.timer
// ui: focus/hero
/**
 * The session card: a ring with the clock, the step and its task, and Pause or Resume, Done, Stop. Before a session
 * starts it offers the day's first step with Start. While the session asks "Still going?", the ring holds the time to
 * log instead of the clock.
 */
export function FocusHero(props: FocusHeroProps) {
  const { plan, focus, taskId, title, minutes, idleStart, targetSeconds, language, away } = props;
  const text = words(language);
  const timer = idleStart ? undefined : focus.timer;
  const ask = timer && props.ask;
  const running = timer?.status === 'running';
  useTick(running);
  const goal = timer ? (timer.mode === 'pomodoro' ? (timer.targetSeconds ?? 0) : 0) : targetSeconds;
  const task = taskIndex(plan.tasks).get(taskId);
  const line = lineage(task, plan, language);
  return (
    <section
      className="plus-focus-hero"
      aria-label={idleStart ? text.upFirst : text.inFocus}
      data-status={timer ? timer.status : 'idle'}
      style={{ '--area-color': task ? areaColor(task, plan.tasks) : 'var(--plus-area-none)' } as CSSProperties}
    >
      {ask ? (
        <div className="plus-focus-ring is-asking" role="timer" aria-label={text.timeToLog}>
          <TimerArcs progress={ringProgress(askedSeconds(ask, focus), goal, minutes)} />
          <strong>{askedTime(ask, focus)}</strong>
          <small>{text.toLog}</small>
        </div>
      ) : (
        <ClockRing seconds={timer ? elapsed(focus) : 0} goal={goal} minutes={minutes} language={language} />
      )}
      <div className="plus-focus-hero-body">
        <StatusChip status={timer?.status} asking={Boolean(ask && !away)} language={language} />
        {/* The step's card below opens the task; here the title only names the session. */}
        <p className="plus-focus-hero-title">{title}</p>
        {line && (
          <span className="plus-focus-hero-lineage">
            <i aria-hidden="true" />
            <span>{line}</span>
          </span>
        )}
        {ask && !away && (
          <>
            <span className="plus-focus-hero-question">{ask.question}</span>
            <TimeChoices ask={ask} focus={focus} language={language} busy={props.busy} />
          </>
        )}
        <HeroActions {...props} ask={ask} task={task} running={running} />
      </div>
    </section>
  );
}

/** The clock in its ring; under it the pomodoro's length (`goal`), the step's estimate, or that it counts up. */
function ClockRing({
  seconds,
  goal,
  minutes,
  language,
}: {
  seconds: number;
  goal: number;
  minutes: number;
  language: Language;
}) {
  const text = words(language);
  let caption = text.countingUp;
  if (goal > 0) caption = text.ofMinutes(formattedMinutes(goal / 60));
  else if (minutes > 0) caption = text.ofPlanned(formattedMinutes(minutes));
  return (
    <div className="plus-focus-ring" role="timer" aria-label={text.miniSession}>
      <TimerArcs progress={ringProgress(seconds, goal, minutes)} />
      <strong>{duration(seconds)}</strong>
      <small>{caption}</small>
    </div>
  );
}

/** Up first before a session; then In focus, Paused, or the question while the session asks. */
function StatusChip({
  status,
  asking,
  language,
}: {
  status: 'running' | 'paused' | undefined;
  asking: boolean;
  language: Language;
}) {
  const text = words(language);
  if (!status) return <Tag>{text.upFirst}</Tag>;
  if (asking) return <Tag tone="warn">{text.stillGoing}</Tag>;
  return status === 'running' ? <Tag tone="accent">{text.inFocus}</Tag> : <Tag tone="warn">{text.paused}</Tag>;
}

/** Start; Pause or Resume, Done and Stop; the away question with Keep and Discard in Resume's place; or, while the
 *  session asks, Done, Stop and Still going. */
function HeroActions(props: FocusHeroProps & { task: PlanningTask | undefined; running: boolean }) {
  const { taskId, title, idleStart, language, busy, away, ask, onTimer, task, running } = props;
  const text = words(language);
  if (idleStart)
    return (
      <div className="plus-focus-hero-actions">
        <Button
          kind="primary"
          icon={<Play size={14} />}
          aria-label={`${text.start}: ${title}`}
          disabled={busy || !task}
          onClick={() => onTimer('start', taskId)}
        >
          {text.start}
        </Button>
      </div>
    );
  if (away)
    return (
      <div className="plus-focus-hero-actions">
        <span className="plus-focus-hero-question">{text.away(away.minutes)}</span>
        <Button kind="primary" size="s" aria-label={`${text.keep}: ${title}`} disabled={busy} onClick={away.keep}>
          {text.keep}
        </Button>
        <Button size="s" aria-label={`${text.discard}: ${title}`} disabled={busy} onClick={away.discard}>
          {text.discard}
        </Button>
        <StopButton {...props} />
      </div>
    );
  if (ask)
    return (
      <div className="plus-focus-hero-actions">
        <DoneButton {...props} primary />
        <StopButton {...props} kind={task ? 'secondary' : 'primary'} />
        {ask.keep && (
          <Button kind="quiet" aria-label={`${text.keepGoing}: ${title}`} disabled={busy} onClick={ask.keep}>
            {text.keepGoing}
          </Button>
        )}
      </div>
    );
  return (
    <div className="plus-focus-hero-actions">
      <Button
        kind="primary"
        icon={running ? <Pause size={14} /> : <Play size={14} />}
        aria-label={`${running ? text.pause : text.resume}: ${title}`}
        disabled={busy}
        onClick={() => onTimer(running ? 'pause' : 'resume', taskId)}
      >
        {running ? text.pause : text.resume}
      </Button>
      <DoneButton {...props} />
      <StopButton {...props} />
    </div>
  );
}

/** Done saves the session's time, as Stop would, and completes the step; without a known step there is none. */
function DoneButton(props: FocusHeroProps & { task: PlanningTask | undefined; primary?: boolean }) {
  const { title, focus, ask, language, busy, complete, task, primary = false } = props;
  const text = words(language);
  if (!task) return null;
  return (
    <Button
      kind={primary ? 'primary' : 'secondary'}
      icon={<Check size={14} />}
      aria-label={`${text.done}: ${title}`}
      title={ask ? text.doneSaving(askedTime(ask, focus)) : text.doneHint}
      disabled={busy}
      onClick={() => complete(task)}
    >
      {text.done}
    </Button>
  );
}

/** Stop saves the session's time and keeps the step open. */
function StopButton(props: FocusHeroProps & { kind?: 'primary' | 'secondary' | 'quiet' }) {
  const { taskId, title, focus, ask, language, busy, onTimer, kind = 'quiet' } = props;
  const text = words(language);
  return (
    <Button
      kind={kind}
      icon={<Square size={12} />}
      aria-label={`${text.stop}: ${title}`}
      title={ask ? text.stopSaving(askedTime(ask, focus)) : text.stopHint}
      disabled={busy}
      onClick={() => onTimer('stop', taskId)}
    >
      {text.stopShort}
    </Button>
  );
}
