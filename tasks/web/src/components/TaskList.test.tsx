import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { EMPTY_CATALOG } from '../api';
import { TaskList } from './TaskList';

afterEach(cleanup);

it('keeps the undated group after dated tasks even when it arrives first', () => {
  render(
    <TaskList
      tasks={[
        create(TaskSchema, { id: 'undated', title: 'Synthetic undated task' }),
        create(TaskSchema, {
          id: 'dated',
          title: 'Synthetic dated task',
          dueDate: '2040-06-07',
        }),
      ]}
      catalog={EMPTY_CATALOG}
      busyIds={new Set()}
      selected={new Set()}
      onSelect={() => {}}
      onOpen={() => {}}
      onComplete={() => {}}
      groupBy="date"
    />,
  );
  const headings = screen.getAllByRole('heading', { level: 2 });
  expect(headings[0]?.textContent).toContain('Jun 7');
  expect(headings[1]?.textContent).toBe('No date1');
});

function todayList(tasks: { id: string; title: string; dueDate: string }[]) {
  render(
    <TaskList
      tasks={tasks.map((task) => create(TaskSchema, task))}
      catalog={EMPTY_CATALOG}
      busyIds={new Set()}
      selected={new Set()}
      onSelect={() => {}}
      onOpen={() => {}}
      onComplete={() => {}}
      groupBy="today"
    />,
  );
}

it("puts Today's overdue tasks in their own group first", () => {
  todayList([
    { id: 'today', title: 'Synthetic task for today', dueDate: '2999-01-01' },
    { id: 'late', title: 'Synthetic late task', dueDate: '2000-01-01' },
  ]);
  const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
  expect(headings).toEqual(['Overdue1', 'Today1']);
});

it('shows no Today headings while nothing is overdue', () => {
  todayList([{ id: 'today', title: 'Synthetic task for today', dueDate: '2999-01-01' }]);
  expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
});
