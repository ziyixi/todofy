import { useEffect, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { duration, elapsed, formattedMinutes } from './domain';
import { words } from './i18n';
import type { FocusState, Language } from './model';

/** Re-renders its component once a second while the session runs: the timer bar and the Focus hero tick alone. */
export function useTick(running: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => tick((value) => value + 1), 1000);
    return () => clearInterval(id);
  }, [running]);
}

/**
 * How full a session's ring is, as the Mac's UiSpec.ringProgress: its share of the pomodoro's `target` seconds, else
 * of the step's estimate in `minutes`, else of an hour, which then starts over.
 */
export function ringProgress(seconds: number, target: number, minutes: number): number {
  const goal = target || minutes * 60;
  return goal > 0 ? Math.min(1, seconds / goal) : (seconds % 3600) / 3600;
}

/** A timer ring's track and arc (the arc never quite empties); its box and stroke width come from the caller. */
export function TimerArcs({ progress }: { progress: number }) {
  return (
    <svg className="plus-ring-arcs" viewBox="0 0 100 100" aria-hidden="true">
      <circle className="plus-focus-ring-track" cx="50" cy="50" r="45" />
      <circle
        className="plus-focus-ring-value"
        cx="50"
        cy="50"
        r="45"
        pathLength={1000}
        strokeDasharray={`${Math.max(2, Math.round(progress * 1000))} 1000`}
      />
    </svg>
  );
}

/**
 * Logged time: saved records' `seconds`, plus a session's time so far when `session` is given (one
 * that counts on this day). It re-renders only itself once per second while the session runs, as
 * `clock` (35:12) when asked, else in whole minutes (35m), inside `label`.
 */
export function LoggedTime({
  seconds,
  session,
  clock = false,
  label,
}: {
  seconds: number;
  session?: FocusState;
  clock?: boolean;
  label: (time: string) => string;
}) {
  const [, tick] = useState(0);
  const running = session?.timer?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => tick((value) => value + 1), 1000);
    return () => clearInterval(id);
  }, [running]);
  const total = seconds + (session ? elapsed(session) : 0);
  return label(clock ? duration(total) : formattedMinutes(Math.floor(total / 60)));
}

/** Marks a card whose change is not yet confirmed, or not yet shown by a re-read. */
export function PendingMark({ language }: { language: Language }) {
  return (
    <LoaderCircle size={12} className="plus-spin plus-pending-mark" role="img" aria-label={words(language).updating} />
  );
}
