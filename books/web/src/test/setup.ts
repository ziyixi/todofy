import { afterEach, vi } from 'vitest';

process.env.TZ = 'America/Los_Angeles';

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
});
