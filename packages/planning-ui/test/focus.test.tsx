import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createPrototype, describeError } from './fixture';
import { App } from '../src/App';
import { FocusView } from '../src/FocusView';
import type { PlusData } from '../src/model';
import { readableDate } from '../src/PlanningCalendar';
import { choose, optionsOf, settle, shown } from './setup';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("shows cleaned parent context, and a task Plan does not list from Tasks' read, with execution controls only", async () => {
  const { plan, focus } = await createPrototype().load();
  const parent = plan.tasks.find((task) => task.id === 'release')!;
  parent.title = '[TASK] Synthetic outcome <k:synthetic.root>';
  plan.tasks.push({
    ...parent,
    id: 'phase',
    parentId: parent.id,
    title: '[TASK] Synthetic phase <k:synthetic.phase>',
    stage: 'none',
  });
  const child = plan.tasks.find((task) => task.id === 'copy')!;
  child.parentId = 'phase';
  child.title = '[TASK] Synthetic leaf <k:synthetic.leaf>';
  focus.taskIds.push('unlisted');
  focus.tasks['unlisted'] = {
    title: 'Synthetic unlisted step',
    parentId: 'elsewhere',
    parentTitle: '[TASK] Synthetic other outcome',
    estimatedMinutes: 15,
    completed: false,
  };
  const onTimer = vi.fn();
  const complete = vi.fn();
  render(
    <FocusView
      plan={plan}
      focus={focus}
      language="en"
      busy={false}
      editTask={vi.fn()}
      complete={complete}
      onOpenPlan={vi.fn()}
      onTimer={onTimer}
      actions={createPrototype()}
      run={vi.fn()}
      onOpenTask={vi.fn()}
    />,
  );
  const context = screen.getByText('Synthetic outcome', { exact: true });
  expect(context.getAttribute('title')).toBe('Synthetic outcome › Synthetic phase');
  expect(
    within(screen.getByRole('list', { name: "Today's steps" })).getByText('Synthetic leaf', { exact: true }),
  ).toBeTruthy();
  expect(screen.queryByText(/\[TASK\]|<k:/)).toBeNull();
  expect(screen.getByText('Synthetic unlisted step', { exact: true })).toBeTruthy();
  expect(screen.getByText('Synthetic other outcome', { exact: true })).toBeTruthy();
  expect(document.querySelector('[data-task-id="unlisted"] .plus-focus-estimate')!.textContent).toBe('Est. 15m');
  expect(
    screen.queryByRole('button', {
      name: 'Complete task: Synthetic unlisted step',
    }),
  ).toBeNull();
  expect(
    screen.queryByRole('button', {
      name: /Choose tasks|Drag step|Remove from day|Move up|Move down/,
    }),
  ).toBeNull();
  // The only choice is the timer's length, and counting up comes first.
  expect(
    [...document.querySelectorAll('[aria-haspopup="listbox"]')].map((select) => select.getAttribute('aria-label')),
  ).toEqual(['Timer duration: Count up']);
  const length = screen.getByRole('button', { name: /^Timer duration/u });
  expect(optionsOf(length)).toEqual(['Count up', '25 min', '50 min']);
  expect(shown(length)).toBe('Count up');
  fireEvent.click(screen.getByRole('button', { name: 'Start: Synthetic leaf' }));
  expect(screen.getByRole('button', { name: 'Start: Synthetic leaf' }).textContent).toBe('Start');
  // Counting up unless a pomodoro is chosen, with the area the step takes from its outcome.
  expect(onTimer).toHaveBeenLastCalledWith('start', 'copy', undefined, 'work');
  await choose(length, '25 min');
  fireEvent.click(screen.getByRole('button', { name: 'Start: Synthetic leaf' }));
  expect(onTimer).toHaveBeenLastCalledWith('start', 'copy', 25 * 60, 'work');
  expect(complete).not.toHaveBeenCalled();
});

