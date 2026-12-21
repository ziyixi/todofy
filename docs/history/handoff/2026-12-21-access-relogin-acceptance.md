# Access re-login: the first real refusal

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: edge-auth, dashboard
Check: owner: observe next Access token refusal redirecting cleanly to Access login

## Remaining

1. The next time Access lets a page load through with a token an owner app refuses, the browser goes back through
   Access and lands on the app, instead of the JSON 401. If the "需要重新登录" page appears instead, its 原因 line
   carries a fixed code (`expired`, `unknown_key`, `audience`, `not_owner`, ...), and Home's log line has the same
   `detail`: fix the cause that code names (packages/edge-auth/SPEC.md §5.6).
2. The private app's owner UI still answers a refused page load with JSON; wiring `accessRelogin` there is a change in
   the private repository, with its own pin.

Archive this file once 1 has been observed (a report or a log line with `detail`).

## Disposition

The outstanding checks moved to `handoff/auth-security-live-checks.md`. Consolidation does not establish live acceptance.
