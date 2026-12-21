import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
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
  type: { rootPx: number; body: number; roles: Record<string, number> };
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
  expect(css).toContain(`width: min(${task.width}px, calc(100dvw - ${margin.x}px))`);
  expect(css).toContain(`height: min(${task.height}px, calc(100dvh - ${margin.y}px))`);
  expect(css).toContain(`width: min(${step.width}px, calc(100dvw - ${margin.x}px))`);
  expect(css).toContain(`max-height: min(${step.height}px, calc(100dvh - ${margin.y}px))`);
});

it('draws each shared text role at its size, and the kit at its own', () => {
  const { rootPx, body, roles } = ui.type;
  const styles = readFileSync(join(import.meta.dirname, 'styles.css'), 'utf8');
  const root = /^:root \{([^}]*)\}/mu.exec(styles)?.[1] ?? '';
  // The root keeps the browser's 16 px: a root font size would scale every rem of the kit away from the Mac kit's.
  expect(rootPx).toBe(16);
  expect(root).not.toMatch(/^\s*font(-size)?:/mu);
  expect(/^body \{[^}]*?font-size: ([\d.]+)px;/mu.exec(styles)?.[1]).toBe(String(body));
  const declared = Object.fromEntries(
    [...root.matchAll(/--type-([\w-]+): ([\d.]+)px;/gu)].map(([, role = '', px]): [string, number] => [
      role,
      Number(px),
    ]),
  );
  const require = createRequire(import.meta.url);
  const tokens = readFileSync(require.resolve('@ziyixi/ui-tokens/tokens.css'), 'utf8');
  const tokenRoot = /^:root \{([^}]*)\}/mu.exec(tokens)?.[1] ?? '';
  const kit = Object.fromEntries(
    [...tokenRoot.matchAll(/--pc-text-(2xs|xs|s|m): ([\d.]+)rem;/gu)].map(([, size = '', rem]): [string, number] => [
      `kit-${size}`,
      Number(rem) * rootPx,
    ]),
  );
  expect({ ...declared, ...kit }).toEqual(roles);
  // Each role is drawn somewhere: Tasks' own stylesheets or the planning pages' (which take the host's page title).
  const sheets = readdirSync(import.meta.dirname, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.css'))
    .map((file) => readFileSync(join(import.meta.dirname, file), 'utf8'));
  sheets.push(readFileSync(require.resolve('@ziyixi/planning-ui/styles.css'), 'utf8'));
  const used = sheets.join('\n');
  for (const role of Object.keys(declared)) expect(used, role).toContain(`var(--type-${role})`);
  // The GTD and Goals pages draw every text in a role, so the Mac pages can match them size for size.
  for (const file of ['gtd.css', 'gtd/gtd-time.css', 'goals.css']) {
    const css = readFileSync(join(import.meta.dirname, file), 'utf8');
    for (const [, size = ''] of css.matchAll(/font-size: ([^;]+);/gu))
      expect(size, file).toMatch(/^(var\(--type-[\w-]+\)|inherit)$/u);
  }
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
