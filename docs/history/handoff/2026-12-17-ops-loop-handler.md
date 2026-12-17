# Let a policy rule hand an ops item to a scheduled loop

Branch: claude/project-thread-abhu7r
Status: merged
Updated: 2026-12-17
Archived: 2026-12-17

## Done

- A harmless rule of the private ops policy may name a `handler`: a scheduled loop of the owner's project that works
  on the items it covers. Home reads it (`ops-policy.ts` `loopOf`), shows it on the rule the agent reads, never
  approves a code change for such an item itself (a round that escalates it anyway leaves it to the owner), and the
  brief lists those items apart (`handed_off`: loop, opened, until; never a reason to speak).
- Why: a private application's quality alarm went to the fix runs, which cannot read its wrong samples and whose only
  fix, a new extraction, resets the alarm's measurement; that application's daily review loop works on it instead.
- Proto `dashboard.ops.v1`: `Disposition.handler` (13), `HandedOffEntry`, `HandedOff`, `ReadBriefResponse.handed_off`
  (15). Personal MCP's `ops_brief` description names the new part. Design: `dashboard/docs/design.md` §11.

## Remaining

- The private policy names the loop on its rules and Duet's full report states it: a private change pinned after this
  merges (Home's parser must be on main first), in progress on the same branch name.

## Merge order

This PR first, alone. The private policy that uses `handler` follows in a later pin.

## Evidence

- Home worker: tsc and all 905 unit tests pass locally (new cases in `ops-policy.test.ts`, `items-brief.test.ts`,
  `ops-agent.test.ts`; the auto-approval case fails without the new check). Personal MCP: tsc and 166 tests pass.
  `buf format` and `buf lint` clean.

## After release

- Nothing changes until the private policy names a loop: no rule has a `handler` yet, so `handed_off` stays empty.
