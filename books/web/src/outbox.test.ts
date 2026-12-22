import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Outbox } from './outbox.ts';
import { Reading, type Mark, type Place } from './reading.ts';
import { LAKE } from './test/library.ts';
import { refusal, serve, type Answer, type Asked } from './test/server.ts';

const NOW = Date.UTC(2026, 11, 22, 18);
const RECORD = `POST /api/v1/books/${LAKE}/reading:record`;
const MARKS = `/api/v1/books/${LAKE}/marks/`;
const save = (id: string): string => `PATCH ${MARKS}${id}?allow_missing=true`;

const place = (letter: number): Place => ({
  block: 'b2',
  offset: 0,
  chapter: 1,
  page: 9,
  letter,
  finished: false,
  device: 'Mac·1111',
  at: Date.now(),
});
const mark = (id: string, note = ''): Mark => ({
  id,
  startBlock: 'b2',
  startOffset: 0,
  endBlock: 'b2',
  endOffset: 4,
  chapter: 1,
  page: 9,
  letter: 60,
  quote: 'Calm',
  note,
  colour: 'amber',
});
const seen = (state: DocumentVisibilityState): void => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
};
/** What was asked, by the last part of its address and the note in it. */
const notes = (asked: readonly Asked[]): string[] =>
  asked.map(
    ({ what, body }) => `${what.split('/').at(-1)?.split('?')[0] ?? ''} ${(body as { note?: string }).note ?? ''}`,
  );
