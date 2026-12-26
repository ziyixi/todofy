// The planning App's data: what Tasks confirmed, the reads that refresh it and the one queue every write runs in.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { elapsed, planningWeekStart } from './domain';
import { failureText } from './failure';
import { words } from './i18n';
import { localDate } from './mail';
import { applyConfirmed, REREAD_AFTER_MS, rereadsAfter, withNextWeek, withWeek } from './plan-updates';
import type { MiniWindow } from './picture-in-picture';
import type {
  Confirmed,
  Language,
  PendingChange,
  PlanState,
  PlusActions,
  PlusData,
  PlusSnapshot,
  RunOperation,
} from './model';

type Setter<T> = Dispatch<SetStateAction<T>>;

/** The RunOperation every view gets; `quiet` (a retry of a failed away pause) shows no error of its own. */
export type QueuedRun = (...args: [...Parameters<RunOperation>, quiet?: boolean]) => Promise<boolean>;

/** Bookkeeping that orders reads and writes, kept between renders. */
interface Ledger {
  /**
   * Writes queued and settled. A failure advances the epoch, which drops the writes queued behind it.
   */
  writes: { queued: number; settled: number; epoch: number };
  /** Reads can overlap (Refresh, returning to the tab); an older one never replaces a newer. */
  reads: { started: number; shown: number };
  /** Timer reads started and settled; only the newest one's answer is shown. */
  timerReads: { started: number; settled: number };
  /** Each full or week read takes the next number; only the latest one ends the week's loading. */
  weekRequest: number;
  /** An empty week follows the server's current week, including a Sunday rollover while away. */
  displayedWeek: string;
  loadedAt: number;
  /** The shown data is a remembered snapshot, until this visit's first read. */
  remembered: boolean;
  rereadAfterWrites: boolean;
  /**
   * One queue runs every write in order: a later task write needs the etag an earlier one returns, and a queue
   * move places a step among the steps earlier moves left.
   */
  queue: Promise<unknown>;
  mounted: boolean;
  /**
   * The latest confirmed data for code that runs between renders: a write queued behind another (an away pause)
   * reads it when it runs. A confirmed write updates it at once; reads reach it as they render.
   */
  latestData: PlusData | undefined;
  /** Whether the mini timer is open, for effects that must not rerun when it opens or closes. */
  miniOpen: boolean;
  /** The host shows another page. */
  inBackground: boolean;
  /** A full read was skipped in the background; one runs when Plan or Focus shows again. */
  missedRead: boolean;
}

function newLedger(snapshot: PlusSnapshot | undefined, background: boolean): Ledger {
  const firstDay = snapshot?.data.days[0]?.date;
  return {
    writes: { queued: 0, settled: 0, epoch: 0 },
    reads: { started: 0, shown: 0 },
    timerReads: { started: 0, settled: 0 },
    weekRequest: 0,
    displayedWeek: snapshot && firstDay !== planningWeekStart(snapshot.data.plan.week) ? (firstDay ?? '') : '',
    loadedAt: snapshot?.readAt ?? 0,
    remembered: Boolean(snapshot),
    rereadAfterWrites: false,
    queue: Promise.resolve(),
    mounted: true,
    latestData: snapshot?.data,
    miniOpen: false,
    inBackground: background,
    missedRead: false,
  };
}

export interface PlusDataOptions {
  actions: PlusActions;
  language: Language;
  describeError: (failure: unknown) => string;
  snapshot?: PlusSnapshot;
  background: boolean;
  refreshRevision?: number;
  onReady?: (plan?: PlanState) => void;
  onSnapshot?: (snapshot?: PlusSnapshot) => void;
}

/**
 * What the server confirmed, from reads and writes, with pending drags drawn on top of it; the reads that keep it
 * current and the one write queue. Reads never wait for writes or disable controls.
 */
