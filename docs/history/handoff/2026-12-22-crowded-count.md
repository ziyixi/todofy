# Count the waiting branch runs, and read test answers at once

Branch: claude/project-thread-ckix7m
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `tools/bazel/ci/branch_slots.py` counts a branch run whose jobs all wait for a shared runner (GitHub calls it
  `pending`). It left them out, so the more runs waited, the less crowded the account looked, and the next push took
  jobs of its own ahead of them.
- `tools/worker-test/worker-test.mts` has `readAtOnce`, which Home's harness already had for itself: the answer's body is
  read when it arrives. The Tasks, Watch, Links, Recall, Mailsort, Storage, Newsletter console, gateway and Home
  harnesses answer their tests through it.

## Evidence

- 2026-12-22, 04:25Z: seven branch runs were `pending`. Two pushes at 04:05Z and 04:13Z counted 9 runs, one short of
  crowded, and started ahead of a run pushed at 03:56Z that had six jobs waiting.
- `runtime_tasks_test`, "two tabs completing a recurring task", failed once on CI with "Body is unusable". Miniflare's
  `dispatchFetch` answers `new Response(response.body, response)` and drops the first Response; undici cancels its body
  when that one is collected unread. With a forced collection between the answer and the read, 20 of 20 bodies were
  lost; read at once, none of 20.

## After the merge

- During the next burst, the `BRANCH_SLOTS` lines of runs pushed minutes apart should agree on `crowded`.
