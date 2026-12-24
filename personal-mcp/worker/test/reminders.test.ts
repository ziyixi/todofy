import { expect, it } from 'vitest';
import { fromWire } from '@ziyixi/proto/wire-json';
import { ReadSchedulesResponseSchema } from '@ziyixi/proto/assistant/records/v1/records_service_pb';
import { registerAlarmTools } from '../src/alarm-tools.ts';
import type { Alarm } from '../src/alarms.ts';
import { registerAssistantTools } from '../src/assistant-tools.ts';
import { onceAt } from '../src/cron.ts';
import { reminderAlarms, type OnceAlarm } from '../src/reminders.ts';
import { registerAssistantRecordTools } from '../src/schedule-tools.ts';
import { ScheduleStore, TASKS_MAX } from '../src/schedules.ts';
import { createTestWorkStorage, createToolCaller } from './harness.ts';
import { createTestRecords } from './records.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** A Tuesday, 07:00 in the owner's zone. */
const START = Date.parse('2026-12-22T15:00:00Z');
/** Three days on, at nine. */
const NINE = '2026-12-25T17:00:00.000Z';
const HOSTS = { PUBLIC_HOST: 'mcp.example.org', OPS_HOST: 'ops.example.org', OPS_OWNER_HOST: 'owner.example.org' };

type Answer = Record<string, unknown> & { alarms: (Alarm | OnceAlarm)[] };

/** The tools as an assistant calls them, on a clock that `at` moves. */
function setup() {
  const records = createTestRecords();
  let now = START;
  const as = (client: string) => {
    const call = createToolCaller(
      'reminders',
      (server) => {
        registerAlarmTools(server, records, () => now);
        registerAssistantRecordTools(server, records, () => now);
        registerAssistantTools(server, records, HOSTS, () => now);
      },
      client,
    );
    return async (name: string, input: Record<string, unknown> = {}) => {
      const { result } = await call(name, input);
      return (result?.isError ? undefined : result?.structuredContent) as Answer | undefined;
    };
  };
  return {
    records,
    as,
    assistant: as('claude-ai'),
    at: (iso: string | number) => {
      now = typeof iso === 'number' ? iso : Date.parse(iso);
    },
    seen: (task: string) => records.schedules.view(now).tasks.find((each) => each.task === task),
  };
}

const CALL = { task: 'call-garage', name: '给修车行回电话', at: NINE, channel: 'day' };

it('is set with a name and a time alone, rings once and is over', async () => {
  const { assistant, at, seen, records } = setup();
  expect(await assistant('schedule_set', CALL)).toMatchObject({
    created: true,
    next_at: NINE,
    alarms: [
      {
        channel: 'day',
        at: NINE,
        date: '2026-12-25',
        time: '09:00',
        time_zone: 'America/Los_Angeles',
        tasks: ['call-garage'],
        prompt: expect.stringContaining('schedule_next({"channel":"day"})') as string,
      },
      { at: '2026-12-25T19:00:00.000Z', time: '11:00', make_up: true, tasks: ['call-garage'] },
    ],
    alarms_one_chat: [{ at: NINE }, { make_up: true }],
  });
  expect(seen('call-garage')).toMatchObject({ enabled: true, once_at: NINE, next_at: NINE, cron: '0 9 25 12 *' });
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: null });

  // The alarm may be some minutes early.
  at('2026-12-25T16:55:00Z');
  const work = expect.stringContaining('给修车行回电话') as string;
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({
    task: 'call-garage',
    due_at: NINE,
    trial: false,
    work,
  });
  await assistant('schedule_finish', { task: 'call-garage', outcome: 'done' });
  expect(seen('call-garage')).toMatchObject({ enabled: false, next_at: null, upcoming: [], runs: [{ state: 'done' }] });

  // Neither its own time, nor the make-up alarm, nor a start by its name tells it again.
  for (const time of ['2026-12-25T17:00:00Z', '2026-12-25T19:00:00Z', '2027-12-25T17:00:00Z']) {
    at(time);
    expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: null });
    expect(await assistant('schedule_start', { task: 'call-garage' })).toMatchObject({ go: false, reason: 'done' });
  }
  expect(records.schedules.enabledTasks(START + 4 * DAY)).toEqual([]);
  expect(await assistant('assistant_setup')).toMatchObject({ alarms: [], tasks: [] });
});

