import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ListChecks } from 'lucide-react';
import { Button } from '@ziyixi/ui-kit';
import { effectiveArea } from './domain';
import { boardLanes } from './review-lanes';
import { planVisibility } from './plan-visibility';
import type { CompletePlanningTask } from './CompleteTaskButton';
import { ReviewBoard } from './ReviewBoard';
import { PlanningWeek } from './PlanningWeek';
import { WeeklyReview } from './WeeklyReview';
import { words } from './i18n';
import { DEFAULT_PLAN_VIEW, type PlanViewPatch, type PlanViewState } from './plan-view-state';
import type { ReviewProgress } from './weekly-review';
import type {
  RunOperation,
  Area,
  DayPlan,
  FocusState,
  Language,
  PlanState,
  PlanningTask,
  PlusActions,
  RenderGoalPicker,
} from './model';

export interface PlanViewProps {
  plan: PlanState;
  days: DayPlan[];
  /** Titles of queued tasks Plan's list leaves out, done steps among them. */
  focusTasks: FocusState['tasks'];
  timer?: FocusState['timer'];
  currentDate: string;
  language: Language;
  busy: boolean;
  /** Cards whose drag or removal is not yet confirmed. */
  pending?: ReadonlySet<string>;
  run: RunOperation;
  actions: PlusActions;
  renderGoalPicker?: RenderGoalPicker;
  editTask: (task: PlanningTask) => void;
  onWeekChange: (weekStart: string) => void;
  completeReview: (task: PlanningTask) => Promise<boolean>;
  completeTask: CompletePlanningTask;
  /** Opens Tasks' own task dialog, where Week's done steps can be reopened. */
  onOpenTask?: (id: string) => void;
  /** The weekly review's mail line opens the host's Mail page. */
  onOpenMail?: () => void;
  /** The weekly review's GTD link opens the host's GTD page at Overview. */
  onOpenGtd?: (tab?: 'overview' | 'time') => void;
  /** Each new positive value opens the weekly review (the review task's link); a mount with one starts with it. */
  reviewing?: number;
  /** Opened from Focus's quiet line: Review, with Parked focused. */
  showStart?: boolean;
  onStartShown?: () => void;
  /** Plan's remembered view, read once when Plan mounts. */
  planView?: PlanViewState;
  /** Called with the fields of the view that changed, each time the owner changes one. */
  onPlanView?: (patch: PlanViewPatch) => void;
}
/**
 * Where a jump lands: a lane of the Review board, or else the first card there in that state
 * (its own stage lane keeps it); Week's Add steps input.
 */
const JUMPS = {
  start: ['.review-lane[data-lane="parked"]'],
  addStep: ['.planning-add-step-input'],
};
/** The remembered view as this week shows it: another week's review starts closed and empty. */
function seededView(stored: PlanViewState, week: string): PlanViewState {
  return stored.review.week === week ? stored : { ...stored, review: { week, open: false, lines: [], kept: [] } };
}
export function PlanView(props: PlanViewProps) {
  const { language, editTask } = props;
  const { plan, days } = useDisplayedPlan(props);
  const displayed = { ...props, plan, days };
  const state = usePlanState(props, plan.week);
  const { mode, area, setArea, reviewing, setReviewing, progress, setProgress, section } = state;
  const reviewButton = useRef<HTMLButtonElement>(null);
  const text = words(language);
  const weekProgress: ReviewProgress =
    progress.week === plan.week ? { lines: progress.lines, kept: progress.kept } : { lines: [], kept: [] };
  useViewSync(state, weekProgress, plan.week, props.onPlanView);
  const lanes = boardLanes(props.plan, props.currentDate);
  const areas: (Area | 'all')[] = [
    'all',
    'work',
    'personal',
    ...(Object.values(lanes).some((cards) =>
      cards.some((task) => effectiveArea(task, props.plan.tasks) === 'unassigned'),
    )
      ? (['unassigned'] as const)
      : []),
  ];
  // A remembered area the filter no longer offers shows every area.
  const shownArea = areas.includes(area) ? area : 'all';
  return (
    <section className="planning-view" ref={section}>
      <PlanToolbar
        language={language}
        mode={mode}
        onMode={state.showMode}
        reviewing={reviewing}
        reviewButton={reviewButton}
        onReviewing={setReviewing}
      >
        {mode === 'review' && <AreaFilter language={language} areas={areas} shown={shownArea} onArea={setArea} />}
      </PlanToolbar>
      {reviewing && (
        <WeeklyReview
          // Ticks belong to one week; a Sunday rollover starts the next week's list.
          key={plan.week}
          progress={weekProgress}
          onProgress={(next) => setProgress({ week: plan.week, ...next })}
          plan={props.plan}
          days={days}
          today={props.currentDate}
          language={language}
          busy={props.busy}
          pending={props.pending}
          run={props.run}
          actions={props.actions}
          renderGoalPicker={props.renderGoalPicker}
          editTask={editTask}
          completeReview={props.completeReview}
          onOpenMail={props.onOpenMail}
          onOpenGtd={props.onOpenGtd}
          onPlanSteps={state.planSteps}
          onClose={() => {
            setReviewing(false);
            reviewButton.current?.focus();
          }}
        />
      )}
      {mode === 'review' ? (
        <ReviewBoard {...displayed} whole={props.plan} lanes={lanes} area={shownArea} />
      ) : (
        <PlanningWeek
          {...displayed}
          selectedId={state.commitment}
          onSelect={state.selectCommitment}
          area={state.weekArea}
          onArea={state.setWeekArea}
          folded={state.folded}
          onFold={state.setFolded}
          addingStep={state.addingStep}
          onAddingStep={state.setAddingStep}
        />
      )}
      <p className="planning-reset-note">{text.reset}</p>
    </section>
  );
}

