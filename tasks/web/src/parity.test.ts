import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  AWAY_AFTER_MS,
  BEAT_MS,
  IDLE_START,
  awayMinutes,
  idleStep,
  type IdleCommand,
  type IdleEvent,
  type Phase,
} from '@ziyixi/planning-ui/idle-pause';
import { addDays } from '@ziyixi/planning-ui/domain';
import { resetWords } from '@ziyixi/planning-ui/i18n';
import type { DayQueue, PlanningTask } from '@ziyixi/planning-ui/model';
import { readableDate } from '@ziyixi/planning-ui/PlanningCalendar';
import { outcomeStepsLine } from '@ziyixi/planning-ui/planning-outcomes';
import { blockedBy, boardLanes } from '@ziyixi/planning-ui/review-lanes';
import { ringProgress } from '@ziyixi/planning-ui/StatusMarks';
import { goalsLine, quickTasks, quickTray } from '@ziyixi/planning-ui/weekly-review';
import { laidMilestones } from './goal-milestones';
import { pastedTitles, PASTE_MAX } from './pasted-tasks';
import {
  chooseExecution,
  chooseStage,
  planningDraft,
  stageChoice,
  takesSteps,
  type ExecutionMode,
  type PlanningDraft,
} from './task-planning';
import {
  firstOccurrence,
  localSchedulePreview,
  nextOccurrencePreview,
  readRepeat,
  repeatLabel,
  writeRepeat,
  type LocalSchedulePreview,
  type RepeatOptions,
} from './recurrence-controls';
import {
  START_AHEAD_MAX_DAYS,
  openStartAhead,
  pickStartAheadUnit,
  startAheadAmount,
  typeStartAhead,
  type StartAhead,
  type StartAheadUnit,
} from './start-ahead';
import {
  batchKeepsSelection,
  isSubtreeBatchAction,
  planBatchUndo,
  singleUndoCall,
  type BatchAction,
  type SingleUndoAction,
  type UndoCall,
} from './undo-plan';

// The shared fixtures in tasks/parity/fixtures, which the Mac app's ParityFixtureTests runs too: a behaviour change
// on one side fails here or there until the other side matches.
function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(import.meta.dirname, '../../parity/fixtures', `${name}.json`), 'utf8')) as T;
}

interface Recurrence {
  read: { rule: string; date: string; expect: Omit<Partial<RepeatOptions>, 'preserved'> & { preserved?: boolean } }[];
  write: { rule: string; date: string; interval?: number; expect: string }[];
  label: { rule: string; expect: string }[];
  firstDate: { rule: string; from: string; expect: string }[];
  preview: { text: string; from: string; expect: LocalSchedulePreview | null }[];
  nextPreview: { rule: string; anchorDate: string; today: string; expect: string }[];
}

it('reads, writes, previews and names repeat rules as the fixtures say', () => {
  const cases = fixture<Recurrence>('recurrence');
  for (const { rule, date, expect: want } of cases.read) {
    const value = readRepeat(rule, date);
    const { preserved, ...fields } = want;
    expect(value, rule).toMatchObject(fields);
    if (preserved !== undefined) expect(Boolean(value.preserved), rule).toBe(preserved);
  }
  for (const { rule, date, interval, expect: want } of cases.write) {
    const value = readRepeat(rule, date);
    expect(writeRepeat(interval === undefined ? value : { ...value, interval }), rule).toBe(want);
  }
  for (const { rule, expect: want } of cases.label) expect(repeatLabel(rule), rule).toBe(want);
  for (const { rule, from, expect: want } of cases.firstDate)
    expect(firstOccurrence(rule, from), `${rule} from ${from}`).toBe(want);
  for (const { text, from, expect: want } of cases.preview)
    expect(localSchedulePreview(text, from) ?? null, `${text} from ${from}`).toEqual(want);
  for (const { rule, anchorDate, today, expect: want } of cases.nextPreview)
    expect(nextOccurrencePreview(rule, anchorDate, today), `${rule} @ ${anchorDate}/${today}`).toBe(want);
});

it("lays a kept form's milestones over the goal's as the fixtures say", () => {
  type Milestones = [id: string, title: string][];
  interface Case extends Record<'start' | 'typed' | 'now' | 'opened', Milestones> {
    name: string;
  }
  const drafts = (milestones: Milestones) => milestones.map(([id, title]) => ({ id, title }));
  for (const { name, start, typed, now, opened } of fixture<{ cases: Case[] }>('kept-milestones').cases)
    expect(laidMilestones(drafts(start), drafts(typed), drafts(now)), name).toEqual(drafts(opened));
});

