import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { showDialogs } from '@ziyixi/ui-kit/testing';
import { afterEach, vi } from 'vitest';

showDialogs();

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
