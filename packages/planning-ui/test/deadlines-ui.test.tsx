import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { FocusView } from '../src/FocusView';
import { PlanView, type PlanViewProps } from '../src/PlanView';
import { TaskEditor } from '../src/TaskEditor';
import { addDays } from '../src/domain';
import { createPrototype } from './fixture';
import type { PlanningTask, PlusActions, PlusData, View } from '../src/model';
import { dayLabel } from '@ziyixi/ui-kit';
import { choose, optionsOf, pickDay, shown } from './setup';

// The fixture's today is Tuesday 2026-10-13.
const TODAY = '2026-10-13';
const on = (days: number) => addDays(TODAY, days);
/** The editor's Planning options by stage. */
const STAGE_LABELS: Record<string, string> = {
  none: 'No plan',
  quarterly: 'This quarter',
  monthly: 'This month',
  weekly: 'If there’s room this week',
  committed: 'Committed',
};
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(`${TODAY}T12:00:00Z`), toFake: ['Date'] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Synthetic deadline tasks, as Todofy would mark them. */
function deadlineTasks(template: PlanningTask): PlanningTask[] {
  const task = (id: string, title: string, value: Partial<PlanningTask>) => ({
    ...template,
    id,
    title,
    parentId: '',
    stage: 'none' as const,
    planningFlags: [],
    mustStart: false,
    missingLead: false,
    leadDays: 0,
    ...value,
    explicitStage: value.stage ?? 'none',
  });
  return [
    task('draft', 'Quarterly report draft', {
      deadline: on(-2),
      leadDays: 7,
      mustStart: true,
    }),
    task('claim', 'Submit the expense claim', {
      deadline: on(1),
      leadDays: 3,
      mustStart: true,
    }),
    task('visa', 'Prepare the visa documents', {
      stage: 'committed',
      deadline: on(5),
      leadDays: 7,
      mustStart: true,
    }),
    task('move', 'Move house', {
      deadline: on(12),
      leadDays: 14,
      planningFlags: ['active'],
    }),
    task('insurance', 'Renew the car insurance', {
      deadline: '2026-11-30',
      missingLead: true,
    }),
  ];
}
async function setup(change?: (data: PlusData) => void, actions: PlusActions = createPrototype()) {
  const data = await actions.load();
  data.plan.tasks.push(...deadlineTasks(data.plan.tasks[0]!));
  change?.(data);
  const props: PlanViewProps = {
    plan: data.plan,
    days: data.days,
    focusTasks: data.focus.tasks,
    currentDate: data.focus.date,
    language: 'en',
    busy: false,
    actions,
    run: vi.fn(async (operation: () => Promise<unknown>) => {
      await operation();
      return true;
    }),
    editTask: vi.fn(),
    onWeekChange: vi.fn(),
    completeTask: vi.fn(),
    completeReview: vi.fn(() => Promise.resolve(true)),
  };
  return { data, props };
}
const lane = (name: string) => screen.getByRole('region', { name });
const laneNames = () => [...document.querySelectorAll('.review-lane')].map((item) => item.getAttribute('aria-label'));
/** Each card's accessible name, which carries its status. */
const cards = (name: string) =>
  [...lane(name).querySelectorAll('.planning-outcome-card')].map((card) => card.getAttribute('aria-label'));
/** The board's status region, beside the lanes; dnd-kit adds another for drags. */
const announced = () => document.querySelector('.review-board > .plus-sr-only[role="status"]')!.textContent;