it('splits pasted lines as the fixtures say', () => {
  const cases = fixture<{ max: number; cases: { text: string; expect: string[] }[] }>('pasted-tasks');
  expect(PASTE_MAX).toBe(cases.max);
  for (const { text, expect: want } of cases.cases) expect(pastedTitles(text)).toEqual(want);
});

type Seconds = Record<string, unknown>;
interface IdleCase {
  name: string;
  events: (Seconds & { type: IdleEvent['type'] })[];
  phase: Seconds;
  commands: Seconds[];
  awayMinutes?: number;
}

it('pauses when away as the fixtures say', () => {
  const file = fixture<{ t0: string; awayAfterSeconds: number; beatSeconds: number; cases: IdleCase[] }>('idle-pause');
  expect(AWAY_AFTER_MS).toBe(file.awayAfterSeconds * 1000);
  expect(BEAT_MS).toBe(file.beatSeconds * 1000);
  const t0 = Date.parse(file.t0);
  const times = new Set(['at', 'pausedAt', 'since', 'returnedAt']);
  // The fixture's seconds after t0 as the decision's epoch milliseconds, and back.
  const toMs = (value: Seconds): Seconds =>
    Object.fromEntries(
      Object.entries(value).map(([key, field]) => [
        key,
        times.has(key) && typeof field === 'number'
          ? t0 + field * 1000
          : field && typeof field === 'object'
            ? toMs(field as Seconds)
            : field,
      ]),
    );
  const toSeconds = (value: Phase | IdleCommand): Seconds =>
    Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, times.has(key) ? ((field as number) - t0) / 1000 : field]),
    );
  for (const item of file.cases) {
    let state = IDLE_START;
    const commands: IdleCommand[] = [];
    for (const event of item.events) {
      const [next, command] = idleStep(state, toMs(event) as unknown as IdleEvent);
      state = next;
      if (command) commands.push(command);
    }
    expect(toSeconds(state.phase), item.name).toEqual(item.phase);
    expect(commands.map(toSeconds), item.name).toEqual(item.commands);
    if (item.awayMinutes !== undefined && state.phase.name === 'asking')
      expect(awayMinutes(state.phase), item.name).toBe(item.awayMinutes);
  }
});

interface QuickFixture {
  today: string;
  tasks: {
    id: string;
    kind: string;
    flags: string[];
    due: string;
    deadline: string;
    leadDays: number;
    priority: number;
  }[];
  quick: string[];
  tray: { queued: string[]; steps: string[]; expect: string[] };
}

it("lists Plan's Quick tasks as the fixtures say", () => {
  const file = fixture<QuickFixture>('quick-tasks');
  const tasks = file.tasks.map(
    ({ flags, priority, ...task }) =>
      // As planning-ui's api.ts reads it: Plan's highest is 4.
      ({ ...task, title: task.id, planningFlags: flags, priority: 5 - priority }) as unknown as PlanningTask,
  );
  const plan = { tasks, timezone: 'UTC' };
  expect(quickTasks(plan, file.today).map((task) => task.id)).toEqual(file.quick);
  const days = [{ day: file.today, taskIds: file.tray.queued, completedTaskIds: [] }] as unknown as DayQueue[];
  const steps = tasks.filter((task) => file.tray.steps.includes(task.id));
  expect(quickTray(plan, file.today, days, steps).map((task) => task.id)).toEqual(file.tray.expect);
});

interface BlockedLaneFixture {
  today: string;
  tasks: {
    id: string;
    parent?: string;
    kind?: string;
    board_stage: PlanningTask['stage'];
    stage: PlanningTask['stage'];
    flags?: string[];
    deadline?: string;
    must_start?: boolean;
    priority?: number;
    recurrence?: string;
    waits_for?: string[];
    done_waits_for?: string[];
  }[];
  lanes: Record<string, string[]>;
  blocked_by: Record<string, string[]>;
}

it("moves what waits to Review's Blocked lane as the fixtures say", () => {
  const file = fixture<BlockedLaneFixture>('blocked-lane');
  const tasks = file.tasks.map(
    (task) =>
      ({
        id: task.id,
        title: task.id,
        parentId: task.parent ?? '',
        kind: task.kind ?? 'task',
        area: 'unassigned',
        stage: task.board_stage,
        explicitStage: task.stage,
        planningFlags: task.flags ?? [],
        deadline: task.deadline ?? '',
        mustStart: task.must_start ?? false,
        // As planning-ui's api.ts reads it: Plan's highest is 4.
        priority: 5 - (task.priority ?? 4),
        recurring: Boolean(task.recurrence),
      }) as unknown as PlanningTask,
  );
  const dependencies = file.tasks.flatMap((task) => [
    ...(task.waits_for ?? []).map((prerequisiteId) => ({ taskId: task.id, prerequisiteId, done: false })),
    ...(task.done_waits_for ?? []).map((prerequisiteId) => ({ taskId: task.id, prerequisiteId, done: true })),
  ]);
  const plan = { tasks, dependencies, laneOrders: {} };
  const lanes = boardLanes(plan, file.today);
  for (const [lane, ids] of Object.entries(file.lanes))
    expect(
      lanes[lane as keyof typeof lanes].map((task) => task.id),
      lane,
    ).toEqual(ids);
  for (const [id, prerequisites] of Object.entries(file.blocked_by)) {
    const task = tasks.find((item) => item.id === id)!;
    expect(
      blockedBy(task, plan).map((item) => item.id),
      id,
    ).toEqual(prerequisites);
  }
});

