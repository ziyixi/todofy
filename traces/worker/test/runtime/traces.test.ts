/**
 * The store end to end in workerd: an export in, the lists and the timeline out, a closed day in the archive and back,
 * and an object that lost everything restoring itself. The clock is the test's. Invented spans.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { otlpExport, stepOf, traceId } from '../spans.ts';
import { PREVIOUS_TOKEN, startHarness, type Harness } from './harness.ts';

const NOON = Date.parse('2090-03-01T12:00:00Z');
const MAIL = 'mail:0123456789';

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.dispose();
});

const codes = async () => (await h.opsStatus()).signals.map(({ code }) => code);

/** One mail through two services: received, then delivered by an alarm, which a second service answers. */
async function sendMail(start = NOON - 60_000): Promise<void> {
  expect(
    await h.send(
      otlpExport('mail-hero', [
        { trace: 1, id: 1, start, ms: 300, name: 'email' },
        { trace: 1, id: 2, parent: 1, start: start + 10, ms: 200, attributes: stepOf('mail.receive', MAIL) },
        { trace: 2, id: 3, start: start + 2000, ms: 900, name: 'alarm' },
        { trace: 2, id: 4, parent: 3, start: start + 2010, ms: 800, attributes: stepOf('mail.deliver', MAIL) },
        { trace: 2, id: 5, parent: 4, start: start + 2020, ms: 700, name: 'POST', error: true },
      ]),
    ),
  ).toBe(200);
  expect(
    await h.send(otlpExport('todofy', [{ trace: 2, id: 6, parent: 5, start: start + 2030, ms: 600, name: 'fetch' }]), {
      gzip: true,
    }),
  ).toBe(200);
}

const mailSteps = [
  [['mail-hero', 'mail.receive', 0]],
  [
    ['mail-hero', 'mail.deliver', 0],
    ['mail-hero', 'POST', 1],
    ['todofy', 'fetch', 2],
  ],
];
async function workSteps(trace: number, start?: string) {
  const { steps } = await h.getWork({
    trace_id: traceId(trace),
    ...(start === undefined ? {} : { start_time: start }),
  });
  return steps.map(({ spans }) => spans.map(({ service, name, depth }) => [service, name, depth]));
}

