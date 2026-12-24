import { expect, it } from 'vitest';
import { registerAlarmTools, trialInstructions } from '../src/alarm-tools.ts';
import { ALARM_PROMPT } from '../src/alarms.ts';
import { registerAssistantTools, SETUP_INSTRUCTIONS, SKILL_PAGES, SKILL_VERSION } from '../src/assistant-tools.ts';
import { UNNAMED } from '../src/assistants.ts';
import { registerOpsAgentTools } from '../src/ops-agent-tools.ts';
import { OTHER_ASSISTANT, registerAssistantRecordTools, runStarted } from '../src/schedule-tools.ts';
import { TASK_TEXTS_MAX, TEXT_VERSIONS } from '../src/task-texts.ts';
import { createToolCaller, listTools } from './harness.ts';
import { OPS_ANSWERS } from './ops-answers.ts';
import { createTestRecords } from './records.ts';

const HOSTS = { PUBLIC_HOST: 'mcp.example.org', OPS_HOST: 'ops.example.org', OPS_OWNER_HOST: 'owner.example.org' };
const CONNECTIONS = ['main', 'ops_agent', 'ops_owner'] as const;
const TEXT = 'Synthetic: read the synthetic ledger and say what changed.';

type Answer = Record<string, unknown>;
interface CheckAnswer {
  you: string | null;
  ready: boolean;
  checks: { id: string; state: string; tasks?: string[] }[];
}

/** A task due at this hour's start (UTC), so that a call made now is its run. */
const dueNow = (task: string, trigger: string, evidence: 'checkin' | 'ops_round' | 'day_brief' = 'checkin') => ({
  trigger_id: trigger,
  name: `Synthetic ${task}`,
  cron: `CRON_TZ=UTC 0 ${String(new Date().getUTCHours())} * * *`,
  enabled: true,
  task,
  valid_minutes: 1440,
  evidence,
});

function setup(now: () => number = Date.now) {
  const records = createTestRecords();
  /** What one assistant's client gets. */
  const as = (client: string | null) => {
    const call = createToolCaller(
      'assistant-test',
      (server) => {
        registerAssistantRecordTools(server, records, now);
        registerAlarmTools(server, records, now);
        registerAssistantTools(server, records, HOSTS, now);
      },
      client,
    );
    return async (name: string, input: Answer = {}): Promise<Answer> => {
      const answer = await call(name, input);
      if (answer.error !== undefined || answer.result?.isError) return { refused: true };
      return answer.result?.structuredContent as Answer;
    };
  };
  return { records, old: as('claude-ai'), next: as('openai-mcp'), as };
}

const states = (answer: Answer) =>
  Object.fromEntries((answer as unknown as CheckAnswer).checks.map((check) => [check.id, check.state]));