export function usePlusData(options: PlusDataOptions) {
  const { actions, language, describeError, snapshot } = options;
  const say = useCallback(
    (failure: unknown) => failureText(failure, language, describeError),
    [language, describeError],
  );
  const [confirmed, setConfirmed] = useState<PlusData | undefined>(snapshot?.data);
  const ledgerRef = useRef(newLedger(snapshot, options.background));
  useLayoutEffect(() => {
    ledgerRef.current.latestData = confirmed;
  }, [confirmed]);
  useEffect(() => {
    const ledger = ledgerRef.current;
    ledger.mounted = true;
    return () => {
      ledger.mounted = false;
    };
  }, []);
  const [pending, setPending] = useState<readonly PendingChange[]>([]);
  const data = useMemo(
    () => confirmed && pending.reduce((shown, change) => change.predict?.(shown) ?? shown, confirmed),
    [confirmed, pending],
  );
  const pendingCards = useMemo(() => new Set(pending.flatMap((change) => change.pending)), [pending]);
  const [said, setSaid] = useState('');
  // What the last full read and the last timer read failed with, apart: a read that succeeds takes back only what reads
  // said, never what a write said was not saved, although both can have the same words.
  const [readError, setReadError] = useState('');
  const [timerError, setTimerError] = useState('');
  const [weekError, setWeekError] = useState('');
  const setError = useCallback((next: string) => {
    setSaid(next);
    setWeekError('');
    setReadError('');
    setTimerError('');
  }, []);
  // Confirmed completions stay visible but disabled until a re-read shows the result.
  const [completing, setCompleting] = useState<ReadonlySet<string>>(new Set());
  const sinks = { setConfirmed, setError, setReadError, setTimerError, setWeekError, setCompleting, say };
  const reads = useReads(ledgerRef, { ...sinks, actions, onReady: options.onReady, stale: Boolean(snapshot) });
  const writes = useWriteQueue(ledgerRef, { ...sinks, setPending, language, revalidate: reads.revalidate });
  // A confirmed planning write on Saturday also changes next week's choices, which only ReadPlan lists.
  const planActions = useMemo<PlusActions>(
    () => ({
      ...actions,
      async updateTask(task, update) {
        const saved = await actions.updateTask(task, update);
        setConfirmed((current) => current && withNextWeek(current, update, saved));
        return saved;
      },
    }),
    [actions],
  );
  const onSnapshot = options.onSnapshot;
  useEffect(() => {
    onSnapshot?.(confirmed && { data: confirmed, readAt: ledgerRef.current.loadedAt });
  }, [confirmed, onSnapshot]);
  return {
    ledgerRef,
    confirmed,
    data,
    pendingCards,
    error: said || weekError || readError || timerError,
    setError,
    completing,
    setCompleting,
    planActions,
    ...reads,
    ...writes,
    busy: writes.waiting > 0 || reads.stale,
  };
}

/** The setters and copy a group of reads or writes reports through. */
interface Sinks {
  setConfirmed: Setter<PlusData | undefined>;
  /** A write can replace the current message. A successful week read clears only a week error. */
  setError: (message: string) => void;
  setReadError: Setter<string>;
  setWeekError: Setter<string>;
  setTimerError: Setter<string>;
  setCompleting: Setter<ReadonlySet<string>>;
  /** What the page says of a failure. */
  say: (failure: unknown) => string;
}

