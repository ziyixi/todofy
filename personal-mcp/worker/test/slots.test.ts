/** The fixed times at which a channel's alarms ring (src/slots.ts), as an assistant on alarms lives by them. */
import { expect, it } from 'vitest';
import { registerAlarmTools } from '../src/alarm-tools.ts';
import { type Alarm, alarmPrompt, DRIFT_MINUTES } from '../src/alarms.ts';
import { registerAssistantTools } from '../src/assistant-tools.ts';
import { registerAssistantRecordTools } from '../src/schedule-tools.ts';
import { EARLY_MS, ScheduleStore } from '../src/schedules.ts';
import { doneAt, SLOT_SPARE_MINUTES } from '../src/slots.ts';
import { createTestWorkStorage, createToolCaller } from './harness.ts';
import { createTestRecords } from './records.ts';

const MINUTE = 60_000;
/** Monday 2026-12-21, 05:00 for the owner. */
const START = Date.parse('2026-12-21T13:00:00Z');
const HOSTS = { PUBLIC_HOST: 'mcp.example.org', OPS_HOST: 'ops.example.org', OPS_OWNER_HOST: 'owner.example.org' };
const DAY_SLOTS = ['07:30', '08:30', '12:00', '15:00', '19:00', '22:00'];
const MONEY_SLOTS = ['07:30', '12:00', '19:00'];
const zone = (cron: string) => `CRON_TZ=America/Los_Angeles ${cron}`;

type Answer = Record<string, unknown> & { alarms: Alarm[]; alarms_one_chat: Alarm[] };

/** The tools as an assistant calls them, by the owner's clock: `2026-12-25 12:00`, or with an offset. */
async function setup(start = START) {
  const records = createTestRecords();
  let now = start;
  const as = (client: string) => {
    const call = createToolCaller(
      'slots',
      (server) => {
        registerAlarmTools(server, records, () => now);
        registerAssistantRecordTools(server, records, () => now);
        registerAssistantTools(server, records, HOSTS, () => now);
      },
      client,
    );
    return async (name: string, input: Record<string, unknown> = {}) => {
      const { result } = await call(name, input);
      return (result?.isError ? { refused: true } : result?.structuredContent) as Answer;
    };
  };
  const assistant = as('claude-ai');
  /** The task that brings the channel into being, off so that it never comes. */
  const channel = async (name: string, times: string[]) => {
    await assistant('schedule_set', { task: `seed-${name}`, name, cron: zone('0 0 1 1 *'), channel: name });
    await assistant('schedule_set', { task: `seed-${name}`, enabled: false });
    return assistant('schedule_slots_set', { channel: name, times });
  };
  const at = (local: string, offset = '-08:00') => {
    now = Date.parse(`${local.replace(' ', 'T')}:00${offset}`);
  };
  /** An alarm of `channel` rings: what it is handed, each done a minute later. */
  const ring = async (local: string, name = 'day', offset?: string) => {
    at(local, offset);
    const done: string[] = [];
    for (;;) {
      const { task, trial } = await assistant('schedule_next', { channel: name });
      if (typeof task !== 'string' || trial === true) return done;
      done.push(task);
      now += MINUTE;
      await assistant('schedule_finish', { task, outcome: 'done' });
    }
  };
  const runs = (task: string) =>
    records.schedules
      .view(now)
      .tasks.find((each) => each.task === task)
      ?.runs.map((run) => [run.due_at, run.state, ...(run.made_up ? ['made up'] : [])]);
  await channel('day', DAY_SLOTS);
  return { records, assistant, as, channel, at, ring, runs };
}

const weekly = { task: 'shop', name: 'Synthetic shopping', cron: zone('0 12 * * 5'), channel: 'day' };
const daily = { task: 'brief', name: 'Synthetic brief', cron: zone('30 7 * * *'), channel: 'day' };

const dates = (first: string, count: number) =>
  Array.from({ length: count }, (_, day) =>
    new Date(Date.parse(first) + day * 24 * 60 * MINUTE).toISOString().slice(0, 10),
  );

