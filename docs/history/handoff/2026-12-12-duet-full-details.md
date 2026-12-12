# Duet shows every ops item in full

Branch: claude/project-thread-1jbuz6
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Owner 2026-12-12: Duet is the owner's own channel, so nothing in it is hidden behind "details only on Home".
  `ops_brief` lists items of the security class in `needs_owner` and `new_critical` like any other, with their signal
  code and `security: true` (the `security` counts are always 0 now), lists every write in the window, the fix runs'
  work on them and their waiting changes, and shows a failed round's own code (`health.last_round.code`). The owner's
  `ops_item_get` shows every item in full, a security item too (no decision token, each option `home_only`), with
  `detail`: the item as the agent reads it (evidence, times, attempts, rule, newest runs). New proto fields are
  optional (`OwnerItemView.detail`, `NeedsOwnerEntry.security`/`code`, `CriticalItemEntry.security`,
  `RoundResult.code`).
- Only Home decides a security item still; a decision on one through Duet answers `security_home_only` but no longer
  lowers the command switch (its etag now comes from the owner's own read).
- A recovered item is never `new_critical`, of the security class too (the doc already said so; the code counted a
  recovered security item). Home closes a recovered security item like any other (six hours away, after a full read),
  so none waits on the owner for a problem that went away; without a valid policy nothing closes, and the web keeps
  such an item among those waiting.
- The served Duet prompts (version 6, private repository) and the Personal MCP tool descriptions and skill copy say the
  same. No private-name guard sits on Duet's answers; the public-text guards are unchanged.
