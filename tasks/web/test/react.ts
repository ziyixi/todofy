import { act } from '@testing-library/react';

/**
 * Runs one step inside React's act and waits for it, so the renders and promise callbacks it starts settle before
 * the test goes on: act's async form, for a step that is not itself async.
 */
export async function settle(step: () => unknown): Promise<void> {
  await act(() => Promise.resolve(step()));
}
