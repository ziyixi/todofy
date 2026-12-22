/** Amounts, days and times as the console prints them. Days are UTC days (the records' own); times are the browser's. */
import { clock, monthDay } from '@ziyixi/ui-charts';
import { timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const GB = 1e9;

export const num = (value: number): string => value.toLocaleString('en-US', { maximumFractionDigits: 0 });

function trimmed(value: number): string {
  let digits = 2;
  if (value >= 100) digits = 0;
  else if (value >= 10) digits = 1;
  return value.toLocaleString('en-US', { maximumFractionDigits: digits });
}

/** Bytes in decimal units, as the quota counts them. */
export function bytes(value: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let step = 0;
  let left = value;
  while (left >= 1000 && step < units.length - 1) {
    left /= 1000;
    step += 1;
  }
  return `${step === 0 ? num(left) : trimmed(left)} ${units[step] ?? ''}`;
}

/** Dropbox sells its space by 1024s and calls the result TB. */
export const dropboxTb = (value: number): string => (value / 2 ** 40).toFixed(2);

export const percent = (fraction: number): string => {
  const value = fraction * 100;
  return value > 0 && value < 1 ? '不到 1%' : `${Math.round(value)}%`;
};

/** Milliseconds of a wire time; 0 when it is absent. */
export const ms = (time: Timestamp | undefined): number => (time === undefined ? 0 : timestampMs(time));

const isToday = (time: number, now: number): boolean => new Date(time).toDateString() === new Date(now).toDateString();

/** 今天 12:30, or 12/21 12:30; — for no time. */
export function when(time: number, now: number): string {
  if (time === 0) return '—';
  return `${isToday(time, now) ? '今天' : monthDay(time)} ${clock(time)}`;
}

/** 12:30 today, else as above: how old what the page shows is. */
export const asOf = (time: number, now: number): string => (isToday(time, now) ? clock(time) : when(time, now));

export function ago(time: number, now: number): string {
  const minutes = Math.round((now - time) / MINUTE);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} 小时前`;
  return `${Math.round(minutes / (24 * 60))} 天前`;
}

export function duration(from: number, to: number): string {
  const minutes = Math.round((to - from) / MINUTE);
  if (minutes < 1) return '不到 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** The UTC day of a time, YYYY-MM-DD. */
export const utcDay = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** `count` UTC days up to today, the oldest first. */
export const utcDays = (now: number, count: number): string[] =>
  Array.from({ length: count }, (_, index) => utcDay(now - (count - 1 - index) * DAY));

/** 2026-12-21 as 12/21. */
export const shortDay = (day: string): string => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;

/** When a UTC day turns on the browser's clock, for the notes under the daily charts. */
export const dayTurns = (now: number): string => clock(Date.parse(`${utcDay(now)}T00:00:00Z`));

/** The hours a UTC day covers on the browser's clock: 9/24 17:00 到 9/25 17:00. */
export function dayHours(day: string): string {
  const start = Date.parse(`${day}T00:00:00Z`);
  return [start, start + DAY].map((time) => `${monthDay(time)} ${clock(time)}`).join(' 到 ');
}

/** A change with its sign: +6.2 GB. */
export const signed = (value: number): string => `${value < 0 ? '−' : '+'}${bytes(Math.abs(value))}`;
