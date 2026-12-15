import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { scheduledTime } from './task-schedule';
import {
  DATE_PANEL_SHORTCUTS,
  DATE_PANEL_TIMES,
  DETAILS_PROPERTIES,
  DIALOG,
  GTD_METRICS,
  GTD_METRIC_TITLES,
  NOTICE_MS,
  PLANNING_ROWS,
  STEP_ROWS,
  TASK_MENU_DATES,
  TASK_MENU_ITEMS,
  UNDO_MS,
  ESTIMATE_MINUTES,
  dateTone,
  estimateOptions,
  mailReceivedLabel,
  minutesLabel,
} from './ui-spec';

// tasks/parity/fixtures/ui.json: the screens' facts the Mac app's UiSpecTests reads too (rule TASKS-UI-PARITY).
interface UiFixture {
  notice: { undoSeconds: number; plainSeconds: number };
  dialog: typeof DIALOG;
  taskMenu: { dates: string[]; items: string[] };
  details: { properties: string[]; planning: string[]; step: string[] };
  datePanel: { shortcuts: string[]; times: string[] };
  dateTones: { today: string; cases: { date: string; completed: boolean; row: string; field: string }[] };
  clock: { cases: { datetime: string; zone: string; expect: string }[] };
  minutes: { cases: { minutes: number; expect: string }[] };
  estimate: { options: number[]; cases: { minutes: number; expect: number[] }[] };
  mailReceived: { now: string; zone: string; cases: { received: string; expect: string }[] };
  gtdMetrics: Record<'overview' | 'completion' | 'time', string[]> & { titles: Record<string, string> };
}
const ui = JSON.parse(readFileSync(join(import.meta.dirname, '../../parity/fixtures/ui.json'), 'utf8')) as UiFixture;

it('keeps the notice times, dialog sizes and orders of the shared screens', () => {
  expect(UNDO_MS).toBe(ui.notice.undoSeconds * 1000);
  expect(NOTICE_MS).toBe(ui.notice.plainSeconds * 1000);
  const { about: _about, ...dialog } = ui.dialog as typeof DIALOG & { about?: string };
  expect(DIALOG).toEqual(dialog);
  expect(TASK_MENU_DATES).toEqual(ui.taskMenu.dates);
  expect(TASK_MENU_ITEMS).toEqual(ui.taskMenu.items);
  expect(DETAILS_PROPERTIES).toEqual(ui.details.properties);
  expect(PLANNING_ROWS).toEqual(ui.details.planning);
  expect(STEP_ROWS).toEqual(ui.details.step);
  expect(DATE_PANEL_SHORTCUTS).toEqual(ui.datePanel.shortcuts);
  expect(DATE_PANEL_TIMES).toEqual(ui.datePanel.times);
});

it('draws the dialogs at the shared sizes', () => {
  const css = readFileSync(join(import.meta.dirname, 'components/task-dialog.css'), 'utf8');
  const { task, step, margin } = ui.dialog;
  expect(css).toContain(`width: min(${task.width}px, calc(100vw - ${margin.x}px))`);
  expect(css).toContain(`height: min(${task.height}px, calc(100dvh - ${margin.y}px))`);
  expect(css).toContain(`width: min(${step.width}px, calc(100vw - ${margin.x}px))`);
  expect(css).toContain(`max-height: min(${step.height}px, calc(100dvh - ${margin.y}px))`);
});

it('colours dates and writes times as the fixture says', () => {
  const { today, cases } = ui.dateTones;
  for (const item of cases) {
    expect(dateTone(item.date, today, 'row', item.completed), `row ${item.date}`).toBe(item.row);
    expect(dateTone(item.date, today, 'field', item.completed), `field ${item.date}`).toBe(item.field);
  }
  for (const item of ui.clock.cases) {
    expect(scheduledTime(item.datetime, item.zone), item.datetime).toBe(item.expect);
  }
  for (const item of ui.minutes.cases) expect(minutesLabel(item.minutes), String(item.minutes)).toBe(item.expect);
});

it('offers the shared estimate list', () => {
  expect(ESTIMATE_MINUTES).toEqual(ui.estimate.options);
  for (const item of ui.estimate.cases) {
    expect(estimateOptions(item.minutes), String(item.minutes)).toEqual(item.expect);
  }
});

it('writes when a mail came as the fixture says', () => {
  const { now, zone, cases } = ui.mailReceived;
  for (const item of cases) {
    const seconds = Date.parse(item.received) / 1000;
    expect(mailReceivedLabel(seconds, new Date(now), zone), item.received).toBe(item.expect);
  }
});

it('lists the GTD metric strips as the fixture says', () => {
  const { titles, overview, completion, time } = ui.gtdMetrics;
  expect(GTD_METRICS).toEqual({ overview, completion, time });
  expect(GTD_METRIC_TITLES).toEqual(titles);
});
