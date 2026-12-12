import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, describeError, type Task } from './api';
import { isListView, type Route } from './routes';

/** What a task view reads: the page, its project, label or filter, Search's query, Upcoming's date and the order. */
interface ViewFilter {
  view: Route['page'];
  id: string;
  search: string;
  date: string;
  orderBy: string;
  includeCompleted: boolean;
}

/**
 * Pages of the view from `pageToken`: one, or, with `keepRows`, until they hold that many rows (at most five). Answers
 * nothing once `current` says a newer read started.
 */
async function readPages(
  filter: ViewFilter,
  { pageToken, keepRows }: { pageToken: string; keepRows: number },
  current: () => boolean,
): Promise<{ loaded: Task[]; token: string; pages: number } | undefined> {
  const { view, id } = filter;
  const loaded: Task[] = [];
  const seen = new Set<string>();
  let token = pageToken;
  let pages = 0;
  do {
    const response = await api.listTasks({
      view,
      projectId: view === 'project' ? id : '',
      labelId: view === 'label' ? id : '',
      filterId: view === 'filter' ? id : '',
      query: filter.search,
      date: filter.date,
      pageSize: 100,
      pageToken: token,
      orderBy: filter.orderBy,
      includeCompleted: filter.includeCompleted,
    });
    if (!current()) return undefined;
    for (const task of response.tasks)
      if (!seen.has(task.id)) {
        seen.add(task.id);
        loaded.push(task);
      }
    token = response.nextPageToken;
    pages++;
  } while (token && loaded.length < keepRows && pages < 5);
  return { loaded, token, pages };
}

// feature: view.lists
// feature: nav.search
// feature: view.sort
// feature: view.include-completed
export function useTaskView(route: Route, search: string, date: string, orderBy: string, includeCompleted: boolean) {
  const listView = isListView(route.page);
  const view = `${route.page}:${route.id || ''}`;
  const emptySearch = route.page === 'search' && !search.trim();
  // A list view with something to read starts loading.
  const reads = listView && !emptySearch;
  const [tasks, setTasks] = useState<Task[]>([]);
  const [nextPage, setNextPage] = useState('');
  const [loading, setLoading] = useState(reads);
  const [error, setError] = useState('');
  // The view the rows belong to: a new one starts empty.
  const [visibleView, setVisibleView] = useState(reads ? view : '');
  const generation = useRef(0);
  const loadedPages = useRef(0);
  const loadedRows = useRef(0);
  /** One page, or, with `keepRows`, the first pages until they hold that many rows (at most five). */
  const read = useCallback(
    async (pageToken = '', keepRows = 0) => {
      if (!listView || (route.page === 'search' && !search.trim())) {
        generation.current += 1;
        setTasks([]);
        setNextPage('');
        setError('');
        setLoading(false);
        return;
      }
      const request = ++generation.current;
      setLoading(true);
      setError('');
      try {
        const filter = { view: route.page, id: route.id, search, date, orderBy, includeCompleted };
        const answer = await readPages(filter, { pageToken, keepRows }, () => generation.current === request);
        if (!answer) return;
        const { loaded, token, pages } = answer;
        loadedPages.current = pageToken ? loadedPages.current + pages : pages;
        setTasks((current) =>
          pageToken ? [...current, ...loaded.filter((task) => !current.some((item) => item.id === task.id))] : loaded,
        );
        setNextPage(token);
      } catch (reason) {
        if (generation.current === request) setError(describeError(reason));
      } finally {
        if (generation.current === request) setLoading(false);
      }
    },
    [route.page, route.id, search, date, orderBy, includeCompleted, listView],
  );
  const latestRead = useRef(read);
  useLayoutEffect(() => {
    latestRead.current = read;
    loadedRows.current = tasks.length;
  });
  // A mutation may finish after navigation; refresh the visible view, not its old closure.
  const readCurrent = useCallback((pageToken = '') => latestRead.current(pageToken), []);
  /** After a write: page 1 as before, or, when the owner loaded more pages, as many rows as were shown. */
  const refresh = useCallback(() => latestRead.current('', loadedPages.current > 1 ? loadedRows.current : 0), []);
  // A new view, query, date, order or completed toggle, while rendering: a Search without a query shows nothing, as
  // `read` answers it; any other list view shows it is loading, and a new view starts empty.
  const trigger = JSON.stringify([listView, route.page, route.id, search, date, orderBy, includeCompleted]);
  const [seenTrigger, setSeenTrigger] = useState(trigger);
  if (trigger !== seenTrigger) {
    setSeenTrigger(trigger);
    if (listView && emptySearch) {
      setTasks([]);
      setNextPage('');
      setError('');
      setLoading(false);
    } else if (listView) {
      if (visibleView !== view) {
        setTasks([]);
        setVisibleView(view);
      }
      setNextPage('');
      setLoading(true);
      setError('');
    }
  }
  useEffect(() => {
    if (!listView) return;
    if (emptySearch) {
      // A read from before the query was cleared must not land.
      generation.current += 1;
      return;
    }
    const timer = window.setTimeout(() => void read(), route.page === 'search' ? 220 : 0);
    return () => {
      window.clearTimeout(timer);
      generation.current += 1;
    };
  }, [read, route.page, listView, emptySearch]);
  const replace = useCallback(
    (task: Task) => setTasks((current) => current.map((item) => (item.id === task.id ? task : item))),
    [],
  );
  const remove = useCallback((id: string) => setTasks((current) => current.filter((task) => task.id !== id)), []);
  return {
    tasks,
    setTasks,
    nextPage,
    loading,
    error,
    setError,
    read: readCurrent,
    refresh,
    replace,
    remove,
  };
}
