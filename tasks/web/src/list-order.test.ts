import { beforeEach, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { CUSTOM_ORDER, readListOrders, useListOrder } from './list-order';
import type { Route } from './routes';

const today: Route = { page: 'today', id: '' };
const project: Route = { page: 'project', id: 'synthetic' };

beforeEach(() => localStorage.clear());

it('keeps each list its own order, in this browser', () => {
  const { result, rerender } = renderHook(({ route }) => useListOrder(route), { initialProps: { route: project } });
  expect(result.current[0]).toBe(CUSTOM_ORDER);
  act(() => result.current[1]('priority'));
  expect(result.current[0]).toBe('priority');
  rerender({ route: today });
  expect(result.current[0]).toBe(CUSTOM_ORDER);
  act(() => result.current[1]('title'));
  expect(readListOrders()).toEqual({ 'project:synthetic': 'priority', 'today:': 'title' });
  rerender({ route: project });
  act(() => result.current[1](CUSTOM_ORDER));
  expect(readListOrders()).toEqual({ 'today:': 'title' });
});

it('ignores a stored value it does not know', () => {
  localStorage.setItem('tasks.list-order', '{"today:":"size","project:synthetic":"title"}');
  expect(readListOrders()).toEqual({ 'project:synthetic': 'title' });
  localStorage.setItem('tasks.list-order', 'null');
  expect(readListOrders()).toEqual({});
});
