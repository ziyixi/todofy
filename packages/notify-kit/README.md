# @ziyixi/notify-kit

A reminder for the owner, as a task in Tasks. An app says why and what; the package keeps the reminder in the app's
own SQLite until its task exists, so it is never lost and never created twice, whatever fails between the two.

## Use

An app with one SQLite Durable Object adds, in this order:

1. The binding, in `wrangler.toml`. `source` is the app's own Worker name (`test_wrangler_configs.py` checks it); Tasks
   keeps no list of its callers.

   ```toml
   [[services]]
   binding = "TASKS"
   service = "tasks"
   entrypoint = "TaskInbox"
   props = { source = "example" }
   ```

2. The table: `OUTBOX_SCHEMA` in a new migration of its store. The daily backup then holds it like any other table.
3. The reminder:

   ```ts
   import { TaskOutbox } from '@ziyixi/notify-kit';

   const outbox = new TaskOutbox(store, env.TASKS);
   // With the change it reports, in one transaction. The ID names the reason: a second one under it changes nothing.
   outbox.add({ id: `import-failed-${day}`, kind: 'notice' }, { title: 'Import failed', description: link }, now);
   // In the alarm, after the transaction.
   await outbox.flush(now);
   // The next alarm is at the latest when a row is due.
   const at = outbox.nextAt();
   ```

4. `outboxOps(store, now)` in its status: the warning `notify_unsettled` and two counters. `pruneOutbox(store, now)` in
   its retention pass. `settleOutbox(store, now)` in the last step of a restore, so nothing old is sent again.

On the [service kit](../../docs/service-kit.md) this is the plugin `notifications`: `[plugins.notifications]` and the
dependency on Tasks in app.toml, and `"//packages/notify-kit"` in the build file's `plugins`. The release does not build
without the binding or the dependency, and the app's fault tests get two ready ones: one task whatever Tasks answers, and
an app that works on while Tasks is silent.

```ts
import { reminderFaults } from '@ziyixi/service-test/notify';

// An owner's read that answers 200, and what gives the running app a reason for a reminder. A third argument fakes what
// else the app's alarm calls, before the app starts (watch/faults).
reminderFaults('/api/v1/things', async (service) => {
  await service.call({ binding: 'EXAMPLE', object: 'example-v1' }, 'importFailed');
});
```

`store` is anything with `all(query, ...params)` and `run(query, ...params)`, such as `@ziyixi/worker-kit`'s
`MeteredStore`. The package imports nothing of Cloudflare's.

## What it does

- `flush` makes at most three calls, each with the bytes `add` froze and their random `request_id`. TaskInbox answers a
  repeated `request_id` with its first answer, so a lost answer makes no second task.
- One call is waited for 10 seconds, so a silent Tasks never holds the app's alarm; then it is sent again as after a lost
  answer.
- `invalid_input` ends a reminder (refused). `daily_limit` waits for the next UTC day: Tasks takes 20 tasks a day of each
  app. Anything else is tried again after 5 minutes, doubling up to 6 hours, and given up after 7 days.
- A settled row keeps its ID, state and code until 30 days after it was added, not its text. Logs carry IDs, kinds, counts and codes.
- For an app that folds several reminders into one: `unsent()` lists the rows Tasks surely never created, `supersede`
  ends them, `slotsTaken` counts today's tasks for a daily limit of its own, and `first` names the kind sent first.

## What stays in the app

What a reminder says and when there is one. A task is read by assistants: never put text from outside into it (a page,
a mail), only the app's own words, counts and links.

## Users

Watch (`worker/src/tasks.ts`: a daily digest and urgent changes). Its table is older than this package and allows only
its two kinds.

## Checks

`bazel test //packages/notify-kit:check`: every answer of TaskInbox, and the outbox on real SQLite (`node:sqlite`)
against an in-memory TaskInbox. Watch's workerd suite runs it in a Durable Object.
