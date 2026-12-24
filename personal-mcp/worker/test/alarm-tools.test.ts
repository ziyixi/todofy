import { expect, it } from 'vitest';
import { nextFor, registerAlarmTools, ROUND_TRIAL } from '../src/alarm-tools.ts';
import { alarmsFor } from '../src/alarms.ts';
import { parseSchedule } from '../src/cron.ts';
import { registerOpsAgentTools } from '../src/ops-agent-tools.ts';
import { OTHER_ASSISTANT, registerScheduleFinish, runStarted } from '../src/schedule-tools.ts';
import type { Evidence } from '../src/schedules.ts';
import { TRIAL_AGAIN_MS } from '../src/trials.ts';
import { createToolCaller, listTools } from './harness.ts';
import { OPS_ANSWERS } from './ops-answers.ts';
import { createTestRecords, remembering } from './records.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A Tuesday, 07:00 in the tasks' zone. */
const START = Date.parse('2026-12-22T15:00:00Z');
const zone = (cron: string) => `CRON_TZ=America/Los_Angeles ${cron}`;

const listed = (task: string, cron: string, evidence: Evidence = 'checkin', valid_minutes = 720) => ({
  trigger_id: `trig_${task}`,
  name: `Synthetic ${task}`,
  cron: zone(cron),
  enabled: true,
  task,
  evidence,
  valid_minutes,
});
const TASKS = [
  listed('morning', '30 7 * * *', 'day_brief'),
  listed('money', '30 7 * * *', 'checkin', 1440),
  listed('round', '33 10,21 * * *', 'ops_round', 40),
  listed('week', '52 19 * * 0'),
];

function setup() {
  const records = createTestRecords();
  records.schedules.sync('old', TASKS, START, 'claude');
  for (const { task } of TASKS) records.texts.set(task, `Synthetic ${task} work.`, 'claude', START);
  const next = (now: number) => nextFor(records, 'chatgpt', now) as { task: string | null; instructions: string };
  const done = (task: string, now: number) => records.schedules.finish(task, 'done', null, now);
  return { records, next, done };
}

/** `chatgpt` tries every task at `now` and takes them over. */
function handOver(records: ReturnType<typeof createTestRecords>, now: number) {
  for (const { task } of TASKS) {
    records.trials.begin(task, 'chatgpt', now);
    records.trials.finish(task, 'chatgpt', 'done', null, now);
  }
  const tasks = TASKS.map(({ task }) => task);
  records.schedules.hand(tasks, 'chatgpt', now);
}

it('needs one alarm for the tasks of one time, on the days they come', () => {
  const tasks = (crons: Record<string, string>) =>
    Object.entries(crons).map(([task, cron]) => ({ task, schedule: parseSchedule(cron) ?? expect.fail(cron) }));
  const wanted = {
    morning: zone('30 7 * * *'),
    first: zone('30 7 1 * *'),
    round: zone('33 10,21 * * *'),
    shop: zone('52 19 * * 3'),
    week: zone('47 19 * * 0'),
  };
  const at = { time_zone: 'America/Los_Angeles' };
  expect(alarmsFor(tasks(wanted))).toEqual([
    { ...at, time: '07:30', days: 'daily', tasks: ['first', 'morning'] },
    { ...at, time: '10:33', days: 'daily', tasks: ['round'] },
    { ...at, time: '19:52', days: ['Sun', 'Wed'], tasks: ['shop', 'week'] },
    { ...at, time: '21:33', days: 'daily', tasks: ['round'] },
  ]);
  // Two zones share no alarm, and one that comes on no fixed weekday needs every day.
  expect(alarmsFor(tasks({ a: zone('0 8 1 * *'), b: 'CRON_TZ=UTC 0 8 * * 1-5' }))).toMatchObject([
    { time_zone: 'America/Los_Angeles', time: '08:00', days: 'daily' },
    { time_zone: 'UTC', time: '08:00', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] },
  ]);
});

/** What `alarmsFor` answers for tasks given as [channel, cron in the tasks' zone, valid_minutes]. */
function alarmsOf(tasks: Record<string, [channel: string, cron: string, valid?: number]>) {
  const wanted = Object.entries(tasks).map(([task, [channel, cron, valid_minutes]]) => ({
    task,
    channel,
    schedule: parseSchedule(zone(cron)) ?? expect.fail(cron),
    valid_minutes,
  }));
  return alarmsFor(wanted).map(({ channel, time, days, tasks: names, make_up }) => [
    channel,
    time,
    days === 'daily' ? days : days.join(' '),
    names.join(' '),
    ...(make_up ? ['make-up'] : []),
  ]);
}

