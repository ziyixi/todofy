import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { Menu } from '@base-ui/react/menu';
import {
  ChevronLeft,
  ChevronRight,
  Flag,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Repeat2,
  Sparkles,
  Target,
} from 'lucide-react';
import type {
  GoalProgress as Progress,
  KeyResult,
  KeyResultSummary,
  Objective,
} from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import type { Plan } from '@ziyixi/proto/tasks/ui/v1/plan_pb';
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import { KeyResultSchema } from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import { api, changedElsewhere, describeError, ReadAgain, type Task } from './api';
import { useLatestRead } from './useLatestRead';
import { clearGoalCatalogCache, loadGoalCatalog, type GoalCatalog } from './goals-client';
import { GoalEditor, GoalFocusEditor } from './components/GoalEditor';
import { GoalProgress } from './components/GoalProgress';
import { GoalDefinition } from './components/GoalDefinition';
import { GoalRelatedTasks } from './components/GoalRelatedTasks';
import './goals.css';

function focusPeriod(goal: KeyResult) {
  const format = (month: string) =>
    new Intl.DateTimeFormat('en-US', {
      month: 'short',
      timeZone: 'UTC',
    }).format(new Date(`${month}-01T12:00:00Z`));
  return `${format(goal.focusStartMonth)}${goal.focusEndMonth !== goal.focusStartMonth ? ` – ${format(goal.focusEndMonth)}` : ''} focus`;
}

/** Shows a key result, or the Goals page with none chosen. */
function showGoal(id?: string) {
  window.location.hash = id ? `/goals/${encodeURIComponent(id)}` : '/goals';
}

type EditorState = { kind: 'objective' | 'keyResult'; objective?: Objective; keyResult?: KeyResult };

/** The year's goal catalog and the Plan (for this week's bets), each with its loading flag and error. */
function useGoalReads(year: number) {
  const [catalog, setCatalog] = useState<GoalCatalog>();
  const catalogRead = useLatestRead({ deps: [year], read: () => loadGoalCatalog(year), settle: setCatalog });
  const [plan, setPlan] = useState<Plan>();
  const planRead = useLatestRead({ deps: [], read: () => api.getPlan({ name: 'plan' }), settle: setPlan });
  return { catalog, catalogRead, plan, planRead };
}

/** The chosen key result and its progress entries, read again whenever another result is chosen. */
function useResultReads(chosenId: string) {
  const [goal, setGoal] = useState<KeyResult>();
  const [progress, setProgress] = useState<Progress[]>([]);
  const [progressPage, setProgressPage] = useState('');
  const [shownId, setShownId] = useState(chosenId);
  if (chosenId !== shownId) {
    setShownId(chosenId);
    setGoal(undefined);
    setProgress([]);
    setProgressPage('');
  }
  const goalRead = useLatestRead({
    deps: [chosenId],
    enabled: Boolean(chosenId),
    read: () => api.getKeyResult({ name: `keyResults/${chosenId}` }),
    settle: setGoal,
  });
  const progressRead = useLatestRead({
    deps: [chosenId],
    enabled: Boolean(chosenId),
    read: (pageToken) => api.listGoalProgress({ keyResultId: chosenId, pageSize: 20, pageToken }),
    settle: (listed, pageToken) => {
      setProgress((current) =>
        pageToken
          ? [...current, ...listed.goalProgress.filter((item) => !current.some((value) => value.id === item.id))]
          : listed.goalProgress,
      );
      setProgressPage(listed.nextPageToken);
    },
  });
  return {
    goal,
    setGoal,
    progress,
    progressPage,
    goalRead,
    progressRead,
    readGoal: () => (chosenId ? goalRead.run() : Promise.resolve()),
    readProgress: (pageToken = '') => (chosenId ? progressRead.run(pageToken) : Promise.resolve()),
  };
}

