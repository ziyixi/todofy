/** The archive in the owner's notes: what Newsletter recorded about it, as the inputs of the page's charts. */
import type { ColumnsOptions, MatrixCell, MatrixOptions, RecordGroup } from '@ziyixi/ui-charts';
import type { ArchiveCopy } from '@ziyixi/proto/newsletter/ui/v1/archive_copy_wire';
import type { ArchiveCounts, ArchivedIssue, ArchiveStatus } from '@ziyixi/proto/newsletter/ui/v1/archive_status_wire';
import { archiveError, archiveState, count, editionKind, issueDate, shortDate, time } from './format.ts';

type CellState = MatrixCell['state'];

const LONGEST_MONTH = 31;
/** The months the big chart shows: more would push the rest of the page off the screen. */
export const MONTHS = 12;
const RECENT = 7;

/** From what is fine to what is not: a day with several issues takes the colour of its worst one. */
const CELLS: readonly { readonly state: string; readonly cell: CellState }[] = [
  { state: 'stored', cell: 'ok' },
  { state: 'removed', cell: 'idle' },
  { state: 'outdated', cell: 'warn' },
  { state: 'waiting', cell: 'warn' },
  { state: 'retrying', cell: 'danger' },
];
const badness = (copy: ArchiveCopy | undefined) => CELLS.findIndex(({ state }) => state === copy?.state);

export const issueName = (issue: ArchivedIssue): string => issue.title || '未命名期刊';

/** `已存 14:32`, or why it is not there and when it is tried again. */
export function copyWords(copy: ArchiveCopy | undefined): string {
  const { label } = archiveState(copy?.state);
  if (copy?.state === 'retrying') {
    const again = copy.next_retry_time ? `，${time(copy.next_retry_time, true)} 再试` : '';
    return `${archiveError(copy.error_code) ?? '没有存成'}${again}`;
  }
  return copy?.state === 'stored' && copy.store_time ? `${time(copy.store_time, true)} 存好` : label;
}

/** Every record of one kind, whatever its state. */
export const total = (counts: ArchiveCounts | undefined): number =>
  (counts?.stored_count ?? 0) +
  (counts?.waiting_count ?? 0) +
  (counts?.outdated_count ?? 0) +
  (counts?.retrying_count ?? 0) +
  (counts?.removed_count ?? 0);

/** The newest issue that is in the notes. */
export const lastStored = (issues: readonly ArchivedIssue[]): ArchivedIssue | undefined =>
  issues.find((issue) => issue.copy?.state === 'stored' || issue.copy?.state === 'outdated');

/** The page in one line: the newest issue that is stored, how many there are, and whether any failed or still waits. */
export function archiveFacts(status: ArchiveStatus): { name: string; value: string }[] {
  const { issue_counts: issues, material_counts: materials } = status;
  const last = lastStored(status.issues ?? []);
  const late = (counts: ArchiveCounts | undefined) => (counts?.waiting_count ?? 0) + (counts?.outdated_count ?? 0);
  const failed = (issues?.retrying_count ?? 0) + (materials?.retrying_count ?? 0) + (status.unprepared_count ?? 0);
  const waiting = late(issues) + late(materials);
  return [
    {
      name: '最近存好的一期',
      value: last ? `${issueDate(last.issue_date)}，${time(last.copy?.store_time, true)} 存好` : '还没有',
    },
    { name: '期刊', value: `${count(issues?.stored_count ?? 0)} / ${count(total(issues))} 期已存` },
    { name: '材料', value: `${count(materials?.stored_count ?? 0)} / ${count(total(materials))} 条已存` },
    { name: '没存成', value: failed === 0 ? '没有' : `${count(failed)} 份` },
    { name: '等着存', value: waiting === 0 ? '没有' : `${count(waiting)} 份` },
  ];
}

/** The issues of each day, the newest day first. */
export function issuesByDay(issues: readonly ArchivedIssue[]): Map<string, ArchivedIssue[]> {
  const days = new Map<string, ArchivedIssue[]>();
  for (const issue of issues) {
    const date = issue.issue_date ?? '';
    days.set(date, [...(days.get(date) ?? []), issue]);
  }
  return days;
}

function dayCell(issues: readonly ArchivedIssue[] | undefined): MatrixCell {
  if (issues === undefined) return { state: 'unknown', text: '这天没有期刊' };
  const worst = Math.max(...issues.map((issue) => badness(issue.copy)));
  const text = issues.map((issue) => `${editionKind(issue.kind)}：${archiveState(issue.copy?.state).label}`).join('；');
  return { state: CELLS[worst]?.cell ?? 'warn', text };
}

