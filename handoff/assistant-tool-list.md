# A shorter tool list for the assistant

Branch: claude/project-thread-cq8grk
Status: in-progress
Updated: 2026-12-24
Area: personal-mcp

The texts and schemas of the assistant's tools fill its context in every conversation. This branch makes them shorter
without taking anything away, and lets the owner's side read how often each tool is called. It waits for the owner's
more urgent work; the draft is complete enough to go on from, and its tests have not been run.

## Done, as a draft

- `worker/src/listing.ts` leaves out of `tools/list` what a schema says without need. The checks of a call stay as they
  are. The main list went from 90,947 to 69,572 bytes, the operations connection from 13,026 to 10,034.
- `connection_status`, and `cloud_status` for `personal-mcp`, answer the calls of each tool over 90 days.
- Five pairs of reading tools have one name: `cloud_status` with `app`, `work_list` without a state, `work_get` with
  `export`, `schedule_list` with `task`, and the own status in `cloud_status`. The old names still work and say so.
- `tools/assistant/compile_tools.py` takes a table `words` for shorter parameter texts of an app's tools.

## Remaining

- Tests: the tool counts and names in `gate.test.ts` and `ops-gate.test.ts`, the merged tools, `listing.ts`, the calls.
- `tools/assistant/README.md` says nothing of `words` yet. `plugin/guides.md`, the skill and the docs still use the old
  names (`work_context`, `work_export`, `cloud_app_status`, `connection_status`, `schedule_text_get`).
- The skill allows an old alarm of one channel to call `schedule_next({})`. Only an assistant with a single conversation
  may do that. Change it together with the names, so that the skill is saved again once.
- Later, once the counts show that nobody calls them: delete the old names.

## Merge order

None. The files of the alarms (`alarms.ts`, `alarm-tools.ts`, `cron.ts`) are changed on another branch.
