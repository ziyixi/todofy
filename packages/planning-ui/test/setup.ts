import { act, configure, fireEvent } from '@testing-library/react';
import { chooseDay, chooseOption } from '@ziyixi/ui-kit/testing';
import { vi } from 'vitest';

// A cut title's bubble repeats it for sight only (aria-hidden): text queries find the title once.
configure({ defaultIgnore: 'script, style, .planning-full-title-bubble' });
// jsdom has no layout. Geometry is covered by the consumer's packaged browser suite.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

// Node's own localStorage (unavailable without --localstorage-file) shadows jsdom's. Replaced
// without reading it, which would print Node's warning.
class MemoryStorage implements Storage {
  #items = new Map<string, string>();
  get length() {
    return this.#items.size;
  }
  clear() {
    this.#items.clear();
  }
  getItem(key: string) {
    return this.#items.get(key) ?? null;
  }
  key(index: number) {
    return [...this.#items.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.#items.delete(key);
  }
  setItem(key: string, value: string) {
    this.#items.set(key, String(value));
  }
}
Object.defineProperty(globalThis, 'localStorage', {
  value: new MemoryStorage(),
  configurable: true,
});

if (typeof HTMLDialogElement !== 'undefined') {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
}

/**
 * Runs `step` in an asynchronous act, as `act(async () => step())` does: React applies what it renders, and the
 * promise callbacks it starts settle before the test goes on.
 */
export async function settle(step: () => unknown): Promise<void> {
  await act(() => Promise.resolve(step()));
}

/** The component library's selects and date fields are buttons that open their own lists (`@ziyixi/ui-kit`). */
const clicker = {
  click: (element: Element) => {
    fireEvent.click(element);
    return Promise.resolve();
  },
};

/** Picks `option` in a kit Select, as a click on its field and then on the option. */
export async function choose(trigger: Element, option: string | RegExp): Promise<void> {
  await settle(() => chooseOption(clicker, trigger, option));
}

/** Picks `day` (YYYY-MM-DD) in a kit DateField's month panel. */
export async function pickDay(trigger: Element, day: string): Promise<void> {
  await settle(() => chooseDay(clicker, trigger, day));
}

/** What a kit Select or DateField shows: its chosen option, or its placeholder. */
export function shown(trigger: Element): string {
  return trigger.querySelector('.pc-select-value')?.textContent ?? '';
}

/** A kit Select's options in order, read by opening its list and closing it again. */
export function optionsOf(trigger: Element): string[] {
  fireEvent.click(trigger);
  const rows = [...document.querySelectorAll('[role="option"]')].map((row) => row.textContent?.trim() ?? '');
  fireEvent.click(trigger);
  return rows;
}

/**
 * Document Picture-in-Picture window stand-in whose document is an iframe's,
 * whose timers are its own, and whose first close() dispatches pagehide.
 */
export function fakePipWindow() {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const events = new EventTarget();
  const timers = new Map<number, () => void>();
  let next = 0;
  const pip = {
    closed: false,
    document: frame.contentDocument!,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    setTimeout: vi.fn((callback: () => void) => {
      timers.set(++next, callback);
      return next;
    }),
    clearTimeout: vi.fn((id: number) => timers.delete(id)),
    close() {
      if (pip.closed) return;
      pip.closed = true;
      events.dispatchEvent(new Event('pagehide'));
    },
    /** Runs the timers it holds now, as its own clock would. */
    tick() {
      const due = [...timers.values()];
      timers.clear();
      due.forEach((callback) => callback());
    },
  };
  return pip;
}
export type FakePipWindow = ReturnType<typeof fakePipWindow>;

/** Chrome's Document Picture-in-Picture API: each request opens a new window. */
export function stubPictureInPicture() {
  const windows: FakePipWindow[] = [];
  const requestWindow = vi.fn(() => {
    windows.push(fakePipWindow());
    return Promise.resolve(windows.at(-1)!);
  });
  Object.defineProperty(window, 'documentPictureInPicture', {
    value: { requestWindow },
    configurable: true,
  });
  return { windows, requestWindow };
}
