/**
 * The store end to end in workerd: an export in, the lists and the timeline out, a closed day in the archive and back,
 * and an object that lost everything restoring itself. The clock is the test's. Invented spans.
 */
import type { ListRequestsRequest, RequestSelector } from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { otlpExport, stepOf, traceId } from '../spans.ts';
import { PREVIOUS_TOKEN, startHarness, type Harness } from './harness.ts';

const HOUR = 3_600_000;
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
    // A run and the step inside it are one request.
    const { requests } = await h.listRequests({});
    expect(requests.map(({ name, step, work, failed_call_count: failed }) => [name, step, work, failed])).toEqual([
      ['mail.deliver', true, 1, 1],
      ['mail.receive', true, 1, 0],
    ]);
    expect(await workSteps(1)).toEqual(mailSteps);
    expect(await workSteps(2)).toEqual(mailSteps);
    const { steps, cut } = await h.getWork({ trace_id: traceId(1) });
    expect(cut).toBe(false);
    expect(steps[1]?.spans[1]).toMatchObject({ start_ms: 2010, duration_ms: 700, failed: true, step: false });
    expect(await h.opsStatus()).toMatchObject({ counters: { requests_24h: 2, failed_requests_24h: 0 } });
  });

  it('counts the failed calls of a long step that arrived before it and after it', async () => {
    const call = (id: number, error: boolean) => ({ trace: 5, id, parent: 9, start: NOON - 9000 + id, error });
    const step = { trace: 5, id: 9, start: NOON - 9000, ms: 8000, attributes: stepOf('job.slow') };
    const counts = async () => (await h.listRequests({})).requests.map((row) => [row.name, row.failed_call_count]);
    await h.send(otlpExport('watch', [call(1, true), call(2, false)]));
    await h.send(otlpExport('watch', [call(3, true), step]));
    expect(await counts()).toEqual([['job.slow', 2]]);
    const late = otlpExport('watch', [call(4, true)]);
    await h.send(late);
    await h.send(late);
    expect(await counts()).toEqual([['job.slow', 3]]);
  });

  it('is listed for its step, and for its run too when only that failed', async () => {
    const run = (trace: number, failed: 'run' | 'step') => [
      { trace, id: trace, start: NOON - trace, ms: 30, error: true },
      { trace, id: 100 + trace, parent: trace, start: NOON - trace, ms: 20, attributes: stepOf(`by.${failed}`) },
    ];
    const [first, second] = [run(1, 'run'), run(2, 'step')];
    await h.send(otlpExport('watch', [...first, ...second.map((span) => ({ ...span, error: true }))]));
    const { requests } = await h.listRequests({});
    expect(requests.map(({ name, failed }) => [name, failed]).sort()).toEqual([
      ['by.run', false],
      ['by.step', true],
      ['fetch', true],
    ]);
    const failedRoot = await h.getWork({ trace_id: traceId(1) });
    expect(failedRoot.steps.map(({ spans }) => spans.map(({ name, failed, depth }) => [name, failed, depth]))).toEqual([
      [
        ['fetch', true, 0],
        ['by.run', false, 1],
      ],
    ]);
    expect(await workSteps(2)).toEqual([[['watch', 'by.step', 0]]]);
  });

  it('is drawn whole when the step it is listed beside ran in another service', async () => {
    const request = { trace: 3, id: 1, start: NOON - 9000, ms: 800, name: 'POST' };
    await h.send(otlpExport('dashboard', [request]));
    await h.send(
      otlpExport('website-relay', [
        { trace: 3, id: 2, parent: 1, start: NOON - 8900, ms: 600, attributes: stepOf('sync.request') },
      ]),
    );
    const { requests } = await h.listRequests({});
    expect(requests.map(({ service, name }) => [service, name])).toEqual([
      ['website-relay', 'sync.request'],
      ['dashboard', 'POST'],
    ]);
    expect(await workSteps(3)).toEqual([
      [
        ['dashboard', 'POST', 0],
        ['website-relay', 'sync.request', 1],
      ],
    ]);
  });

  it('is one line with the step its service took in it, also when that came in an export before it', async () => {
    const run = (trace: number, error: boolean) => ({ trace, id: trace, start: NOON - 9000 - trace, ms: 8000, error });
    const step = (trace: number) => ({
      ...{ trace, id: 10 + trace, parent: trace, start: NOON - 8900 - trace, ms: 90 },
      attributes: stepOf(`step.${String(trace)}`),
    });
    await h.send(otlpExport('watch', [step(3), step(4)]));
    await h.send(otlpExport('watch', [run(3, false), run(4, true)]));
    const { requests } = await h.listRequests({});
    // Only the failure of the second run is told by no step.
    expect(requests.map(({ name }) => name).sort()).toEqual(['fetch', 'step.3', 'step.4']);
    expect(await workSteps(3)).toEqual([[['watch', 'step.3', 0]]]);
    expect((await workSteps(4))[0]?.[0]).toEqual(['watch', 'fetch', 0]);
  });

  it('can be asked for by service, name, failure, duration and time', async () => {
    await h.send(
      otlpExport('storage', [
        { trace: 11, id: 1, start: NOON - 5000, ms: 9, error: true },
        { trace: 12, id: 2, start: NOON - 4000, ms: 90, name: 'alarm' },
      ]),
    );
    await h.send(
      otlpExport('watch', [{ trace: 13, id: 3, start: NOON - 3000, ms: 50, attributes: stepOf('watch.run') }]),
    );
    const names = async (selector: RequestSelector, page: { page_size?: number } = {}) =>
      (await h.listRequests({ selector, ...page })).requests.map(({ trace_id: trace }) => Number.parseInt(trace, 16));
    expect(await names({})).toEqual([13, 12, 11]);
    expect(await names({ service: 'storage' })).toEqual([12, 11]);
    expect(await names({ service: 'storage', operation: 'alarm' })).toEqual([12]);
    expect(await names({ failed_only: true })).toEqual([11]);
    expect(await names({ duration: 'under_10_ms' })).toEqual([11]);
    expect(await names({ duration: 'under_100_ms' })).toEqual([13, 12]);
    expect(await names({}, { page_size: 1 })).toEqual([13]);
    const second = (before: number) => new Date(NOON - before * 1000).toISOString();
    expect(await names({ start_time: second(5), end_time: second(3) })).toEqual([12, 11]);
    expect(await names({ end_time: second(4) })).toEqual([11]);
    expect(await names({ start_time: '2090-02-01T00:00:00Z', end_time: '2090-02-02T00:00:00Z' })).toEqual([]);
    await expect(h.listRequests({ selector: { start_time: 'yesterday' } })).rejects.toThrow('invalid_input');
    await expect(names({ start_time: second(3), end_time: second(3) })).rejects.toThrow('invalid_input');
    await expect(h.listRequests({ page_token: 'the-next-one' })).rejects.toThrow('invalid_input');
    await expect(h.getWork({ trace_id: traceId(99) })).rejects.toThrow('not_found');
    await expect(h.getWork({ trace_id: 'x' })).rejects.toThrow('invalid_input');
  });

  it('is counted by hour, service, name and duration, each beside the other conditions', async () => {
    const hour = (back: number) => NOON - back * HOUR;
    await h.send(
      otlpExport('storage', [
        ...Array.from({ length: 20 }, (_, at) => ({ trace: 21 + at, id: 1 + at, start: hour(3), ms: 1 + at })),
        { trace: 41, id: 41, start: hour(1), ms: 500, name: 'alarm', error: true },
      ]),
    );
    await h.send(otlpExport('watch', [{ trace: 42, id: 42, start: hour(2), ms: 50, attributes: stepOf('watch.run') }]));
    const all = await h.countRequests();
    expect(all).toMatchObject({
      hours_start_time: '2090-03-01T00:00:00Z',
      services: [
        { service: 'storage', request_count: 21, failed_count: 1, max_ms: 500 },
        { service: 'watch', request_count: 1, failed_count: 0, max_ms: 50 },
      ],
      names: [],
    });
    expect(all.hourly_counts).toEqual([...Array.from({ length: 9 }, () => 0), 20, 1, 1, 0]);
    expect(all.hourly_failed_counts.slice(9)).toEqual([0, 0, 1, 0]);
    expect(all.durations.map(({ duration, request_count: count }) => [duration, count])).toEqual([
      ['under_10_ms', 9],
      ['under_100_ms', 12],
      ['under_1_s', 1],
      ['under_10_s', 0],
      ['under_1_min', 0],
      ['from_1_min', 0],
    ]);

    const storage = await h.countRequests({ service: 'storage', duration: 'under_100_ms' });
    expect(storage.hourly_counts.slice(9)).toEqual([11, 0, 0, 0]);
    expect(storage.services.map(({ service }) => service)).toEqual(['storage', 'watch']);
    expect(storage.names).toEqual([{ name: 'fetch', step: false, request_count: 11, failed_count: 0, max_ms: 20 }]);
    expect(storage.durations.map(({ request_count: count }) => count)).toEqual([9, 11, 1, 0, 0, 0]);

    // The hours stay whole when a time is asked for; the lists do not.
    const failed = await h.countRequests({ failed_only: true, start_time: new Date(hour(1)).toISOString() });
    expect(failed.hourly_counts.slice(9)).toEqual([0, 0, 1, 0]);
    expect(failed.services).toEqual([{ service: 'storage', request_count: 1, failed_count: 1, max_ms: 500 }]);
    const early = await h.countRequests({ end_time: new Date(hour(2)).toISOString() });
    expect(early.services.map(({ service, request_count: count }) => [service, count])).toEqual([['storage', 20]]);
  });
});

