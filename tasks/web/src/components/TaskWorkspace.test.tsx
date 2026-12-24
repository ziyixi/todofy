import { createRef, type ComponentProps } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EMPTY_CATALOG } from '../api';
import type { Route } from '../routes';
import { rememberUpcomingLayout } from '../upcoming-layout';
import { TaskWorkspace } from './TaskWorkspace';

type Props = ComponentProps<typeof TaskWorkspace>;
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** A list view that was read and holds nothing. */
function empty(route: Route) {
  const list = { tasks: [], loading: false, error: '', nextPage: '', completedMatches: 0, read: vi.fn() };
  const actions = { selected: new Set<string>(), setSelected: vi.fn(), busyIds: new Set<string>() };
  render(
    <TaskWorkspace
      title="Synthetic view"
      route={route}
      catalog={EMPTY_CATALOG}
      catalogLoading={false}
      list={list as unknown as Props['list']}
      actions={actions as unknown as Props['actions']}
      search=""
      setSearch={vi.fn()}
      searchRef={createRef()}
      titlebarSearch={false}
      date="2030-10-20"
      setDate={vi.fn()}
      includeCompleted={false}
      setIncludeCompleted={vi.fn()}
      showCompletedMatches={vi.fn()}
      orderBy="sort_order"
      setOrderBy={vi.fn()}
      addTask={vi.fn()}
      addTaskIn={vi.fn()}
      openTask={vi.fn()}
      editCatalog={vi.fn()}
    />,
  );
}

it('points an empty Completed page to its history, where every other list invites a new task', () => {
  empty({ page: 'completed', id: '' });
  expect(screen.getByRole('heading', { name: 'No completed tasks' })).toBeTruthy();
  expect(screen.getByText(/repeating tasks are in the completion history below/u)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Show completion history' })).toBeTruthy();
  expect(screen.queryByText(/something to capture/u)).toBeNull();
  cleanup();
  empty({ page: 'inbox', id: '' });
  expect(screen.getByText('Add a task when you have something to capture.')).toBeTruthy();
});

it("names Upcoming's month and days in English under a browser's other language", () => {
  const own = Reflect.get(Date.prototype, 'toLocaleDateString');
  // As a browser in Chinese answers a call that names no language.
  vi.spyOn(Date.prototype, 'toLocaleDateString').mockImplementation(function (this: Date, locale, options) {
    return own.call(this, locale ?? 'zh-CN', options);
  });
  rememberUpcomingLayout('board');
  empty({ page: 'upcoming', id: '' });
  expect(screen.getByText('October 2030')).toBeTruthy();
  expect(screen.getByText('Mon')).toBeTruthy();
});
