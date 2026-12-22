/** The counts of Mail Hero and Todofy beside the overview (src/neighbours.ts): each half on its own, none required. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { neighbourCounts, type Neighbours } from '../src/neighbours.ts';

const MIDNIGHT = timestampFromMs(Date.parse('2026-12-21T08:00:00Z'));

const countIntake = vi.fn(() =>
  Promise.resolve({
    received_count: 9,
    parsed_count: 8,
    parse_failed_count: 1,
    delivered_count: 7,
    delivery_waiting_count: 1,
    delivery_failed_count: 0,
  }),
);
const INTAKE: NonNullable<Neighbours['INTAKE']> = { countIntake };

function mail(answer: Response | Promise<Response>) {
  return { fetch: vi.fn<(request: Request) => Promise<Response>>(() => Promise.resolve(answer)) };
}

const COUNTED = {
  received_count: 8,
  summarized_count: 7,
  failed_count: 0,
  waiting_count: 1,
  converted_count: 2,
  summary_median_seconds: 6,
  report_time: '2026-12-21T14:30:00Z',
  report_mail_count: 40,
};

describe('neighbourCounts', () => {
  let elapse: () => void = () => undefined;
  beforeEach(() => {
    const late = new Promise<void>((resolve) => {
      elapse = resolve;
    });
    vi.stubGlobal('scheduler', { wait: () => late });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks both for the caller’s day', async () => {
    const MAIL = mail(Response.json(COUNTED));
    const counts = await neighbourCounts({ INTAKE, MAIL }, MIDNIGHT);
    expect(countIntake).toHaveBeenCalledWith({ start_time: '2026-12-21T08:00:00.000Z' });
    const asked = new URL(MAIL.fetch.mock.calls[0]?.[0].url ?? '');
    expect(asked.pathname).toBe('/api/mail/v1/mailItems:count');
    expect(asked.searchParams.get('start_time')).toBe('2026-12-21T08:00:00Z');
    expect(counts.intake).toMatchObject({ receivedCount: 9, parsedCount: 8, parseFailedCount: 1, deliveredCount: 7 });
    expect(counts.digest).toMatchObject({ summarizedCount: 7, taskCount: 2, summaryMedianSeconds: 6 });
  });

  it('leaves out a neighbour that is not bound, fails or answers too late', async () => {
    expect(await neighbourCounts({}, MIDNIGHT)).toEqual({});
    const failing = { countIntake: () => Promise.reject(new Error('unavailable')) };
    const refused = await neighbourCounts({ INTAKE: failing, MAIL: mail(new Response('', { status: 503 })) }, MIDNIGHT);
    expect(refused).toEqual({});
    const silent = neighbourCounts({ INTAKE, MAIL: mail(new Promise(() => undefined)) }, MIDNIGHT);
    await new Promise((resolve) => setTimeout(resolve));
    elapse();
    expect(Object.keys(await silent)).toEqual(['intake']);
  });
});