describe('an export', () => {
  it('needs the token, JSON, and a size and a shape that can be read', async () => {
    const body = otlpExport('mail-hero', []);
    expect(await h.send(body, { token: 'another-token-of-the-same-form' })).toBe(401);
    expect(await h.send(body, { type: 'application/x-protobuf' })).toBe(415);
    expect(await h.send('{')).toBe(400);
    expect(await h.send('x'.repeat(100), { type: 'application/json', gzip: false })).toBe(400);
    expect(await h.send(' '.repeat(9 << 20), { gzip: true })).toBe(413);
    expect(await h.get('/v1/traces')).toBe(404);
    expect(await h.send(body)).toBe(200);
    expect(await h.send(body, { token: PREVIOUS_TOKEN })).toBe(200);
    expect(await codes()).toEqual([]);
  });

  it('is listed, joined into one piece of work, and drawn as its steps', async () => {
    await sendMail();
    // A delivery that is repeated changes nothing.
    await sendMail();
    const { requests } = await h.listRequests({});
    expect(requests.map(({ name, step, work, failed_call_count: failed }) => [name, step, work, failed])).toEqual([
      ['mail.deliver', true, 1, 1],
      ['alarm', false, 1, 1],
      ['mail.receive', true, 1, 0],
      ['email', false, 1, 0],
    ]);
    expect(await workSteps(1)).toEqual(mailSteps);
    expect(await workSteps(2)).toEqual(mailSteps);
    const { steps, cut } = await h.getWork({ trace_id: traceId(1) });
    expect(cut).toBe(false);
    expect(steps[1]?.spans[1]).toMatchObject({ start_ms: 2010, duration_ms: 700, failed: true, step: false });
    expect(await h.opsStatus()).toMatchObject({ counters: { requests_24h: 4, failed_requests_24h: 0 } });
  });

  it('can be asked for by service, failure, step and duration', async () => {
    await h.send(
      otlpExport('storage', [
        { trace: 11, id: 1, start: NOON - 5000, ms: 10, error: true },
        { trace: 12, id: 2, start: NOON - 4000, ms: 90 },
      ]),
    );
    await h.send(
      otlpExport('watch', [{ trace: 13, id: 3, start: NOON - 3000, ms: 50, attributes: stepOf('watch.run') }]),
    );
    const names = async (input: Parameters<Harness['listRequests']>[0]) =>
      (await h.listRequests(input)).requests.map(({ trace_id: trace }) => Number.parseInt(trace, 16));
    expect(await names({})).toEqual([13, 12, 11]);
    expect(await names({ order: 'slowest' })).toEqual([12, 13, 11]);
    expect(await names({ service: 'storage' })).toEqual([12, 11]);
    expect(await names({ failed_only: true })).toEqual([11]);
    expect(await names({ steps_only: true })).toEqual([13]);
    expect(await names({ limit: 1 })).toEqual([13]);
    const second = (before: number) => new Date(NOON - before * 1000).toISOString();
    expect(await names({ start_time: second(5), end_time: second(3) })).toEqual([12, 11]);
    expect(await names({ end_time: second(4) })).toEqual([11]);
    expect(await names({ start_time: '2090-02-01T00:00:00Z', end_time: '2090-02-02T00:00:00Z' })).toEqual([]);
    await expect(h.listRequests({ start_time: 'yesterday' })).rejects.toThrow('invalid_input');
    await expect(h.listRequests({ start_time: second(-1) })).rejects.toThrow('invalid_input');
    await expect(h.listRequests({ start_time: '2090-02-27T12:00:00Z' })).rejects.toThrow('invalid_input');
    await expect(h.getWork({ trace_id: traceId(99) })).rejects.toThrow('not_found');
    await expect(h.getWork({ trace_id: 'x' })).rejects.toThrow('invalid_input');
  });

  it('is counted by service and hour, with how long the requests took', async () => {
    const hour = (back: number) => NOON - back * 3_600_000;
    await h.send(
      otlpExport('storage', [
        ...Array.from({ length: 20 }, (_, at) => ({ trace: 21 + at, id: 1 + at, start: hour(3), ms: 1 + at })),
        { trace: 41, id: 41, start: hour(1), ms: 500, error: true },
      ]),
    );
    await h.send(otlpExport('watch', [{ trace: 42, id: 42, start: hour(2), ms: 50, attributes: stepOf('watch.run') }]));
    const asked = { start_time: new Date(hour(3)).toISOString(), end_time: new Date(hour(0) - 1).toISOString() };
    expect(await h.summarizeRequests(asked)).toMatchObject({
      services: [
        {
          service: 'storage',
          request_count: 21,
          step_count: 0,
          failed_count: 1,
          median_ms: 11,
          p95_ms: 20,
          max_ms: 500,
          hourly_counts: [20, 0, 1],
          hourly_failed_counts: [0, 0, 1],
        },
        { service: 'watch', request_count: 1, step_count: 1, median_ms: 50, p95_ms: 50, hourly_counts: [0, 1, 0] },
      ],
    });
    const { start_time: start, services } = await h.summarizeRequests({});
    expect(Date.parse(start)).toBe(NOON - 86_400_000);
    expect(services.map(({ service, hourly_counts: counts }) => [service, counts.length])).toEqual([
      ['storage', 24],
      ['watch', 24],
    ]);
  });
});

