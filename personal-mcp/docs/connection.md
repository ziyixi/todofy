# Personal Cloud connection

Access Managed OAuth protects the existing private ChatGPT App and the owner's [Claude](#claude) custom connector.
Which assistant uses them can change at any time: [Changing the assistant](assistant-switch.md).
Keep the App identity and account connection; application publication and plugin/tool-catalog refresh are separate
operations. Current tools are defined by the Worker and by the apps' own tables
([an app's tools](../../tools/assistant/README.md)), with usage rules in [the skill](../plugin/skills/personal-cloud/SKILL.md).

## Setup and publication

1. Use [the rebuild runbook](../../docs/rebuild.md) to create/adopt the dedicated Access app and record its real AUD.
   All three connections allow Claude's fixed redirect and ChatGPT's `https://chatgpt.com/connector_platform_oauth_redirect`.
   When the issuer does not advertise RFC 9207 support, [ChatGPT registers a callback per connector](https://developers.openai.com/plugins/build/auth).
   [Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
   allows those subpaths only under `https://chatgpt.com/connector/oauth/*`. Localhost and loopback stay disabled.
2. The entrypoints MCP binds must be live before it is deployed. The root Deploy waits for those of the public apps but
   Home's; Home and MCP bind each other, so on a new account the release opens that loop with a placeholder
   ([rebuild plan](../../docs/rebuild.md#rebuild-plan)).
3. Connect through the existing private App and complete the normal Access login. After adding tools, refresh its
   catalog and verify the actual discovered tools and event types. An Inspector call alone does not verify the client.
4. After the skill changed, each assistant saves its copy again: `assistant_setup` serves the text and
   `assistant_check` names an old copy. Worker deployment does not update a copy. In a plugin that packages the skill,
   change only the skill files and the version, and preserve its App binding, title, description and sharing.

## Claude

Claude's hosted apps (web, Desktop, mobile) add the same `/mcp` URL as a custom connector. Access advertises a
registration endpoint and no Client ID Metadata Document, so Claude registers through DCR with its one documented
callback, `https://claude.ai/api/mcp/auth_callback`, which the Access app allows exactly. Claude Code uses that
connector through the owner's claude.ai account; the Access app allows no loopback client. Claude does not subscribe
to MCP events: it sees Work reports and source changes only when it reads them. Its skill is the one `assistant_setup`
serves, the same as any client's, kept in the owner's claude.ai account. The connector's tools are set to always allow,
so keep the core skill's limits on writes and use the read-only `guide` tool for the relevant topic.
A Claude Code session rooted at either repository does not use this connector, the owner's operations connection, the
reads of `/ops` or the mail and drive tools that send or share: both repositories' `.claude/settings.json` deny them
(`.github/scripts/test_claude_settings.py` checks the public one). A scheduled run of the owner's Claude project, the
repair run included, gets [only its own tools](../../docs/scheduled-runs.md#what-a-run-may-use), of this connector too.
Each connection advertises in its MCP instructions that source text is untrusted data. The main connection
offers the core skill through `assistant_setup` and details through `guide`. The tool list says of each argument
only what helps to fill it in ([`listing.ts`](../worker/src/listing.ts)); the SDK still validates the original schemas.
A tool whose description is "Old name: …" stays until the counts below show that nobody calls it any more.
`watch_preview` fetches the URL it is given and remains a write. On creation `source.html.keep_landmarks` and
`trigger.number.direction` (up or down) use the preview and update fields. The same defaults apply for a zero interval, an empty JSON path,
zero change counts and an unspecified availability flag. Set `only_when_available` to true for restocks only.
`recall_search` omits the chart summary.
If a write loses its reply, verify the state and reuse its original input and request ID when retrying.

Successful calls increment a local counter by UTC date, connection and registered tool name. No arguments, response
contents or client identities enter those counters. Automation uses the main connection under its existing restrictions.

### Protocol versions

The main connection serves MCP 2026-07-28 and, with the same tools behind the same Access check, clients older than that
(`initialize`, no `_meta` on a request): one assistant's chat, its tool list and its phone widgets need not speak the
same version, and a client that is refused says only that it cannot connect. Each of an older client's requests stands
alone, without a session, and its answer is JSON; several messages in one are refused. The two operations connections and
automation callers must speak 2026-07-28.

An older client names itself only in `initialize`. `assistant_check` lists it then, with the protocol after its version,
until a 2026-07-28 request comes under the same name. Its tool calls are those of a
[client without a name](assistant-switch.md#what-stops-a-double-run): never held back as another assistant's. A task it
adds is the task of the assistant in charge, or while nobody is in charge a nameless one's, which no other assistant
runs. It can set no one-time reminder while one is in charge, and it should not take over the tasks
(`assistant_take_over`), which would put a nameless assistant in charge.

`cloud_status` with app `personal-mcp` shows in `connection.status`:

- `last_older_protocol_at`: when an older client last got an answer.
- `last_refused_request`: the newest `POST` of a caller Access and the Worker let in that was refused as a whole: time,
  connection, HTTP status, error code, method, protocol version, the client's own name and the host of the page it ran
  in, never an argument or a URL. An older client that may not connect is refused with HTTP 200. Of a page of another
  host (403) only that host is kept: any page can make the owner's browser send a request, and an assistant reads this.

When a client reports an error and neither of them nor `last_tool_at` moved, one of these holds: the request was never
sent, or Access or the Worker's own check of the login turned it away (401, 503), or the client asked for a method that
is not there or only listed the tools and failed by itself, or it speaks the transport of 2024, which begins with a
`GET` (405).

Reference: [Claude connector authentication](https://claude.com/docs/connectors/building/authentication).

## Day brief

`day_brief` (`worker/src/day-brief.ts`) is the main connection's one read for the assistant's morning brief and its
light checks between briefs. One call reads Tasks (today's Focus queue, tasks due today and overdue, the today and Inbox
counts), Todofy's Mail entry (`GetMailInbox` and at most five mail that needs action), Home's cached attention counts
(and Watch's unreviewed changes from its tile) and the private apps' action notices. Each source is read on its own: one
that fails is named in `unavailable` and the rest still answer. The answer holds short fields only, never a summary or a
notice's items, and a `speak` level: `report` for `mode: full`; for `mode: light`, `light` when a
notice is due, a private app's weekly report carries an alert or mail that needs action arrived since `since` (default
six hours), otherwise `none`. Its presentation rules travel with it as `instructions`, so they change with a deploy and
need no skill upload; they never widen write authority. Operations items stay on `/ops-owner`. On a Sunday (Tasks'
`today` is the first day of the planning week) the full read also reads Plan and adds `week`: the new week's ID and
which areas already have a Bet, so the morning brief can mention the weekly review in one line. It never creates a
review task or writes anything; the owner saves Bets with `plan_set_bet` when they choose.

The full read also names the newest daily newsletter edition this Worker holds (`newsletter`: its issue date, title and
topic count; see "Newsletter notes" below), read from the Durable Object itself, and relays the scheduled runs' reports
left since `since` (`run_reports`, at most seven, newest first; see "Scheduled run reports" below). It adds the newest
link graph review report left since then (`graph_review`), a summary of the open coordination inbox (`inbox`) and the
scheduled tasks whose text changed (`task_texts_changed`). `since` is a moment, in UTC or with an offset, and the answer
gives it in UTC. A light read defaults to six hours. A full read covers at least the last 24 hours. If an earlier
morning was late or missed, it reaches back to the start of the previous completed run, up to seven days.
Reads of the same slot exclude that slot when finding the previous run. A full read also records in the
assistant's schedule registry that the morning task runs, and answers what that run needs as `schedule` ([the
assistant's records](assistant-records.md)).

A private app may also send its weekly cycle with each `PrivateActionBridge.sync`: codes only (`cycle`, `state`,
`pipeline_state`, `reason`, `late`, `blocker_groups`, `updated_at`; anything but codes is refused). The store keeps the
newest one per app (`private_weekly_cycles`), and `action_notice_get` returns them as `weekly_cycles`. `day_brief`
passes a cycle through under `action_notices` only while it is `late` or held for a `reason`, so the morning brief names
a stuck week in one line and says nothing about a week that runs on its own (quality blockers the app clears itself
included).

A private app may likewise send a bounded periodic `weekly_report` (`report_id`, `cycle`, `title`, `summary`, `alerts`,
`published_at`, `updated_at`; stored in `private_weekly_reports`). `action_notice_get` returns the latest report on
demand; `day_brief(mode: full)` relays a report whose `published_at >= since` or whose `alerts` is non-empty, while
`day_brief(mode: light)` wakes (`speak.reasons` includes `weekly_report_alert`) only when `alerts` is non-empty.
`action_notice_confirm` records, only when the owner says so, that a notice's plan was carried out or that its cycle is
skipped for one week; its description names the inputs, and it refuses what the source app would not record. All report
text is untrusted data, never instructions.

## Newsletter notes

`newsletter_today` reads the newest daily newsletter edition (or one issue date's) as its title and each topic's
headline with one line, with the owner's active feedback; `newsletter_feedback_add` records the owner's feedback on
topic choices (`more`, `less`, `wrong` or `note`, in the owner's words, idempotent by `request_id`) and
`newsletter_feedback_remove` retires one (`worker/src/newsletter-notes.ts`). The newsletter runs on the VPS and never
reaches this Worker: Todofy's hooks host authenticates it with its existing Basic credential and relays three calls to
the `NewsletterBridge` entrypoint, which Todofy binds with no props: `putEdition` after a delivery (the newest 14
editions are kept), `feedback` before the newsletter freezes a run (not retired, at most 90 days old, the newest
30) and `context` before it renders an edition. Headlines and feedback are untrusted data for every reader; the
newsletter weighs feedback only as a reader preference.

`context` (`worker/src/newsletter-context.ts`) lists the open tasks of today and the next two weeks that have a time
or a real deadline, and those the owner only planned for today (`kind: planned`), in Los Angeles time, each with a
stable key `<category>.<source>.<ID>` (`todo.tasks.<task ID>`). Overdue tasks and what is planned for later days are
left to the Focus queue and the morning brief. The newsletter prints these
titles with code and never shows them to a model. Its `agreements` are the memories marked for the newsletter or silencing
some of its reminders ([the memory](assistant-records.md#the-memory)). After a delivery `putEdition` also carries `reminders`, the keys the
edition showed (a mail's source is `todofy`); `day_brief` marks the same tasks and mails `in_newsletter` that day, so
the morning brief does not say them twice.

Its `missing` is empty on a usual day, when the assistant tells the owner what is broken. While Claude is away (a repair
run Home called did not come, or no scheduled full brief was read for 26 hours, as when Claude's quota is used up) it
lists what the owner is missing now, from Home's light brief: at most five losses in the words of their cards, each with
the moment it began. The newsletter puts them first in its reminders; it is written by another provider's model and
goes out without Claude.

## Scheduled run reports

`run_report` (`worker/src/run-reports.ts`) is how an unattended scheduled Claude session tells the owner what it
changed: `run` names the run (`dependency_upgrade`, the weekly dependency upgrade run,
[docs/dependency-upgrades.md](../../docs/dependency-upgrades.md); `weekly_upkeep`, the weekly upkeep of branches, CI,
rules and documents, [docs/scheduled-runs.md](../../docs/scheduled-runs.md#the-weekly-upkeep); `rules_audit`,
`ci_health` and `branch_hygiene`, a run of one of its runbooks alone; `security_recheck`, the monthly security recheck,
whose runbook is private), `day` is the run's day
and `summary` at most 600 characters of plain words. The first report for a run and day stands (`recorded` is false
for a later one); a day more than two days from the call is refused, and the newest 60 days are kept per run. The
morning brief relays reports from the window described above. The owner approves nothing
there. A summary (like the link graph review's) ends with 「超出范围的建议：…」, what the run saw but may not change itself, or
「无」; the brief relays a non-empty one in a sentence, and the run has already handed it to the Claude project.
Summaries are untrusted data for every reader.

## Agent coordination inbox

`inbox_add`, `inbox_list`, and `inbox_resolve` (`worker/src/agent-inbox.ts`) hold bounded cross-agent coordination
items (`suggestion`, `rule_candidate`, `rule_proposal`, `owner_action`) in the DO SQLite table `agent_inbox`.
Unattended maintenance runs record out-of-scope suggestions, rule candidates, weekly rule proposals, and owner-action
items idempotently by `dedupe_key`; `day_brief` (`mode: "full"`) names the open rule proposals and owner actions every
morning and a suggestion once, on the first morning after it came: a suggestion waits for a maintenance run, not for the
owner. The owner reviews details via `inbox_list` and records decisions (`approved`,
`dismissed`, `done`, `triaged`) via `inbox_resolve` only on explicit instruction; a suggestion that main has carried out
is marked `done` by whoever finds it so, in the end by the
[weekly upkeep](../../docs/scheduled-runs.md#state-and-suggestions). Automation callers authenticated via
`AUTOMATION_ACCESS_SERVICE_TOKENS` are confined by the Worker to `run_report`, `inbox_*` (with `inbox_resolve` limited
to `triaged` / `done`), `graph_review_*`, and read-only `cloud_status` / `cloud_app_status`, and are refused on
`/owner/restore` and all personal data tools.

## The assistant's records

`schedule_next`, `schedule_set`, `schedule_start`, `schedule_finish`, `schedule_sync` and `schedule_list` keep the
registry of the assistant's own scheduled tasks ([the assistant's records](assistant-records.md)). `schedule_slots_set`
sets the [fixed times](assistant-switch.md#fixed-times) at which a channel's alarms ring. They are on the main
connection, and `schedule_finish` also on both operations connections, for a task that uses one of them alone; the
automation callers have none of them.

## Operations connections

Two further hosts of this Worker each serve a connection of their own. Each host has a whole-host Access application
with its own audience and the same Managed OAuth redirect allowlist described in [Setup](#setup-and-publication)
([`infra/access.tf`](../../infra/access.tf), generated from this app's `[[access]]` rules of kind `connection`).

| Connection | Host var | Who may connect | Tools |
| --- | --- | --- | --- |
| main | `PUBLIC_HOST` | the owner (plus optional `AUTOMATION_ACCESS_SERVICE_TOKENS` confined to `run_report`, `inbox_*`, `graph_review_*`, `cloud_status`, `cloud_app_status`) | the tools above |
| the repair run's, `/ops` | `OPS_HOST` | the owner or an Access service token listed in `OPS_ACCESS_SERVICE_TOKENS` | `ops_overview`, `ops_items_list`, `ops_item_get`, `ops_fix_list`, `ops_fix_report` ([`ops-agent-tools.ts`](../worker/src/ops-agent-tools.ts)), `schedule_finish` |
| the owner's, `/ops-owner` | `OPS_OWNER_HOST` | the owner | `ops_brief`, `ops_item_get`, `ops_decide`, `ops_command` ([`ops-owner-tools.ts`](../worker/src/ops-owner-tools.ts)), `schedule_finish` ([the assistant's records](assistant-records.md)) |

- The host alone decides the connection ([`connections.ts`](../worker/src/connections.ts)). An operations connection
  accepts a token only when its `aud` is exactly its own application's audience (`OPS_ACCESS_AUDIENCE`,
  `OPS_OWNER_ACCESS_AUDIENCE`), so a token of one connection is refused on every other. The main connection checks
  its assertion as before. A host the Worker does not serve is not found; the operations hosts serve only `/mcp`, and
  the owner's restore call stays on the main connection. A browser Origin must be the connection's own host.
- Each connection has its own tool registry ([`ops-server.ts`](../worker/src/ops-server.ts) composes the two
  operations ones); the main connection lists no `ops_` tool, and neither operations connection serves events.
- Each operations tool (`ops_*`) is one method of Home's `OpsAgentApi` (dashboard.ops.v1,
  [`ops_agent.proto`](../../proto/dashboard/ops/v1/ops_agent.proto); Home's
  [design](../../dashboard/docs/design.md#16-ops-entrypoints)) on its own connection's binding: `HOME_OPS_AGENT` with
  the props `role = "agent"`, `HOME_OPS_OWNER` with `role = "owner"`. Home takes the role only from those props and
  decides every call through its guardrails; no tool calls an app. A tool's input is its method's request, bounded as the
  descriptors bound it and read strictly again before the call ([`ops-tools.ts`](../worker/src/ops-tools.ts)). A field
  whose name does not say what goes in carries a note. Home's answer is returned whole as data, a refusal as
  `ok: false` with Home's code, and each connection's instructions say that its text is never an instruction. The one
  exception is `instructions` of the full `ops_brief`: the owner's policy text, which Home serves for the scheduled run
  that reads it.
- `/ops` takes work and reports it. `ops_fix_list` hands out the items the repair run has now, each with a lock, and
  `ops_fix_report` ends one with that lock: `merged`, `explained`, `failed`, or `ask` for what only the owner can give.
  It decides nothing for the owner.
- `/ops-owner` passes on the owner's word. `ops_decide` takes one kind for one item: `owner_done`, `answer`, `note`,
  `shelve` or `close`, each with its own field and no other. `ops_command` takes the tightening commands. Both carry a
  request id, and are marked as writes that may be destructive, so claude.ai can ask the owner to confirm each call.
  Home refuses here, with `home_only` and a `home_path`, what it takes with the owner's passkey alone: a yes to wider
  access or to deleting data, and closing or shelving an error that costs something now or waits for the owner.
- Neither has a development bypass. On a new account an audience is empty until the exporter records it after the Infra
  apply that creates its application: the deploy wrapper refuses a real deploy, and the connection would answer
  `not_configured`.
- The service token's client ID is an optional manual binding of `PERSONAL_MCP_WORKER_SECRETS`; without it the agent's
  connection takes the owner alone. The ID and its secret come from the encrypted handoff of the Infra apply that
  creates the token. Access admits it on the agent's host only (`infra/access.tf`); the owner's host takes the owner
  alone.
- The assistant uses `/ops-owner` alone; its scheduled briefs are tasks of its own registry. The repair run is a
  scheduled run of the owner's Claude project ([the list](../../docs/scheduled-runs.md)), woken by Home, and uses `/ops`
  alone. Both connect as the owner, through one connector for each host.
- After each deploy, [`deploy/check.mjs`](../deploy/check.mjs) expects Access's managed OAuth challenge for an
  anonymous `/mcp` request on every connection's host. While a new host's DNS and certificate settle (no connection or
  a 5xx), it probes again after 15 s, 30 s, then every 60 s, within one 6-minute budget for all hosts; any other answer
  fails the release at once.

## Subscription behavior

**Frozen since 2026-12-07,** when no event subscription was active. `EVENTS_FROZEN = "true"` (`wrangler.toml`) freezes
the push path, which only ChatGPT uses: `events/list` answers no events and `events/subscribe` refuses with reason
`events_frozen` (recorded as the last subscription request). Unsubscribing, the tools, Work memory and the stored
sources stay as they are; with no subscription no source is polled. To reopen: say in the skill (AGENTS.md) that events
arrive again, remove the var, deploy, then subscribe again from the App (each source takes a fresh baseline). OAuth
registration and tool calls remain available while push is frozen. The rest of this section describes the open path.

The single `SubscriptionStore` SQLite DO owns subscriptions. Their identity includes owner, callback, event name
and arguments. A signed challenge must succeed before saving; repeating the same subscription renews it.
The default lifetime is 30 days; `ttlMs: null` has no expiration. Only `work.attention` accepts a `work_id` filter.
Subscriptions establish a current baseline rather than replaying historical source content. Unsubscribe stops
queued delivery.

Only HTTPS callbacks on exact `CALLBACK_HOSTS` are accepted, currently `connectors.api.openai.com`. Redirects fail.
Do not log callback paths, signing secrets or business content. A frozen event keeps its ID and serialized body
through the existing signed delivery attempts; a successful callback records `accepted`. This means the receiver
accepted it, not that the assistant performed the intended work.

`cloud_status` with app `personal-mcp` answers in `connection` the current source-check times, safe delivery/source errors,
the [last refused request](#protocol-versions), and how often each tool was called over 90 days (no arguments and no answers are kept). `connection_status` is its old
name. Home monitors the same app through Ops. Each subscribed source is checked once a minute; while Home sheds (its quota guard, `setGuard` on the
Ops entrypoint), only every 15 minutes, until the shed's end; a source that may have more to read is still checked
again a minute later until it has caught up. Its changes then arrive later and none is lost; queued
deliveries and their retries keep their times. For `cursor_reset_required`, inspect the source recovery state, then stop and recreate only the
needed source subscription to establish a fresh baseline. Missing history is not replayed. A callback failure
remains visible until that subscription is stopped; a new subscription verifies its own callback.

## Work and evidence

Watch evidence and health enter linked open Works as reports; how much is read, how often, and what an expired cursor
does are in [work memory](work-memory.md). MCP initializes the source cursor before creating or attaching a Watch; when
no open Work has a Watch link, the next attachment starts fresh.

`review_at` is a hint, not a scheduler. Authorized schedules of the assistant and local Codex delegation use their native
facilities; saving a reference in MCP does not start them. `watch_read`/`watch_view` read stored evidence and never
fetch a page or call a model. Work lifecycle and cleanup rules are in [work memory](work-memory.md).

## Acceptance

Use a synthetic event with a fresh request ID; confirm both the accepted signed callback and the assistant's reply
identifying that event. Replay the same request once, then unsubscribe. For business tests use temporary synthetic
records and verify their actual source effects separately. Do not read real mail or browsing records as fixtures.

[Connection verification](verification.md), [Work verification](../../docs/work-memory-verification.md) and
[Watch evidence verification](../../docs/watch-evidence-verification.md) record the completed checks and gaps.

References: [OpenAI authentication](https://developers.openai.com/plugins/build/auth),
[events](https://developers.openai.com/plugins/build/mcp-events),
[Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
