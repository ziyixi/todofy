import { useState } from 'react';
import { chooseExecution, chooseStage, planningDraft, type ExecutionMode, type PlanningDraft } from './task-planning';
import type { Task } from './api';

/**
 * The dialog's planning draft, from the task as GetTask answered it; it is saved with the task. Choosing a stage
 * takes the task out of Parked and Waiting, which Plan would otherwise keep it in or hide it for; choosing Not planned
 * clears Parked as well, and choosing Parked clears the stage and Active. Choosing Quick clears the stage
 * (chooseExecution). `kept` is a new task's planning from when its dialog was closed.
 */
export function useTaskPlanning(task?: Task, kept?: PlanningDraft) {
  const [draft, setDraft] = useState<PlanningDraft>(() => kept ?? planningDraft(task));
  function patch<K extends keyof PlanningDraft>(field: K, value: PlanningDraft[K]) {
    setDraft((current) => {
      if (field === 'stage') return chooseStage(current, value as string);
      if (field === 'parked' && value === true) return chooseStage(current, 'parked');
      return {
        ...current,
        [field]: value,
        ...(field === 'quick' && value === true ? { singleAction: true } : {}),
        ...(field === 'active' && value === true ? { parked: false, waiting: false } : {}),
      };
    });
  }
  /** `saved`: the task as last saved, whose stage leaving Quick brings back. */
  function setExecution(mode: ExecutionMode, saved?: Task) {
    setDraft((current) => chooseExecution(current, mode, planningDraft(saved ?? task)));
  }
  return { draft, setDraft, patch, setExecution };
}
