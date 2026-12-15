import { useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { useMutation } from '../src/index.ts';

/** Runs the mutation from a layout effect of the render that changed `value`: after the commit, before passive effects. */
function Probe({ value, seen }: { value: string; seen: string[] }) {
  const mutation = useMutation({
    mutationFn: () => Promise.resolve(value),
    onSuccess: (data) => {
      seen.push(`${data} then ${value}`);
    },
  });
  const first = useRef(true);
  const { mutate } = mutation;
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    mutate();
  }, [value, mutate]);
  return <output>{value}</output>;
}

/**
 * Renders `values` one after another as a browser would, outside act(), and returns what each change's mutation saw.
 * Each change waits for the previous change's mutation to settle.
 */
async function renderInTurn(values: string[]): Promise<string[]> {
  // Outside act() React runs passive effects in a later task, after the microtasks in which the mutation starts.
  // Inside act() it flushes them first, and TanStack's own hook would pass.
  const actEnvironment = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT') as unknown;
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', false);
  const container = document.createElement('div');
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const seen: string[] = [];
  try {
    for (const [index, value] of values.entries()) {
      root.render(
        <QueryClientProvider client={client}>
          <Probe value={value} seen={seen} />
        </QueryClientProvider>,
      );
      await waitFor(() => {
        expect(container.textContent).toBe(value);
        expect(seen).toHaveLength(index);
      });
    }
    return seen;
  } finally {
    root.unmount();
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment);
  }
}

describe('useMutation', () => {
  it('runs the latest committed render even before its passive effects ran', async () => {
    // TanStack's own hook ran the previous render here: "a then a".
    expect(await renderInTurn(['a', 'b'])).toEqual(['b then b']);
  });

  it('keeps running the render of each later change', async () => {
    expect(await renderInTurn(['a', 'b', 'c'])).toEqual(['b then b', 'c then c']);
  });
});