it('adds an alarm for missed runs only where the channel has no later one in time, after all the others', () => {
  const tasks: Parameters<typeof alarmsOf>[0] = {
    early: ['A', '30 7 * * *', 270],
    friday: ['A', '0 13 * * 5', 188],
    daily: ['B', '30 7 * * *', 579],
    monthly: ['B', '30 7 1 * *', 2880],
    yearly: ['B', '30 7 1 3 *', 10_080],
    sunday: ['B', '47 19 * * 0', 2880],
    report: ['C', '33 10 * * *', 630],
    round: ['C', '33 10,21 * * *', 40],
  };
  expect(alarmsOf(tasks)).toEqual([
    ['A', '07:30', 'daily', 'early'],
    ['A', '13:00', 'Fri', 'friday'],
    ['B', '07:30', 'daily', 'daily monthly yearly'],
    ['B', '19:47', 'Sun', 'sunday'],
    ['C', '10:33', 'daily', 'report round'],
    ['C', '21:33', 'daily', 'round'],
    ['A', '09:30', 'daily', 'early', 'make-up'],
    ['A', '15:00', 'Fri', 'friday', 'make-up'],
    ['B', '09:30', 'daily', 'daily', 'make-up'],
    ['C', '12:33', 'daily', 'report', 'make-up'],
  ]);
  // In one conversation the other tasks' alarms come in time for most of them, for the report on Friday and Sunday.
  const together = Object.fromEntries(
    Object.entries(tasks).map(([task, [, cron, valid]]) => [task, ['A', cron, valid] as [string, string, number]]),
  );
  expect(alarmsOf(together).filter((alarm) => alarm.length > 4)).toEqual([
    ['A', '12:33', 'Mon Tue Wed Thu Sat', 'report', 'make-up'],
    ['A', '15:00', 'Fri', 'friday', 'make-up'],
  ]);
});

it.each([
  ['none for a task that is not made up', { a: ['A', '0 8 * * *'] }, []],
  ['none when a cut-off run is known too late', { a: ['A', '0 8 * * *', 91] }, []],
  ['one halfway when two hours are too late', { a: ['A', '0 8 * * *', 110] }, ['09:40 daily a']],
  [
    'one for an alarm exactly 90 minutes on, which is too early',
    { a: ['A', '0 8 * * *', 200], b: ['A', '30 9 * * *'] },
    ['10:00 daily a'],
  ],
  ['none for one a minute later', { a: ['A', '0 8 * * *', 200], b: ['A', '31 9 * * *'] }, []],
  ['one for an alarm at the very end', { a: ['A', '0 8 * * *', 200], b: ['A', '20 11 * * *'] }, ['10:00 daily a']],
  ['none for an alarm of the week’s next day', { a: ['A', '0 23 * * 6', 720], b: ['A', '0 7 * * 0'] }, []],
  ['one past midnight, on the next day', { a: ['A', '0 23 * * 6', 300] }, ['01:00 Sun a']],
  ['one for two tasks it helps', { a: ['A', '0 8 * * *', 200], b: ['A', '20 8 * * *', 200] }, ['10:00 daily a b']],
  [
    'one for each day without another alarm',
    { a: ['A', '0 8 * * 1-5', 200], b: ['A', '0 10 * * 2'] },
    ['10:00 Mon Wed Thu Fri a'],
  ],
  ['none past the task’s next time', { a: ['A', '0 8,9 * * *', 60] }, []],
  ['none from another channel’s alarm', { a: ['A', '0 8 * * *', 200], b: ['B', '0 10 * * *'] }, ['10:00 daily a']],
] as [string, Parameters<typeof alarmsOf>[0], string[]][])('asks for %s', (_label, tasks, wanted) => {
  const extra = alarmsOf(tasks).filter((alarm) => alarm.at(-1) === 'make-up');
  expect(extra.map(([, time, days, names]) => [time, days, names].join(' '))).toEqual(wanted);
});

