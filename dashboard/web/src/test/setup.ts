import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// A fixed zone east of UTC, so every test proves that times follow the browser's zone, not UTC.
process.env.TZ = 'Asia/Shanghai';

// A findBy* or waitFor gives up after 3 s, not testing-library's 1 s: a file's first render in a fresh jsdom (React, the
// router, the app's first requests to the test's fake API and the accessibility tree a role query walks) took 1.25 s on
// a loaded GitHub runner (2026-12-11, ItemsView's first test, unchanged code) and failed. A page that never shows what
// a test waits for still fails, within vitest's 5 s per test.
configure({ asyncUtilTimeout: 3_000 });

// jsdom has no top layer: the kit's dialog, and with it a chart's window, is shown by its open attribute.
HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
  this.removeAttribute('open');
  this.dispatchEvent(new Event('close'));
};

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', window.location.pathname);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
