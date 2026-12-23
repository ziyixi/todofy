import { expect, it } from 'vitest';
import { registerOpsAgentTools } from '../src/ops-agent-tools.ts';
import { registerOpsOwnerTools } from '../src/ops-owner-tools.ts';
import { registerAssistantRecordTools, runStarted, SCHEDULE_INSTRUCTIONS } from '../src/schedule-tools.ts';
import type { Evidence, ScheduleStore } from '../src/schedules.ts';
import { createToolCaller, listTools } from './harness.ts';
import { OPS_ANSWERS } from './ops-answers.ts';
import { createTestRecords, remembering } from './records.ts';

const DAY = 24 * 60 * 60_000;

/** A task due at this hour's start (UTC), so that a call made now is its run. */
function dueNow(task: string, evidence: Evidence) {
  return {
    trigger_id: `trig_${task}`,
    name: `Synthetic ${task}`,
    cron: `0 ${String(new Date().getUTCHours())} * * *`,
    enabled: true,
    task,
    valid_minutes: 1440,
    evidence,
  };
}

function setup(memory: object = {}) {
  const records = createTestRecords();
  const call = createToolCaller('records-test', (server) => {
    registerAssistantRecordTools(server, records, undefined, memory);
  });
  const read = async (name: string, input: Record<string, unknown> = {}) => {
    const answer = await call(name, input);
    expect(answer.error).toBeUndefined();
    expect(answer.result?.isError).toBeUndefined();
    return answer.result?.structuredContent as Record<string, unknown>;
  };
  /** The state of the task's newest run. */
  const state = (task: string) =>
    records.schedules
      .view(Date.now())
      .tasks.find((entry) => entry.task === task)
      ?.runs.at(-1)?.state;
  return { records, call, read, state };
}

it('carries a run from its start to its end, with the agreements it goes by', async () => {
  const { read, state } = setup();
  await read('schedule_sync', { channel: 'chan_synthetic', tasks: [dueNow('check', 'checkin')] });
  await read('agreement_set', {
    key: 'short-messages',
    title: 'Synthetic length',
    subject: 'Synthetic messages',
    kind: 'preference',
    text: 'Synthetic: at most two sentences.',
  });
  const start = await read('schedule_start', { task: 'check' });
  expect(start).toMatchObject({
    task: 'check',
    channel: 'chan_synthetic',
    go: true,
    owed: [],
    agreements: [{ key: 'short-messages', text: 'Synthetic: at most two sentences.' }],
    instructions: SCHEDULE_INSTRUCTIONS,
  });
  expect(await read('schedule_finish', { task: 'check', outcome: 'done' })).toMatchObject({ recorded: true });
  expect(state('check')).toBe('done');
  // A second run of the same time is told to stop and is handed nothing to go by.
  expect(await read('schedule_start', { task: 'check' })).toMatchObject({ go: false, reason: 'done', agreements: [] });
  expect(await read('schedule_list')).toMatchObject({ tasks: [{ task: 'check', runs: [{ state: 'done' }] }] });
});

it('hands a run that starts the owner’s memory, and goes on when it cannot be read', async () => {
  const asked: string[] = [];
  const memory = remembering((request) => {
    asked.push(`${request.url} ${String(request.headers.get('x-assistant'))}`);
    return Response.json({ list: '## Synthetic\n- one: Synthetic line', hint: 'Synthetic hint', tidy: '' });
  });
  const { read } = setup(memory);
  await read('schedule_sync', { channel: 'chan_synthetic', tasks: [dueNow('check', 'checkin')] });
  expect(await read('schedule_start', { task: 'check' })).toMatchObject({
    go: true,
    memory: { list: '## Synthetic\n- one: Synthetic line', hint: 'Synthetic hint' },
  });
  // A start of a time that is done stops, and nothing is read for it.
  await read('schedule_finish', { task: 'check', outcome: 'done' });
  expect(await read('schedule_start', { task: 'check' })).not.toHaveProperty('memory');
  expect(asked).toEqual(['https://memory.internal/api/v1/memories:recall?scheduled_run=true synthetic']);

  const outage = () => {
    throw new Error('Synthetic outage');
  };
  for (const broken of [remembering(() => new Response('', { status: 503 })), remembering(outage), {}]) {
    const other = setup(broken);
    await other.read('schedule_sync', { channel: 'chan_synthetic', tasks: [dueNow('check', 'checkin')] });
    expect(await other.read('schedule_start', { task: 'check' })).toMatchObject({ go: true, memory: null });
  }
});