it('hands a Friday task out on Friday alone, at alarms that ring every day', async () => {
  const { assistant, ring } = await setup();
  await assistant('schedule_set', weekly);
  const met: string[] = [];
  for (const day of dates('2026-12-21', 14))
    for (const time of DAY_SLOTS) if ((await ring(`${day} ${time}`)).length) met.push(`${day} ${time}`);
  expect(met).toEqual(['2026-12-25 12:00', '2027-01-01 12:00']);
});

it('makes a run missed at 12:00 up at 15:00, once', async () => {
  const { assistant, ring, runs } = await setup();
  await assistant('schedule_set', { ...daily, cron: zone('0 12 * * *') });
  expect(await ring('2026-12-21 08:30')).toEqual([]);
  // The alarm of 12:00 did not ring.
  expect(await ring('2026-12-21 15:00')).toEqual(['brief']);
  expect(await ring('2026-12-21 19:00')).toEqual([]);
  expect(runs('brief')).toEqual([['2026-12-21T20:00:00.000Z', 'done', 'made up']]);
});

it('makes a weekly task and a reminder up until the same time of the next day', async () => {
  const { assistant, ring, runs } = await setup();
  await assistant('schedule_set', weekly);
  const at = '2026-12-25T23:00:00Z';
  await assistant('schedule_set', { task: 'call', name: 'Synthetic call', at, channel: 'day' });
  // Nothing rang on Friday from noon on, nor on Saturday morning.
  expect(await ring('2026-12-26 12:05')).toEqual(['call', 'shop']);
  expect(await ring('2026-12-26 15:00')).toEqual([]);
  expect(runs('shop')).toEqual([['2026-12-25T20:00:00.000Z', 'done', 'made up']]);

  const again = await setup();
  await again.assistant('schedule_set', { task: 'call', name: 'Synthetic call', at, channel: 'day' });
  expect(await again.ring('2026-12-26 15:00')).toEqual(['call']);

  const late = await setup();
  await late.assistant('schedule_set', weekly);
  await late.assistant('schedule_set', { task: 'call', name: 'Synthetic call', at, channel: 'day' });
  expect(await late.ring('2026-12-26 19:00')).toEqual([]);
  expect([late.runs('shop')?.[0]?.[1], late.runs('call')?.[0]?.[1]]).toEqual(['missed', 'missed']);
});

it('makes a daily task up until the day’s last alarm, and never hands out yesterday’s run beside today’s', async () => {
  const { assistant, ring, runs } = await setup();
  await assistant('schedule_set', daily);
  // Monday rang only at the end of the day, a little late; Tuesday not at all.
  expect(await ring('2026-12-21 22:20')).toEqual(['brief']);
  expect(await ring('2026-12-23 07:30')).toEqual(['brief']);
  expect(await ring('2026-12-23 08:30')).toEqual([]);
  expect(runs('brief')).toEqual([
    ['2026-12-21T15:30:00.000Z', 'done', 'made up'],
    ['2026-12-22T15:30:00.000Z', 'missed'],
    ['2026-12-23T15:30:00.000Z', 'done'],
  ]);
});

it('ends a late daily task with its day, not twelve hours on, and keeps a longer time the owner set', async () => {
  const { assistant, ring, runs } = await setup();
  const evening = { ...daily, cron: zone('0 22 * * *') };
  await assistant('schedule_set', evening);
  await assistant('schedule_set', { ...evening, task: 'kept', valid_minutes: 900 });
  expect(await ring('2026-12-22 07:30')).toEqual(['kept']);
  expect(runs('brief')).toEqual([['2026-12-22T06:00:00.000Z', 'missed']]);
  // Its next run would end an hour after the last alarm; the other one says what it was given.
  const { tasks } = await assistant('schedule_list');
  expect(tasks).toMatchObject([
    { task: 'brief', valid_minutes: 60 },
    { task: 'kept', valid_minutes: 900 },
    { task: 'seed-day' },
  ]);
});

it('makes up only the newest of several missed runs', async () => {
  const { assistant, ring, runs } = await setup();
  await assistant('schedule_set', { ...daily, cron: zone('30 7,8,12,15 * * *') });
  expect(await ring('2026-12-21 15:40')).toEqual(['brief']);
  expect(runs('brief')?.map(([, state]) => state)).toEqual(['missed', 'missed', 'missed', 'done']);
});