it('is told by the next alarm when its own did not come, and once more when that was cut off', async () => {
  const { assistant, at, seen } = setup();
  await assistant('schedule_set', CALL);
  at('2026-12-25T19:00:00Z');
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: 'call-garage' });
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: null });
  expect(seen('call-garage')).toMatchObject({ enabled: true, next_at: null, runs: [{ state: 'running' }] });
  at('2026-12-25T21:00:00Z');
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: 'call-garage' });
  at('2026-12-26T01:00:00Z');
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: null });
  expect(seen('call-garage')).toMatchObject({ enabled: false, runs: [{ state: 'unfinished', starts: 2 }] });
});

it('is missed, not told, once a day and an hour have passed', async () => {
  const { assistant, at, seen } = setup();
  await assistant('schedule_set', CALL);
  at(Date.parse(NINE) + DAY + HOUR);
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: null });
  expect(seen('call-garage')).toMatchObject({ enabled: false, runs: [{ state: 'missed', starts: 0 }] });
});

it('moves, is called off and is set again, and its old time is owed no more', async () => {
  const { assistant, at, seen, records } = setup();
  await assistant('schedule_set', CALL);
  await assistant('schedule_text_set', { task: 'call-garage', text: 'Synthetic: ask about the tyres.' });
  at('2026-12-25T18:00:00Z');
  expect(seen('call-garage')?.runs).toMatchObject([{ state: 'owed' }]);
  const later = '2026-12-25T20:30:00.000Z';
  expect(await assistant('schedule_set', { task: 'call-garage', at: later })).toMatchObject({
    created: false,
    next_at: later,
    alarms: [{ at: later }, { make_up: true }],
  });
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: null });
  expect(await assistant('schedule_set', { task: 'call-garage', enabled: false })).toMatchObject({
    next_at: null,
    alarms: [],
  });
  expect(seen('call-garage')).toMatchObject({ enabled: false, runs: [] });
  // Told, then asked for once more with the same words.
  await assistant('schedule_set', { task: 'call-garage', at: later });
  at(later);
  const words = 'Synthetic: ask about the tyres.';
  const again = { task: 'call-garage', work: words };
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject(again);
  await assistant('schedule_finish', { task: 'call-garage', outcome: 'done' });
  await assistant('schedule_set', { task: 'call-garage', at: '2026-12-25T21:00:00Z' });
  expect(seen('call-garage')).toMatchObject({ enabled: true, runs: [{ state: 'done' }] });
  at('2026-12-25T21:00:00Z');
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject(again);
  await assistant('schedule_finish', { task: 'call-garage', outcome: 'done' });
  // Another name under the old key is another reminder, which must not say what the last one did.
  const other = await assistant('schedule_set', { task: 'call-garage', name: '取车', at: '2026-12-26T21:00:00Z' });
  expect(other).toMatchObject({ created: false, text_dropped: words, work: expect.stringContaining('取车') as string });
  expect(records.texts.get('call-garage')).toBeNull();
});

it('says in its answer what it will be told with, and hands back the text of another name', async () => {
  const { assistant, seen } = setup();
  // A text may be kept before there is a reminder.
  await assistant('schedule_text_set', { task: 'call-garage', text: 'Synthetic words.' });
  expect(await assistant('schedule_set', CALL)).toMatchObject({ created: true, work: 'Synthetic words.' });
  const renamed = await assistant('schedule_set', { task: 'call-garage', name: '约牙医' });
  expect(renamed).toMatchObject({ text_dropped: 'Synthetic words.', next_at: NINE });
  expect(renamed?.['work']).toContain('约牙医');
  // A second reminder does not take the place of one still to come: neither name nor time change.
  const later = '2026-12-30T17:00:00.000Z';
  expect(await assistant('schedule_set', { ...CALL, name: '约体检', at: later })).toBeUndefined();
  expect(seen('call-garage')).toMatchObject({ name: '约牙医', once_at: NINE });
  // With its own time said again it is only a new name, and a new time alone moves it.
  expect(await assistant('schedule_set', { ...CALL, name: '约体检' })).toMatchObject({ next_at: NINE });
  expect(await assistant('schedule_set', { task: 'call-garage', at: later })).toMatchObject({ next_at: later });
  // A task that comes again has nothing of this.
  const cron = 'CRON_TZ=America/Los_Angeles 0 9 * * *';
  expect(await assistant('schedule_set', { task: 'daily', name: 'Synthetic daily', cron })).not.toHaveProperty('work');
});