/** The objectives and results the page shows for the catalog, the link and the archive toggle. */
function visibleGoals(
  catalog: GoalCatalog | undefined,
  options: { year: number; selectedId: string; objectiveId: string; showArchived: boolean },
) {
  const { selectedId, showArchived } = options;
  const visibleCatalog = catalog && (!options.year || catalog.year === options.year) ? catalog : undefined;
  const linkedSummary = visibleCatalog?.keyResults.find((item) => item.id === selectedId);
  const objectives =
    visibleCatalog?.objectives.filter(
      (item) => showArchived || !item.archived || item.id === linkedSummary?.objectiveId,
    ) ?? [];
  const objective =
    objectives.find((item) => item.id === linkedSummary?.objectiveId) ??
    objectives.find((item) => item.id === options.objectiveId) ??
    objectives[0];
  const results =
    visibleCatalog?.keyResults.filter(
      (item) =>
        item.objectiveId === objective?.id &&
        (showArchived || (!item.archived && !item.objectiveArchived) || item.id === selectedId),
    ) ?? [];
  return { visibleCatalog, objectives, objective, results, chosenId: selectedId || results[0]?.id || '' };
}

/** A task link may open a result from another year: the page follows it to that year. */
function useFollowYear(options: {
  selectedId: string;
  goal: KeyResult | undefined;
  catalog: GoalCatalog | undefined;
  setYear: (year: number) => void;
}) {
  const { selectedId, goal, catalog, setYear } = options;
  const [seen, setSeen] = useState({ selectedId, goal, catalog });
  if (seen.selectedId !== selectedId || seen.goal !== goal || seen.catalog !== catalog) {
    setSeen({ selectedId, goal, catalog });
    if (selectedId && goal?.id === selectedId && catalog && goal.year !== catalog.year) setYear(goal.year);
  }
}

/** An error line with Retry. */
function RetryError({ error, retry }: { error: string; retry: () => void }) {
  if (!error) return null;
  return (
    <p className="error-message" role="alert">
      {error}
      <button className="text-button" onClick={retry}>
        Retry
      </button>
    </p>
  );
}

// ui: goals/year
/** The title with the year's Previous and Next beside it, then the menu that adds and edits goals, and Refresh. */
function GoalsHeader({
  displayedYear,
  changeYear,
  refreshing,
  refresh,
  objective,
  keyResult,
  showArchived,
  toggleArchived,
  edit,
}: {
  displayedYear: number | undefined;
  changeYear: (year: number) => void;
  refreshing: boolean;
  refresh: () => void;
  objective: Objective | undefined;
  keyResult: KeyResult | undefined;
  showArchived: boolean;
  toggleArchived: () => void;
  edit: (editor: EditorState) => void;
}) {
  return (
    <header className="view-header goals-header">
      <div className="goals-title">
        <h1>Goals</h1>
        <div className="goal-year" role="group" aria-label="Year">
          <button
            className="icon-button"
            aria-label="Previous year"
            disabled={!displayedYear || displayedYear <= 2000}
            onClick={() => changeYear((displayedYear ?? 2001) - 1)}
          >
            <ChevronLeft size={15} />
          </button>
          <span>{displayedYear ?? '…'}</span>
          <button
            className="icon-button"
            aria-label="Next year"
            disabled={!displayedYear || displayedYear >= 2199}
            onClick={() => changeYear((displayedYear ?? 2198) + 1)}
          >
            <ChevronRight size={15} />
          </button>
        </div>
      </div>
      <div className="view-tools">
        {/* surface: goals.menu */}
        <Menu.Root>
          <Menu.Trigger className="icon-button" aria-label="Manage goals">
            <MoreHorizontal size={19} />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner side="bottom" align="end" sideOffset={4}>
              <Menu.Popup className="task-menu-popup">
                <Menu.Item className="task-menu-item" onClick={() => edit({ kind: 'objective' })}>
                  <Plus size={15} />
                  Add objective
                </Menu.Item>
                {objective && (
                  <>
                    <Menu.Item className="task-menu-item" onClick={() => edit({ kind: 'objective', objective })}>
                      <Pencil size={15} />
                      Edit objective
                    </Menu.Item>
                    <Menu.Item className="task-menu-item" onClick={() => edit({ kind: 'keyResult', objective })}>
                      <Plus size={15} />
                      Add key result
                    </Menu.Item>
                  </>
                )}
                {objective && keyResult && (
                  <Menu.Item
                    className="task-menu-item"
                    onClick={() => edit({ kind: 'keyResult', objective, keyResult })}
                  >
                    <Pencil size={15} />
                    Edit key result
                  </Menu.Item>
                )}
                <Menu.Separator className="task-menu-separator" />
                <Menu.Item className="task-menu-item" onClick={toggleArchived}>
                  {showArchived ? 'Hide archived goals' : 'Show archived goals'}
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
        <button className="icon-button" aria-label="Refresh Goals" disabled={refreshing} onClick={refresh}>
          <RefreshCw size={16} />
        </button>
      </div>
    </header>
  );
}

