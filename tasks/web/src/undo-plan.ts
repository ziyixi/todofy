/**
 * Shared batch targeting and Undo planning rules (parity fixture `tasks/parity/fixtures/undo-plan.json`,
 * exported by `contracts/task-lifecycle-v2/TaskLifecycle.lean` and matched by Mac `TasksKit/UndoPlan.swift`).
 */

export type BatchAction = 'complete' | 'move' | 'date' | 'deadline' | 'priority' | 'label' | 'duplicate' | 'delete';
export type SingleUndoAction = 'edit' | 'complete' | 'delete' | 'reopen';
export type UndoCallKind = 'reopen_task' | 'undelete_task' | 'delete_task' | 'update_task';

export interface UndoCall {
  call: UndoCallKind;
  paths: string[];
}

export interface BatchUndoStep extends UndoCall {
  task: string;
}

const SUBTREE_ACTIONS: ReadonlySet<BatchAction> = new Set(['complete', 'move', 'duplicate', 'delete']);
const KEEP_SELECTION_ACTIONS: ReadonlySet<BatchAction> = new Set(['deadline', 'priority', 'label']);

/** Determine eligibility before collapsing a selection to its topmost roots. */
export function batchEligible(action: BatchAction, completed: boolean | undefined): boolean {
  return completed !== undefined && (action !== 'complete' || !completed);
}

/** Actions that write or copy a task together with its descendants: only topmost selected ancestors are sent. */
export function isSubtreeBatchAction(action: BatchAction): boolean {
  return SUBTREE_ACTIONS.has(action);
}

/** Actions that leave the selection active after running. */
export function batchKeepsSelection(action: BatchAction): boolean {
  return KEEP_SELECTION_ACTIONS.has(action);
}

/** Clearing a deadline also clears its start-ahead days, so restoring `deadline` brings `lead_days` back too. */
export function restoreMaskPaths(paths: readonly string[]): string[] {
  return paths.includes('deadline') && !paths.includes('lead_days') ? [...paths, 'lead_days'] : [...paths];
}

/** The fields restored when undoing a recurring task's completion (which moved dates instead of closing). */
export const COMPLETION_UNDO_PATHS = restoreMaskPaths(['due_date', 'due_datetime', 'due_timezone', 'deadline']);

/** Reverses a single completion: reopens a closed task, or restores dates on a recurring one. */
export function completionUndoCall(resultCompleted: boolean): UndoCall {
  return resultCompleted ? { call: 'reopen_task', paths: [] } : { call: 'update_task', paths: COMPLETION_UNDO_PATHS };
}

/** The Undo call for one single-task action, or null when the action offers no Undo. */
export function singleUndoCall(
  action: SingleUndoAction,
  options: { paths?: readonly string[]; resultCompleted?: boolean } = {},
): UndoCall | null {
  switch (action) {
    case 'edit':
      return { call: 'update_task', paths: restoreMaskPaths(options.paths ?? []) };
    case 'complete':
      return completionUndoCall(options.resultCompleted ?? false);
    case 'delete':
      return { call: 'undelete_task', paths: [] };
    case 'reopen':
      return null;
  }
}

/** The Undo call for one target written by a batch action. */
export function batchUndoCall(
  action: BatchAction,
  options: { clearDate?: boolean; recurring?: boolean } = {},
): UndoCall {
  switch (action) {
    case 'complete':
      return completionUndoCall(!(options.recurring ?? false));
    case 'delete':
      return { call: 'undelete_task', paths: [] };
    case 'move':
      return { call: 'update_task', paths: restoreMaskPaths(['project_id', 'section_id', 'parent_id']) };
    case 'priority':
      return { call: 'update_task', paths: restoreMaskPaths(['priority']) };
    case 'deadline':
      return { call: 'update_task', paths: restoreMaskPaths(['deadline']) };
    case 'duplicate':
      return { call: 'delete_task', paths: [] };
    case 'label':
      return { call: 'update_task', paths: restoreMaskPaths(['label_ids']) };
    case 'date': {
      const base = ['due_date', 'due_datetime', 'due_timezone'];
      return { call: 'update_task', paths: restoreMaskPaths(options.clearDate ? [...base, 'recurrence'] : base) };
    }
  }
}

/**
 * Deduplicates `selectedIds` to the roots a batch writes (in selection order), mapping each written root to all
 * selected IDs it covers. When `subtree` is false, each selected task covers only itself.
 */
export function coveringRoots(
  selectedIds: readonly string[],
  parentOf: (id: string) => string | undefined,
  subtree: boolean,
): { targets: string[]; covered: Map<string, string[]> } {
  const selected = new Set(selectedIds);
  const covered = new Map<string, string[]>();
  for (const id of selectedIds) {
    let root = id;
    let parent = subtree && selectedIds.length > 1 ? parentOf(id) : undefined;
    for (let depth = 0; parent && depth < 32; depth++) {
      if (selected.has(parent)) root = parent;
      parent = parentOf(parent);
    }
    covered.set(root, [...(covered.get(root) ?? []), id]);
  }
  const targets = selectedIds.filter((id) => covered.has(id));
  return { targets, covered };
}

/** Full batch targeting and newest-first Undo plan for parity testing and batch orchestration. */
export function planBatchUndo(params: {
  selectedIds: readonly string[];
  parentOf: (id: string) => string | undefined;
  action: BatchAction;
  clearDate?: boolean;
  stopAfter?: number | null;
  skipped?: ReadonlySet<string>;
  recurring?: ReadonlySet<string>;
  gone?: ReadonlySet<string>;
  completed?: ReadonlySet<string>;
}): {
  targets: string[];
  covered: Map<string, string[]>;
  keepsSelection: boolean;
  undo: BatchUndoStep[];
} {
  const ready = params.selectedIds.filter((id) =>
    batchEligible(params.action, params.gone?.has(id) ? undefined : (params.completed?.has(id) ?? false)),
  );
  const { targets, covered } = coveringRoots(ready, params.parentOf, isSubtreeBatchAction(params.action));
  const ran = params.stopAfter == null ? targets : targets.slice(0, params.stopAfter);
  const applied = ran.filter((id) => !(params.skipped?.has(id) ?? false));
  const undo = applied.toReversed().map((task) => ({
    task,
    ...batchUndoCall(params.action, {
      clearDate: params.clearDate,
      recurring: params.recurring?.has(task) ?? false,
    }),
  }));
  return { targets, covered, keepsSelection: batchKeepsSelection(params.action), undo };
}
