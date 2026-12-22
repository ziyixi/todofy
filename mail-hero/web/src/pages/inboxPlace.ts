import { useCallback, useMemo, useState } from 'react';
import { rangeSpan } from '@ziyixi/ui-charts';
import { useSearchParams } from 'react-router';
import { filterOf } from '../api/client';

export interface Filters {
  readonly q: string;
  readonly status: string;
  readonly parseState: string;
  readonly attachment: boolean;
}

/** The inbox's filter but for the time (mail_hero_ui_service.proto): the search box, the two selects, the checkbox. */
function inboxFilter({ q, status, parseState, attachment }: Filters): string {
  return filterOf(q, [
    status && `delivery_state = ${status.toUpperCase()}`,
    parseState && `parse_state = ${parseState.toUpperCase()}`,
    attachment && 'has_attachments = true',
  ]);
}

function changed(before: URLSearchParams, changes: Readonly<Record<string, string>>): URLSearchParams {
  const next = new URLSearchParams(before);
  next.delete('selected');
  for (const [key, value] of Object.entries(changes)) {
    if (value) next.set(key, value);
    else next.delete(key);
  }
  return next;
}

/** The list's address (its `?…`, or nothing) without the letter that stands open beside it. */
export function listSearch(search: string): string {
  const list = new URLSearchParams(search);
  list.delete('selected');
  return list.size === 0 ? '' : `?${list.toString()}`;
}

/** The first page: neither a page's token nor the time that goes with it. */
const FIRST_PAGE = { page: '', at: '' };

/** The inbox's place in the URL (filters, time, page and the open letter) and the page cursors that led there. */
export function useInboxPlace() {
  const [params, setParams] = useSearchParams();
  const [cursorHistory, setCursorHistory] = useState<string[]>([]);
  // The clock the days are counted from: when the page opened or was last refreshed.
  const [clock, setClock] = useState(() => Date.now());
  // A page's token holds for the days it was made for alone, so a later page keeps its clock beside the token: it can
  // be read again tomorrow. A token without one is not used.
  const at = Number(params.get('at'));
  const cursor = at > 0 && at <= clock ? (params.get('page') ?? '') : '';
  const now = cursor === '' ? clock : at;
  const q = params.get('q') ?? '';
  // The inbox opens on the last thirty days; a search looks through everything until a time is chosen.
  const range = params.get('range') ?? (q === '' ? '30d' : 'all');
  const filters: Filters = {
    q,
    status: params.get('status') ?? '',
    parseState: params.get('parse_state') ?? '',
    attachment: params.get('has_attachment') === 'true',
  };
  const span = useMemo(() => rangeSpan(range, now), [range, now]);
  const go = (changes: Readonly<Record<string, string>>) => setParams((before) => changed(before, changes));
  /** A changed filter starts at the first page. */
  const update = useCallback(
    (key: string, value: string) => {
      setCursorHistory([]);
      setParams((before) => changed(before, { [key]: value, ...FIRST_PAGE }));
    },
    [setParams],
  );
  const setRange = useCallback((next: string) => update('range', next), [update]);
  return {
    filters,
    filter: inboxFilter(filters),
    range,
    span,
    now,
    cursor,
    selected: params.get('selected'),
    update,
    setRange,
    tick: () => setClock(Date.now()),
    clear: () => {
      setCursorHistory([]);
      setParams({});
    },
    select: (id: string) => go({ selected: id }),
    next: (nextCursor: string) => {
      setCursorHistory([...cursorHistory, cursor]);
      go({ page: nextCursor, at: String(now) });
    },
    // A page opened by its address has no history: the way back is the first one.
    previous:
      cursor === ''
        ? undefined
        : () => {
            setCursorHistory(cursorHistory.slice(0, -1));
            go(cursorHistory.at(-1) ? { page: cursorHistory.at(-1) ?? '' } : FIRST_PAGE);
          },
  };
}
export type Place = ReturnType<typeof useInboxPlace>;