it('puts automatic Parked left of the four stage lanes and hides waiting tasks', async () => {
  const { props } = await setup();
  const view = render(<PlanView {...props} />);
  expect(laneNames()).toEqual(['Parked', 'Quarter', 'Month', 'Week', 'Committed']);
  expect(document.querySelector('.review-lanes')!.getAttribute('data-lanes')).toBe('5');
  // Automatic Parked: title and one status, earliest deadline first; screen readers also hear the
  // area, which the card's edge shows, and the date the status does not say.
  expect(cards('Parked')).toEqual([
    'Quarterly report draft, 2 days late, Sun, Oct 11, Work, No priority',
    'Submit the expense claim, Deadline tomorrow, Wed, Oct 14, Work, No priority',
    'Plan a small balcony garden, 1 step, Personal, No priority',
  ]);
  // Committed work in its start window keeps that status in its own lane, as Week lists it.
  expect(cards('Committed')).toEqual([
    'Ship the small website refresh, 2 steps · 2 planned · Deadline Oct 23, Work, No priority',
    'Prepare the next research check-in, 2 days left, Thu, Oct 15, Work, No priority',
    'Organize the experiment notes, 1 step, Work, No priority',
    'Prepare the visa documents, 5 days left, Sun, Oct 18, Work, No priority',
    'Make the home desk comfortable, 1 step, Personal, No priority',
  ]);
  const draft = lane('Parked').querySelector('.planning-outcome-card')!;
  expect(draft.querySelector('.planning-outcome-context')).toBeNull();
  expect(draft.querySelector('.planning-outcome-title')!.hasAttribute('title')).toBe(false);
  const status = draft.querySelector('.planning-outcome-status')!;
  expect(status.textContent).toBe('2 days late');
  expect(status.getAttribute('title')).toBe('Deadline: Sun, Oct 11');
  expect(draft.querySelector('.planning-outcome-counts')).toBeNull();
  // The one colour on the board: days past a deadline.
  expect([...document.querySelectorAll('.planning-danger-text')].map((item) => item.textContent)).toEqual([
    '2 days late',
  ]);
  expect(screen.queryByRole('region', { name: 'Start now' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Waiting' })).toBeNull();
  expect(
    screen.queryByRole('button', {
      name: /^Hear back about the venue quote,/u,
    }),
  ).toBeNull();
  expect(screen.queryByRole('button', { name: /^Lab access approval,/u })).toBeNull();
  // In progress and no-lead tasks are not on the board.
  for (const title of ['Move house', 'Renew the car insurance'])
    expect(screen.queryByRole('button', { name: new RegExp(`^${title}`, 'u') })).toBeNull();
  // Nothing is stacked under the board or the Week calendar: only the reset note follows. Under the
  // lanes, the dependencies' one-time notice is an empty status region until it has a line.
  const sections = () =>
    [...document.querySelector('.planning-view')!.children]
      .filter((child) => !child.hasAttribute('data-dnd-overlay'))
      .map((child) => child.className);
  // The area filter sits in the toolbar's one row, as on the Mac.
  expect(sections()).toEqual(['planning-toolbar', 'review-board', 'planning-reset-note']);
  expect(document.querySelector('.planning-toolbar .planning-area-filter')).not.toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: 'Week' }));
  expect(sections()).toEqual(['planning-toolbar', 'planning-week', 'planning-reset-note']);
  expect(document.querySelectorAll('details')).toHaveLength(0);
  view.unmount();
});

it("keeps the step counts on Week's commitment cards, which say nothing of waiting or starting", async () => {
  const { props } = await setup();
  render(<PlanView {...props} />);
  fireEvent.click(screen.getByRole('tab', { name: 'Week' }));
  const overview = document.querySelector('.planning-commitment-grid')!;
  // Research and the visa are in their start windows; on the board they say so.
  for (const id of ['research', 'visa'])
    expect(overview.querySelector(`[data-outcome-id="${id}"] .planning-outcome-counts`)?.textContent).toMatch(
      /^(?:\d+ steps?(?: · \d+ planned)?|No steps yet)(?: · Deadline .+)?$/u,
    );
  expect(overview.querySelector('.planning-outcome-status')).toBeNull();
});

it('hides Start now and Waiting while they have no cards', async () => {
  const { props } = await setup((data) => {
    data.plan.tasks = data.plan.tasks.filter((task) => !['draft', 'claim', 'venue', 'access'].includes(task.id));
  });
  render(<PlanView {...props} />);
  expect(laneNames()).toEqual(['Parked', 'Quarter', 'Month', 'Week', 'Committed']);
  expect(document.querySelector('.review-lanes')!.getAttribute('data-lanes')).toBe('5');
});