it('is told in five minutes when the owner asks for that, before or after the run said that it is done', async () => {
  for (const finishFirst of [false, true]) {
    const { assistant, at, seen } = setup();
    const told = async () => ((await assistant('schedule_next', { channel: 'day' })) as Answer)['task'];
    const finish = () => assistant('schedule_finish', { task: 'call-garage', outcome: 'done' });
    await assistant('schedule_set', CALL);
    at(NINE);
    expect(await told()).toBe('call-garage');
    at(Date.parse(NINE) + 60_000);
    if (finishFirst) await finish();
    const soon = '2026-12-25T17:06:00.000Z';
    expect(await assistant('schedule_set', { task: 'call-garage', at: soon })).toMatchObject({ next_at: soon });
    // The end is of the first telling, and the run asks for the next task at once.
    if (!finishFirst) expect(await finish()).toMatchObject({ recorded: false });
    expect(await told()).toBeNull();
    at('2026-12-25T17:05:00Z');
    if (!finishFirst) expect(await finish()).toMatchObject({ recorded: false });
    expect(seen('call-garage')).toMatchObject({ enabled: true, next_at: soon });
    at(soon);
    if (!finishFirst) expect(await finish()).toMatchObject({ recorded: false });
    expect(await told()).toBe('call-garage');
    expect(await finish()).toMatchObject({ recorded: true, due_at: soon });
    expect(await told()).toBeNull();
    expect(seen('call-garage')).toMatchObject({ enabled: false });
  }
});

it('comes again at the time it was told early for, or before that', async () => {
  for (const again of ['2026-12-25T16:58:00.000Z', NINE, '2026-12-25T17:01:00.000Z']) {
    const { assistant, at, seen } = setup();
    const next = () => assistant('schedule_next', { channel: 'day' });
    await assistant('schedule_set', CALL);
    at('2026-12-25T16:54:00Z');
    expect(await next()).toMatchObject({ task: 'call-garage' });
    await assistant('schedule_finish', { task: 'call-garage', outcome: 'done' });
    expect(await assistant('schedule_set', { task: 'call-garage', at: again })).toMatchObject({ next_at: again });
    at(again);
    expect(await next(), again).toMatchObject({ task: 'call-garage', due_at: again });
    await assistant('schedule_finish', { task: 'call-garage', outcome: 'done' });
    expect(await next()).toMatchObject({ task: null });
    // The first telling stays: at the moment it was told, where its own time would stand for the new one.
    const first = again > NINE ? NINE : '2026-12-25T16:54:00.000Z';
    expect(seen('call-garage')?.runs).toMatchObject([{ due_at: first }, { due_at: again }]);
  }
});

it('called off, tells nothing by a trigger left behind, and is not missed', async () => {
  const { assistant, at, seen } = setup();
  const start = () => assistant('schedule_start', { task: 'call-garage' });
  await assistant('schedule_set', CALL);
  await assistant('schedule_set', { task: 'call-garage', at: '2026-12-25T23:00:00Z' });
  at(NINE);
  expect(await start()).toMatchObject({ go: false, reason: 'too_late', work: null });
  await assistant('schedule_set', { task: 'call-garage', enabled: false });
  at('2026-12-25T23:00:00Z');
  expect(await start()).toMatchObject({ go: false, work: null });
  // Its time is past, so it can only be switched on again with a new one.
  expect(await assistant('schedule_set', { task: 'call-garage', enabled: true })).toBeUndefined();
  expect(await assistant('schedule_set', { task: 'call-garage', at: '2026-12-26T17:00:00Z' })).toMatchObject({
    alarms: [{ time: '09:00' }, { make_up: true }],
  });
  // Off again after its time, before it was told: nothing was missed. One that really was missed stays so.
  at('2026-12-26T17:10:00Z');
  expect(await assistant('schedule_set', { task: 'call-garage', enabled: true })).toMatchObject({ next_at: null });
  expect(seen('call-garage')).toMatchObject({ enabled: true, runs: [{ state: 'waiting' }] });
  await assistant('schedule_set', { task: 'call-garage', enabled: false });
  expect(seen('call-garage')).toMatchObject({ enabled: false, runs: [] });
  await assistant('schedule_set', { task: 'call-garage', at: '2026-12-27T17:00:00Z' });
  at('2026-12-28T18:00:00Z');
  await assistant('schedule_set', { task: 'call-garage', enabled: false });
  expect(seen('call-garage')).toMatchObject({ enabled: false, runs: [{ state: 'missed' }] });
});

