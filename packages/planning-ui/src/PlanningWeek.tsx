import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { DragDropProvider, DragOverlay, useDragOperation } from '@dnd-kit/react';
import { useSortable } from '@dnd-kit/react/sortable';
import { SortableKeyboardPlugin } from '@dnd-kit/dom/sortable';
import { pointerIntersection } from '@dnd-kit/collision';
import { ChevronDown, ChevronRight, GripVertical, Trash2 } from 'lucide-react';
import { displayedTitle, effectiveArea, formattedMinutes, hasPlanningFlag, taskIndex } from './domain';
import { AddStep } from './AddStep';
import { dragHandle, dragInstructions, spokenDrags, type SpokenName } from './drag-announcements';
import { CommitmentReset } from './CommitmentReset';
import { CompleteTaskButton, type CompletePlanningTask } from './CompleteTaskButton';
import { OutcomeCard } from './ReviewBoard';
import { PlanningCalendar, shortDay, taskTitle } from './PlanningCalendar';
import {
  areaColor,
  committedOutcomes,
  isParked,
  MAX_LANE_TASKS,
  outcomeForTask,
  outcomeSteps,
  stepSiblings,
} from './planning-outcomes';
import { moved, pendingStep, pendingTask, predictChildOrder, predictMove } from './plan-updates';
import { PendingMark } from './StatusMarks';
import { FullTitle, markCut } from './FullTitle';
import { QuickTasks } from './QuickTasks';
import { planningSensors } from './row-drag';
import { insertSide, useGripRefocus, useLaneReorder } from './lane-reorder';
import { quickTray, unscheduledCommitments } from './weekly-review';
import { words } from './i18n';
import type { Area, DayPlan, FocusState, Language, PlanState, PlanningTask, PlusActions, RunOperation } from './model';

interface Props {
  plan: PlanState;
  days: DayPlan[];
  /** Titles of queued tasks Plan's list leaves out, done steps among them. */
  focusTasks: FocusState['tasks'];
  timer?: FocusState['timer'];
  currentDate: string;
  language: Language;
  busy: boolean;
  pending?: ReadonlySet<string>;
  actions: PlusActions;
  run: RunOperation;
  editTask: (task: PlanningTask) => void;
  completeTask: CompletePlanningTask;
  /** Opens Tasks' own task dialog, where a done step can be reopened. */
  onOpenTask?: (id: string) => void;
  onWeekChange: (week: string) => void;
  /** The selected commitment: absent for the first one, "" for none. PlanView keeps it. */
  selectedId?: string;
  onSelect: (id: string) => void;
  /** Week's own area filter, which the weekly review's "Plan steps" resets. */
  area: Area | 'all';
  onArea: (area: Area | 'all') => void;
  /** Committed folded to its heading line; Next steps stays. */
  folded: boolean;
  onFold: (folded: boolean) => void;
  /**
   * The commitment whose Add steps input is open, which the weekly review's Plan steps also opens;
   * any other selected commitment shows it closed.
   */
  addingStep?: string;
  onAddingStep: (id: string | undefined) => void;
}
/**
 * What a Week drag says: the dragged step's or commitment's title; over a day its short name, over
 * a commitment its place in Committed, over a sibling step its place among the steps.
 */
export function weekDragName(language: Language): SpokenName {
  return (data, as) => {
    if (as === 'target' && typeof data?.date === 'string') return shortDay(data.date, language);
    if (as === 'target' && typeof data?.position === 'number')
      return data.lane === 'committed'
        ? language === 'zh'
          ? `${words(language).committed}第 ${data.position + 1} 项`
          : `${words(language).committed}, position ${data.position + 1}`
        : language === 'zh'
          ? `第 ${data.position + 1} 步`
          : `step ${data.position + 1}`;
    return typeof data?.title === 'string' ? data.title : undefined;
  };
}