it('keeps Parked before the stages and shows it empty too', async () => {
  const { props } = await setup((data) => {
    data.plan.tasks.forEach((task) => {
      task.mustStart = false;
    });
  });
  render(<PlanView {...props} />);
  expect(laneNames()).toEqual(['Parked', 'Quarter', 'Month', 'Week', 'Committed']);
  expect(document.querySelector('.review-lanes')!.getAttribute('data-lanes')).toBe('5');
  // A parked card says its steps as any other does, as the Mac's card does; Weekly review says how long it sat.
  expect(cards('Parked')).toEqual(['Plan a small balcony garden, 1 step, Personal, No priority']);
  expect(lane('Parked').querySelector('.planning-outcome-counts')!.textContent).toBe('1 step');
  // Filtered empty, it stays in place as a drop target.
  fireEvent.click(screen.getByRole('tab', { name: 'Work' }));
  expect(laneNames()).toContain('Parked');
  expect(lane('Parked').textContent).toContain('Drop here to park');
});

it('shows every automatically surfaced card before the first three manual Parked cards', async () => {
  const { props } = await setup((data) => {
    const template = data.plan.tasks.find((task) => task.id === 'garden')!;
    for (let index = 1; index <= 4; index++)
      data.plan.tasks.push({
        ...template,
        id: `idea-${index}`,
        title: `Synthetic idea ${index}`,
        updatedAt: undefined,
      });
  });
  render(<PlanView {...props} language="zh" />);
  const parked = lane('搁置');
  // Both ready tasks remain visible before the manual backlog, whose first three are shown.
  expect(
    [...parked.querySelectorAll('.planning-outcome-title .planning-full-title-text')].map((title) => title.textContent),
  ).toEqual([
    'Quarterly report draft',
    'Submit the expense claim',
    'Plan a small balcony garden',
    'Synthetic idea 1',
    'Synthetic idea 2',
  ]);
  const more = within(parked).getByRole('button', { name: '再显示 2 项' });
  expect(more.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(more);
  expect(parked.querySelectorAll('.planning-outcome-card')).toHaveLength(7);
  expect(more.textContent).toBe('收起');
  expect(parked.querySelector('.review-lane-header > span')!.textContent).toBe('7');
});

it('surfaces ready staged tasks and date-rule candidates in Parked, keeps committed ones in Committed and hides staged waiting cards', async () => {
  const { props } = await setup((data) => {
    const template = data.plan.tasks[0]!;
    data.plan.tasks.push({
      ...template,
      id: 'dated',
      title: 'Book the venue',
      stage: 'weekly',
      explicitStage: 'none',
      planningFlags: [],
      deadline: on(3),
      leadDays: 7,
      mustStart: true,
    });
    const notes = data.plan.tasks.find((task) => task.id === 'notes')!;
    notes.planningFlags = ['waiting'];
    notes.updatedAt = '2026-10-06T09:00:00Z';
  });
  render(<PlanView {...props} />);
  // Only the 7-day date rule made "Book the venue" a Week candidate.
  expect(cards('Parked')).toContain('Book the venue, 3 days left, Fri, Oct 16, Work, No priority');
  expect(cards('Week')).not.toContainEqual(expect.stringMatching(/^Book the venue/u));
  expect(cards('Committed')).toEqual([
    'Ship the small website refresh, 2 steps · 2 planned · Deadline Oct 23, Work, No priority',
    'Prepare the next research check-in, 2 days left, Thu, Oct 15, Work, No priority',
    'Prepare the visa documents, 5 days left, Sun, Oct 18, Work, No priority',
    'Make the home desk comfortable, 1 step, Personal, No priority',
  ]);
  // The status takes the step counts' place; other cards keep their counts.
  const committed = lane('Committed');
  expect(
    [...committed.querySelectorAll('.planning-outcome-meta')].map((meta) => meta.lastElementChild!.textContent),
  ).toEqual(['2 steps · 2 planned · Deadline Oct 23', '2 days left', '5 days left', '1 step']);
  expect(screen.queryByRole('button', { name: /^Organize the experiment notes,/u })).toBeNull();
});

it('marks a card in progress from its Start, in one confirmed write, and moves focus to the next Start', async () => {
  const actions = createPrototype();
  // Todofy's confirmed task: in progress, no longer must start.
  const update = vi.spyOn(actions, 'updateTask').mockImplementation((task) =>
    Promise.resolve({
      ...task,
      planningFlags: [...(task.planningFlags ?? []), 'active'],
      mustStart: false,
    }),
  );
  const { props } = await setup((data) => {
    data.plan.dependencies.push({
      taskId: 'notes',
      prerequisiteId: 'completed',
      done: true,
    });
  }, actions);
  function Visit() {
    const [tasks, setTasks] = useState(props.plan.tasks);
    // As the App does: merge the confirmed task, without reading the list again.
    return (
      <PlanView
        {...props}
        plan={{ ...props.plan, tasks }}
        run={async (operation) => {
          const saved = (await operation()) as PlanningTask;
          setTasks((current) => current.map((task) => (task.id === saved.id ? saved : task)));
          return true;
        }}
      />
    );
  }
  render(<Visit />);
  // Every card that should start has one, staged ones too, named with its task.
  expect(
    [...document.querySelectorAll('.review-card-action')].map((action) => action.getAttribute('aria-label')),
  ).toEqual([
    'Start: Quarterly report draft',
    'Start: Submit the expense claim',
    'Start: Prepare the next research check-in',
    'Start: Organize the experiment notes',
    'Start: Prepare the visa documents',
  ]);
  // Start is drawn over the card on hover or focus only; the title row keeps no room for it.
  const row = lane('Parked').querySelector('.planning-outcome-title-row')!;
  expect(row.querySelector('.planning-full-title-text')!.textContent).toBe('Quarterly report draft');
  expect(row.children).toHaveLength(1);
  const start = screen.getByRole('button', {
    name: 'Start: Quarterly report draft',
  });
  start.focus();
  fireEvent.click(start);
  await waitFor(() => expect(announced()).toBe('Marked in progress: Quarterly report draft'));
  expect(update.mock.calls[0]).toEqual([expect.objectContaining({ id: 'draft' }), { active: true }]);
  // In progress, it leaves automatic Parked and, with no saved stage, the board.
  expect(cards('Parked')).toEqual([
    'Submit the expense claim, Deadline tomorrow, Wed, Oct 14, Work, No priority',
    'Plan a small balcony garden, 1 step, Personal, No priority',
  ]);
  // Focus moves in an effect after the commit that says so.
  await waitFor(() =>
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Start: Submit the expense claim'),
  );
  // A committed card stays in its lane, without the status or its Start.
  fireEvent.click(screen.getByRole('button', { name: 'Start: Prepare the visa documents' }));
  await waitFor(() => expect(announced()).toBe('Marked in progress: Prepare the visa documents'));
  expect(cards('Committed')).toContainEqual(
    expect.stringMatching(
      /^Prepare the visa documents, \d+ steps?(?: · \d+ planned)? · Deadline Oct 18, Work, No priority$/u,
    ),
  );
  expect(screen.queryByRole('button', { name: 'Start: Prepare the visa documents' })).toBeNull();
  // Completed prerequisites offer the same Start action, which clears the status too.
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Start: Organize the experiment notes',
    }),
  );
  await waitFor(() => expect(announced()).toBe('Marked in progress: Organize the experiment notes'));
  expect(cards('Committed')).toContain('Organize the experiment notes, 1 step, Work, No priority');
  expect(
    screen.queryByRole('button', {
      name: 'Start: Organize the experiment notes',
    }),
  ).toBeNull();
});