it('keeps the agreements through their own tools', async () => {
  const { read } = setup();
  const rule = { key: 'one', title: 'One', subject: 'Synthetic', kind: 'decision', text: 'Synthetic one.' };
  await read('agreement_set', { ...rule, audiences: ['newsletter'] });
  expect(await read('agreements_list')).toMatchObject({ agreements: [{ key: 'one', audiences: ['newsletter'] }] });
  expect(await read('agreements_review', { compared: 1, added: 0, changed: 0 })).toMatchObject({ compared: 1 });
  expect(await read('agreement_retire', { key: 'one' })).toMatchObject({ retired: true });
  expect(await read('agreements_list')).toMatchObject({ agreements: [] });
});

it('refuses what the registry could not keep', async () => {
  const { call } = setup();
  const task = dueNow('check', 'checkin');
  for (const [name, input] of [
    ['schedule_start', { task: 'Not A Key' }],
    ['schedule_start', { task: 'unregistered' }],
    ['schedule_finish', { task: 'check', outcome: 'failed', code: 'With spaces' }],
    ['schedule_sync', { channel: 'chan synthetic', tasks: [] }],
    ['schedule_sync', { channel: 'chan', tasks: [{ ...task, prompt: 'Synthetic prompt' }] }],
    ['agreement_set', { key: 'one', title: 'One', subject: 'S', kind: 'rule', text: 'Synthetic.' }],
    ['agreement_set', { key: 'one', title: 'One', subject: 'S', kind: 'decision', text: 'x'.repeat(201) }],
    ['agreement_retire', { key: 'one' }],
  ] as const) {
    const answer = await call(name, input);
    expect(answer.result?.isError || answer.error !== undefined, name).toBe(true);
  }
});

it('marks only the reads as reads', async () => {
  const { records } = setup();
  const tools = await listTools('records-test', (server) => {
    registerAssistantRecordTools(server, records);
  });
  const reads = tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name);
  expect(tools).toHaveLength(8);
  expect(reads.sort()).toEqual(['agreements_list', 'schedule_list']);
});

it("records the ops round and the brief's task from the calls they make", async () => {
  const { records, state } = setup();
  records.schedules.sync('chan', [dueNow('round', 'ops_round'), dueNow('brief', 'ops_brief')], Date.now());
  const home = Object.fromEntries(
    Object.entries(OPS_ANSWERS).map(([method, answer]) => [method, () => Promise.resolve(answer)]),
  ) as never;
  const agent = createToolCaller('ops-agent', (server) => {
    registerOpsAgentTools(server, { HOME_OPS_AGENT: home }, records);
  });
  const owner = createToolCaller('ops-owner', (server) => {
    registerOpsOwnerTools(server, { HOME_OPS_OWNER: home }, records);
  });
  await agent('ops_checkin', { action: 'start' });
  expect(state('round')).toBe('running');
  const end = { action: 'end', lease_id: 'lease-synthetic-1', token: 'a'.repeat(64) };
  await agent('ops_checkin', { ...end, outcome: 'ok' });
  expect(state('round')).toBe('done');

  // A light check is no run; the full brief is, and is told what a starting run is told.
  expect((await owner('ops_brief', { mode: 'light' })).result?.structuredContent).not.toHaveProperty('schedule');
  expect(state('brief')).toBeUndefined();
  expect((await owner('ops_brief', { mode: 'full' })).result?.structuredContent).toMatchObject({
    generated_at: OPS_ANSWERS.readBrief.generated_at,
    schedule: { task: 'brief', go: true, instructions: SCHEDULE_INSTRUCTIONS },
  });
  expect(state('brief')).toBe('running');
});

it('records a round Home refused as nothing, and one that ended badly as failed', async () => {
  const { records, state } = setup();
  records.schedules.sync('chan', [dueNow('round', 'ops_round')], Date.now());
  let checkin: unknown = { ...OPS_ANSWERS.checkin, ok: false, code: 'outside_window' };
  const agent = createToolCaller('ops-agent', (server) => {
    registerOpsAgentTools(server, { HOME_OPS_AGENT: { checkin: () => Promise.resolve(checkin) } as never }, records);
  });
  await agent('ops_checkin', { action: 'start' });
  expect(state('round')).toBeUndefined();
  checkin = OPS_ANSWERS.checkin;
  await agent('ops_checkin', { action: 'start' });
  const end = { action: 'end', lease_id: 'lease-synthetic-1', token: 'a'.repeat(64), outcome: 'tool_unavailable' };
  await agent('ops_checkin', end);
  expect(records.schedules.view(Date.now()).tasks[0]?.runs.at(-1)).toMatchObject({ code: 'tool_unavailable' });
});

it('never fails the call that proves a run', () => {
  const { records } = setup();
  expect(runStarted(undefined, 'day_brief', DAY)).toBeNull();
  expect(runStarted(records, 'day_brief', DAY)).toBeNull();
  const broken = {
    ...records,
    schedules: {
      startBy: () => {
        throw new Error('synthetic');
      },
    } as unknown as ScheduleStore,
  };
  expect(runStarted(broken, 'day_brief', DAY)).toBeNull();
});