it('tries each task beside the assistant that still does it, moves it once it was done, and moves all back', async () => {
  const { records, old, next } = setup();
  await old('schedule_sync', { channel: 'old', tasks: [dueNow('check', 'trig_old'), dueNow('empty', 'trig_empty')] });
  await old('schedule_text_set', { task: 'check', text: TEXT });
  expect(await old('schedule_start', { task: 'check' })).toMatchObject({ go: true, work: TEXT });
  await old('schedule_finish', { task: 'check', outcome: 'done' });

  // The new one is told all there is to set up: each alarm's prompt names no task and holds no text.
  const steps = await next('assistant_setup');
  const hour = String(new Date().getUTCHours()).padStart(2, '0');
  expect(steps).toMatchObject({
    you: 'chatgpt',
    in_charge: null,
    instructions: SETUP_INSTRUCTIONS,
    connections: [
      { url: 'https://mcp.example.org/mcp' },
      { url: 'https://ops.example.org/mcp' },
      { url: 'https://owner.example.org/mcp' },
    ],
    skill_version: SKILL_VERSION,
    alarm_prompt: ALARM_PROMPT,
    alarms: [{ time: `${hour}:00`, time_zone: 'UTC', days: 'daily', tasks: ['check', 'empty'] }, { make_up: true }],
    tasks: [
      { task: 'check', assistant: 'claude', text_kept: true },
      { task: 'empty', assistant: 'claude', text_kept: false },
    ],
  });
  expect(JSON.stringify(steps)).not.toContain(TEXT);
  // An alarm runs alone, and a client may call the connection anything, so its prompt goes by the tool's name.
  expect(ALARM_PROMPT).toContain('schedule_next');
  expect(ALARM_PROMPT).not.toContain('Personal Cloud');

  // The real run is the old one's, and nothing can be taken over before a trial.
  expect(await next('schedule_start', { task: 'check' })).toMatchObject({ go: false, reason: OTHER_ASSISTANT });
  expect(await next('schedule_set', { task: 'check', enabled: false })).toEqual({ refused: true });
  expect(await next('assistant_take_over')).toEqual({ refused: true });
  expect(records.assistants.inCharge()).toBeNull();

  // Its first alarm hands it the task to try, with the text, and only once; one without a text cannot be tried.
  expect(await next('schedule_next')).toMatchObject({
    task: 'check',
    trial: true,
    work: TEXT,
    instructions: trialInstructions(),
  });
  expect(await next('schedule_finish', { task: 'check', outcome: 'done' })).toMatchObject({ trial: true });
  expect(await next('schedule_next')).toEqual({ task: null, instructions: expect.any(String) as string });
  expect(await old('schedule_list')).toMatchObject({ tasks: [{ task: 'check', assistant: 'claude' }, {}] });
  for (const connection of CONNECTIONS)
    records.assistants.seen(connection, { name: 'openai-mcp', version: '1' }, Date.now());
  const checked = await next('assistant_check', { skill_version: SKILL_VERSION });
  expect(checked).toMatchObject({ ready: false, trials: [{ task: 'check', state: 'passed', starts: 1 }] });
  expect(states(checked)).toEqual({
    connection_main: 'ok',
    connection_ops_agent: 'ok',
    connection_ops_owner: 'ok',
    skill: 'ok',
    texts_kept: 'todo',
    tasks_channel: 'ok',
    tasks_on_slot: 'ok',
    tasks_tried: 'waiting',
    tasks_yours: 'todo',
    tasks_ran: 'waiting',
  });

  // What it tried is its own now; the other task goes on where it was.
  expect(await next('assistant_take_over')).toMatchObject({
    changed: true,
    moved: ['check'],
    stay: [{ task: 'empty', assistant: 'claude', trial: null }],
  });
  const held = await old('schedule_start', { task: 'check' });
  expect(held).toMatchObject({ go: false, reason: OTHER_ASSISTANT, assistant: 'chatgpt', work: null, owed: [] });
  expect(await next('schedule_list')).toMatchObject({
    tasks: [{ task: 'check', assistant: 'chatgpt', runs: [{ state: 'done' }] }, { task: 'empty' }],
  });

  // The owner takes everything back at once, tried or not.
  expect(await old('assistant_take_over', { all: true })).toMatchObject({ moved: ['check'], stay: [] });
  expect(await old('schedule_start', { task: 'check' })).toMatchObject({ go: false, reason: 'done' });
  expect(await next('schedule_start', { task: 'check' })).toMatchObject({ go: false, reason: OTHER_ASSISTANT });
});

it('takes the stopped tasks over too, so that the new assistant can start them again', async () => {
  const { records, old, next } = setup();
  const now = Date.now();
  records.schedules.sync('old', [dueNow('on', 'trig_on'), dueNow('untried', 'trig_untried')], now, 'claude');
  records.schedules.set({ task: 'off', name: 'Off', cron: 'CRON_TZ=UTC 0 9 * * *', enabled: false }, 'claude', now);
  // Nothing moves before a trial, the stopped one neither.
  expect(await next('assistant_take_over')).toEqual({ refused: true });
  expect(await next('schedule_set', { task: 'off', enabled: true })).toEqual({ refused: true });
  records.trials.begin('on', 'chatgpt', now);
  records.trials.finish('on', 'chatgpt', 'done', null, now);
  expect(await next('assistant_take_over')).toMatchObject({
    moved: ['on'],
    moved_stopped: ['off'],
    stay: [{ task: 'untried' }],
  });
  expect(await next('schedule_set', { task: 'off', enabled: true })).toMatchObject({ created: false });
  expect(await old('schedule_set', { task: 'off', enabled: false })).toEqual({ refused: true });
  expect(await old('assistant_take_over', { all: true })).toMatchObject({ moved_stopped: [] });
});

