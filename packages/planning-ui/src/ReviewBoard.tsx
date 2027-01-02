import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { DragDropProvider, DragOverlay, useDragOperation, useDroppable } from '@dnd-kit/react';
import { useSortable } from '@dnd-kit/react/sortable';
import { SortableKeyboardPlugin } from '@dnd-kit/dom/sortable';
import { pointerIntersection } from '@dnd-kit/collision';
import { GripVertical, X } from 'lucide-react';
import { addDays, displayedTitle, effectiveArea } from './domain';
import { deadlineStatus, deadlineTitle, spokenDeadline } from './deadlines';
import { dependencyIndex } from './dependencies';
import { dragHandle, dragInstructions, spokenDrags } from './drag-announcements';
import {
  areaColor,
  isParked,
  outcomeArea,
  outcomeSteps,
  outcomeStepsLine,
  PARKED_LABEL,
  reviewLanes,
} from './planning-outcomes';
import { pendingTask, predictStage, withStage } from './plan-updates';
import { useGripRefocus, useLaneReorder } from './lane-reorder';
import { planningSensors } from './row-drag';
import { blockedBy, boardLanes, cardState, cardStatus, statusLine, type BoardLanes } from './review-lanes';
import { CommitmentReset } from './CommitmentReset';
import { CompleteTaskButton, type CompletePlanningTask } from './CompleteTaskButton';
import { PendingMark } from './StatusMarks';
import { FullTitle, markCut } from './FullTitle';
import { words } from './i18n';
import type {
  Area,
  DayPlan,
  LaneId,
  Language,
  PlanState,
  PlanningTask,
  PlusActions,
  RunOperation,
  Stage,
} from './model';

export interface OutcomeCardProps {
  task: PlanningTask;
  tasks: PlanningTask[];
  scheduledIds: Set<string>;
  /**
   * The account's today, on the Review board: there a card says that it waits or should start.
   * Week's commitment overview leaves it out and always shows the step counts.
   */
  today?: string;
  language: Language;
  selected?: boolean;
  /** Its stage change is shown but not yet confirmed. */
  pending?: boolean;
  /** On the Review board: the tasks it waits for that are not done (dependencies.ts). */
  waitsFor?: readonly PlanningTask[];
  /** At least one prerequisite, with all of them complete. */
  dependenciesDone?: boolean;
  /** In the Blocked lane: it waits, also when only a task above it does. */
  blocked?: boolean;
  onClick: () => void;
  /** A double-click: Week's commitments select on a click and open their panel here. */
  onOpen?: () => void;
}
// ui: plan/cards
/**
 * A card as on the Mac: an area bar, a title of at most two lines, then one muted line with its steps (or No steps
 * yet) and its deadline or, when the task waits or should start, one status in their place. A two-part status puts
 * its deadline part first, so that "N days late" is never cut. The bar says the area, and so does the name. Only
 * days past a deadline are drawn in --plus-danger.
 */