/** A result's ring: an outcome's share of confirmed milestones, or its kind's icon. */
function GoalRing({ summary }: { summary: KeyResultSummary }) {
  const outcome = summary.kind === 'outcome' && summary.milestoneCount > 0;
  const percent = outcome ? Math.round((summary.completedMilestoneCount / summary.milestoneCount) * 100) : 0;
  const Icon = summary.kind === 'routine' ? Repeat2 : summary.kind === 'exploration' ? Sparkles : Flag;
  return (
    <span className="goal-ring" aria-hidden="true">
      <svg className="goal-ring-track-svg" viewBox="0 0 30 30">
        <circle className="goal-ring-track" cx="15" cy="15" r="13.75" />
        {outcome && (
          <circle
            className="goal-ring-value"
            cx="15"
            cy="15"
            r="13.75"
            pathLength={100}
            strokeDasharray={`${percent} 100`}
          />
        )}
      </svg>
      {outcome ? <b>{percent}</b> : <Icon size={12} strokeWidth={2.4} />}
    </span>
  );
}

// ui: goals/results
/** The objective's key results as cards, each with its ring; the chosen one is outlined. */
function ResultCards({ results, chosenId }: { results: KeyResultSummary[]; chosenId: string }) {
  return (
    <div className="goal-results" role="group" aria-label="Key results">
      {results.map((result) => (
        <button
          key={result.id}
          type="button"
          className="goal-result-card"
          aria-pressed={result.id === chosenId}
          onClick={() => showGoal(result.id)}
        >
          <GoalRing summary={result} />
          <span className="goal-result-title">{result.title}</span>
          {(result.archived || result.objectiveArchived) && <span className="goal-archived">Archived</span>}
        </button>
      ))}
    </div>
  );
}

/** The year's objectives as tabs, the objective's results to choose from, and the empty states. */
function GoalChooser({
  view,
  selectedGoal,
  goalError,
  chooseObjective,
  edit,
}: {
  view: ReturnType<typeof visibleGoals>;
  selectedGoal: KeyResult | undefined;
  goalError: string;
  chooseObjective: (objective: Objective) => void;
  edit: (editor: EditorState) => void;
}) {
  const { objectives, objective, results, chosenId } = view;
  return (
    <>
      {objectives.length > 0 && (
        <div className="goal-objective-tabs" role="tablist" aria-label="Annual objectives">
          {objectives.map((item) => (
            <button
              role="tab"
              aria-selected={objective?.id === item.id}
              key={item.id}
              className={objective?.id === item.id ? 'is-active' : ''}
              onClick={() => chooseObjective(item)}
            >
              {item.title}
              {item.archived && <span className="goal-archived">Archived</span>}
            </button>
          ))}
        </div>
      )}
      {objective && results.length > 0 && <ResultCards results={results} chosenId={chosenId} />}
      {(!objectives.length || (!chosenId && !results.length)) && (
        <div className="empty-state">
          <Target size={30} />
          <h2>{!objectives.length ? 'No goals for this year' : 'No key results yet'}</h2>
          <p>
            {!objectives.length
              ? 'Add an annual objective, then the results you want to work toward.'
              : 'Add a result, routine or exploration under this objective.'}
          </p>
          <button
            className="primary-button"
            onClick={() => edit({ kind: objective ? 'keyResult' : 'objective', objective })}
          >
            <Plus size={15} />
            {objective ? 'Add key result' : 'Add objective'}
          </button>
        </div>
      )}
      {chosenId && !selectedGoal && !goalError && (
        <p className="loading-state" role="status">
          Loading key result…
        </p>
      )}
    </>
  );
}

