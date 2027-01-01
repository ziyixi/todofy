import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ListChecks, X } from 'lucide-react';
import { Checkbox } from '@ziyixi/ui-kit';
import { useAnnouncement } from './announce';
import { BET_AREAS, saveBet, weeklyBet } from './bets';
import { BetText } from './BetText';
import { BetGoal } from './BetGoal';
import { addDays, displayedTitle, hasPlanningFlag, taskIndex } from './domain';
import { deadlineStatus } from './deadlines';
import { planVisibility } from './plan-visibility';
import { betWords, resetWords, words } from './i18n';
import { pendingTask } from './plan-updates';
import { PARKED_LABEL } from './planning-outcomes';
import { LeadSelect } from './LeadSelect';
import { readableDate, weekLabel } from './PlanningCalendar';
import {
  goalsLine,
  isLastDay,
  oldestUntouched,
  SOMEDAY_LABELS,
  unscheduledCommitments,
  untouchedText,
  weekChoices,
  withoutLead,
  type ReviewProgress,
} from './weekly-review';
import type {
  DayPlan,
  Language,
  PlanState,
  PlanningTask,
  PlusActions,
  RunOperation,
  RenderGoalPicker,
  WeeklyReviewFacts,
} from './model';

/** Someday items shown at once; keeping or moving one brings the next. */
const SOMEDAY_SHOWN = 10;

interface Props {
  plan: PlanState;
  days: DayPlan[];
  /** The account's today, which says whether this is the week's last day. */
  today: string;
  language: Language;
  busy: boolean;
  pending?: ReadonlySet<string>;
  run: RunOperation;
  actions: PlusActions;
  renderGoalPicker?: RenderGoalPicker;
  editTask: (task: PlanningTask) => void;
  /** This week's ticked lines and kept someday tasks, which PlanView remembers. */
  progress: ReviewProgress;
  onProgress: (progress: ReviewProgress) => void;
  /** Week at this commitment, the first with nothing planned, with its Add steps input open. */
  onPlanSteps: (commitmentId: string) => void;
  completeReview: (task: PlanningTask) => Promise<boolean>;
  /** Opens the host's Mail page, which lists the mail of line 1. */
  onOpenMail?: () => void;
  /** Opens the host's GTD page at its default Overview tab. */
  onOpenGtd?: (tab?: 'overview' | 'time') => void;
  onClose: () => void;
}

// feature: plan.weekly-review
// ui: plan/review
/**
 * Four weekly review lines with counts and jump targets, and another while deadlines lack a
 * start-ahead choice. It only guides: every write is one of the owner's existing single-task
 * actions, made when clicked, or the two Bets: next week's on Saturday, this week's on Sunday.
 */