it('asks for a new trial once a task was taken back', async () => {
  const { records, old, next } = setup();
  await old('schedule_sync', { channel: 'old', tasks: [dueNow('check', 'trig_old')] });
  await old('schedule_text_set', { task: 'check', text: TEXT });
  expect(await next('schedule_next')).toMatchObject({ task: 'check', trial: true });
  await next('schedule_finish', { task: 'check', outcome: 'done' });
  expect(await next('assistant_take_over')).toMatchObject({ moved: ['check'] });
  expect(await old('assistant_take_over', { all: true })).toMatchObject({ moved: ['check'] });
  // What it showed before it failed the real run counts no more.
  expect(states(await next('assistant_check'))).toMatchObject({ tasks_tried: 'waiting' });
  expect(await next('assistant_take_over')).toEqual({ refused: true });
  expect(await next('schedule_next')).toMatchObject({ task: 'check', trial: true });
  expect(records.trials.of('chatgpt', Date.now()).get('check')).toMatchObject({ state: 'running', starts: 1 });
});

it('records the end of a real run although a trial was open when everything was taken over', async () => {
  const { records, next } = setup();
  const { task, name, cron } = dueNow('check', 'trig_old');
  records.schedules.set({ task, name, cron }, 'claude', Date.now() - 24 * 60 * 60_000);
  records.trials.begin('check', 'chatgpt', Date.now());
  expect(await next('assistant_take_over', { all: true })).toMatchObject({ moved: ['check'] });
  expect(await next('schedule_next')).toMatchObject({ task: 'check', trial: false });
  const finished = await next('schedule_finish', { task: 'check', outcome: 'done' });
  expect(finished).toMatchObject({ task: 'check', recorded: true });
  expect(finished['trial']).toBeUndefined();
  expect(await next('schedule_next')).toMatchObject({ task: null });
});

it('tells a client without a name from every other one', async () => {
  const { records, as } = setup();
  records.schedules.sync('chan', [dueNow('check', 'trig')], Date.now(), 'claude');
  const nameless = as(null);
  expect(await nameless('schedule_start', { task: 'check' })).toMatchObject({ go: true, work: null });
  expect(await nameless('assistant_check')).toMatchObject({ you: null, ready: false });
  expect(await nameless('assistant_take_over', { all: true })).toMatchObject({ moved: ['check'] });
  expect(await as('claude-ai')('schedule_start', { task: 'check' })).toMatchObject({
    go: false,
    assistant: UNNAMED,
  });
});

it('stops the other assistant before its round reaches Home, and leaves every other call alone', async () => {
  const { records } = setup();
  const tasks = [dueNow('round', 'trig', 'ops_round'), dueNow('morning', 'trig_morning', 'day_brief')];
  records.schedules.sync('chan', tasks, Date.now(), 'chatgpt');
  let checkins = 0;
  const home = {
    checkin: () => {
      checkins++;
      return Promise.resolve(OPS_ANSWERS.checkin);
    },
    readItems: () => Promise.resolve(OPS_ANSWERS.readItems),
  } as never;
  const register = (server: Parameters<typeof registerOpsAgentTools>[0]) => {
    registerOpsAgentTools(server, { HOME_OPS_AGENT: home }, records);
  };
  const [old, next] = [createToolCaller('ops', register, 'claude-ai'), createToolCaller('ops', register, 'openai-mcp')];
  expect((await old('ops_checkin', { action: 'start' })).result?.structuredContent).toEqual({
    ok: false,
    code: OTHER_ASSISTANT,
    home_path: null,
    lease_id: null,
    token: null,
    expires_at: null,
  });
  expect(checkins).toBe(0);
  // A fix run of the owner's Claude project reads on, whoever is in charge.
  expect((await old('ops_items_list')).result?.structuredContent).toEqual(OPS_ANSWERS.readItems);
  await next('ops_checkin', { action: 'start' });
  expect(checkins).toBe(1);
  expect(
    records.schedules
      .view(Date.now())
      .tasks.find(({ task }) => task === 'round')
      ?.runs.at(-1)?.state,
  ).toBe('running');

  // The same for a run the server records by itself.
  expect(runStarted(records, 'day_brief', Date.now(), 'claude')).toMatchObject({ go: false, reason: OTHER_ASSISTANT });
  expect(runStarted(records, 'day_brief', Date.now(), 'chatgpt')).toMatchObject({ go: true });
  expect(runStarted(records, 'ops_brief', Date.now(), 'chatgpt')).toBeNull();
});