it.each([
  ['once for each day’s own end', { a: ['A', '0 0,23 * * 1,2', 720] }, ['02:00 Mon Tue a', '01:00 Wed a']],
  ['none where a later alarm is in time', { a: ['A', '0 8 * * 1,3', 10_080], b: ['A', '0 12 * * 2,6'] }, []],
  ['none for a daily task the next morning’s alarm helps', { a: ['A', '0 8 * * *', 1440], b: ['A', '30 7 * * *'] }, []],
  ['one for a weekly task at night', { a: ['A', '30 2 * * 0', 300] }, ['04:30 Sun a']],
  ['one for each time of a rare task', { a: ['A', '0 9,18 1 1,7 *', 240] }, ['11:00 daily a', '20:00 daily a']],
  ['one that may come two days running', { a: ['A', '0 8 1,28 * *', 2000] }, ['10:00 daily a']],
  ['none for the first Friday when Monday’s is in time', { a: ['A', '0 8 * * 5#1', 5000], b: ['A', '0 9 * * *'] }, []],
] as [string, Parameters<typeof alarmsOf>[0], string[]][])('works out %s', (_label, tasks, wanted) => {
  const extra = alarmsOf(tasks).filter((alarm) => alarm.at(-1) === 'make-up');
  expect(extra.map(([, time, days, names]) => [time, days, names].join(' ')).sort()).toEqual([...wanted].sort());
});

it('needs the regular alarms of every cron form at any date', () => {
  const regular = (cron: string) =>
    alarmsOf({ a: ['A', cron] }).map(([, time, days]) => `${String(time)} ${String(days)}`);
  expect(regular('30 2 * * 0')).toEqual(['02:30 Sun']);
  expect(regular('0 7 29 2 *')).toEqual(['07:00 daily']);
  expect(regular('0 9,18 1 1,4,7,10 *')).toEqual(['09:00 daily', '18:00 daily']);
  expect(regular('0 7 * 1-3 MON')).toEqual(['07:00 Mon']);
  expect(regular('0 7 31 * 1')).toEqual(['07:00 daily']);
  expect(regular('@daily')).toEqual(['00:00 daily']);
});

it('hands out what is due, the most urgent first, each once, and a missed one with the next alarm', () => {
  const { records, next, done } = setup();
  handOver(records, START);
  expect(next(START)).toMatchObject({ task: null });
  // The scheduler may be a few minutes early. Of two tasks of one time, the one that expires first goes first.
  const morning = START + 26 * MINUTE;
  expect(next(morning)).toMatchObject({ task: 'morning', trial: false, work: 'Synthetic morning work.' });
  done('morning', morning + MINUTE);
  // The money task is not taken: its alarm was cut off. The next alarm does the round first, then it.
  const late = START + 3 * HOUR + 34 * MINUTE;
  expect(next(late)).toMatchObject({ task: 'round', due_at: '2026-12-22T18:33:00.000Z' });
  done('round', late + 5 * MINUTE);
  expect(next(late + 5 * MINUTE)).toMatchObject({ task: 'money', due_at: '2026-12-22T15:30:00.000Z' });
  // One that is under way is not handed out twice, and one that fell silent is, once more.
  expect(next(late + 6 * MINUTE)).toMatchObject({ task: null });
  expect(next(late + 2 * HOUR)).toMatchObject({ task: 'money' });
  expect(records.schedules.view(late + 4 * HOUR).tasks.find(({ task }) => task === 'money')?.runs).toMatchObject([
    { state: 'unfinished', starts: 2, made_up: true },
  ]);
  expect(next(late + 4 * HOUR)).toMatchObject({ task: null });
});

it.each([
  ['earlier the same day', '0 7 * * *'],
  ['a time that has just passed', '30 8 * * *'],
  ['this evening', '0 20 * * *'],
])('hands the owed run of a task out once after its time was changed to %s', (_label, cron) => {
  const { schedules, ...rest } = createTestRecords();
  const at = (time: string) => Date.parse(`2026-12-${time}:00Z`);
  const next = (now: number) => nextFor({ schedules, ...rest }, 'chatgpt', now);
  schedules.set({ task: 'daily', name: 'Synthetic', cron: zone('0 8 * * *') }, 'chatgpt', at('21T20:00'));
  // The 08:00 run was missed; at 09:00 the owner changes the time, and the next alarm makes the run up.
  schedules.set({ task: 'daily', cron: zone(cron) }, 'chatgpt', at('22T17:00'));
  const due_at = '2026-12-22T16:00:00.000Z';
  expect(next(at('22T18:00'))).toMatchObject({ task: 'daily', due_at });
  expect(next(at('22T18:01'))).toMatchObject({ task: null });
  expect(schedules.finish('daily', 'done', null, at('22T18:05'))).toMatchObject({ recorded: true, due_at });
  expect(next(at('22T18:06'))).toMatchObject({ task: null });
  // From then on it follows the new time.
  const [first] = schedules.registered(at('22T18:06'));
  const due = Date.parse(first?.next_at ?? '');
  expect(next(due)).toMatchObject({ task: 'daily', due_at: first?.next_at });
});