it('shows one logged time per card, ticking while its session runs, and distinct pause, resume and stop controls', async () => {
  const { plan, focus } = await createPrototype().load();
  vi.useFakeTimers({ now: Date.parse('2026-10-13T12:00:05Z') });
  focus.timer = {
    taskId: 'copy',
    day: focus.date,
    area: 'work',
    status: 'running',
    elapsedSeconds: 80,
    startedAt: new Date(Date.now() - 5000).toISOString(),
    etag: 'synthetic-timer-2',
  };
  // A record saved earlier today counts too.
  focus.entries = [
    {
      id: 'earlier',
      taskId: 'copy',
      date: focus.date,
      seconds: 10 * 60,
      source: 'timer',
      startedAt: '2026-10-13T16:00:00Z',
      area: 'work',
      etag: '1',
    },
  ];
  const onTimer = vi.fn();
  const complete = vi.fn();
  const props = {
    plan,
    focus,
    language: 'en' as const,
    busy: false,
    editTask: vi.fn(),
    complete,
    onOpenPlan: vi.fn(),
    onTimer,
    actions: createPrototype(),
    run: vi.fn(),
    onOpenTask: vi.fn(),
  };
  const { rerender } = render(<FocusView {...props} />);
  const card = document.querySelector('[data-task-id="copy"]')!;
  const logged = () => card.querySelector('.plus-focus-logged')!.firstChild!.textContent;
  // The card's one time number: saved and running time, as a clock while the session lasts.
  expect(card.querySelectorAll('output')).toHaveLength(0);
  expect(logged()).toBe('11:25 logged');
  expect(card.querySelector('.plus-focus-block-footer')!.textContent).toMatch(/^Est\. 30m·11:25 logged/u);
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(logged()).toBe('11:28 logged');
  const pause = screen.getByRole('button', {
    name: 'Pause: Write the introduction',
  });
  expect(pause.textContent).toBe('Pause');
  fireEvent.click(pause);
  expect(onTimer).toHaveBeenLastCalledWith('pause', 'copy');
  rerender(
    <FocusView
      {...props}
      focus={{
        ...focus,
        timer: { ...focus.timer, status: 'paused', elapsedSeconds: 85 },
      }}
    />,
  );
  expect(logged()).toBe('11:25 logged');
  const resume = screen.getByRole('button', {
    name: 'Resume: Write the introduction',
  });
  expect(resume.textContent).toBe('Resume');
  fireEvent.click(resume);
  expect(onTimer).toHaveBeenLastCalledWith('resume', 'copy');
  const stop = screen.getByRole('button', {
    name: 'Stop session: Write the introduction',
  });
  expect(stop.textContent).toBe('Stop');
  fireEvent.click(stop);
  expect(onTimer).toHaveBeenLastCalledWith('stop', 'copy');
  expect(complete).not.toHaveBeenCalled();
  rerender(<FocusView {...props} focus={{ ...focus, timer: undefined }} />);
  expect(logged()).toBe('10m logged');
  expect(within(screen.getByRole('list', { name: "Today's steps" })).getByText('Write the introduction')).toBeTruthy();
  // A card with nothing logged offers to log time.
  expect(
    screen.getByRole('button', {
      name: 'Log time (Outline three questions for the check-in)',
    }),
  ).toBeTruthy();
});

it('sends an empty today queue back to Plan instead of presenting another task picker', async () => {
  const { plan, focus } = await createPrototype().load();
  focus.taskIds = [];
  const onOpenPlan = vi.fn();
  render(
    <FocusView
      plan={plan}
      focus={focus}
      language="en"
      busy={false}
      editTask={vi.fn()}
      complete={vi.fn()}
      onOpenPlan={onOpenPlan}
      onTimer={vi.fn()}
      actions={createPrototype()}
      run={vi.fn()}
      onOpenTask={vi.fn()}
    />,
  );
  expect(screen.getByText('No steps planned for today.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Adjust plan' }));
  expect(onOpenPlan).toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Choose tasks' })).toBeNull();
});