interface WeeklyResetFixture {
  words: { today: string; date: string; usual: string; kept: boolean; label: string; what: string; back: string }[];
  review: { about: string; today: string; week: string; reset: string; keep: boolean; bets: string }[];
}

it("says when the weekly reset is and what it does in the fixtures' words", () => {
  const text = resetWords('en');
  for (const { today, date, usual, kept, label, what, back } of fixture<WeeklyResetFixture>('weekly-reset').words) {
    vi.useFakeTimers({ now: Date.parse(`${today}T12:00:00Z`), toFake: ['Date'] });
    const day = (value: string) => readableDate(value, 'en');
    const before = addDays(date, -1);
    expect(text.resets(day(date))).toBe(label);
    expect(text.what(day(date), text.stay(day(before), before === today, kept))).toBe(what);
    expect(date === usual ? '' : text.back(day(usual))).toBe(back);
    vi.useRealTimers();
  }
});

it("offers what the weekly review's fifth line has on each day as the fixtures say", () => {
  for (const { about, today, week, reset, keep, bets } of fixture<WeeklyResetFixture>('weekly-reset').review)
    expect(goalsLine({ week, reset: { date: reset, usualDate: reset, etag: '' } }, today), about).toMatchObject({
      keep,
      bets,
    });
});

interface UndoPlanFixture {
  selection_cases: {
    action: BatchAction;
    selected: number[];
    completed: number[];
    gone: number[];
    targets: number[];
  }[];
  batch_actions: { action: BatchAction; subtree: boolean; keeps_selection: boolean }[];
  single_cases: {
    name: string;
    action: SingleUndoAction;
    paths: string[];
    result_completed: boolean;
    expect: UndoCall | null;
  }[];
  batch_cases: {
    name: string;
    parents: (number | null)[];
    selected: number[];
    action: BatchAction;
    clear_date: boolean;
    stop_after: number | null;
    skipped: number[];
    recurring: number[];
    targets: number[];
    covered: { root: number; ids: number[] }[];
    keeps_selection: boolean;
    undo: { call: UndoCall['call']; task: number; paths: string[] }[];
  }[];
}

it('removes gone and already completed selections before choosing the roots of a completion', () => {
  for (const item of fixture<UndoPlanFixture>('undo-plan').selection_cases) {
    const selection = {
      selectedIds: item.selected.map(String),
      parentOf: (id: string) => (id === '2' ? '1' : undefined),
      action: item.action,
      gone: new Set(item.gone.map(String)),
      completed: new Set(item.completed.map(String)),
    };
    expect(planBatchUndo(selection).targets, item.action).toEqual(item.targets.map(String));
  }
});

it('targets batches and plans Undo as task-lifecycle-v2 says', () => {
  const file = fixture<UndoPlanFixture>('undo-plan');
  for (const row of file.batch_actions) {
    expect(isSubtreeBatchAction(row.action), row.action).toBe(row.subtree);
    expect(batchKeepsSelection(row.action), row.action).toBe(row.keeps_selection);
  }
  for (const item of file.single_cases) {
    expect(
      singleUndoCall(item.action, { paths: item.paths, resultCompleted: item.result_completed }),
      item.name,
    ).toEqual(item.expect);
  }
  for (const item of file.batch_cases) {
    const idOf = (index: number) => `t${String(index)}`;
    const parentById = new Map(
      item.parents.map((parent, index) => [idOf(index), parent === null ? undefined : idOf(parent)]),
    );
    const plan = planBatchUndo({
      selectedIds: item.selected.map(idOf),
      parentOf: (id) => parentById.get(id),
      action: item.action,
      clearDate: item.clear_date,
      stopAfter: item.stop_after,
      skipped: new Set(item.skipped.map(idOf)),
      recurring: new Set(item.recurring.map(idOf)),
    });
    expect(plan.targets, item.name).toEqual(item.targets.map(idOf));
    expect(plan.keepsSelection, item.name).toBe(item.keeps_selection);
    expect(
      plan.targets.map((root) => ({ root, ids: plan.covered.get(root) ?? [] })),
      item.name,
    ).toEqual(item.covered.map((entry) => ({ root: idOf(entry.root), ids: entry.ids.map(idOf) })));
    expect(plan.undo, item.name).toEqual(
      item.undo.map((step) => ({ call: step.call, task: idOf(step.task), paths: step.paths })),
    );
  }
});