it('tries what is not its own yet beside the assistant that does it, and asks the owner when all went well', () => {
  const { records, next, done } = setup();
  // The one that does the work reports as ever; the trial of the same task neither stops it nor counts as its run.
  expect(runStarted(records, 'day_brief', START + 30 * MINUTE, 'claude')).toMatchObject({ go: true });
  done('morning', START + 32 * MINUTE);
  const at = START + HOUR;
  const tried: (string | null)[] = [];
  for (let index = 0; index < TASKS.length; index++) {
    const trial = next(at + index * MINUTE);
    expect(trial).toMatchObject({ trial: true, due_at: null });
    tried.push(trial.task);
    if (trial.task === 'morning') {
      expect(runStarted(records, 'day_brief', at, 'chatgpt')).toMatchObject({ go: true, reason: 'trial', owed: [] });
      expect(runStarted(records, 'day_brief', at, 'claude')).toMatchObject({ go: false, reason: 'done' });
    }
    if (trial.task === 'round') expect(trial).toMatchObject({ work: ROUND_TRIAL });
    // The last one needs somebody to click: it is tried again by a later alarm, not by this one.
    const ok = index < TASKS.length - 1;
    records.trials.finish(trial.task ?? '', 'chatgpt', ok ? 'done' : 'failed', ok ? null : 'needs_approval', at);
  }
  expect([...tried].sort()).toEqual(['money', 'morning', 'round', 'week']);
  expect(next(at + 10 * MINUTE)).toMatchObject({ task: null });
  expect(next(at + 10 * MINUTE).instructions).not.toContain('要现在换过来吗');
  const again = at + TRIAL_AGAIN_MS + 10 * MINUTE;
  expect(next(again)).toMatchObject({ task: tried.at(-1), trial: true });
  records.trials.finish(tried.at(-1) ?? '', 'chatgpt', 'done', null, again);
  expect(next(again + MINUTE).instructions).toContain('要现在换过来吗');
  expect(next(again + 5 * HOUR).instructions).not.toContain('要现在换过来吗');
  // Nothing of this is in the registry, and nothing is anybody else's yet.
  expect(records.schedules.registered(again).map(({ assistant }) => assistant)).toEqual(Array(4).fill('claude'));
});

it('keeps a trial of the ops round away from Home, and takes its end only where the round writes', async () => {
  const { records } = setup();
  const now = Date.now();
  records.trials.begin('round', 'chatgpt', now);
  let checkins = 0;
  const home = {
    checkin: () => {
      checkins++;
      return Promise.resolve(OPS_ANSWERS.checkin);
    },
  } as never;
  const ops = createToolCaller(
    'ops',
    (server) => {
      registerOpsAgentTools(server, { HOME_OPS_AGENT: home }, records);
      registerScheduleFinish(server, records, 'ops_agent');
    },
    'openai-mcp',
  );
  const main = createToolCaller(
    'main',
    (server) => {
      registerScheduleFinish(server, records, 'main');
    },
    'openai-mcp',
  );
  expect((await ops('ops_checkin', { action: 'start' })).result?.structuredContent).toMatchObject({
    ok: false,
    code: OTHER_ASSISTANT,
  });
  expect(checkins).toBe(0);
  const end = { task: 'round', outcome: 'done' };
  expect((await main('schedule_finish', end)).result?.structuredContent).toMatchObject({
    recorded: false,
    use: 'ops_agent',
  });
  expect((await ops('schedule_finish', end)).result?.structuredContent).toMatchObject({ recorded: true, trial: true });
  expect(records.trials.of('chatgpt', now).get('round')?.state).toBe('passed');
});

