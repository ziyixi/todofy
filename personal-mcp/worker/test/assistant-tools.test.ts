import { expect, it } from 'vitest';
import { registerAssistantTools, SETUP_INSTRUCTIONS, SKILL_PAGES, SKILL_VERSION } from '../src/assistant-tools.ts';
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

function setup() {
  const records = createTestRecords();
  /** What one assistant's client gets. */
  const as = (client: string | null) => {
    const call = createToolCaller(
      'assistant-test',
      (server) => {
        registerAssistantRecordTools(server, records);
        registerAssistantTools(server, records, HOSTS);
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

it('moves the work to another assistant and back, with nothing run twice and no history lost', async () => {
  const { records, old, next } = setup();
  await old('assistant_take_over');
  await old('schedule_sync', { channel: 'old', tasks: [dueNow('check', 'trig_old')] });
  await old('schedule_text_set', { task: 'check', text: TEXT });
  expect(await old('schedule_start', { task: 'check' })).toMatchObject({ go: true, work: TEXT });
  await old('schedule_finish', { task: 'check', outcome: 'done' });

  // The new one is told all there is to set up, and what it holds is a fixed line without the task's text.
  const steps = await next('assistant_setup');
  expect(steps).toMatchObject({
    you: 'chatgpt',
    in_charge: { assistant: 'claude' },
    instructions: SETUP_INSTRUCTIONS,
    connections: [
      { url: 'https://mcp.example.org/mcp' },
      { url: 'https://ops.example.org/mcp' },
      { url: 'https://owner.example.org/mcp' },
    ],
    skill_version: SKILL_VERSION,
    tasks: [{ task: 'check', channel: 'old', text_kept: true }],
  });
  const [task] = steps['tasks'] as { prompt: string; cron: string }[];
  expect(task?.prompt).toContain('schedule_start');
  expect(task?.prompt).not.toContain('Synthetic');
  expect(task?.cron).toBe(dueNow('check', 'x').cron);
  expect(states(await next('assistant_check'))).toEqual({
    connection_main: 'todo',
    connection_ops_agent: 'todo',
    connection_ops_owner: 'todo',
    skill: 'todo',
    texts_kept: 'ok',
    in_charge: 'todo',
    tasks_listed: 'todo',
    tasks_ran: 'waiting',
  });

  // Before the owner says so, its own tasks are told to stop, and it cannot take the list over by reporting its own.
  expect(await next('schedule_start', { task: 'check' })).toMatchObject({ go: false, reason: OTHER_ASSISTANT });
  expect(await next('schedule_sync', { channel: 'new', tasks: [dueNow('check', 'trig_new')] })).toEqual({
    refused: true,
  });

  expect(await next('assistant_take_over')).toMatchObject({ changed: true, before: { assistant: 'claude' } });
  await next('schedule_sync', { channel: 'new', tasks: [dueNow('check', 'trig_new')] });
  for (const connection of CONNECTIONS)
    records.assistants.seen(connection, { name: 'openai-mcp', version: '1' }, Date.now());
  const checked = await next('assistant_check', { skill_version: SKILL_VERSION });
  expect(checked).toMatchObject({ you: 'chatgpt', ready: true });
  // This time's run was done before the switch: only the next one says that the new assistant can do it.
  expect(states(checked)).toMatchObject({ in_charge: 'ok', tasks_listed: 'ok', tasks_ran: 'waiting' });
  expect(await next('schedule_list')).toMatchObject({
    tasks: [{ task: 'check', assistant: 'chatgpt', channel: 'new', runs: [{ state: 'done' }] }],
  });

  // The old one's task still fires: it stops, records nothing and is handed neither the text nor the agreements.
  const held = await old('schedule_start', { task: 'check' });
  expect(held).toMatchObject({ go: false, reason: OTHER_ASSISTANT, in_charge: 'chatgpt', work: null, owed: [] });
  expect(await old('assistant_take_over')).toMatchObject({ changed: true, before: { assistant: 'chatgpt' } });
  expect(await old('schedule_start', { task: 'check' })).toMatchObject({ go: false, reason: 'done' });
});

it('lets a client without a name work, but not take over', async () => {
  const { records, as } = setup();
  records.assistants.takeOver('claude', Date.now());
  records.schedules.sync('chan', [dueNow('check', 'trig')], Date.now(), 'claude');
  const nameless = as(null);
  expect(await nameless('schedule_start', { task: 'check' })).toMatchObject({ go: true, work: null });
  expect(await nameless('assistant_take_over')).toEqual({ refused: true });
  expect(await nameless('assistant_check')).toMatchObject({ you: null, ready: false });
});

it('stops the other assistant before its round reaches Home, and leaves every other call alone', async () => {
  const { records } = setup();
  records.schedules.sync('chan', [dueNow('round', 'trig', 'ops_round')], Date.now(), 'chatgpt');
  records.assistants.takeOver('chatgpt', Date.now());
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
  expect(records.schedules.view(Date.now()).tasks[0]?.runs.at(-1)?.state).toBe('running');

  // The same for a run the server records by itself.
  expect(runStarted(records, 'day_brief', Date.now(), 'claude')).toMatchObject({ go: false, reason: OTHER_ASSISTANT });
  expect(runStarted(records, 'day_brief', Date.now(), 'chatgpt')).toBeNull();
});

it("keeps a task's text by version, and hands over a prompt only where the server sees the run itself", async () => {
  const { records, old } = setup();
  await old('schedule_sync', {
    channel: 'chan',
    tasks: [dueNow('morning', 'trig_a', 'day_brief'), dueNow('empty', 'trig_b')],
  });
  expect(await old('schedule_text_get', { task: 'morning' })).toEqual({ task: 'morning', text: null });
  expect((await old('assistant_setup'))['tasks']).toMatchObject([
    { task: 'empty', prompt: null, text_kept: false },
    { task: 'morning', prompt: null, text_kept: false },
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
  expect((await old('assistant_setup'))['tasks']).toMatchObject([
    { task: 'empty' },
    { task: 'morning', prompt: 'Synthetic second.' },
  ]);
  for (let index = 0; index < TEXT_VERSIONS; index++) records.texts.set('morning', `v${String(index)}`, null, index);
  expect(await old('schedule_text_get', { task: 'morning', version: 2 })).toMatchObject({ text: null });
  for (let index = 1; index < TASK_TEXTS_MAX; index++) records.texts.set(`t-${String(index)}`, TEXT, null, index);
  expect(await old('schedule_text_set', { task: 'one-more', text: TEXT })).toEqual({ refused: true });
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
    ['assistant_setup', true],
    ['assistant_check', true],
    ['assistant_take_over', false],
    ['schedule_text_get', true],
    ['schedule_text_set', false],
  ]);
});