/** Full reads, timer reads and week reads, and whether one runs. */
function useReads(
  ledgerRef: RefObject<Ledger>,
  sinks: Sinks & { actions: PlusActions; onReady: PlusDataOptions['onReady']; stale: boolean },
) {
  const { actions, onReady, setConfirmed, setWeekError, setReadError, setTimerError, setCompleting, say } = sinks;
  // Shown data that needs a complete read before it is written: a remembered snapshot, which may predate a
  // completion or midnight.
  const [stale, setStale] = useState(sinks.stale);
  const [weekLoading, setWeekLoading] = useState(false);
  const [reading, setReading] = useState(0);
  const load = useCallback(async (): Promise<boolean> => {
    const request = ++ledgerRef.current.weekRequest;
    const read = ++ledgerRef.current.reads.started;
    const settled = ledgerRef.current.writes.settled;
    try {
      const next = await actions.load(ledgerRef.current.displayedWeek || undefined);
      // A write confirmed during the read may be missing from it.
      if (settled !== ledgerRef.current.writes.settled) return false;
      if (read < ledgerRef.current.reads.shown) return true;
      ledgerRef.current.reads.shown = read;
      ledgerRef.current.loadedAt = Date.now();
      ledgerRef.current.remembered = false;
      // A week shown since this read started stays, with the tasks its read named.
      setConfirmed((current) =>
        current && request !== ledgerRef.current.weekRequest
          ? withWeek(next, {
              days: current.days,
              tasks: { ...current.focus.tasks, ...next.focus.tasks },
            })
          : next,
      );
      if (request === ledgerRef.current.weekRequest) setWeekError('');
      setStale(false);
      setCompleting(new Set());
      onReady?.(next.plan);
      return true;
    } catch (failure) {
      onReady?.();
      throw failure;
    } finally {
      if (request === ledgerRef.current.weekRequest) setWeekLoading(false);
    }
  }, [actions, onReady, ledgerRef, setConfirmed, setCompleting, setWeekError]);
  const revalidate = useCallback(async () => {
    setReading((count) => count + 1);
    try {
      while (!(await load())) {
        // Read again now, or after the last queued write if any remain.
        if (ledgerRef.current.writes.queued) {
          ledgerRef.current.rereadAfterWrites = true;
          return;
        }
      }
      // It read the timer too.
      setReadError('');
      setTimerError('');
    } catch (failure) {
      // A remembered board only bridges this visit's first read, as with a first load.
      if (ledgerRef.current.remembered) setConfirmed(undefined);
      setReadError(say(failure));
    } finally {
      setReading((count) => count - 1);
    }
  }, [load, say, ledgerRef, setConfirmed, setReadError, setTimerError]);
  const readTimer = useTimerRead(ledgerRef, { actions, setConfirmed, setTimerError, say });
  const changeWeek = useWeekChange(ledgerRef, { actions, setConfirmed, setWeekError, say, setWeekLoading });
  return { stale, setStale, weekLoading, reading, revalidate, readTimer, changeWeek };
}

/** One GetFocusTimer, shown unless a write or a full read started meanwhile. */
function useTimerRead(
  ledgerRef: RefObject<Ledger>,
  {
    actions,
    setConfirmed,
    setTimerError,
    say,
  }: Pick<Sinks, 'setConfirmed' | 'setTimerError' | 'say'> & {
    actions: PlusActions;
  },
) {
  return useCallback(async () => {
    if (!actions.readTimer) return;
    const read = ++ledgerRef.current.timerReads.started;
    const settled = ledgerRef.current.writes.settled;
    const planRead = ledgerRef.current.reads.started;
    try {
      const timer = await actions.readTimer();
      const now = ledgerRef.current;
      if (now.mounted) setTimerError('');
      if (
        now.mounted &&
        read === now.timerReads.started &&
        settled === now.writes.settled &&
        planRead === now.reads.started &&
        !now.writes.queued
      )
        setConfirmed((current) => current && applyConfirmed(current, timer));
    } catch (failure) {
      if (ledgerRef.current.mounted) setTimerError(say(failure));
    } finally {
      ledgerRef.current.timerReads.settled++;
    }
  }, [actions, say, ledgerRef, setConfirmed, setTimerError]);
}

/** Shows another week: its queues replace the shown week's once read; Tasks' current week shows as empty. */
function useWeekChange(
  ledgerRef: RefObject<Ledger>,
  sinks: Pick<Sinks, 'setConfirmed' | 'setWeekError' | 'say'> & {
    actions: PlusActions;
    setWeekLoading: Setter<boolean>;
  },
) {
  const { actions, setConfirmed, setWeekError, say, setWeekLoading } = sinks;
  return function changeWeek(week: string): Promise<void> {
    const request = ++ledgerRef.current.weekRequest;
    const settled = ledgerRef.current.writes.settled;
    const shownWeek = planningWeekStart(ledgerRef.current.latestData?.plan.week ?? week);
    ledgerRef.current.displayedWeek = week === shownWeek ? '' : week;
    setWeekLoading(true);
    return actions.loadDays(week).then(
      (range) => {
        if (ledgerRef.current.weekRequest !== request) return;
        // A write confirmed during the read may be missing from these queues.
        if (settled !== ledgerRef.current.writes.settled) return changeWeek(week);
        setConfirmed((current) => current && withWeek(current, range));
        setWeekError('');
        setWeekLoading(false);
      },
      (failure) => {
        if (ledgerRef.current.weekRequest !== request) return;
        setWeekError(say(failure));
        setWeekLoading(false);
      },
    );
  };
}

