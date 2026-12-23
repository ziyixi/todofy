import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { api } from '../api';
import { TaskDependencyFields } from './TaskDependencyFields';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const original = create(TaskSchema, { id: 'synthetic', name: 'tasks/synthetic', etag: '1', title: 'Synthetic task' });

it('ignores IME composition Enter in the prerequisite search', async () => {
  const prereq = create(TaskSchema, { id: 'syn-prereq', title: 'Synthetic Prerequisite' });
  vi.spyOn(api, 'listTasks').mockResolvedValue({ tasks: [prereq], nextPageToken: '' } as Awaited<
    ReturnType<typeof api.listTasks>
  >);
  const update = vi.spyOn(api, 'updateTask').mockResolvedValue(original);
  render(
    <TaskDependencyFields
      task={original}
      busy={false}
      onOpen={vi.fn()}
      onSaved={vi.fn()}
      onChangedElsewhere={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Add dependency' }));
  const input = screen.getByRole('textbox', { name: 'Search prerequisites' });
  fireEvent.change(input, { target: { value: 'Prereq' } });
  await screen.findByRole('option', { name: 'Synthetic Prerequisite' });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  expect(update).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
});