it('says that it is late when it is, and works with two triggers of its own', async () => {
  const { assistant, at } = setup();
  await assistant('schedule_set', CALL);
  await assistant('schedule_set', { ...CALL, task: 'meeting', name: '三点开会', at: '2026-12-25T22:45:00Z' });
  at(NINE);
  const start = (task: string) => assistant('schedule_start', { task });
  expect((await start('call-garage'))?.['work']).not.toContain('迟');
  await assistant('schedule_finish', { task: 'call-garage', outcome: 'done' });
  at('2026-12-25T19:00:00Z');
  expect(await start('call-garage')).toMatchObject({ go: false, reason: 'done' });
  // Its first trigger never came.
  at('2026-12-26T00:45:00Z');
  const late = expect.stringMatching(/原定 12 月 25 日 14:45.*\n.*三点开会/su) as string;
  expect(await start('meeting')).toMatchObject({ go: true, reason: 'made_up', work: late });
  at('2026-12-26T15:30:00Z');
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: 'meeting', work: late });
});

it('says that it is late by the clock: also within its grace, and not when a first try failed before its time', async () => {
  const { assistant, at } = setup();
  const next = async () => (await assistant('schedule_next', { channel: 'day' }))?.['work'];
  await assistant('schedule_set', CALL);
  at('2026-12-25T16:55:00Z');
  expect(await next()).not.toContain('迟');
  await assistant('schedule_finish', { task: 'call-garage', outcome: 'failed', code: 'send_failed' });
  at('2026-12-25T16:56:00Z');
  expect(await next()).not.toContain('迟');
  await assistant('schedule_finish', { task: 'call-garage', outcome: 'done' });
  for (const [task, rings, late] of [
    ['punctual', '2026-12-25T18:05:00Z', false],
    ['waited', '2026-12-25T18:29:00Z', true],
  ] as const) {
    at('2026-12-25T17:30:00Z');
    await assistant('schedule_set', { ...CALL, task, at: '2026-12-25T18:00:00Z' });
    at(rings);
    expect(String(await next()).includes('原定 12 月 25 日 10:00'), task).toBe(late);
    await assistant('schedule_finish', { task, outcome: 'done' });
  }
});

it('comes before the other tasks of its channel, which take longer', async () => {
  const { assistant, at } = setup();
  const next = async () => (await assistant('schedule_next', { channel: 'day' }))?.['task'];
  for (const [task, hour] of [
    ['evening', 22],
    ['morning', 9],
  ] as const)
    await assistant('schedule_set', {
      task,
      name: `Synthetic ${task}`,
      cron: `CRON_TZ=America/Los_Angeles 0 ${hour} * * *`,
      channel: 'day',
    });
  await assistant('schedule_set', CALL);
  at(NINE);
  expect([await next(), await next(), await next()]).toEqual(['call-garage', 'evening', 'morning']);
});

it('set for a few minutes on, is told soon also when its alarm rings too early', async () => {
  const { assistant, at } = setup();
  const next = async () => (await assistant('schedule_next', { channel: 'day' }))?.['task'];
  at('2026-12-25T17:01:00Z');
  const soon = '2026-12-25T17:06:00.000Z';
  expect(await assistant('schedule_set', { ...CALL, at: soon })).toMatchObject({
    alarms: [
      { at: soon, tasks: ['call-garage'] },
      { at: '2026-12-25T17:11:00.000Z', make_up: true },
      { at: '2026-12-25T19:06:00.000Z', make_up: true },
    ],
  });
  at('2026-12-25T17:03:00Z');
  expect(await next()).toBeNull();
  at('2026-12-25T17:08:00Z');
  expect((await assistant('assistant_setup'))?.alarms).toMatchObject([{ time: '09:11' }, { time: '11:06' }]);
  at('2026-12-25T17:11:00Z');
  expect((await assistant('assistant_setup'))?.alarms).toMatchObject([{ time: '11:06' }]);
  expect(await next()).toBe('call-garage');
  // Ten minutes ahead, its own alarm is always in time. The one two hours later is for both.
  expect(
    (await assistant('schedule_set', { ...CALL, task: 'other', at: '2026-12-25T17:21:00Z' }))?.alarms,
  ).toMatchObject([
    { time: '09:21', tasks: ['other'] },
    { time: '11:06', tasks: ['call-garage', 'other'] },
  ]);
});