it('gives a run of the time a task had before a change up once the new time comes', async () => {
  const { assistant, at, ring, runs } = await setup();
  await assistant('schedule_set', weekly);
  at('2026-12-25 12:50');
  await assistant('schedule_set', { task: 'shop', cron: zone('0 15 * * 5') });
  // The run of the old time is still there to be made up, until the new time comes.
  expect(runs('shop')).toEqual([['2026-12-25T20:00:00.000Z', 'owed']]);
  expect(await ring('2026-12-25 15:00')).toEqual(['shop']);
  expect(await ring('2026-12-25 19:00')).toEqual([]);
  expect(runs('shop')).toEqual([
    ['2026-12-25T20:00:00.000Z', 'missed'],
    ['2026-12-25T23:00:00.000Z', 'done'],
  ]);
});

it('keeps the owner’s clock over both changes of it', async () => {
  // The clocks go forward on 2027-03-14 and back on 2027-11-07, both Sundays, at two in the morning.
  const spring = await setup(Date.parse('2027-03-12T13:00:00Z'));
  await spring.assistant('schedule_set', daily);
  expect(await spring.ring('2027-03-13 07:30')).toEqual(['brief']);
  expect(await spring.ring('2027-03-14 07:20', 'day', '-07:00')).toEqual([]);
  expect(await spring.ring('2027-03-14 07:30', 'day', '-07:00')).toEqual(['brief']);
  expect(spring.runs('brief')?.map(([due]) => due)).toEqual([
    '2027-03-12T15:30:00.000Z',
    '2027-03-13T15:30:00.000Z',
    '2027-03-14T14:30:00.000Z',
  ]);

  const autumn = await setup(Date.parse('2027-11-05T13:00:00Z'));
  await autumn.assistant('schedule_set', { ...weekly, cron: zone('0 15 * * 6') });
  await autumn.assistant('schedule_set', daily);
  expect(await autumn.ring('2027-11-06 07:30', 'day', '-07:00')).toEqual(['brief']);
  // Saturday 15:00 and later were missed. The same time of Sunday is 25 hours on, and still in time.
  expect(await autumn.ring('2027-11-07 07:30')).toEqual(['shop', 'brief']);
  const last = await setup(Date.parse('2027-11-05T13:00:00Z'));
  await last.assistant('schedule_set', { ...weekly, cron: zone('0 15 * * 6') });
  expect(await last.ring('2027-11-07 15:10')).toEqual(['shop']);
  // The day's last alarm is at 22:00 by the clock of that day.
  const evening = await setup(Date.parse('2027-11-06T13:00:00Z'));
  await evening.assistant('schedule_set', daily);
  expect(await evening.ring('2027-11-07 22:10')).toEqual(['brief']);
  const { alarms } = await evening.assistant('assistant_setup');
  expect(alarms.map(({ time, time_zone }) => [time, time_zone])).toEqual(
    DAY_SLOTS.map((time) => [time, 'America/Los_Angeles']),
  );
});

it('asks for one alarm at each fixed time every day, whatever the tasks, and leaves other channels as they were', async () => {
  const { assistant, channel } = await setup();
  await assistant('schedule_set', { ...weekly, channel: 'plain' });
  const before = (await assistant('assistant_setup')).alarms.filter((alarm) => alarm.channel === 'plain');
  expect(before).toMatchObject([
    { time: '12:00', days: ['Fri'] },
    { time: '14:00', days: ['Fri'], make_up: true },
  ]);

  await channel('money', ['19:00', '07:30', '12:00', '07:30']);
  await assistant('schedule_set', daily);
  await assistant('schedule_set', { ...weekly, task: 'friday' });
  await assistant('schedule_set', { task: 'call', name: 'Synthetic call', at: '2026-12-25T23:00:00Z', channel: 'day' });
  const { alarms } = await assistant('schedule_set', { ...daily, task: 'cash', channel: 'money' });
  expect(alarms.filter((alarm) => alarm.channel === 'plain')).toEqual(before);
  const zoned = { time_zone: 'America/Los_Angeles', days: 'daily' };
  const alarm = (name: string, time: string, tasks: string[] = []) => ({
    ...zoned,
    channel: name,
    time,
    tasks,
    prompt: alarmPrompt(name),
  });
  expect(alarms.filter(({ channel: name }) => name !== 'plain')).toEqual([
    alarm('day', '07:30', ['brief']),
    alarm('day', '08:30'),
    alarm('day', '12:00', ['friday']),
    alarm('day', '15:00', ['call']),
    alarm('day', '19:00'),
    alarm('day', '22:00'),
    alarm('money', '07:30', ['cash']),
    alarm('money', '12:00'),
    alarm('money', '19:00'),
  ]);

  // One conversation has the times of all channels together; a task without fixed times joins one close to its own.
  const { alarms_one_chat } = await assistant('assistant_setup');
  expect(alarms_one_chat).toEqual([
    { ...zoned, time: '07:30', tasks: ['brief', 'cash'] },
    { ...zoned, time: '08:30', tasks: [] },
    { ...zoned, time: '12:00', tasks: ['friday', 'shop'] },
    { ...zoned, time: '15:00', tasks: ['call'] },
    { ...zoned, time: '19:00', tasks: [] },
    { ...zoned, time: '22:00', tasks: [] },
  ]);
});

