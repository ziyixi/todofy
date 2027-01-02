# Planning UI

Plan, Focus and the Mail categories dialog of Tasks. Components and operation handling live here; Tasks owns
navigation, authentication, the estimate and completion writes and persistence of non-content view
preferences. No credentials, network origin or task deep link is stored in this package.

```tsx
import { PlanningApp, createPlanningActions } from "@ziyixi/planning-ui";
import "@ziyixi/ui-tokens/tokens.css";
import "@ziyixi/planning-ui/styles.css";

const actions = {
  ...createPlanningActions({ tasks: sendTasks }),
  updateEstimate, // writes the task's duration in Tasks
  completeTask, // completes in Tasks, which settles the Focus day in the same write
  planToday, // optional: puts a task due today, or its next step, into today's Focus
};

<div className="planning-ui">
  <PlanningApp
    actions={actions} view="plan" language="en"
    onOpenTask={openTask} onOpenMail={openMail} onOpenGtd={openGtd} onViewChange={changeView}
    describeError={describeError}
  />
</div>
```

The transport receives the root proto `HttpCall` and returns a `Response`. Plan, the tasks' planning facts and
dependencies, Focus, the weekly review's two facts and the Mail categories are Tasks' own `TasksUiService`, sent to
its same-origin `/api/tasks/v1/*`: a load is one wave of GetPlan, ListTasks pages, ListFocusDays and GetFocusTimer;
every planning write is one UpdateTask, ReorderTasks, UpdateWeeklyBet or UpdateCommitmentReset, sent under the etag
Plan holds with no read first; the review reads GetWeeklyReview when it opens (the review task and the mail Todofy still holds). Host
callbacks open a task in Tasks' own task dialog (`onOpenTask`: Plan and Focus have no editor of their own, as on
the Mac) and Tasks' Mail and GTD pages; `renderGoalPicker` draws Tasks' picker for the goal a weekly bet serves.
`snapshot`/`onSnapshot` keep confirmed content in page memory; `planView`/`onPlanView` optionally remember IDs
and view choices, never task text. `onSession` reports whether a Focus session exists, and `background` lets the
host keep the app mounted behind its other pages, where it renders only the running session's timer bar and the
Focus mini timer (a Document Picture-in-Picture window) and keeps them working. `idlePause`/`onIdlePause` are the
host's per-device Pause when away setting: where the browser has the Idle Detection API, a running count-up
pauses in Tasks at the moment the owner left, and on return Focus asks whether to count that time
(`src/idle-pause.ts`, `src/useIdlePause.ts`); a session started off the computer (`offComputer`) is left alone. A
count-up that ran past the time Tasks gives asks "Still going?" and how long it was, from the counted seconds alone
(`src/timer-ask.ts`, exported for the shared parity cases, and `src/useTimerAsk.ts`): one choice for every surface of the
window, which each Stop then sends. `timerSeconds`/`onTimerSeconds` are the
timer length chosen last on the device, kept by the host as well. `describeError` words a failed read or write; a host
write that throws `PlanningError` has its message shown as it is. `focusDay` opens a date selected in Tasks GTD with
Completed checked so the records of finished steps are visible. The checkbox and daily navigation then stay local.

The package keeps the write ordering, confirmed timer state and pending-card rendering. It does not
synchronize task stores or own server state. CSS is compiled into Tasks and scoped to planning classes and
`.planning-ui`; its light fallbacks are the shared `--pc-*` tokens, so the host loads `@ziyixi/ui-tokens/tokens.css`
first. Tasks' layout owns the outer width and spacing. The mini timer's own stylesheet
(`src/mini-timer.css`) goes only into its window, with the page's computed tokens.

## Checks and behavior

```sh
bazel test //packages/planning-ui:check
bazel build //packages/planning-ui
```

Package scripts delegate to these Bazel checks. A frozen pnpm workspace install supports source development. Unit tests cover components, domain rules and API mapping over a fake transport; Tasks' browser
journeys in `tasks/web/test/browser/planning-*.spec.ts` cover the complete interaction.

[Interface behavior](docs/interface.md) defines Plan/Focus layout, execution kinds, readiness and dependencies,
weekly rollover/review, completion, timer and record editing, mini timer, "Still going?", idle pause and ordered writes. It is the
shared behavior reference; [Tasks readiness](../../tasks/docs/planning-readiness.md) defines the host's readiness
rules.
