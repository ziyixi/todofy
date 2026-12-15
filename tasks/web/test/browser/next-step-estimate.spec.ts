import { expect, test } from '@playwright/test';
import { choose, kitSelect, selectValue } from './kit';
import { readFocus, stubPlanning, tasksToday } from './planning-stub';
import { readTask } from './seed';

test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 1000 } });

for (const execution of ['step', 'standalone', 'quick'] as const) {
  test(`${execution} opens the task details from Focus and Plan, which persist its estimate`, async ({
    page,
    request,
  }) => {
    const today = await tasksToday(),
      id = `estimate-${execution}`,
      title = `Synthetic ${execution} action`;
    const parent = `estimate-parent-${execution}`;
    const state = await stubPlanning(page, {
      tasks: [
        { id: parent, title: 'Synthetic estimate outcome', stage: 'committed' },
        {
          id,
          title,
          kind: execution === 'step' ? 'step' : 'task',
          ...(execution === 'step' ? { parent_id: parent } : { stage: 'committed' }),
          planning_flags: execution === 'step' ? [] : execution === 'quick' ? ['quick'] : ['task'],
          due_date: today,
          due_datetime: `${today}T04:25:00Z`,
          due_timezone: 'Asia/Tokyo',
        },
      ],
      queues: { [today]: [id] },
    });
    const before = await readTask(request, id);
    const writes: { mask: string | null; body: unknown }[] = [];
    page.on('request', (call) => {
      const url = new URL(call.url());
      if (call.method() === 'PATCH' && url.pathname === `/api/tasks/v1/tasks/${id}`)
        writes.push({
          mask: url.searchParams.get('update_mask'),
          body: call.postDataJSON(),
        });
    });
    await page.goto('/#/focus');
    const card = page.locator(`.plus-focus-slot[data-task-id="${id}"]`);
    await expect(
      card.getByRole('button', {
        name: `Complete task: ${title}`,
        exact: true,
      }),
    ).toBeVisible();
    // Focus and Plan open Tasks' own details, as the Mac app does: there is no second editor.
    const details = page.getByRole('dialog', {
      name: execution === 'step' ? 'Step details' : 'Task details',
      exact: true,
    });
    // The estimate is picked from a list (fixtures/ui.json estimate), never typed.
    const duration = kitSelect(details, 'Estimate');
    /** Picks an estimate in the open details, saves and waits for them to close. */
    const save = async (option: string) => {
      await choose(page, duration, option);
      await details.getByRole('button', { name: 'Save changes', exact: true }).click();
      await expect(details).toHaveCount(0);
    };
    await card.getByRole('button', { name: title, exact: true }).click();
    await expect(page.locator('dialog.plus-dialog')).toHaveCount(0);
    await save('1h');
    expect(writes.map((write) => write.body)).toContainEqual(expect.objectContaining({ duration_minutes: 60 }));
    await card.getByRole('button', { name: title, exact: true }).click();
    await expect(selectValue(details, 'Estimate')).toHaveText('1h');
    await details.getByRole('button', { name: 'Close dialog', exact: true }).click();

    await page.getByRole('link', { name: 'Plan', exact: true }).click();
    await page.getByRole('tab', { name: 'Week', exact: true }).click();
    const scheduled = page.locator(
      `.planning-calendar-day[data-date="${today}"] .planning-calendar-step[data-task-id="${id}"]`,
    );
    await expect(scheduled.locator('.planning-calendar-step-meta strong')).toHaveText('13:25');
    await scheduled.getByRole('button', { name: title, exact: true }).click();
    await expect(selectValue(details, 'Estimate')).toHaveText('1h');
    await save('1h 30m');
    await expect(scheduled.locator('.planning-calendar-step-meta strong')).toHaveText('13:25');
    const after = await readTask(request, id);
    expect(after.duration_minutes).toBe(90);
    for (const field of ['kind', 'parent_id', 'planning_flags', 'due_date', 'due_datetime', 'due_timezone'] as const)
      expect(after[field]).toEqual(before[field]);
    const days = (await readFocus(today, today)).days as {
      task_ids?: string[];
    }[];
    expect(days[0]?.task_ids).toEqual([id]);
    expect(state.tasksRequests.filter((call) => call.method === 'DELETE')).toEqual([]);
  });
}
