import { expect, test, type Locator } from '@playwright/test';
import { reloadAfterClosing } from './kit';
import { seedGoalsPage } from './goals-fixture';
import { createResource, readTask, jsonBody } from './seed';

/** A Key Result's progress notes as the Tasks API answers them. */
interface WireNotes {
  goal_progress: unknown[];
}
/** A Key Result as the Tasks API answers it, with its milestones. */
interface WireKeyResult {
  completed?: boolean;
  milestones: { completed?: boolean }[];
}

test.use({ serviceWorkers: 'block', viewport: { width: 1487, height: 1058 } });

async function editorGeometry(dialog: Locator) {
  return {
    dialog: await dialog.boundingBox(),
    title: await dialog.getByRole('textbox', { name: 'Title', exact: true }).boundingBox(),
    kind: await dialog.getByRole('button', { name: /^Kind /u }).boundingBox(),
    footer: await dialog.locator('.goal-form-actions').boundingBox(),
    scroll: await dialog.evaluate((element) => element.scrollTop),
  };
}

test('native Goals saves definitions, current focus and evidence notes across reload, then deletes a note', async ({
  page,
  request,
}, testInfo) => {
  const fixture = await seedGoalsPage(request);
  await page.goto(`/#/goals/${fixture.selected.id}`);
  await expect(page.getByRole('heading', { name: fixture.selected.title, exact: true })).toBeVisible();
  for (const objective of fixture.objectives)
    await expect(page.getByRole('tab', { name: objective.title, exact: true })).toBeVisible();
  await expect(page.getByText('每周 4 小时练习', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Steps', exact: true }).click();
  await expect(page.locator('.goal-step')).toHaveCount(3);
  await expect(page.getByText('1 milestone confirmed', { exact: true })).toBeVisible();
  await expect(page.getByText('示例实验的范围已确定，开始准备最小基线。', { exact: true })).toBeVisible();
  // Filled marks are round, not ovals.
  for (const name of ['Reopen milestone 示例实验范围已确定', 'Reopen 准备公开测试样例']) {
    const mark = (await page.getByRole('button', { name, exact: true }).boundingBox())!;
    expect(mark.width, name).toBeCloseTo(mark.height, 1);
  }
  await page.screenshot({
    path: testInfo.outputPath('goals-desktop.png'),
    fullPage: false,
  });

  await page.getByRole('button', { name: 'Edit key result', exact: true }).click();
  const edit = page.getByRole('dialog', {
    name: 'Edit key result',
    exact: true,
  });
  const revisedTitle = 'Synthetic revised technical result';
  await edit.getByRole('textbox', { name: 'Title', exact: true }).fill(revisedTitle);
  await edit
    .getByRole('textbox', { name: 'Notes', exact: true })
    .fill('Synthetic definition saved through the native editor.');
  await edit.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(edit).toHaveCount(0);
  await reloadAfterClosing(page);
  await expect(page.getByRole('heading', { name: revisedTitle, exact: true })).toBeVisible();
  await expect(
    page.getByText('Synthetic definition saved through the native editor.', {
      exact: true,
    }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Adjust focus', exact: true }).click();
  const focus = page.getByRole('dialog', {
    name: 'Adjust current focus',
    exact: true,
  });
  await focus
    .getByRole('textbox', { name: 'Current focus', exact: true })
    .fill('Synthetic focus: publish a reproducible example');
  await focus.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(focus).toHaveCount(0);
  await reloadAfterClosing(page);
  await expect(
    page.getByText('Synthetic focus: publish a reproducible example', {
      exact: true,
    }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Record progress', exact: true }).click();
  const progress = page.getByRole('dialog', {
    name: 'Record progress',
    exact: true,
  });
  const note = 'Synthetic evidence: the baseline reproduces in a fresh environment.';
  await progress.getByRole('textbox', { name: 'Progress note', exact: true }).fill(note);
  await progress
    .getByRole('textbox', { name: 'Evidence link (optional)', exact: true })
    .fill('https://example.org/synthetic-proof');
  await progress.getByRole('button', { name: 'Save progress', exact: true }).click();
  await expect(progress).toHaveCount(0);
  await reloadAfterClosing(page);
  const entry = page.locator('.goal-progress-list > li').filter({ hasText: note });
  await expect(entry).toBeVisible();
  await expect(entry.getByRole('link', { name: 'View evidence', exact: true })).toHaveAttribute(
    'href',
    'https://example.org/synthetic-proof',
  );
  await entry.getByRole('button', { name: /^Delete progress from/u }).click();
  await page
    .getByRole('dialog', { name: 'Delete progress note?', exact: true })
    .getByRole('button', { name: 'Delete note', exact: true })
    .click();
  await expect(entry).toHaveCount(0);
  await reloadAfterClosing(page);
  await expect(entry).toHaveCount(0);
  const notes = await jsonBody<WireNotes>(
    await request.get(`/api/tasks/v1/goalProgress?key_result_id=${fixture.selected.id}`),
  );
  expect(notes.goal_progress).toHaveLength(1);
});

test("a year without goals offers one below its text, the button's icon in line with its words", async ({
  page,
}, testInfo) => {
  await page.goto('/#/goals');
  await page.getByRole('button', { name: 'Next year', exact: true }).click();
  const empty = page.locator('.goals-page .empty-state');
  const button = empty.getByRole('button', { name: 'Add objective', exact: true });
  await expect(button).toBeVisible();
  const [text, box, icon] = [
    (await empty.locator('p').boundingBox())!,
    (await button.boundingBox())!,
    (await button.locator('svg').boundingBox())!,
  ];
  expect(box.y - (text.y + text.height)).toBeGreaterThanOrEqual(12);
  expect(Math.abs(icon.y + icon.height / 2 - (box.y + box.height / 2))).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('goals-empty.png'), fullPage: false });
});

test('completing linked Tasks and Steps persists without confirming the annual result or its milestones', async ({
  page,
  request,
}) => {
  const fixture = await seedGoalsPage(request);
  let goalWrites = 0;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && /\/(keyResults|goalProgress)\//u.test(path)) goalWrites++;
  });
  await page.goto(`/#/goals/${fixture.selected.id}`);
  await page.getByRole('button', { name: 'Steps', exact: true }).click();
  await page
    .getByRole('button', {
      name: `Complete ${fixture.steps[1]!.title}`,
      exact: true,
    })
    .click();
  await expect(
    page.getByRole('button', {
      name: `Reopen ${fixture.steps[1]!.title}`,
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole('button', {
      name: `Complete ${fixture.parent.title}`,
      exact: true,
    })
    .click();
  await expect(
    page.getByRole('button', {
      name: `Reopen ${fixture.parent.title}`,
      exact: true,
    }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole('button', {
      name: `Reopen ${fixture.parent.title}`,
      exact: true,
    }),
  ).toBeVisible();
  const goal = await jsonBody<WireKeyResult>(await request.get(`/api/tasks/v1/keyResults/${fixture.selected.id}`));
  expect(goal.completed ?? false).toBe(false);
  expect(goal.milestones.map((milestone) => milestone.completed ?? false)).toEqual([true, false, false]);
  expect(goalWrites).toBe(0);
  const step = await readTask(request, fixture.steps[1]!.id);
  expect(step.completed).toBe(true);
  const notes = await jsonBody<WireNotes>(
    await request.get(`/api/tasks/v1/goalProgress?key_result_id=${fixture.selected.id}`),
  );
  expect(notes.goal_progress).toHaveLength(1);
  await expect(
    page.getByRole('checkbox', {
      name: 'Result confirmed complete',
      exact: true,
    }),
  ).not.toBeChecked();
});

test('exploration has no metric prompts on a narrow screen and refresh preserves a focused editor draft and geometry', async ({
  page,
  request,
}) => {
  const fixture = await seedGoalsPage(request);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/goals/${fixture.exploration.id}`);
  await expect(page.getByRole('heading', { name: fixture.exploration.title, exact: true })).toBeVisible();
  await expect(page.getByText('Floor', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Ceiling', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Not set', { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('checkbox', {
      name: 'Result confirmed complete',
      exact: true,
    }),
  ).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tasks/v1/goalCatalog**', async (route) => {
    await held;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Refresh Goals', exact: true }).click();
  await page.getByRole('button', { name: 'Edit key result', exact: true }).click();
  const dialog = page.getByRole('dialog', {
    name: 'Edit key result',
    exact: true,
  });
  const title = dialog.getByRole('textbox', { name: 'Title', exact: true });
  const draft = 'Synthetic exploration draft held while refreshing';
  await title.fill(draft);
  await title.evaluate((input: HTMLInputElement) => input.setSelectionRange(10, 15));
  const before = await editorGeometry(dialog);
  const response = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/tasks/v1/goalCatalog');
  release();
  await response;
  await expect(title).toHaveValue(draft);
  await expect(title).toBeFocused();
  expect(await title.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([
    10, 15,
  ]);
  expect(await editorGeometry(dialog)).toEqual(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit key result', exact: true }).click();
  await expect(title).toHaveValue(fixture.exploration.title);
  expect(await editorGeometry(dialog)).toEqual(before);
});

test('an outdated goal keeps local edits and takes a fresh etag for an explicit second save', async ({
  page,
  request,
}) => {
  const { year } = await jsonBody<{ year: number }>(await request.get('/api/tasks/v1/goalCatalog'));
  const objective = await createResource(request, 'objectives', {
    year: year + 2,
    title: 'Synthetic shared objective',
  });
  const goal = await createResource(request, 'keyResults', {
    objective_id: objective.id,
    title: 'Synthetic shared result',
    kind: 'routine',
  });
  await page.goto(`/#/goals/${goal.id}`);
  await page.getByRole('button', { name: 'Edit key result', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit key result' });
  const title = edit.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Local revision');
  const concurrent = await request.patch(
    `/api/tasks/v1/keyResults/${goal.id}?request_id=${crypto.randomUUID()}&etag=${goal.etag}&update_mask=title,notes`,
    {
      headers: { 'x-csrf-token': '1', origin: 'http://127.0.0.1:8798' },
      data: { title: 'Second client', notes: 'Other changes to keep' },
    },
  );
  expect(concurrent.status()).toBe(200);
  const save = edit.getByRole('button', { name: 'Save', exact: true });
  await save.click();
  await expect(edit.getByRole('alert')).toContainText('Save again');
  await expect(title).toHaveValue('Local revision');
  await expect(edit.getByRole('textbox', { name: 'Notes', exact: true })).toHaveValue('Other changes to keep');
  await save.click();
  await expect(edit).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Local revision' })).toBeVisible();
  await reloadAfterClosing(page);
  await expect(page.getByText('Other changes to keep', { exact: true })).toBeVisible();
});

test('a refused change says why on the screen, however far down the page it was made', async ({ page, request }) => {
  const fixture = await seedGoalsPage(request);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/goals/${fixture.selected.id}`);
  const confirmed = page.getByRole('checkbox', { name: 'Result confirmed complete', exact: true });
  await expect(confirmed).toBeVisible();
  await page.route('**/api/tasks/v1/keyResults/*', (route) =>
    route.request().method() === 'GET' ? route.fallback() : route.fulfill({ status: 503, body: '' }),
  );
  await confirmed.evaluate((box) => box.scrollIntoView({ block: 'start' }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
  await confirmed.click();
  await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
});

test('a goal dialog keeps what was typed whatever closes it, and stays to say why a save was refused', async ({
  page,
  request,
}) => {
  // One goal of a later year: these tests share a server, and a year holds at most 20 objectives.
  const { year } = await jsonBody<{ year: number }>(await request.get('/api/tasks/v1/goalCatalog'));
  const objective = await createResource(request, 'objectives', { title: 'Synthetic next direction', year: year + 1 });
  const goal = await createResource(request, 'keyResults', {
    objective_id: objective.id,
    title: 'Synthetic next result',
    kind: 'routine',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/today');
  await page.goto(`/#/goals/${goal.id}`);
  const typed = 'Synthetic note typed before the dialog closed';
  const dialog = page.getByRole('dialog', { name: 'Record progress', exact: true });
  const note = dialog.getByRole('textbox', { name: 'Progress note', exact: true });
  const record = page.getByRole('button', { name: 'Record progress', exact: true });
  await record.click();
  await note.fill(typed);
  const waysOut = [
    () => page.keyboard.press('Escape'),
    () => dialog.getByRole('button', { name: 'Close dialog', exact: true }).click(),
    () => page.mouse.click(195, 20),
    async () => {
      await page.goBack();
      await expect(dialog).toHaveCount(0);
      await page.goForward();
    },
  ];
  for (const leave of waysOut) {
    await leave();
    await expect(dialog).toHaveCount(0);
    await record.click();
    await expect(note).toHaveValue(typed);
  }

  let refuse!: () => void;
  const held = new Promise<void>((resolve) => {
    refuse = resolve;
  });
  await page.route('**/api/tasks/v1/goalProgress**', async (route) => {
    await held;
    await route.fulfill({ status: 503, body: '' });
  });
  await dialog.getByRole('button', { name: 'Save progress', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Saving…', exact: true })).toBeVisible();
  // Twice, since a browser closes a dialog on the second Escape without asking: it shows again at once.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await page.mouse.click(195, 20);
  await expect(dialog).toBeVisible();
  refuse();
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await expect(note).toHaveValue(typed);
});
