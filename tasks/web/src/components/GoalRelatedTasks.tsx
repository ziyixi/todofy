import { useEffect, useRef, useState } from 'react';
import { CalendarDays, Check, ChevronDown, Circle, ListPlus, MoreHorizontal, Plus } from 'lucide-react';
import { DEFAULT_STEP_MINUTES, planningWeekStart } from '@ziyixi/planning-ui/domain';
import { Button, Tag } from '@ziyixi/ui-kit';
import type { Plan } from '@ziyixi/proto/tasks/ui/v1/plan_pb';
import { api, describeError, type Task } from '../api';
import { takesSteps } from '../task-planning';
import { minutesLabel } from '../ui-spec';
import { useLatestRead } from '../useLatestRead';

type Completion = (task: Task) => Promise<string | undefined>;

// feature: goals.related-tasks
export function GoalRelatedTasks({
  keyResultId,
  keyResultTitle,
  plan,
  refreshRevision,
  onOpenTask,
  onCreateTask,
  onCompleteTask,
}: {
  keyResultId: string;
  keyResultTitle: string;
  plan?: Plan;
  refreshRevision: number;
  onOpenTask: (id: string) => void;
  onCreateTask: (keyResultId: string, keyResultTitle: string) => void;
  onCompleteTask: Completion;
}) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [nextPage, setNextPage] = useState('');
  const {
    loading,
    error,
    run: read,
  } = useLatestRead({
    deps: [keyResultId, refreshRevision],
    read: (pageToken) => api.listTasks({ view: 'all', keyResultId, pageSize: 30, pageToken, includeCompleted: true }),
    settle: (listed, pageToken) => {
      setTasks((current) =>
        pageToken
          ? [...current, ...listed.tasks.filter((task) => !current.some((value) => value.id === task.id))]
          : listed.tasks,
      );
      setNextPage(listed.nextPageToken);
    },
  });
  return (
    <aside className="goal-related" aria-labelledby="goal-week-heading">
      <WeekBets plan={plan} keyResultId={keyResultId} keyResultTitle={keyResultTitle} />
      <section className="goal-related-list" aria-labelledby="goal-tasks-heading">
        <div className="goal-section-heading">
          <h3 id="goal-tasks-heading">
            Tasks supporting this goal
            {tasks.length > 0 && (
              <>
                {' '}
                <span className="goal-task-count">{tasks.length}</span>
              </>
            )}
          </h3>
          {/* feature: goals.related-tasks.add */}
          {/* ui: goals/support.add */}
          <button
            className="icon-button"
            aria-label="Add task for this goal"
            title="Add task for this goal"
            onClick={() => onCreateTask(keyResultId, keyResultTitle)}
          >
            <Plus size={16} />
          </button>
        </div>
        {error && (
          <p className="error-message" role="alert">
            {error}
            <button className="text-button" onClick={() => void read()}>
              Retry
            </button>
          </p>
        )}
        {loading && !tasks.length && (
          <p className="goal-muted" role="status">
            Loading tasks…
          </p>
        )}
        {!loading && !tasks.length && !error && <p className="goal-muted goal-no-tasks">No linked tasks yet.</p>}
        {tasks.map((task) => (
          <RelatedTask
            key={task.id}
            task={task}
            refreshRevision={refreshRevision}
            onOpenTask={onOpenTask}
            onCompleteTask={onCompleteTask}
          />
        ))}
        {nextPage && (
          <button className="text-button" disabled={loading} onClick={() => void read(nextPage)}>
            {loading ? 'Loading…' : 'More tasks'}
          </button>
        )}
      </section>
      <a className="goal-plan-link" href="#/plan">
        <CalendarDays size={17} />
        Arrange in Plan
      </a>
      <p className="goal-footnote">Everyday tasks can stay unlinked.</p>
    </aside>
  );
}