it("shows Focus's quiet line only for due tasks with nothing planned, and opens Plan's Parked", async () => {
  const actions = createPrototype();
  const { data } = await setup((data) => {
    // Plan hides a waiting task's descendants, so the line does not count this one either.
    const venue = data.plan.tasks.find((task) => task.id === 'venue')!;
    data.plan.tasks.push({
      ...venue,
      id: 'venue-step',
      title: 'Compare the venue quotes',
      parentId: venue.id,
      planningFlags: [],
      deadline: on(1),
      leadDays: 3,
      mustStart: true,
    });
  }, actions);
  const onShowStart = vi.fn();
  const props = {
    plan: data.plan,
    focus: data.focus,
    days: data.days,
    language: 'en' as const,
    busy: false,
    editTask: vi.fn(),
    complete: vi.fn(),
    onOpenPlan: vi.fn(),
    onTimer: vi.fn(),
    actions: createPrototype(),
    run: vi.fn(),
    onOpenTask: vi.fn(),
    onShowStart,
  };
  const { rerender } = render(<FocusView {...props} />);
  // Research's step is in today's queue, and the committed visa waits in Committed, not Parked: only
  // the draft and the claim count.
  const line = screen.getByRole('button', {
    name: '1 past deadline and 1 in its start window, not planned this week',
  });
  expect(line.getAttribute('title')).toBe('Show in Plan');
  fireEvent.click(line);
  expect(onShowStart).toHaveBeenCalledOnce();
  rerender(<FocusView {...props} language="zh" />);
  expect(screen.getByText('1 项已过截止、1 项已到启动窗口，这周还没有安排')).toBeTruthy();
  // Planned this week: the line goes.
  rerender(
    <FocusView
      {...props}
      days={data.days.map((day) =>
        day.date === on(2) ? { ...day, taskIds: [...day.taskIds, 'draft', 'claim', 'visa'] } : day,
      )}
    />,
  );
  expect(document.querySelector('.plus-focus-runway')).toBeNull();
});

