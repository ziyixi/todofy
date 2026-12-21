import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { SectionSchema, TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { EMPTY_CATALOG } from '../api';
import { settle } from '../../test/react';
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

it("moves an overdue group's open tasks to one date, from Today's Overdue and Upcoming's past days only", async () => {
  const reschedule = vi.fn().mockResolvedValue(undefined);
  const tasks = [
    { id: 'late', title: 'Synthetic late task', dueDate: '2000-01-01' },
    { id: 'later', title: 'Synthetic later task', dueDate: '2000-01-01' },
    { id: 'done', title: 'Synthetic done task', dueDate: '2000-01-01', completed: true },
    { id: 'today', title: 'Synthetic task for today', dueDate: '2999-01-01' },
  ].map((task) => create(TaskSchema, task));
  const list = (groupBy: 'today' | 'date') => (
    <TaskList
      tasks={tasks}
      catalog={EMPTY_CATALOG}
      busyIds={new Set()}
      selected={new Set()}
      onSelect={() => {}}
      onOpen={() => {}}
      onComplete={() => {}}
      groupBy={groupBy}
      onReschedule={reschedule}
    />
  );
  const { rerender } = render(list('today'));
  const button = () => screen.getByRole('button', { name: 'Reschedule 2 overdue tasks' });
  fireEvent.click(button());
  fireEvent.click(await screen.findByRole('button', { name: /^No date/u }));
  await settle(() => {});
  expect(reschedule).toHaveBeenCalledWith(['late', 'later'], '');
  expect(screen.queryByRole('dialog', { name: 'Date picker' })).toBeNull();
  rerender(list('date'));
  expect(button().textContent).toBe('Reschedule');
});

it('shows no Today headings while nothing is overdue', () => {
  todayList([{ id: 'today', title: 'Synthetic task for today', dueDate: '2999-01-01' }]);
  expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
});

it('heads every section of a project in order, an empty one too, each with its own Add task and Edit', () => {
  const sections = ['Drafts', 'Later', 'Old'].map((title) =>
    create(SectionSchema, { id: title.toLowerCase(), projectId: 'work', title, archived: title === 'Old' }),
  );
  const add = vi.fn();
  const edit = vi.fn();
  render(
    <TaskList
      tasks={[
        create(TaskSchema, { id: 'later', title: 'Synthetic later task', sectionId: 'later' }),
        create(TaskSchema, { id: 'loose', title: 'Synthetic loose task' }),
      ]}
      catalog={EMPTY_CATALOG}
      busyIds={new Set()}
      selected={new Set()}
      onSelect={() => {}}
      onOpen={() => {}}
      onComplete={() => {}}
      groupBy="section"
      sections={sections}
      onAddToSection={add}
      onEditSection={edit}
    />,
  );
  expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual([
    'Drafts0',
    'Later1',
  ]);
  // The tasks without a section come first, under no heading.
  expect(screen.getAllByText(/^Synthetic/u).map((node) => node.textContent)).toEqual([
    'Synthetic loose task',
    'Synthetic later task',
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Add task to Drafts' }));
  expect(add).toHaveBeenCalledWith(sections[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Edit section Later' }));
  expect(edit).toHaveBeenCalledWith(sections[1]);
});