/** The chosen result's focus line, then its definition and progress beside the tasks moving it this week. */
function GoalDetail({
  goal,
  objectiveTitle,
  timeZone,
  saving,
  onUpdate,
  editFocus,
  editResult,
  progress,
  related,
}: {
  goal: KeyResult;
  objectiveTitle: string | undefined;
  timeZone: string;
  saving: boolean;
  onUpdate: (values: MessageInitShape<typeof KeyResultSchema>, paths: string[]) => Promise<void>;
  editFocus: () => void;
  editResult: () => void;
  progress: ReactNode;
  related: ReactNode;
}) {
  return (
    <>
      <div className={`goal-current-focus ${goal.focusText ? 'has-focus' : ''}`}>
        <span className="goal-focus-period">{goal.focusStartMonth ? focusPeriod(goal) : 'Current focus'}</span>
        <strong>{goal.focusText || 'No focus period set'}</strong>
        <button className="secondary-button" onClick={editFocus}>
          <Pencil size={14} />
          {goal.focusText ? 'Adjust focus' : 'Set focus'}
        </button>
      </div>
      <div className="goal-columns">
        <GoalDefinition
          goal={goal}
          objectiveTitle={objectiveTitle}
          timeZone={timeZone}
          saving={saving}
          onUpdate={onUpdate}
          onEdit={editResult}
        >
          {progress}
        </GoalDefinition>
        <div>{related}</div>
      </div>
    </>
  );
}

interface GoalsPageProps {
  selectedId: string;
  refreshRevision: number;
  onOpenTask: (id: string) => void;
  onCreateTask: (keyResultId: string, keyResultTitle: string) => void;
  onCompleteTask: (task: Task) => Promise<string | undefined>;
}

