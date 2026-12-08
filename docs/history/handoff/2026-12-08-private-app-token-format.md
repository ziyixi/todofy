# Second private application accepts current service token secrets

Branch: claude/project-thread-xh47t6
Status: merged
Archived: 2026-12-08

## Done

- The `private` gitlink moves to the private commit that lets the second private application's operations release
  accept Cloudflare Access service token secrets in the format issued since 2026-08-26 (`cfast_` prefix) as well
  as the older 64-hex-digit one. Its release had stopped at that format check.

## Evidence

- The private unit tests for that release run through the pinned source on this branch's CI gate.