it("offers today's due tasks while today is empty, and leaves planning them to the host", async () => {
  const actions = createPrototype();
  const { plan, focus } = await actions.load();
  focus.taskIds = [];
  for (const task of plan.tasks) task.due = '';
  const parent = plan.tasks.find((task) => plan.tasks.some((child) => child.parentId === task.id))!;
  parent.due = plan.today;
  parent.title = 'Synthetic due outcome';
  const planToday = vi.fn(() => Promise.resolve());
  const editTask = vi.fn();
  const props = {
    plan,
    focus,
    language: 'en' as const,
    busy: false,
    editTask,
    complete: vi.fn(),
    onOpenPlan: vi.fn(),
    onTimer: vi.fn(),
    actions: { ...actions, planToday },
    run: vi.fn(async (operation: () => Promise<unknown>) => Boolean(await operation()) || true),
    onOpenTask: vi.fn(),
  };
  const { rerender } = render(<FocusView {...props} />);
  const due = within(screen.getByRole('region', { name: 'Due today' }));
  fireEvent.click(due.getByRole('button', { name: 'Do today: Synthetic due outcome' }));
  // Plan holds a step of it, which is what goes in.
  expect(planToday).toHaveBeenCalledWith(parent, true);
  fireEvent.click(due.getByRole('button', { name: 'Synthetic due outcome' }));
  expect(editTask).toHaveBeenCalledWith(parent);
  // Nothing due, or another day, offers nothing.
  parent.due = '';
  rerender(<FocusView {...props} plan={{ ...plan }} />);
  expect(screen.queryByRole('region', { name: 'Due today' })).toBeNull();
});