export function WeeklyReview(props: Props) {
  const { plan: completePlan, days, language, busy, pending, actions } = props;
  const { progress, onProgress, onPlanSteps, completeReview, onOpenMail, onOpenGtd, onClose } = props;
  const plan = useMemo(() => ({ ...completePlan, tasks: planVisibility(completePlan).tasks }), [completePlan]);
  const text = words(language);
  const zh = language === 'zh';
  // The two item lists stay folded until asked for.
  const [shown, setShown] = useState<ReadonlySet<number>>(new Set());
  // What the last action did, read out by screen readers.
  const [announcement, setAnnouncement] = useAnnouncement();
  const { section, heading, focusAt } = useReviewFocus(busy, plan, progress);
  const waits = (task: PlanningTask) => busy || (pending?.has(pendingTask(task.id)) ?? false);

  const noLead = withoutLead(plan.tasks);
  const unscheduled = unscheduledCommitments(plan, days);
  const firstUnscheduled = unscheduled[0];
  // Still to look at this week: neither kept nor already in this month.
  const someday = oldestUntouched(plan.tasks, SOMEDAY_LABELS).filter(
    (task) => task.stage !== 'monthly' && !progress.kept.includes(task.id),
  );
  const facts = useReviewFacts(actions, plan.week);
  /** Says what an item's action did and moves focus on in its list. */
  function done(line: number, index: number, message: string) {
    setAnnouncement(message);
    focusAt({ line, index });
  }
  const items: ItemProps = { ...props, plan, waits, done };
  const lineProps = { progress, onProgress, language };
  const toggle = (index: number, label: string) => (
    <ReviewToggle
      open={shown.has(index)}
      label={label}
      language={language}
      onToggle={() =>
        setShown((lines) => {
          const next = new Set(lines);
          if (next.has(index)) next.delete(index);
          else next.add(index);
          return next;
        })
      }
    />
  );
  const bets = (week: string, which: 'this' | 'next', label: string) => (
    <ReviewBets {...props} plan={plan} week={week} which={which} label={label} announce={setAnnouncement} />
  );

  return (
    <section className="weekly-review" aria-label={text.weeklyReview} ref={section}>
      <header>
        <h2 ref={heading} tabIndex={-1}>
          <ListChecks size={15} />
          {text.weeklyReview}
        </h2>
        <span>{weekLabel(plan.week, language)}</span>
        <button className="plus-icon" aria-label={text.close} onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      <ol>
        <ReviewLine {...lineProps} index={1} title={zh ? '邮件待理清' : 'Mail to clarify'}>
          <span className="weekly-review-count">{facts?.mailboxPendingCount ?? '—'}</span>
          <button className="weekly-review-jump" onClick={onOpenMail}>
            {zh ? '打开' : 'Open'}
          </button>
        </ReviewLine>
        {/* Line 6, kept apart from the stored numbers 1-5: only while a deadline has no lead. */}
        {noLead.length > 0 && (
          <ReviewLine
            {...lineProps}
            index={6}
            title={
              zh
                ? `${noLead.length} 项截止还没设提前量`
                : `${noLead.length} ${noLead.length === 1 ? 'deadline has' : 'deadlines have'} no start-ahead set`
            }
          >
            {toggle(6, zh ? '查看' : 'Show')}
            {shown.has(6) && <NoLeadItems {...items} tasks={noLead} />}
          </ReviewLine>
        )}
        <ReviewLine {...lineProps} index={3} title={zh ? '承诺未安排' : 'Commitments not planned'}>
          <span className="weekly-review-count">{unscheduled.length}</span>
          {firstUnscheduled && (
            <button className="weekly-review-jump" onClick={() => onPlanSteps(firstUnscheduled.id)}>
              {zh ? '去安排' : 'Plan steps'}
            </button>
          )}
        </ReviewLine>
        <ReviewLine {...lineProps} index={4} title={zh ? '将来 / 也许' : 'Someday'}>
          <span className="weekly-review-count">{someday.length}</span>
          {someday.length > 0 && toggle(4, zh ? '查看' : 'Show')}
          {shown.has(4) && <SomedayItems {...items} tasks={someday} />}
        </ReviewLine>
        <WeekGoalsLine
          {...items}
          lineProps={lineProps}
          bets={bets}
          nextWeekItems={<NextWeekItems {...items} toggle={toggle} open={shown.has(5)} />}
        />
      </ol>
      <p className="plus-sr-only" role="status">
        {announcement}
      </p>
      <ReviewFooter
        plan={plan}
        facts={facts}
        language={language}
        waits={waits}
        completeReview={completeReview}
        onOpenGtd={onOpenGtd}
        onFinished={() => {
          setAnnouncement(zh ? '回顾任务已完成' : 'Review task completed');
          heading.current?.focus();
        }}
      />
    </section>
  );
}

/**
 * Line 5 (goalsLine). On the last day before the weekly reset (Saturday, unless the owner moved it), the commitments
 * to keep. On Saturday next week's Bets, and on Sunday this week's. On other days there is nothing to tick, only where
 * the choices will be.
 */