it('keeps a time between two alarms, says which is nearest and does the task on time at the next one', async () => {
  const { assistant, ring, runs } = await setup();
  const off = await assistant('schedule_set', { ...daily, cron: zone('0 9,16 * * *'), make_up: 'none' });
  expect(off['off_slot']).toEqual([
    { time: '09:00', nearest: '08:30', done_at: '12:00' },
    { time: '16:00', nearest: '15:00', done_at: '19:00' },
  ]);
  expect(off['off_slot_note']).toContain('schedule_set');
  // Not refused and not moved.
  expect(await assistant('schedule_list')).toMatchObject({ tasks: [{ task: 'brief', cron: '0 9,16 * * *' }, {}] });
  // It waits for its alarm, so it is neither late there nor lost, although it is never made up.
  expect(await ring('2026-12-21 12:10')).toEqual(['brief']);
  expect(runs('brief')).toEqual([['2026-12-21T17:00:00.000Z', 'done']]);

  const night = await assistant('schedule_set', {
    task: 'late',
    name: 'Late',
    cron: zone('30 23 * * *'),
    channel: 'day',
  });
  expect(night['off_slot']).toEqual([{ time: '23:30', nearest: '22:00', done_at: '07:30', done_day: 'after' }]);
  expect(await ring('2026-12-22 07:30')).toEqual(['late']);

  // A time in another zone is read on the owner's clock; one on an alarm says nothing, nor does another change.
  expect(
    (await assistant('schedule_set', { task: 'late', cron: 'CRON_TZ=UTC 0 20 * * *' }))['off_slot'],
  ).toBeUndefined();
  expect((await assistant('schedule_set', { task: 'brief', name: 'Renamed' }))['off_slot']).toBeUndefined();
  expect(await assistant('assistant_check')).toMatchObject({
    checks: expect.arrayContaining([
      expect.objectContaining({ id: 'tasks_on_slot', state: 'waiting', tasks: ['brief'] }),
    ]) as unknown,
  });
  const { tasks } = await assistant('assistant_setup');
  expect(tasks).toMatchObject([{ task: 'late' }, { task: 'brief', off_slot: [{}, {}] }]);
});

it('keeps weekly memory-dream on the 22:00 fixed slot with zero off_slot warning (unlike 21:00)', async () => {
  const { assistant } = await setup();
  const off = await assistant('schedule_set', {
    task: 'memory-dream',
    name: 'Weekly Memory Dream',
    cron: zone('0 21 * * 0'),
    channel: 'day',
  });
  expect(off['off_slot']).toEqual([{ time: '21:00', nearest: '22:00', done_at: '22:00' }]);
  const aligned = await assistant('schedule_set', {
    task: 'memory-dream',
    cron: zone('0 22 * * 0'),
  });
  expect(aligned['off_slot']).toBeUndefined();
});

