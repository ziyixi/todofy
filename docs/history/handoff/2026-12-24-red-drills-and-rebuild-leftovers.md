# Five red drill runs, and what the rebuild left over

Branch: claude/project-thread-oqj00d
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

The New account drill was red five times on 2026-12-24, each time in another test, and green when run again. Five causes:

| Run | Test | Cause and change |
| --- | --- | --- |
| 51575384831 | `//books/worker/test:runtime_test` | `Body is unusable`: an answer waited unread while the test asked for another. The harnesses of Books, Money, Fleet, Model Router and Personal MCP now read each answer at once (`readAtOnce`) |
| 51580839259 | `//mailsort/faults:fault_test` | A fault of Mailsort itself: a setting saved while a pass ran took effect five minutes later, since the pass set the next time over the one the save had asked for (`mailsort/worker/src/state.ts`) |
| 51571641508 | `//tools/rebuild-drill:drill`, Home | The drill lost cron triggers: one that came due in the machine's own time between two steps never fired. It now fires all that came due since it last looked (`src/cloud.ts`) |
| 51610789570 | the same, Personal MCP | The drill counted the machine's time as the account's, so a limit of 5 seconds could be over after a few steps. It now counts the time it moved itself; once that is over, the account's time stands and a slow machine gets 10 seconds more |
| 51660289249 | `//tasks/faults:fault_test` | A new store that waits for a silent Storage opens after an hour, but refuses a write that comes while it looks. The test wrote only once more. Tasks and Links now share `firstWrite` (`tools/backup/testing`) |

An independent review of the Mailsort change found that a model selected while a pass was at work could be put off by that pass, for up to
the rest of the month (`worker/src/pipeline.ts`, `reselected`). It is asked at once now.

A drill that waits in vain now shows the end of the apps' log, and a cron trigger whose Worker failed stands in it.

## Tests that did not show the week

"… for a week without Dropbox" (Memory, Money, Piano, Flows) looked only within the first hour of a new store, in which
every store refuses anyway, so they did not show the week. They now pass that hour first (`pastFirstHour`,
`tools/backup/testing`), and fail when `expecting` in `packages/backup-kit/src/store.ts` forgets the patience.

## The rest

- `packages/backup-kit`: a restore whose bucket fails waits half a minute before it repeats a step, instead of using up
  its tries within seconds. A test holds that a store never starts over empty while its newest manifest is gone.
- `limitedBucket` stands in `@ziyixi/worker-kit/dependency`, so the job, the check and the restore of backup-kit no longer
  import the second copy's plugin.
- `tools/service-catalog/inventory.py`: `first_deploy_pending` ends by itself once the first deployment's IDs are recorded.
- `tools/cloud-bootstrap`: a generator that fails ends `cloud` with `INVENTORY_GENERATION_FAILED`, not a traceback. A
  private input may bring the digest of the webhook token the restored Mail Hero sends, and then no other token is made up.
  A login or token beside a digest that does not accept it, or a second login under `vps`, is refused
  (`INTEGRATION_CREDENTIAL_MISMATCH`), and so is a field that still holds the example's `<...>` (`PRIVATE_INPUT_UNFILLED`).
  Settings of the trigger that the installer does not know are dropped and named, as the Newsletter's are.
- The recovery vault's tool in the private repository fills that private input (`bootstrap-input`, docs/rebuild.md step 2).

## Evidence

- Mailsort's new fault test fails without the change ("not logged: mode live" after 10 s) and passes with it.
- The four week tests fail with the patience taken out of the store.
- With the store's patience cut to 50 ms, the Tasks and Links backup tests failed 8 of 8 times before and passed 8 of 8 now.
- The whole drill passed here on a machine kept busy beside it, started at 11:17 UTC like the red run.