it('starts a step whose outcome has no area as unassigned, which Tasks keeps as no area', async () => {
  const { plan, focus } = await createPrototype().load();
  for (const task of plan.tasks) if (task.id === 'copy' || task.id === 'release') task.area = 'unassigned';
  const onTimer = vi.fn();
  render(
    <FocusView
      plan={plan}
      focus={focus}
      language="en"
      busy={false}
      editTask={vi.fn()}
      complete={vi.fn()}
      onOpenPlan={vi.fn()}
      onTimer={onTimer}
      actions={createPrototype()}
      run={vi.fn()}
      onOpenTask={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Start: Write the introduction' }));
  expect(onTimer).toHaveBeenCalledWith('start', 'copy', undefined, 'unassigned');
});

it("shows the day's completed steps after the open ones only while Completed is checked, off on every visit", async () => {
  const actions = createPrototype();
  const { plan } = await actions.load();
  // "copy" was completed from today's queue earlier, with 35 minutes logged.
  await actions.completeTask(
    plan.tasks.find((task) => task.id === 'copy')!,
    'synthetic-request',
    '2026-10-13',
  );
  await actions.addEntry({
    taskId: 'copy',
    date: '2026-10-13',
    seconds: 35 * 60,
    area: 'work',
  });
  const onOpenTask = vi.fn();
  const props = {
    actions,
    language: 'en' as const,
    onOpenTask,
    describeError,
  };
  const mounted = render(<App {...props} view="focus" />);
  // The header's checkbox shows before the day is read; the queue only once it is.
  const queue = await screen.findByRole('list', { name: "Today's steps" });
  const toggle = screen.getByRole('checkbox', { name: 'Completed' });
  expect((toggle as HTMLInputElement).checked).toBe(false);
  expect(queue.querySelector('[data-task-id="copy"]')).toBeNull();
  expect(document.querySelector('[data-task-id="copy"]')).toBeNull();
  // No "completed today" line replaces it.
  expect(screen.queryByText(/completed today/u)).toBeNull();
  fireEvent.click(toggle);
  const done = document.querySelector<HTMLElement>('[data-task-id="copy"]')!;
  // After the queue, in a list of their own, with the real title and the time logged.
  expect(queue.contains(done)).toBe(false);
  expect(queue.compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(done.closest('ul')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Completed' })).toBeTruthy();
  expect(done.querySelector('[role="img"]')!.getAttribute('aria-label')).toBe('Completed');
  expect(done.querySelector('.plus-focus-block-footer')!.textContent).toMatch(/^Est\. 30m·35m logged/u);
  // No Start, no complete; its title opens Tasks' own dialog.
  expect(done.querySelectorAll('.plus-focus-timer-action')).toHaveLength(0);
  fireEvent.click(within(done).getByRole('button', { name: 'Write the introduction' }));
  expect(onOpenTask).toHaveBeenCalledWith('copy');
  // Leaving Focus and coming back, or a new visit, starts unchecked again.
  mounted.rerender(<App {...props} view="plan" />);
  mounted.rerender(<App {...props} view="focus" />);
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Completed' }).checked).toBe(false);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Completed' }));
  mounted.unmount();
  render(<App {...props} view="focus" />);
  expect(
    (
      await screen.findByRole<HTMLInputElement>('checkbox', {
        name: 'Completed',
      })
    ).checked,
  ).toBe(false);
  expect(document.querySelector('[data-task-id="copy"]')).toBeNull();
});

/** FocusView's props around today (2026-10-13), with "layout" logged 20 minutes on Monday. */
async function views() {
  const actions = createPrototype();
  await actions.addEntry({
    taskId: 'layout',
    date: '2026-10-12',
    seconds: 20 * 60,
    area: 'work',
  });
  const { plan, focus } = await actions.load();
  const onNavigate = vi.fn();
  return {
    onNavigate,
    props: {
      plan,
      focus,
      language: 'en' as const,
      busy: false,
      editTask: vi.fn(),
      complete: vi.fn(),
      onOpenPlan: vi.fn(),
      onTimer: vi.fn(),
      actions,
      run: vi.fn(),
      onOpenTask: vi.fn(),
      onNavigate,
    },
  };
}

it("shows another day read-only, where a past day's records still change and a future day has nothing to log", async () => {
  const { props, onNavigate } = await views();
  const { rerender } = render(<FocusView {...props} date="2026-10-12" />);
  const past = await screen.findByRole('list', {
    name: `Steps: ${readableDate('2026-10-12', 'en')}`,
  });
  expect(within(past).getByText('Check the layout on a phone')).toBeTruthy();
  // No Start, no completion, no timer and no drag grip; the plan is still one click away.
  expect(
    screen.queryByRole('button', {
      name: /^(Start|Complete task|Move step):/u,
    }),
  ).toBeNull();
  expect(screen.queryByRole('button', { name: /^Timer duration/u })).toBeNull();
  expect(screen.getByRole('button', { name: 'Adjust plan' })).toBeTruthy();
  expect(
    screen.getByRole('button', {
      name: '20m logged (Check the layout on a phone)',
    }),
  ).toBeTruthy();
  rerender(<FocusView {...props} date="2026-10-14" />);
  const future = await screen.findByRole('list', {
    name: `Steps: ${readableDate('2026-10-14', 'en')}`,
  });
  expect(within(future).getByText('Clear out the old development branch')).toBeTruthy();
  expect(future.querySelector('.plus-focus-block-footer')!.textContent).toBe('Not estimated');
  // The dates move by a day, and Today comes back.
  fireEvent.click(screen.getByRole('button', { name: 'Previous day' }));
  expect(onNavigate).toHaveBeenLastCalledWith('2026-10-13');
  fireEvent.click(screen.getByRole('button', { name: 'Next day' }));
  expect(onNavigate).toHaveBeenLastCalledWith('2026-10-15');
  fireEvent.click(screen.getByRole('button', { name: 'Today' }));
  expect(onNavigate).toHaveBeenLastCalledWith('2026-10-13');
  expect(screen.queryByRole('tab')).toBeNull();
  rerender(<FocusView {...props} date="2026-10-15" />);
  expect(await screen.findByText('No steps planned for this day.')).toBeTruthy();
});

it("keeps a day's records of steps that left its queue under Other time, where they still change", async () => {
  const { props } = await views();
  // Monday's step moved on after its 20 minutes; today has 15 minutes on Wednesday's step.
  await props.actions.removeFromDay('layout', '2026-10-12');
  await props.actions.addEntry({
    taskId: 'cleanup',
    date: '2026-10-13',
    seconds: 15 * 60,
    area: 'work',
  });
  const { focus } = await props.actions.load();
  const { rerender } = render(<FocusView {...props} focus={focus} date="2026-10-12" />);
  expect(await screen.findByText('No steps planned for this day.')).toBeTruthy();
  let other = screen.getByRole('region', { name: 'Other time' });
  expect(
    within(other).getByRole('button', {
      name: '20m logged (Check the layout on a phone)',
    }),
  ).toBeTruthy();
  // Today: the card follows the open queue, read-only, and the summary adds up with it.
  rerender(<FocusView {...props} focus={focus} />);
  const queue = await screen.findByRole('list', { name: "Today's steps" });
  expect(queue.querySelector('[data-task-id="cleanup"]')).toBeNull();
  other = screen.getByRole('region', { name: 'Other time' });
  expect(queue.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    within(other).getByRole('button', {
      name: '15m logged (Clear out the old development branch)',
    }),
  ).toBeTruthy();
  expect(
    within(other).queryByRole('button', {
      name: /^(Start|Complete task|Move step):/u,
    }),
  ).toBeNull();
  expect(document.querySelector('.plus-focus-totals')!.textContent).toContain('15m logged');
});

it('keeps Focus daily, opens statistics separately, rereads a past day after writes, and offers a retry', async () => {
  const actions = createPrototype();
  const readFocus = vi.spyOn(actions, 'readFocus');
  const onOpenGtd = vi.fn();
  render(
    <App
      actions={actions}
      language="en"
      onOpenTask={vi.fn()}
      describeError={describeError}
      onOpenGtd={onOpenGtd}
      view="focus"
    />,
  );
  const start = await screen.findByRole('button', {
    name: 'Start: Write the introduction',
  });
  await settle(() => {
    fireEvent.click(start);
  });
  const subtitle = () => document.querySelector('.plus-subtitle')!.textContent;
  expect(subtitle()).toBe(`${readableDate('2026-10-13', 'en')} · America/Los_Angeles`);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Today' }).disabled).toBe(true);
  readFocus.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByRole('button', { name: 'Previous day' }));
  expect(subtitle()).toBe(`${readableDate('2026-10-12', 'en')} · America/Los_Angeles`);
  const failed = await screen.findByText("Couldn't load these days.");
  // Today's list stays, dimmed and out of reach, until the day arrives.
  expect(document.querySelector('.plus-focus-range.is-loading')!.hasAttribute('inert')).toBe(true);
  fireEvent.click(within(failed.parentElement!).getByRole('button', { name: 'Refresh' }));
  expect(
    await screen.findByRole('list', {
      name: `Steps: ${readableDate('2026-10-12', 'en')}`,
    }),
  ).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Today' }).disabled).toBe(false);
  expect(screen.getByRole('checkbox', { name: 'Completed' })).toBeTruthy();
  expect(screen.queryByRole('tab')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'View statistics' }));
  expect(onOpenGtd).toHaveBeenCalledExactlyOnceWith('time');
  const dayReads = () => readFocus.mock.calls.filter(([day]) => day === '2026-10-12').length;
  expect(dayReads()).toBe(2);
  // Stopping today's timer from its bar also refreshes the historical day on screen.
  await settle(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Stop session' }));
  });
  await vi.waitFor(() => expect(dayReads()).toBe(3));
});