function WeekGoalsLine({
  plan,
  today,
  language,
  lineProps,
  bets,
  nextWeekItems,
}: ItemProps & {
  lineProps: Omit<Parameters<typeof ReviewLine>[0], 'index' | 'title' | 'children'>;
  bets: (week: string, which: 'this' | 'next', label: string) => ReactNode;
  nextWeekItems: ReactNode;
}) {
  const text = resetWords(language);
  const line = goalsLine(plan, today);
  if (!line.keep && !line.bets) {
    const saturday = isLastDay(plan.week, line.lastDay);
    return (
      <li className="weekly-review-later">
        <div className="weekly-review-line">
          <strong>{text.nextWeek}</strong>
          <span className="weekly-review-note">
            {saturday ? text.onSaturday : text.onLastDay(readableDate(line.lastDay, language))}
          </span>
        </div>
      </li>
    );
  }
  const titles = { next: text.nextWeek, this: text.thisGoals, '': text.toKeep };
  return (
    <ReviewLine {...lineProps} index={5} title={titles[line.bets]}>
      {line.keep && nextWeekItems}
      {/* On a Saturday the reset was moved past, every commitment stays. */}
      {!line.keep && line.bets === 'next' && (
        <span className="weekly-review-note">{text.later(readableDate(line.reset, language))}</span>
      )}
      {/* Next week's Bets, written here only: Sunday's "Keep" is the one way to carry one on. */}
      {line.bets === 'next' && bets(addDays(plan.week, 7), 'next', text.nextGoals)}
      {line.bets === 'this' && bets(plan.week, 'this', titles.this)}
    </ReviewLine>
  );
}

