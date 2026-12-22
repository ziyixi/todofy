import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askPicturesAgain, fetchFile } from './again.ts';
import { serve, type Answer } from './test/server.ts';

const failed = (): Response => new Response('', { status: 503 });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('a picture that did not come', () => {
  /** A picture in the page, and how often it was asked for since. */
  function shown(): { image: HTMLImageElement; asked: () => number; fail: () => void } {
    const page = document.createElement('main');
    const image = document.createElement('img');
    image.src = '/files/b/1/f/p1-1.webp';
    page.append(image);
    document.body.replaceChildren(page);
    askPicturesAgain(page);
    let count = 0;
    const own = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
    Object.defineProperty(image, 'src', {
      configurable: true,
      get: () => own?.get?.call(image) as string,
      set: (src: string) => {
        count += 1;
        own?.set?.call(image, src);
      },
    });
    return { image, asked: () => count, fail: () => image.dispatchEvent(new Event('error')) };
  }

  it('is asked for again after some seconds, and no more once it failed four times', async () => {
    const { asked, fail } = shown();
    for (const [times, waits] of [2000, 8000, 30_000].entries()) {
      fail();
      await vi.advanceTimersByTimeAsync(waits - 1);
      expect(asked()).toBe(times);
      await vi.advanceTimersByTimeAsync(1);
      expect(asked()).toBe(times + 1);
    }
    fail();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(asked()).toBe(3);
  });

  it('is left alone when its page is gone, or when it shows another file', async () => {
    const { image, asked, fail } = shown();
    fail();
    image.src = '/files/b/1/f/p2-1.webp';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked()).toBe(1);
    fail();
    image.remove();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked()).toBe(1);
  });
});

describe('a file the service failed to give', () => {
  /** The statuses of the answers, or none for want of a network; what came of it, and after how many tries. */
  async function ask(...answers: (number | null)[]): Promise<{ came: number | string; tries: number }> {
    const answer: Answer = () => {
      const status = answers[asked.length - 1];
      if (status == null) throw new TypeError('no network');
      return status === 503 ? failed() : new Response('', { status });
    };
    const asked = serve({ 'GET /files/b/1/c000.json': answer });
    const came = fetchFile('/files/b/1/c000.json').then(
      ({ status }) => status,
      () => 'no network',
    );
    await vi.runAllTimersAsync();
    return { came: await came, tries: asked.length };
  }

  it('is asked for twice more', async () => {
    expect(await ask(503, 200)).toEqual({ came: 200, tries: 2 });
    expect(await ask(503, 503, 200)).toEqual({ came: 200, tries: 3 });
    expect(await ask(503, 503, 503, 200)).toEqual({ came: 503, tries: 3 });
  });

  it('is not waited for when it is not there, or without a network', async () => {
    expect(await ask(404, 200)).toEqual({ came: 404, tries: 1 });
    expect(await ask(null, 200)).toEqual({ came: 'no network', tries: 1 });
  });
});