it('opens the day selected from statistics and keeps daily navigation local', async () => {
  const actions = createPrototype();
  const readFocus = vi.spyOn(actions, 'readFocus');
  const props = {
    actions,
    language: 'en' as const,
    onOpenTask: vi.fn(),
    describeError,
    view: 'focus' as const,
    focusDay: '2026-10-12',
  };
  const { rerender } = render(<App {...props} />);
  await screen.findByRole('list', {
    name: `Steps: ${readableDate('2026-10-12', 'en')}`,
  });
  expect(readFocus).toHaveBeenLastCalledWith('2026-10-12');
  fireEvent.click(screen.getByRole('button', { name: 'Next day' }));
  await screen.findByRole('list', { name: "Today's steps" });
  expect(document.querySelector('.plus-subtitle')!.textContent).toContain(readableDate('2026-10-13', 'en'));
  // A fresh GTD selection works while the page remains mounted for its mini timer.
  rerender(<App {...props} focusDay="2026-10-14" />);
  await screen.findByRole('list', {
    name: `Steps: ${readableDate('2026-10-14', 'en')}`,
  });
  expect(readFocus).toHaveBeenLastCalledWith('2026-10-14');
  rerender(<App {...props} background focusDay="2026-10-14" />);
  rerender(<App {...props} focusDay="2026-10-14" />);
  await screen.findByRole('list', {
    name: `Steps: ${readableDate('2026-10-14', 'en')}`,
  });
});

