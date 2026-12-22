# Home reads its ops policy at run time

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

A changed ops rule, policy value or prompt used to wait for the pin's CI on main, the private lane and Home's release.
Now the Settings workflow compiles the policy of the private commit that main pins as soon as the pin moves, and writes
it into Home's own D1. Home reads the row at most once a minute, checks it with the parser it always had and falls back
to its release's policy (design §13).

- The D1 database `home` was declared one change earlier, so its id is recorded here and the interim entry in
  `config/account-resources.toml` is gone.
- `tools/settings/d1-settings.mts` holds the row writing that Model Router's push script had; both scripts use it.
- The release still attaches the policy as secrets: a new account, a missing row or a refused one falls back to them.

After the merge: Home's release applies `migrations/0001_settings.sql`; until then the Settings run reports `waiting`,
and its next hourly run writes the row.