it('says of a reminder between two alarms what it was planned for, and only of a missed one that it is late', async () => {
  const { assistant, at } = await setup();
  const call = { task: 'call', name: 'Synthetic call', at: '2026-12-21T17:00:00Z', channel: 'day' };
  expect((await assistant('schedule_set', call))['off_slot']).toMatchObject([{ time: '09:00', done_at: '12:00' }]);
  at('2026-12-21 12:00');
  const told = await assistant('schedule_next', { channel: 'day' });
  expect(told['work']).toContain('原定 12 月 21 日 09:00');
  expect(told['work']).not.toContain('补发');
  await assistant('schedule_finish', { task: 'call', outcome: 'done' });
  await assistant('schedule_set', { ...call, task: 'other', at: '2026-12-21T23:00:00Z' });
  at('2026-12-21 19:00');
  expect((await assistant('schedule_next', { channel: 'day' }))['work']).toContain('补发');
});

it('changes the fixed times of a known channel for the assistant in charge, and takes them away again', async () => {
  const { assistant, as, records, runs, at } = await setup();
  await assistant('assistant_take_over', { all: true });
  await assistant('schedule_set', { ...daily, cron: zone('0 9 * * *') });
  const list = async () => (await assistant('schedule_list'))['slots'];
  expect(await list()).toEqual([{ channel: 'day', times: DAY_SLOTS, time_zone: 'America/Los_Angeles' }]);

  for (const wrong of [['7:30'], ['24:00'], ['07:30:00'], Array.from({ length: 25 }, () => '07:30')])
    expect(await assistant('schedule_slots_set', { channel: 'day', times: wrong })).toEqual({ refused: true });
  expect(await assistant('schedule_slots_set', { channel: 'typo', times: ['07:30'] })).toEqual({ refused: true });
  expect(await as('openai-mcp')('schedule_slots_set', { channel: 'day', times: [] })).toEqual({ refused: true });
  expect(await list()).toHaveLength(1);

  // What was due before the change keeps the limits it had then.
  at('2026-12-21 10:00');
  const changed = await assistant('schedule_slots_set', { channel: 'day', times: ['10:30', '08:00'] });
  expect(changed).toMatchObject({
    before: DAY_SLOTS,
    times: ['08:00', '10:30'],
    tasks_off_slot: [{ task: 'brief', off_slot: [{ time: '09:00', nearest: '08:00', done_at: '10:30' }] }],
    alarms: [{ time: '08:00' }, { time: '10:30' }],
  });
  at('2026-12-21 22:30');
  expect(runs('brief')?.[0]?.[1]).toBe('owed');

  const cleared = await assistant('schedule_slots_set', { channel: 'day', times: [] });
  expect(cleared.alarms).toMatchObject([
    { time: '09:00', days: 'daily' },
    { time: '11:00', make_up: true },
  ]);
  expect(await list()).toEqual([]);

  // A channel whose last task is gone still has its alarms, and they stay silent.
  records.schedules.slots.set('empty', ['07:30'], START);
  expect(await assistant('schedule_next', { channel: 'empty' })).toMatchObject({ task: null });
});

it('reads a registry that was written before there were any', () => {
  const storage = createTestWorkStorage();
  const old = new ScheduleStore(storage);
  const task = (name: string, cron: string, valid_minutes?: number) => {
    old.set({ task: name, name, cron: zone(cron), channel: 'day', valid_minutes }, 'claude', START);
  };
  task('daily', '30 7 * * *', 720);
  task('daily-longer', '30 7 * * *', 900);
  task('weekly', '0 12 * * 5', 720);
  task('weekly-longer', '0 19 * * 0', 2880);
  old.set({ task: 'once', name: 'once', at: START + 60 * MINUTE, valid_minutes: 1440 }, 'claude', START);
  storage.sql.exec('ALTER TABLE scheduled_tasks DROP COLUMN valid_default');
  storage.sql.exec('DROP TABLE channel_slots');

  const store = new ScheduleStore(storage);
  const valid = () => Object.fromEntries(store.view(START).tasks.map((row) => [row.task, row.valid_minutes]));
  // What nobody had set goes by how often the task comes; no time is made shorter, and none anyone set is changed.
  const kept = { 'daily-longer': 900, 'weekly-longer': 2880 };
  expect(valid()).toEqual({ ...kept, daily: 720, weekly: 1500, once: 1500 });
  store.setSlots('day', DAY_SLOTS, START);
  expect(valid()).toEqual({ ...kept, daily: 15.5 * 60, weekly: 1500, once: 1500 });
  expect(new ScheduleStore(storage).slots.of('day')).toEqual(DAY_SLOTS);
});

