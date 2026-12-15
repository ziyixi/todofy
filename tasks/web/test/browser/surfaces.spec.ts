import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { createResource, csrfToken, type SeededResource } from './seed';
import { compareSurface, readSurface, type SurfaceScene } from './surfaces';

/**
 * The shared surface spec (tasks/parity/fixtures/surfaces.json, rule TASKS-UI-PARITY): each surface with a scene is
 * opened here over the same synthetic task the Mac app's preview pictures (tasks/mac/scripts/preview.py) and measured
 * as the Mac measures its own (tasks/parity/check_surfaces.py --reports): its size, title, fields and buttons. A scene
 * the spec lists that this file does not open fails, so a new scene is pictured in both clients.
 */
interface Spec {
  tolerance: number;
  surfaces: { id: string; scene?: SurfaceScene }[];
}

const ORIGIN = 'http://127.0.0.1:8798';
const SPEC = JSON.parse(
  readFileSync(new URL('../../../parity/fixtures/surfaces.json', import.meta.url), 'utf8'),
) as Spec;
// Bazel keeps a test's undeclared outputs; SURFACES_OUT does the same for a run outside Bazel.
const OUT = process.env.TEST_UNDECLARED_OUTPUTS_DIR ?? process.env.SURFACES_OUT;
const SCENES = new Map(SPEC.surfaces.flatMap(({ id, scene }) => (scene ? [[id, scene] as const] : [])));

async function complete(request: APIRequestContext, task: SeededResource) {
  const response = await request.post(`/api/tasks/v1/tasks/${task.id}:complete`, {
    headers: { 'x-csrf-token': await csrfToken(request), origin: ORIGIN },
    data: { request_id: crypto.randomUUID(), etag: task.etag },
  });
  expect(response.ok()).toBe(true);
}

/** The stand-in's "Draft the quarterly review": Work, P2, today, every 3 months, 1h 30m, a label, three steps. */
async function seed(request: APIRequestContext) {
  const today = new Date().toISOString().slice(0, 10);
  const work = await createResource(request, 'projects', { title: 'Work', color: '#4073ff' });
  const label = await createResource(request, 'labels', { title: 'deep work', color: '#808080' });
  const review = await createResource(request, 'tasks', {
    title: 'Draft the quarterly review',
    description: 'Outline, numbers, next steps.',
    project_id: work.id,
    priority: 2,
    due_date: today,
    duration_minutes: 90,
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=3',
    label_ids: [label.id],
  });
  const done = await createResource(request, 'tasks', {
    title: "Pull last quarter's figures",
    parent_id: review.id,
    kind: 'step',
  });
  await complete(request, done);
  const step = await createResource(request, 'tasks', {
    title: 'Write the outline',
    parent_id: review.id,
    kind: 'step',
  });
  await createResource(request, 'tasks', { title: "List next quarter's bets", parent_id: review.id, kind: 'step' });
  return { work, review, step };
}

test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });

test('each pictured dialog, popup and menu matches the shared surface spec', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  const problems: string[] = [];
  const seen = new Set<string>();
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
  const { work, review, step } = await seed(request);

  await page.goto(`/?task=${review.id}#/project/${work.id}`);
  const details = page.getByRole('dialog', { name: 'Task details', exact: true });
  await measure('task.details', details);
  await details.getByRole('button', { name: /^Date/u }).first().click();
  await measure('date.panel', page.getByRole('dialog', { name: 'Date picker', exact: true }));
  await page.keyboard.press('Escape');

  await page.goto(`/?task=${step.id}#/project/${work.id}`);
  await measure('step.details', page.getByRole('dialog', { name: 'Step details', exact: true }));

  await openAdd(page);
  await measure('new.task', page.getByRole('dialog', { name: 'Add task', exact: true }));
  await page.keyboard.press('Escape');

  await page.goto(`/#/project/${work.id}`);
  await page.getByText('Draft the quarterly review', { exact: true }).first().click({ button: 'right' });
  const menu = page.getByRole('menu').first();
  await measure('task.menu', menu);
  await menu.getByRole('menuitem', { name: /^Delete/u }).click();
  await measure('confirm.delete-task', page.getByRole('dialog', { name: 'Delete task?', exact: true }));

  expect(
    [...SCENES.keys()].filter((id) => !seen.has(id)),
    'scenes this test never opens',
  ).toEqual([]);
  expect(problems).toEqual([]);
});

async function openAdd(page: Page) {
  await page.goto('/#/today');
  await page.getByRole('button', { name: 'Add task', exact: true }).first().click();
}
