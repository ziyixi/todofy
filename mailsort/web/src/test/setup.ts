import { afterEach, vi } from 'vitest';

// A fixed zone east of UTC, so the tests prove that times follow the browser's zone, not UTC.
process.env.TZ = 'Asia/Shanghai';

// jsdom has no top layer: a modal <dialog> is shown by its open attribute.
HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
  this.removeAttribute('open');
  this.dispatchEvent(new Event('close'));
};

afterEach(() => {
  document.body.replaceChildren();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