// feature: goals.related-tasks.complete
function TaskCompletion({ task, onComplete }: { task: Task; onComplete: Completion }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className={`complete-button priority-${task.priority}`}
      disabled={busy}
      aria-label={`${task.completed ? 'Reopen' : 'Complete'} ${task.title}`}
      onClick={() => {
        setBusy(true);
        void onComplete(task).finally(() => setBusy(false));
      }}
    >
      {task.completed ? <Check size={13} /> : <Circle size={20} />}
    </button>
  );
}

function RelatedTask({
  task,
  refreshRevision,
  onOpenTask,
  onCompleteTask,
}: {
  task: Task;
  refreshRevision: number;
  onOpenTask: (id: string) => void;
  onCompleteTask: Completion;
}) {
  const [expanded, setExpanded] = useState(false);
  const [adding, setAdding] = useState(false);
  const [steps, setSteps] = useState<Task[]>();
  const [nextPage, setNextPage] = useState('');
  const {
    loading,
    error,
    run: readSteps,
  } = useLatestRead({
    deps: [task.id, refreshRevision],
    enabled: expanded,
    read: (pageToken) => api.listTasks({ parentId: task.id, pageSize: 30, pageToken, includeCompleted: true }),
    settle: (listed, pageToken) => {
      const children = listed.tasks.filter((value) => value.kind === 'step');
      setSteps((current) => (pageToken ? [...(current ?? []), ...children] : children));
      setNextPage(listed.nextPageToken);
    },
  });
  // ui: goals/support
  // The Review lane's stage, as the Mac labels it: a task scheduled or due within the week reads This week too.
  const stage = task.boardStage === 'committed' ? 'Committed' : task.boardStage === 'weekly' ? 'This week' : '';
  // A task done in steps takes new ones here; a Standalone or Quick one is one action of its own (takesSteps).
  const stepsOpen = !task.completed && takesSteps(task.planningFlags);
  return (
    <div className={`goal-task ${task.completed ? 'is-completed' : ''}`}>
      <div className="goal-task-row">
        <TaskCompletion task={task} onComplete={onCompleteTask} />
        <button className="goal-task-title" onClick={() => onOpenTask(task.id)}>
          {task.title}
        </button>
        {stage && <Tag tone={task.boardStage === 'committed' ? 'accent' : 'outline'}>{stage}</Tag>}
        {stepsOpen && (
          // ui: goals/support.add-step
          <button
            className={`icon-button goal-add-step ${adding ? 'is-open' : ''}`}
            aria-label={`Add step to ${task.title}`}
            title="Add step"
            onClick={() => {
              setExpanded(true);
              setAdding(true);
            }}
          >
            <ListPlus size={16} />
          </button>
        )}
        <button className="icon-button" aria-label={`Open ${task.title}`} onClick={() => onOpenTask(task.id)}>
          <MoreHorizontal size={16} />
        </button>
      </div>
      {(task.childCount > 0 || adding || Boolean(steps?.length)) && (
        <button
          className="text-button goal-steps-toggle"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((current) => !current);
            if (expanded) setAdding(false);
          }}
        >
          <ChevronDown size={14} className={expanded ? 'is-expanded' : ''} />
          Steps{expanded && <span> · inherit this goal</span>}
        </button>
      )}
      {expanded && (
        <StepList
          task={task}
          steps={steps}
          loading={loading}
          error={error}
          more={nextPage ? () => void readSteps(nextPage) : undefined}
          adding={adding}
          onOpenTask={onOpenTask}
          onCompleteTask={onCompleteTask}
          onAdded={(step) => setSteps((current) => [...(current ?? []), step])}
          onClose={() => setAdding(false)}
        />
      )}
    </div>
  );
}

