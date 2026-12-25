import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App, type PlanningAppProps } from '../src/App';
import { FocusBlock } from '../src/FocusBlock';
import type { FocusState, PlusActions, PlusData, TimerOptions, TimerSnapshot } from '../src/model';
import type { TimerAsk } from '../src/useTimerAsk';
import { settle, stubPictureInPicture } from './setup';
import { describeError } from './fixture';

// "Still going?" on the web's surfaces and what they send. The rules themselves are pinned by the shared fixture in
// tasks/web/src/timer-ask.test.ts. The clock is fake; the fake Tasks keeps the one timer, with synthetic titles.
type Timer = NonNullable<FocusState['timer']>;
const NOW = Date.parse('2026-10-20T16:58:00Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const QUESTION = 'Started 13:46. Still going?';

const renders = vi.hoisted(() => ({ blocks: 0 }));
vi.mock('@ziyixi/planning-ui/FocusBlock', async (original) => {
  const actual = await original<typeof import('../src/FocusBlock')>();
  return {
    ...actual,
    FocusBlock: (props: Parameters<typeof actual.FocusBlock>[0]) => {
      renders.blocks++;
      return actual.FocusBlock(props);
    },
  };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as { documentPictureInPicture?: unknown }).documentPictureInPicture;
  delete (window as { IdleDetector?: unknown }).IdleDetector;
  delete (navigator as { permissions?: unknown }).permissions;
  document.querySelectorAll('iframe').forEach((frame) => frame.remove());
});

/** A count-up started 3 h 12 min ago that asked after 90 minutes and is suggested 45. */
const running = (value: Partial<Timer> = {}): Timer => ({
  taskId: 'step',
  day: '2026-10-20',
  area: 'work',
  status: 'running',
  elapsedSeconds: 0,
  startedAt: iso(NOW - 192 * MIN),
  sessionStartedAt: iso(NOW - 192 * MIN),
  askAfterSeconds: 90 * 60,
  suggestedSeconds: 45 * 60,
  etag: 'e1',
  ...value,
});
function data(timer: Timer = running(), listed = true): PlusData {
  const task = {
    projectId: 'inbox',
    planningFlags: [],
    area: 'work' as const,
    stage: 'none' as const,
    priority: 1,
    deadline: '',
    due: '',
    leadDays: 0,
    etag: '1',
    mustStart: false,
    missingLead: false,
  };
  const tasks = [
    { ...task, id: 'outcome', title: 'Synthetic outcome', parentId: '' },
    { ...task, id: 'step', title: 'Synthetic step', parentId: 'outcome', kind: 'step' as const },
    { ...task, id: 'other', title: 'Another step', parentId: 'outcome', kind: 'step' as const },
  ];
  return {
    plan: {
      tasks: listed ? tasks : tasks.filter(({ id }) => id !== 'step'),
      week: '2026-10-19',
      today: '2026-10-20',
      timezone: 'UTC',
      nextWeekTaskIds: [],
      dependencies: [],
      weeklyBets: [],
      laneOrders: {},
    },
    focus: {
      date: '2026-10-20',
      taskIds: ['step', 'other'],
      completedTaskIds: [],
      entries: [],
      timerEtag: timer.etag,
      estimates: {},
      tasks: {},
      timer,
    },
    days: [],
  };
}
/** Tasks' one timer: Still going asks again later, Pause and Resume keep the session, and a Stop ends it. */
function fakeTimer(start: Timer) {
  let timer = start;
  let etag = 1;
  return vi.fn(
    (action: string, _taskId: string, _focus: FocusState, { at }: TimerOptions = {}): Promise<TimerSnapshot> => {
      const next = `e${++etag}`;
      const counted = (Date.now() - Date.parse(timer.startedAt)) / 1000;
      if (action === 'keep') timer = { ...timer, askAfterSeconds: counted + 90 * 60, etag: next };
      else if (action === 'pause')
        timer = { ...timer, status: 'paused', elapsedSeconds: counted, pausedAt: at ?? iso(Date.now()), etag: next };
      else if (action === 'resume') timer = { ...timer, status: 'running', startedAt: iso(Date.now()), etag: next };
      else return Promise.resolve({ timerEtag: next });
      return Promise.resolve({ timerEtag: next, timer });
    },
  );
}
/** The app over a fake Tasks that keeps its session until a Stop or a completion is confirmed. */
async function mount(loaded = data(), props: Partial<PlanningAppProps> = {}, more: Partial<PlusActions> = {}) {
  const load = vi.fn().mockResolvedValue(loaded);
  const timer = fakeTimer(loaded.focus.timer!);
  const completeTask = vi.fn().mockResolvedValue(undefined);
  const actions = { load, timer, completeTask, ...more } as unknown as PlusActions;
  const base: PlanningAppProps = {
    actions,
    view: 'focus',
    language: 'en',
    onOpenTask: vi.fn(),
    describeError,
    ...props,
  };
  const view = render(<App {...base} />);
  await settle(() => {});
  return {
    load,
    timer: actions.timer as ReturnType<typeof fakeTimer>,
    completeTask: actions.completeTask as typeof completeTask,
    rerender: (next: Partial<PlanningAppProps>) => view.rerender(<App {...base} {...next} />),
  };
}
const press = (button: Element) => settle(() => fireEvent.click(button));
/** Time passes as on a computer that is awake: every timer that falls due runs. */
const pass = (ms: number) => settle(() => vi.advanceTimersByTime(ms));
const bar = () => within(screen.getByRole('complementary', { name: 'Focus' }));
const hero = () => within(screen.getByRole('region', { name: 'In focus' }));
/** The chosen time in a surface's choices. */
const chosen = (surface: ReturnType<typeof bar>) =>
  within(surface.getByRole('group', { name: 'Time to log' })).getByRole('button', { pressed: true }).textContent;
