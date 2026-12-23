# @ziyixi/worker-jobs

The `jobs` plugin of the service framework for a Worker ([docs/jobs.md](../../docs/jobs.md)): when a job runs, is tried
again or is given up, and the record of it. An application writes only the work.

```toml
[plugins.jobs]

[[jobs]]
id = "links-backup"
title = "短链接备份"
schedule = "25 5 * * *"
time_zone = "Etc/UTC"
catch_up = "latest"
timeout_minutes = 120
give_up_hours = 24
```

`python3 tools/service-catalog/catalog.py` writes the rows into the application's `jobs.ts`:

```ts
// prettier-ignore
export const JOBS = {
  // BEGIN service-catalog jobs
  // END service-catalog jobs
} as const satisfies Readonly<Record<string, Job>>;
```

and its Durable Object asks at every Alarm, and sets the next one to the answer:

```ts
const job = new ScheduledJob(JOBS['links-backup'], this.ctx.storage.kv);
const next = await job.look(Date.now(), async (slot) => {
  const step = await backupStep(this.env, slot.at);
  return step.done ? { done: { rows: step.rows } } : { next: step.wakeAt };
});
await this.ctx.storage.setAlarm(next);
```

- **The work** returns `{ done: counts }`, or `{ next: time }` when it wants to go on, so a long job is many short
  Alarms and one try. `{ failed: code }` ends the try; whatever it throws is recorded as `internal`. It must
  be harmless to repeat its last piece: a crash between the work and its record repeats it.
- **Not the application's any more:** the time of the next run, the wait after a failure, how often to try, what a
  missed day means, and when the job is late.
- **`owe`** adds one more slot now, for a run on demand; bring the Alarm forward after it.
- **`due`** and **`slot`** read the record without a look: when to wake next, and how one slot went.
- **`alarmLate`** says whether an object that starts has to set its Alarm for the next step: it has none, or one that a
  former release set for later than the job now wants.
- **`stepAlarm`** is that whole Alarm for an object whose work is one row of steps (a backup's): `start` when the object
  starts, `run` as its `alarm()`, `arm` after something became due. A step that threw is taken again a minute later.
- **`report`** is the job as [`common.jobs.v1`](../../proto/common/jobs/v1/jobs.proto) tells it.

The job's slots are one value `job:<id>` in the object's storage. Losing it owes the newest slot once more. A Durable
Object that lets other calls in while the work waits runs `look` one at a time itself.

The rules are the ones [durable](../go-jobkit/durable/run.go) keeps on the VPS, and both are tested with the same
[cases](../go-jobkit/durable/testdata/slots.json). `bazel test //packages/worker-jobs:check` runs them.
