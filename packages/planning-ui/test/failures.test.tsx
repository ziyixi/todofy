import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { PlanningError } from '../src/failure';
import type { PlusActions } from '../src/model';
import { createPrototype } from './fixture';

afterEach(cleanup);

const HOST_WORDS = 'Could not confirm this change.';
const describeError = vi.fn(() => HOST_WORDS);
function mountFocus(actions: PlusActions) {
  render(<App actions={actions} view="focus" language="en" onOpenTask={() => {}} describeError={describeError} />);
}
/** Focus's own Start, answered with `failure`; what the page says of it. */
async function failedStart(failure: unknown) {
  const actions = createPrototype();
  actions.timer = vi.fn().mockRejectedValue(failure);
  mountFocus(actions);
  fireEvent.click(await screen.findByRole('button', { name: 'Start: Write the introduction' }));
  return screen.findByRole('alert');
}

it("says a failed change in the host's words, never the browser's, and offers only Refresh", async () => {
  const failure = new TypeError('Failed to fetch');
  const alert = await failedStart(failure);
  expect(within(alert).getByText(HOST_WORDS)).toBeTruthy();
  expect(describeError).toHaveBeenLastCalledWith(failure);
  expect(
    within(alert)
      .getAllByRole('button')
      .map((button) => button.textContent),
  ).toEqual(['Refresh']);
});

it('says that another device or page was first when Tasks refuses an old etag', async () => {
  const status = parseStatus(409, {
    error: {
      code: 409,
      status: 'ABORTED',
      message: 'Resource changed; refresh before editing',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'ETAG_MISMATCH',
          domain: 'tasks.ziyixi.science',
        },
      ],
    },
  });
  if (!status) throw new Error('The synthetic refusal is invalid');
  const alert = await failedStart(new RpcStatusError(status));
  expect(within(alert).getByText('This was changed elsewhere. Check what it shows now, then try again.')).toBeTruthy();
});

it('shows a message written for the page as it is', async () => {
  const alert = await failedStart(new PlanningError('Not added: one of these tasks is no longer active.'));
  expect(within(alert).getByText('Not added: one of these tasks is no longer active.')).toBeTruthy();
});

it("says a failed read in the host's words", async () => {
  const actions = createPrototype();
  actions.load = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  mountFocus(actions);
  expect(within(await screen.findByRole('alert')).getByText(HOST_WORDS)).toBeTruthy();
});