it("keeps a task's text by version", async () => {
  const { records, old } = setup();
  await old('schedule_sync', {
    channel: 'chan',
    tasks: [dueNow('morning', 'trig_a', 'day_brief'), dueNow('empty', 'trig_b')],
  });
  expect(await old('schedule_text_get', { task: 'morning' })).toEqual({ task: 'morning', text: null });
  expect((await old('assistant_setup'))['tasks']).toMatchObject([
    { task: 'empty', text_kept: false },
    { task: 'morning', text_kept: false },
  ]);
  expect((await old('assistant_check'))['checks']).toContainEqual(
    expect.objectContaining({ id: 'texts_kept', state: 'todo', tasks: ['empty', 'morning'] }),
  );
  expect(await old('schedule_text_set', { task: 'morning', text: TEXT })).toMatchObject({ version: 1, changed: true });
  expect(await old('schedule_text_set', { task: 'morning', text: TEXT })).toMatchObject({ version: 1, changed: false });
  // A first text is news to nobody; another one is, and the first can be read back.
  expect(records.texts.changedSince('2026-01-01T00:00:00Z')).toEqual([]);
  await old('schedule_text_set', { task: 'morning', text: 'Synthetic second.' });
  expect(records.texts.changedSince('2026-01-01T00:00:00Z')).toMatchObject([{ task: 'morning', version: 2 }]);
  expect(records.texts.changedSince('2999-01-01T00:00:00Z')).toEqual([]);
  expect(await old('schedule_text_get', { task: 'morning', version: 1 })).toMatchObject({ text: TEXT });
  expect(await old('schedule_text_get', { task: 'morning' })).toMatchObject({ version: 2, assistant: 'claude' });
  // schedule_list reads the same with the task's line of the registry; alone it leaves the texts out.
  expect(await old('schedule_list', { task: 'morning' })).toMatchObject({
    tasks: [{ task: 'morning' }],
    text: { version: 2, text: 'Synthetic second.' },
  });
  expect(await old('schedule_list', { task: 'morning', version: 1 })).toMatchObject({ text: { text: TEXT } });
  expect(await old('schedule_list', { task: 'empty' })).toMatchObject({ tasks: [{ task: 'empty' }], text: null });
  expect(await old('schedule_list')).not.toHaveProperty('text');
  for (let index = 0; index < TEXT_VERSIONS; index++) records.texts.set('morning', `v${String(index)}`, null, index);
  expect(await old('schedule_text_get', { task: 'morning', version: 2 })).toMatchObject({ text: null });
  for (let index = 1; index < TASK_TEXTS_MAX; index++) records.texts.set(`t-${String(index)}`, TEXT, null, index);
  expect(await old('schedule_text_set', { task: 'one-more', text: TEXT })).toEqual({ refused: true });
});

it('reads the guides on demand and refuses nonexistent topics', async () => {
  const { next } = setup();
  for (const topic of [
    'cloud',
    'schedule',
    'work',
    'tasks',
    'ops',
    'watch',
    'books',
    'memory',
    'inbox',
    'brief',
    'assistant-change',
    'mail-recall-notes',
    'graph',
    'newsletter',
    'action-notices',
  ]) {
    const answer = await next('guide', { topic });
    expect(answer['topic'], topic).toBe(topic);
    expect(answer['text'], topic).toBeTruthy();
  }
  const cloud = await next('guide', { topic: 'cloud' });
  expect(cloud['text']).toContain('memory_look');
  expect(cloud['text']).toContain('schedule_next({channel})');
  for (const topic of ['constructor', 'made-up']) expect(await next('guide', { topic })).toEqual({ refused: true });
});