/** The write queue: `run`, how many writes wait, whether the last one failed, and how many were confirmed. */
function useWriteQueue(
  ledgerRef: RefObject<Ledger>,
  sinks: Sinks & {
    setPending: Setter<readonly PendingChange[]>;
    language: Language;
    revalidate: () => Promise<void>;
  },
) {
  const { setConfirmed, setError, setPending, language, say, revalidate } = sinks;
  // Confirm-first writes queued or running; they disable write controls.
  const [waiting, setWaiting] = useState(0);
  // The last write failed, rather than a read: the mini timer says so until the next write.
  const [writeFailed, setWriteFailed] = useState(false);
  // Confirmed writes so far; Focus reads the other days it shows again after each.
  const [written, setWritten] = useState(0);
  const run = useCallback<QueuedRun>(
    (operation, change, quiet = false) => {
      const text = words(language);
      const epoch = ledgerRef.current.writes.epoch;
      ledgerRef.current.writes.queued++;
      if (change) setPending((list) => [...list, change]);
      else setWaiting((count) => count + 1);
      const clearError = () => {
        setError('');
        setWriteFailed(false);
      };
      // A quiet retry leaves the error it retries until it succeeds.
      if (!quiet) clearError();
      /** Applies a confirmed write; answers whether a re-read should follow. */
      const confirm = (result: Confirmed) => {
        const latest = ledgerRef.current.latestData;
        ledgerRef.current.latestData = latest && applyConfirmed(latest, result);
        setConfirmed((current) => current && applyConfirmed(current, result));
        setWritten((count) => count + 1);
        if (quiet) clearError();
        return rereadsAfter(result);
      };
      /** Drops the writes queued behind a failed one and says what was not saved. */
      const fail = (failure: unknown) => {
        ledgerRef.current.writes.epoch++;
        setPending([]);
        // Every write queued behind this one is dropped by the epoch check.
        const dropped = ledgerRef.current.writes.queued - 1;
        if (quiet) return;
        setWriteFailed(true);
        setError(
          [change && text.restored, say(failure), dropped > 0 && `${text.notSent} ${dropped}`]
            .filter(Boolean)
            .join(' '),
        );
      };
      const write = ledgerRef.current.queue.then(async () => {
        let reread = false;
        try {
          // An earlier failure rolled back the changes this write was based on.
          if (epoch !== ledgerRef.current.writes.epoch) return false;
          reread = confirm(await operation());
          return true;
        } catch (failure) {
          fail(failure);
          // Another window may have changed the timer, queue or task. Show its current state.
          reread = true;
          return false;
        } finally {
          if (change) setPending((list) => list.filter((item) => item !== change));
          else setWaiting((count) => count - 1);
          settle(ledgerRef, reread, revalidate);
        }
      });
      ledgerRef.current.queue = write;
      return write;
    },
    [language, ledgerRef, revalidate, say, setConfirmed, setError, setPending],
  );
  return { run, waiting, writeFailed, written };
}

/** A write settled: once the last queued one has, the re-read any of them asked for runs. */
function settle(ledgerRef: RefObject<Ledger>, reread: boolean, revalidate: () => Promise<void>) {
  ledgerRef.current.writes.queued--;
  ledgerRef.current.writes.settled++;
  if (reread) ledgerRef.current.rereadAfterWrites = true;
  if (ledgerRef.current.rereadAfterWrites && !ledgerRef.current.writes.queued) {
    ledgerRef.current.rereadAfterWrites = false;
    void revalidate();
  }
}

/** What the reads that refresh the App on their own need. */
export interface ReadTriggers {
  ledgerRef: RefObject<Ledger>;
  confirmed: PlusData | undefined;
  actions: PlusActions;
  background: boolean;
  refreshRevision?: number;
  mini: MiniWindow | undefined;
  reading: number;
  setStale: Setter<boolean>;
  setError: (message: string) => void;
  revalidate: () => Promise<void>;
  readTimer: () => Promise<void>;
}

/**
 * The reads that run on their own: when Plan or Focus shows again, after a write elsewhere, when the page shows
 * again after a while, and the timer's on an interval and on focus. In the background, full reads wait: one runs
 * when Plan or Focus shows again, if a read was missed or the data has aged. A missed read means a task write
 * elsewhere, so writes wait for that read.
 */
