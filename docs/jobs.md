# Jobs

How a scheduled or long-running job is meant to be written: the application declares it and writes its steps; when it
runs, what is already done, who may run, how long it may take and what is recorded come from one framework.

On the VPS the KV store's two copies ([backup_job.go](../kv-store/go/sync/backup_job.go) and
[delta_job.go](../kv-store/go/sync/delta_job.go)), the platform's daily backup and some private applications' jobs run on
[durable](../packages/go-jobkit/durable/run.go); the Workers' daily backups run on
[worker-jobs](../packages/worker-jobs/README.md). The others move one at a time, in the
[order below](#order-of-the-move).

## What it has to solve

From the fault records of 2026-11-24 to 2026-12-22, the ways in which jobs failed more than once:

| What happened | Seen in |
| --- | --- |
| A release or restart cut a run off, and the day's work was lost or a clean stop counted as a failure | the daily mail (twice), private applications' long runs |
| One refused request ended the run, and nothing tried again until the next day | a restore drill, the code backup, the website's content sync |
| Nobody knew that something had not run | a private job stopped for weeks, a usage scan that was not scheduled again, the project's own runs during a quota outage |
| What a dead run had occupied stayed occupied | a write lease that made every later backup fail |
| Trying again did wrong or double work | a restore that took a half-finished store for a whole one, a drill that loaded its rows twice |
| One bad item held up all the others | one mail in backoff, one missing file |

Every application had its own answer to some of these: Durable Object alarms that each multiplex backup, copy, drill and
own work, workflow engines of single applications, and jobs that only start over.

## The rules, the same on both platforms

- **A slot is a scheduled time** (`2026-12-22T11:35Z`), and a run belongs to a slot. The schedule only says which slots
  exist.
- **A look is a start of the process**, more often than the schedule (hourly, or twice an hour for an hourly
  job). It runs what is owed, resumes what was
  cut off, gives up what is too old, and otherwise ends at once. So a missed trigger, a reboot and an outage of hours
  need nothing of their own.
- **A step is done once.** Its result is recorded under its name, and a later try reads the record. A crash between the
  work and the record repeats the step, so a step must be harmless to repeat: content-addressed uploads, an idempotency
  key made from the slot. Names are the identity across releases: steps may be added, removed and moved; a step whose
  meaning changes gets a new name.
- **One run at a time**, also across jobs that name the same `exclusive` thing. What a dead process held is free at once.
- **Two limits:** `timeout_minutes` ends one run, `give_up_hours` ends the slot.
- **A stop from outside is not a failure.** The slot stays open and the next look resumes it.
- **Every slot has one record**: job, slot, state (`owed`, `running`, `failed`, `done`, `missed`), failure code, tries,
  steps, times and counts, also for slots that never ran. "Late" is computed from the clock and the schedule, so a job
  that never started is late too.
- **A process fails when its job is late**, not when one try failed: a slot that is not done two hours (and one full run)
  after its time ends every look with exit code 1, also after it was given up, until a newer slot is done. The look
  answers the last failure's code while the slot is still tried, and `job_late` once it was given up; the record keeps
  the cause. A failed try before that is in the look's log line and in the record. Fleet reads that exit code as it reads
  any CronJob's.

A resumed run meets a world that has moved on. The backup's own case: if the hourly job copied more while the old run
was cut off, finishing the old one would hide what was written in between from a restore. Such a run checks first and
returns `StartOver`. This is the one thing the framework cannot do for the job, and each migrated job needs its own look
at it.

The same holds when the service's data is restored: the finished steps are then true of a store that is gone. A restore
calls `durable.ForgetUnfinished`, and every open slot starts over.

## When a job runs

Worker crons, Durable Object alarms (most with several kinds of work), k3s CronJobs, scheduled GitHub workflows and a
handful of loops inside services start work. Sorted by what they are for:

| Kind | Examples | In the declaration |
| --- | --- | --- |
| **By the clock** | daily backups, the daily mail, monthly drills | `schedule` and `time_zone` |
| **After something** | the second copy after its backup, a weekly run once the week's data is complete, a drill after a release | a condition, see below |
| **By hand** | a button on Home, `job <id> --now` | nothing: every job can be asked for one more run |
| *Not a job: a poll* | Home's half-hourly tick, a loop that looks for new rows every minute | `[platform.polls]` with the reason ([Clocks](service-catalog.md#clocks)). A missed one is made good by the next, so nothing is owed and there is no slot to record |
| *Not a job: an item's own time* | a mail's next delivery try, a watched page's next check, a reminder | nothing. It is a row of the application's data, and its queue decides |

Four rules follow from how these fail today:

- **"After something" is a condition on a slot, never the only trigger.** An event that does not come leaves no trace,
  so a job that waits for one still has a slot by the clock and a time by which it must be done. One private application
  already does this by hand: its run is due at its time, is held until its data is complete, at most until its period
  is over, and says what is missing. The framework's form: the handler looks for itself and returns
  `Wait("input_incomplete")`; the slot stays open as `waiting`, which is no failure, and a late job says what it waited
  for.
- **An event only makes a look come sooner.** What decides is the state the look finds, so a lost, doubled or early
  event changes nothing.
- **No order by guessed times.** "B at 12:45 because A runs at 13:00" holds until one of them moves. Todofy stores its
  mail digest at 12:45 UTC for the daily mail, which starts at 06:00 in Los Angeles: 75 minutes later in winter, 15 in
  summer, held in order by two comments and a test that repeats the time. Such a pair becomes a condition of B, or A
  becomes a step of B.
- **Work that belongs to a day or a week is done once for it**, also when its time is moved in between. A slot is a
  scheduled time, so moving the daily mail from 06:00 to 07:00 after it went out would owe it again. Such a job declares
  `once_per = "day"` (or `"week"`, in its time zone), and its slot is that day.

The daily mail declares `once_per = "day"`: its CronJob comes from that, the engine keeps one edition for each day, and
Fleet writes the slot's record. The Go framework gets it, and `Wait`, with the first job there that needs them.

A schedule that the owner changes in an application's own settings stays there; the declaration then says that it does,
and the look reads it.

**One place to see them.** The declarations of all applications together, with config/github-workflows.toml, are the
list of what runs; `durable.Report` and `Ops.status()` say how it went. Home shows both on one page, 后台任务
([design](../dashboard/docs/design.md)): what runs next, what ran last and how it ended, and what is late. The catalog
writes the declarations into Home (a private application's come with its private registration, never through this
repository), and an application's status carries its jobs' records (`OpsStatus.jobs`, `common.jobs.v1`), so a job without
a record shows as one. A job does not have to move onto the framework to be on that page: it only has to be declared, its
code has to take the time from the declaration, and `jobReport` writes the record from whatever keeps its runs (the
website's check reads GitHub's; Fleet tells the daily mail's days by its CronJob's runs).

On the VPS a look writes the record as its container's termination message; the observer reports it
([fleet report](../contracts/fleet-report-v1/README.md)) and Fleet's status carries it. Such a record is as old as the
last look, so Home calls a job late by itself when the run after the record should be over.

## Declaration

`[[jobs]]` in the application's app.toml, checked by the [service catalog](service-catalog.md#jobs). Jobs are a plugin of
the service framework, so the application also writes `[plugins.jobs]`. On the VPS, `go_service_jobs`
([defs.bzl](../packages/go-jobkit/durable/defs.bzl)) turns the declarations into a Go package with an interface that has
one method for each job, so a declared job without its code does not build. The service's `job` command is then

```go
durable.Main(args, jobs.Declared, jobs.Bind(handlers), durable.Options{Dir: dir})
```

`Options.Around` goes around every try; a service that uses the plugin `tracing` gives it `tracing.Try`, and each run is
then one line on Home's page 请求追踪 with the calls it made.

In a Worker the plugin is [worker-jobs](../packages/worker-jobs/README.md): the catalog writes the declarations into the
application's `jobs.ts` (or the file that already says when its jobs run), and its Durable Object asks the plugin at every Alarm what to do and when to wake next.

What a service tells others about its jobs is
[`common.jobs.v1`](../proto/common/jobs/v1/jobs.proto): the next time, whether it is late, and the last runs, each a
`common.operations.v1.Operation`.

## The two implementations

The VPS and Cloudflare share the declaration and the rules, and no code, storage or calls; the same
[cases](../packages/go-jobkit/durable/testdata/slots.json) test the slots of both.
A handler sees only the framework (a slot, named steps, `StartOver`, `Wait`), never `step.do`, a Workflow class or the
`jobs.db` behind it, so that a job can move with its service from one side to the other. A Worker's job does not have to
be rewritten in Go for that: the open-source runtime runs its Workflow on the VPS (below).

A Worker has two ways to do a job's work, and its declaration and record are the same in both. Work that an Alarm
already does in small repeatable pieces (the daily backups) keeps them, and only its clock, retries and give-up move to
the plugin. Work with steps to remember becomes a Workflow, described here:

| | VPS | Worker |
| --- | --- | --- |
| Trigger | a k3s CronJob with the job's id, hourly at its minute or twice an hour (the catalog checks both); `job <id> --now` owes one more run, and its exit code answers for that run: one that waited in vain for another run ends `job_busy`, one that was stopped from outside ends `deadline`, and the next look runs either | a Workflows schedule; Home's half-hourly `Ops.status()` is the second look |
| Slot is run once | row in `jobs.db` on the service's volume | Workflow instance id `<job>-<slot>`; a second create is refused |
| Steps | recorded in `jobs.db` | `step.do`, recorded by the platform |
| One at a time | file lock, freed by the kernel | one instance per slot; the application's Durable Object for a shared `exclusive` |
| Limits | the process ends itself; `activeDeadlineSeconds` just above | step timeout; the look ends an instance past its limit |
| Record | `durable.Report`; each look leaves it as its container's last message, which the observer sends to Fleet and Fleet to Home | the same fields through `Ops.status()` to Home |

**New storage:** none that needs a backup, a drill or a monitor of its own. `jobs.db` is a file on the volume the
service already has; losing it costs open slots their finished steps, which are repeatable. No service is added.
A Workflow is a new kind of binding: before the first one, the Worker release's binding comparison, the rebuild order
and Home's usage page have to learn it, once.

## What was compared

Tried with a backup-shaped job (a snapshot, five chunks, a manifest) whose process was killed in the third chunk.

| Option | Result |
| --- | --- |
| [Cloudflare Workflows](https://developers.cloudflare.com/workflows/) | Chosen for Workers. A second create with an instance's id is refused. The local simulator continued a killed instance, also with changed code, but only when asked to. Cloudflare's [open-source runtime](https://github.com/cloudflare/workerd#supported-services) (2026-12-17, where Workflows are still experimental) continued it by itself 61 seconds after its process was killed and started again, so such a job can also run on the VPS, in about 75 MiB. [Included](https://developers.cloudflare.com/workflows/reference/pricing/): 500,000 steps a month |
| k3s CronJob and a small library | Chosen for the VPS. K3s keeps starting the process; the library adds the step record, slots, exclusion and the run record (about 950 lines with comments, on SQLite and the cron parser Kubernetes itself uses) |
| [DBOS](https://docs.dbos.dev/) 1.11 | The nearest one: a library, with a SQLite store. By default a new version does not continue the old one's run; with a fixed version it does, but a release that adds a step makes the run fail for good. Two processes both ran the same run. It catches up on every missed time or none. Slots, exclusion, "latest only", give-up and records would still be ours; what it saves is the step record, under 100 lines, for a dependency of about 31,000. Its documentation recommends Postgres for production |
| [Restate](https://docs.restate.dev/server/memory) | A server of its own; its smallest documented setup is about 1.5 GiB, and its store would need backup, drill, monitoring and releases |
| [Temporal](https://docs.temporal.io/) | A server and a production database; the single-process version is for development only |
| Argo Workflows, Dagu, Inngest | Not tried: each is another server with its own state |

If VPS jobs ever need queues, waits of days or child runs, take DBOS then instead of growing the library: handlers only
see `Step`, `Run` and `StartOver`.

## Order of the move

Each move is one change with its own crash test, and only where a job gains something; a working alarm is not rewritten
for its own sake. A job has moved when its own retries, locks and catch-up are deleted, in the same change or the next.

1. The KV store: the daily backup, then the hourly delta. Done.
2. Every other scheduled job is declared where it is, without moving: its code takes the time from the declaration.
   Done: the catalog refuses a clock trigger that is neither a job's look nor a named poll
   ([Clocks](service-catalog.md#clocks)). That makes the page on Home complete.
3. The other VPS backups and copies, and the private applications' jobs, in Go as they are ported, with `Wait`. The
   platform's daily backup ([job.go](../platform/go/backup/job.go)) and the first private jobs are on it.
4. The daily mail keeps its own engine, which already resumes. Its slots are declared (`once_per = "day"`) and its
   CronJob is made from that, and Fleet writes its record from the CronJob's runs until the engine writes its own.
5. Workers: the daily backups are on worker-jobs. The next job with steps to remember that has to be changed anyway
   becomes the first Workflow.
6. Afterwards: a job may declare that releases wait for it; the framework then registers that in the platform's one
   register of such holds, and lets go by itself at the job's limit.

The assistant's scheduled tasks and the Claude project's [scheduled runs](scheduled-runs.md) are other sets and stay so.