/** What the page's live regions say. */
const spoken = () => screen.getAllByRole('status').map((region) => region.textContent);

it('the question appears as the counted time gets there, without a read, and rerenders no card before', async () => {
  const page = await mount(data(running({ startedAt: iso(NOW - 90 * MIN + 5000) })));
  expect(bar().getByText('In focus')).toBeTruthy();
  expect(bar().getByText('1:29:55')).toBeTruthy();
  const reads = page.load.mock.calls.length;
  const before = renders.blocks;
  await pass(4000);
  expect(renders.blocks).toBe(before);
  expect(bar().queryByRole('group', { name: 'Time to log' })).toBeNull();
  await pass(1000);
  expect(bar().getByText(QUESTION)).toBeTruthy();
  expect(spoken()).toContain(QUESTION);
  const asked = renders.blocks;
  await pass(20_000);
  expect(renders.blocks).toBe(asked);
  expect(page.load).toHaveBeenCalledTimes(reads);
  expect(page.timer).not.toHaveBeenCalled();
});

it('a computer that slept through the time to ask shows the question a moment after it wakes', async () => {
  await mount(data(running({ startedAt: iso(NOW - 10 * MIN) })));
  expect(bar().queryByRole('group', { name: 'Time to log' })).toBeNull();
  // Asleep, the clock goes on and no timer runs.
  vi.setSystemTime(NOW + 182 * MIN);
  await pass(1000);
  expect(bar().getByText(QUESTION)).toBeTruthy();
  expect(bar().getByRole('button', { name: 'Still going' })).toBeTruthy();
});

it('a computer that slept past midnight says the session started yesterday before the page reads the new day', async () => {
  const start = NOW + 247 * MIN;
  vi.setSystemTime(start);
  await mount(data(running({ startedAt: iso(start), sessionStartedAt: iso(start) })));
  vi.setSystemTime(Date.parse('2026-10-21T07:00:00Z'));
  await pass(1000);
  expect(bar().getByText('Started yesterday 21:05. Still going?')).toBeTruthy();
});