describe('the archive', () => {
  it('takes a closed day, lets go of it after two weeks and brings it back when asked', async () => {
    await sendMail();
    await h.settle();
    expect(await h.keys('evidence/')).toEqual([]);
    expect(await h.listDays()).toEqual({ days: [{ day: '2090-03-01', archived: false }] });

    await h.at('2090-03-02T00:20:00Z');
    await h.settle();
    expect(await h.keys('evidence/')).toEqual(['evidence/days/2090-03-01/00001.ndjson.gz']);
    expect(await h.listDays()).toEqual({
      days: [{ day: '2090-03-01', request_count: 4, failed_count: 0, archived: true }],
    });

    await h.at('2090-04-01T00:20:00Z');
    await h.settle();
    await expect(h.getWork({ trace_id: traceId(1) })).rejects.toThrow('not_found');
    const day = { start_time: '2090-03-01T08:00:00Z', end_time: '2090-03-02T08:00:00Z' };
    expect((await h.listRequests(day)).requests).toHaveLength(4);
    expect((await h.summarizeRequests(day)).services).toHaveLength(1);
    expect(await workSteps(2, day.start_time)).toEqual(mailSteps);

    // The day somebody asked for leaves again.
    await h.at('2090-04-03T00:20:00Z');
    await h.settle();
    await expect(h.getWork({ trace_id: traceId(1) })).rejects.toThrow('not_found');
    expect(await workSteps(1, day.start_time)).toEqual(mailSteps);
    expect(await codes()).toContain('ingest_silent');
  }, 90_000);

  it('forgets a day after a year, and its file after the last backup that names it', async () => {
    await sendMail();
    await h.at('2090-03-02T03:00:00Z');
    await h.settle();
    await h.at('2091-03-03T03:00:00Z');
    await h.settle();
    expect(await h.listDays()).toEqual({ days: [] });
    const day = { start_time: '2090-03-01T00:00:00Z', end_time: '2090-03-02T00:00:00Z' };
    expect(await h.listRequests(day)).toEqual({ requests: [] });
    expect(await h.keys('evidence/')).toHaveLength(1);
    await h.at('2091-05-01T03:00:00Z');
    await h.settle();
    expect(await h.keys('evidence/')).toEqual([]);
  }, 90_000);
});

describe('the backup', () => {
  const archived = async () => (await h.listDays()).days.filter(({ archived: done }) => done).map(({ day }) => day);

  async function twoDays(): Promise<void> {
    await sendMail();
    await h.at('2090-03-02T12:00:00Z');
    await h.settle();
    await h.send(otlpExport('watch', [{ trace: 13, id: 3, start: NOON + 86_000_000 }]));
    await h.at('2090-03-03T03:00:00Z');
    await h.settle();
    expect(await archived()).toEqual(['2090-03-02', '2090-03-01']);
  }

  it('names the archive, and its second copy holds both', async () => {
    await twoDays();
    const copied = (await h.copies()).objects.map(({ key }) => key);
    expect(copied.filter((key) => key.startsWith('evidence/'))).toEqual([
      'evidence/days/2090-03-01/00001.ndjson.gz',
      'evidence/days/2090-03-02/00001.ndjson.gz',
    ]);
    expect(copied.some((key) => key.endsWith('/manifest.json'))).toBe(true);
    expect(copied.some((key) => key.includes('/chunks/'))).toBe(false);
    expect((await h.copies()).calls.map(({ props }) => props)).toContainEqual({
      app: 'traces',
      namespace: 'traces-copies',
    });
    expect(await codes()).toEqual(['ingest_silent']);
  }, 90_000);

  it('restores itself into an object that lost everything, from the bucket or from the second copy', async () => {
    await twoDays();
    await h.loseEverything();
    // Exports are taken meanwhile.
    await h.send(otlpExport('watch', [{ trace: 14, id: 4, start: NOON + 140_000_000 }]));
    await h.settle();
    expect(await archived()).toEqual(['2090-03-02', '2090-03-01']);
    expect(await workSteps(1)).toEqual(mailSteps);
    expect(await workSteps(14)).toEqual([[['watch', 'fetch', 0]]]);

    await h.loseEverything();
    await h.remove('');
    await h.settle();
    expect(await archived()).toEqual(['2090-03-02', '2090-03-01']);
    expect(await workSteps(2)).toEqual(mailSteps);
    expect(await codes()).toEqual([]);
    expect(JSON.stringify(h.logs)).not.toMatch(/mail\.receive|0123456789/);
  }, 90_000);
});
