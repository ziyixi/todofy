# Tasks

Read the root rules, [README](README.md), [design](docs/design.md) and [verification](docs/verification.md).

- The web app uses the generated Tasks UI client. The Worker owns D1, validation and recurrence advancement.
- Ordinary labels carry no GTD semantics. Native stages, areas, lead windows, flags and dependencies are task fields.
- Goals owns annual Objective/KR definitions and manual result progress. A Task/Subtask's optional KR is independent
  of its planning stage; Steps inherit their direct parent's KR. Task completion never writes Goal progress or
  confirms milestones. GoalCatalog contains bounded definitions, not progress history; normal task views do not
  fetch it. Keep source OKRs and private import inputs out of Git. See [Goals](docs/goals.md).
- TasksApi grants generic `read` or `read-write` binding access (with the Mail page's part of Todofy's API, as the page
  has it: this is what programs call, `tasks/programs`), or `mcp`: only the methods in
  `worker/src/binding-access.ts`. AssistantApi is what the assistant's declared tools call (`assistant/tools.toml`):
  only their methods, and a new one there is a decision, not a habit. TaskInbox grants create-only access to the app its binding names (`source`). Do not
  hardcode caller app names. Mail conversion and the Mail categories are Tasks
  features over Todofy's Mail entry (`MAIL`); Todofy owns mail content and never writes a task.
- Tasks owns task content, planning facts, dependencies, Plan, Focus and time, the GTD days and the weekly review;
  Todofy owns mail. Share code
  only through `packages/` and contracts through root `proto/`. Never import another app's implementation.
- Web and Mac stay in step. Every user-facing feature is in both clients (the web app with `packages/planning-ui`,
  and the native app in [mac/](mac/README.md)) unless [parity/features.toml](parity/features.toml) says why it
  belongs to one. A change that adds or alters a feature updates its entry, marks the code with `feature: <id>`,
  and changes both clients in the same PR, or records a `todo` with a reason; the todo list only shrinks
  (`//tasks/parity:check`). Behaviour both clients compute is pinned by `parity/fixtures`, which both test suites read.
  Both take colours and spacing from the same tokens (the Mac app generates them from `packages/ui-tokens` and the
  web's `styles.css`) and the same generated API types.
- The two clients also look and behave alike, screen by screen: a dialog, menu, page or panel is laid out the same,
  in the same order, with the same words, and acts the same way (what a click opens, what a choice clears, how long a
  notice stays). [parity/ui.toml](parity/ui.toml) names the files that draw each screen in both clients and the
  screen's elements; `parity/ui_lock.json` holds each side's fingerprint. A change to one client's side of a screen
  fails `//tasks/parity:check` until the other client makes the same change in the same PR, or the lock records why it
  belongs to one (rule TASKS-UI-PARITY). Both clients mark the code of each element with `ui: <screen>/<element>`; an
  element one client does not draw yet is a todo, and the todo list only shrinks. Facts both must use (dialog sizes,
  notice times, menu order, date colours) are in `parity/fixtures/ui.json`, which both test suites read. Every dialog,
  popup and menu is listed in `parity/fixtures/surfaces.json` and marked `surface: <id>` where each client opens it;
  the main ones are measured in both clients against the same synthetic task (size, title, fields, buttons), so a new
  dialog or one that drifts fails. How to add a screen, element or surface, and how to picture both clients side by
  side: [parity/README.md](parity/README.md).
- The page and its files open from the device (`@ziyixi/offline-shell`); task data is always read online. Do not add
  offline writes or private-data caching without a real need.
- Todoist is not a task source; no code reads or writes it.
- Preserve imported IDs, archived state, history and source completion counts
  ([what they are](docs/backup.md#one-time-todoist-import)).
- Tasks backs itself up daily into its own bucket `tasks-backups` with the shared backup (`@ziyixi/backup-kit`'s
  `d1StoreHost` in `worker/src/jobs.ts`), keeping the newest 42; `backup_verify` only reads them back. A migration that
  adds a table or column updates `worker/src/backup.ts` (its runtime test compares the schema) and
  `tools/backup-restore.ts`. Keep the automatic empty-database recovery and the older-copy reader covered.
  The gate in `worker/src/gate.ts` protects Tasks calls and TaskInbox. Scheduled writes and reminder migration
  must also wait for recovery. Restore only as [docs/backup.md](docs/backup.md) describes. Home's `backup_now`
  (ops.catalog.v1) starts a manual one beside them; only the newest manual one is kept.
  The newest complete backup also goes to Dropbox through Storage's `BackupObjects` (`BACKUP_COPIES`) from the jobs
  object's Alarm, never while a backup job runs: under the bucket's keys, the manifest last, never overwriting or
  deleting a copy, its state in the jobs object, never in D1.
- Production data changes go only through the Tasks API (etag and request_id) or a committed, tested generator
  with a dry run (as `tools/prepare-goals-import.ts` is; see [Goals](docs/goals.md#annual-notion-import)),
  whose SQL is applied with `wrangler d1 execute --remote --file`.
  Never run ad-hoc SQL against production. Note a Time Travel bookmark or take a backup first.
- Delete a generated secrets file right after the deploy that needed it. Private operator material (snapshots,
  exports, generated SQL) is worked on in a private directory outside the repository and deleted when the task
  ends; what must be kept lives only in encrypted private storage, never in a temporary directory.
- Use synthetic tasks for tests/screenshots. The local preview has ephemeral D1; do not use `--remote` for development.
- Dialog/popover changes need browser checks for first open, cached reopen and asynchronous data arrival.
  Check internal control positions, parent geometry and scroll position, not only the outer dialog height.
  The browser tests run with reduced motion; a popup's box is read with `settledBox` (`web/test/browser/kit.ts`),
  never one `boundingBox()` right after it shows, because Base UI places a popup after it appears.
  User-requested expansion is intentional; loading and closing transitions must not cause a second layout jump.
- Follow the existing independent Actions release. Branch checks do not deploy. Record actual evidence and
  remaining cutover work in the pull request (see root HANDOFF).