it('takes a task for met by a slot only where its alarm may not ring too early for it', () => {
  expect(SLOT_SPARE_MINUTES).toBe(EARLY_MS / MINUTE - DRIFT_MINUTES);
  const done = (time: string) => doneAt(MONEY_SLOTS, Date.parse(`2026-12-21T${time}:00-08:00`));
  expect(['07:30', '07:32', '07:33', '23:59'].map(done)).toEqual(['07:30', '07:30', '12:00', '07:30']);
});

it('tells a reminder set just before an alarm at that alarm, also when it rings a little early', async () => {
  const { assistant, at, ring } = await setup();
  const call = { task: 'call', name: 'Synthetic call', at: '2026-12-21T20:00:00Z', channel: 'day' };
  at('2026-12-21 11:52');
  await assistant('schedule_set', call);
  expect(await ring('2026-12-21 11:55')).toEqual(['call']);
  // One for a few minutes on, set after the alarm rang, waits for the next: the run that set it asks on at once.
  at('2026-12-21 12:01');
  const soon = await assistant('schedule_set', { ...call, task: 'soon', at: '2026-12-21T20:02:00Z' });
  expect(soon['off_slot']).toEqual([{ time: '12:02', nearest: '15:00', done_at: '15:00' }]);
  expect(await ring('2026-12-21 12:01')).toEqual([]);
  expect(await ring('2026-12-21 15:00')).toEqual(['soon']);
});

it('offers a reminder only a time that is still to come', async () => {
  const { assistant, at } = await setup();
  at('2026-12-21 12:30');
  const call = { task: 'call', name: 'Synthetic call', at: '2026-12-21T21:00:00Z', channel: 'day' };
  expect((await assistant('schedule_set', call))['off_slot']).toEqual([
    { time: '13:00', nearest: '15:00', done_at: '15:00' },
  ]);
  const later = { ...call, at: '2026-12-22T00:00:00Z' };
  expect((await assistant('schedule_set', later))['off_slot']).toEqual([
    { time: '16:00', nearest: '15:00', done_at: '19:00' },
  ]);
  // A nearest time across midnight says on which day it is.
  const night = { task: 'night', name: 'Night', cron: zone('30 0 * * 5'), channel: 'day' };
  expect((await assistant('schedule_set', night))['off_slot']).toEqual([
    { time: '00:30', nearest: '22:00', nearest_day: 'before', done_at: '07:30' },
  ]);
});

it('lets a run that waits for its alarm wait for the new one when the times or the channel change', async () => {
  const evening = { task: 'eve', name: 'Synthetic evening', cron: zone('0 21 * * *'), channel: 'day' };
  const slots = await setup();
  await slots.assistant('schedule_set', evening);
  slots.at('2026-12-21 21:30');
  await slots.assistant('schedule_slots_set', { channel: 'day', times: ['07:30', '23:30'] });
  expect(await slots.ring('2026-12-21 23:30')).toEqual(['eve']);

  const moved = await setup();
  await moved.channel('late', ['08:00', '23:30']);
  await moved.assistant('schedule_set', evening);
  moved.at('2026-12-21 21:30');
  await moved.assistant('schedule_set', { task: 'eve', channel: 'late' });
  expect(await moved.ring('2026-12-21 22:00')).toEqual([]);
  expect(await moved.ring('2026-12-21 23:30', 'late')).toEqual(['eve']);

  // One that is never made up waits too, unless it was missed already.
  const once = await setup();
  await once.assistant('schedule_set', { ...evening, cron: zone('0 9 * * *'), make_up: 'none' });
  await once.assistant('schedule_set', { ...evening, task: 'gone', cron: zone('30 8 * * *'), make_up: 'none' });
  once.at('2026-12-21 10:00');
  await once.assistant('schedule_slots_set', { channel: 'day', times: ['08:30', '13:00'] });
  expect(await once.ring('2026-12-21 13:00')).toEqual(['eve']);
  expect(once.runs('gone')).toEqual([['2026-12-21T16:30:00.000Z', 'missed']]);
});