it('is set only by the assistant whose alarms tell it, and calls for no list of the channel', async () => {
  const { assistant, as, at, records } = setup();
  const [stranger, nameless] = [as('cursor-vscode'), as('')];
  // While nobody is in charge anyone may, and the one that did keeps it.
  expect(await stranger('schedule_set', { ...CALL, task: 'theirs' })).toMatchObject({ created: true });
  await assistant('assistant_take_over', { all: true });
  for (const other of [stranger, nameless]) {
    expect(await other('schedule_set', { ...CALL, task: 'lost' })).toBeUndefined();
    expect(await other('schedule_set', { task: 'theirs', at: '2026-12-26T17:00:00Z' })).toBeUndefined();
  }
  expect(records.schedules.hasTask('lost')).toBe(false);
  // Calling one off needs no alarm.
  expect(await stranger('schedule_set', { task: 'theirs', enabled: false })).toMatchObject({ next_at: null });
  const listed = { trigger_id: 'trig_check', name: 'Synthetic check', cron: '0 * * * *', enabled: true, task: 'check' };
  await assistant('schedule_set', { ...CALL, at: '2027-01-05T17:00:00Z' });
  at('2027-01-04T17:00:00Z');
  records.schedules.sync('day', [listed], Date.parse('2027-01-04T17:00:00Z'), 'claude');
  at('2027-01-05T17:00:00Z');
  expect(await assistant('schedule_start', { task: 'call-garage' })).toMatchObject({ go: true, sync_due: false });
});

it('refuses a time that is past, and to turn a task that comes again into a reminder or back', async () => {
  const { assistant, seen } = setup();
  const cron = 'CRON_TZ=America/Los_Angeles 30 7 * * *';
  await assistant('schedule_set', { task: 'morning', name: 'Synthetic morning', cron, channel: 'day' });
  await assistant('schedule_set', CALL);
  const refused = [
    { ...CALL, task: 'late', at: '2026-12-22T14:59:00Z' },
    { ...CALL, task: 'late', at: '2026-12-25T09:00:00-08:00' },
    { ...CALL, task: 'both', cron },
    { task: 'nameless', at: NINE },
    { task: 'morning', at: NINE },
    { task: 'call-garage', cron },
  ];
  for (const input of refused) expect(await assistant('schedule_set', input), JSON.stringify(input)).toBeUndefined();
  expect(seen('morning')).toMatchObject({ enabled: true, cron: '30 7 * * *' });
  expect(seen('call-garage')).toMatchObject({ once_at: NINE });
  // Its name or channel may change without its time.
  await assistant('schedule_set', { task: 'call-garage', name: '回电话', channel: 'home' });
  expect(seen('call-garage')).toMatchObject({ name: '回电话', channel: 'home', once_at: NINE });
});

it("is left alone by a scheduler's list, and offered to no other task", async () => {
  const { assistant, at, seen, records } = setup();
  await assistant('schedule_set', CALL);
  const listed = { trigger_id: 'trig_check', name: 'Synthetic check', cron: '0 * * * *', enabled: true, task: 'check' };
  records.schedules.sync('day', [listed], START, 'claude');
  const own = { ...listed, trigger_id: 'trig_call', cron: '0 17 25 12 *', task: 'call-garage' };
  expect(records.schedules.sync('day', [listed, own], START, 'claude')).toMatchObject({
    stopped: [],
    refused: [{ trigger_id: 'trig_call', reason: 'comes_once' }],
  });
  expect(seen('call-garage')).toMatchObject({ enabled: true, once_at: NINE });
  // Setting one compares no list.
  at('2026-12-23T15:00:00Z');
  await assistant('schedule_set', { ...CALL, task: 'other' });
  expect((await assistant('schedule_list'))?.['last_sync_at']).toBe(new Date(START).toISOString());
  at('2026-12-25T18:00:00Z');
  expect(await assistant('schedule_start', { task: 'check' })).toMatchObject({ go: true, owed: [] });
});

