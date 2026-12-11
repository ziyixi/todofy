import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { describeError } from './api';

/** A read's loading flag and error, and how to read again. */
export interface LatestRead {
  loading: boolean;
  error: string;
  /** Reads now, from an event: loading, no error, and only the latest read settles. */
  run: (pageToken?: string) => Promise<void>;
  /** Drops the reads in flight, as when a write answered with newer data. */
  drop: () => void;
  /** Shows (or with "" clears) an error of the same data that a write met. */
  setError: (message: string) => void;
}

/** What to read, when, and where its answer goes. */
export interface ReadOptions<T> {
  /** What the read depends on: a change (or `enabled` turning on) reads again, as an effect's dependencies would. */
  deps: readonly unknown[];
  /** Off: nothing reads (a collapsed branch, a page with nothing chosen); reads in flight are dropped. */
  enabled?: boolean;
  read: (pageToken: string) => Promise<T>;
  /** Takes the latest read's answer. */
  settle: (value: T, pageToken: string) => void;
  /** An error the latest read ends with; without one, the hook's own `error` shows it. */
  onError?: (message: string) => void;
}

/** Whether two dependency lists differ, compared as React compares an effect's. */
function changed(next: readonly unknown[], previous: readonly unknown[]) {
  return next.length !== previous.length || next.some((value, index) => !Object.is(value, previous[index]));
}

/**
 * Reads where only the latest settles, with their loading flag and error. New dependencies start a read: its loading
 * flag and cleared error are set while rendering, and the effect only issues it, so a read for older dependencies, or
 * one an unmount left behind, never lands. `read` and `settle` are always the latest render's.
 */
export function useLatestRead<T>({ deps, enabled = true, read, settle, onError }: ReadOptions<T>): LatestRead {
  const [state, setState] = useState({ loading: enabled, error: '' });
  const [seen, setSeen] = useState({ deps, enabled, round: 0 });
  if (enabled !== seen.enabled || changed(deps, seen.deps)) {
    setSeen({ deps, enabled, round: seen.round + 1 });
    if (enabled) setState({ loading: true, error: '' });
  }
  const generation = useRef(0);
  const latest = useRef({ read, settle, onError });
  useLayoutEffect(() => {
    latest.current = { read, settle, onError };
  });
  const start = useCallback((pageToken: string, active: () => boolean) => {
    const request = ++generation.current;
    const live = () => request === generation.current && active();
    return latest.current
      .read(pageToken)
      .then(
        (value) => {
          if (live()) latest.current.settle(value, pageToken);
        },
        (reason: unknown) => {
          if (!live()) return;
          const message = describeError(reason);
          if (latest.current.onError) latest.current.onError(message);
          else setState((current) => ({ ...current, error: message }));
        },
      )
      .finally(() => {
        if (live()) setState((current) => ({ ...current, loading: false }));
      });
  }, []);
  const { round } = seen;
  useEffect(() => {
    if (!enabled) {
      generation.current += 1;
      return;
    }
    let active = true;
    void start('', () => active);
    return () => {
      active = false;
    };
  }, [round, enabled, start]);
  const run = useCallback(
    (pageToken = '') => {
      setState({ loading: true, error: '' });
      return start(pageToken, () => true);
    },
    [start],
  );
  const drop = useCallback(() => {
    generation.current += 1;
  }, []);
  const setError = useCallback((message: string) => setState((current) => ({ ...current, error: message })), []);
  return { ...state, run, drop, setError };
}