// feature: plan.week
export function PlanningWeek(props: Props) {
  const { plan, days, focusTasks, timer, currentDate, language, busy, pending, actions, run } = props;
  const { editTask, completeTask, onOpenTask, onWeekChange, selectedId, area, folded } = props;
  const gridId = useId();
  // The drag instructions every handle names, in Week's own shadow root.
  const hintId = useId();
  // A commitment reordered keeps keyboard focus on its grip.
  const { container: week, refocus } = useGripRefocus<HTMLElement>('.planning-commitment > .planning-outcome-card');
  // A drag speaks of titles, places and days.
  const plugins = useMemo(() => spokenDrags(language, weekDragName(language)), [language]);
  const committed = committedOutcomes(plan);
  // Each commitment's place in the whole lane, which a reorder writes; a filter shows fewer.
  const positions = new Map(committed.map((task, index) => [task.id, index]));
  // A remembered commitment that is no longer committed falls back to the first one.
  const selected = selectedId === '' ? undefined : (committed.find((task) => task.id === selectedId) ?? committed[0]);
  const shown = committed.filter((task) => area === 'all' || effectiveArea(task, plan.tasks) === area);
  // A step set aside is in Review's Parked lane, not among the next steps.
  const steps = selected ? outcomeSteps(selected, plan.tasks).filter((task) => !isParked(task)) : [];
  const scheduledIds = new Set(days.flatMap((day) => day.taskIds.filter((id) => !day.completedTaskIds.includes(id))));
  const onDragEnd = useWeekDrop(props, committed, scheduledIds, refocus);
  return (
    <DragDropProvider
      key={language}
      plugins={plugins}
      sensors={planningSensors}
      onDragEnd={({ canceled, operation }) => {
        if (!canceled) onDragEnd(operation.source?.data, operation.target?.data);
      }}
    >
      <section ref={week} className="planning-week" aria-label={language === 'zh' ? '一周安排' : 'Weekly planning'}>
        {/* Hidden, like dnd-kit's own: read only as the handles' description. */}
        <span id={hintId} hidden>
          {dragInstructions(language)}
        </span>
        {/* ui: plan/week.committed — as on the Mac: the Committed list on the left, the chosen one's Next steps on
            the right. */}
        <div className="planning-week-top">
          <div className="planning-committed">
            <CommitmentHeading {...props} committed={committed} selected={selected} gridId={gridId} />
            <div id={gridId} className="planning-commitment-grid" hidden={folded}>
              {shown.map((task, index) => (
                <Commitment
                  key={task.id}
                  task={task}
                  index={index}
                  position={positions.get(task.id) ?? index}
                  plan={plan}
                  scheduledIds={scheduledIds}
                  language={language}
                  busy={busy}
                  pending={pending?.has(pendingTask(task.id)) ?? false}
                  selected={selected?.id === task.id}
                  dragHint={hintId}
                  // A click (or Enter) selects, and on the selected card changes nothing, its open
                  // Add steps input included; a double-click opens it.
                  onSelect={() => {
                    if (selected?.id !== task.id) props.onSelect(task.id);
                  }}
                  editTask={editTask}
                  completeTask={completeTask}
                />
              ))}
            </div>
          </div>
          {selected ? (
            <StepTray {...props} selected={selected} steps={steps} hintId={hintId} />
          ) : (
            <p className="planning-step-tray-empty">
              {folded
                ? words(language).expandToChoose
                : language === 'zh'
                  ? '选择左边的事项，安排它的小步骤。'
                  : 'Choose an outcome on the left to arrange its next steps.'}
            </p>
          )}
        </div>
        <QuickTasks
          tasks={quickTray(plan, currentDate, days, steps)}
          planTasks={plan.tasks}
          timezone={plan.timezone}
          timer={timer}
          language={language}
          busy={busy}
          dragHint={hintId}
          editTask={editTask}
          completeTask={completeTask}
        />
        <PlanningCalendar
          plan={plan}
          days={days}
          focusTasks={focusTasks}
          timer={timer}
          currentDate={currentDate}
          language={language}
          busy={busy}
          pending={pending}
          dragHint={hintId}
          editTask={editTask}
          completeTask={completeTask}
          onOpenTask={onOpenTask}
          onWeekChange={onWeekChange}
          onRemove={(day, id) =>
            // The card stays, marked pending, until Tasks confirms the removal.
            void run(() => actions.removeFromDay(id, day.date), {
              pending: [pendingStep(day.date, id)],
            })
          }
        />
      </section>
      {/* Finish preview cleanup immediately, retaining dnd-kit's keyboard focus restoration. */}
      <DragOverlay style={{ pointerEvents: 'none' }} dropAnimation={() => undefined}>
        {(source) => (
          <WeekDragPreview
            data={source.data}
            plan={plan}
            focusTasks={focusTasks}
            scheduledIds={scheduledIds}
            language={language}
            selectedId={selected?.id}
          />
        )}
      </DragOverlay>
    </DragDropProvider>
  );
}

