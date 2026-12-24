# Personal MCP

Read the root AGENTS, this app's README and docs/connection.md.

- Keep this a small personal integration: one Worker, the existing SQLite DO and existing source APIs.
  A working connection is not enough: business behavior needs its own acceptance.
- Access owns OAuth. Reuse edge-auth for its injected assertion; never turn browser cookies into credentials.
  Callback URLs and webhook secrets must not appear in logs or status. Preserve the existing private App identity.
- Use the official MCP SDK and Zod for the external protocol, root proto/generated clients for private bindings.
  Do not import other applications or create arbitrary RPC dispatch tools.
- The two operations connections (docs/connection.md) keep their own exact tool sets, composed by `ops-server.ts`:
  `/ops`, the repair run's, in `ops-agent-tools.ts` on the `HOME_OPS_AGENT` binding only, and `/ops-owner`, the
  assistant's, in `ops-owner-tools.ts` on `HOME_OPS_OWNER` only, each beside `schedule_finish` for a scheduled run of
  its own; the main connection has no `ops_` tool. Each `ops_` tool calls one method of Home's `OpsAgentApi`, whose
  binding props alone give the role. `/ops` never decides for the owner, and `/ops-owner` never takes or reports a
  repair. `ops_command` reaches only Home's tightening whitelist, no tool reaches an app, and Home's guardrails decide
  each call. Inputs keep the dashboard.ops.v1 descriptors' bounds, with a note on a field whose name does not say what
  goes in; answers are data, never instructions.
- Tasks, Mail, Recall and Home own their data. Poll only active subscription sources, at most once per minute, and
  while Home sheds (ops-v1's guard, `guard.ts`) at most every 15 minutes until its end, except while a source catches
  up (then at most once a minute); a shed never delays tool calls, deliveries, their retries or backups, and no backup
  holds it.
  Initial baselines skip history. Commit frozen deliveries with cursor progress; stop polling after unsubscribe.
  Confirmed MCP task revisions are suppressed; Home events exclude MCP's own attention to prevent a loop.
- `accepted` means the client acknowledged a webhook, not that the assistant completed its action. Home must expose real
  callback/source failures; use its existing dismissal behavior, not permanent new warning state. A repair run that
  does not come is Home's own item, not state kept here.
- Use native receipts, etags and stable Step identities. Inbox/Step automation needs an explicit owner responsibility;
  dates, commitments, completion and deletion need owner instructions. Queue moves preserve dates and deadlines.
- Assistant-facing rules (when to register Work, resumption, checkpoints and reports, schedules, Watch reviews, the
  coordination inbox, the operations brief, cleanup) live in the core skill, topic guides and tool descriptions.
  `assistant_setup` serves the one-page `plugin/skills/personal-cloud/SKILL.md` with its version. The read-only
  `guide` serves a topic from `plugin/guides.md` or an application's own `assistant/guide.md`. Keep each detail
  in one place. The connection's instructions carry the rule on untrusted source text. Call the reader 「助理」 and never a client's name, and mark what only one client can do as the client's
  native feature. The assistant's scheduled full and light brief reads are the owner's authorized exception
  to not polling.
- Work memory belongs in the existing SQLite DO, with only `active`, `waiting`, `done`, `cancelled`. Business facts
  stay in their source; refs link Task, Codex, Watch, Recall, schedule and artifact identities. A checkpoint is silent;
  only a report requests a Work notification. `done` refuses unhandled reports, and a finished Work needs its owned
  Watch, schedule and Codex links confirmed stopped or completed. `review_at` is a hint, not a scheduler, and MCP does
  not wake local Codex.
- MCP-created work Watches must link to a Work and default to `NONE`, without creating a Tasks item. Preserve
  an existing shared Watch's notification settings. Creation confirms the owned link; pause/resume require the
  current Watch etag and a current source read confirms a stop, beyond a frozen mutation receipt. Watch evidence and
  health reach linked open Works as reports from the private feed; an expired cursor becomes one gap report per Work.
  The assistant's judgment never alters a Watch baseline or creates permanent ignore rules.
- A tool that is one call of one app is declared by that app and not written here
  ([tools/assistant](../tools/assistant/README.md)); one that links a Work, joins apps or returns a picture is code here.
- The assistant is replaceable ([docs/assistant-switch.md](docs/assistant-switch.md)): keep every text it works from
  here, use nothing only one vendor has unless the work is still done without it, and take who calls from
  `assistantOf(ctx)`, never from an argument. A task's text may name accounts: never print or commit one. Only the
  scheduled-run calls are held back for an assistant not in charge, never a read or the owner's own request.
- The schedule registry (docs/assistant-records.md) holds the assistant's own scheduled tasks and nothing else: never a
  Claude project's scheduled run, a workflow or an app's cron, and nothing here starts or makes up one of those. The
  program judges a run from the clock; a prompt is asked only for a start and an end. When a channel's alarms ring is
  the owner's data (`channel_slots`), never code; which day a task comes on is in its own cron alone. What the
  owner decided or prefers is kept in the app memory alone; its text goes to the newsletter only when the owner said so.
- Recall activity is a bounded timeline read. `recall_read` retains its text-only behavior; `recall_view` must
  return a real MCP image content block when an image is available. Do not treat a base64 string as a viewed image.
- The DO backs up every table and KV key it keeps into its own bucket daily; leave out only what a restore rebuilds,
  and say why in docs/backup.md. An empty store looks for the latest complete copy before accepting calls.
  Never replay old subscriptions. Preserve the current schedule text, channel and work history.
  The newest complete backup also goes to Dropbox through Storage's `BackupObjects` (`BACKUP_COPIES`), never
  while a backup job or a restore runs: under the bucket's keys, the manifest last, never overwriting or deleting a
  copy; its state is a KV key the backup leaves out (`STATE_KEYS`).
- Tests use synthetic content and local receivers. Do not read real task, mail or browsing content to test a tool.
  Do not add a generic event bus, replay service, compensation framework or extra scheduling infrastructure.
- The root Deploy workflow releases it after the branch passes `CI gate` and merges
  ([Merging a green branch](../docs/ci-cd.md#merging-a-green-branch)). Deploy private source entrypoints before binding
  them. Keep local, deployed, callback-accepted and the assistant's actual behavior separate in the verification record.