it('goes along when the assistant changes, with no trial and no text asked for', async () => {
  const { assistant, as, at, records } = setup();
  const next = as('openai-mcp');
  const checks = async (call: typeof next) =>
    ((await call('assistant_check'))?.['checks'] as { id: string; tasks?: string[] }[]).filter(
      ({ id, tasks }) => id.startsWith('t') && tasks?.length,
    );
  const cron = 'CRON_TZ=America/Los_Angeles 0 9 * * *';
  await assistant('schedule_set', { task: 'daily', name: 'Synthetic daily', cron, channel: 'day' });
  await assistant('schedule_text_set', { task: 'daily', text: 'Synthetic work.' });
  await assistant('schedule_set', CALL);
  // Nothing of it is missing for either of the two.
  expect((await checks(assistant)).flatMap(({ tasks }) => tasks)).toEqual(['daily']);
  expect((await checks(next)).flatMap(({ tasks }) => tasks)).toEqual(['daily', 'daily']);
  // A reminder alone is no reason to let an untried assistant take over.
  expect(await next('assistant_take_over')).toBeUndefined();
  expect(await next('schedule_next', { channel: 'day' })).toMatchObject({ task: 'daily', trial: true });
  await next('schedule_finish', { task: 'daily', outcome: 'done' });
  expect(await next('schedule_next', { channel: 'day' })).toMatchObject({ task: null });
  // Its alarm is in the answer: this one had no part in setting it.
  const moved = await next('assistant_take_over');
  expect(moved).toMatchObject({ moved: ['daily', 'call-garage'], stay: [] });
  expect(moved?.alarms).toContainEqual(expect.objectContaining({ at: NINE, tasks: ['call-garage'] }));
  // The last one, no longer in charge, sets none here.
  expect(await assistant('schedule_set', { ...CALL, task: 'other' })).toBeUndefined();
  at(NINE);
  // Its alarm still rings, and is handed the other task's trial, never the reminder.
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: 'daily', trial: true });
  expect(await assistant('schedule_next', { channel: 'day' })).toMatchObject({ task: null });
  const told = [await next('schedule_next', { channel: 'day' }), await next('schedule_next', { channel: 'day' })];
  expect(told.map((run) => run?.['task']).sort()).toEqual(['call-garage', 'daily']);
  expect(records.schedules.ownerOf('call-garage')).toBe('chatgpt');
});

it('makes room for the next ones: what is over a month ago, and the oldest when the registry is full', async () => {
  const { assistant, at, records } = setup();
  const day = (index: number) => new Date(Date.parse(NINE) + index * DAY).toISOString();
  const key = (index: number) => `reminder-${index}`;
  for (let index = 0; index < TASKS_MAX; index += 1)
    await assistant('schedule_set', { task: key(index), name: `Synthetic ${index}`, at: day(index), channel: 'day' });
  await assistant('schedule_text_set', { task: key(0), text: 'Synthetic words.' });
  const keys = () => records.schedules.view(START).tasks.map((task) => task.task);
  const listed = { trigger_id: 'trig_check', name: 'Synthetic check', cron: '0 8 * * *', enabled: true, task: 'check' };
  const one = { name: 'Synthetic more', at: day(100), channel: 'day' };
  // All are still to come: none gives way.
  expect(await assistant('schedule_set', { ...one, task: 'more' })).toBeUndefined();
  at(day(2));
  expect(await assistant('schedule_set', { ...one, task: 'more' })).toMatchObject({ created: true });
  expect(keys()).toHaveLength(TASKS_MAX);
  expect(keys()).not.toContain(key(0));
  expect(records.texts.get(key(0))).toBeNull();
  at(day(35));
  await assistant('schedule_set', { ...one, task: 'most' });
  expect(keys()).toHaveLength(TASKS_MAX - 5);
  expect(keys()).toContain(key(7));
  expect(keys()).not.toContain(key(6));
  // A list with a new task makes room too, and only then.
  for (let index = 41; index < 46; index += 1)
    await assistant('schedule_set', { ...one, task: `next-${index}`, at: day(index) });
  await assistant('schedule_set', { ...one, task: 'last', at: day(47) });
  expect(keys()).toHaveLength(TASKS_MAX);
  const report = () => assistant('schedule_sync', { channel: 'day', tasks: [listed] });
  expect(await report()).toMatchObject({ registered: ['check'], refused: [] });
  expect(keys()).toHaveLength(TASKS_MAX);
  expect(await report()).toMatchObject({ registered: [], changed: [], stopped: [] });
  expect(keys()).toHaveLength(TASKS_MAX);
});