/** The page's state, reads and writes: the year, objective and archive toggle, the editors and the result's saves. */
function useGoalsPage(selectedId: string) {
  const [year, setYear] = useState(0);
  const [objectiveId, setObjectiveId] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [editor, setEditor] = useState<EditorState>();
  const [focusEditor, setFocusEditor] = useState(false);
  const [saving, setSaving] = useState(false);
  const [relatedRefreshRevision, setRelatedRefreshRevision] = useState(0);
  const resultRequest = useRef<{ proof: string; requestId: string } | undefined>(undefined);
  const { catalog, catalogRead, plan, planRead } = useGoalReads(year);
  const view = visibleGoals(catalog, { year, selectedId, objectiveId, showArchived });
  const { visibleCatalog, objective, chosenId } = view;
  const result = useResultReads(chosenId);
  const { goal, readGoal, readProgress } = result;
  const selectedGoal = goal?.id === chosenId ? goal : undefined;
  const goalError = result.goalRead.error;
  useFollowYear({ selectedId, goal, catalog, setYear });
  async function goalSaved(saved: Objective | KeyResult) {
    clearGoalCatalogCache();
    if ('objectiveId' in saved) {
      result.goalRead.drop();
      result.setGoal(saved);
      showGoal(saved.id);
    } else {
      setObjectiveId(saved.id);
      if (saved.id !== objective?.id) showGoal();
    }
    await catalogRead.run();
  }
  async function updateResult(values: MessageInitShape<typeof KeyResultSchema>, paths: string[]) {
    if (!selectedGoal) return;
    setSaving(true);
    result.goalRead.setError('');
    try {
      const proof = JSON.stringify([selectedGoal.name, selectedGoal.etag, paths, values], (_, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
      );
      if (resultRequest.current?.proof !== proof) resultRequest.current = { proof, requestId: crypto.randomUUID() };
      const saved = await api.updateKeyResult({
        keyResult: { name: selectedGoal.name, ...values },
        updateMask: { paths },
        etag: selectedGoal.etag,
        requestId: resultRequest.current.requestId,
      });
      await goalSaved(saved);
    } catch (reason) {
      result.goalRead.setError(await refusal(selectedGoal, reason));
    } finally {
      setSaving(false);
    }
  }
  /** What to say of a refused change. A goal changed elsewhere is read again, so that the next change goes over it. */
  async function refusal({ name }: KeyResult, reason: unknown) {
    if (!changedElsewhere(reason)) return describeError(reason);
    try {
      const latest = await api.getKeyResult({ name });
      result.setGoal((shown) => (shown?.id === latest.id ? latest : shown));
      return describeError(new ReadAgain());
    } catch (failure) {
      return describeError(failure);
    }
  }
  function chooseObjective(next: Objective) {
    setObjectiveId(next.id);
    const first = visibleCatalog?.keyResults.find(
      (item) => item.objectiveId === next.id && (showArchived || !item.archived),
    );
    showGoal(first?.id);
  }
  function changeYear(next: number) {
    setYear(next);
    setObjectiveId('');
    showGoal();
  }
  async function refresh() {
    clearGoalCatalogCache();
    setRelatedRefreshRevision((revision) => revision + 1);
    await Promise.all([catalogRead.run(), readGoal(), readProgress(), planRead.run()]);
  }
  return {
    year,
    showArchived,
    setShowArchived,
    editor,
    setEditor,
    focusEditor,
    setFocusEditor,
    saving,
    relatedRefreshRevision,
    catalog,
    catalogRead,
    plan,
    planRead,
    view,
    result,
    selectedGoal,
    goalError,
    goalSaved,
    updateResult,
    chooseObjective,
    changeYear,
    refresh,
  };
}

// feature: goals.view
export default function GoalsPage({
  selectedId,
  refreshRevision,
  onOpenTask,
  onCreateTask,
  onCompleteTask,
}: GoalsPageProps) {
  const page = useGoalsPage(selectedId);
  const seen = useRef(refreshRevision);
  const refresh = useEffectEvent(() => void page.refresh());
  useEffect(() => {
    if (seen.current === refreshRevision) return;
    seen.current = refreshRevision;
    refresh();
  }, [refreshRevision]);
  const { year, showArchived, editor, setEditor, focusEditor, setFocusEditor, catalog, catalogRead, plan, planRead } =
    page;
  const { view, result, selectedGoal, goalError, goalSaved } = page;
  const { visibleCatalog, objective } = view;
  const { progress, progressPage, progressRead, readGoal, readProgress } = result;
  const displayedYear = year || catalog?.year;
  return (
    <section className="goals-page">
      <GoalsHeader
        displayedYear={displayedYear}
        changeYear={page.changeYear}
        refreshing={catalogRead.loading}
        refresh={() => void page.refresh()}
        objective={objective}
        keyResult={selectedGoal}
        showArchived={showArchived}
        toggleArchived={() => page.setShowArchived((current) => !current)}
        edit={setEditor}
      />
      <RetryError error={catalogRead.error} retry={() => void catalogRead.run()} />
      {!visibleCatalog && catalogRead.loading && (
        <p className="loading-state" role="status">
          Loading Goals…
        </p>
      )}
      {visibleCatalog && (
        <GoalChooser
          view={view}
          selectedGoal={selectedGoal}
          goalError={goalError}
          chooseObjective={page.chooseObjective}
          edit={setEditor}
        />
      )}
      <RetryError error={goalError} retry={() => void readGoal()} />
      {selectedGoal && visibleCatalog && (
        <GoalDetail
          goal={selectedGoal}
          objectiveTitle={objective?.title}
          timeZone={visibleCatalog.timeZone}
          saving={page.saving}
          onUpdate={page.updateResult}
          editFocus={() => setFocusEditor(true)}
          editResult={() => setEditor({ kind: 'keyResult', objective, keyResult: selectedGoal })}
          progress={
            <>
              <RetryError error={progressRead.error} retry={() => void readProgress()} />
              <GoalProgress
                key={selectedGoal.id}
                keyResultId={selectedGoal.id}
                entries={progress}
                nextPage={progressPage}
                loading={progressRead.loading}
                timeZone={visibleCatalog.timeZone}
                onMore={() => void readProgress(progressPage)}
                onChanged={async () => {
                  clearGoalCatalogCache();
                  await readProgress();
                }}
              />
            </>
          }
          related={
            <>
              <RetryError error={planRead.error} retry={() => void planRead.run()} />
              <GoalRelatedTasks
                key={selectedGoal.id}
                keyResultId={selectedGoal.id}
                keyResultTitle={selectedGoal.title}
                plan={plan}
                refreshRevision={page.relatedRefreshRevision}
                onOpenTask={onOpenTask}
                onCreateTask={onCreateTask}
                onCompleteTask={onCompleteTask}
              />
            </>
          }
        />
      )}
      {editor && (
        <GoalEditor
          {...editor}
          year={displayedYear ?? new Date().getFullYear()}
          objectives={visibleCatalog?.objectives ?? []}
          onClose={() => setEditor(undefined)}
          onSaved={goalSaved}
        />
      )}
      {focusEditor && selectedGoal && (
        <GoalFocusEditor keyResult={selectedGoal} onClose={() => setFocusEditor(false)} onSaved={goalSaved} />
      )}
    </section>
  );
}
