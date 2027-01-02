import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { addRecord, stubPlanning, tasksToday } from './planning-stub';
import { compareSurface, readSurface, type SurfaceScene } from './surfaces';
import { seedGoals, seedSurfaceMail, seedTasks } from './surfaces-seed';

/**
 * The shared surface spec (tasks/parity/fixtures/surfaces.json, rule TASKS-UI-PARITY): each surface with a scene is
 * opened here over the same synthetic data the Mac app's preview pictures (tasks/mac/scripts/preview.py, seeded by
 * surfaces-seed.ts) and measured as the Mac measures its own (tasks/parity/check_surfaces.py --reports): its size,
 * title, fields and buttons. A scene the spec lists that no test here opens fails, so a new scene is pictured in both
 * clients.
 */
interface Spec {
  tolerance: number;
  surfaces: { id: string; scene?: SurfaceScene }[];
}

const SPEC = JSON.parse(
  readFileSync(new URL('../../../parity/fixtures/surfaces.json', import.meta.url), 'utf8'),
) as Spec;
// Bazel keeps a test's undeclared outputs; SURFACES_OUT does the same for a run outside Bazel.
const OUT = process.env.TEST_UNDECLARED_OUTPUTS_DIR ?? process.env.SURFACES_OUT;
const SCENES = new Map(SPEC.surfaces.flatMap(({ id, scene }) => (scene ? [[id, scene] as const] : [])));
const seen = new Set<string>();

test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
test.describe.configure({ mode: 'serial' });

/** Measures each surface as it opens, writes its report and picture, and keeps what differs from its scene. */
function measurer(page: Page, testInfo: TestInfo) {
  const problems: string[] = [];
  const measure = async (id: string, surface: Locator) => {
    await surface.waitFor();
    // Base UI places a popup after it appears and the dialog fits its content after its data arrives.
    await expect.poll(async () => (await surface.boundingBox())?.height, { intervals: [200, 200, 400] }).toBeTruthy();
    await page.waitForTimeout(400);
    const report = await readSurface(surface);
    const json = JSON.stringify({ id, ...report }, null, 1);
    const picture = await page.screenshot();
    await testInfo.attach(`${id}.surface.json`, { body: json, contentType: 'application/json' });
    await testInfo.attach(`${id}.png`, { body: picture, contentType: 'image/png' });
    if (OUT) {
      writeFileSync(join(OUT, `${id}.surface.json`), json);
      writeFileSync(join(OUT, `${id}.png`), picture);
    }
    const scene = SCENES.get(id);
    if (scene) problems.push(...compareSurface(id, scene, report, SPEC.tolerance));
    seen.add(id);
  };
  return { measure, problems };
}

test('a task: its details, their More menu and pickers, its menu and deleting it', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(120_000);
  const { measure, problems } = measurer(page, testInfo);
  const { work, review, step } = await seedTasks(request);
  await seedGoals(request);

  await page.goto(`/?task=${review.id}#/project/${work.id}`);
  const details = page.getByRole('dialog', { name: 'Task details', exact: true });
  await measure('task.details', details);
  await details.getByRole('button', { name: 'More actions', exact: true }).click();
  await measure('details.more', page.getByRole('menu').first());
  await page.keyboard.press('Escape');
  await details.getByRole('button', { name: /^Date/u }).first().click();
  await measure('date.panel', page.getByRole('dialog', { name: 'Date picker', exact: true }));
  await page.keyboard.press('Escape');
  await details.getByRole('button', { name: 'Edit labels', exact: true }).click();
  await measure('label.picker', page.getByRole('dialog', { name: 'Label picker', exact: true }));
  await page.keyboard.press('Escape');
  await details.getByRole('button', { name: 'Associated goal', exact: true }).click();
  const goals = page.getByRole('dialog', { name: 'Goal picker', exact: true });
  await expect(goals.getByText('Lights out before midnight')).toBeVisible();
  await measure('goal.picker', goals);
  await page.keyboard.press('Escape');

  await page.goto(`/?task=${step.id}#/project/${work.id}`);
  await measure('step.details', page.getByRole('dialog', { name: 'Step details', exact: true }));

  await page.goto('/#/today');
  await page.getByRole('button', { name: 'Add task', exact: true }).first().click();
  await measure('new.task', page.getByRole('dialog', { name: 'Add task', exact: true }));
  await page.keyboard.press('Escape');

  await page.goto(`/#/project/${work.id}`);
  await page.getByText('Draft the quarterly review', { exact: true }).first().click({ button: 'right' });
  const menu = page.getByRole('menu').first();
  await measure('task.menu', menu);
  await menu.getByRole('menuitem', { name: /^Delete/u }).click();
  await measure('confirm.delete-task', page.getByRole('dialog', { name: 'Delete task?', exact: true }));
  await page.keyboard.press('Escape');

  // A list's Display options, and deleting two selected tasks.
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  await measure('view.display', page.getByRole('menu').first());
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Select tasks', exact: true }).click();
  await page.getByText('Draft the quarterly review', { exact: true }).first().click();
  await page.getByText('Prepare slides for the Monday sync', { exact: true }).first().click();
  await page
    .getByRole('toolbar', { name: 'Selected tasks', exact: true })
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  await measure('confirm.delete-tasks', page.getByRole('dialog', { name: 'Delete 2 tasks?', exact: true }));
  await page.keyboard.press('Escape');

  // A project's menu in the sidebar, and its editor.
  await page.getByRole('complementary').getByRole('link', { name: 'Work', exact: true }).click({ button: 'right' });
  const actions = page.getByRole('menu', { name: 'Actions for Work', exact: true });
  await measure('catalog.menu', actions);
  await actions.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Edit project', exact: true });
  await measure('catalog.editor', editor);
  await editor.getByRole('button', { name: 'Delete', exact: true }).click();
  await measure('confirm.delete-catalog', page.getByRole('dialog', { name: 'Delete this project?', exact: true }));
  expect(problems).toEqual([]);
});

