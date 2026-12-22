import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Route } from './routes';
import {
  completedLabel,
  completedMatchesLabel,
  FILTER_EXAMPLES,
  filterMatchesLabel,
  namesDate,
  namesProject,
} from './task-rows';

/** tasks/parity/fixtures/list-rows.json, which the Mac app's ListRowsTests reads too. */
interface ListRowsFixture {
  zone: string;
  today: string;
  rows: { page: string; id: string; project_id: string; due: string; project: boolean; date: boolean }[];
  completed: { time: string; expect: string }[];
  matches: { count: number; expect: string }[];
  filterExamples: string;
  filterMatches: { count: number; more: boolean; expect: string }[];
}
const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../parity/fixtures/list-rows.json'), 'utf8'),
) as ListRowsFixture;

it('leaves out of a row what its list already says', () => {
  for (const row of file.rows) {
    const place = row.page ? { page: row.page as Route['page'], id: row.id } : undefined;
    const said = JSON.stringify(row);
    expect(namesProject(row.project_id, place), said).toBe(row.project);
    expect(namesDate(row.due, file.today, place), said).toBe(row.date);
  }
});

it("says when a completed task was done, in the account's time zone", () => {
  for (const { time, expect: want } of file.completed) {
    const completeTime = { seconds: BigInt(Date.parse(time) / 1000) };
    expect(completedLabel({ completeTime }, file.zone, file.today)).toBe(want);
  }
  expect(completedLabel({}, file.zone, file.today)).toBe('');
});

it('counts the completed matches of a search', () => {
  for (const { count, expect: want } of file.matches) expect(completedMatchesLabel(count)).toBe(want);
});

it('gives filter queries to start from and says how many tasks one has', () => {
  expect(FILTER_EXAMPLES).toBe(file.filterExamples);
  for (const { count, more, expect: want } of file.filterMatches) expect(filterMatchesLabel(count, more)).toBe(want);
});