it('keeps the existing Focus deadline-line behavior and hides the waiting task from Plan', async () => {
  const { data, props } = await setup((data) => {
    data.plan.tasks = data.plan.tasks.filter((task) => !['claim', 'visa'].includes(task.id));
    data.plan.tasks.find((task) => task.id === 'draft')!.planningFlags = ['waiting'];
  });
  const focus = render(
    <FocusView
      plan={data.plan}
      focus={data.focus}
      days={data.days}
      language="en"
      busy={false}
      editTask={vi.fn()}
      complete={vi.fn()}
      onOpenPlan={vi.fn()}
      onTimer={vi.fn()}
      actions={createPrototype()}
      run={vi.fn()}
      onOpenTask={vi.fn()}
      onShowStart={vi.fn()}
    />,
  );
  expect(document.querySelector('.plus-focus-runway')).toBeNull();
  focus.unmount();
  render(<PlanView {...props} />);
  expect(screen.queryByRole('region', { name: 'Waiting' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Quarterly report draft,/u })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Start now' })).toBeNull();
});

it("takes Focus's line to Plan's Review with Parked focused", async () => {
  const actions = createPrototype();
  const load = actions.load.bind(actions);
  vi.spyOn(actions, 'load').mockImplementation(async (week) => {
    const data = await load(week);
    data.plan.tasks.push(...deadlineTasks(data.plan.tasks[0]!));
    return data;
  });
  function Visit() {
    const [view, setView] = useState<View>('focus');
    return (
      <App
        actions={actions}
        view={view}
        language="en"
        onOpenTask={() => {}}
        onSettings={() => {}}
        onViewChange={setView}
      />
    );
  }
  render(<Visit />);
  fireEvent.click(await screen.findByRole('button', { name: /not planned this week$/u }));
  const start = await screen.findByRole('region', { name: 'Parked' });
  await waitFor(() => expect(document.activeElement).toBe(start));
  expect(screen.getByRole('tab', { name: 'Review' }).getAttribute('aria-selected')).toBe('true');
});

it('takes the line to Parked when only staged tasks are ready', async () => {
  const { props } = await setup((data) => {
    data.plan.tasks = data.plan.tasks.filter((task) => !['draft', 'claim'].includes(task.id));
    const research = data.plan.tasks.find((task) => task.id === 'research')!;
    research.stage = research.explicitStage = 'monthly';
  });
  render(<PlanView {...props} showStart />);
  await waitFor(() => expect(document.activeElement).toBe(lane('Parked')));
  expect(cards('Parked')).toContain('Prepare the next research check-in, 2 days left, Thu, Oct 15, Work, No priority');
  // The committed visa says so beside it, in Committed.
  expect(cards('Committed')).toContain('Prepare the visa documents, 5 days left, Sun, Oct 18, Work, No priority');
});

it('says where a deadline stands in task details without manual progress controls', async () => {
  const actions = createPrototype();
  const update = vi.spyOn(actions, 'updateTask').mockImplementation((task) => Promise.resolve(task));
  const { data } = await setup(undefined, actions);
  const visa = data.plan.tasks.find((task) => task.id === 'visa')!;
  const run = vi.fn(async (operation: () => Promise<unknown>) => {
    await operation();
    return true;
  });
  const editor = (task: PlanningTask) => (
    <TaskEditor
      key={task.planningFlags?.join()}
      task={task}
      tasks={data.plan.tasks}
      dependencies={data.plan.dependencies}
      language="en"
      busy={false}
      run={run}
      actions={actions}
      todayTaskIds={[]}
      today={TODAY}
      addFocus={vi.fn()}
      onOpenTask={vi.fn()}
    />
  );
  const { rerender } = render(editor(visa));
  expect(screen.getByText('Start window open · 5 days left')).toBeTruthy();
  // "1 day", not "1 days".
  expect(optionsOf(screen.getByLabelText('Start ahead'))).toEqual([
    'Not set',
    '1 day',
    '3 days',
    '7 days',
    '14 days',
    '30 days',
  ]);
  // A date being chosen already says where it stands.
  await pickDay(screen.getByLabelText('Deadline'), on(20));
  expect(screen.getByText('Start window: Tue, Oct 27')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /in progress/iu })).toBeNull();
  rerender(editor({ ...visa, planningFlags: ['active'] }));
  expect(screen.getByText('In progress · 5 days left')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /in progress/iu })).toBeNull();
  rerender(editor({ ...visa, deadline: '', planningFlags: [] }));
  expect(screen.queryByRole('button', { name: /in progress/iu })).toBeNull();
  expect(update).not.toHaveBeenCalled();
  await act(async () => {});
});