it('hands the skill over page by page, and marks only the reads as reads', async () => {
  const { records, next } = setup();
  const pages = await Promise.all(
    SKILL_PAGES.map((_page, index) => next('assistant_setup', { part: 'skill', page: index + 1 })),
  );
  expect(pages.map((page) => page['text'])).toEqual(SKILL_PAGES);
  expect(pages[0]).toMatchObject({ skill_version: SKILL_VERSION, page: 1, pages: SKILL_PAGES.length });
  expect(await next('assistant_setup', { part: 'skill', page: SKILL_PAGES.length + 1 })).toEqual({ refused: true });
  expect(states(await next('assistant_check', { skill_version: '00000000' }))).toMatchObject({ skill: 'todo' });

  const tools = await listTools('assistant-test', (server) => {
    registerAssistantTools(server, records, HOSTS);
  });
  expect(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])).toEqual([
    ['guide', true],
    ['assistant_setup', true],
    ['assistant_check', true],
    ['assistant_take_over', false],
    ['schedule_text_get', true],
    ['schedule_text_set', false],
  ]);
});

it('sets up a separate prompt and destination for each alarm at the same hour', async () => {
  const { old, next } = setup();
  const cron = 'CRON_TZ=UTC 30 7 * * *';
  for (const [task, channel] of [
    ['first', 'A'],
    ['second', 'B'],
  ] as const) {
    await old('schedule_sync', { channel, tasks: [{ ...dueNow(task, task), cron, make_up: 'none' }] });
  }
  const steps = await next('assistant_setup');
  expect(steps).toMatchObject({
    alarm_prompt: ALARM_PROMPT,
    tasks: [
      { task: 'first', channel: 'A' },
      { task: 'second', channel: 'B' },
    ],
    alarms: [
      {
        time: '07:30',
        channel: 'A',
        tasks: ['first'],
        prompt: expect.stringContaining('schedule_next({"channel":"A"})') as string,
      },
      {
        time: '07:30',
        channel: 'B',
        tasks: ['second'],
        prompt: expect.stringContaining('schedule_next({"channel":"B"})') as string,
      },
    ],
  });
  expect(SETUP_INSTRUCTIONS).toMatch(/5\..*alarms.*channel.*prompt/);
});

it('asks for the alarms of missed runs too, and gives the times for a single conversation beside them', async () => {
  const { old } = setup();
  const morning = { cron: 'CRON_TZ=UTC 30 7 * * *', valid_minutes: 270 };
  await old('schedule_sync', { channel: 'A', tasks: [{ ...dueNow('early', 'trig_a'), ...morning }] });
  const later = { ...dueNow('late', 'trig_b'), cron: 'CRON_TZ=UTC 0 10 * * *', make_up: 'none' };
  await old('schedule_sync', { channel: 'B', tasks: [later] });
  const wanted = {
    alarm_prompt: ALARM_PROMPT,
    alarms: [
      { channel: 'A', time: '07:30', tasks: ['early'] },
      { channel: 'B', time: '10:00', tasks: ['late'] },
      {
        channel: 'A',
        time: '09:30',
        days: 'daily',
        tasks: ['early'],
        make_up: true,
        prompt: expect.stringContaining('schedule_next({"channel":"A"})') as string,
      },
    ],
    // The other channel's alarm comes in time where there is only one.
    alarms_one_chat: [
      { time: '07:30', time_zone: 'UTC', days: 'daily', tasks: ['early'] },
      { time: '10:00', time_zone: 'UTC', days: 'daily', tasks: ['late'] },
    ],
  };
  const steps = await old('assistant_setup');
  expect(steps).toMatchObject(wanted);
  expect((steps['alarms'] as Answer[]).slice(0, 2).every((alarm) => !('make_up' in alarm))).toBe(true);
  expect(steps['alarms_one_chat']).toEqual(wanted.alarms_one_chat);
  expect(await old('schedule_set', { task: 'early' })).toMatchObject(wanted);
  expect(SETUP_INSTRUCTIONS).toMatch(/make_up.*alarms_one_chat.*alarm_prompt/);
});