it('counts no miss for a waiting run whose task was moved onto the alarm', async () => {
  const { assistant, at, ring, runs } = await setup();
  await assistant('schedule_set', { ...daily, cron: zone('0 9 * * *') });
  at('2026-12-21 10:00');
  await assistant('schedule_set', { task: 'brief', cron: zone('0 12 * * *') });
  expect(await ring('2026-12-21 12:00')).toEqual(['brief']);
  expect(runs('brief')).toEqual([['2026-12-21T20:00:00.000Z', 'done']]);
});

it('hands a task due after the last alarm out the next morning, however late that rings', async () => {
  const { assistant, ring } = await setup();
  await assistant('schedule_set', { ...daily, cron: zone('30 23 * * *'), grace_minutes: 1 });
  expect(await ring('2026-12-21 22:00')).toEqual([]);
  expect(await ring('2026-12-22 08:10')).toEqual(['brief']);
});

it('makes the last run before a break up the next day, and a daily one never at an alarm of the next day', async () => {
  const { assistant, ring, channel } = await setup();
  await assistant('schedule_set', { ...daily, task: 'weekend', cron: zone('0 19 * * 0,6') });
  await assistant('schedule_set', { ...daily, task: 'weekdays', cron: zone('0 19 * * 1-5') });
  // Monday was missed and Tuesday comes: it is over. Friday and Sunday were, and nothing comes the day after.
  expect(await ring('2026-12-22 07:30')).toEqual([]);
  expect(await ring('2026-12-26 07:30')).toEqual(['weekdays']);
  expect(await ring('2026-12-27 07:30')).toEqual([]);
  expect(await ring('2026-12-28 07:30')).toEqual(['weekend']);

  await channel('early', ['00:15', '12:00', '23:30']);
  await assistant('schedule_set', { ...daily, task: 'noon', cron: zone('0 12 * * *'), channel: 'early' });
  expect(await ring('2026-12-30 00:15', 'early')).toEqual([]);
});

it('never hands a task with a short time to live out between its two times', async () => {
  const { assistant, channel, ring } = await setup();
  await channel('ops', ['10:33', '12:33', '21:33']);
  const twice = { task: 'twice', name: 'Synthetic', cron: zone('33 10,21 * * *'), channel: 'ops' };
  await assistant('schedule_set', { ...twice, make_up: 'rerun_unstarted', grace_minutes: 25, valid_minutes: 40 });
  expect(await ring('2026-12-21 12:33', 'ops')).toEqual([]);
  expect(await ring('2026-12-21 22:05', 'ops')).toEqual(['twice']);
  expect(await ring('2026-12-22 10:28', 'ops')).toEqual(['twice']);
  expect(await ring('2026-12-22 12:33', 'ops')).toEqual([]);
});

it.each([
  ['no make-up', { make_up: 'none' }],
  ['default rule', {}],
  ['short lifetime', { valid_minutes: 60 }],
] as const)('the first available alarm is on time with %s', async (_title, rule) => {
  const { assistant, at, runs, records } = await setup();
  at('2026-12-21 12:01');
  const task = 'soon';
  const input = { task, name: 'Synthetic reminder', at: '2026-12-21T20:02:00Z', channel: 'day', ...rule };
  const reply = await assistant('schedule_set', input);
  expect(reply['off_slot']).toEqual([{ time: '12:02', nearest: '15:00', done_at: '15:00' }]);
  expect(reply.alarms.find((alarm) => alarm.channel === 'day' && alarm.time === '15:00')?.tasks).toContain(task);
  expect((await assistant('schedule_next', { channel: 'day' }))['task']).toBeNull();
  at('2026-12-21 15:00');
  expect(records.schedules.reminder(task)?.rings_at).toBe(Date.parse('2026-12-21T23:00:00Z'));
  const told = await assistant('schedule_next', { channel: 'day' });
  expect(told).toMatchObject({ task, trial: false });
  expect(told['work']).toContain('这个频道的闹钟到现在才响');
  expect(told['work']).not.toContain('补发');
  await assistant('schedule_finish', { task, outcome: 'done' });
  expect(runs(task)).toEqual([['2026-12-21T20:02:00.000Z', 'done']]);
});

