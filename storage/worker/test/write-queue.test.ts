import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rateLimited, WriteRefused } from '../src/errors.ts';
import { GroupedCommits, MAX_PAUSE_MS, WRITE_WAIT_MS, WriteQueue } from '../src/write-queue.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
});

/** A write that takes `ms`, and the names of the writes in the order they started. */
function writer(queue: WriteQueue, started: string[]) {
  return (name: string, ms: number, error?: Error): Promise<string> =>
    queue.run(async () => {
      started.push(name);
      if (ms > 0) await new Promise((done) => setTimeout(done, ms));
      if (error !== undefined) throw error;
      return name;
    });
}
const refusedAfter = (seconds: number) => ({ httpStatus: 429, headers: { 'retry-after': String(seconds) } });

it('runs one write at a time, in the order they came, and goes on after one that failed', async () => {
  const started: string[] = [];
  const write = writer(new WriteQueue(), started);
  const results = Promise.allSettled([write('a', 10), write('b', 10, new Error('synthetic')), write('c', 10)]);
  await vi.advanceTimersByTimeAsync(9);
  expect(started).toEqual(['a']);
  await vi.advanceTimersByTimeAsync(1);
  expect(started).toEqual(['a', 'b']);
  await vi.advanceTimersByTimeAsync(20);
  expect((await results).map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
});

it('makes the whole line wait as long as Dropbox asked, and gives the refused write its own answer', async () => {
  const started: string[] = [];
  const write = writer(new WriteQueue(), started);
  const limited = expect(write('a', 0, rateLimited('15'))).rejects.toMatchObject(refusedAfter(15));
  const next = write('b', 0);
  await vi.advanceTimersByTimeAsync(0);
  await limited;
  await vi.advanceTimersByTimeAsync(14_999);
  expect(started).toEqual(['a']);
  await vi.advanceTimersByTimeAsync(1);
  await expect(next).resolves.toBe('b');
});

it('refuses at once, with the time left, what cannot start before its wait ends', async () => {
  const started: string[] = [];
  const queue = new WriteQueue();
  const write = writer(queue, started);
  const limited = expect(write('a', 0, rateLimited('300'))).rejects.toMatchObject(refusedAfter(300));
  const waiting = expect(write('b', 0)).rejects.toBeInstanceOf(WriteRefused);
  await vi.advanceTimersByTimeAsync(0);
  await limited;
  await waiting;
  await vi.advanceTimersByTimeAsync(100_000);
  await expect(write('c', 0)).rejects.toMatchObject(refusedAfter(200));
  // 45 seconds before the pause ends a write waits again.
  await vi.advanceTimersByTimeAsync(200_000 - WRITE_WAIT_MS + 1);
  const late = write('d', 0);
  await vi.advanceTimersByTimeAsync(WRITE_WAIT_MS);
  await expect(late).resolves.toBe('d');
  expect(started).toEqual(['a', 'd']);
});

it('refuses a write whose turn did not come in time, without running it', async () => {
  const started: string[] = [];
  const write = writer(new WriteQueue(), started);
  const slow = write('slow', WRITE_WAIT_MS + 10_000);
  const refused = expect(write('b', 0)).rejects.toMatchObject(refusedAfter(15));
  await vi.advanceTimersByTimeAsync(WRITE_WAIT_MS);
  await refused;
  const next = write('c', 0);
  await vi.advanceTimersByTimeAsync(10_000);
  await expect(slow).resolves.toBe('slow');
  await expect(next).resolves.toBe('c');
  expect(started).toEqual(['slow', 'c']);
});

it('never holds a direct write, but waits for the time Dropbox asked of one', async () => {
  const started: string[] = [];
  const queue = new WriteQueue();
  const write = writer(queue, started);
  const slow = write('slow', 1000);
  await expect(queue.observe(() => Promise.resolve('direct'))).resolves.toBe('direct');
  await expect(queue.observe(() => Promise.reject(rateLimited('20')))).rejects.toMatchObject(refusedAfter(20));
  await expect(queue.observe(() => Promise.resolve('direct'))).resolves.toBe('direct');
  const next = write('next', 0);
  await vi.advanceTimersByTimeAsync(1000);
  await slow;
  await vi.advanceTimersByTimeAsync(18_999);
  expect(started).toEqual(['slow']);
  await vi.advanceTimersByTimeAsync(1);
  await expect(next).resolves.toBe('next');
});

it('commits what waits at the same time together, and answers each its own', async () => {
  const committed: string[][] = [];
  const queue = new WriteQueue();
  const files = new GroupedCommits(queue, 4, async (entries: readonly string[]) => {
    committed.push([...entries]);
    await new Promise((done) => setTimeout(done, 10));
    return entries.map((entry) => 'stored ' + entry);
  });
  const first = files.add(['a']);
  await vi.advanceTimersByTimeAsync(0);
  // `a` is committing: b, c and d wait for the next turn, and e and f no longer fit beside them.
  const rest = Promise.all([files.add(['b']), files.add(['c', 'd']), files.add(['e', 'f'])]);
  const move = queue.run(() => Promise.resolve('moved'));
  await vi.advanceTimersByTimeAsync(30);
  expect(committed).toEqual([['a'], ['b', 'c', 'd'], ['e', 'f']]);
  expect(await first).toEqual(['stored a']);
  expect(await rest).toEqual([['stored b'], ['stored c', 'stored d'], ['stored e', 'stored f']]);
  await expect(move).resolves.toBe('moved');
});

it('gives every write of a refused group the retryable answer, and starts afresh after it', async () => {
  let answer: () => Promise<string[]> = () => Promise.reject(rateLimited('300'));
  const queue = new WriteQueue();
  const files = new GroupedCommits<string, string>(queue, 4, () => answer());
  const both = Promise.allSettled([files.add(['a']), files.add(['b'])]);
  await vi.advanceTimersByTimeAsync(0);
  for (const result of await both) expect(result).toMatchObject({ status: 'rejected', reason: refusedAfter(300) });
  // The line waits five minutes: no turn comes in time, so nothing is sent.
  answer = () => Promise.resolve(['stored']);
  expect(() => {
    queue.admit();
  }).toThrow(WriteRefused);
  await expect(files.add(['a'])).rejects.toBeInstanceOf(WriteRefused);
  await vi.advanceTimersByTimeAsync(300_000);
  queue.admit();
  await expect(files.add(['a'])).resolves.toEqual(['stored']);
});

it('holds the line at most five minutes, whatever Dropbox answered', async () => {
  const queue = new WriteQueue();
  await expect(queue.observe(() => Promise.reject(rateLimited('999999')))).rejects.toBeDefined();
  await vi.advanceTimersByTimeAsync(MAX_PAUSE_MS);
  await expect(queue.run(() => Promise.resolve('on'))).resolves.toBe('on');
});

it('lets every waiting copy land once a day without Dropbox ends', async () => {
  const queue = new WriteQueue();
  const DAY = 24 * 60 * 60_000;
  const back = Date.now() + DAY;
  let written = 0;
  let sent = 0;
  /** A copy as the applications make it: the same create again a minute after each refusal. */
  const copy = async (): Promise<void> => {
    for (;;) {
      try {
        await queue.run(async () => {
          sent++;
          await new Promise((done) => setTimeout(done, 500));
          if (Date.now() < back) throw rateLimited('300');
          written++;
        });
        return;
      } catch {
        await new Promise((done) => setTimeout(done, 60_000));
      }
    }
  };
  const copies = Promise.all(Array.from({ length: 40 }, copy));
  await vi.advanceTimersByTimeAsync(DAY);
  expect(written).toBe(0);
  // One try each time Dropbox's pause ends, not one from every copy.
  expect(sent).toBeLessThan(DAY / MAX_PAUSE_MS + 40);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  await copies;
  expect(written).toBe(40);
});