interface StartAheadShown {
  days: number;
  amount: number;
  unit: StartAheadUnit;
}

it('reads and changes the start-ahead field as the fixtures say', () => {
  const file = fixture<{
    maxDays: number;
    open: StartAheadShown[];
    flows: {
      name: string;
      days: number;
      steps: (StartAheadShown & { pick?: StartAheadUnit; type?: number })[];
      reopen: StartAheadShown;
    }[];
  }>('start-ahead');
  expect(START_AHEAD_MAX_DAYS).toBe(file.maxDays);
  const shown = (field: StartAhead): StartAheadShown => ({ ...field, amount: startAheadAmount(field) });
  for (const item of file.open) expect(shown(openStartAhead(item.days))).toEqual(item);
  for (const flow of file.flows) {
    let field = openStartAhead(flow.days);
    for (const { pick, type, ...want } of flow.steps) {
      if (pick !== undefined) field = pickStartAheadUnit(field, pick);
      if (type !== undefined) field = typeStartAhead(field, type);
      expect(shown(field), flow.name).toEqual(want);
    }
    expect(shown(openStartAhead(field.days)), flow.name).toEqual(flow.reopen);
  }
});

interface ExecutionCase {
  name: string;
  draft: Pick<PlanningDraft, 'stage' | 'singleAction' | 'quick'>;
  base: Pick<PlanningDraft, 'stage' | 'quick'>;
  mode: ExecutionMode;
  expect: Pick<PlanningDraft, 'stage' | 'singleAction' | 'quick'>;
}

it("writes an outcome card's steps line as the fixtures say", () => {
  const { cases } = fixture<{
    planCard: { cases: { steps: number; planned: number; noArea: boolean; expect: string }[] };
  }>('ui').planCard;
  for (const { steps, planned, noArea, expect: want } of cases)
    expect(outcomeStepsLine(steps, planned, noArea, 'en'), want).toBe(want);
});

it("fills a session's ring as the fixtures say", () => {
  const { cases } = fixture<{
    sessionRing: { cases: { elapsed: number; target: number; minutes: number; expect: number }[] };
  }>('ui').sessionRing;
  for (const item of cases)
    expect(ringProgress(item.elapsed, item.target, item.minutes), JSON.stringify(item)).toBeCloseTo(item.expect, 4);
});

it('offers Add step only to a task done in steps, as the fixtures say', () => {
  const { cases } = fixture<{ takesSteps: { cases: { name: string; flags: string[]; takes: boolean }[] } }>(
    'execution',
  ).takesSteps;
  for (const { name, flags, takes } of cases) expect(takesSteps(flags), name).toBe(takes);
});

it("chooses a task's execution mode as the fixtures say", () => {
  for (const { name, draft, base, mode, expect: want } of fixture<{ cases: ExecutionCase[] }>('execution').cases) {
    const value = chooseExecution({ ...planningDraft(), ...draft }, mode, { ...planningDraft(), ...base });
    expect({ stage: value.stage, singleAction: value.singleAction, quick: value.quick }, name).toEqual(want);
  }
});

interface StageChoiceFixture {
  stageChoice: {
    shown: { name: string; draft: Pick<PlanningDraft, 'stage' | 'parked' | 'quick'>; expect: string }[];
    choose: {
      name: string;
      draft: Pick<PlanningDraft, 'stage' | 'parked' | 'active' | 'waiting'>;
      choice: string;
      expect: Pick<PlanningDraft, 'stage' | 'parked' | 'active' | 'waiting'>;
    }[];
  };
}

it('reads and updates the Stage selector with Parked as the fixtures say', () => {
  const { shown, choose } = fixture<StageChoiceFixture>('execution').stageChoice;
  for (const { name, draft, expect: want } of shown) {
    expect(stageChoice({ ...planningDraft(), ...draft }), name).toBe(want);
  }
  for (const { name, draft, choice, expect: want } of choose) {
    const value = chooseStage({ ...planningDraft(), ...draft }, choice);
    expect({ stage: value.stage, parked: value.parked, active: value.active, waiting: value.waiting }, name).toEqual(
      want,
    );
  }
});