it('hands an alarm the owner’s memory with its task, and reads none when nothing is due', async () => {
  const { records } = setup();
  handOver(records, START);
  let read = 0;
  const memory = remembering(() => {
    read += 1;
    return Response.json({ list: 'Synthetic list', hint: 'Synthetic hint' });
  });
  let now = START;
  const call = createToolCaller(
    'alarms',
    (server) => {
      registerAlarmTools(server, records, () => now, memory);
    },
    'openai-mcp',
  );
  const next = async () => (await call('schedule_next')).result?.structuredContent;
  const idle = await next();
  expect(idle).toMatchObject({ task: null });
  expect(idle).not.toHaveProperty('memory');
  expect(read).toBe(0);
  now = START + 31 * MINUTE;
  expect(await next()).toMatchObject({ task: 'morning', memory: { list: 'Synthetic list', hint: 'Synthetic hint' } });
  expect(read).toBe(1);
});

it('changes the registry as the only schedule there is, and says which alarms it needs', async () => {
  const { records } = setup();
  const as = (client: string) => {
    const call = createToolCaller(
      'alarms',
      (server) => {
        registerAlarmTools(server, records, () => START);
      },
      client,
    );
    return async (input: Record<string, unknown>) => (await call('schedule_set', input)).result?.structuredContent;
  };
  const [old, next] = [as('claude-ai'), as('openai-mcp')];
  // Only the assistant whose task it is changes it.
  expect(await next({ task: 'money', cron: zone('0 9 * * *') })).toBeUndefined();
  expect(await old({ task: 'money', cron: zone('0 9 * * *') })).toMatchObject({
    created: false,
    next_at: '2026-12-22T17:00:00.000Z',
    alarms: [{ time: '07:30' }, { time: '09:00', tasks: ['money'] }, { time: '10:33' }, { time: '19:52' }, {}],
  });
  expect(await old({ task: 'round', enabled: false })).toMatchObject({ next_at: null });
  expect(records.schedules.registered(START).find(({ task }) => task === 'round')).toMatchObject({
    enabled: false,
    evidence: 'ops_round',
    valid_minutes: 40,
  });
  // A new one is watched from now on, and is its maker's.
  expect(await next({ task: 'new' })).toBeUndefined();
  expect(await next({ task: 'new', name: 'Synthetic new', cron: 'every day' })).toBeUndefined();
  const made = await next({ task: 'new', name: 'Synthetic new', cron: zone('0 8 * * *') });
  expect(made).toMatchObject({ created: true, next_at: '2026-12-22T16:00:00.000Z' });
  // It has no channel yet, so only a call without one is handed it.
  expect(made).toMatchObject({ tasks_without_channel: ['new'] });
  expect(() => nextFor(records, 'chatgpt', START + HOUR, 'own')).toThrow('unknown_channel');
  expect(nextFor(records, 'chatgpt', START + HOUR)).toMatchObject({ task: 'new', trial: false, work: null });
});

it('marks the alarm tools as writes', async () => {
  const tools = await listTools('alarms', (server) => {
    registerAlarmTools(server, createTestRecords());
  });
  expect(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])).toEqual([
    ['schedule_next', false],
    ['schedule_set', false],
    ['schedule_slots_set', false],
  ]);
});

it('groups from the first due time within each channel and zone, even at the ten-minute boundary', () => {
  const need = (task: string, channel: string, minute: number) => ({
    task,
    channel,
    schedule: parseSchedule(zone(`${String(minute)} 7 * * *`)) ?? expect.fail(task),
  });
  const tasks = [need('other', 'B', 30), need('last', 'A', 41), need('first', 'A', 30), need('middle', 'A', 40)];
  expect(alarmsFor(tasks)).toMatchObject([
    { channel: 'A', time: '07:40', tasks: ['first', 'middle'] },
    { channel: 'A', time: '07:41', tasks: ['last'] },
    { channel: 'B', time: '07:30', tasks: ['other'] },
  ]);
});

function twoChannels() {
  const records = createTestRecords();
  records.schedules.sync('A', [listed('alpha', '30 7 * * *')], START, 'claude');
  records.schedules.sync('B', [listed('beta', '30 7 * * *', 'ops_round', 90)], START, 'claude');
  records.schedules.hand(['alpha', 'beta'], 'claude', START);
  for (const task of ['alpha', 'beta']) records.texts.set(task, `Synthetic ${task} work.`, 'claude', START);
  const now = () => START + HOUR;
  const as = (client: string) => {
    const call = createToolCaller(
      'alarms',
      (server) => {
        registerAlarmTools(server, records, now);
        registerScheduleFinish(server, records, 'main', now);
      },
      client,
    );
    return async (name: string, input: Record<string, unknown>) =>
      (await call(name, input)).result?.structuredContent as Record<string, unknown>;
  };
  return { records, now, old: as('claude-ai'), next: as('openai-mcp') };
}

