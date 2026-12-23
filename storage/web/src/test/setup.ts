import { afterEach, beforeEach, vi } from 'vitest';
import { NOW } from './now.ts';
import { endPage } from './page.ts';

// The owner's zone, west of UTC, so the tests prove that days are UTC days and times the browser's.
process.env.TZ = 'America/Los_Angeles';

// jsdom has no showModal; the browser check opens the real dialog.
HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
  this.removeAttribute('open');
  this.dispatchEvent(new Event('close'));
};

// The console lives as long as its page, so it never stops listening; here one page follows another.
let mounted = new AbortController();
const listen = window.addEventListener.bind(window);

beforeEach(() => {
  mounted = new AbortController();
  window.addEventListener = (type: string, listener: EventListenerOrEventListenerObject) =>
    listen(type, listener, { signal: mounted.signal });
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(() => {
  mounted.abort();
  endPage();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