/** What a dragged commitment carries. */
type CommitmentDrag = { task?: PlanningTask; lane?: string; position?: number } | undefined;
/** What a dragged step carries: its calendar day, or its siblings and place among them. */
type StepDrag = { taskId?: string; sourceDate?: string; siblings?: string; position?: number } | undefined;
/** What a drag is over: a day (before a card, or at its end), a commitment, or a sibling step. */
type WeekTarget =
  | { date?: string; beforeId?: string; taskId?: string; lane?: string; siblings?: string; position?: number }
  | undefined;
/** A dnd-kit drag's data, which Week's sources and targets fill in. */
type DragData = Record<string, unknown> | undefined;

/**
 * What a drop in Week writes. A commitment dropped on another takes its place in Committed; a step
 * dropped on a sibling takes its place among them; a step dropped on a day is planned there.
 */
function useWeekDrop(
  props: Props,
  committed: readonly PlanningTask[],
  scheduledIds: ReadonlySet<string>,
  refocus: (id: string) => void,
) {
  const { days, actions, run } = props;
  // Committed is Review's Committed lane: the same order, written the same way.
  const reorderLane = useLaneReorder(actions, run);
  const reorderStep = useStepReorder(props);
  // Nothing else takes a commitment's place.
  function dropCommitment(moving: CommitmentDrag, over: CommitmentDrag) {
    if (
      moving?.task &&
      moving.position !== undefined &&
      over?.lane === 'committed' &&
      over.position !== undefined &&
      reorderLane(moving.task, 'committed', committed, moving.position, over.position)
    )
      refocus(moving.task.id);
  }
  // feature: plan.steps.reorder
  // A step dropped on a sibling takes its place; its sortable accepts no other step.
  function dropOnSibling(source: StepDrag, target: WeekTarget) {
    if (
      source?.taskId &&
      source.position !== undefined &&
      target?.position !== undefined &&
      source.taskId !== target.taskId &&
      source.siblings === target.siblings
    )
      reorderStep(source.taskId, source.position, target.position);
  }
  function dropOnDay(source: StepDrag, target: WeekTarget) {
    const day = days.find((day) => day.date === target?.date);
    if (!source?.taskId || !day || source.taskId === target?.beforeId) return;
    const id = source.taskId;
    const from = days.find((day) => day.date === source.sourceDate);
    // A step already queued this week moves only from its calendar card, never again from the tray.
    if (!from && scheduledIds.has(id)) return;
    // The card shows in its new place at once and waits there until Tasks confirms.
    void run(() => actions.moveTaskToDay(id, from, day, target?.beforeId), {
      pending: [pendingStep(day.date, id)],
      predict: predictMove(id, from?.date, day.date, target?.beforeId),
    });
  }
  return (sourceData: DragData, targetData: DragData) => {
    const moving = sourceData as CommitmentDrag;
    const target = targetData as WeekTarget;
    if (moving?.lane === 'committed') dropCommitment(moving, targetData);
    else if (target?.siblings) dropOnSibling(sourceData, target);
    else dropOnDay(sourceData, target);
  };
}