it('names the tasks that have no channel, until each has one', async () => {
  const { records, old, next } = setup();
  const [earlier, { cron }] = [Date.now() - 2 * 60 * 60_000, dueNow('any', 'any')];
  const add = (task: string, rest: { channel?: string; enabled?: boolean } = {}) =>
    records.schedules.set({ task, name: 'Synthetic', cron, ...rest }, 'claude', earlier);
  add('settled', { channel: 'A' });
  add('homeless');
  add('stopped', { enabled: false });
  const listed = async (call = old) =>
    ((await call('assistant_check')) as unknown as CheckAnswer).checks.find(({ id }) => id === 'tasks_channel');
  expect(await listed()).toMatchObject({ state: 'todo', tasks: ['homeless'] });
  // Another assistant cannot change it, so that one has nothing to do.
  expect(await listed(next)).toMatchObject({ state: 'waiting', tasks: ['homeless'] });
  // It gets no alarm by channel, and no alarm of a real channel does it.
  const steps = await old('assistant_setup');
  expect(steps['tasks_without_channel']).toEqual(['homeless']);
  expect(JSON.stringify(steps['alarms'])).not.toContain('homeless');
  expect(JSON.stringify(steps['alarms_one_chat'])).toContain('homeless');
  expect(await old('schedule_next', { channel: 'A' })).toMatchObject({ task: 'settled' });
  expect(await old('schedule_next', { channel: 'A' })).toMatchObject({ task: null });
  const placed = await old('schedule_set', { task: 'homeless', channel: 'A' });
  expect(placed).not.toHaveProperty('tasks_without_channel');
  expect(JSON.stringify(placed['alarms'])).toContain('homeless');
  expect(await listed()).toEqual({ id: 'tasks_channel', state: 'ok', say: expect.any(String) as string });
});

it('accepts the same channel identifiers on both alarm tools and refuses invalid ones', async () => {
  const { old } = setup();
  const task = { task: 'check', name: 'Synthetic', cron: 'CRON_TZ=UTC 30 7 * * *', make_up: 'none' };
  for (const channel of ['', 'a b', 'a'.repeat(65), '频道']) {
    expect(await old('schedule_next', { channel })).toEqual({ refused: true });
    expect(await old('schedule_set', { ...task, channel })).toEqual({ refused: true });
  }
  const channel = 'A_9-'.repeat(16);
  expect(await old('schedule_set', { ...task, channel })).toMatchObject({ created: true, alarms: [{ channel }] });
  expect(await old('schedule_next', { channel })).toMatchObject({ channel });
});

it('moves a task with its owner, rule and runs but requires a fresh trial in the new channel', async () => {
  const now = Date.parse('2026-12-22T07:35:00Z');
  const { records, old, next } = setup(() => now);
  const task = 'check';
  const entry = {
    ...dueNow(task, 'trig_check'),
    cron: 'CRON_TZ=UTC 30 7 * * *',
    grace_minutes: 7,
    make_up: 'rerun_unstarted',
  };
  await old('schedule_sync', { channel: 'A', tasks: [entry] });
  await old('schedule_text_set', { task, text: TEXT });
  await old('schedule_start', { task });
  await old('schedule_finish', { task, outcome: 'done' });
  const [before] = records.schedules.registered(now);
  expect(before).toMatchObject({ channel: 'A', assistant: 'claude', grace_minutes: 7, runs: [{ state: 'done' }] });
  await next('schedule_next');
  await next('schedule_finish', { task, outcome: 'done' });
  expect(await next('schedule_set', { task, channel: 'B' })).toEqual({ refused: true });
  expect(await old('schedule_set', { task, channel: 'A' })).toMatchObject({ created: false });
  expect(await old('schedule_set', { task })).toMatchObject({
    alarms: [{ channel: 'A' }, { channel: 'A', make_up: true }],
  });
  expect(records.trials.of('chatgpt', now).get(task)?.state).toBe('passed');
  const moved = await old('schedule_set', { task, channel: 'B' });
  expect(moved).toMatchObject({
    created: false,
    alarms: [
      { channel: 'B', prompt: expect.stringContaining('schedule_next({"channel":"B"})') as string },
      { channel: 'B', make_up: true },
    ],
  });
  expect(records.schedules.registered(now)).toEqual([{ ...before, channel: 'B' }]);
  expect(records.trials.of('chatgpt', now).has(task)).toBe(false);
  expect(await next('assistant_take_over')).toEqual({ refused: true });
  // Nothing is left in the old channel, so an alarm that still names it is told so.
  expect(await next('schedule_next', { channel: 'A' })).toEqual({ refused: true });
  expect(await next('schedule_next', { channel: 'B' })).toMatchObject({ task, trial: true });
});