/** Focus as PlanningApp shows it, with a session of `timer`'s facts. */
async function mountSession(timer: Partial<NonNullable<PlusData['focus']['timer']>>) {
  const actions = createPrototype();
  const data = await actions.load();
  data.focus.timer = {
    taskId: 'copy',
    day: data.focus.date,
    area: 'work',
    status: 'paused',
    elapsedSeconds: 0,
    startedAt: '2026-10-13T12:00:00Z',
    etag: 'synthetic-timer',
    ...timer,
  };
  actions.load = vi.fn().mockResolvedValue(data);
  render(<App actions={actions} view="focus" language="en" onOpenTask={() => {}} describeError={describeError} />);
  await screen.findByRole('list', { name: "Today's steps" });
}

it('keeps a session begun yesterday on the session card after midnight, with no Start beside it', async () => {
  await mountSession({ taskId: 'outline', day: '2026-10-12', status: 'running' });
  const card = within(screen.getByRole('region', { name: 'In focus' }));
  expect(card.getAllByRole('button').map((button) => button.textContent)).toEqual(['Pause', 'Done', 'Stop']);
  const starts = screen.getAllByRole<HTMLButtonElement>('button', { name: /^Start: /u });
  expect(starts.every((start) => start.disabled)).toBe(true);
  // Its step stands out in today's queue as well; its time still counts on the day it began.
  const step = document.querySelector('[data-task-id="outline"]')!;
  expect(step.querySelector('.plus-focus-status')!.textContent).toBe('Now');
  expect(step.querySelector('.plus-focus-logged')!.textContent).toContain('Log time');
});

it("fills both rings to the step's estimate, as the card's caption says", async () => {
  // The introduction is estimated at 30 minutes.
  await mountSession({ elapsedSeconds: 15 * 60 });
  expect(screen.getByText('of 30m planned')).toBeTruthy();
  const arcs = [...document.querySelectorAll('.plus-focus-ring-value')];
  expect(arcs.map((arc) => arc.getAttribute('stroke-dasharray'))).toEqual(['500 1000', '500 1000']);
});

it('opens with the timer length the host kept, and hands it a new choice', async () => {
  const actions = createPrototype();
  const timer = vi.spyOn(actions, 'timer');
  const onTimerSeconds = vi.fn();
  render(
    <App
      actions={actions}
      view="focus"
      language="en"
      onOpenTask={() => {}}
      describeError={describeError}
      timerSeconds={25 * 60}
      onTimerSeconds={onTimerSeconds}
    />,
  );
  const length = await screen.findByRole('button', { name: /^Timer duration/u });
  expect(shown(length)).toBe('25 min');
  await choose(length, '50 min');
  expect(onTimerSeconds).toHaveBeenLastCalledWith(50 * 60);
  fireEvent.click(screen.getByRole('button', { name: 'Start: Write the introduction' }));
  await vi.waitFor(() =>
    expect(timer).toHaveBeenCalledWith('start', 'copy', expect.anything(), { targetSeconds: 50 * 60, area: 'work' }),
  );
});
