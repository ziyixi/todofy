import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Outbox } from './outbox.ts';
import { Reading, type Mark, type Place } from './reading.ts';
import { HILL, LAKE } from './test/library.ts';
import { refusal, serve } from './test/server.ts';

const NOW = Date.UTC(2026, 11, 22, 18);
const RECORD = `POST /api/v1/books/${LAKE}/reading:record`;
const READING = `GET /api/v1/books/${LAKE}/reading`;
const MARK = `/api/v1/books/${LAKE}/marks/m-1`;

const place = (letter: number, over: Partial<Place> = {}): Place => ({
  block: 'b2',
  offset: 3,
  chapter: 1,
  page: 9,
  letter,
  finished: false,
  device: 'Mac·1111',
  at: Date.now(),
  ...over,
});
const mark = (over: Partial<Mark> = {}): Mark => ({
  id: 'm-1',
  startBlock: 'b2',
  startOffset: 0,
  endBlock: 'b2',
  endOffset: 4,
  chapter: 1,
  page: 9,
  letter: 60,
  quote: 'Calm',
  note: '',
  colour: 'amber',
  ...over,
});
const wire = (letter: number, device: string, minutesAgo: number): Record<string, unknown> => ({
  block: 'b2',
  letter,
  device,
  read_time: new Date(NOW - minutesAgo * 60_000).toISOString(),
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  localStorage.setItem('books.device', JSON.stringify('Mac·1111'));
});
afterEach(() => vi.useRealTimers());

describe('what this device read', () => {
  it('is sent in one piece a little after the last page', async () => {
    const asked = serve({ [RECORD]: { places: [wire(80, 'Mac·1111', 0)] } });
    const reading = new Reading(LAKE, new Outbox());
    reading.turned(place(60), [[40, 60]], 30);
    await vi.advanceTimersByTimeAsync(4000);
    reading.turned(place(80), [[60, 80]], 20.4);
    await vi.advanceTimersByTimeAsync(4900);
    expect(asked).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.body).toMatchObject({
      place: { block: 'b2', letter: 80, device: 'Mac·1111' },
      stretches: [{ start_letter: 40, end_letter: 80 }],
      read_seconds: 50,
      day: '2026-12-22',
    });
    expect(localStorage.getItem('books.outbox')).toBeNull();
  });

  it('waits on the device while there is no network, also when the page is opened anew', async () => {
    const without = serve({});
    new Reading(LAKE, new Outbox()).turned(place(60), [[40, 60]], 30);
    await vi.advanceTimersByTimeAsync(6000);
    expect(without).toHaveLength(1);
    const again = new Outbox();
    expect(again.place(LAKE)?.letter).toBe(60);
    expect(new Reading(LAKE, again).last?.letter).toBe(60);
    const asked = serve({ [RECORD]: { places: [] } });
    vi.setSystemTime(NOW + 3_600_000);
    await again.flush();
    expect(asked[0]?.body).toMatchObject({ age_seconds: 3600 });
    await again.flush();
    expect(asked).toHaveLength(1);
  });

  it('is dropped and told when the service refuses it for good', async () => {
    const asked = serve({ [RECORD]: refusal(404, 'NOT_FOUND') });
    const outbox = new Outbox();
    const refused = vi.fn();
    outbox.onRefused = refused;
    new Reading(LAKE, outbox).turned(place(60), [], 1);
    await outbox.flush();
    await outbox.flush();
    expect(asked).toHaveLength(1);
    expect(refused).toHaveBeenCalledOnce();
  });
});

describe('marks', () => {
  it('show at once, and only their last state is sent', async () => {
    const asked = serve({ [`PATCH ${MARK}?allow_missing=true`]: ({ body }) => body as Record<string, unknown> });
    const reading = new Reading(LAKE, new Outbox());
    reading.putMark(mark());
    reading.putMark(mark({ colour: 'rose', note: '记一笔' }));
    expect(reading.marks.map(({ colour }) => colour)).toEqual(['rose']);
    await vi.advanceTimersByTimeAsync(500);
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked[0]?.body)).toContain('记一笔');
  });

  it('keep what this device has not sent yet over what the server knows', async () => {
    const old = { name: `books/${LAKE}/marks/m-1`, start_block: 'b2', end_block: 'b2', quote: 'Calm', color: 'blue' };
    const other = { ...old, name: `books/${LAKE}/marks/m-2`, letter: 5 };
    serve({ [READING]: { name: `books/${LAKE}/reading`, marks: [old, other] } });
    const reading = new Reading(LAKE, new Outbox());
    reading.dropMark(mark());
    await reading.refresh();
    expect(reading.marks.map(({ id }) => id)).toEqual(['m-2']);
    reading.putMark(mark({ colour: 'green' }));
    await reading.refresh();
    expect(reading.marks.map(({ id, colour }) => `${id} ${colour}`)).toEqual(['m-2 blue', 'm-1 green']);
  });
});

describe('another device', () => {
  it('is offered when it turned its page later, and not before', async () => {
    serve({
      [READING]: { name: `books/${LAKE}/reading`, places: [wire(90, 'iPhone·2222', 1), wire(20, 'Mac·1111', 9)] },
    });
    const reading = new Reading(LAKE, new Outbox());
    await reading.refresh();
    expect(reading.elsewhere()?.letter).toBe(90);
    reading.turned(place(30), [], 1);
    expect(reading.elsewhere()).toBeNull();
    reading.heard([{ ...place(95, { device: 'iPhone·2222' }), at: NOW + 60_000 }]);
    expect(reading.elsewhere()?.letter).toBe(95);
    expect(reading.places).toHaveLength(2);
  });

  it('has no part in another book', () => {
    const outbox = new Outbox();
    new Reading(LAKE, outbox).turned(place(30), [], 1);
    expect(outbox.place(HILL)).toBeNull();
  });
});
