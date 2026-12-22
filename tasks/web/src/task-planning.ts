import type { Task } from './api';

export const TASK_OPTIONS = [
  ['singleAction', 'task', 'Standalone action'],
  ['quick', 'quick', 'Quick action'],
  ['active', 'active', 'In progress'],
  ['waiting', 'waiting', 'Waiting'],
  ['onHold', 'onhold', 'On hold'],
  ['routine', 'routine', 'Routine'],
  ['parked', 'parked', 'Parked'],
] as const;
export type TaskOption = (typeof TASK_OPTIONS)[number][0];
export interface PlanningDraft extends Record<TaskOption, boolean> {
  stage: string;
  area: string;
  leadDays: number;
}
/** A task's planning facts as the dialog edits them; a new task has none. */
export function planningDraft(task?: Task): PlanningDraft {
  const flags = new Set(task?.planningFlags || []);
  if (flags.has('quick')) flags.add('task');
  return {
    stage: task?.stage || 'none',
    area: task?.area || 'unassigned',
    leadDays: task?.leadDays || 0,
    ...(Object.fromEntries(TASK_OPTIONS.map(([field, flag]) => [field, flags.has(flag)])) as Record<
      TaskOption,
      boolean
    >),
  };
}
/**
 * The planning paths a dialog save adds to its one UpdateTask, with their values: only what the owner changed, so
 * that a Saturday area edit never keeps a commitment for next week.
 */
export function planningChanges(
  draft: PlanningDraft,
  base: PlanningDraft,
): {
  paths: string[];
  values: Pick<Task, 'stage' | 'area' | 'leadDays' | 'planningFlags'>;
} {
  const paths: string[] = [];
  if (draft.stage !== base.stage) paths.push('stage');
  if (draft.area !== base.area) paths.push('area');
  if (draft.leadDays !== base.leadDays) paths.push('lead_days');
  if (TASK_OPTIONS.some(([field]) => draft[field] !== base[field])) paths.push('planning_flags');
  return {
    paths,
    values: {
      stage: draft.stage,
      area: draft.area,
      leadDays: draft.leadDays,
      planningFlags: TASK_OPTIONS.flatMap(([field, flag]) => (draft[field] ? [flag] : [])),
    },
  };
}

/** Steps, Standalone or Quick. */
export type ExecutionMode = 'steps' | 'standalone' | 'quick';
/**
 * The draft after details choose an execution mode: Quick clears the stage, since a Quick action goes straight to a day
 * and is never planned by stage; leaving Quick brings back the stage the task was saved with (`base`), unless it was
 * saved as Quick. The Mac app's PlanningDraft.choose does the same (tasks/parity/fixtures/execution.json).
 */
export function chooseExecution(
  draft: PlanningDraft,
  mode: ExecutionMode,
  base: Pick<PlanningDraft, 'stage' | 'quick'>,
): PlanningDraft {
  const next = { ...draft, singleAction: mode !== 'steps', quick: mode === 'quick' };
  if (mode === 'quick') return { ...next, stage: 'none' };
  if (next.stage === 'none' && !base.quick) return { ...next, stage: base.stage };
  return next;
}

/** The planning draft of the task (or a new one) made Standalone, and nothing else changed. */
export function standaloneDraft(task?: Task): PlanningDraft {
  const base = planningDraft(task);
  return chooseExecution(base, 'standalone', base);
}
/** The planning write that makes the task (or a new one) Standalone. */
export function standaloneChanges(task?: Task): ReturnType<typeof planningChanges> {
  return planningChanges(standaloneDraft(task), planningDraft(task));
}

/**
 * The Stage selector's shown value: Quick has no planning stage; otherwise a parked task shows Parked, and any other
 * shows its saved stage. Matches Mac's PlanningDraft.stageChoice (tasks/parity/fixtures/execution.json stageChoice).
 */
export function stageChoice(draft: Pick<PlanningDraft, 'stage' | 'parked' | 'quick'>): string {
  return draft.quick ? 'none' : draft.parked ? 'parked' : draft.stage;
}

/**
 * The draft after the Stage selector chooses a value: Parked sets parked and clears stage and active; Not planned
 * clears stage and parked; a stage clears parked and waiting. Matches Mac's PlanningDraft.chooseStage.
 */
export function chooseStage(draft: PlanningDraft, choice: string): PlanningDraft {
  if (choice === 'parked') return { ...draft, stage: 'none', parked: true, active: false };
  if (choice === 'none') return { ...draft, stage: 'none', parked: false };
  return { ...draft, stage: choice, parked: false, waiting: false };
}

/**
 * Whether a task takes new steps: a Standalone or Quick task is one action of its own, so neither Plan's Next steps nor
 * the details offer Add step for it (subtasks stay). The Mac app's PlanLogic.takesSteps answers the same
 * (tasks/parity/fixtures/execution.json takesSteps).
 */
export function takesSteps(flags: readonly string[]): boolean {
  return !flags.includes('task') && !flags.includes('quick');
}
/**
 * Whether the task is one action to do: a step, a Standalone or a Quick task. It goes into a day itself and keeps a
 * time (PlanLogic.isSchedulable on the Mac).
 */
export function isSchedulable(task: Pick<Task, 'kind' | 'planningFlags'>): boolean {
  return task.kind === 'step' || !takesSteps(task.planningFlags);
}