/** A supporting task's Steps: each one done or opened here, more on request, and the field that adds the next. */
function StepList({
  task,
  steps,
  loading,
  error,
  more,
  adding,
  onOpenTask,
  onCompleteTask,
  onAdded,
  onClose,
}: {
  task: Task;
  steps?: Task[];
  loading: boolean;
  error: string;
  more?: () => void;
  adding: boolean;
  onOpenTask: (id: string) => void;
  onCompleteTask: Completion;
  onAdded: (step: Task) => void;
  onClose: () => void;
}) {
  return (
    <div className="goal-steps">
      {loading && !steps && (
        <p className="goal-muted" role="status">
          Loading steps…
        </p>
      )}
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      {steps?.map((step) => (
        <div className={`goal-step ${step.completed ? 'is-completed' : ''}`} key={step.id}>
          <TaskCompletion task={step} onComplete={onCompleteTask} />
          <button className="goal-task-title" onClick={() => onOpenTask(step.id)}>
            {step.title}
          </button>
          <span className="goal-step-estimate">
            {step.durationMinutes ? minutesLabel(step.durationMinutes) : 'No estimate'}
          </span>
        </div>
      ))}
      {steps?.length === 0 && !loading && !adding && (
        <p className="goal-muted">No Steps. Open the task to see its Subtasks.</p>
      )}
      {more && (
        <button className="text-button" disabled={loading} onClick={more}>
          More children
        </button>
      )}
      {adding && <StepComposer task={task} onAdded={onAdded} onClose={onClose} />}
    </div>
  );
}

// feature: goals.related-tasks.add
/**
 * A new step of a supporting task, with the planning default estimate; it inherits the task's goal. Return adds and
 * keeps the field open for the next one; Escape or Cancel closes it.
 */
function StepComposer({ task, onAdded, onClose }: { task: Task; onAdded: (step: Task) => void; onClose: () => void }) {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(crypto.randomUUID());
  const input = useRef<HTMLInputElement>(null);
  // The field takes focus as it opens, as autoFocus would.
  useEffect(() => input.current?.focus(), []);
  async function add() {
    const name = title.trim();
    if (!name || busy) return;
    setBusy(true);
    setError('');
    try {
      const step = await api.createTask({
        requestId: requestId.current,
        taskId: requestId.current,
        task: {
          title: name,
          parentId: task.id,
          projectId: task.projectId,
          sectionId: task.sectionId,
          priority: 4,
          kind: 'step',
          durationMinutes: DEFAULT_STEP_MINUTES,
        },
      });
      requestId.current = crypto.randomUUID();
      setTitle('');
      onAdded(step);
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="goal-step-composer">
      <input
        ref={input}
        aria-label={`New step of ${task.title}`}
        placeholder="Add an executable step"
        value={title}
        disabled={busy}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            void add();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          }
        }}
      />
      <Button size="s" kind="primary" disabled={busy || !title.trim()} onClick={() => void add()}>
        Add
      </Button>
      <Button size="s" kind="quiet" onClick={onClose}>
        Cancel
      </Button>
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** This week's Bets linked to the result, under the week they belong to. */
function WeekBets({ plan, keyResultId, keyResultTitle }: { plan?: Plan; keyResultId: string; keyResultTitle: string }) {
  const bets = plan?.weeklyBets.filter(
    (bet) => bet.weekStart === plan.weekStart && bet.keyResultId === keyResultId && bet.text.trim(),
  );
  return (
    <section className="goal-week">
      <h2 id="goal-week-heading">Moving this forward this week</h2>
      {plan && (
        <p className="goal-muted">
          Week of{' '}
          {new Intl.DateTimeFormat('en-US', {
            month: 'short',
            day: 'numeric',
            timeZone: 'UTC',
          }).format(new Date(`${planningWeekStart(plan.weekStart)}T12:00:00Z`))}
        </p>
      )}
      {bets?.length ? (
        bets.map((bet) => (
          <div className="goal-bet" key={bet.name}>
            <p className="goal-bet-label">Weekly Bet · {bet.area === 'work' ? 'Work' : 'Personal'}</p>
            <h3>{bet.text}</h3>
            <span className="goal-link-badge">{keyResultTitle}</span>
          </div>
        ))
      ) : (
        <p className="goal-muted goal-no-bet">No weekly Bet linked to this result. Choose one in Plan.</p>
      )}
    </section>
  );
}
