# A shorter tool list for the assistant

Branch: claude/project-thread-cq8grk
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24
Area: personal-mcp

The texts and schemas of the assistant's tools fill its context in every conversation. This branch makes them shorter
without taking anything away, and lets the owner's side read how often each tool is called.

## Done

- `worker/src/listing.ts` leaves out of `tools/list` what a schema says without need. The checks of a call stay as they
  are. The main list went from 91 KB to 69 KB, the operations connection's from 13 KB to 11 KB.
- `connection_status`, and `cloud_status` for `personal-mcp`, answer the calls of each tool over 90 days, or since the
  counting began.
- Five pairs of reading tools have one name: `cloud_status` with `app`, `work_list` without a state, `work_get` with
  `export`, `schedule_list` with `task`, and the own status in `cloud_status`. The old names still work and say so.
- `send_test_event` is not listed while events are frozen, as nobody can be subscribed then.
- `tools/assistant/compile_tools.py` takes a table `words` for shorter parameter texts of an app's tools.
- The skill, the guides and the documents use the new names. The skill also says that only an assistant with a single
  conversation takes tasks without a channel, and that after `schedule_set` the alarms are compared with the whole list.

## Evidence

- `//personal-mcp:check`, the tests of the tables and `//handoff:check_test` pass.
- 130 invented requests with stand-ins of the connections, asked of a small model that is given all tools at once: 128
  right with the new list, 124 with the old one, and a fifth less context at the start (38,400 tokens instead of 49,000).
  When it looks tools up on demand, three runs gave 307 of 390 with the new list and 315 with the old one. The one miss
  that came back only with the new list, a new scheduled task left without its text, is fixed in `schedule_set`.
- Two reviews, of the texts and of the code, found seven places that said too little; all are fixed.

## After release

Deleting the old names is its own [follow-up](../../../handoff/assistant-old-tool-names.md).