it('takes a parked task out of Parked when its details save a stage', async () => {
  const actions = createPrototype();
  const update = vi.spyOn(actions, 'updateTask').mockImplementation((task) => Promise.resolve(task));
  const { data } = await setup(undefined, actions);
  const garden = data.plan.tasks.find((task) => task.id === 'garden')!;
  const visa = data.plan.tasks.find((task) => task.id === 'visa')!;
  const run = vi.fn(async (operation: () => Promise<unknown>) => {
    await operation();
    return true;
  });
  const editor = (task: PlanningTask) => (
    <TaskEditor
      key={task.id}
      task={task}
      tasks={data.plan.tasks}
      dependencies={data.plan.dependencies}
      language="en"
      busy={false}
      run={run}
      actions={actions}
      todayTaskIds={[]}
      today={TODAY}
      addFocus={vi.fn()}
      onOpenTask={vi.fn()}
    />
  );
  // The planning row's Save, not the deadline's.
  const saveButton = () =>
    within(document.querySelector<HTMLElement>('.plus-editor-planning')!).getByRole('button', { name: 'Save' });
  const save = async (stage: string) => {
    await choose(screen.getByLabelText('Planning'), STAGE_LABELS[stage]!);
    fireEvent.click(saveButton());
  };
  const { rerender } = render(editor(garden));
  await save('committed');
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
  expect(update.mock.calls[0]![1]).toEqual({
    stage: 'committed',
    parked: false,
  });
  // An area alone leaves it where it is.
  await choose(screen.getByLabelText('Planning'), 'No plan');
  await choose(screen.getByLabelText('Work / Personal'), 'Work');
  fireEvent.click(saveButton());
  await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
  expect(update.mock.calls[1]![1]).toEqual({ area: 'work' });
  // A task not set aside sends no `parked`.
  rerender(editor(visa));
  await save('monthly');
  await waitFor(() => expect(update).toHaveBeenCalledTimes(3));
  expect(update.mock.calls[2]![1]).toEqual({ stage: 'monthly' });
  // A deadline keeps the same stage behavior without a manual progress control.
  rerender(editor({ ...garden, deadline: on(9), leadDays: 7 }));
  expect(screen.queryByRole('button', { name: /in progress/iu })).toBeNull();
  expect(update).toHaveBeenCalledTimes(3);
  await act(async () => {});
});

