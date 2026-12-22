import type { ComponentProps, ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { EMPTY_CATALOG } from '../api';
import type { KeptDraft } from '../task-draft';
import { QuickAddSheet } from './QuickAddSheet';

vi.mock('./Dialog', () => ({
  Dialog: ({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) => (
    <section role="dialog" aria-label={title}>
      <button onClick={onClose}>Close dialog</button>
      {children}
    </section>
  ),
}));
afterEach(cleanup);

type Save = ComponentProps<typeof QuickAddSheet>['onSave'];
function sheet(onSave: Save, kept?: KeptDraft) {
  const onKeep = vi.fn<(kept: KeptDraft) => void>();
  render(
    <QuickAddSheet
      catalog={EMPTY_CATALOG}
      defaults={kept?.draft}
      lost={kept?.lost}
      onSave={onSave}
      onMore={vi.fn()}
      onKeep={onKeep}
      onClose={vi.fn()}
    />,
  );
  return onKeep;
}
const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add task' }));

it('adds a task once when its answer was lost and Add is tapped again, also after the sheet was closed', async () => {
  const save = vi.fn<Save>().mockRejectedValue(new TypeError('Synthetic lost answer'));
  const onKeep = sheet(save);
  fireEvent.change(screen.getByRole('textbox', { name: 'Task name' }), { target: { value: 'Synthetic phone task' } });
  add();
  await screen.findByRole('alert');
  add();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
  cleanup();

  save.mockResolvedValue(create(TaskSchema, { id: 'added', title: 'Synthetic phone task' }));
  sheet(save, onKeep.mock.calls[0]?.[0]);
  add();
  await screen.findByText('1 added');
  expect(save.mock.calls[0]?.[2]).toMatch(/^[0-9a-f-]{36}$/u);
  expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
  expect(save.mock.calls[2]).toEqual(save.mock.calls[0]);

  // The next task is another one.
  fireEvent.change(screen.getByRole('textbox', { name: 'Task name' }), { target: { value: 'Synthetic next task' } });
  add();
  await screen.findByText('2 added');
  expect(save.mock.calls[3]?.[2]).not.toBe(save.mock.calls[0]?.[2]);
});