export function OutcomeCard({
  task,
  tasks,
  scheduledIds,
  today,
  language,
  selected = false,
  pending = false,
  waitsFor,
  dependenciesDone = false,
  blocked = false,
  onClick,
  onOpen,
}: OutcomeCardProps) {
  const priority = task.priority > 1 ? `P${5 - task.priority}` : language === 'zh' ? '未设优先级' : 'No priority';
  const title = displayedTitle(task.title);
  const facts = cardFacts({ task, today, language, waitsFor, dependenciesDone, blocked });
  const area = outcomeArea(task, tasks, language);
  const counts = stepCounts(task, tasks, scheduledIds, language, effectiveArea(task, tasks) === 'unassigned');
  // Without a status, the Review board adds the deadline after the steps, as the Mac's card does.
  const deadline = !facts.hasStatus && today ? deadlineStatus(task, today, language) : undefined;
  const plain = deadline ? `${counts} · ${statusLine([deadline])}` : counts;
  // Screen readers hear the status, then the deadline's date: only its weekday when the line ends in its month and
  // day, the whole date when it does not.
  const shown = facts.hasStatus ? facts.spoken : plain;
  return (
    <button
      type="button"
      className={`planning-outcome-card ${selected ? 'is-selected' : ''}`}
      style={{ '--area-color': areaColor(task, tasks) } as CSSProperties}
      data-outcome-id={task.id}
      onClick={onClick}
      onDoubleClick={onOpen}
      onPointerEnter={markCut}
      onFocus={markCut}
      // The name replaces the content: first what the card shows, in its order (title, then status or step counts), so
      // the visible text is part of the name (WCAG 2.5.3); then the area, priority and pending state it shows as marks.
      aria-label={`${title}, ${shown}, ${area}, ${priority}${pending ? `, ${words(language).updating}` : ''}`}
    >
      <span className="planning-outcome-content">
        <span className="planning-outcome-title-row">
          <strong className="planning-outcome-title">
            <FullTitle text={title} />
          </strong>
          {pending && <PendingMark language={language} />}
        </span>
        {/* A space between the title and the line under it (not drawn in this flex column): text read off the card
            keeps them two words, so the name above holds it word for word. */}{' '}
        <span className="planning-outcome-meta">
          {!facts.hasStatus ? (
            <span
              className="planning-outcome-counts"
              title={deadline ? deadlineTitle(task.deadline, language) : undefined}
            >
              {counts}
              {deadline && <StatusPart part={deadline} first={false} />}
            </span>
          ) : (
            <span
              className="planning-outcome-status"
              title={facts.dated ? deadlineTitle(task.deadline, language) : undefined}
            >
              {facts.status.map((part, index) => (
                <StatusPart key={index} part={part} first={index === 0} />
              ))}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}

/**
 * A card's status, when it waits or should start. The deadline part comes first, since the line ends in an ellipsis
 * where the card is narrow; `spoken` is the line as shown, then the deadline's date for screen readers.
 */
function cardFacts({
  task,
  today,
  language,
  waitsFor,
  dependenciesDone,
  blocked,
}: Pick<OutcomeCardProps, 'task' | 'today' | 'language' | 'waitsFor'> & {
  dependenciesDone: boolean;
  blocked: boolean;
}) {
  const own = today ? cardState(task, today, waitsFor, dependenciesDone) : undefined;
  const state = blocked ? 'waiting' : own;
  const status: StatusParts = today && state ? cardStatus(task, state, today, language, waitsFor) : [];
  const dated = Boolean(task.deadline && state);
  const [first, second] = status;
  // The deadline part first: the line ends in an ellipsis where the card is narrow.
  const shown = first && second ? [second, first] : status;
  const deadline = dated ? spokenDeadline(shown.at(-1) ?? { text: '' }, task.deadline, language) : '';
  return {
    status: shown,
    hasStatus: Boolean(state) || status.length > 0,
    dated,
    spoken: `${statusLine(shown)}${deadline}`,
  };
}

/** The parts of a card's status line. */
type StatusParts = ReturnType<typeof cardStatus>;

/** A card's steps line (outcomeStepsLine): an outcome with no steps of its own is its own only step. */
function stepCounts(
  task: OutcomeCardProps['task'],
  tasks: OutcomeCardProps['tasks'],
  scheduledIds: OutcomeCardProps['scheduledIds'],
  language: OutcomeCardProps['language'],
  noArea: boolean,
): string {
  const steps = outcomeSteps(task, tasks);
  return outcomeStepsLine(steps.length, steps.filter((step) => scheduledIds.has(step.id)).length, noArea, language);
}

/** One part of a card's status: its text, a quoted title, and the days past a deadline. */
function StatusPart({ part, first }: { part: StatusParts[number]; first: boolean }) {
  return (
    <span className={part.quoted ? 'has-quoted' : undefined}>
      {!first && <span className="planning-outcome-separator"> · </span>}
      {part.text}
      {part.quoted && (
        <>
          <span className="planning-outcome-quoted" title={part.quoted.title}>
            {part.quoted.title}
          </span>
          {part.quoted.close}
        </>
      )}
      {part.danger && <span className="planning-danger-text">{part.danger}</span>}
    </span>
  );
}

interface Props {
  plan: PlanState;
  /** The plan with the tasks `plan` hides: the Blocked lane's cards, the tasks above them and what they wait for. */
  whole: PlanState;
  /** Each task's one lane, from boardLanes. */
  lanes: BoardLanes;
  days: DayPlan[];
  area: Area | 'all';
  currentDate: string;
  language: Language;
  busy: boolean;
  pending?: ReadonlySet<string>;
  actions: PlusActions;
  run: RunOperation;
  editTask: (task: PlanningTask) => void;
  completeTask: CompletePlanningTask;
}
/**
 * As many cards as Parked shows before "more", the most untouched: few, so that where the side
 * lanes sit above the stages a someday pile never pushes the stages out of view.
 */
const PARKED_SHOWN = 3;

interface DragOperation {
  source?: { data?: Record<string, unknown> } | null;
  target?: { data?: Record<string, unknown> } | null;
}

function parseDragOperation(operation: DragOperation) {
  const task = operation.source?.data?.task as PlanningTask | undefined;
  const from = operation.source?.data?.lane as LaneId | undefined;
  const to = operation.target?.data?.lane as LaneId | undefined;
  if (!task || !from || !to) return null;
  return {
    task,
    from,
    to,
    positions: {
      start: operation.source?.data?.position as number | undefined,
      end: operation.target?.data?.position as number | undefined,
    },
  };
}

/** What a card's own buttons do, Start and Remove from plan, and what the board says aloud after each. */
function useCardActions({
  board,
  language,
  busy,
  actions,
  run,
}: Pick<Props, 'language' | 'busy' | 'actions' | 'run'> & { board: RefObject<HTMLDivElement | null> }) {
  const text = words(language);
  const [announcement, setAnnouncement] = useState('');
  const focusAfterStart = useStartFocus(board, busy);
  async function start(task: PlanningTask) {
    // The next card that can start, in the board's order now.
    const ids = [...(board.current?.querySelectorAll<HTMLElement>('.review-card-action') ?? [])].map(
      (element) => element.dataset.startId,
    );
    const next = ids[ids.indexOf(task.id) + 1] ?? '';
    if (await run(() => actions.updateTask(task, { active: true }))) {
      setAnnouncement(`${text.markedActive}: ${displayedTitle(task.title)}`);
      focusAfterStart({ id: task.id, next });
    }
  }
  function unplan(task: PlanningTask) {
    const write = unplanWrite(task);
    if (!write) return;
    void run(() => actions.updateTask(task, write.update), {
      pending: [pendingTask(task.id)],
      predict: predictStage(task.id, 'none', false, write.parked),
    }).then((ok) => {
      if (ok) setAnnouncement(`${text.removedFromPlan}: ${displayedTitle(task.title)}`);
    });
  }
  return { announcement, start, unplan };
}

// feature: plan.board
// ui: plan/lanes
/**
 * Parked, Blocked and the four stage lanes. Ready tasks surface in Parked: a drag into a stage
 * also marks them in progress, as Start does. A manually parked task leaves its parked flag behind
 * when moved to a stage; a drop into Parked still sets it aside. Inside every lane a card
 * dropped on another card takes its place: Tasks keeps the lane's order, and the order of
 * the moved card's siblings follows (not for Parked). Blocked only shows: nothing is dropped
 * there or dragged out, since a card is in it for as long as it waits and no longer.
 */
export function ReviewBoard({
  plan,
  whole,
  lanes,
  days,
  area,
  currentDate,
  language,
  busy,
  pending,
  actions,
  run,
  editTask,
  completeTask,
}: Props) {
  // A card reordered in its lane keeps keyboard focus on its handle.
  const { container: board, refocus } = useGripRefocus<HTMLDivElement>('.planning-outcome-card');
  const { announcement, start, unplan } = useCardActions({ board, language, busy, actions, run });
  const reorderLane = useLaneReorder(actions, run);
  // The drag instructions every handle names, in the board's own shadow root.
  const hintId = useId();
  const plugins = useBoardPlugins(language);
  const scheduledIds = new Set(days.flatMap((day) => day.taskIds.filter((id) => !day.completedTaskIds.includes(id))));
  const shown = (id: LaneId) => lanes[id].filter((task) => area === 'all' || effectiveArea(task, whole.tasks) === area);
  const columns = boardColumns(language);

  function drop(task: PlanningTask, from: LaneId, to: LaneId, positions: { start?: number; end?: number }) {
    // In its own lane a card moves only when dropped on another card, not on the lane.
    if (from === to) {
      const { start, end } = positions;
      if (start !== undefined && end !== undefined && reorderLane(task, from, lanes[from], start, end))
        refocus(task.id);
      return;
    }
    const write = stageDrop({ task, from, to, columns, plan, today: currentDate });
    if (!write) return;
    // The card moves at once and waits in its new lane until Todoist confirms.
    void run(() => actions.updateTask(task, write.update), {
      pending: [pendingTask(task.id)],
      predict: predictStage(task.id, write.stage, write.active, write.parked),
    });
  }
  return (
    <DragDropProvider
      key={language}
      plugins={plugins}
      sensors={planningSensors}
      onDragEnd={({ canceled, operation }) => {
        if (canceled) return;
        const parsed = parseDragOperation(operation);
        if (parsed) drop(parsed.task, parsed.from, parsed.to, parsed.positions);
      }}
    >
      <div className="review-board" ref={board}>
        {/* Hidden, like dnd-kit's own: read only as the handles' description. */}
        <span id={hintId} hidden>
          {dragInstructions(language)}
        </span>
        <div className="review-lanes" data-lanes={columns.length}>
          {columns.map((column) =>
            column.id === 'waiting' ? (
              <BlockedLane
                key={column.id}
                title={column.title}
                tasks={shown(column.id)}
                plan={whole}
                scheduledIds={scheduledIds}
                today={currentDate}
                language={language}
                busy={busy}
                pending={pending}
                editTask={editTask}
                completeTask={completeTask}
              />
            ) : (
              <ReviewLane
                key={column.id}
                lane={column.id}
                stage={column.stage}
                title={column.title}
                label={column.label}
                tasks={shown(column.id)}
                positions={new Map(lanes[column.id].map((task, index) => [task.id, index]))}
                plan={plan}
                scheduledIds={scheduledIds}
                today={currentDate}
                language={language}
                busy={busy}
                pending={pending}
                dragHint={hintId}
                editTask={editTask}
                completeTask={completeTask}
                onStart={(task) => void start(task)}
                onRemove={unplan}
                headerEnd={
                  column.id === 'committed' && (
                    <CommitmentReset plan={plan} language={language} busy={busy} run={run} actions={actions} />
                  )
                }
              />
            ),
          )}
        </div>
        <p className="plus-sr-only" role="status">
          {announcement}
        </p>
      </div>
      {/* Finish preview cleanup immediately, retaining dnd-kit's keyboard focus restoration. */}
      <DragOverlay style={{ pointerEvents: 'none' }} dropAnimation={() => undefined}>
        {(source) => (
          <BoardDragPreview
            task={source.data?.task as PlanningTask | undefined}
            plan={plan}
            scheduledIds={scheduledIds}
            today={currentDate}
            language={language}
          />
        )}
      </DragOverlay>
    </DragDropProvider>
  );
}

/** What a board drag shows under the pointer: the card as it is in its lane, with its handle. */
function BoardDragPreview({
  task,
  plan,
  scheduledIds,
  today,
  language,
}: {
  task: PlanningTask | undefined;
  plan: PlanState;
  scheduledIds: Set<string>;
  today: string;
  language: Language;
}) {
  if (!task) return null;
  return (
    // dnd-kit sizes the overlay to it.
    <div className="review-drag-preview" aria-hidden="true" inert>
      <span className="review-drag-handle">
        <GripVertical size={14} />
      </span>
      <OutcomeCard
        task={task}
        tasks={plan.tasks}
        scheduledIds={scheduledIds}
        today={today}
        language={language}
        waitsFor={dependencyIndex(plan).waitingFor.get(task.id)}
        dependenciesDone={dependencyIndex(plan).done.has(task.id)}
        onClick={() => {}}
      />
    </div>
  );
}

/** One of the board's lanes; stage and Parked lanes accept a planning change, Blocked none. */
interface BoardColumn {
  id: LaneId;
  title: string;
  stage?: Exclude<Stage, 'none'>;
  label?: string;
}

/** Parked, Blocked, then the four stage lanes. */
function boardColumns(language: Language): BoardColumn[] {
  return [
    { id: 'parked' as const, title: words(language).parked, label: PARKED_LABEL },
    { id: 'waiting' as const, title: words(language).blocked },
    ...reviewLanes(language).map((lane) => ({
      id: lane.stage,
      title: lane.title,
      stage: lane.stage,
    })),
  ];
}

/** A drag speaks of card titles, lane names and positions. */
function useBoardPlugins(language: Language) {
  return useMemo(() => {
    const laneTitles: Record<string, string> = {
      parked: words(language).parked,
      ...Object.fromEntries(reviewLanes(language).map((lane) => [lane.stage, lane.title])),
    };
    return spokenDrags(language, (data, as) => {
      const lane = laneTitles[String(data?.lane)];
      const task = data?.task as PlanningTask | undefined;
      if (task && as === 'source') return displayedTitle(task.title);
      if (typeof data?.position !== 'number') return lane;
      return language === 'zh' ? `${lane}第 ${data.position + 1} 项` : `${lane}, position ${data.position + 1}`;
    });
  }, [language]);
}

/**
 * After a confirmed Start, focus moves on to the next card that can start, or to the board: once
 * write controls are enabled again, the next card's Start, any Start, the started card where it
 * stays (in its stage lane) or the first card. Returns the call that names the started card.
 */
function useStartFocus(board: RefObject<HTMLDivElement | null>, busy: boolean) {
  const [focusAfter, setFocusAfter] = useState<{ id: string; next: string }>();
  // The request already served: each Start names its card in a new request.
  const served = useRef<{ id: string; next: string }>(undefined);
  useEffect(() => {
    if (!focusAfter || focusAfter === served.current || busy || !board.current) return;
    served.current = focusAfter;
    const starts = [...board.current.querySelectorAll<HTMLElement>('.review-card-action')];
    const cards = [...board.current.querySelectorAll<HTMLElement>('.planning-outcome-card')];
    (
      starts.find((start) => start.dataset.startId === focusAfter.next) ??
      starts[0] ??
      cards.find((card) => card.dataset.outcomeId === focusAfter.id) ??
      cards[0]
    )?.focus();
  }, [focusAfter, busy, board]);
  return setFocusAfter;
}

/** The write that clears a task's manual stage and Parked flag; none when neither is set. */
function unplanWrite(task: PlanningTask) {
  const hasStage = task.explicitStage !== 'none';
  const parked = isParked(task);
  if (!hasStage && !parked) return undefined;
  return {
    update: {
      ...(hasStage ? { stage: 'none' as const } : {}),
      ...(parked ? { parked: false } : {}),
    },
    parked: parked ? false : undefined,
  };
}

/**
 * The write a card dropped on another lane makes: the stage, with Start for a ready card, or
 * Parked; none when the card would not land in the lane it was dropped on.
 */
function stageDrop({
  task,
  from,
  to,
  columns,
  plan,
  today,
}: {
  task: PlanningTask;
  from: LaneId;
  to: LaneId;
  columns: readonly BoardColumn[];
  plan: PlanState;
  today: string;
}) {
  const column = columns.find((item) => item.id === to);
  if (!column || (!column.stage && to !== 'parked')) return undefined;
  const parking = to === 'parked';
  const stage: Stage = column.stage ?? 'none';
  const active = !parking && acknowledges(task, plan, today);
  // Only manual parking owns a parked flag; automatic readiness is read-derived.
  let parked: boolean | undefined;
  if (parking) parked = true;
  else if (from === 'parked' && isParked(task)) parked = false;
  const update = parking
    ? { parked: true }
    : {
        stage,
        ...(active ? { active } : {}),
        ...(parked === false ? { parked } : {}),
      };
  const after = boardLanes(withStage(plan, task.id, stage, active, parked), today);
  const onBoard = (lane: LaneId) => after[lane].some((item) => item.id === task.id);
  // Acknowledged, a ready card may leave the board, but not come straight back to Parked. Any
  // other card must land in the lane it was dropped on: one that would come straight back, or
  // be only a step of its outcome's card again, writes nothing.
  if (active ? onBoard(from) : !onBoard(to)) return undefined;
  return { update, stage, active, parked };
}

/**
 * Moving a ready card acknowledges it in the existing stage write: one surfaced in Parked,
 * committed work in its start window, or a manually parked one whose start window has opened or
 * whose prerequisites are done. Otherwise it would come straight back as ready.
 */
function acknowledges(task: PlanningTask, plan: PlanState, today: string): boolean {
  const index = dependencyIndex(plan);
  const state = cardState(task, today, index.waitingFor.get(task.id), index.done.has(task.id));
  if (state === 'start' || state === 'ready') return true;
  if (!isParked(task)) return false;
  const opens =
    Boolean(task.deadline) &&
    (task.deadline < today || (task.leadDays > 0 && addDays(task.deadline, -task.leadDays) <= today));
  return index.done.has(task.id) || opens;
}

/**
 * Where a card of this lane dragged over another of its cards lands: before it moving up, after it
 * moving down; none for any other card, or a drag from elsewhere.
 */
function laneInsert(
  task: PlanningTask,
  positions: ReadonlyMap<string, number>,
  drag: { mine: boolean; from: number | undefined; to: number | undefined },
): 'before' | 'after' | undefined {
  const { mine, from, to } = drag;
  if (!mine || from === undefined || to === undefined || to === from) return undefined;
  if (positions.get(task.id) !== to) return undefined;
  return to < from ? 'before' : 'after';
}

function ReviewLane({
  lane,
  stage,
  title,
  label,
  tasks,
  positions,
  plan,
  scheduledIds,
  today,
  language,
  busy,
  pending,
  dragHint,
  editTask,
  completeTask,
  onStart,
  onRemove,
  headerEnd,
}: {
  lane: LaneId;
  /** A stage lane's stage. */
  stage?: Exclude<Stage, 'none'>;
  title: string;
  /** The label a drop writes. */
  label?: string;
  /** The cards shown, which an area filter may leave out. */
  tasks: PlanningTask[];
  /** Each card's position in the whole lane, which a reorder writes. */
  positions: ReadonlyMap<string, number>;
  plan: PlanState;
  scheduledIds: Set<string>;
  today: string;
  language: Language;
  busy: boolean;
  pending?: ReadonlySet<string>;
  /** The ID of the drag instructions, which every handle names. */
  dragHint: string;
  editTask: Props['editTask'];
  completeTask: CompletePlanningTask;
  onStart?: (task: PlanningTask) => void;
  onRemove?: (task: PlanningTask) => void;
  /** Shown at the end of the title row: Committed's weekly reset. */
  headerEnd?: ReactNode;
}) {
  const { ref } = useDroppable({
    id: `review-lane:${lane}`,
    accept: 'review-outcome',
    disabled: busy,
    // Below its cards, which are the targets wherever the pointer is on one.
    collisionPriority: 1,
    data: { stage, lane },
  });
  // A card of another lane over this one lights it, if it takes drops; one of this lane over
  // another of its cards draws the line where it will land: before it moving up, after it down.
  const { source, target } = useDragOperation();
  const over = target?.data?.lane === lane;
  const ownCard = source?.data?.lane === lane;
  const lit = over && !ownCard && Boolean(stage || lane === 'parked');
  const drag = {
    mine: over && ownCard,
    from: source?.data?.position as number | undefined,
    to: target?.data?.position as number | undefined,
  };
  // Every ready card is visible; only the manual backlog folds after its first three.
  const [expanded, setExpanded] = useState(false);
  const visible = lane === 'parked' ? tasks.filter((task) => !isParked(task)).length + PARKED_SHOWN : tasks.length;
  const cards = !expanded ? tasks.slice(0, visible) : tasks;
  return (
    <section
      ref={ref}
      className={`review-lane ${lit ? 'is-over' : ''}`}
      aria-label={title}
      data-lane={lane}
      // A jump from Focus or the weekly review focuses the lane.
      tabIndex={-1}
    >
      <LaneHeader title={title} count={tasks.length}>
        {headerEnd}
      </LaneHeader>
      <div className="review-lane-cards">
        {cards.map((task, index) => (
          <DraggableOutcome
            key={task.id}
            task={task}
            lane={lane}
            index={index}
            position={positions.get(task.id) ?? index}
            insert={laneInsert(task, positions, drag)}
            plan={plan}
            scheduledIds={scheduledIds}
            today={today}
            language={language}
            busy={busy}
            pending={pending?.has(pendingTask(task.id)) ?? false}
            dragHint={dragHint}
            editTask={editTask}
            completeTask={completeTask}
            onStart={onStart}
            onRemove={onRemove}
          />
        ))}
        {!tasks.length && label && <LaneEmpty lane={lane} language={language} />}
        {lane === 'parked' && tasks.length > visible && (
          <LaneMore
            hidden={tasks.length - visible}
            expanded={expanded}
            language={language}
            onToggle={() => setExpanded(!expanded)}
          />
        )}
      </div>
    </section>
  );
}

function LaneHeader({ title, count, children }: { title: string; count: number; children?: ReactNode }) {
  return (
    <header className="review-lane-header">
      <h2>{title}</h2>
      <span>{count}</span>
      {children}
    </header>
  );
}

/** What an empty lane that takes drops says. */
function LaneEmpty({ lane, language }: { lane: LaneId; language: Language }) {
  let note = language === 'zh' ? '拖入事项' : 'Drop an outcome here';
  if (lane === 'parked') note = words(language).dropToPark;
  return <p className="review-lane-empty">{note}</p>;
}

/** Parked's fold: the cards after its first three, shown or hidden. */
function LaneMore({
  hidden,
  expanded,
  language,
  onToggle,
}: {
  hidden: number;
  expanded: boolean;
  language: Language;
  onToggle: () => void;
}) {
  const text = words(language);
  return (
    <button type="button" className="review-lane-more" aria-expanded={expanded} onClick={onToggle}>
      {expanded ? text.showFewer : text.moreItems(hidden)}
    </button>
  );
}

// ui: plan/lanes.blocked
/**
 * The Blocked lane: what the board shows nowhere else because it waits (boardLanes). A card says what it waits for and
 * its deadline; a click opens its details, where its dependencies are changed, and it can be completed. It does not
 * drag, start or leave Plan, none of which would end its wait.
 */
function BlockedLane({
  title,
  tasks,
  plan,
  scheduledIds,
  today,
  language,
  busy,
  pending,
  editTask,
  completeTask,
}: Pick<Props, 'language' | 'busy' | 'pending' | 'editTask' | 'completeTask'> & {
  title: string;
  tasks: PlanningTask[];
  /** The complete plan (Props.whole). */
  plan: PlanState;
  scheduledIds: Set<string>;
  today: string;
}) {
  return (
    <section className="review-lane" aria-label={title} data-lane="waiting">
      <LaneHeader title={title} count={tasks.length} />
      <div className="review-lane-cards">
        {tasks.map((task) => (
          <div key={task.id} className="review-draggable is-fixed" data-state="waiting">
            <OutcomeCard
              task={task}
              tasks={plan.tasks}
              scheduledIds={scheduledIds}
              today={today}
              language={language}
              waitsFor={blockedBy(task, plan)}
              blocked
              onClick={() => editTask(task)}
            />
            <CompleteTaskButton
              task={task}
              language={language}
              disabled={busy || (pending?.has(pendingTask(task.id)) ?? false)}
              onComplete={() => completeTask(task)}
            />
          </div>
        ))}
        {!tasks.length && <p className="review-lane-empty">{words(language).nothingBlocked}</p>}
      </div>
    </section>
  );
}

function DraggableOutcome({
  task,
  lane,
  index,
  position,
  insert,
  plan,
  scheduledIds,
  today,
  language,
  busy,
  pending,
  dragHint,
  editTask,
  completeTask,
  onStart,
  onRemove,
}: {
  task: PlanningTask;
  lane: LaneId;
  /** Its place among the cards shown. */
  index: number;
  /** Its place in the whole lane. */
  position: number;
  /** Where a card of this lane dragged over it would land. */
  insert?: 'before' | 'after';
  plan: PlanState;
  scheduledIds: Set<string>;
  today: string;
  language: Language;
  busy: boolean;
  pending: boolean;
  dragHint: string;
  editTask: Props['editTask'];
  completeTask: CompletePlanningTask;
  onStart?: (task: PlanningTask) => void;
  onRemove?: (task: PlanningTask) => void;
}) {
  const { ref, handleRef, isDragSource } = useSortable({
    id: `review-outcome:${task.id}`,
    index,
    group: lane,
    type: 'review-outcome',
    accept: 'review-outcome',
    // The arrow keys step from card to card. Without dnd-kit's optimistic sorting nothing moves
    // the DOM during a drag: the order on screen is the data's, so a drop that writes nothing
    // leaves it as it was.
    plugins: [SortableKeyboardPlugin],
    // A card is the target only under the pointer: a drop in a gap moves nothing.
    collisionDetector: pointerIntersection,
    collisionPriority: 2,
    disabled: busy || pending,
    data: { task, lane, position },
  });
  const text = words(language);
  const title = displayedTitle(task.title);
  const waitsFor = dependencyIndex(plan).waitingFor.get(task.id);
  const dependenciesDone = dependencyIndex(plan).done.has(task.id);
  const state = cardState(task, today, waitsFor, dependenciesDone);
  // Start marks the task in progress; Remove from Plan clears a saved stage or manual Parked flag.
  const startable = (state === 'start' || state === 'ready') && onStart;
  const removable = (task.explicitStage !== 'none' || isParked(task)) && onRemove;
  const removeLabel = `${text.removeFromPlan}: ${title}`;
  return (
    <div
      ref={ref}
      className={`review-draggable ${isDragSource ? 'is-dragging' : ''} ${pending ? 'is-pending' : ''} ${insert ? `is-insert-${insert}` : ''}`}
      data-state={state}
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
        aria-label={`${language === 'zh' ? '移动事项' : 'Move outcome'}: ${title}${pending ? `, ${text.updating}` : ''}`}
      >
        <GripVertical size={14} />
      </button>
      <OutcomeCard
        task={task}
        tasks={plan.tasks}
        scheduledIds={scheduledIds}
        today={today}
        language={language}
        pending={pending}
        waitsFor={waitsFor}
        dependenciesDone={dependenciesDone}
        onClick={() => editTask(task)}
      />
      {removable && (
        <button
          type="button"
          className="review-card-remove"
          disabled={busy || pending}
          aria-label={removeLabel}
          title={removeLabel}
          onClick={() => onRemove(task)}
        >
          <X size={13} />
        </button>
      )}
      <CompleteTaskButton
        task={task}
        language={language}
        disabled={busy || pending}
        onComplete={() => completeTask(task)}
      />
      {startable && (
        <button
          type="button"
          className="review-card-action"
          data-start-id={task.id}
          // A card whose drag waits still carries its old etag, so its write waits too.
          disabled={busy || pending}
          aria-label={`${text.start}: ${title}`}
          onClick={() => onStart(task)}
        >
          {text.start}
        </button>
      )}
    </div>
  );
}