it("tells screen readers how to drag in the page's language, on Review and on Week", async () => {
  const { props } = await setup();
  const view = render(<PlanView {...props} language="zh" />);
  const zh = '按空格或回车拿起，方向键移动，空格或回车放下，Esc 取消。';
  const en =
    'Press Space or Enter to pick it up, the arrow keys to move it, Space or Enter to drop it, and Escape to cancel.';
  /** dnd-kit's own instructions, which it adds to the body. */
  const instructions = () =>
    [...document.body.querySelectorAll(':scope > div[id]')].map((element) => element.textContent);
  /** What every handle found by `selector` is described by, and its role. */
  const described = (selector: string) => {
    const handles = [...document.querySelectorAll<HTMLElement>(selector)];
    expect(handles.length).toBeGreaterThan(0);
    const ids = new Set(handles.map((handle) => handle.getAttribute('aria-describedby')));
    expect(ids.size).toBe(1);
    const hint = document.getElementById([...ids][0]!)!;
    // In Plan's own tree, which in the page is the handles' shadow root: an ID there cannot
    // name dnd-kit's text in the body.
    expect(hint.closest('.planning-view')).not.toBeNull();
    return [hint.textContent, new Set(handles.map((handle) => handle.getAttribute('aria-roledescription')))];
  };
  expect(described('.review-drag-handle')).toEqual([zh, new Set(['可拖动'])]);
  // dnd-kit's own English, which names items by their internal IDs, is not used.
  await waitFor(() => expect(instructions()).toContain(zh));
  expect(instructions().join(' ')).not.toMatch(/draggable item/u);
  fireEvent.click(screen.getByRole('tab', { name: '一周安排' }));
  // Steps, quick cards and scheduled steps alike.
  expect(described('.planning-week .planning-drag-handle')).toEqual([zh, new Set(['可拖动'])]);
  // Another language is another provider: the handles and dnd-kit's announcements follow it.
  view.rerender(<PlanView {...props} language="en" />);
  expect(described('.planning-week .planning-drag-handle')).toEqual([en, new Set(['draggable'])]);
  await waitFor(() => expect(instructions()).toContain(en));
  expect(instructions()).not.toContain(zh);
});

/** The same open editor receiving a refreshed task, as App and the native task tools do. */
async function refreshedEditor() {
  const actions = createPrototype();
  const data = await actions.load();
  const task: PlanningTask = {
    ...data.plan.tasks[0]!,
    stage: 'monthly',
    explicitStage: 'monthly',
    area: 'work',
    deadline: on(10),
    leadDays: 7,
    etag: 'before-refresh',
  };
  const update = vi.spyOn(actions, 'updateTask').mockImplementation((value) => Promise.resolve(value));
  const lead = vi.spyOn(actions, 'updateLead').mockImplementation((value) => Promise.resolve(value));
  const run = async (operation: () => Promise<unknown>) => {
    await operation();
    return true;
  };
  const editor = (value: PlanningTask) => (
    <TaskEditor
      task={value}
      tasks={data.plan.tasks}
      dependencies={[]}
      language="en"
      busy={false}
      run={run}
      actions={actions}
      todayTaskIds={[]}
      today={TODAY}
      addFocus={vi.fn()}
      onOpenTask={vi.fn()}
    />
  );
  const view = render(editor(task));
  const refresh = (value: PlanningTask) => view.rerender(editor(value));
  return { task, update, lead, refresh };
}

