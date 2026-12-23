import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeOnBack } from '../src/back.ts';

const address = () => window.location.hash;
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the pause before entries are given back, and the way back itself. */
const settled = () => later(120);

/** What the page's router hears of. */
const routed = vi.fn();

/** A window as an app opens it with a press: open until something closes it. */
function openWindow(address?: string) {
  document.body.click();
  if (address !== undefined) window.history.pushState(null, '', address);
  const opened = { open: true, close: () => {} };
  const closed = closeOnBack(() => opened.close());
  opened.close = () => {
    opened.open = false;
    closed();
  };
  return opened;
}

async function back(): Promise<void> {
  window.history.back();
  await settled();
}

beforeEach(() => {
  window.history.pushState(null, '', '#/before');
  window.history.pushState({ kept: 1 }, '', '#/page');
  window.addEventListener('popstate', routed);
  routed.mockClear();
});

afterEach(async () => {
  await settled();
  window.removeEventListener('popstate', routed);
});

describe('closeOnBack', () => {
  it('closes the window and stays on the page, and leaves the page with the next one', async () => {
    const window_ = openWindow();
    await back();
    expect(window_.open).toBe(false);
    expect(address()).toBe('#/page');
    expect(window.history.state).toEqual({ kept: 1 });
    expect(routed).not.toHaveBeenCalled();
    await back();
    expect(address()).toBe('#/before');
    expect(routed).toHaveBeenCalledTimes(1);
  });

  it('closes the upper of two windows first', async () => {
    const [lower, upper] = [openWindow(), openWindow()];
    await back();
    expect([lower.open, upper.open]).toEqual([true, false]);
    await back();
    expect([lower.open, address()]).toEqual([false, '#/page']);
  });

  it('leaves nothing behind of a window closed with its button', async () => {
    openWindow().close();
    await settled();
    expect(window.history.state).toEqual({ kept: 1 });
    expect(routed).not.toHaveBeenCalled();
    await back();
    expect(address()).toBe('#/before');
  });

  it('gives a window that opens as another closes the same entry', async () => {
    const before = window.history.length;
    openWindow().close();
    const next = openWindow();
    await settled();
    expect(window.history.length).toBe(before + 1);
    await back();
    expect([next.open, address()]).toEqual([false, '#/page']);
  });

  it('goes back to the page in one step after a link in the window was followed', async () => {
    const window_ = openWindow();
    window.history.pushState(null, '', '#/next');
    window_.close();
    await settled();
    expect(address()).toBe('#/next');
    await back();
    expect([address(), window.history.state]).toEqual(['#/page', { kept: 1 }]);
    await back();
    expect(address()).toBe('#/before');
  });

  it('goes where a button in the window leads, and closes a window that stays there with the next Back', async () => {
    const window_ = openWindow();
    window.location.hash = '#/next';
    await settled();
    expect([window_.open, address()]).toEqual([true, '#/next']);
    expect(routed).toHaveBeenCalledTimes(1);
    await back();
    expect([window_.open, address()]).toEqual([false, '#/next']);
    await back();
    expect([address(), window.history.state]).toEqual(['#/page', { kept: 1 }]);
  });

  it('leaves a window with its own address to the page', async () => {
    const before = window.history.length;
    const window_ = openWindow('#/page/thing');
    expect(window.history.length).toBe(before + 1);
    await back();
    expect(address()).toBe('#/page');
    expect(routed).toHaveBeenCalledTimes(1);
    window_.close();
  });

  it('keeps a window that does not close, and the page under it', async () => {
    const refused = vi.fn();
    document.body.click();
    const closed = closeOnBack(refused);
    await back();
    await back();
    expect(refused).toHaveBeenCalledTimes(2);
    expect(address()).toBe('#/page');
    closed();
    await back();
  });
});