export function useReadTriggers(triggers: ReadTriggers) {
  const { ledgerRef, background, refreshRevision, mini, setStale, setError, revalidate, readTimer } = triggers;
  useEffect(() => {
    if (background === ledgerRef.current.inBackground) return;
    ledgerRef.current.inBackground = background;
    if (background) return;
    if (ledgerRef.current.missedRead) setStale(true);
    if (ledgerRef.current.missedRead || Date.now() - ledgerRef.current.loadedAt >= REREAD_AFTER_MS) {
      ledgerRef.current.missedRead = false;
      void revalidate();
    }
  }, [background, revalidate, ledgerRef, setStale]);
  useEffect(() => {
    const ledger = ledgerRef.current;
    // Shown, mounted behind another page with nothing read yet (the host found a session there), or with the mini
    // timer open, whose Complete needs the task's current etag: a full read now.
    if (!ledger.inBackground || !ledger.latestData || ledger.miniOpen) {
      void revalidate();
      return;
    }
    // Otherwise the full read waits, but the timer is read now: completing or deleting the step elsewhere ends
    // its session, which the away watch and the session the host keeps must not outlive.
    ledgerRef.current.missedRead = true;
    if (ledger.writes.queued) ledgerRef.current.rereadAfterWrites = true;
    else void readTimer();
  }, [revalidate, readTimer, refreshRevision, ledgerRef]);
  useEffect(() => {
    ledgerRef.current.miniOpen = Boolean(mini);
  }, [mini, ledgerRef]);
  useEffect(() => {
    const visible = () => {
      if (
        document.visibilityState === 'visible' &&
        !ledgerRef.current.inBackground &&
        Date.now() - ledgerRef.current.loadedAt >= REREAD_AFTER_MS
      ) {
        setError('');
        void revalidate();
      }
    };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [revalidate, ledgerRef, setError]);
  useTimerRefresh(triggers);
}

/**
 * The timer is read every minute and when a window takes focus, while the page or the mini timer shows; past
 * midnight in the account's time zone, the whole App is read again.
 */
function useTimerRefresh({ ledgerRef, confirmed, actions, mini, reading, revalidate, readTimer }: ReadTriggers) {
  const timezone = confirmed?.plan.timezone;
  const today = confirmed?.plan.today;
  const loaded = Boolean(confirmed);
  useEffect(() => {
    if (!loaded || timezone === undefined || !actions.readTimer) return;
    // The mini timer floats in view while the main window is often hidden.
    const visible = () => document.visibilityState === 'visible' || mini?.window.document.visibilityState === 'visible';
    const refreshTimer = async () => {
      const { timerReads, writes } = ledgerRef.current;
      if (timerReads.started !== timerReads.settled || reading || writes.queued || !visible()) return;
      if (localDate(new Date().toISOString(), timezone) !== today) {
        await revalidate();
        return;
      }
      await readTimer();
    };
    const onFocus = () => void refreshTimer();
    const interval = window.setInterval(onFocus, REREAD_AFTER_MS);
    window.addEventListener('focus', onFocus);
    mini?.window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      mini?.window.removeEventListener('focus', onFocus);
    };
  }, [actions, loaded, timezone, today, mini, readTimer, reading, revalidate, ledgerRef]);
}

/**
 * A running pomodoro finishes a second after its time is up, unless a write waits or a failed one shows its error: a
 * refused Finish is not sent over and over. A read that failed does not hold it back.
 */
export function usePomodoroFinish({
  confirmed,
  actions,
  busy,
  failed,
  run,
}: {
  confirmed: PlusData | undefined;
  actions: PlusActions;
  busy: boolean;
  /** The last write failed and its error shows. */
  failed: boolean;
  run: QueuedRun;
}) {
  const focus = confirmed?.focus;
  const timer = focus?.timer;
  useEffect(() => {
    if (!focus || !timer || timer.status !== 'running' || timer.mode !== 'pomodoro' || !timer.targetSeconds) return;
    if (busy || failed) return;
    const remaining = timer.targetSeconds - elapsed(focus);
    const timeout = window.setTimeout(
      () => {
        void run(() => actions.timer('finish', timer.taskId, focus));
      },
      Math.max(0, remaining) * 1000 + 1000,
    );
    return () => clearTimeout(timeout);
  }, [actions, focus, timer, busy, failed, run]);
}