it('refreshes untouched editor fields without creating edits or dropping new-step drafts', async () => {
  const { task, update, lead, refresh } = await refreshedEditor();
  const draft = screen.getByRole('textbox', { name: 'Add steps' });
  fireEvent.change(draft, { target: { value: 'A synthetic new step' } });
  const latest = {
    ...task,
    stage: 'committed' as const,
    explicitStage: 'committed' as const,
    area: 'personal' as const,
    deadline: on(20),
    leadDays: 3,
    etag: 'after-refresh',
  };
  refresh(latest);
  expect(shown(screen.getByLabelText('Planning'))).toBe('Committed');
  expect(shown(screen.getByLabelText('Work / Personal'))).toBe('Personal');
  expect(shown(screen.getByLabelText('Deadline'))).toBe(dayLabel(on(20), undefined, 'en'));
  expect(shown(screen.getByLabelText('Start ahead'))).toBe('3 days');
  expect((draft as HTMLTextAreaElement).value).toBe('A synthetic new step');
  for (const button of screen.getAllByRole('button', { name: 'Save' })) {
    expect((button as HTMLButtonElement).disabled).toBe(true);
  }
  expect(update).not.toHaveBeenCalled();
  expect(lead).not.toHaveBeenCalled();
});

it('keeps local edits on refresh and requires a choice before saving over changed fields', async () => {
  const { task, update, lead, refresh } = await refreshedEditor();
  await choose(screen.getByLabelText('Planning'), 'If there’s room this week');
  await pickDay(screen.getByLabelText('Deadline'), on(20));
  const latest = {
    ...task,
    stage: 'committed' as const,
    explicitStage: 'committed' as const,
    area: 'personal' as const,
    deadline: on(12),
    leadDays: 3,
    etag: 'after-refresh',
  };
  refresh(latest);
  expect(shown(screen.getByLabelText('Planning'))).toBe('If there’s room this week');
  expect(shown(screen.getByLabelText('Work / Personal'))).toBe('Personal');
  expect(shown(screen.getByLabelText('Deadline'))).toBe(dayLabel(on(20), undefined, 'en'));
  expect(shown(screen.getByLabelText('Start ahead'))).toBe('3 days');
  expect(screen.getAllByRole('alert')).toHaveLength(2);
  for (const button of screen.getAllByRole('button', { name: 'Save' })) {
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
  }
  expect(update).not.toHaveBeenCalled();
  expect(lead).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole('button', { name: 'Use latest values' })[0]!);
  expect(shown(screen.getByLabelText('Planning'))).toBe('Committed');
  fireEvent.click(screen.getByRole('button', { name: 'Keep my changes' }));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[1]!);
  await waitFor(() => expect(lead).toHaveBeenCalledExactlyOnceWith(latest, on(20), 3));
  expect(update).not.toHaveBeenCalled();
});

it('saves only edited planning fields after unrelated refreshes and forgets an edit once it is current', async () => {
  const { task, update, refresh } = await refreshedEditor();
  await choose(screen.getByLabelText('Planning'), 'If there’s room this week');
  const latest = { ...task, area: 'personal' as const, etag: 'after-refresh' };
  refresh(latest);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]!);
  await waitFor(() => expect(update).toHaveBeenCalledExactlyOnceWith(latest, { stage: 'weekly' }));
  // A successful write's re-read shows the chosen value; a later external change should follow.
  refresh({
    ...latest,
    stage: 'weekly',
    explicitStage: 'weekly',
    etag: 'saved',
  });
  refresh({
    ...latest,
    stage: 'committed',
    explicitStage: 'committed',
    etag: 'later-change',
  });
  expect(shown(screen.getByLabelText('Planning'))).toBe('Committed');
  expect((screen.getAllByRole('button', { name: 'Save' })[0] as HTMLButtonElement).disabled).toBe(true);
});

it('starts editing another field from its newly refreshed value', async () => {
  const { task, update, refresh } = await refreshedEditor();
  await choose(screen.getByLabelText('Planning'), 'If there’s room this week');
  const latest = { ...task, area: 'personal' as const, etag: 'after-refresh' };
  refresh(latest);
  // Area was not being edited during the refresh; changing it now starts from Personal.
  await choose(screen.getByLabelText('Work / Personal'), 'Unassigned');
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]!);
  await waitFor(() =>
    expect(update).toHaveBeenCalledExactlyOnceWith(latest, {
      stage: 'weekly',
      area: 'unassigned',
    }),
  );
});
