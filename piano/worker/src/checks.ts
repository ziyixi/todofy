/** What the handlers check of a piece and its notes (api.ts, notes.ts). */
import type { Spot } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { badRequest } from '@ziyixi/worker-kit/request';
import { CLOCK_AHEAD_MS, COORDINATE_MAX, PAGE_MAX } from './limits.ts';

/** What a page may call a piece, a passage, a line and itself. */
export const ID = /^[a-z0-9-]{8,40}$/;

export function idOf(id: string, what: string): string {
  if (!ID.test(id)) badRequest(`${what} is not valid`);
  return id;
}

/** Words without the space around them. */
export function wordsOf(value: string, what: string, bounds: { least: number; most: number }): string {
  const words = value.trim();
  between(words.length, bounds.least, bounds.most, `the length of ${what}`);
  return words;
}

export function between(value: number, least: number, most: number, what: string): number {
  if (value < least || value > most) badRequest(`${what} is not from ${String(least)} to ${String(most)}`);
  return value;
}

/** A number whose 0 stands for the usual one. */
export const orUsual = (value: number, { least, most }: { least: number; most: number }, what: string): number =>
  value === 0 ? 0 : between(value, least, most, what);

export function atMost(list: readonly unknown[], most: number, what: string): void {
  if (list.length > most) badRequest(`${what} are too many for one call`);
}

export const pageOf = (page: number): number => between(page, 1, PAGE_MAX, 'page');
export const coordinateOf = (value: number): number => between(value, -COORDINATE_MAX, COORDINATE_MAX, 'a coordinate');

export function spotOf(spot: Spot | undefined, what: string): { page: number; x: number; y: number } {
  if (spot === undefined) badRequest(`${what} is missing`);
  return { page: pageOf(spot.page), x: coordinateOf(spot.x), y: coordinateOf(spot.y) };
}

/**
 * When a device says it did something; null for never. A clock that is a little ahead is believed, or a page that syncs at
 * once would lose what it just did; a time further ahead is none, or nobody could do anything later for as long.
 */
export function timeOf(time: Timestamp | undefined, now: number): number | null {
  const ms = time === undefined ? Infinity : timestampMs(time);
  return ms > now + CLOCK_AHEAD_MS ? null : ms;
}

/** Whether `sent` was before `kept`; never is before any time. */
export const before = (sent: number | null, kept: number | null): boolean => (sent ?? -Infinity) < (kept ?? -Infinity);