it.each([30, 61])('leaves another channel untouched at minute %i, whether due or owed', (minute) => {
  const { records } = twoChannels();
  records.schedules.set({ task: 'beta', cron: zone('0 11 * * *') }, 'claude', START);
  const now = START + minute * MINUTE;
  expect(nextFor(records, 'claude', now, 'B')).toMatchObject({ task: null, channel: 'B' });
  // Reading at the original time reveals any run written by B without settling A up to now.
  expect(records.schedules.registered(START).find(({ task }) => task === 'alpha')?.runs).toEqual([]);
  expect(nextFor(records, 'claude', now, 'A')).toMatchObject({ task: 'alpha', channel: 'A', trial: false });
});

it('leaves a missed run to its own channel, whose make-up alarm does it once and is silent otherwise', async () => {
  const records = createTestRecords();
  records.schedules.sync('A', [listed('early', '30 7 * * *', 'checkin', 270)], START, 'claude');
  records.schedules.sync('C', [listed('report', '33 10 * * *', 'ops_brief', 630)], START, 'claude');
  records.schedules.hand(['early', 'report'], 'claude', START);
  let now = START;
  const call = createToolCaller(
    'alarms',
    (server) => {
      registerAlarmTools(server, records, () => now);
      registerScheduleFinish(server, records, 'main', () => now);
    },
    'claude-ai',
  );
  const ring = async (time: string, channel: string) => {
    now = Date.parse(`2026-12-${time}:00-08:00`);
    return (await call('schedule_next', { channel })).result?.structuredContent;
  };
  // Tuesday's 07:30 alarm never came: the other channel's one passes it by, and the make-up alarm does it.
  expect(await ring('22T09:30', 'A')).toMatchObject({ task: 'early', due_at: '2026-12-22T15:30:00.000Z' });
  await call('schedule_finish', { task: 'early', outcome: 'done' });
  expect(await ring('22T09:31', 'A')).toMatchObject({ task: null });
  expect(await ring('22T10:33', 'C')).toMatchObject({ task: 'report' });
  await call('schedule_finish', { task: 'report', outcome: 'done' });
  // Wednesday's is missed as well, and this time the other channel rings first.
  expect(await ring('23T10:33', 'C')).toMatchObject({ task: 'report' });
  await call('schedule_finish', { task: 'report', outcome: 'done' });
  expect(await ring('23T10:34', 'C')).toMatchObject({ task: null });
  expect(await ring('23T11:00', 'A')).toMatchObject({ task: 'early', due_at: '2026-12-23T15:30:00.000Z' });
  // Thursday's started and was cut off: two hours after its time it is owed.
  expect(await ring('24T07:35', 'A')).toMatchObject({ task: 'early' });
  expect(await ring('24T09:30', 'A')).toMatchObject({ task: 'early', due_at: '2026-12-24T15:30:00.000Z' });
});

it('gives no run to two alarms that ring at the same moment', async () => {
  const { old } = twoChannels();
  const channels = ['A', 'B', 'A', 'B', undefined, 'A', 'B'];
  const answers = await Promise.all(channels.map((channel) => old('schedule_next', { channel })));
  expect(
    answers
      .map(({ task }) => task)
      .filter((task) => task !== null)
      .sort(),
  ).toEqual(['alpha', 'beta']);
});

it('lets two alarms interleave and sends each back to its own channel after a real run', async () => {
  const { old } = twoChannels();
  const assignments = [
    ['A', 'alpha'],
    ['B', 'beta'],
  ] as const;
  for (const [channel, task] of assignments) {
    const answer = await old('schedule_next', { channel });
    expect(answer).toMatchObject({ task, channel, trial: false });
    expect(answer['instructions']).toContain(`schedule_next({"channel":"${channel}"})`);
    expect(answer['instructions']).toMatch(/use.*schedule_next.*task.*null.*instructions/s);
  }
  for (const [channel, task] of assignments.toReversed()) {
    expect(await old('schedule_finish', { task, outcome: 'done' })).toMatchObject({ recorded: true });
    expect(await old('schedule_next', { channel })).toMatchObject({ task: null, channel });
  }
});

