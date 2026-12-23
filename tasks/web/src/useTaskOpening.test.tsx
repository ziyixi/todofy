import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Catalog } from './api';
import { newDraft } from './task-draft';
import { planningDraft } from './task-planning';
import type { Route } from './routes';
import { pageDefaults, useTaskOpening } from './useTaskOpening';

const phone = vi.hoisted(() => ({ on: false }));
vi.mock('./phone', () => ({ isPhone: () => phone.on }));

beforeEach(() => {
  phone.on = false;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const catalog: Catalog = { projects: [], sections: [], labels: [], filters: [], timeZone: 'America/Los_Angeles' };

function opening(route: Route, upcomingDate = '2030-01-07') {
  const setNotice = vi.fn();
  const loadCatalog = () => Promise.resolve(catalog);
  const { result } = renderHook(() => useTaskOpening({ route, upcomingDate, catalog, loadCatalog, setNotice }));
  return { result, setNotice };
}

it("fills in the page's project, label or day, and today for a week that is over", () => {
  const today = '2026-10-26';
  expect(pageDefaults({ page: 'inbox', id: '' }, today, today)).toEqual({});
  expect(pageDefaults({ page: 'project', id: 'work' }, today, today)).toEqual({ projectId: 'work' });
  expect(pageDefaults({ page: 'label', id: 'errand' }, today, today)).toEqual({ labelIds: ['errand'] });
  expect(pageDefaults({ page: 'today', id: '' }, today, today)).toEqual({ dueDate: today });
  expect(pageDefaults({ page: 'upcoming', id: '' }, '2026-11-02', today)).toEqual({ dueDate: '2026-11-02' });
  expect(pageDefaults({ page: 'upcoming', id: '' }, '2026-10-19', today)).toEqual({ dueDate: today });
});

it('opens a kept draft once, as it was closed, on the next Add task of any page', async () => {
  const { result, setNotice } = opening({ page: 'label', id: 'errand' });
  const kept = { draft: newDraft({ title: 'Synthetic draft', projectId: 'work' }) };
  act(() => result.current.keepDraft(kept));
  expect(setNotice).toHaveBeenCalledWith('Draft kept. Add task opens it again.');
  // It is in memory only, so the browser asks before the page is left.
  const leaving = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  expect(leaving.defaultPrevented).toBe(true);
  await act(() => result.current.addTask());
  expect(result.current.editor).toEqual({ kept, defaults: {}, goalTitle: undefined });
  act(() => result.current.closeTaskEditor());
  await act(() => result.current.addTask());
  expect(result.current.editor).toEqual({ kept: undefined, defaults: { labelIds: ['errand'] }, goalTitle: undefined });
});

it('keeps nothing of a form without words', async () => {
  const { result, setNotice } = opening({ page: 'inbox', id: '' });
  act(() => result.current.keepDraft({ draft: newDraft({ projectId: 'work' }) }));
  expect(setNotice).not.toHaveBeenCalled();
  await act(() => result.current.addTask());
  expect(result.current.editor?.kept).toBeUndefined();
});

it('puts the day, section or goal of the button that was pressed over a kept draft', () => {
  const { result } = opening({ page: 'upcoming', id: '' });
  const kept = { draft: newDraft({ title: 'Synthetic draft', dueDate: '2030-01-07' }) };
  act(() => result.current.keepDraft(kept));
  act(() => result.current.addTaskIn({ dueDate: '2030-01-09' }));
  expect(result.current.editor).toEqual({ kept, defaults: { dueDate: '2030-01-09' }, goalTitle: undefined });
});

it("opens a phone's Quick add with the kept words, and the dialog for a form with planning or a goal", async () => {
  phone.on = true;
  const { result } = opening({ page: 'inbox', id: '' });
  const draft = newDraft({ title: 'Synthetic draft' });
  act(() => result.current.keepDraft({ draft }));
  await act(() => result.current.addTask());
  expect(result.current.quickAdd).toEqual({ defaults: draft });
  expect(result.current.editor).toBeUndefined();
  act(() => result.current.closeQuickAdd());
  const planned = { draft, planning: { ...planningDraft(), stage: 'weekly' } };
  act(() => result.current.keepDraft(planned));
  await act(() => result.current.addTask());
  expect(result.current.quickAdd).toBeUndefined();
  expect(result.current.editor?.kept).toEqual(planned);
  act(() => result.current.closeTaskEditor());
  act(() => result.current.addTaskIn({ keyResultId: 'synthetic-result' }, 'Synthetic result'));
  expect(result.current.editor?.goalTitle).toBe('Synthetic result');
});
