import { beforeEach, expect, it, vi } from 'vitest';
import { alone } from './alone.ts';

type Hold = (lock: unknown) => Promise<unknown>;

/** The browser's one lock, as far as the page uses it: a second window waits, or takes it from the first. */
class Locks {
  private lose: ((why: Error) => void) | null = null;
  private readonly waiting: Hold[] = [];

  /** The window that has it is closed. */
  free(): void {
    this.lose = null;
    void this.waiting.shift()?.({});
  }

  request(_name: string, { steal = false, signal }: LockOptions, hold: Hold): Promise<unknown> {
    if (this.lose !== null && !steal && signal === undefined) {
      this.waiting.push(hold);
      return new Promise(() => undefined);
    }
    if (this.lose !== null && !steal) return Promise.reject(new DOMException('waited', 'TimeoutError'));
    this.lose?.(new DOMException('stolen', 'AbortError'));
    return new Promise((resolve, reject) => {
      this.lose = reject;
      hold({}).then(resolve, reject);
    });
  }
}

const window = (): { root: HTMLElement; start: () => () => void; stop: ReturnType<typeof vi.fn> } => {
  const stop = vi.fn();
  return { root: document.createElement('div'), start: vi.fn(() => stop), stop };
};

beforeEach(() => {
  sessionStorage.clear();
});

it('runs the shelf in one window, until another one takes it over', async () => {
  vi.stubGlobal('navigator', { locks: new Locks() });
  const [first, second] = [window(), window()];
  void alone(first.root, first.start);
  expect(first.start).toHaveBeenCalledOnce();

  await alone(second.root, second.start);
  expect(second.start).not.toHaveBeenCalled();
  expect(second.root.textContent).toContain('另一个窗口');

  // What the button does, and the page after it was loaded again.
  sessionStorage.setItem('piano-here', '1');
  void alone(second.root, second.start);
  await vi.waitFor(() => expect(first.stop).toHaveBeenCalledOnce());
  expect(second.start).toHaveBeenCalledOnce();
  expect(first.root.textContent).toContain('另一个窗口');
  expect(sessionStorage.getItem('piano-here')).toBeNull();
});

it('goes on by itself in a window that waited, once the other one is closed', async () => {
  const locks = new Locks();
  vi.stubGlobal('navigator', { locks });
  const reload = vi.fn();
  vi.stubGlobal('location', { reload });
  const [first, second] = [window(), window()];
  void alone(first.root, first.start);
  await alone(second.root, second.start);
  expect(reload).not.toHaveBeenCalled();
  locks.free();
  expect(reload).toHaveBeenCalledOnce();
});

it('just starts where the browser has no locks', async () => {
  vi.stubGlobal('navigator', {});
  const only = window();
  await alone(only.root, only.start);
  expect(only.start).toHaveBeenCalledOnce();
});