it('renaming or editing a reminder keeps its first alarm until its time is reset', async () => {
  const { assistant, at, records } = await setup();
  at('2026-12-21 12:01');
  const task = 'soon';
  await assistant('schedule_set', { task, name: 'Synthetic', at: '2026-12-21T20:02:00Z', channel: 'day' });
  at('2026-12-21 15:01');
  for (const change of [{ name: 'Updated' }, { make_up: 'none' }]) {
    expect((await assistant('schedule_set', { task, ...change }))['created']).toBe(false);
    expect(records.schedules.reminder(task)?.rings_at).toBe(Date.parse('2026-12-21T23:00:00Z'));
  }
  const later = await assistant('schedule_set', { task, at: '2026-12-21T23:02:00Z' });
  expect(later['off_slot']).toMatchObject([{ done_at: '19:00' }]);
  expect(records.schedules.reminder(task)?.rings_at).toBe(Date.parse('2026-12-22T03:00:00Z'));
});

it.each([
  ['move', { make_up: 'none' }],
  ['resume', {}],
  ['first', { valid_minutes: 60 }],
  ['insert', { make_up: 'none' }],
] as const)('waits for an alarm that can actually ring after a %s', async (edit, rule) => {
  const { assistant, channel, at, runs, records, ring } = await setup();
  at('2026-12-21 11:00');
  const task = 'soon';
  const original = edit === 'move' ? 'other' : 'day';
  if (edit === 'first' || edit === 'insert') await channel('day', edit === 'first' ? [] : ['15:00']);
  await assistant('schedule_set', { task, name: 'Synthetic', channel: original, at: '2026-12-21T20:02:00Z', ...rule });
  if (edit === 'resume') await assistant('schedule_set', { task, enabled: false });
  at('2026-12-21 12:01');
  const changed =
    edit === 'move' || edit === 'resume'
      ? await assistant('schedule_set', { task, ...(edit === 'move' ? { channel: 'day' } : { enabled: true }) })
      : await assistant('schedule_slots_set', { channel: 'day', times: ['15:00', '12:00', '12:00'] });
  const hint = [{ time: '12:02', nearest: '15:00', done_at: '15:00' }];
  if (edit === 'move' || edit === 'resume') expect(changed['off_slot']).toEqual(hint);
  else expect(changed['tasks_off_slot']).toMatchObject([{ task, off_slot: hint }]);
  expect(changed.alarms.find((alarm) => alarm.channel === 'day' && alarm.time === '15:00')?.tasks).toContain(task);
  expect(records.schedules.reminder(task)?.rings_at).toBe(Date.parse('2026-12-21T23:00:00Z'));
  expect(await ring('2026-12-21 12:01')).toEqual([]);
  at('2026-12-21 14:00');
  expect(runs(task)).toEqual([['2026-12-21T20:02:00.000Z', 'waiting']]);
  expect(await ring('2026-12-21 15:00')).toEqual([task]);
  expect(runs(task)).toEqual([['2026-12-21T20:02:00.000Z', 'done']]);
  await assistant('schedule_slots_set', { channel: 'day', times: ['15:00', '19:00'] });
  expect(await ring('2026-12-21 19:00')).toEqual([]);
});

it('keeps an open reminder on a replay and waits across midnight only for a newly introduced past alarm', async () => {
  const { assistant, at, records, ring } = await setup();
  at('2026-12-21 21:00');
  const task = 'night';
  await assistant('schedule_set', { task, name: 'Synthetic', channel: 'day', at: '2026-12-22T06:02:00Z' });
  at('2026-12-21 22:01');
  await assistant('schedule_slots_set', { channel: 'day', times: ['22:00', '07:30', '22:00'] });
  expect(records.schedules.reminder(task)?.rings_at).toBe(Date.parse('2026-12-22T06:02:00Z'));
  expect(await ring('2026-12-21 22:01')).toEqual([task]);
  await assistant('schedule_set', { task: 'next', name: 'Synthetic', channel: 'day', at: '2026-12-22T07:32:00Z' });
  at('2026-12-21 23:31');
  await assistant('schedule_slots_set', { channel: 'day', times: ['07:30', '23:30'] });
  expect(records.schedules.reminder('next')?.rings_at).toBe(Date.parse('2026-12-22T15:30:00Z'));
  expect(await ring('2026-12-21 23:31')).toEqual([]);
  expect(await ring('2026-12-22 07:30')).toEqual(['next']);
});