test('Goals: its More menu, a key result editor, its focus, recording progress and deleting a note', async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const { measure, problems } = measurer(page, testInfo);
  await page.goto('/#/goals');
  await expect(page.getByText('Ship the Mac app people enjoy using').first()).toBeVisible();
  await page.getByRole('button', { name: 'Manage goals', exact: true }).click();
  const menu = page.getByRole('menu').first();
  await measure('goals.menu', menu);
  await menu.getByRole('menuitem', { name: 'Edit key result', exact: true }).click();
  await measure('goal.editor', page.getByRole('dialog', { name: 'Edit key result', exact: true }));
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Adjust focus', exact: true }).click();
  await measure('goal.focus', page.getByRole('dialog', { name: 'Adjust current focus', exact: true }));
  await page.keyboard.press('Escape');
  await page
    .getByRole('button', { name: /^Delete progress from/u })
    .first()
    .click();
  await measure('confirm.delete-progress', page.getByRole('dialog', { name: 'Delete progress note?', exact: true }));
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Record progress', exact: true }).click();
  await measure('progress.editor', page.getByRole('dialog', { name: 'Record progress', exact: true }));
  expect(problems).toEqual([]);
});

test("Focus: a step's time records", async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  const { measure, problems } = measurer(page, testInfo);
  // The stand-in's first step under Up next, with 25 minutes added by hand (tasks/mac/scripts/preview.py).
  const today = await tasksToday();
  const outcome = crypto.randomUUID();
  const step = crypto.randomUUID();
  await stubPlanning(page, {
    tasks: [
      { id: outcome, title: 'Draft the quarterly review', area: 'work', stage: 'committed' },
      { id: step, title: "List next quarter's bets", kind: 'step', parent_id: outcome, duration_minutes: 25 },
    ],
    queues: { [today]: [step] },
  });
  await addRecord(step, today, 25);
  await page.goto('/#/focus');
  await page.locator(`.plus-focus-slot[data-task-id="${step}"] .plus-focus-logged`).click();
  await measure('focus.entries', page.getByRole('dialog', { name: /^Time records/u }));
  expect(problems).toEqual([]);
});

test('Plan: when Committed resets next, moved a week on', async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  const { measure, problems } = measurer(page, testInfo);
  await stubPlanning(page, {
    tasks: [{ id: crypto.randomUUID(), title: 'Draft the quarterly review', area: 'work', stage: 'committed' }],
    resetMovedBy: 7,
  });
  await page.goto('/#/plan');
  await page
    .getByRole('region', { name: 'Committed', exact: true })
    .getByRole('button', { name: /^Resets/u })
    .click();
  await measure('plan.reset', page.getByRole('dialog', { name: 'Next weekly reset' }));
  expect(problems).toEqual([]);
});

test('Mail: its categories and deleting a mail', async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  const { measure, problems } = measurer(page, testInfo);
  await seedSurfaceMail();
  await page.goto('/#/mail');
  await expect(page.getByText('Your flight to Seattle is confirmed')).toBeVisible();
  await page.getByRole('button', { name: 'Mail categories', exact: true }).click();
  await measure('mail.categories', page.getByRole('dialog').first());
  await page.keyboard.press('Escape');
  await page
    .getByRole('button', { name: /^Delete mail/u })
    .first()
    .click();
  await measure('confirm.delete-mail', page.getByRole('dialog', { name: 'Delete email?', exact: true }));
  expect(problems).toEqual([]);
});

test('every scene of the spec is pictured here', () => {
  expect(
    [...SCENES.keys()].filter((id) => !seen.has(id)),
    'scenes no test here opens',
  ).toEqual([]);
});