it('keeps an unscoped alarm unscoped while it drains real runs and trials across channels', async () => {
  const { old, next } = twoChannels();
  for (const call of [old, next]) {
    const first = await call('schedule_next', {});
    const second = await call('schedule_next', {});
    expect([first['task'], second['task']].sort()).toEqual(['alpha', 'beta']);
    expect(await call('schedule_next', {})).toMatchObject({ task: null });
    for (const answer of [first, second]) {
      expect(answer['instructions']).toContain('schedule_next({})');
      expect(answer['instructions']).not.toContain('"channel"');
    }
  }
});

it('tries only the requested channel, following use back from the other connection before asking to switch', async () => {
  const { records, next, now } = twoChannels();
  const ops = createToolCaller(
    'ops',
    (server) => {
      registerScheduleFinish(server, records, 'ops_agent', now);
    },
    'openai-mcp',
  );
  const alpha = await next('schedule_next', { channel: 'A' });
  expect(alpha).toMatchObject({ task: 'alpha', trial: true, channel: 'A' });
  expect(await next('schedule_finish', { task: 'alpha', outcome: 'done' })).toMatchObject({ recorded: true });
  const idle = await next('schedule_next', { channel: 'A' });
  expect(idle).toMatchObject({ task: null, channel: 'A' });
  expect(idle['instructions']).toContain('什么都不要说');
  expect(records.trials.of('chatgpt', now()).has('beta')).toBe(false);
  const beta = await next('schedule_next', { channel: 'B' });
  expect(beta).toMatchObject({ task: 'beta', trial: true, channel: 'B', work: ROUND_TRIAL });
  expect(beta['instructions']).toMatch(/use.*schedule_next\(\{"channel":"B"\}\).*task.*null.*instructions/s);
  const end = { task: 'beta', outcome: 'done' };
  expect(await next('schedule_finish', end)).toMatchObject({ recorded: false, use: 'ops_agent' });
  expect((await ops('schedule_finish', end)).result?.structuredContent).toMatchObject({ recorded: true, trial: true });
  const done = await next('schedule_next', { channel: 'B' });
  expect(done).toMatchObject({ task: null, channel: 'B' });
  expect(done['instructions']).toContain('要现在换过来吗');
});

it('stays silent on a channel whose tasks are all stopped, even right after the last successful trial', () => {
  const { records, now } = twoChannels();
  records.schedules.set({ task: 'beta', enabled: false }, 'claude', START);
  records.trials.begin('alpha', 'chatgpt', START);
  records.trials.finish('alpha', 'chatgpt', 'done', null, now());
  expect(nextFor(records, 'chatgpt', now(), 'A')['instructions']).toContain('要现在换过来吗');
  const answer = nextFor(records, 'chatgpt', now(), 'B');
  expect(answer['instructions']).toContain('什么都不要说');
  expect(answer).toMatchObject({ task: null, channel: 'B' });
});

it('refuses a channel no task is in with a code, and starts nothing', async () => {
  const { records, now } = twoChannels();
  const call = createToolCaller(
    'alarms',
    (server) => {
      registerAlarmTools(server, records, now);
    },
    'claude-ai',
  );
  for (const channel of ['C', 'a', 'own']) {
    const { result, error } = await call('schedule_next', { channel });
    expect(JSON.stringify(result ?? error)).toContain('unknown_channel');
    expect(result?.structuredContent).toBeUndefined();
  }
  expect(nextFor(records, 'claude', now())).toMatchObject({ trial: false });
  // The channel a task has left is unknown too: its old alarm says so instead of staying silent.
  records.schedules.set({ task: 'beta', channel: 'A' }, 'claude', START);
  expect(() => nextFor(records, 'claude', now(), 'B')).toThrow('unknown_channel');
});

it('hands out no trial of the ops round while its text is not kept, as a real run could not be done', () => {
  const records = createTestRecords();
  records.schedules.sync('A', [listed('round', '33 10,21 * * *', 'ops_round', 40)], START, 'claude');
  expect(nextFor(records, 'chatgpt', START)).toMatchObject({ task: null });
  records.texts.set('round', 'Synthetic round work.', 'claude', START);
  expect(nextFor(records, 'chatgpt', START)).toMatchObject({ task: 'round', trial: true, work: ROUND_TRIAL });
});