/** The plan and the week's queues as Plan shows them: hidden rows are left out of both. */
function useDisplayedPlan(props: PlanViewProps) {
  const visible = planVisibility(props.plan);
  const plan = useMemo(() => ({ ...props.plan, tasks: visible.tasks }), [props.plan, visible.tasks]);
  // Hide queued rows only in Plan's presentation. Moving a visible row still uses the ordinary queue action.
  const days = useMemo(() => {
    const shown = (id: string) => !visible.hidden.has(id) && !visible.hidden.has(props.focusTasks[id]?.parentId ?? '');
    return props.days.map((day) => ({
      ...day,
      taskIds: day.taskIds.filter(shown),
      completedTaskIds: day.completedTaskIds.filter(shown),
    }));
  }, [props.days, props.focusTasks, visible.hidden]);
  return { plan, days };
}

/**
 * Plan's own view: the tab, the areas, the review and its progress, and Week's commitment, fold and
 * Add steps input. Seeded once from the remembered view; the review link and the jumps apply after it.
 */
function usePlanState(props: PlanViewProps, week: string) {
  const [seeded] = useState(() => seededView(props.planView ?? DEFAULT_PLAN_VIEW, week));
  const [mode, setMode] = useState(seeded.tab);
  const [area, setArea] = useState(seeded.area);
  const [reviewing, setReviewing] = useState(seeded.review.open || Boolean(props.reviewing));
  // The review's ticks and kept items, of the week they were made in.
  const [progress, setProgress] = useState({
    week: seeded.review.week,
    lines: seeded.review.lines,
    kept: seeded.review.kept,
  });
  // Week's selected commitment (absent: the first one) and its own area filter.
  const [commitment, setCommitment] = useState(seeded.commitment);
  const [weekArea, setWeekArea] = useState<Area | 'all'>('all');
  // Week's Committed folded to its heading line.
  const [folded, setFolded] = useState(seeded.committedFolded);
  // The commitment whose Add steps input is open (not remembered): when the selection changes
  // without the owner, say a re-read shows that commitment no longer committed, none is open.
  const [addingStep, setAddingStep] = useState<string>();
  const { section, jumpTo } = useJump();
  // Each new positive review link opens the weekly review.
  const [reviewLink, setReviewLink] = useState(props.reviewing);
  if (props.reviewing !== reviewLink) {
    setReviewLink(props.reviewing);
    if (props.reviewing) setReviewing(true);
  }
  /** Another tab, or Week at another commitment, closes the Add steps input. */
  function showMode(next: 'review' | 'week') {
    setMode(next);
    setAddingStep(undefined);
  }
  // Opened from Focus's quiet line: Review with every area shown, so Parked is on the board.
  const { showStart, onStartShown } = props;
  const [startShown, setStartShown] = useState(false);
  if (Boolean(showStart) !== startShown) {
    setStartShown(Boolean(showStart));
    if (showStart) {
      showMode('review');
      setArea('all');
      jumpTo('start');
    }
  }
  useEffect(() => {
    if (showStart) onStartShown?.();
  }, [showStart, onStartShown]);
  return {
    seeded,
    section,
    mode,
    showMode,
    area,
    setArea,
    reviewing,
    setReviewing,
    progress,
    setProgress,
    commitment,
    selectCommitment: (id: string) => {
      setCommitment(id);
      setAddingStep(undefined);
    },
    weekArea,
    setWeekArea,
    folded,
    setFolded,
    addingStep,
    setAddingStep,
    /**
     * Week at one commitment, unfolded with every area shown, so its card is in the grid, and its
     * Add steps input open.
     */
    planSteps: (id: string) => {
      setMode('week');
      setWeekArea('all');
      setCommitment(id);
      setFolded(false);
      setAddingStep(id);
      jumpTo('addStep');
    },
  };
}