it('the bar asks above its row, shows the time to log instead of the clock, and offers no Pause', async () => {
  const page = await mount(data(), { background: true });
  expect(bar().getByText(QUESTION).className).toBe('plus-away-question');
  const times = within(bar().getByRole('group', { name: 'Time to log' }));
  expect(times.getAllByRole('button').map((button) => button.textContent)).toEqual(['45m', '1h', '1h 15m', 'All']);
  expect(chosen(bar())).toBe('45m');
  expect(bar().getByText('45m to log')).toBeTruthy();
  expect(screen.getByRole('complementary').querySelector('output')).toBeNull();
  expect(bar().queryByText(/\d:\d\d:\d\d/u)).toBeNull();
  for (const name of ['Pause', 'Resume']) expect(bar().queryByRole('button', { name })).toBeNull();
  expect(bar().getByRole('button', { name: 'Stop session' }).title).toBe('Stop and save 45m');
  expect(bar().getByRole('button', { name: 'Complete task' }).title).toBe('Save 45m and complete the step');
  await press(times.getByRole('button', { name: 'All: 3h 12m' }));
  expect(bar().getByText('3h 12m to log')).toBeTruthy();
  // All goes on counting whole minutes, and what is sent is what the bar then says.
  await pass(MIN);
  expect(bar().getByText('3h 13m to log')).toBeTruthy();
  await press(bar().getByRole('button', { name: 'Stop session' }));
  expect(page.timer).toHaveBeenCalledExactlyOnceWith('stop', 'step', expect.objectContaining({ timerEtag: 'e1' }), {
    recordedSeconds: 193 * 60,
  });
  expect(screen.queryByRole('complementary')).toBeNull();
});

it('one choice is shared by the bar, the session card and the mini timer, and Still going brings the clock back', async () => {
  const { windows } = stubPictureInPicture();
  const page = await mount();
  await press(bar().getByRole('button', { name: 'Mini timer' }));
  const mini = within(windows[0]!.document.body);
  expect(hero().getByText('Still going?').className).toContain('pc-tag');
  expect(hero().getByText(QUESTION)).toBeTruthy();
  expect(hero().getByText('to log').parentElement?.querySelector('strong')?.textContent).toBe('45m');
  await press(hero().getByRole('button', { name: '1h 15m' }));
  expect(chosen(bar())).toBe('1h 15m');
  expect(hero().getByText('to log').parentElement?.querySelector('strong')?.textContent).toBe('1h 15m');
  expect(hero().getByRole('button', { name: 'Stop session: Synthetic step' }).title).toBe('Stop and save 1h 15m');
  expect(mini.getByRole('button', { name: 'Stop and save 1h 15m: Synthetic step' }).textContent).toBe('1h 15m');
  await press(mini.getByRole('button', { name: 'Still going: Synthetic step' }));
  expect(page.timer).toHaveBeenCalledExactlyOnceWith('keep', 'step', expect.objectContaining({ timerEtag: 'e1' }), {
    targetSeconds: undefined,
    area: undefined,
  });
  // The clock is back everywhere.
  expect(bar().getByText('3:12:00')).toBeTruthy();
  expect(hero().getByRole('button', { name: 'Pause: Synthetic step' })).toBeTruthy();
  expect(mini.getByRole('timer').textContent).toBe('3:12:00');
});

it('asked again after Still going, the session starts from its suggestion, not the earlier choice', async () => {
  const page = await mount(data(running({ startedAt: iso(NOW - 90 * MIN), sessionStartedAt: iso(NOW - 90 * MIN) })));
  await press(bar().getByRole('button', { name: '1h' }));
  await press(bar().getByRole('button', { name: 'Still going' }));
  expect(bar().queryByRole('group', { name: 'Time to log' })).toBeNull();
  await pass(90 * MIN);
  expect(chosen(bar())).toBe('45m');
  await press(bar().getByRole('button', { name: 'Stop session' }));
  expect(page.timer).toHaveBeenLastCalledWith('stop', 'step', expect.objectContaining({ timerEtag: 'e2' }), {
    recordedSeconds: 45 * 60,
  });
});