it('sets another Alarm one minute after a failed Storage read', async () => {
  expect(await h.retryDelay()).toBe(60_000);
  await h.at('2090-03-01T12:01:00Z');
  expect(await h.settle()).toBeGreaterThan(0);
});

describe('the archive', () => {
  it('takes a closed day, lets go of it after two weeks and brings it back when asked', async () => {
    await sendMail();
    await h.settle();
    expect(await h.keys('evidence/')).toEqual([]);

    await h.at('2090-03-02T00:20:00Z');
    await h.settle();
    expect(await h.keys('evidence/')).toEqual(['evidence/days/2090-03-01/00001.ndjson.gz']);

    await h.at('2090-04-01T00:20:00Z');
    await h.settle();
    await expect(h.getWork({ trace_id: traceId(1) })).rejects.toThrow('not_found');
    const day = { start_time: '2090-03-01T08:00:00Z', end_time: '2090-03-02T08:00:00Z' };
    // It is counted without being opened.
    expect((await h.countRequests(day)).services).toMatchObject([{ service: 'mail-hero', request_count: 2 }]);
    await expect(h.getWork({ trace_id: traceId(1) })).rejects.toThrow('not_found');
    expect((await h.listRequests({ selector: day })).requests).toHaveLength(2);
    expect(await workSteps(2, day.start_time)).toEqual(mailSteps);

    // The day somebody asked for leaves again.
    await h.at('2090-04-03T00:20:00Z');
    await h.settle();
    await expect(h.getWork({ trace_id: traceId(1) })).rejects.toThrow('not_found');
    expect(await workSteps(1, day.start_time)).toEqual(mailSteps);
    expect(await codes()).toContain('ingest_silent');
  }, 90_000);

  it('lists a step that ran over midnight in the hour it started, and opens it from there after two weeks', async () => {
    await h.at('2090-03-02T00:30:00Z');
    const start_time = '2090-03-01T22:30:00Z';
    const step = { trace: 7, id: 7, start: Date.parse(start_time), ms: 1.5 * HOUR, attributes: stepOf('book.convert') };
    await h.send(otlpExport('books-convert', [step]));
    const hour = { start_time: '2090-03-01T22:00:00Z', end_time: '2090-03-01T23:00:00Z' };
    const names = async () => (await h.listRequests({ selector: hour })).requests.map(({ name }) => name);
    expect(await names()).toEqual(['book.convert']);

    await h.at('2090-04-01T00:20:00Z');
    await h.settle();
    await expect(h.getWork({ trace_id: traceId(7) })).rejects.toThrow('not_found');
    expect(await workSteps(7, start_time)).toEqual([[['books-convert', 'book.convert', 0]]]);
    await h.at('2090-04-03T00:20:00Z');
    await h.settle();
    expect(await names()).toEqual(['book.convert']);
  }, 90_000);

  it('is read a page at a time, one day of it at once', async () => {
    const at = (day: number, minute: number) => NOON + day * 24 * HOUR + minute * 60_000;
    for (const day of [0, 1, 2]) {
      await h.at(new Date(at(day, 10)).toISOString());
      await h.send(
        otlpExport(
          day === 1 ? 'storage' : 'watch',
          [0, 1, 2].map((minute) => ({ trace: 10 * day + minute + 1, id: 1, start: at(day, minute) })),
        ),
      );
    }
    await h.at(new Date(at(30, 0)).toISOString());
    await h.settle();
    const pages = async (request: ListRequestsRequest) => {
      const found: number[][] = [];
      for (let token = ''; ;) {
        const page = await h.listRequests({ ...request, page_token: token });
        found.push(page.requests.map(({ trace_id: trace }) => Number.parseInt(trace, 16)));
        token = page.next_page_token;
        if (token === '') return found;
      }
    };
    expect(await pages({ page_size: 2 })).toEqual([[23, 22], [21], [13, 12], [11], [3, 2], [1]]);
    // Every day but the storage service's is left closed: what is asked for is not in it.
    await h.at(new Date(at(33, 0)).toISOString());
    await h.settle();
    expect(await pages({ selector: { service: 'storage' } })).toEqual([[13, 12, 11]]);
    await expect(h.getWork({ trace_id: traceId(1) })).rejects.toThrow('not_found');
    // A page that opened one day goes on with the one that is open already.
    expect(await pages({})).toEqual([
      [23, 22, 21, 13, 12, 11],
      [3, 2, 1],
    ]);
  }, 90_000);

  it('forgets a day after a year, and its file after the last backup that names it', async () => {
    await sendMail();
    await h.at('2090-03-02T03:00:00Z');
    await h.settle();
    await h.at('2091-03-03T03:00:00Z');
    await h.settle();
    expect((await h.countRequests()).services).toEqual([]);
    const day = { start_time: '2090-03-01T00:00:00Z', end_time: '2090-03-02T00:00:00Z' };
    expect(await h.listRequests({ selector: day })).toEqual({ requests: [], next_page_token: '' });
    expect(await h.keys('evidence/')).toHaveLength(1);
    await h.at('2091-05-01T03:00:00Z');
    await h.settle();
    expect(await h.keys('evidence/')).toEqual([]);
  }, 90_000);
});

