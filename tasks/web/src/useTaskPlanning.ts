import { useState } from 'react';
import { chooseExecution, planningDraft, type ExecutionMode, type PlanningDraft } from './task-planning';
import type { Task } from './api';

/**
 * The dialog's planning draft, from the task as GetTask answered it; it is saved with the task. Choosing a stage
 * takes the task out of Parked and Waiting, which Plan would otherwise keep it in or hide it for. Choosing Quick
 * clears the stage (chooseExecution).
 */
export function useTaskPlanning(task?: Task) {
  const [draft, setDraft] = useState<PlanningDraft>(() => planningDraft(task));
  function patch<K extends keyof PlanningDraft>(field: K, value: PlanningDraft[K]) {
    setDraft((current) => ({
      ...current,
      [field]: value,
      ...(field === 'quick' && value === true ? { singleAction: true } : {}),
      ...((field === 'stage' && value !== 'none') || (field === 'active' && value === true)
        ? { parked: false, waiting: false }
        : {}),
      ...(field === 'parked' && value === true ? { stage: 'none', active: false } : {}),
    }));
  }
  /** `saved`: the task as last saved, whose stage leaving Quick brings back. */
  function setExecution(mode: ExecutionMode, saved?: Task) {
    setDraft((current) => chooseExecution(current, mode, planningDraft(saved ?? task)));
  }
  return { draft, setDraft, patch, setExecution };
}