it('gets a second alarm only where no other one of its channel rings soon after', () => {
  const reminder = (task: string, at: string, channel = 'day', valid_minutes = 1440) => ({
    task,
    channel,
    schedule: onceAt(Date.parse(at)),
    valid_minutes,
  });
  const ring = (time: string, days: Alarm['days'] = 'daily', channel = 'day'): Alarm => ({
    channel,
    time,
    time_zone: 'America/Los_Angeles',
    days,
    tasks: ['synthetic'],
  });
  const alarms = (reminders: ReturnType<typeof reminder>[], others: Alarm[] = [], now = START) => {
    const { alarms: once, make_up } = reminderAlarms(reminders, others, now);
    return [once, make_up].map((list) => list.map(({ date, time, tasks }) => `${date} ${time} ${tasks.join(' ')}`));
  };
  const nine = reminder('nine', NINE);
  const alone = [['2026-12-25 09:00 nine'], ['2026-12-25 11:00 nine']];
  expect(alarms([nine])).toEqual(alone);
  // An alarm of the channel at noon will do; not one that rings too soon, in the evening, on other days or elsewhere.
  expect(alarms([nine], [ring('12:00')])).toEqual([alone[0], []]);
  expect(alarms([nine], [ring('12:00', ['Fri'])])).toEqual([alone[0], []]);
  for (const other of [ring('10:00'), ring('21:33'), ring('12:00', ['Sat']), ring('12:00', 'daily', 'night')])
    expect(alarms([nine], [other])).toEqual(alone);
  // Two at one time share theirs, and one that follows makes up for the one before.
  const both = [reminder('same', NINE), nine, reminder('noon', '2026-12-25T20:00:00Z')];
  expect(alarms(both)).toEqual([['2026-12-25 09:00 nine same', '2026-12-25 12:00 noon'], ['2026-12-25 14:00 noon']]);
  // What has rung is not asked for again, and nothing is once it is never made up.
  expect(alarms([nine], [], Date.parse(NINE))).toEqual([[], ['2026-12-25 11:00 nine']]);
  // Still to be told after both: any alarm in time will do, else one is asked for at once, until it is too late.
  const passed = Date.parse(NINE) + 2 * HOUR;
  expect(alarms([nine], [], passed)).toEqual([[], ['2026-12-25 11:10 nine']]);
  expect(alarms([nine], [ring('07:30')], passed)).toEqual([[], []]);
  expect(alarms([nine], [], Date.parse(NINE) + DAY - 5 * 60_000)).toEqual([[], []]);
  // The noon alarm it counted on is over when the list is read again.
  expect(alarms([nine], [ring('10:45')], Date.parse(NINE) + 1.75 * HOUR)).toEqual([[], ['2026-12-25 11:00 nine']]);
  expect(alarms([reminder('nine', NINE, 'day', 0)])).toEqual([alone[0], []]);
  // Summer time, and seconds that round up to the minute.
  expect(alarms([reminder('summer', '2027-07-01T15:59:30Z')])[0]).toEqual(['2027-07-01 09:00 summer']);
});

it('is added to a registry that was written before there were any, and read in the shape of the contract', () => {
  const storage = createTestWorkStorage();
  const cron = 'CRON_TZ=UTC 0 8 * * *';
  new ScheduleStore(storage).set({ task: 'daily', name: 'Synthetic daily', cron }, 'claude', START);
  storage.sql.exec('ALTER TABLE scheduled_tasks DROP COLUMN once_at');
  const store = new ScheduleStore(storage);
  store.set({ task: 'call', name: 'Synthetic call', at: Date.parse(NINE) }, 'claude', START);
  const view = store.view(START);
  expect(view.tasks.map(({ task, once_at }) => [task, once_at])).toEqual([
    ['call', NINE],
    ['daily', undefined],
  ]);
  expect(() => fromWire(ReadSchedulesResponseSchema, view, { strict: true })).not.toThrow();
});
