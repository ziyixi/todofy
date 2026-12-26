import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { ListCompletionsResponseSchema } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { api } from '../api';
import { CompletedHistory } from './CompletedHistory';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('shows the same completion on the account day across midnight', async () => {
  const seconds = BigInt(Date.parse('2026-03-01T02:30:00Z') / 1000);
  vi.spyOn(api, 'listCompletions').mockResolvedValue(
    create(ListCompletionsResponseSchema, {
      completions: [{ id: '1', title: 'Synthetic', taskId: 'task', completeTime: { seconds } }],
    }),
  );
  const view = (timeZone: string) => <CompletedHistory onOpen={vi.fn()} timeZone={timeZone} />;
  const { rerender } = render(view('America/Los_Angeles'));
  expect(await screen.findByText(/2\/28\/2026.*6:30:00/)).toBeTruthy();
  rerender(view('Asia/Tokyo'));
  expect(screen.getByText(/3\/1\/2026.*11:30:00/)).toBeTruthy();
});
