import { expect, type APIRequestContext } from '@playwright/test';
import { seedMail } from './planning-stub';
import { createResource, csrfToken, type SeededResource } from './seed';

/**
 * The surface scenes' synthetic data, as the Mac app's stand-in API answers it (tasks/mac/scripts/preview.py), so both
 * clients picture each dialog, popup and menu over the same projects, labels, goals and mail.
 */
const ORIGIN = 'http://127.0.0.1:8798';

async function complete(request: APIRequestContext, task: SeededResource) {
  const response = await request.post(`/api/tasks/v1/tasks/${task.id}:complete`, {
    headers: { 'x-csrf-token': await csrfToken(request), origin: ORIGIN },
    data: { request_id: crypto.randomUUID(), etag: task.etag },
  });
  expect(response.ok()).toBe(true);
}

/**
 * The stand-in's "Draft the quarterly review": Work (with its sections Planning and Shipping), P2, today, every 3
 * months, 1h 30m, the label deep work (errand is the other label), three steps of which the first is done.
 */
export async function seedTasks(request: APIRequestContext) {
  const today = new Date().toISOString().slice(0, 10);
  const work = await createResource(request, 'projects', { title: 'Work', color: '#4073ff' });
  for (const title of ['Planning', 'Shipping'])
    await createResource(request, 'sections', { title, project_id: work.id });
  const label = await createResource(request, 'labels', { title: 'deep work', color: '#808080' });
  await createResource(request, 'labels', { title: 'errand', color: '#158fad' });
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
  await createResource(request, 'tasks', {
    title: 'Prepare slides for the Monday sync',
    project_id: work.id,
    priority: 3,
    due_date: today,
    duration_minutes: 45,
    label_ids: [label.id],
  });
  return { work, review, step };
}

/** The stand-in's year: two objectives, five key results; "Ship the Mac app…" with its focus, milestones and notes. */
export async function seedGoals(request: APIRequestContext) {
  const { year } = (await (await request.get('/api/tasks/v1/goalCatalog')).json()) as { year: number };
  const craft = await createResource(request, 'objectives', {
    title: 'Do the best work of my career',
    year,
    sort_order: 1,
  });
  const body = await createResource(request, 'objectives', { title: 'Feel strong and rested', year, sort_order: 2 });
  const results: [SeededResource, string, string, Record<string, unknown>][] = [
    [
      craft,
      'Ship the Mac app people enjoy using',
      'outcome',
      {
        floor_text: 'A build I use every day without reaching for the browser.',
        target_text: 'A release friends ask to install.',
        notes: 'Weekly check: **one** rough edge fixed per day.\n\n- Menu bar\n- Upcoming\n- Details panel',
        focus_start_month: `${year}-10`,
        focus_end_month: `${year}-12`,
        focus_text: 'Polish and release',
        milestones: [
          { title: 'Private beta with daily use', completed: true },
          { title: 'Redesign approved', completed: true },
          { title: 'Public release' },
        ],
      },
    ],
    [craft, 'Publish six engineering notes', 'outcome', {}],
    [craft, 'Explore local-first sync', 'exploration', {}],
    [body, 'Run a half marathon under two hours', 'outcome', {}],
    [body, 'Lights out before midnight', 'routine', {}],
  ];
  const created: SeededResource[] = [];
  for (const [index, [objective, title, kind, fields]] of results.entries()) {
    created.push(
      await createResource(request, 'keyResults', {
        objective_id: objective.id,
        title,
        kind,
        sort_order: index,
        ...fields,
      }),
    );
  }
  const ship = created[0]!;
  for (const note of ['First build installed; daily use started.', 'Redesign approved after two rounds of mockups.'])
    await createResource(request, 'goalProgress', { key_result_id: ship.id, note });
  return { ship };
}

/** The stand-in's mail: five, the first three with a summary. */
export async function seedSurfaceMail() {
  const mail: [string, string][] = [
    ['Your flight to Seattle is confirmed', 'Alaska Airlines · Dec 19, 8:05 AM, seat 14C'],
    ['Invoice 2041 is due Dec 20', 'Northwind Hosting · $48.00, pay by card or bank transfer'],
    ['Design review moved to Tuesday', 'Priya moved the review to Dec 15, 2 PM and asks for the deck by Monday'],
    ['Your library holds are ready', ''],
    ['Weekly digest: local-first software', 'Five links on sync engines and CRDTs'],
  ];
  await seedMail(
    mail.map(([title, brief], index) => ({
      id: crypto.randomUUID(),
      title,
      ...(brief ? { summary: `${brief}.\n\n- Next step: reply or add it to Tasks\n- Source: synthetic preview` } : {}),
      receivedAt: Date.parse('2026-12-11T19:20:00Z') - index * 86_400_000,
    })),
  );
}
