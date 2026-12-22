import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';

// The service worker itself (public/sw.js), run with the few globals its notification handler uses.
const source = readFileSync(join(import.meta.dirname, '../public/sw.js'), 'utf8');
const ORIGIN = 'https://tasks.example.test';

afterEach(() => vi.useRealTimers());

/** Taps a reminder whose link is `url`; `answers` is whether the open page takes links itself. */
async function tap(url: string, answers: boolean, windows = [`${ORIGIN}/#/plan`]) {
  vi.useFakeTimers();
  const calls: string[] = [];
  const handlers = new Map<string, (event: unknown) => void>();
  const clients = windows.map((shown) => ({
    url: shown,
    focus: () => Promise.resolve(calls.push('focus')),
    navigate: (target: string) => Promise.resolve(calls.push(`navigate ${target}`)),
    postMessage: (message: { type: string; url: string }, [port]: { answer: () => void }[]) => {
      calls.push(`${message.type} ${message.url}`);
      if (answers) port?.answer();
    },
  }));
  const self = {
    location: { origin: ORIGIN },
    clients: {
      matchAll: () => Promise.resolve(clients),
      openWindow: (target: string) => Promise.resolve(calls.push(`open ${target}`)),
    },
    addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
  };
  class MessageChannel {
    port1: { onmessage?: () => void } = {};
    port2 = { answer: () => this.port1.onmessage?.() };
  }
  runInNewContext(source, { self, URL, Response, MessageChannel, setTimeout });
  let done: Promise<unknown> = Promise.resolve();
  handlers.get('notificationclick')!({
    notification: { close: () => calls.push('close'), data: { url } },
    waitUntil: (work: Promise<unknown>) => {
      done = work;
    },
  });
  await vi.runAllTimersAsync();
  await done;
  return calls;
}

it('hands a tapped reminder to the open window, which keeps what is typed there', async () => {
  expect(await tap('/?task=abc', true)).toEqual(['close', 'focus', `launch ${ORIGIN}/?task=abc`]);
});

it('loads the link in an open window that does not answer, or opens a window', async () => {
  expect(await tap('/?task=abc', false)).toEqual([
    'close',
    'focus',
    `launch ${ORIGIN}/?task=abc`,
    `navigate ${ORIGIN}/?task=abc`,
  ]);
  expect(await tap('/#/today', true, [])).toEqual(['close', `open ${ORIGIN}/#/today`]);
});
