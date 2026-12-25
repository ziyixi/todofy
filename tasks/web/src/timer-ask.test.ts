import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  askQuestion,
  asks,
  canKeep,
  choices,
  clockMinutes,
  loggedSeconds,
  recordedSeconds,
} from '@ziyixi/planning-ui/timer-ask';

// "Still going?" as tasks/parity/fixtures/timer-ask.json says it, which the Mac app's tests run too.
type Seconds = number | null;
interface TimerAskFixture {
  asks: { name: string; askAfterSeconds: Seconds; counted: number; asks: boolean; canKeep: boolean }[];
  choices: { name: string; suggestedSeconds: number; counted: number; minutes: number[] }[];
  recorded: { name: string; minutes: number; counted: number; seconds: number }[];
  logged: { name: string; askAfterSeconds: Seconds; suggestedSeconds: Seconds; counted: number; seconds: number }[];
  clock: { name: string; seconds: number; clockSeconds: Seconds; minutes: number | null }[];
  since: {
    timeZone: string;
    today: string;
    cases: { name: string; start: string; day: string; en: string; zh: string }[];
  };
}
const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../parity/fixtures/timer-ask.json'), 'utf8'),
) as TimerAskFixture;

/** The session's times as api.ts reads them: absent, not null, when Tasks does not say them. */
const times = (askAfterSeconds: Seconds, suggestedSeconds: Seconds = null) => ({
  ...(askAfterSeconds === null ? {} : { askAfterSeconds }),
  ...(suggestedSeconds === null ? {} : { suggestedSeconds }),
});

it.each(fixture.asks)('asks: $name', ({ askAfterSeconds, counted, asks: want, canKeep: keep }) => {
  expect(asks(times(askAfterSeconds), counted)).toBe(want);
  expect(canKeep(times(askAfterSeconds), counted)).toBe(keep);
});

it.each(fixture.choices)('choices: $name', ({ suggestedSeconds, counted, minutes }) => {
  expect(choices(suggestedSeconds, counted)).toEqual(minutes);
});

it.each(fixture.recorded)('recorded: $name', ({ minutes, counted, seconds }) => {
  expect(recordedSeconds(minutes, counted)).toBe(seconds);
});

it.each(fixture.logged)('logged: $name', ({ askAfterSeconds, suggestedSeconds, counted, seconds }) => {
  expect(loggedSeconds(times(askAfterSeconds, suggestedSeconds), counted)).toBe(seconds);
});

it.each(fixture.clock)('clock: $name', ({ seconds, clockSeconds, minutes }) => {
  expect(clockMinutes({ seconds, ...(clockSeconds === null ? {} : { clockSeconds }) }) ?? null).toBe(minutes);
});

it.each(fixture.since.cases)('since: $name', ({ start, day, en, zh }) => {
  const { timeZone, today } = fixture.since;
  expect(askQuestion({ startedAt: start, day }, today, timeZone, 'en')).toBe(en);
  expect(askQuestion({ startedAt: start, day }, today, timeZone, 'zh')).toBe(zh);
});