it('the session card asks, with Done first; Done saves the chosen time, then completes the step', async () => {
  const order: string[] = [];
  const page = await mount();
  page.timer.mockImplementation((action) => {
    order.push(action);
    return Promise.resolve({ timerEtag: 'e2' });
  });
  page.completeTask.mockImplementation(() => {
    order.push('complete');
    return Promise.resolve();
  });
  const actions = screen.getByRole('region', { name: 'In focus' }).querySelectorAll('.plus-focus-hero-actions button');
  expect([...actions].map((button) => button.textContent)).toEqual(['Done', 'Stop', 'Still going']);
  expect(actions[0]!.getAttribute('data-kind')).toBe('primary');
  expect(actions[0]!.getAttribute('title')).toBe('Save 45m and complete the step');
  await press(hero().getByRole('button', { name: '1h' }));
  await press(hero().getByRole('button', { name: 'Done: Synthetic step' }));
  expect(order).toEqual(['stop', 'complete']);
  expect(page.timer).toHaveBeenCalledExactlyOnceWith('stop', 'step', expect.objectContaining({ timerEtag: 'e1' }), {
    recordedSeconds: 60 * 60,
  });
  expect(page.completeTask).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: 'step' }),
    expect.any(String),
    '2026-10-20',
  );
});

it('a Stop that is refused completes nothing; one that was saved is not sent again when the completion fails', async () => {
  const stopped = vi
    .fn<PlusActions['timer']>()
    .mockRejectedValueOnce(new Error('Synthetic offline'))
    .mockResolvedValue({ timerEtag: 'e2' });
  const completeTask = vi.fn().mockRejectedValueOnce(new Error('Synthetic refusal')).mockResolvedValue(undefined);
  await mount(data(), {}, { timer: stopped, completeTask });
  await press(bar().getByRole('button', { name: 'Complete task' }));
  expect(stopped).toHaveBeenCalledTimes(1);
  expect(completeTask).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('Synthetic offline');
  // The page still shows the session, so Complete stops it, and the refused completion leaves it stopped.
  await press(bar().getByRole('button', { name: 'Complete task' }));
  expect(stopped).toHaveBeenCalledTimes(2);
  expect(completeTask).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('alert').textContent).toContain('Synthetic refusal');
  await press(bar().getByRole('button', { name: 'Complete task' }));
  expect(stopped).toHaveBeenCalledTimes(2);
  expect(completeTask).toHaveBeenCalledTimes(2);
  expect(completeTask.mock.calls[1]![1]).toBe(completeTask.mock.calls[0]![1]);
});

it("completing another step, or the session's before it asks, sends no Stop", async () => {
  const page = await mount();
  await press(screen.getByRole('button', { name: 'Complete task: Another step' }));
  expect(page.completeTask).toHaveBeenCalledTimes(1);
  expect(page.timer).not.toHaveBeenCalled();
  cleanup();
  const early = await mount(data(running({ startedAt: iso(NOW - 10 * MIN) })));
  await press(bar().getByRole('button', { name: 'Complete task' }));
  expect(early.completeTask).toHaveBeenCalledTimes(1);
  expect(early.timer).not.toHaveBeenCalled();
});

it('a Stop before the question names no time: Tasks saves what it counted', async () => {
  const page = await mount(data(running({ startedAt: iso(NOW - 10 * MIN) })));
  await press(bar().getByRole('button', { name: 'Stop session' }));
  expect(page.timer.mock.calls[0]!.at(-1)).toEqual({ targetSeconds: undefined, area: undefined });
});

it('at 4 hours the clock has ended: no Still going, and a paused session asks too', async () => {
  await mount(data(running({ startedAt: iso(NOW - 240 * MIN) })));
  expect(bar().getByRole('group', { name: 'Time to log' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Still going/u })).toBeNull();
  cleanup();
  await mount(data(running({ status: 'paused', elapsedSeconds: 100 * 60 })));
  expect(bar().getByRole('button', { name: 'Still going' })).toBeTruthy();
  expect(bar().queryByRole('button', { name: 'Resume' })).toBeNull();
  expect(hero().getByText('Still going?')).toBeTruthy();
});