/** The review task Tasks created and the mail still pending in Todofy, read from Tasks when it opens. */
function useReviewFacts(actions: PlusActions, week: string) {
  const [facts, setFacts] = useState<WeeklyReviewFacts>();
  useEffect(() => {
    let current = true;
    actions.readWeeklyReview?.(week).then(
      (read) => {
        if (current) setFacts(read);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [actions, week]);
  return facts;
}

/**
 * After an item's action, focus goes to the action now at the same place in that line's list, or
 * to the line itself once none is left, instead of falling back to the page. It tries again each
 * time `busy`, the plan or the progress changes, since a running write disables the actions.
 */
function useReviewFocus(busy: boolean, plan: PlanState, progress: ReviewProgress) {
  const [focusAt, setFocusAt] = useState<{ line: number; index: number }>();
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const review = section.current;
    if (!focusAt || !review) return;
    // Only where focus was lost or is still in the review; never pulled back from elsewhere.
    const active = (review.getRootNode() as Document | ShadowRoot).activeElement;
    if (active && active !== document.body && !review.contains(active)) {
      setFocusAt(undefined);
      return;
    }
    const row = review.querySelector(`[data-review-line="${focusAt.line}"]`);
    // An item's own action, or its start-ahead choice (the component library's select field).
    const items = [...(row?.querySelectorAll<HTMLButtonElement>('[data-review-action], .pc-select') ?? [])];
    const target =
      items[Math.min(focusAt.index, items.length - 1)] ??
      row?.querySelector<HTMLElement>('.weekly-review-jump') ??
      row?.querySelector<HTMLElement>('input') ??
      // A line with nothing left to do is gone.
      heading.current;
    // A running write disables the actions: focus moves once it settles.
    if (target instanceof HTMLButtonElement && target.disabled) return;
    target?.focus();
    setFocusAt(undefined);
  }, [focusAt, busy, plan, progress]);
  return { section, heading, focusAt: setFocusAt };
}

/** What every line's item list needs: the visible plan, whether a task waits, and `done`. */
type ItemProps = Props & {
  plan: PlanState;
  waits: (task: PlanningTask) => boolean;
  done: (line: number, index: number, message: string) => void;
};

/** One review line: its tick, which PlanView remembers for the week, its title and its body. */
function ReviewLine({
  index,
  title,
  progress,
  onProgress,
  language,
  children,
}: {
  index: number;
  title: string;
  progress: ReviewProgress;
  onProgress: (progress: ReviewProgress) => void;
  language: Language;
  children: ReactNode;
}) {
  const ticked = progress.lines.includes(index);
  return (
    <li className={ticked ? 'is-ticked' : ''} data-review-line={index}>
      <Checkbox
        checked={ticked}
        label={`${language === 'zh' ? '已看完' : 'Reviewed'}: ${title}`}
        onChange={() =>
          onProgress({
            ...progress,
            lines: ticked ? progress.lines.filter((value) => value !== index) : [...progress.lines, index],
          })
        }
      />
      <div className="weekly-review-line">
        <strong>{title}</strong>
        {children}
      </div>
    </li>
  );
}

/** Shows or hides a line's item list. */
function ReviewToggle({
  open,
  label,
  language,
  onToggle,
}: {
  open: boolean;
  label: string;
  language: Language;
  onToggle: () => void;
}) {
  return (
    <button className="weekly-review-jump" aria-expanded={open} onClick={onToggle}>
      {open ? (language === 'zh' ? '收起' : 'Hide') : label}
    </button>
  );
}

/** A week's Work and Personal Bets, each with its goal. */
function ReviewBets({
  plan,
  week,
  which,
  label,
  language,
  busy,
  run,
  actions,
  renderGoalPicker,
  announce,
}: Props & {
  week: string;
  which: 'this' | 'next';
  label: string;
  announce: (message: string) => void;
}) {
  const text = words(language);
  return (
    <ul className="weekly-review-items weekly-review-bets" aria-label={label}>
      {BET_AREAS.map((area) => (
        <li key={area}>
          <span className="weekly-review-bet-area">{text[area]}</span>
          <BetText
            bet={weeklyBet(plan.weeklyBets, week, area)}
            // This week's offers last week's to keep, as Weekly goals does.
            previous={which === 'this' ? weeklyBet(plan.weeklyBets, addDays(week, -7), area).text : undefined}
            copy={betWords(language, area, which)}
            language={language}
            disabled={busy}
            save={(bet) => saveBet(run, actions, bet)}
            announce={announce}
          />
          <BetGoal
            bet={weeklyBet(plan.weeklyBets, week, area)}
            language={language}
            disabled={busy}
            renderGoalPicker={renderGoalPicker}
            run={run}
            actions={actions}
          />
        </li>
      ))}
    </ul>
  );
}

/** Deadlines without a start-ahead: choosing one writes the lead at once, as the editor's estimate does. */
function NoLeadItems({
  tasks,
  today,
  language,
  run,
  actions,
  editTask,
  waits,
  done,
}: ItemProps & { tasks: PlanningTask[] }) {
  const text = words(language);
  const zh = language === 'zh';
  async function setLead(task: PlanningTask, index: number, days: number) {
    if (await run(() => actions.updateLead(task, task.deadline, days)))
      done(6, index, `${zh ? '已设提前量' : 'Start ahead set'}: ${displayedTitle(task.title)}`);
  }
  return (
    <ul className="weekly-review-items" aria-label={zh ? '截止还没设提前量' : 'No start-ahead set'}>
      {tasks.map((task, index) => {
        const title = displayedTitle(task.title);
        const deadline = deadlineStatus(task, today, language);
        return (
          <li key={task.id}>
            <button className="weekly-review-title" onClick={() => editTask(task)}>
              {title}
            </button>
            {deadline && (
              <span>
                {deadline.text}
                {deadline.danger && <span className="planning-danger-text">{deadline.danger}</span>}
              </span>
            )}
            <LeadSelect
              value={task.leadDays}
              language={language}
              disabled={waits(task)}
              label={`${text.lead}: ${title}`}
              size="s"
              onChange={(days) => void setLead(task, index, days)}
            />
          </li>
        );
      })}
    </ul>
  );
}

/** The oldest untouched someday tasks: move one into this month, or keep it for now. */
function SomedayItems({
  tasks,
  language,
  run,
  actions,
  editTask,
  progress,
  onProgress,
  waits,
  done,
}: ItemProps & { tasks: PlanningTask[] }) {
  const zh = language === 'zh';
  const move = zh ? '移到本月' : 'Move to this month';
  const keep = zh ? '保留' : 'Keep';
  async function toMonth(task: PlanningTask, index: number) {
    // Into this month takes a parked task out of Parked too.
    const update = hasPlanningFlag(task, PARKED_LABEL)
      ? { stage: 'monthly' as const, parked: false }
      : { stage: 'monthly' as const };
    if (await run(() => actions.updateTask(task, update)))
      done(4, index, `${zh ? '已移到本月' : 'Moved to this month'}: ${displayedTitle(task.title)}`);
  }
  return (
    <ul className="weekly-review-items" aria-label={zh ? '将来 / 也许' : 'Someday'}>
      {tasks.slice(0, SOMEDAY_SHOWN).map((task, index) => {
        const title = displayedTitle(task.title);
        return (
          <li key={task.id}>
            <button className="weekly-review-title" onClick={() => editTask(task)}>
              {title}
            </button>
            <span>{untouchedText(task, language)}</span>
            <button disabled={waits(task)} aria-label={`${move}: ${title}`} onClick={() => void toMonth(task, index)}>
              {move}
            </button>
            <button
              data-review-action
              aria-label={`${keep}: ${title}`}
              onClick={() => {
                onProgress({ ...progress, kept: [...progress.kept, task.id] });
                done(4, index, `${zh ? '已保留' : 'Kept'}: ${title}`);
              }}
            >
              {keep}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Saturday's choice of the commitments to keep for next week. */
function NextWeekItems({
  plan,
  language,
  run,
  actions,
  waits,
  done,
  toggle,
  open,
}: ItemProps & { toggle: (index: number, label: string) => ReactNode; open: boolean }) {
  const text = words(language);
  const zh = language === 'zh';
  const chosen = new Set(plan.nextWeekTaskIds);
  const commitments = weekChoices(plan);
  const toKeep = commitments.filter((task) => !chosen.has(task.id));
  const keep = zh ? '留到下周' : 'Keep for next week';
  const kept = zh ? '已留到下周' : 'Kept for next week';
  async function keepForNextWeek(task: PlanningTask) {
    const index = toKeep.indexOf(task);
    // Sends the commitment again, which on the last day before the reset keeps it over it.
    if (await run(() => actions.updateTask(task, { stage: 'committed' })))
      done(5, index, `${kept}: ${displayedTitle(task.title)}`);
  }
  return (
    <>
      <span className="weekly-review-note">{text.lastDayRule}</span>
      {commitments.length > 0 &&
        toggle(5, zh ? `选要留到下周的承诺（${toKeep.length}）` : `Choose commitments to keep (${toKeep.length})`)}
      {open && (
        <ul className="weekly-review-items" aria-label={zh ? '下周承诺' : "Next week's commitments"}>
          {commitments.map((task) => {
            const title = displayedTitle(task.title);
            return (
              <li key={task.id}>
                <span>{title}</span>
                {chosen.has(task.id) ? (
                  <span>{kept}</span>
                ) : (
                  <button
                    data-review-action
                    disabled={waits(task)}
                    aria-label={`${keep}: ${title}`}
                    onClick={() => void keepForNextWeek(task)}
                  >
                    {keep}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

/** The GTD overview link, and Finish review while the week's review task is open. */
function ReviewFooter({
  plan,
  facts,
  language,
  waits,
  completeReview,
  onOpenGtd,
  onFinished,
}: {
  plan: PlanState;
  facts: WeeklyReviewFacts | undefined;
  language: Language;
  waits: (task: PlanningTask) => boolean;
  completeReview: Props['completeReview'];
  onOpenGtd: Props['onOpenGtd'];
  onFinished: () => void;
}) {
  const zh = language === 'zh';
  const [reviewDone, setReviewDone] = useState(false);
  const reviewTask = facts?.reviewTaskId ? taskIndex(plan.tasks).get(facts.reviewTaskId) : undefined;
  async function finish(task: PlanningTask) {
    if (!(await completeReview(task))) return;
    setReviewDone(true);
    onFinished();
  }
  let end: ReactNode = null;
  if (reviewTask && !reviewDone)
    end = (
      <button className="plus-button plus-primary" disabled={waits(reviewTask)} onClick={() => void finish(reviewTask)}>
        {zh ? '完成回顾' : 'Finish review'}
      </button>
    );
  else if (facts?.reviewTaskId)
    end = <span className="weekly-review-note">{zh ? '回顾任务已完成' : 'Review task completed'}</span>;
  // Tasks no longer creates a weekly review task (2026-12-07): without one there is nothing to finish.
  return (
    <footer>
      {onOpenGtd && (
        <button className="weekly-review-jump" onClick={() => onOpenGtd()}>
          {zh ? 'GTD 概览' : 'GTD overview'}
        </button>
      )}
      {end}
    </footer>
  );
}
