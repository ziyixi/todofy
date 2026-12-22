import { useState } from 'react';
import type { Route } from './routes';

export const CUSTOM_ORDER = 'sort_order';
export const SORT_ORDERS = [
  { value: CUSTOM_ORDER, label: 'Custom order' },
  { value: 'title', label: 'Name' },
  { value: 'priority', label: 'Priority' },
  { value: 'due_date', label: 'Date' },
];
const STORAGE = 'tasks.list-order';

/** The remembered orders by list ("project:<id>", "today:"); a list in custom order is not among them. */
type ListOrders = Record<string, string>;

export function readListOrders(): ListOrders {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE) ?? '{}');
    return Object.fromEntries(
      Object.entries(stored as Record<string, unknown>).filter((entry): entry is [string, string] =>
        SORT_ORDERS.some((order) => order.value === entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

// feature: view.sort-remembered
/** The order of the list the route shows: each list keeps its own, in this browser, across lists and reloads. */
export function useListOrder(route: Route): [string, (orderBy: string) => void] {
  const [orders, setOrders] = useState(readListOrders);
  const list = `${route.page}:${route.id}`;
  function setOrderBy(orderBy: string) {
    const { [list]: _, ...others } = orders;
    const next = orderBy === CUSTOM_ORDER ? others : { ...others, [list]: orderBy };
    setOrders(next);
    try {
      localStorage.setItem(STORAGE, JSON.stringify(next));
    } catch {
      // The order still holds in this window when browser storage is disabled.
    }
  }
  return [orders[list] ?? CUSTOM_ORDER, setOrderBy];
}
