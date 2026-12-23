/**
 * The assistant's page (src/assistant-records.ts, src/api.ts): what Personal MCP's AssistantRecords answers, read
 * with the contract's rules and passed on. The routes, Access and errors around them are http.test.ts's.
 */
import { describe, expect, it, vi } from 'vitest';
import { SchedulesViewSchema } from '@ziyixi/proto/dashboard/ui/v1/assistant_view_pb';
import { PreEncoded } from '@ziyixi/proto/http-transcoder';
import type { Env } from '../src/env.ts';
import { type ApiContext, handlers } from '../src/api.ts';
import { expectWire } from './wire-conformance.ts';

const RUN = {
  due_at: '2026-10-02T17:30:00.000Z',
  state: 'done',
  made_up: false,
  starts: 1,
  started_at: '2026-10-02T17:30:20.000Z',
  finished_at: '2026-10-02T17:34:00.000Z',
  code: null,
};
const TASK = {
  task: 'synthetic-round',
  name: 'Synthetic round',
  cron: '30 10 * * *',
  time_zone: 'America/Los_Angeles',
  enabled: true,
  make_up: 'rerun',
  grace_minutes: 30,
  valid_minutes: 720,
  watched_since: '2026-10-02T17:30:00.000Z',
  next_at: '2026-10-03T17:30:00.000Z',
  runs: [RUN],
  last_done_at: '2026-10-02T17:34:00.000Z',
  upcoming: ['2026-10-03T17:30:00.000Z'],
};
const SCHEDULES = { generated_at: '2026-10-02T18:00:00.000Z', last_sync_at: null, tasks: [TASK] };
/** A request's context whose Worker has `records` as its binding, and nothing else: HomeState is never asked. */
function context(records: unknown): ApiContext {
  return {
    request: new Request('https://home.example.com/api/v1/view'),
    env: { ASSISTANT_RECORDS: records } as unknown as Env,
    requestId: '0123456789abcdef',
    now: 0,
  };
}

async function bodyOf(answer: unknown): Promise<unknown> {
  const encoded = await (answer as Promise<unknown>);
  if (!(encoded instanceof PreEncoded)) throw new Error('not a pre-encoded answer');
  return JSON.parse(String(encoded.body)) as unknown;
}

describe("the assistant's records", () => {
  it('are one call to Personal MCP for each request, passed on as the IDL writes them', async () => {
    const records = {
      readSchedules: vi.fn(() => Promise.resolve(SCHEDULES)),
    };
    const schedules = await bodyOf(handlers.getSchedulesView({ name: 'schedulesView' } as never, context(records)));
    expect(schedules).toEqual({ name: 'schedulesView', registry: SCHEDULES });
    expectWire(SchedulesViewSchema, schedules);
    expect(records.readSchedules).toHaveBeenCalledTimes(1);
  });

  it('reads one current text only and rejects answers for a different task', async () => {
    const request = { name: 'schedulesView', task: TASK.task } as never;
    const text = 'Synthetic instructions.\nKeep lines intact.';
    const readScheduleText = vi.fn(() => Promise.resolve({ task: TASK.task, text, extra: 'discard' }));
    expect(await bodyOf(handlers.queryTaskText(request, context({ readScheduleText })))).toEqual({ text });
    expect(readScheduleText).toHaveBeenCalledWith({ task: TASK.task });
    expect(
      await bodyOf(
        handlers.queryTaskText(request, context({ readScheduleText: () => Promise.resolve({ task: TASK.task }) })),
      ),
    ).toEqual({});
    for (const answer of [
      { task: 'another', text },
      { task: TASK.task, text: 'a'.repeat(8001) },
    ]) {
      await expect(
        handlers.queryTaskText(request, context({ readScheduleText: () => Promise.resolve(answer) })),
      ).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
    }
    await expect(handlers.queryTaskText(request, context(undefined))).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
  });

  it('retains each channel at one due time without surfacing the task body', async () => {
    const schedules = {
      ...SCHEDULES,
      tasks: [
        { ...TASK, channel: 'Team_A-1' },
        { ...TASK, task: 'other', channel: 'B' },
      ],
    };
    const records = {
      readSchedules: () =>
        Promise.resolve({ ...schedules, tasks: schedules.tasks.map((row) => ({ ...row, text: 'never in the list' })) }),
    };
    const answer = await bodyOf(handlers.getSchedulesView({ name: 'schedulesView' } as never, context(records)));
    expect(answer).toEqual({ name: 'schedulesView', registry: schedules });
    expectWire(SchedulesViewSchema, answer);
  });

  it('leave out what a newer Personal MCP adds, and keep a state this build does not know', async () => {
    const newer = { ...SCHEDULES, added: 1, tasks: [{ ...TASK, runs: [{ ...RUN, state: 'paused', extra: 'x' }] }] };
    const answer = handlers.getSchedulesView(
      { name: 'schedulesView' } as never,
      context({ readSchedules: () => Promise.resolve(newer) }),
    );
    expect(await bodyOf(answer)).toEqual({
      name: 'schedulesView',
      registry: { ...SCHEDULES, tasks: [{ ...TASK, runs: [{ ...RUN, state: 'paused' }] }] },
    });
  });

  it('are UNAVAILABLE without the binding, when the call fails and when the answer breaks the contract', async () => {
    const answers = [
      undefined,
      { readSchedules: () => Promise.reject(new Error('a detail that stays inside')) },
      { readSchedules: () => Promise.resolve({ tasks: 'none' }) },
    ];
    for (const records of answers) {
      const answer = handlers.getSchedulesView({ name: 'schedulesView' } as never, context(records));
      await expect(answer).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
      await expect(answer).rejects.not.toThrow(/stays inside/);
    }
  });

  it('have one name', async () => {
    const other = { name: 'schedulesViews' } as never;
    await expect(handlers.getSchedulesView(other, context(undefined))).rejects.toMatchObject({ reason: 'NOT_FOUND' });
  });
});