/**
 * Moves a step from `from` to `to` among its siblings, in Tasks' order: one ReorderTasks with the
 * parent's children, which take their positions in the new order.
 */
function useStepReorder({ plan, actions, run }: Props) {
  // A reorder's request ID, reused when the same reorder is tried again.
  const reorderRequests = useRef(new Map<string, string>());
  return (id: string, from: number, to: number) => {
    const task = taskIndex(plan.tasks).get(id);
    if (!task) return;
    const siblings = stepSiblings(task, plan.tasks);
    const ordered = moved(siblings, from, to);
    if (ordered.every((item, index) => item === siblings[index])) return;
    const next = ordered.map((item) => item.id);
    // Without every position, or with more children than one request takes, Todoist keeps its
    // order, so nothing is written.
    const predict = predictChildOrder(plan.tasks, next);
    if (!predict || next.length > MAX_LANE_TASKS) return;
    const key = [id, next.join(','), siblings.map((item) => item.etag).join(',')].join('|');
    const requestId = reorderRequests.current.get(key) ?? crypto.randomUUID();
    reorderRequests.current.set(key, requestId);
    void run(
      async () => {
        const result = await actions.reorderTasks(ordered, id, '', requestId);
        reorderRequests.current.delete(key);
        return result;
      },
      // A reorder changes the siblings' revisions too; their next writes need the returned etags.
      { pending: next.map(pendingTask), predict },
    );
  };
}

/**
 * Committed's heading: its fold toggle and count, the quiet line of commitments with nothing in
 * these seven days, and the area filter.
 */
