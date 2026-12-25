// "Still going?" for this window: whether the session asks now, and the one choice every surface shares, around the
// rules in timer-ask.ts.
import { useCallback, useState, useSyncExternalStore } from 'react';
import { elapsed, formattedMinutes } from './domain';
import { localDate } from './mail';
import type { FocusState, Language, PlusData } from './model';
import { askQuestion, asks, canKeep, choices, recordedSeconds } from './timer-ask';

/** How often the counted time is looked at; also how late the question can be after the computer slept. */
export const LOOK_MS = 1000;

/** The question while the session asks, and the owner's answer so far. */
export interface TimerAsk {
  /** "Started 13:46. Still going?" */
  question: string;
  /** How long it may have been, in minutes; the last one, 0, is every whole minute counted. */
  choices: readonly number[];
  /** The chosen one, which every surface of the window shows and a Stop saves. */
  minutes: number;
  choose: (minutes: number) => void;
  /** Still going; absent once the clock reached its 4 hours. */
  keep?: () => void;
}

/** What a Stop saves now, in seconds. */
export function askedSeconds(ask: TimerAsk, focus: FocusState): number {
  return recordedSeconds(ask.minutes, elapsed(focus));
}
/** The same as it is written: "45m", "1h 15m". */
export function askedTime(ask: TimerAsk, focus: FocusState): string {
  return formattedMinutes(askedSeconds(ask, focus) / 60);
}

/** What the question offers now, as one text that only changes when the surfaces must: "keep:45,60,75,0". */
function offer(focus: FocusState | undefined): string {
  const timer = focus?.timer;
  if (!focus || !timer) return '';
  const counted = elapsed(focus);
  if (!asks(timer, counted)) return '';
  return `${canKeep(timer, counted) ? 'keep' : 'ended'}:${choices(timer.suggestedSeconds ?? counted, counted).join()}`;
}

/**
 * Today where the account is, by the clock the seconds are counted with: a page that slept past midnight asks before it
 * reads again, and Tasks' today in its data is still yesterday.
 */
const today = (timezone: string) => localDate(new Date().toISOString(), timezone);

/**
 * The question of the confirmed session, or undefined while there is none. It comes from the counted seconds as time
 * passes, without a read: a timeout on `clock` looks again each second and re-renders the page only when the answer
 * differs, so a computer that slept through the time to ask shows it on waking. `clock` is the mini timer's window
 * while that is open, since the page's own timeouts run late when it is hidden.
 */
export function useTimerAsk(
  data: PlusData | undefined,
  language: Language,
  clock: Window,
  onKeep: () => void,
): TimerAsk | undefined {
  const focus = data?.focus;
  const timer = focus?.timer;
  const waits = timer?.status === 'running' && timer.askAfterSeconds !== undefined;
  const subscribe = useCallback(
    (look: () => void) => {
      if (!waits) return () => {};
      let id = 0;
      const next = () => {
        id = clock.setTimeout(() => {
          look();
          next();
        }, LOOK_MS);
      };
      next();
      return () => clock.clearTimeout(id);
    },
    [clock, waits],
  );
  const offered = useSyncExternalStore(subscribe, () => offer(focus));
  // The choice belongs to one state of the timer: Still going, Resume or another session starts from the suggestion.
  const [chosen, setChosen] = useState<{ etag: string; minutes: number }>();
  if (!data || !timer || !offered) return undefined;
  const [answer, listed = ''] = offered.split(':');
  const options = listed.split(',').map(Number);
  const picked = chosen?.etag === timer.etag && options.includes(chosen.minutes) ? chosen.minutes : options[0]!;
  return {
    question: askQuestion(
      { startedAt: timer.sessionStartedAt ?? timer.startedAt, day: timer.day },
      today(data.plan.timezone),
      data.plan.timezone,
      language,
    ),
    choices: options,
    minutes: picked,
    choose: (minutes) => setChosen({ etag: timer.etag, minutes }),
    ...(answer === 'keep' && { keep: onKeep }),
  };
}