/** Every day of every month with an issue, the newest month first. */
export function monthsGrid(issues: readonly ArchivedIssue[], open: (day: string) => void): MatrixOptions {
  const days = issuesByDay(issues);
  const months = [...new Set([...days.keys()].map((date) => date.slice(0, 7)))]
    .filter(Boolean)
    .toSorted()
    .toReversed()
    .slice(0, MONTHS);
  const dates = Array.from({ length: LONGEST_MONTH }, (_, index) => String(index + 1).padStart(2, '0'));
  const years = new Set(months.map((each) => each.slice(0, 4)));
  return {
    label: '每天的期刊有没有存到思源',
    at: dates.map((day) => `${Number(day)} 日`),
    rows: months.map((each) => ({
      name: `${Number(each.slice(5))} 月`,
      ...(years.size > 1 ? { group: each.slice(0, 4) } : {}),
      cells: dates.map((day) => dayCell(days.get(`${each}-${day}`))),
    })),
    rowHeight: Math.max(22, Math.min(38, Math.floor(200 / Math.max(1, months.length)))),
    every: 2,
    pick: (row, column) => {
      const date = `${months[row] ?? ''}-${dates[column] ?? ''}`;
      if (days.has(date)) open(date);
    },
  };
}

/** The materials by the day they were first seen: stored, waiting and failed. */
export function materialColumns(status: ArchiveStatus): ColumnsOptions {
  const days = (status.material_days ?? []).toReversed();
  return {
    label: '每天新收的材料存了多少条',
    at: days.map((day) => shortDate(day.date)),
    title: (index) => issueDate(days[index]?.date, true),
    series: [
      { name: '已存', values: days.map((day) => day.stored_count ?? 0), colour: 1 },
      { name: '等着存', values: days.map((day) => day.waiting_count ?? 0), colour: 'warn' },
      { name: '没存成', values: days.map((day) => day.failed_count ?? 0), colour: 'danger' },
    ],
    format: (value) => `${count(value)} 条`,
    height: 235,
  };
}

/** The last few issues, one line each: since when it is in the notes, or why it is not. */
export function recentIssues(issues: readonly ArchivedIssue[], open: (day: string) => void): RecordGroup[] {
  const rows = issues.slice(0, RECENT).map((issue) => ({
    id: issue.edition ?? '',
    time: shortDate(issue.issue_date),
    state: CELLS[badness(issue.copy)]?.cell ?? 'warn',
    name: issue.kind === 'daily' ? issueName(issue) : `${editionKind(issue.kind)}：${issueName(issue)}`,
    figures: [
      issue.copy?.state === 'stored' ? time(issue.copy.store_time, true) : archiveState(issue.copy?.state).label,
    ],
    pick: () => open(issue.issue_date ?? ''),
  }));
  return rows.length === 0 ? [] : [{ title: '新的在前', rows }];
}

/** The materials that could not be stored, one line each: why, and when it is tried again. */
export function failedMaterials(status: ArchiveStatus): RecordGroup[] {
  const rows = (status.failed_materials ?? []).map((material, index) => ({
    id: String(index),
    time: shortDate(material.first_seen_date),
    state: 'danger' as const,
    name: material.title || '未命名材料',
    text: copyWords(material.copy),
  }));
  return rows.length === 0 ? [] : [{ title: '早的在前', rows }];
}

/** How many materials each of the last issues brought along, with one day marked. */
export function issueMaterials(issues: readonly ArchivedIssue[], day: string): ColumnsOptions {
  const daily = issues.some((issue) => issue.issue_date === day && issue.kind === 'daily');
  const shown = issues.filter((issue) => issue.kind === 'daily' || (!daily && issue.issue_date === day));
  const place = Math.max(
    0,
    shown.findIndex((issue) => issue.issue_date === day),
  );
  const start = Math.max(0, Math.min(place - 7, shown.length - 14));
  const near = shown.slice(start, start + 14).toReversed();
  return {
    label: '前后几期各带了多少条材料',
    at: near.map((issue) => shortDate(issue.issue_date)),
    title: (index) => `${issueDate(near[index]?.issue_date, true)}，${editionKind(near[index]?.kind)}`,
    series: [{ name: '材料', values: near.map((issue) => issue.material_count ?? 0) }],
    format: (value) => `${count(value)} 条`,
    selected: near.findIndex((issue) => issue.issue_date === day),
    height: 140,
  };
}
