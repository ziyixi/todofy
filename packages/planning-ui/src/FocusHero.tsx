import type { CSSProperties } from 'react';
import { Check, Pause, Play, Square } from 'lucide-react';
import { Button, Tag } from '@ziyixi/ui-kit';
import { displayedTitle, duration, elapsed, formattedMinutes, taskIndex } from './domain';
import { words } from './i18n';
import type { FocusState, Language, PlanState, PlanningTask } from './model';
import { areaColor, outcomeSteps } from './planning-outcomes';
import { ringProgress, TimerArcs, useTick } from './StatusMarks';
import type { IdlePause } from './useIdlePause';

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

// feature: focus.timer
// ui: focus/hero
/**
 * The session card: a ring with the clock, the step and its task, and Pause or Resume, Done, Stop. Before a session
 * starts it offers the day's first step with Start.
 */
export function FocusHero(props: FocusHeroProps) {
  const { plan, focus, taskId, title, minutes, idleStart, targetSeconds, language } = props;
  const text = words(language);
  const timer = idleStart ? undefined : focus.timer;
  const running = timer?.status === 'running';
  useTick(running);
  const seconds = timer ? elapsed(focus) : 0;
  const goal = timer ? (timer.mode === 'pomodoro' ? (timer.targetSeconds ?? 0) : 0) : targetSeconds;
  const task = taskIndex(plan.tasks).get(taskId);
  let caption = text.countingUp;
  if (goal > 0) caption = text.ofMinutes(formattedMinutes(goal / 60));
  else if (minutes > 0) caption = text.ofPlanned(formattedMinutes(minutes));
  let chip = <Tag>{text.upFirst}</Tag>;
  if (timer) chip = running ? <Tag tone="accent">{text.inFocus}</Tag> : <Tag tone="warn">{text.paused}</Tag>;
  const line = lineage(task, plan, language);
  return (
    <section
      className="plus-focus-hero"
      aria-label={idleStart ? text.upFirst : text.inFocus}
      data-status={timer ? timer.status : 'idle'}
      style={{ '--area-color': task ? areaColor(task, plan.tasks) : 'var(--plus-area-none)' } as CSSProperties}
    >
      <div className="plus-focus-ring" role="timer" aria-label={text.miniSession}>
        <TimerArcs progress={ringProgress(seconds, goal, minutes)} />
        <strong>{duration(seconds)}</strong>
        <small>{caption}</small>
      </div>
      <div className="plus-focus-hero-body">
        {chip}
        {/* The step's card below opens the task; here the title only names the session. */}
        <p className="plus-focus-hero-title">{title}</p>
        {line && (
          <span className="plus-focus-hero-lineage">
            <i aria-hidden="true" />
            <span>{line}</span>
          </span>
        )}
        <HeroActions {...props} task={task} running={running} />
      </div>
    </section>
  );
}

/** Start; Pause or Resume, Done and Stop; or the away question with Keep and Discard in Resume's place. */
function HeroActions(props: FocusHeroProps & { task: PlanningTask | undefined; running: boolean }) {
  const { taskId, title, idleStart, language, busy, away, onTimer, complete, task, running } = props;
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
      {task && (
        // Completing the step saves its session's time, as Stop would, and completes it.
        <Button
          icon={<Check size={14} />}
          aria-label={`${text.done}: ${title}`}
          title={text.doneHint}
          disabled={busy}
          onClick={() => complete(task)}
        >
          {text.done}
        </Button>
      )}
      <StopButton {...props} />
    </div>
  );
}

/** Stop saves the session's time and keeps the step open. */
function StopButton({ taskId, title, language, busy, onTimer }: FocusHeroProps) {
  const text = words(language);
  return (
    <Button
      kind="quiet"
      icon={<Square size={12} />}
      aria-label={`${text.stop}: ${title}`}
      title={text.stopHint}
      disabled={busy}
      onClick={() => onTimer('stop', taskId)}
    >
      {text.stopShort}
    </Button>
  );
}
