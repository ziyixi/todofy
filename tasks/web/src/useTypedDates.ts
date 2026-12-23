import { useCallback, useMemo, useRef, useState, type RefObject, type SetStateAction } from 'react';

/**
 * Set by a date picker while a date is typed there and not applied: takes it; false, with the panel open on the reason,
 * when it could not.
 */
export type TakeTyped = RefObject<(() => Promise<boolean>) | null>;

/** The dates typed in a form's pickers and not applied yet, which the form takes before it saves or closes. */
export function useTypedDates() {
  const date: TakeTyped = useRef(null);
  const deadline: TakeTyped = useRef(null);
  return useMemo(
    () => ({
      date,
      deadline,
      typed: () => Boolean(date.current ?? deadline.current),
      take: async () => {
        // Both are asked for before the first wait: when the form has gone, its refs are empty after it.
        for (const take of [date.current, deadline.current]) if (take && !(await take())) return false;
        return true;
      },
    }),
    [],
  );
}
export type TypedDates = ReturnType<typeof useTypedDates>;

/** A form's state that a save can read as it was set last (`latest`), also while no render has shown it yet. */
export function useFormState<T>(initial: () => T) {
  const [state, setState] = useState(initial);
  const last = useRef(state);
  const latest = useCallback(() => last.current, []);
  const set = useCallback((next: SetStateAction<T>) => {
    last.current = typeof next === 'function' ? (next as (current: T) => T)(last.current) : next;
    setState(last.current);
  }, []);
  return [state, set, latest] as const;
}