it('a step Plan does not list has no Done, so Stop is the first button', async () => {
  await mount(data(running(), false));
  const actions = screen.getByRole('region', { name: 'In focus' }).querySelectorAll('.plus-focus-hero-actions button');
  expect([...actions].map((button) => button.textContent)).toEqual(['Stop', 'Still going']);
  expect(actions[0]!.getAttribute('data-kind')).toBe('primary');
});

it('while it asks, the logged time counts the suggestion in whole minutes, not the clock', async () => {
  const loaded = data();
  loaded.focus.entries = [
    { id: 'early', taskId: 'step', date: '2026-10-20', seconds: 600, source: 'manual', area: 'work', etag: '1' },
  ];
  await mount(loaded);
  expect(screen.getByRole('button', { name: '55m logged (Synthetic step)' })).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/3:\d\d:\d\d|3h/u);
});

it('the mini timer asks without choices: the shared time on Stop and Done, and no clock or rule', async () => {
  const { windows } = stubPictureInPicture();
  const page = await mount(data(), { background: true });
  await press(bar().getByRole('button', { name: 'Mini timer' }));
  const pip = windows[0]!.document;
  const mini = within(pip.body);
  expect(pip.querySelector('.mini')?.hasAttribute('data-ask')).toBe(true);
  expect(mini.getByRole('status').textContent).toBe(QUESTION);
  expect(mini.getByText('Synthetic step')).toBeTruthy();
  expect(pip.querySelector('.mini-time')?.textContent).toBe('45m to log');
  expect(mini.queryByRole('timer')).toBeNull();
  expect(pip.querySelector('.mini-foot')).toBeNull();
  expect(mini.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
    'Still going: Synthetic step',
    'Stop and save 45m: Synthetic step',
    'Save 45m and complete the step: Synthetic step',
  ]);
  await press(mini.getByRole('button', { name: 'Save 45m and complete the step: Synthetic step' }));
  expect(page.timer).toHaveBeenCalledExactlyOnceWith('stop', 'step', expect.anything(), { recordedSeconds: 2700 });
  expect(page.completeTask).toHaveBeenCalledTimes(1);
});

