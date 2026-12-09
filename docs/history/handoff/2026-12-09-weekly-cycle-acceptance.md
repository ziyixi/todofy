# Weekly cycle in the morning brief

Branch: none
Status: merged
Archived: 2026-12-09

## Done

1. After the private lane releases this pin (the private app's control sync now sends its weekly cycle codes), a
   live `day_brief({})` shows `action_notices.weekly_cycles` with the current cycle.

Observed 2026-12-09: a live `day_brief({})` showed `action_notices.weekly_cycles` with the current cycle. Since the
quieter morning brief (2026-12-09) `day_brief` passes a cycle only while it is late or held for a reason; the
remaining check is in `handoff/quiet-brief-acceptance.md`.