/** A jump focuses its target in the section and scrolls it into view, once per request. */
function useJump() {
  const section = useRef<HTMLElement>(null);
  const [jump, setJump] = useState<{ to: keyof typeof JUMPS }>();
  const jumped = useRef<object>(undefined);
  useEffect(() => {
    if (!jump || jumped.current === jump) return;
    jumped.current = jump;
    const target = JUMPS[jump.to]
      .map((selector) => section.current?.querySelector<HTMLElement>(selector))
      .find(Boolean);
    target?.focus({ preventScroll: true });
    // jsdom has no layout, and so no scrollIntoView.
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [jump]);
  return { section, jumpTo: (to: keyof typeof JUMPS) => setJump({ to }) };
}

/**
 * Sends what the owner sees now: only the fields that differ from the last ones sent. Compared by
 * value, so a re-render that shows the same view sends nothing.
 */
function useViewSync(
  state: ReturnType<typeof usePlanState>,
  weekProgress: ReviewProgress,
  week: string,
  onPlanView: PlanViewProps['onPlanView'],
) {
  const { commitment } = state;
  const view: PlanViewState = {
    tab: state.mode,
    area: state.area,
    review: { week, open: state.reviewing, ...weekProgress },
    ...(commitment === undefined ? {} : { commitment }),
    committedFolded: state.folded,
  };
  const lastSent = useRef(state.seeded);
  const viewKey = JSON.stringify(view);
  const send = useEffectEvent(() => {
    const sent = lastSent.current;
    const patch: PlanViewPatch = Object.fromEntries(
      Object.entries(view).filter(
        ([key, value]) => JSON.stringify(value) !== JSON.stringify(sent[key as keyof PlanViewState]),
      ),
    );
    lastSent.current = view;
    if (Object.keys(patch).length) onPlanView?.(patch);
  });
  useEffect(() => send(), [viewKey]);
}

// ui: plan/toolbar
/**
 * One row, as on the Mac: Review or Week, the Review board's area filter, a hint on dragging and the Weekly review
 * button. The commitment counts are the bets' meters above.
 */
function PlanToolbar({
  language,
  mode,
  onMode,
  reviewing,
  reviewButton,
  onReviewing,
  children,
}: {
  language: Language;
  mode: 'review' | 'week';
  onMode: (mode: 'review' | 'week') => void;
  reviewing: boolean;
  reviewButton: RefObject<HTMLButtonElement | null>;
  onReviewing: (reviewing: boolean) => void;
  children?: ReactNode;
}) {
  const text = words(language);
  const zh = language === 'zh';
  let hint = zh ? '把步骤拖到某一天' : 'Drag a step onto a day';
  if (mode === 'review')
    hint = zh ? '把卡片拖到别的栏，或拖进 Committed' : 'Drag a card to another lane, or onto Committed';
  return (
    <div className="planning-toolbar">
      <div className="planning-view-tabs" role="tablist" aria-label={zh ? '计划视图' : 'Planning view'}>
        {(['review', 'week'] as const).map((value) => (
          <button key={value} role="tab" aria-selected={mode === value} onClick={() => onMode(value)}>
            {zh ? (value === 'review' ? '回顾' : '一周安排') : value === 'review' ? 'Review' : 'Week'}
          </button>
        ))}
      </div>
      {children}
      <span className="planning-toolbar-hint">{hint}</span>
      {/* ui: plan/review-button */}
      <Button
        ref={reviewButton}
        size="s"
        kind={reviewing ? 'tint' : 'secondary'}
        icon={<ListChecks size={14} />}
        aria-pressed={reviewing}
        onClick={() => onReviewing(!reviewing)}
      >
        {text.weeklyReview}
      </Button>
    </div>
  );
}

/** The Review board's area filter; Work and Personal carry the cards' edge colour as a dot. */
function AreaFilter({
  language,
  areas,
  shown,
  onArea,
}: {
  language: Language;
  areas: readonly (Area | 'all')[];
  shown: Area | 'all';
  onArea: (area: Area | 'all') => void;
}) {
  const text = words(language);
  return (
    <div className="planning-area-filter" role="tablist" aria-label={language === 'zh' ? '事项范围' : 'Outcome area'}>
      {areas.map((value) => (
        <button
          key={value}
          role="tab"
          aria-selected={shown === value}
          // Work and Personal carry the cards' edge colour as a dot: the legend.
          data-area={value === 'work' || value === 'personal' ? value : undefined}
          onClick={() => onArea(value)}
        >
          {value === 'all' ? (language === 'zh' ? '全部' : 'All') : text[value]}
        </button>
      ))}
    </div>
  );
}