it("a Focus card's own controls name the shared time", async () => {
  const { plan, focus } = data();
  const ask: TimerAsk = { question: QUESTION, choices: [45, 60, 75, 0], minutes: 60, choose: vi.fn(), keep: vi.fn() };
  const onTimer = vi.fn();
  const complete = vi.fn();
  const card = (more: Partial<Parameters<typeof FocusBlock>[0]> = {}) => (
    <ul>
      <FocusBlock
        taskId="step"
        task={plan.tasks[1]}
        plan={plan}
        focus={focus}
        date={focus.date}
        index={0}
        minutes={0}
        records={[]}
        language="en"
        busy={false}
        actions={{ addEntry: vi.fn(), updateEntry: vi.fn(), deleteEntry: vi.fn() }}
        writeRecord={vi.fn()}
        onTimer={onTimer}
        ask={ask}
        editTask={vi.fn()}
        complete={complete}
        {...more}
      />
    </ul>
  );
  const view = render(card());
  expect(screen.queryByRole('button', { name: 'Pause: Synthetic step' })).toBeNull();
  await press(screen.getByRole('button', { name: 'Still going: Synthetic step' }));
  expect(ask.keep).toHaveBeenCalledTimes(1);
  const stop = screen.getByRole('button', { name: 'Stop and save 1h: Synthetic step' });
  expect(stop.textContent).toBe('1h');
  await press(stop);
  expect(onTimer).toHaveBeenCalledExactlyOnceWith('stop', 'step');
  await press(screen.getByRole('button', { name: 'Save 1h and complete the step: Synthetic step' }));
  expect(complete).toHaveBeenCalledExactlyOnceWith(plan.tasks[1]);
  // The away question goes first here too.
  view.rerender(card({ away: { minutes: 12, keep: vi.fn(), discard: vi.fn() } }));
  expect(screen.queryByRole('button', { name: 'Still going: Synthetic step' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Keep: Synthetic step' })).toBeTruthy();
});

/** Idle Detection, granted; `report` says what the OS then sees. */
function stubIdleDetection() {
  const detectors: (EventTarget & { screenState: string })[] = [];
  class FakeDetector extends EventTarget {
    static requestPermission = () => Promise.resolve('granted');
    userState = 'active';
    screenState = 'unlocked';
    start() {
      detectors.push(this);
      return Promise.resolve();
    }
  }
  Object.defineProperty(window, 'IdleDetector', { value: FakeDetector, configurable: true });
  Object.defineProperty(navigator, 'permissions', {
    value: { query: () => Promise.resolve(Object.assign(new EventTarget(), { state: 'granted' })) },
    configurable: true,
  });
  const report = (screenState: 'locked' | 'unlocked') =>
    settle(() => {
      for (const detector of detectors) {
        detector.screenState = screenState;
        detector.dispatchEvent(new Event('change'));
      }
    });
  return { detectors, report };
}

it('the away question goes first; answered, the session asks whether it is still going', async () => {
  const { report } = stubIdleDetection();
  const page = await mount(data(running({ startedAt: iso(NOW - 80 * MIN), sessionStartedAt: iso(NOW - 80 * MIN) })), {
    idlePause: true,
    onIdlePause: vi.fn(),
  });
  await settle(() => {});
  // The screen locks at 100 minutes, when the session already asks, and unlocks 12 minutes later.
  await pass(20 * MIN);
  await report('locked');
  await pass(12 * MIN);
  await report('unlocked');
  expect(page.timer.mock.calls.map(([action]) => action)).toEqual(['pause']);
  // It stands in the question's own line, so the row below, without a clock, is laid out the same for both.
  expect(bar().getByText('Away for 12 min — count it?').closest('.plus-timer-ask')).toBeTruthy();
  expect(bar().queryByRole('group', { name: 'Time to log' })).toBeNull();
  expect(bar().queryByRole('button', { name: 'Still going' })).toBeNull();
  // No surface shows the clock meanwhile, and the Stop beside the question still saves the time it says.
  expect(bar().getByText('45m to log')).toBeTruthy();
  expect(bar().getByRole('button', { name: 'Stop session' }).title).toBe('Stop and save 45m');
  expect(hero().getByText('Away for 12 min — count it?')).toBeTruthy();
  expect(hero().queryByText('Still going?')).toBeNull();
  expect(spoken()).not.toContain('Started 15:38. Still going?');
  await press(bar().getByRole('button', { name: 'Discard' }));
  expect(bar().queryByText(/Away for/u)).toBeNull();
  expect(bar().getByText('Started 15:38. Still going?')).toBeTruthy();
  expect(bar().getByRole('group', { name: 'Time to log' })).toBeTruthy();
  expect(hero().getByText('Still going?')).toBeTruthy();
});

it('a session started off this computer is not watched for away', async () => {
  const { detectors } = stubIdleDetection();
  const idle = { idlePause: true, onIdlePause: vi.fn() };
  await mount(data(running({ startedAt: iso(NOW - MIN), offComputer: true })), idle);
  await settle(() => {});
  expect(detectors).toHaveLength(0);
  cleanup();
  await mount(data(running({ startedAt: iso(NOW - MIN) })), idle);
  await settle(() => {});
  expect(detectors).toHaveLength(1);
});

it('asks in Chinese too', async () => {
  await mount(data(), { language: 'zh' });
  expect(screen.getAllByText('13:46 开始的，还在做吗？').length).toBeGreaterThan(1);
  const session = within(screen.getByRole('complementary'));
  const times = within(session.getByRole('group', { name: '记多少' }));
  expect(times.getAllByRole('button').map((button) => button.textContent)).toEqual(['45m', '1h', '1h 15m', '全算']);
  expect(session.getByText('要记 45m')).toBeTruthy();
  expect(session.getByRole('button', { name: '还在做' })).toBeTruthy();
  expect(session.getByTitle('停下，记 45m')).toBeTruthy();
  expect(session.getByTitle('记 45m，并完成这一步')).toBeTruthy();
});
