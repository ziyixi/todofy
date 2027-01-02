# Tasks architecture and interface

Tasks is the owner's task application: an installable web app with its own phone layout, and a native
[Mac app](../mac/README.md) kept in step with it ([parity](../parity/README.md)). It keeps the familiar Todoist layout:
sidebar navigation, compact task lists and a centered task editor. Plan and Focus reuse the shared planning
components; Mail has its own taskless inbox. Reminders are Web Push notifications (owner, 2026-12-11; see
[Reminders](#reminders)). Comments, files, collaboration, external calendars and voice are outside the approved scope.

## Service boundaries

| Component | Owns | Interface |
| --- | --- | --- |
| Tasks web | Navigation, draft forms, selection and rendered views | Generated `TasksUiService` client, same-origin owner requests |
| Tasks for Mac | The same views drawn natively, a menu bar window and a widget | The same owner API with its own service token |
| Tasks Worker and D1 | Task/Subtask and Step content, effort, catalog, dates, completion history, planning facts, dependencies, Goals, Plan's weekly goals and lane orders, Focus's day queues, timer and time records, the Mail categories, the GTD days and the weekly reviews | Root `proto/tasks/ui/v1`, named `TasksApi`, `AssistantApi` (the assistant's two Focus tools, `assistant/tools.toml`), create-only `TaskInbox` (`tasks.inbox.v1`), `Ops` (the ops-v1 status, and ops.catalog.v1's operations `backup_now` and `backup_verify`); the `TaskJobs` Durable Object for its scheduled jobs, the reminders, its daily backup into the private R2 bucket `tasks-backups` and the operation runs |
| Todofy | Mail: the ledger, the summaries and the mail awaiting a decision | Its private Mail entry (`todofy.mail.v1`), which Tasks binds as `MAIL` (read-write) |
| Shared planning UI | Plan, Focus and the optional Mail shortcut editor | Caller-supplied typed transport and navigation callbacks |

Applications do not import each other's source or databases. `packages/planning-ui` compiles into
Tasks; `packages/task-dates` supplies the date parser used by the Tasks Worker. A `read`
binding may only read Tasks; a `read-write` one may also write; both also have the Mail page's three methods of
`todofy.mail.v1`, passed on as for the page, since programs call Tasks through such a binding
([programs](../../tools/programs/README.md)); an `mcp` one may call only the methods Personal MCP's
tools use (`worker/src/binding-access.ts`, kept equal to those calls by a CI test); other bindings are rejected.
An app creates tasks through `TaskInbox` (自动化 and a private application today): it binds it under its
own Worker's name, or `private-app` for a private application. Tasks lists no callers, so a new one changes nothing
here; `.github/scripts/ops_bindings.py` holds every config to its own name.
The tools that Tasks declares for the assistant ([assistant/tools.toml](../assistant/tools.toml)) reach the Worker
through `AssistantApi`, which admits their two methods, `CheckFocusStep` and `CommandFocusTimer`, and nothing else.
Todofy does not bind Tasks.

Nothing Tasks calls can hold it (`worker/src/dependencies.ts`; other services' limits are in `app.toml`): D1 has 15
seconds a statement or batch, Todofy 15 for a read, asked twice, and 10 for a write, a push service 5 a push and the
backup bucket 30 a call. A request then answers UNAVAILABLE, and the same `request_id` sent again finishes a write once.
The jobs object goes on with its other work: a backup, a push or a mail count that got no answer never holds a reminder.
`bazel test //tasks/faults:check` runs the production bundle while each of them never answers.

On an empty D1, TaskJobs checks the backup bucket and its second copy before admitting task traffic. TaskInbox and
the task APIs wait for the same recovery decision. The separate Mail proxy keeps its existing authorization.
[Automatic account recovery](backup.md#automatic-account-recovery) describes the gate and the change feed.

Tasks is the only task source; no consumer reads or writes Todoist. Existing task IDs and planning internal
IDs survived the cutover.

## Task interface

The [approved desktop visual](images/task-interface-approved.png) defines the task dialog and sidebar layout.
Colours and type come from the shared `--pc-*` tokens (`@ziyixi/ui-tokens`): the other apps'
paper, ink and blue accent, with Todoist's priority and date colours kept, except that days ahead take cool colours
(tomorrow violet, later purple) so none reads as overdue red. Every priority choice shows its flag in its colour. Tasks' own names (`--accent`,
`--sidebar`, the `--product-library-*` tokens planning-ui reads) are aliases of them at the top of
`web/src/styles.css`. The sidebar's logo spot holds the shared app switcher (`@ziyixi/ui-shell`).

Task and Subtask share `kind=task`; their hierarchy describes outcomes. An executable Step is a generic Task
resource with `kind=step` and a Task/Subtask parent. A Step cannot contain children. Only Steps and Tasks
set to Standalone or Quick enter the day calendar. Adding an ordinary Subtask does not make it a Step.
The editor shows Steps before Subtasks, with completion, reopening, deletion and Step estimates in each list.
A Step's own details are a narrow one-column dialog: title, description, its date (with a time) and estimate, the goal
it takes from its parent and its dependencies. It keeps its parent's project, deadline, priority and labels, so it
shows none of them, nor planning.
Each list's header opens its own compact Add step or Add subtask input; Escape closes it and returns focus to the header action.
A Standalone or Quick task is one action of its own: its Steps list offers no Add step, as Plan's Next steps do not
(`takesSteps`, `parity/fixtures/execution.json`); its subtasks and any steps it already has stay.
It reads a task's children only when its GetTask reply counts some (`child_count`).
Task details, which Plan and Focus open too, have an Execution choice: Steps clears `task` and `quick`, Standalone
sets `task` and clears `quick`, and Quick sets both. The choice does not change `kind`. A Quick action is never planned
by stage: choosing Quick clears the stage and greys the stage choice out; in details, leaving Quick before saving brings
back the saved stage (`parity/fixtures/execution.json`). The Worker stores no stage for a Quick or recurring task
whatever a write names, and reads one an older write left as none; `migrations/0012_quick_no_stage.sql` cleared Quick
stages once, and `migrations/0016_routine_from_repeat.sql` cleared recurring stages and legacy manual `routine` flags.
Routine is derived solely from `recurrence` (there is no manual Routine switch): recurring tasks are automatic Routines
excluded from weekly/monthly planning, hiding the Stage selector behind a one-line note while keeping Context, Goal,
Effort and Execution. Existing Quick state is projected as standalone without a database backfill. Task details expose
the optional estimate for Steps, Standalone and Quick, picked from a list (`parity/fixtures/ui.json` `estimate`).
Quick keeps clock-time editing; calendar cards carry its existing configured time and timezone, or the Quick label if
untimed. Missing Quick estimates do not count as unknown, while stored estimates and time records remain intact.
Task editors omit manual In progress, Waiting and On hold controls; saved flags retain their planning behavior and
survive unrelated edits. Parked is a choice of the Stage selector: it sets Parked and clears the stage and Active, and
Not planned clears both the stage and Parked.
Native details show a saved Waiting or On hold as a small chip whose only action clears it, since Plan keeps
Waiting work in Review's Blocked column. Choosing a planning stage there clears Parked and Waiting; Plan's Start and drag actions remain.

The sidebar places Search and Add task first, followed by Tasks (Inbox, Today, Upcoming, Mail), Planning
(Goals, Plan, Focus, GTD), Favorites and My projects. Project branches expand independently and remember their open
state in browser storage. Labels & filters, Completed tasks, archived-project browsing and Notifications occupy the
footer.
Existing project routes, menus, task counts and drag targets retain their contracts.

New projects, sections, labels and filters go after their siblings, and so does a project or section that moves to
another parent or project (the Worker gives a place to a save that names none; `migrations/0013_catalog_order.sql`
numbered the existing ones once, in the order they showed). A project drags by its row in the sidebar among the projects
under the same parent, and a section by its heading among its project's sections; a line shows where it lands, and one
`sort_order` write with Undo moves it. On the web Space on the link or heading picks it up for the arrow keys. A finger
does not drag them: it scrolls the sidebar and opens the menu.

Archiving a project takes its subprojects out of sight with it: the notice counts them and offers Undo, Archived projects
lists them under it, and no picker offers one of them for a task. The page of such a project has Unarchive in place of
Add task, Section and the section tools, since the Worker refuses a task there; a new task started from it goes to Inbox.

A list seen before shows its last rows at once while it is read again: the first page of the last 20 lists stays in
memory, never on disk, and a write changes a task in all of them. A return to a list makes the one read it always made.
Each list keeps its own sort order in browser storage (the Mac's defaults), across lists and reloads.

A return after a minute refreshes the visible page, including Mail, Goals and GTD. A failed list or catalog read
or a change of account day also refreshes after a short absence, and a window left open over midnight refreshes within
a minute. The web app refreshes on the browser's online
event. A shell reopened offline can still report online and miss that event. While the initial catalog read
cannot reach Tasks, the visible page checks again at the same minute interval if the browser reports online.
It stops once the catalog arrives. One Retry covers both a list and its catalog when both failed.
Back closes an in-page dialog through its Close action, including the draft handling, before leaving the page.

Search takes words in any order: each must be in the title, the description, the project's name or a label's, and tasks
that hold every word themselves come before those found by their project or label. A search that finds no open task says how many completed ones match, and a click
shows them for that search only. The filter editor lists example queries and counts what a query finds (its first page,
"100+" beyond it) a moment after the typing stops. A filter's `today`, `overdue` and `N days` (today included) take the
scheduled date, or the deadline of a task without one; `no date` asks for the scheduled date alone.

A row leaves out what its page already says: its project on that project's page, and "Today" on Today, where a time still
shows. Completed tasks start their metadata with when they were done (`parity/fixtures/list-rows.json`). A phone has no
room beside the row, so there the project ends the metadata line.

Main lists also expose collapsed child branches; a branch the owner opens stays open, in every view and after a
reload, until it is collapsed (the newest 100 in browser storage). Expansion reads the existing parent query in bounded
pages; the same row actions work for children. Today/search children already present in the root result
are not duplicated. Ordinary lists omit Steps; parent, explicit-ID and `all` reads retain them, and a row's
`n/m` child count includes them, so an expanded branch lists its Steps after its Subtasks as compact one-line
rows (completion, date, estimate and a hover delete; ordered in the task editor,
not dragged here). Nested rows are compact and leave the description and project to the parent row. A branch
ends with an inline Add subtask composer (Subtask or Step with an estimate; Enter adds and stays open, Escape
closes). Deleting a child from its row removes it from the branch at once and re-reads the view, so the parent's
count follows. Completed visibility follows the current view. Child refreshes retain the rendered
rows until their replacement arrives; collapsed branches make no background reads.

Row metadata separates native `#...` properties from real labels with a divider and tag icons. Planning
facts come with each row, so they never arrive after it. Opening a child branch reads only that branch, and
opening a task reads it once (GetTask), with both dependency directions. Reverse links use the existing
prerequisite index and are omitted from ListTasks; opening the section makes no extra request.

The parent editor also saves Subtask and Step ordering on drag/drop within each group. The drop line
supports insertion before or after another child and changes only `sort_order`. It uses custom child
order independently of the main view's sort selection; dragging cannot convert a Subtask into a Step.
Lists and child editors use the existing dnd-kit version. A six-pixel mouse movement starts a drag from
the title or row surface; other controls keep their ordinary clicks. A floating preview follows the pointer
and animates on drop. The handle remains for keyboard use. Main-list row edges insert before/after at
the target's parent level; the middle moves under that task and opens its child branch. A section without
rows takes a task dropped on it. Known descendant targets are disabled; the existing Worker rejects cycles.
Only drop saves a narrow etag-checked update, never pointer movement. No new backend method, schema or persistent drag state is needed.

Nested rows use indentation for parent context without repeating the parent title at the right. A normal
row has one completion circle, with a tick on hover/focus. The header's Select button, Select task in the menu,
or Ctrl/Cmd-click enters batch selection: checkboxes replace the circles in the same slot and a click selects.
Shift-click adds every row between the last clicked one and this one; Select all takes every row the view shows,
expanded branches included. The bar applies one action to the whole selection: Complete, Date, Deadline,
Priority, Add label, Move, Duplicate and Delete (confirmed). Complete, Move, Duplicate and Delete write only the
topmost selected ancestor of a selected branch, since they carry its descendants; Date, Deadline, Priority and
Label write each selected task, and Deadline, Priority and Label keep the selection for a next edit. Move opens a
single task's project picker: projects in the sidebar's order, each with its sections. The bar stays
busy until the view has read the new etags. A copy goes in right after its source and renumbers the siblings after
it, so each copy in a batch starts from a fresh read. Dragging a selected row onto the sidebar while several are
selected carries the whole selection (its preview shows the count): Today dates them, a label adds it, a project
or Inbox moves them; dragging within the list still moves one row. Done or Escape leaves selection mode; a new view
starts without it. A task completed or deleted by itself leaves the selection. A batch leaves out a selected task that
is gone, and Complete one that is already completed, and does the rest.

Add task fills in what its page shows: a project page's project, a label page's label, today on Today, and on Upcoming
the first day shown (today, once that day is over). A project's page lists every section with its heading, empty ones
too, and beside each heading Edit section and Add task to that section (not while the project is archived). The notice
after adding says where the task went ("Added to Work › Drafts") with Undo and Open, since the list shown may not be the
one it went to (`parity/fixtures/task-capture.json`).

Enter in the name saves and keeps the dialog: a new task's form keeps its project, date, labels and other values with an
empty name and description for the next one and counts what it added; a saved task shows Saved. Enter that an input
method takes, or with a modifier key, is not a save. Add task, Save changes and `Ctrl/Cmd+Enter` save and close.

No way out loses what was typed. ✕, Escape, a click outside, Back and opening another task save a saved task's changes
in one write first, and the dialog stays open with the reason when that fails; a name that was cleared stays as it was
saved. A subtask or step whose name is typed in its line and not entered yet is added first, by Save changes and by
completing the task too. So is a date typed in a form's date panel and not applied: a click outside the panel, each way
out and each save take it (`web/src/useTypedDates.ts`), and one that cannot be read, or has a time the task does not
keep, leaves the panel open on the reason; only Escape in the panel gives it up. A press that began inside a dialog, such as a text selection let go past its edge, is not a
click outside. A new task's form is kept in memory (never on disk) until the next Add task, which opens it as it was closed; Add
task on a day, a section or a goal goes over its date and time, place or goal. Only the footer's Cancel (a new task) and Discard
changes (a saved one, Close while nothing changed) give the form up. A row's quick editor and a branch's Add subtask
line save what was typed when their page or branch goes, and a notice says when that failed. The browser asks before the
page is left or reloaded while something typed is not saved (`web/src/useUnsaved.ts`).

A task that another device changed since it was opened is saved all the same: the form's own changes go over what the
task is now (`web/src/task-merge.ts`). When both changed the same thing, nothing is written yet: the form keeps what was
typed, the message says what the other device made of it, and the next save keeps the form's.

Pasting two or more lines into a new task's name offers "Add N tasks" (one per line, at most 50, list markers and
checkboxes stripped, no parsing of dates or projects, after one for a name typed before) or "Paste as one". Each task
gets the form's other values and keeps its own request ID, so a retry after a failure creates none twice; Undo deletes
the ones created.

Edit in a row's menu (right click or More) edits the task in place, as Todoist's quick editor does: name,
description, date, deadline, priority, labels and project in a compact card where the row was. It reads the task
once for its full description and etag (the description stays disabled at its final height until then), and Save
sends the same one etag-checked write as task details. Enter in the name saves, Escape cancels, Details saves and opens
the full editor; clicking a row still opens task details.

A list's completion, row-menu edit (date, deadline, priority, label, move), drag, detach, deletion and batch action
leaves a notice with Undo for ten seconds; the next notice or Dismiss withdraws it. Every notice goes by itself: after
ten seconds with Undo (the Undo with it), six without, longer while the pointer (or, on the web, focus) is on it. Undo writes the earlier values over
the action's result etag, reopens a completed task (with the subtasks, Focus queue rows and dependencies its completion
closed or removed, which carry its completion time; a dependency only on a task still live), moves a recurring task's
dates back (the Worker checks the original date, the fields and the completion's time,
and ticks the Steps and subtasks again that the completion reopened, with its Focus queue rows open), and restores a
deletion with `UndeleteTask`. A delete only stamps `deleted_at` on the subtree, its Focus queue rows and dependencies, all with one time; Undelete clears exactly that
stamp, parents first (a dependency only once both its tasks are live, and never to a task completed since), and the
reference triggers refuse it when the project, section, parent or a label is gone. Neither brings back a dependency
that would close a cycle (one added meanwhile can make it one); it stays removed. A batch's Undo reverses the writes that ran, newest first, also
after a failure part way. A details save's Undo writes back only the fields it changed, a place or a schedule as a whole
(`valuesToRestore`, the Mac's `pathsToRestore`); adding a task offers to delete it again. A completion in Plan, Focus or
the Mac's menu bar offers Undo too: a recurring step is also open again in the day queue its completion settled, where
it was. A notice with Undo keeps its time when the page changes; one without goes with the page it was about. The task
details cover the page's notice line, so what Plan for today beside a step, Duplicate and Copy link say shows over them
on the web. The Lean
contract [task-lifecycle-v2](../../contracts/task-lifecycle-v2/README.md) holds the rules of editing, completing, reopening,
deleting and undeleting a task and of a batch, but not yet those of repeating tasks and Focus's queue; the Worker's tests
replay its cases, and both clients' tests its Undo plans (`parity/fixtures/undo-plan.json`).

[Task lifecycle v3](../../contracts/task-lifecycle-v3/README.md) adds the history and selection rules. Both clients
keep the completion's original request ID for Undo. The Worker verifies that request's receipt against the task and
result etag. It withdraws only that request's native history rows in the same batch as the reopen or schedule restore.
Reopening later, or changing a date by hand, preserves the occurrences. Bulk actions skip deleted tasks. Complete
also skips tasks that are already complete before grouping selected descendants under their selected parent.

A task or step with nothing under it is deleted at once from its row, its menu or its details, since the notice's Undo
brings it back. The question stays where more would go than the name says or Undo does not reach: a task with subtasks,
details with unsaved changes, several selected tasks, a child in its parent's details (whose dialog covers the notice),
and after a delete that failed, with the reason.

An overdue heading (Today's Overdue, a day before today on Upcoming) ends in Reschedule: it opens the date panel, and
the date chosen there goes to every open task of the group at once, as the selection's Date does, without selecting
them; one Undo puts them all back.

A time belongs to one action: only a step, a Standalone or a Quick task keeps one (`isSchedulable`). When a date typed
for any other task has a time ("tomorrow at 3pm"), the date panel says under the text that the time is not kept, with a
link that makes the task Standalone and keeps it (`parity/fixtures/typed-time.json`). A form (details, quick edit, the
phone's Quick add) has taken the date meanwhile; the row's menu and a group's date write at once, so there nothing is
written until that link or Use the date only is chosen. A group of tasks takes the date only.

Do today in Focus (a row's menu, Focus's own list below) and Plan for today beside an open step put work into today's
Focus queue in one click, with Undo. A step, a Standalone or a Quick task goes in itself; a task with open steps sends
the first one not there yet; any other task becomes Standalone first, since the queue holds actions. A step planned for
one of the next six days moves to today. The queue and the date stay separate: no date changes. While today's queue is
empty, Focus lists the open tasks due today, each with Do today (`parity/fixtures/today.json`).

Upcoming shows its seven days as a dated list or as a board with one column per day (List/Board above the week;
the choice stays in this browser, and without one a window at least 1200 px wide starts on the board). A board
card is the same row with its menu, quick edit, selection and subtasks; dragging it to another column changes only
its date, keeping a timed task's clock time, and offers Undo. The board has no reordering or reparenting drop
zones, and a column's Add task starts on that day.

On a touch screen a task row follows a sideways swipe: past 80 px to the right it completes (or reopens) the task,
to the left it opens the row's Date chooser where the finger lifted, and a shorter swipe springs back. A still long
press opens the row's menu (Base UI's context menu); a finger drags only by the row's handle, which phones now show
in the gutter. A mouse never swipes, and selection mode turns swiping off.

Main-list subtasks can also be detached as independent tasks. Sidebar drops move to an active project or
Inbox, add a chosen label, or schedule Today. They read a fresh task etag and use existing narrow updates;
project moves preserve descendants. Saved filters have no inferred drop semantics.

Title, description, a Planning group that folds (stage — or a one-line Routine note when repeating — context, goal,
Effort and Execution), Steps, Subtasks and dependencies stay in the main editor. Project, Date, Deadline, Start ahead,
priority, labels and Estimate occupy the narrow property rail (`parity/fixtures/ui.json` `details`). Start ahead accepts
days or weeks before the Deadline and feeds Plan Review's Parked area; it does not schedule a notification. `effort` is
empty, `deep` or `shallow` in Tasks and does not change ordinary labels. Clock time and estimate controls appear only
for executable items. Untouched imported timed values remain stored.

Date's Repeat controls sit above the month grid with one-click presets (Daily, Weekdays, Weekly, Monthly), frequency,
interval, weekdays, one or several days of the month, the nth or last weekday of a month, annual month/day, how it ends
(never, on a date, after a number of times) and whether an interval counts from completion. Choosing Repeat on an
undated task automatically fills the first matching occurrence date, and picking a date while Repeat is active keeps
the panel open. They serialize into the existing recurrence field; the Worker still advances dates.
Moving the date of a repeating task moves that occurrence and leaves the rule: one that names its days and repeats
every two or more weeks, months or years keeps its rhythm (`recurrence_anchor`), so an overdue "every 2 weeks on Friday"
moved to Monday is next due on the Friday it would have been. On a day the rule names, the interval starts there. A rule
without named days ("every 2 weeks") counts from the new date. Another end for the same rule keeps the rhythm too, so
Undo of a completion, which gives the count back, does not shift it.
An imported rule the controls cannot represent stays unchanged until the owner chooses a replacement.
Completed children remain visible. Moving an existing timed date retains its clock time in the task's
timezone, including daylight-saving changes.

Existing descriptions render Markdown and bare links immediately. Edit description, or a double-click on the
rendered text (not on a link), opens the draft; Done
saves the current task draft, including planning changes, and returns to the preview after confirmation.
A failed save keeps the description editor open with its draft. The editor, Plan, Focus and description
renderer load with the app, so their first open waits for no chunk or Suspense reveal. The renderer omits
remote images and raw HTML, and opens links only on a user click. A failed completion shows its reason inside
the open editor.
Explicit Save closes a root task editor or returns to the previous task on its small navigation history.
Returning reads that task afresh so child changes and its etag are current. Only one dialog is mounted.
Description Done stays inline with Saved feedback; unchanged Save writes nothing. A Save whose editor
was already closed cannot navigate over a newer editor. A save answers once its write is confirmed; the list is read
again behind it. Completing a task from its details saves the form's changes first.

Quick Add opens with `Q`. Create actions retain their request identity after a lost response, the phone's quick add
included. A form that was changed since is not sent under that identity, which Tasks refuses: what was sent goes again
first, and the form is then written over its answer (`web/src/useRetriedWrite.ts`, the Mac's
`TasksKit/RetriedWrite.swift`). Completing or duplicating a task, or adding or moving it in a plan, again is taken for
such a retry for five minutes (a completion as long as the task's etag is the same); later it is a new action. Lists
support selection, batch completion/move and custom order. A normal new task appends to its sibling list inside the D1
transaction, and so does a task that moves to another project, section or parent without a position of its own; back
in the list it last left (`left_place`), as after Undo, it takes its old place there unless another task has it now.
`migrations/0014_task_places.sql` numbered once the lists in which tasks shared a place. Explicit positions remain
available for planning writes. Cross-project moves preserve descendants and update parents before children.

Native planning stages, areas, lead windows and status flags are task columns (migration `0006_planning.sql`),
written by the same UpdateTask as the task's content under one etag; ordinary labels remain content
classifications. The rules are the Worker's (`worker/src/planning.ts`): a commitment is for a week
(`committed_week`, a stable Monday ID, the next one when chosen on Saturday) and reads as `weekly` once that week has ended, with
no write. Planning weeks run Sunday through Saturday in the account time zone; Saturday midnight starts the new week,
Sunday choices belong to it and Monday causes no extra rollover. The owner may move the next of these resets to another
day, tomorrow up to 28 days ahead ([below](#the-next-weekly-reset)). Stored Monday goal/history IDs and daily queue dates stay unchanged;
newly parking a task clears its stage and `active`; Quick implies Standalone action and has no stage; no deadline means
no start-ahead days. Each Task answers its rolled `stage`, Review's lane (`board_stage`), `must_start` and
`missing_lead` for Tasks' today.

Dependencies (`task_dependencies`) name prerequisite task IDs and derive Blocked from their completion state;
there is no independent Blocked checkbox. They are written as the task's whole set with
`update_mask=dependencies`: at most 5 per task and 300 in the account, no cycle, an open prerequisite, all
checked inside the write's batch. A removed edge is soft-deleted and revives when added again. Deleting a task
removes the edges at both ends; completing one removes the edges of what it waited for. A prerequisite is done
once completed, in an archived project (until the project is back) or, when it repeats, completed again since the
edge was added. A set that keeps an edge keeps it as it is, done or not, so Plan waits for a recurring
prerequisite's next completion by removing it and adding it again.

Completed prerequisites and open Deadline windows surface inactive tasks in Review's Parked area without
changing their stored stages, dates or Focus queues; committed work shows that status in Committed. Plan shows
Waiting/Blocked tasks and unfinished dependencies with their descendants only in Review's Blocked column, right of
Parked, and not in its other columns, Week, trays or calendar cards, without modifying Focus. Start or dragging a surfaced task to a stage acknowledges
it with the existing active flag. Manual Parked remains a separate stored choice. Task details show
read-only Dependents with clickable titles; only the dependent task's Depends on editor changes the edge.
See [planning readiness](planning-readiness.md).

### The next weekly reset

Plan shows when unfinished commitments next return to Week, and the owner can move that one reset (UpdateCommitmentReset,
`worker/src/commitment-reset.ts`, migration `0019_commitment_reset.sql`). One row says what was chosen: until the start
of `reset_on` commitments are for `held_week`, and from then on for `next_week` until the calendar's own week is later.
So a reset moved past its Sunday keeps every commitment until the new day, one moved before it ends the week early and
what is chosen after it stays over that Sunday, and every later reset is a Sunday again with no write or job. The choices
of the last day before the reset stay, as Saturday's do; when the reset is moved to tomorrow, what was chosen earlier
today is not one of them until it is kept in the weekly review, which marks what stays. Without a row nothing is moved.
Goals and the calendar keep their weeks. GTD counts a commitment in each calendar week it is held in
(`gtd_week_commitments`, filled by the day's count). The next reset's date answers in GetPlan (`commitment_reset`) with the day it would be unmoved.

Plan's weekly goals (`weekly_bets`, one line per week and area, this and next week writable) and the owner's
order of each Review lane (`plan_board`, one document) are read by GetPlan with next week's commitments, in
one batch. A goal is a value write with no request ID: the saved text answers as saved; otherwise its etag must
match. A lane order is saved by ReorderTasks with `lane_order`, beside the moved siblings' positions.
Dragging a task into a planning day changes Tasks' day queue with one `MoveFocusStep`, preserving its task
date and real deadline. A day holds at most 20 steps. Deleting a task, its project or its section takes its
steps off every day in the same batch, so they never fill a day; its time records stay.
A task write Plan did not issue (the task dialog, the list) makes a mounted Plan or Focus read again once. Plan
reads its own writes back itself, so completing a card costs one read, and switching between Plan and Focus
reads nothing (`request-counts.spec.ts`).
Plan keeps the candidate columns vertically stacked within their existing desktop row. Committed alone
spans the row below, with horizontal cards aligned to those columns; narrow layouts keep the existing
paired/single-column behavior. A next Step drags as a lifted copy of its whole card, onto a day or onto a sibling
Step to take its place (a line shows where; the card left behind is a dashed origin), and its bin deletes it (the
web asks once more over the card; the Mac deletes at once with Undo). Next steps ends in Todoist's Add steps row,
which opens an input that Escape, Cancel or an empty Return closes; a Standalone or Quick commitment is one action of its
own and has no Add steps row (nor is it offered as a parent in the Mac menu bar's Add step). Quick cards show their
clock time or estimate in small type, as calendar cards do, since day columns show only totals. In task details, Steps and Subtasks drag into
another order the same way, each among its own kind (one UpdateTask of `sort_order`). A Step on the week's calendar
names, in a small line under its title, the outcome it serves (its area when it is its own outcome) and its time or
estimate, on both clients, so Steps of different outcomes on one day stay apart; dropped on another card of a
day, a Step goes above or below it (MoveFocusStep `before_task_id`). Review cards, the commitment
overview, next Steps, Quick and scheduled
Steps reuse the existing completion operation. A calendar completion supplies its own day as `focus_day`;
the others supply Focus's day. The Tasks host reuses the generic list completion path: original etag and
request proof, and count/cache invalidation. Repeated queued commands retain their first task revision and
Focus day; a finish operation cannot become a Reopen after a fresh read.

## Goals

Goals adds annual Objectives and Key Results, optional current-focus months, manually confirmed milestones and
dated progress/evidence in Tasks' existing D1. The native API is `proto/tasks/ui/v1/goals.proto`; the UI is lazy
loaded at `#/goals` or `#/goals/<key-result-id>`. [Goals](goals.md) owns the detailed behavior and private import
procedure; no Notion token, sync job, new service or model call is added.

Task/Subtask stores `key_result_id`; a Step reads its direct parent's association. The read returns the effective
ID and short title, without loading progress. Planning stages, dates, completion and Goals are independent.
Weekly Bet text keeps its existing semantics and can separately select or clear a KR. GetPlan still reads its
three statements; the joined short title avoids a catalog fetch until the owner opens the picker.

GoalCatalog reads bounded annual definitions only. Selected KR details, progress pages and related tasks are
loaded separately. Normal task list query budgets and Plan/Focus request counts remain covered by regression tests.

## Focus completion

Focus keeps one timer in Tasks (`focusTimer`): Start counts on Tasks' today, Pause and Resume keep the
session, and Stop or a pomodoro's Finish saves it as one record of whole minutes when it reached a minute.
Count-up, Focus's default, stops at four hours; the web keeps another length chosen in Focus on the device
(localStorage `tasks.focus-timer`, in seconds). Completing a task, from any list, Plan or Focus, is one Tasks
`CompleteTask` batch. For a repeat that advances, one occurrence marks just one day of the subtree's queue done.
It takes `focus_day` (by default Tasks' today) if any step is open there, otherwise the day of a related timer.
A timer on the task or a descendant stops only up to the selected day. A later session keeps running.
A final completion, including the last repeat, stops any related timer and settles both days. Time is always saved
on the session's own day. An unrelated timer is left alone, and completing an unplanned task adds
it to no queue. Reopening opens the queue rows that completion marked. There is no separate settlement step to
fail. Records are edited, added and deleted with their etags. Focus owns daily execution; GTD Time owns the current
week/month statistics through its bounded report, as described in [GTD](gtd.md).

Pause and Resume may take effect earlier than now: `CommandFocusTimer.effective_time` (PAUSE and RESUME only,
anything else is `INVALID_ARGUMENT`) is moved into its range, a PAUSE's between its running segment's start and now
and a RESUME's between the moment the session paused and now. `FocusTimer.pause_time` (`focus_timer.paused_at`,
migration `0007_timer_pause.sql`) says when a paused session paused. So away detection pauses at the moment the owner
left; keeping that time resumes at `pause_time`, as if the session never paused; discarding it resumes now; and Stop
while paused leaves it out of the record.
The time is part of the request's receipt, so a replay with another time is refused. The server stores what it is
sent to the second, as every pause does.

### A timer nobody stopped

A count-up left running used to be saved with every hour it ran. Now Tasks says when a session has gone on suspiciously
long, and its clients ask "Still going?" (`worker/src/focus-ask.ts`, migration `0018_timer_ask.sql`):

- `ask_after_seconds`: twice the step's estimate and at least 30 minutes over it, 45 minutes standing in for a missing
  one, at most the four hours a session counts. Both are counted seconds, so a pause moves neither. A pomodoro ends by
  itself and never asks.
- `suggested_seconds`: what the session is saved with unless somebody says otherwise: the estimate, or the time at which
  the owner last said they were still at it.
- From then on the clock is not shown growing. The timer bar, the session's card, the mini timer and the Mac's menu bar
  show the question, the times to choose from (the suggestion, 15 and 30 minutes more, All) and Done, Stop and Still
  going. Stop sends the choice as `recorded_seconds`; Done does that and completes the step. Still going (`ACTION_KEEP`)
  moves the question on by the estimate, at least 30 minutes, and suggests the time so far; at four hours the clock has
  ended, so it is no longer offered. The day's logged totals count the suggestion while the question waits.
- An unanswered session stays as it is, also over midnight, on the day it began. Ending it elsewhere (a completion from any
  list, a Stop without a length) saves the suggestion. No schedule, message or request is added: both clients work the
  question out from the timer they already have, by one set of cases (`parity/fixtures/timer-ask.json`).
- A record that is shorter than its clock keeps the clock's time (`FocusEntry.clock_seconds`). Its row says how long the
  clock ran and sets the record to that with one click, so a wrong guess costs nothing.

### The phone's widget

The owner's iPhone widget shows today's queue and the timer, and acts through the assistant's connection with the tools
`focus_get`, `focus_check` and `focus_timer`. Its copy of the day can be half an hour old, so its check names a state, not
an etag: `CheckFocusStep` makes the step of that day done or open again and answers what stands when it already is, so
two taps for one day complete one occurrence of a recurring task. A step still open on two days is two occurrences, as in
Focus. Both completion methods settle the same day, including after a separate Stop. A completion of another day is
not undone (it refuses, and Tasks' own pages undo it). Starting from there sends `off_computer`, which only says that an
idle computer means nothing for this session (Pause when away, below).

## Mail, GTD and the weekly review

Mail is Todofy's inbox, displayed in Tasks without first creating task records: the page lists, reads and deletes
it through Tasks' same-origin `/api/mail/v1/*`, which forwards only those three requests to Todofy's Mail entry
after the owner and CSRF checks. The owner chooses Create task, and Tasks converts (`ConvertMailItem`, `mail.ts`):
it reads the mail, creates the task in its own D1 and then marks the mail converted. The task's ID is
`uuid5(NAMESPACE_URL, "todofy-plus:mail-task:<event>:0")`, the ID Todofy derived before Tasks converted mail, so a
retry with any request_id, after any failure between the two writes, finishes the same conversion without a second
task. A mail an older Todofy linked to an open task moves that task to the Inbox instead. Deleting a Mail summary
does not delete a linked task. The full stored summary is available through `/?mail=<eventId>#/mail`, including
after filing; a long Task description links back to it rather than discarding the tail.

The Mail page reads the pages already opened, the categories and the summaries expanded by the owner. A return
keeps the open mail and the scroll position. Filing and deletion report their result in the window's notice.
A conversion offers Open for the resulting task. A failed deletion stays in the confirmation on the web, and
a failed page read appears beside Load more. Mail does not load Plan, Focus or a task-project snapshot to discover mail. The optional category shortcuts (at most four, a label and a
priority each, `mail_settings`) are ordinary Tasks labels, separate from planning flags.

The `TaskJobs` Durable Object (`jobs.ts`, `schedule.ts`) arms its own Alarm; Home's Ops status re-arms a lost one.
After 06:00 local time it writes the day's GTD counts (`gtd.ts`: open tasks by age, the oldest, overdue and undated,
for every project and for the Inbox, the week's creations and completions, and the mail Todofy carries). It creates no
summary task (owner, 2026-12-07: a counts-only task was noise). GTD (`#/gtd`) reviews completion and recorded time from
the bounded `GetGtdReport`; [GTD](gtd.md) defines rates, inherited areas and historical limits. Plan's weekly review
checklist reads GetWeeklyReview (the mail count, and a legacy review task if the week has one) and links to GTD
Overview.
Every day at 10:00 UTC (the `tasks-backup` job in `app.toml`) the object copies every table into the bucket
`tasks-backups` and then to Dropbox; Home can start a backup at once and have the newest one read back
([backup](backup.md)).
The object also keeps the Mac app's last report of the version it runs (`UpdateMacApp`, `mac-app.ts`, key `mac_app`,
never in D1 or a backup): the app reports at launch and every half hour, and a report reads the update feed's newest
release (`appcast.xml` on the `tasks-mac-appcast` release) at most hourly. Each report while the app's build is below
the feed's adds the time since the one before, at most an hour (a Mac that slept adds nothing), and the count starts
again when the build rose or caught up. The status reports the builds and the report's age as counters and
`mac_app_behind` after six hours behind, for Home's ops items; seven days without a report and it says
nothing of the app.

`TaskInbox` (`inbox.ts`) creates one task with up to 30 subtasks per call in one D1 batch with its receipt, at most 20
a day per source, in the project `task_inbox_routes` names for the source while it is live, else the Inbox. It has
no read, update, delete or HTTP route.

Bulk order updates use one Tasks request, one receipt and a bounded D1 transaction for all supplied etags.
They avoid one service call per task. Cloudflare documents a finite invocation chain for
[service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/#limits).

## Installed app

The manifest (`web/public/manifest.webmanifest`) keeps `display: standalone` and adds three members:

- `shortcuts`, on the Dock icon's menu in this order: Quick add (`/?add=1`), Today, Plan and Focus. macOS shows no
  shortcut icons. Quick add opens the Add task dialog with no project and no date: the Dock has no page context, so
  it captures to Inbox over whatever page the window shows (a new window shows Today); the in-app `Q` keeps its
  contextual defaults. The parameter is removed at once, so a reload does not reopen the dialog. An installed app
  takes a manifest change at Chrome's next update check, at most daily, without reinstalling.
- `launch_handler.client_mode: ["focus-existing", "auto"]`. Chrome (139+) opens an in-scope link from a browser tab
  in the installed app; with `focus-existing` an open app window is focused, not navigated, and the URL is queued
  in `window.launchQueue`. `navigate-existing` would reload the page, dropping open dialogs, Plan's in-memory state
  and anything tied to the page. `web/src/launch.ts` reads the URL (`readLaunch`) and `App` routes it in place: the
  hash route at once; `?review=1` (with no route: Plan) opens the weekly review checklist, as a counter so a second
  link reopens it; `?mail=<event>` opens Mail's summary, since a long mail task's description links there; a
  `?task=<id>` or Quick add opens once no task dialog is open, so a launch never discards a draft (only the newest
  waits; the task already open is left alone). A task launch puts `?task=` into the URL, so the load path's rules
  hold: a reload reopens it, closing removes it. Chrome also queues the launch that created a window, whose URL the
  load path has handled, so a first launch equal to the document's URL is skipped. Home's `/` only focuses the
  window. In a plain tab the consumer is never called and links load as pages, as before.
  A tapped notification goes the same way: the service worker focuses the open window and hands it the link, and the
  page answers. Only a page that does not answer within two seconds (one from before this, or none) is navigated.
- `display_override: ["window-controls-overlay", "standalone"]`. When the owner hides Chrome's title bar, a strip
  in its place drags the window (`app-region: drag`) and continues the sidebar's and the page's colours to the
  window's top edge (the page's paper below 760px). Inside the titlebar area, clear of the traffic lights and Chrome's own
  controls, sit one search field and the page's refresh button; beside the sidebar the field centres over the part
  of the area above the page's column, so it never crosses the columns' seam. Typing in the field on another page goes to
  Search; `/` and Cmd/Ctrl-K open Search with the caret in it; Search shows no field of its own, and leaving it
  clears the field. The refresh button keeps its component; CSS moves it there (`.view-refresh`, `.plus-refresh`).
  The theme colour turns to the page's paper (`#fcfbf8`) meanwhile. `web/src/titlebar.tsx` follows the display mode's media query, whose
  `change` event fires both ways, and puts `titlebar-overlay` on `<html>`; every overlay rule hangs off that class,
  so the normal layout is unchanged.

### Focus mini timer

The timer bar's last button, Mini timer (`aria-pressed` while open), opens the session in a Document
Picture-in-Picture window (Chrome 116+; no button without the API): a window that floats above other apps, cannot
be navigated and closes with the page. planning-ui renders `MiniTimer` into it through a React portal, so its
Pause/Resume, Stop and Complete call the timer bar's own functions through App's one write queue, disabled while a
write waits; there is no second timer state and nothing is stored in the browser. The window asks for 320 × 120
(Chrome then reuses the size and place the owner leaves it at). At 64px high, the Step title stays visible above
the clock and the controls. Taller windows also show the parent outcome and cumulative time against the estimate.
Pause/Resume, Stop and Complete stay visible without hover; each is at least 24px with a text tooltip and a visible
focus outline. The clock uses tabular digits at medium weight; the main Focus bar uses the same weight. It gets one
`<style>` (`mini-timer.css`, imported as text) and the opener's computed `--plus-*` tokens and font, so Tasks'
overrides carry over without copying the app's stylesheets: Plan and Focus's accent, the shared `--pc-accent`, which
`.app-shell .planning-ui` sets over planning-ui's own tokens (they load later, so the plain class would lose). It ticks on its own window's timers, to the session's
next whole second: the opener's run late while it is hidden or minimised, which is when the mini timer is looked
at. The 60-second timer read also runs while only the mini timer is visible, and when its window gets focus.

It closes when the session ends (Stop, Finish, a confirmed completion, or a read with no timer), when the owner
closes it, and when Plan/Focus unmounts. To keep it on other pages, `App` keeps PlanningPage mounted while a
session exists (`onSession`), with `background` set: it renders only the timer bar and the mini timer and keeps its data,
write queue, timer read and pomodoro Finish. A task write elsewhere reads the timer at once, since completing or deleting
the step (or its parent) there ends the session, and with the mini timer open it reads in full, so its Complete
has the task's current etag. Other full reads (on returning to the window) wait until Plan or Focus shows again;
then one runs if a write elsewhere was missed, with writes held until it lands, or if the data is over a minute
old. Mounted in the background with nothing read yet (Pause when away, below), it reads in full once. The cost is
one `GetFocusTimer` a minute while a session exists and a window is visible, and one per task write elsewhere; with
no session nothing stays mounted. A failure in the background shows nothing on the other page and resets when Plan or
Focus opens.

### Pause when away

Focus › Day has one quiet checkbox, Pause when away, where Chrome has the Idle Detection API (94+). It is a setting
of this device that PlanningPage keeps in localStorage (`tasks.idle-pause` = `on`), like Plan's view, not timer
state. Its click asks for the `idle-detection` permission (`IdleDetector.requestPermission()` needs that click's
activation); refused, it stays off with a muted note. It shows checked only while the permission is granted.

Only a count-up pauses, and not one started away from a computer (`FocusTimer.off_computer`, the phone's widget): a
Mac nobody touches says nothing about work done elsewhere. While one runs and the setting is on, one `IdleDetector`
(threshold 10 minutes, the API's minimum is one) and a 15-second heartbeat watch the main window. They live in the
planning App, so on another page after a reload or relaunch, or for a session started on another device, `App` reads
the timer once on load and on each return to the window (with the setting on only) and, when a session exists, mounts
PlanningPage behind the page, which then watches and follows the session itself. The owner left at the moment the
screen locked, ten minutes before Chrome reported no input, or at the last heartbeat when the next event comes ten
minutes later (the machine slept or the page was frozen); the earliest wins. The state seen when watching begins is
only a baseline, so a session started from the phone while the Mac sits idle is not paused. The timer is paused in
Tasks at once, at that moment (`effective_time`, above), so other windows and devices see it paused, and time away is
not counted if the owner never returns to this window. On return, the question "Away for N min — count it?" takes a
line of its own above the timer bar's row (shown on other pages too; only the title gives way in a narrow window), its
answers take Pause/Resume's place there and on the session's card, and it fills the mini timer: Keep resumes at
`pause_time`, Discard resumes now; Stop and Complete end the paused session without the time away. Any other change of
the timer drops the question, and so does a reload: the timer stays paused. When "Still going?" is due too, this
question comes first. A failed pause shows the usual error once, then each heartbeat sends it again, quietly and with
the same request ID, while the session still counts up. With two Tasks windows, a Web Lock (`tasks.idle-pause`) lets
one watch; the other takes over when it closes.

Records stay exact to what Tasks is sent, to the second. What remains: Chrome reports idle and lock on its own
schedule, so the moment can trail the true one by that delay (counted as work); a sleep is bounded by one
heartbeat (up to a minute in a hidden window); and pausing and resuming floor to whole seconds, as every pause
does. Nothing is added while the setting is off; with it on, a page other than Plan or Focus adds one
`GetFocusTimer` on load and on each return, and a running count-up adds no request until the owner leaves.

Headless Chromium cannot install an app: `pwa-launch.spec.ts` checks the parsed manifest, stubs
`launchQueue` and calls its consumer as Chrome would, and `titlebar.spec.ts` stubs the display mode (its
`env(titlebar-area-*)` fallbacks apply). `mini-timer.spec.ts` uses the real Document Picture-in-Picture API (only
the window's size is set by the test: headless Chrome opens it at the page's viewport). `idle-pause.spec.ts` uses
the real Idle Detection API; CDP grants its permission (`Browser.grantPermissions`) and sets the OS's idle and lock
state (`Emulation.setIdleOverride`, which lasts for one document: a detector's first reading after a load is the
host's real input state, idle on a Mac left alone and active on a CI runner; set before a detector starts, a locked
screen reads locked but an idle override reads active, below Tasks' ten-minute threshold). So the tests start from a
locked screen or the host's state, wait for the first reading and then set active and unlocked, and never send an
idle reading while the page watches. Playwright's clock holds the page at each moment the owner leaves or returns,
so the moment each Pause and Resume is sent and the minutes asked are checked exactly. The Dock menu, links from
Gmail and Todofy's `/task/<id>` redirect landing in the open window, the title bar's toggle and clearances, the mini
timer's first size, resizing and remembered place, and a real screen lock and lid close with a count-up running are
checked by hand in the installed app.

## Performance and Cloudflare

Task pages are limited to 100 rows. Lists return a short description preview; full descriptions load when
a task opens. Indexed keyset pagination serves tasks, changes and history: a task cursor compares a row value
and a task-ID lookup joins `json_each`, so both seek an index. Consumers advance their own change cursor.
Timer rendering needs no server polling.
Plan is one GetPlan batch beside the pages of open tasks; each task row brings its planning facts and its
dependencies (one correlated subquery), so nothing reads planning separately. `cpu.test.ts` bounds a page of
100 planned tasks (60 waiting for 5 each), the fullest plan and a dependency write; `read-budget.test.ts` bounds
the rows GetPlan and a task's dependencies read.

Startup warms the expensive Intl/read/codec paths before requests. The CPU tests bound first and warm requests, and
the startup separately; local profiles are not a guarantee of current request latency. The source fixtures/budgets own
these checks.

Migration 0004 keeps reads independent of history. An open-roots index serves the Inbox and project roots
without completed tasks, and a partial index counts only native completions, not imported occurrences.
Section and project visibility triggers run only when `archived` (or a project's parent) changes, so a
rename or recolour touches no task and leaves list etags valid. A label rename writes its catalog change
before its task changes, so a paged change reader refreshes the catalog first. `read-budget.test.ts` holds
these row counts.

D1 batches atomically store each write with its request receipt; updates carry masks and current etags.
Resource references are checked again by database triggers. A task family is limited to 32 hierarchy levels;
a move writes one statement per depth, parents first.

Owner requests validate Access before body parsing and exact Origin, a bounded nonempty CSRF header and JSON before
mutation decoding. The client sends the keyless header directly; there is no expiring CSRF cookie or signing secret.
API responses, HTML, manifest and service worker use private no-store headers. Hashed JS/CSS can use the
browser's private immutable cache. The service worker (`@ziyixi/offline-shell`, with Tasks' own `web/push-worker.js`)
opens the page and its files from the device, so an open does not wait for the network; it does not cache private tasks,
credentials or writes. Task data needs a connection, and the page says so without one. A new release is there at the
next open. A page that has been open for an hour asks for a reload above its content once an answer comes from a newer
release, and one whose routes are gone does so at once. When the login ran out, the page goes to renew it, unless
something is typed or a dialog is open, and comes back scrolled to where it was.

## Reminders

Tasks sends Web Push itself, with no other service (worker `web-push.ts`, `reminders.ts`, `reminder-api.ts`). A device
opts in from the sidebar's Notifications (on a phone, under More): the browser asks for permission, subscribes with
Tasks' VAPID key and saves the subscription (`CreatePushDevice`; its ID comes from the endpoint, so saving it again
keeps one device). An iPhone or iPad can subscribe only from the Home Screen app (iOS 16.4 and later); a Safari tab
explains that step instead. Opening Tasks saves the subscription again on a device that turned notifications on, with a
new subscription when the key changed. Endpoints must be HTTPS on a known push service (Apple, Google, Mozilla,
Windows); at most 10 devices.

What is pushed (`ReminderSettings`, defaults in brackets): each open task with a time, the lead before it [at the
time]; and a summary of Today [09:00, account-local], skipped when Today is empty. More due tasks than one wake may
push go out as one push that names them. Each push carries Today's count for the app's badge; the service worker
shows every push as a notification (iOS requires it) and a tap opens the task (`?task=`) or Today.

D1 stores the owner's preferences in `reminder_settings`. Masked updates change only the selected fields.
`TaskJobs` keeps the VAPID key pair, device subscriptions, cursor and next delivery time outside the backup.
Its Alarm runs reminders after the jobs. With no devices, delivery reads nothing. A due wake reads the settings,
then one D1 batch (three statements), and pushes to at most 20
endpoints; a wake that pushed leaves the backup's steps to the next wake a second later. A task write through the owner
API, TasksApi or AssistantApi clears the cached next time and wakes the object when a device listens, so an edited time
is read again, also when the write comes while a wake is pushing or backing up. A timed reminder more than 30 minutes
late and a summary more than three hours late are skipped. A push service
that answers 404 or 410 deletes the device; another failure is kept as the device's last error. Task titles travel
only inside the encrypted push; logs carry none.

A tab opened before a release keeps its old bundle. Every authenticated answer names the Worker's build
(`BUILD_TREE`, the code tree, or `BUILD_SHA` from a release before it) in `x-tasks-build`, and the release stamps the
web with the same code tree. When an answer comes from another build and the tab has been open for an hour, it shows
"Tasks was updated." with Reload above the page, which goes on working, so nothing being typed is lost. A page that did
not come from the device shows it at once. When Tasks no longer knows a route the tab calls
(404 "Unknown API route", or 405), the prompt takes the place of the page and its errors
(`web/src/outdated.ts`, `shared/build.ts`).

## Further reading

The shared planning interface is documented in
[the planning UI interface guide](../../packages/planning-ui/docs/interface.md); the approved designs are in
[design QA](../design-qa.md).

What each release established, and its limits, is in [verification.md](verification.md).
