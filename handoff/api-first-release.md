# The entry for programs after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: api, dashboard, storage
Check: owner: none; an agent looks at Home's backup items for api after four days

## Done

- 2026-12-22: released, and a call without a key is refused. Its bucket, its login application, the bypass for the
  programs' addresses and its store are on record.

## Remaining

1. On the live page: make a program that may read, call `/directory` and one method with its key, ask `/mcp` for its
   tools, stop it, and see the next call refused.

## After release

- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and the app in
  Storage's next monthly drill.