describe('the backup', () => {
  /** The closed days the index counts. */
  const archived = async () => {
    const { hours_start_time: start, hourly_counts: counts } = await h.countRequests();
    const at = counts.flatMap((count, hour) => (count === 0 ? [] : [Date.parse(start) + hour * HOUR]));
    const days = at.map((time) => new Date(time).toISOString().slice(0, 10));
    return [...new Set(days)].filter((day) => day < '2090-03-03');
  };

  async function twoDays(): Promise<void> {
    await sendMail();
    await h.at('2090-03-02T12:00:00Z');
    await h.settle();
    await h.send(otlpExport('watch', [{ trace: 13, id: 3, start: NOON + 86_000_000 }]));
    await h.at('2090-03-03T03:00:00Z');
    await h.settle();
    expect(await archived()).toEqual(['2090-03-01', '2090-03-02']);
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
    expect(await archived()).toEqual(['2090-03-01', '2090-03-02']);
    expect(await workSteps(1)).toEqual(mailSteps);
    expect(await workSteps(14)).toEqual([[['watch', 'fetch', 0]]]);

    await h.loseEverything();
    await h.remove('');
    await h.settle();
    expect(await archived()).toEqual(['2090-03-01', '2090-03-02']);
    expect(await workSteps(2)).toEqual(mailSteps);
    expect(await codes()).toEqual([]);
    expect(JSON.stringify(h.logs)).not.toMatch(/mail\.receive|0123456789/);
  }, 90_000);
});