/** The service's answer to a mark it took. */
const taken = ({ body }: Asked): Record<string, unknown> => body as Record<string, unknown>;
const never = (): Promise<never> => new Promise(() => undefined);
const later = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  localStorage.setItem('books.device', JSON.stringify('Mac·1111'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('what waits to be sent', () => {
  const three = (): Outbox => {
    const outbox = new Outbox();
    for (const id of ['m-1', 'm-2', 'm-3']) outbox.change(LAKE, mark(id, id), false);
    return outbox;
  };
  const all = (answer: Answer): Record<string, Answer> => ({
    [save('m-1')]: answer,
    [save('m-2')]: answer,
    [save('m-3')]: answer,
  });

  it('stays when the login ran out, and goes after the next one', async () => {
    const refused = vi.fn();
    const outbox = three();
    outbox.onRefused = refused;
    const asked = serve(all(refusal(401, 'UNAUTHORIZED')));
    await outbox.flush();
    // The others would be refused the same way.
    expect(asked).toHaveLength(1);
    const after = serve(all(taken));
    await new Outbox().flush();
    expect(notes(after)).toEqual(['m-1 m-1', 'm-2 m-2', 'm-3 m-3']);
    expect(refused).not.toHaveBeenCalled();
  });

  it('stays when the service fails at it, does not hold the others up, and is tried less and less often', async () => {
    const outbox = three();
    const asked = serve({ ...all(taken), [save('m-1')]: refusal(500, 'INTERNAL') });
    await outbox.flush();
    expect(notes(asked)).toEqual(['m-1 m-1', 'm-2 m-2', 'm-3 m-3']);
    const tries = (): number => asked.length - 3;
    await later(31_000);
    expect(tries()).toBe(1);
    await later(31_000);
    expect(tries()).toBe(1);
    await later(30_000);
    expect(tries()).toBe(2);
    await later(3_600_000);
    expect(tries()).toBeLessThan(12);
    expect(outbox.marks(LAKE).size).toBe(1);
  });

  it('is given up when the service refuses it for good, and says so', async () => {
    const refused = vi.fn();
    const outbox = three();
    outbox.onRefused = refused;
    serve({ ...all(taken), [save('m-2')]: refusal(400, 'TOO_MANY_MARKS') });
    await outbox.flush();
    expect(refused).toHaveBeenCalledOnce();
    expect(outbox.marks(LAKE).size).toBe(0);
  });

  it('is kept in the page when the browser keeps nothing', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    const outbox = three();
    const asked = serve(all(taken));
    await outbox.flush();
    expect(asked).toHaveLength(3);
  });

  it('of an earlier version of the page is sent too', async () => {
    const old = { kind: 'mark', book: LAKE, mark: mark('m-1', 'old'), gone: false };
    localStorage.setItem('books.outbox', JSON.stringify([old]));
    const asked = serve(all(taken));
    await new Outbox().flush();
    expect(notes(asked)).toEqual(['m-1 old']);
    expect(localStorage.getItem('books.outbox')).toBeNull();
  });
});

describe('two windows of the page', () => {
  it('lose nothing of each other', () => {
    const [one, other] = [new Outbox(), new Outbox()];
    one.change(LAKE, mark('m-1', 'mine'), false);
    other.read(LAKE, place(40), [[20, 40]], 9);
    expect(new Outbox().marks(LAKE).get('m-1')?.note).toBe('mine');
    expect(one.place(LAKE)?.letter).toBe(40);
  });

  it('never put an older note over a newer one', async () => {
    const one = new Outbox();
    one.change(LAKE, mark('m-1', 'first'), false);
    const other = new Outbox();
    one.change(LAKE, mark('m-1', 'first, and the rest'), false);
    const asked = serve({ [save('m-1')]: taken });
    await one.flush();
    await other.flush();
    expect(notes(asked)).toEqual(['m-1 first, and the rest']);
  });

  it('send a note that changed while it was on its way once more', async () => {
    const outbox = new Outbox();
    outbox.change(LAKE, mark('m-1', 'one'), false);
    const asked = serve({
      [save('m-1')]: (one) => {
        if (asked.length === 1) outbox.change(LAKE, mark('m-1', 'two'), false);
        return taken(one);
      },
    });
    await outbox.flush();
    expect(notes(asked)).toEqual(['m-1 one', 'm-1 two']);
    expect(outbox.marks(LAKE).size).toBe(0);
  });
});

describe('what was read', () => {
  const ids = (asked: readonly Asked[]): unknown[] =>
    asked.map(({ body }) => (body as { request_id: string }).request_id);

  it('is the same request each time it is sent, and what is read meanwhile is another one', async () => {
    const outbox = new Outbox();
    outbox.read(LAKE, place(10), [[0, 10]], 30);
    const lost = serve({});
    await outbox.flush();
    outbox.read(LAKE, { ...place(20), at: NOW + 1000 }, [[10, 20]], 7);
    const asked = serve({ [RECORD]: { places: [] } });
    await outbox.flush();
    expect(ids(asked)[0]).toBe(ids(lost)[0]);
    expect(ids(asked)[1]).not.toBe(ids(asked)[0]);
    expect(asked.map(({ body }) => (body as { read_seconds: number }).read_seconds)).toEqual([30, 7]);
  });

  it('opens the book again at the newest place, also while an older one hangs', () => {
    serve({ [RECORD]: never });
    const outbox = new Outbox();
    outbox.read(LAKE, place(10), [], 1);
    void outbox.flush();
    for (const letter of [20, 30, 40]) {
      vi.setSystemTime(Date.now() + 1000);
      outbox.read(LAKE, place(letter), [], 1);
    }
    expect(outbox.place(LAKE)?.letter).toBe(40);
    expect(new Reading(LAKE, new Outbox()).last?.letter).toBe(40);
  });

  it('of a long time goes in parts that each count once', async () => {
    const outbox = new Outbox();
    const spans = Array.from({ length: 401 }, (_, k): [number, number] => [k * 100, k * 100 + 10]);
    outbox.read(LAKE, place(10), spans, 4000);
    const asked = serve({
      [RECORD]: () => (asked.length === 2 ? refusal(503, 'UNAVAILABLE') : { places: [] }),
    });
    await outbox.flush();
    await outbox.flush();
    expect(new Set(ids(asked)).size).toBe(3);
    expect(ids(asked)[1]).toBe(ids(asked)[2]);
    const sent = asked.map(({ body }) => body as { read_seconds?: number; stretches?: unknown[] });
    expect(sent.map((each) => each.read_seconds ?? 0)).toEqual([3600, 400, 400, 0]);
    expect(sent.map((each) => each.stretches?.length ?? 0)).toEqual([200, 200, 200, 1]);
  });

  it('leaves with the page that is put away, not with a timer that stands still', async () => {
    const outbox = new Outbox();
    const asked = serve({ [RECORD]: { places: [] } });
    seen('hidden');
    outbox.read(LAKE, place(10), [], 30);
    await later(0);
    expect(asked).toHaveLength(1);
  });
});