function CommitmentHeading({
  plan,
  days,
  language,
  area,
  onArea,
  onSelect,
  folded,
  onFold,
  busy,
  run,
  actions,
  committed,
  selected,
  gridId,
}: Props & { committed: readonly PlanningTask[]; selected: PlanningTask | undefined; gridId: string }) {
  const zh = language === 'zh';
  // One quiet line, not a mark per card: commitments with nothing in these seven days.
  const unplanned = unscheduledCommitments(plan, days);
  function selectNextUnplanned() {
    const index = unplanned.findIndex((task) => task.id === selected?.id);
    const next = unplanned[(index + 1) % unplanned.length];
    if (!next) return;
    if (area !== 'all' && effectiveArea(next, plan.tasks) !== area) onArea('all');
    onSelect(next.id);
  }
  function selectArea(next: Area | 'all') {
    onArea(next);
    if (next !== 'all' && selected && effectiveArea(selected, plan.tasks) !== next)
      onSelect(committed.find((task) => effectiveArea(task, plan.tasks) === next)?.id ?? '');
  }
  const areas: (Area | 'all')[] = [
    'all',
    'work',
    'personal',
    ...(committed.some((task) => effectiveArea(task, plan.tasks) === 'unassigned') ? (['unassigned'] as const) : []),
  ];
  let count = `${committed.length} ${committed.length === 1 ? 'outcome' : 'outcomes'}`;
  if (zh) count = `${committed.length} 项`;
  return (
    <header className="planning-commitment-heading">
      <div>
        <h2>
          <button
            className="planning-committed-toggle"
            aria-expanded={!folded}
            aria-controls={gridId}
            onClick={() => onFold(!folded)}
          >
            {folded ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
            {words(language).committed}
          </button>
        </h2>
        <span>{count}</span>
        <CommitmentReset plan={plan} language={language} busy={busy} run={run} actions={actions} />
        {unplanned.length > 0 && (
          <button
            className="planning-runway"
            title={zh ? '选中下一个' : 'Select the next one'}
            onClick={selectNextUnplanned}
          >
            {zh
              ? `${unplanned.length} 项承诺这 7 天还没有安排`
              : `${unplanned.length} ${unplanned.length === 1 ? 'commitment has' : 'commitments have'} nothing planned in these 7 days`}
          </button>
        )}
      </div>
      {/* Folded, the filter and the grid stay mounted, so aria-controls always resolves. */}
      <div
        className="planning-area-filter"
        role="tablist"
        aria-label={zh ? '承诺范围' : 'Commitment area'}
        hidden={folded}
      >
        {areas.map((value) => (
          <button
            key={value}
            role="tab"
            aria-selected={area === value}
            // Work and Personal carry the cards' edge colour as a dot: the legend.
            data-area={value === 'work' || value === 'personal' ? value : undefined}
            onClick={() => selectArea(value)}
          >
            {value === 'all' ? (zh ? '全部' : 'All') : words(language)[value]}
          </button>
        ))}
      </div>
    </header>
  );
}

/** The selected commitment's next steps, and its Add steps input. */
function StepTray({
  plan,
  days,
  timer,
  language,
  busy,
  pending,
  run,
  actions,
  editTask,
  completeTask,
  addingStep,
  onAddingStep,
  selected,
  steps,
  hintId,
}: Props & { selected: PlanningTask; steps: readonly PlanningTask[]; hintId: string }) {
  const text = words(language);
  const title = displayedTitle(selected.title);
  return (
    <section
      className="planning-step-tray"
      aria-label={`${text.steps}: ${title}`}
      style={{ '--area-color': areaColor(selected, plan.tasks) } as CSSProperties}
    >
      <header>
        <div>
          <span>{text.steps}</span>
          <strong>{title}</strong>
        </div>
        <button
          aria-label={`${text.details}${language === 'zh' ? '：' : ': '}${title}`}
          onClick={() => editTask(selected)}
        >
          {text.details}
        </button>
      </header>
      {/* Every child has a stage of its own: none is a step here yet. */}
      {steps.length === 0 && <p className="planning-step-tray-empty">{text.noChildren}</p>}
      <div className="planning-tray-steps">
        {steps.map((task, index) => (
          <TrayStep
            key={task.id}
            task={task}
            tasks={plan.tasks}
            index={index}
            position={stepSiblings(task, plan.tasks).indexOf(task)}
            days={days}
            timer={timer}
            language={language}
            busy={busy}
            pending={pending?.has(pendingTask(task.id)) ?? false}
            dragHint={hintId}
            editTask={editTask}
            completeTask={completeTask}
            deleteStep={(requestId) =>
              void run(() => actions.deleteTask(task, requestId), { pending: [pendingTask(task.id)] })
            }
          />
        ))}
        {/* Keyed by the commitment: another one's selection closes it and drops the draft. A Standalone or Quick
            commitment is one action of its own, so it takes no new steps. */}
        {!hasPlanningFlag(selected, 'task') && (
          <AddStep
            key={selected.id}
            outcome={selected}
            open={addingStep === selected.id}
            onOpenChange={(open) => onAddingStep(open ? selected.id : undefined)}
            busy={busy}
            run={run}
            actions={actions}
            tasks={plan.tasks}
            language={language}
          />
        )}
      </div>
    </section>
  );
}

/** What a Week drag shows under the pointer: the commitment as in the grid, or the step's card. */
function WeekDragPreview({
  data,
  plan,
  focusTasks,
  scheduledIds,
  language,
  selectedId,
}: {
  data: DragData;
  plan: PlanState;
  focusTasks: FocusState['tasks'];
  scheduledIds: Set<string>;
  language: Language;
  selectedId: string | undefined;
}) {
  const commitment = data?.task as PlanningTask | undefined;
  if (data?.lane === 'committed' && commitment)
    // The commitment as it is in the grid, with its grip: dnd-kit sizes the overlay to it.
    return (
      <div className="review-drag-preview" aria-hidden="true" inert>
        <span className="review-drag-handle">
          <GripVertical size={14} />
        </span>
        <OutcomeCard
          task={commitment}
          tasks={plan.tasks}
          scheduledIds={scheduledIds}
          language={language}
          selected={selectedId === commitment.id}
          onClick={() => {}}
        />
      </div>
    );
  const id = typeof data?.taskId === 'string' ? data.taskId : '';
  const task = taskIndex(plan.tasks).get(id);
  const outcome = task ? outcomeForTask(task, plan.tasks) : undefined;
  return (
    <div
      className="planning-step-overlay"
      aria-hidden="true"
      inert
      style={{ '--area-color': task ? areaColor(task, plan.tasks) : 'var(--plus-area-none)' } as CSSProperties}
    >
      <strong>{taskTitle(task?.title ?? focusTasks[id]?.title, language)}</strong>
      {/* A quick task or a lone commitment is its own outcome: no second line. */}
      {outcome && outcome.id !== id && <small>{displayedTitle(outcome.title)}</small>}
    </div>
  );
}

/** A card's classes: the base, then each state class that applies. */
function cardClass(base: string, states: Record<string, boolean>): string {
  return [
    base,
    ...Object.entries(states)
      .filter(([, on]) => on)
      .map(([name]) => name),
  ].join(' ');
}

/**
 * One commitment, which drags by its whole row to another commitment's place in Committed, or by
 * its grip with the keyboard: Review's Committed lane, the same order and the same write.
 */
function Commitment({
  task,
  index,
  position,
  plan,
  scheduledIds,
  language,
  busy,
  pending,
  selected,
  dragHint,
  onSelect,
  editTask,
  completeTask,
}: {
  task: PlanningTask;
  /** Its place among the commitments shown. */
  index: number;
  /** Its place in the whole lane. */
  position: number;
  plan: PlanState;
  scheduledIds: Set<string>;
  language: Language;
  busy: boolean;
  /** Its reorder is shown but not yet confirmed. */
  pending: boolean;
  selected: boolean;
  /** The ID of the drag instructions, which every handle names. */
  dragHint: string;
  onSelect: () => void;
  editTask: Props['editTask'];
  completeTask: CompletePlanningTask;
}) {
  const title = displayedTitle(task.title);
  const { ref, handleRef, isDragSource } = useSortable({
    id: `week-outcome:${task.id}`,
    index,
    group: 'committed',
    type: 'week-outcome',
    // Only another commitment: a dragged step never lands here.
    accept: 'week-outcome',
    // As in Review: the arrows step between cards, and nothing moves the DOM while dragging.
    plugins: [SortableKeyboardPlugin],
    collisionDetector: pointerIntersection,
    collisionPriority: 2,
    disabled: busy || pending,
    data: { task, title, lane: 'committed', position },
  });
  // A commitment dragged over this one draws the line where it will land.
  const { source, target } = useDragOperation();
  const insert = insertSide(
    position,
    source?.data?.position as number | undefined,
    target?.id === `week-outcome:${task.id}` && source?.id !== target.id && source?.data?.lane === 'committed',
  );
  const updating = pending ? `, ${words(language).updating}` : '';
  return (
    <div
      ref={ref}
      className={cardClass('planning-commitment', {
        'is-dragging': isDragSource,
        'is-pending': pending,
        [`is-insert-${insert}`]: Boolean(insert),
      })}
      aria-busy={pending || undefined}
    >
      <button
        ref={handleRef}
        type="button"
        className="review-drag-handle"
        {...dragHandle(language, dragHint)}
        // A waiting handle stays focusable, so a keyboard drop keeps focus on the moved card.
        disabled={busy}
        aria-disabled={pending || undefined}
        aria-label={`${language === 'zh' ? '移动承诺：' : 'Move commitment: '}${title}${updating}`}
      >
        <GripVertical size={14} />
      </button>
      <OutcomeCard
        task={task}
        tasks={plan.tasks}
        scheduledIds={scheduledIds}
        language={language}
        selected={selected}
        pending={pending}
        onClick={onSelect}
        onOpen={() => editTask(task)}
      />
      <CompleteTaskButton
        task={task}
        language={language}
        disabled={busy || pending}
        onComplete={() => completeTask(task)}
      />
    </div>
  );
}

/** Why a tray step's handle does not drag: its session runs, or it is already planned this week. */
function trayHold(language: Language, timing: boolean, plannedOn: string): string | undefined {
  const zh = language === 'zh';
  if (timing) return zh ? '先结束当前计时再移动' : 'Stop the current session before moving this step';
  if (plannedOn)
    return zh ? `已安排在 ${plannedOn}；在日历里移动它` : `Already planned on ${plannedOn}; move it in the calendar`;
  return undefined;
}

/** A tray step's handle name: the step, where it is planned, and whether it waits. */
function trayHandleLabel(language: Language, title: string, plannedOn: string, pending: boolean): string {
  const zh = language === 'zh';
  let label = `${zh ? '拖动步骤' : 'Drag step'}: ${title}`;
  if (plannedOn) label += zh ? `，已安排在 ${plannedOn}` : `, already planned on ${plannedOn}`;
  if (pending) label += `, ${words(language).updating}`;
  return label;
}

/** A tray step's second line: its estimate (two hours or more in the warning colour) and its days. */
function TrayStepMeta({ task, language, plannedOn }: { task: PlanningTask; language: Language; plannedOn: string }) {
  const text = words(language);
  let estimate: ReactNode = text.unknown;
  if (task.estimatedMinutes !== undefined)
    estimate = (
      <span className={task.estimatedMinutes >= 120 ? 'planning-step-long' : undefined}>
        {formattedMinutes(task.estimatedMinutes)}
      </span>
    );
  else if (hasPlanningFlag(task, 'quick')) estimate = text.executionQuick;
  return (
    <small>
      {estimate}
      {plannedOn && (language === 'zh' ? ` · 已排 ${plannedOn}` : ` · Planned ${plannedOn}`)}
    </small>
  );
}

// ui: plan/steps.order
/**
 * One next step: a drag into a day plans it there, and one onto a sibling (the same parent and
 * project) puts it in that place in Todoist's order. A fixed 60px card: one line of title, whose
 * full text floats on hover or focus, and one of estimate and days. An estimate of two hours or
 * more is drawn in the warning colour, which is the whole cue. A step already queued on a day of
 * this week is greyed out and cannot be dragged again (owner, 2026-12-07): it moves from its card
 * in the calendar, so the tray never plans it a second time.
 */
function TrayStep({
  task,
  tasks,
  index,
  position,
  days,
  timer,
  language,
  busy,
  pending,
  dragHint,
  editTask,
  completeTask,
  deleteStep,
}: {
  task: PlanningTask;
  /** The plan's tasks, which give the step its area. */
  tasks: PlanningTask[];
  /** Its place among the steps shown. */
  index: number;
  /** Its place among its parent's children, which a reorder writes. */
  position: number;
  days: DayPlan[];
  timer?: FocusState['timer'];
  language: Language;
  busy: boolean;
  /** Its reorder is shown but not yet confirmed. */
  pending: boolean;
  /** The ID of the drag instructions, which every handle names. */
  dragHint: string;
  editTask: Props['editTask'];
  completeTask: CompletePlanningTask;
  /** Deletes the step under this request ID (one per question asked). */
  deleteStep: (requestId: string) => void;
}) {
  const timing = timer?.taskId === task.id;
  const title = displayedTitle(task.title);
  const scheduled = days.filter((day) => day.taskIds.includes(task.id) && !day.completedTaskIds.includes(task.id));
  const arranged = scheduled.length > 0;
  // A commitment that is its own one step has no sibling to trade places with.
  const siblings = task.parentId ? `${task.parentId}|${task.projectId}` : undefined;
  const { ref, handleRef, isDragSource } = useSortable({
    id: `tray:${task.id}`,
    index,
    group: `steps:${task.parentId}`,
    type: 'planning-step',
    accept: (source) => Boolean(siblings) && source.data?.siblings === siblings,
    // As in Review: the arrows step between targets, and nothing moves the DOM while dragging.
    plugins: [SortableKeyboardPlugin],
    collisionDetector: pointerIntersection,
    collisionPriority: 2,
    disabled: busy || timing || pending || arranged,
    data: { taskId: task.id, title, siblings, position },
  });
  // A sibling dragged over this step draws the line where it will land.
  const { source, target } = useDragOperation();
  const insert = insertSide(
    position,
    source?.data?.position as number | undefined,
    target?.id === `tray:${task.id}` && source?.id !== target.id && source?.data?.siblings === siblings,
  );
  const plannedOn = scheduled.map((day) => shortDay(day.date, language)).join(', ');
  return (
    <article
      ref={ref}
      className={cardClass('planning-tray-step', {
        'is-dragging': isDragSource,
        'is-pending': pending,
        [`is-insert-${insert}`]: Boolean(insert),
        'is-arranged': arranged,
      })}
      data-task-id={task.id}
      aria-busy={pending || undefined}
      style={{ '--area-color': areaColor(task, tasks) } as CSSProperties}
    >
      <button
        ref={handleRef}
        className="planning-drag-handle"
        {...dragHandle(language, dragHint)}
        // A waiting handle stays focusable, so a keyboard reorder keeps focus on the step.
        disabled={busy || timing || arranged}
        aria-disabled={pending || undefined}
        title={trayHold(language, timing, plannedOn)}
        aria-label={trayHandleLabel(language, title, plannedOn, pending)}
      >
        <GripVertical size={14} />
      </button>
      <button className="planning-step-title" onClick={() => editTask(task)} onPointerEnter={markCut} onFocus={markCut}>
        <FullTitle text={title} />
        <TrayStepMeta task={task} language={language} plannedOn={plannedOn} />
      </button>
      {pending && <PendingMark language={language} />}
      <TrayStepDelete task={task} language={language} locks={[busy, pending, timing]} onDelete={deleteStep} />
      <CompleteTaskButton
        task={task}
        language={language}
        disabled={busy || pending}
        onComplete={() => completeTask(task)}
      />
    </article>
  );
}

// feature: plan.steps.delete
/**
 * A next step's Delete: a bin shown on the card's hover or focus, asked once more in place over the card, as the
 * step editor asks. Escape or Cancel keeps the step.
 */
function TrayStepDelete({
  task,
  language,
  locks,
  onDelete,
}: {
  task: PlanningTask;
  language: Language;
  /** Another write, this step's own, or its running session: any one holds Delete. */
  locks: boolean[];
  onDelete: (requestId: string) => void;
}) {
  const text = words(language);
  const busy = locks.some(Boolean);
  const title = displayedTitle(task.title);
  const [confirming, setConfirming] = useState(false);
  const request = useRef('');
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirming) cancel.current?.focus();
  }, [confirming]);
  const cancelOnEscape = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setConfirming(false);
  };
  if (!confirming)
    return (
      <button
        className="plus-icon planning-step-delete"
        aria-label={`${text.deleteStep}${language === 'zh' ? '：' : ': '}${title}`}
        title={text.deleteStep}
        disabled={busy}
        onClick={() => {
          request.current = crypto.randomUUID();
          setConfirming(true);
        }}
      >
        <Trash2 size={14} />
      </button>
    );
  return (
    <div className="planning-step-delete-confirm" role="group" aria-label={text.deleteStep}>
      <span>{text.confirmDeleteStep(title)}</span>
      <button ref={cancel} className="plus-button" onClick={() => setConfirming(false)} onKeyDown={cancelOnEscape}>
        {text.cancel}
      </button>
      <button
        className="plus-button plus-step-delete"
        disabled={busy}
        onClick={() => {
          setConfirming(false);
          onDelete(request.current);
        }}
        onKeyDown={cancelOnEscape}
      >
        {text.delete}
      </button>
    </div>
  );
}
