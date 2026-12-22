# The rebuild drill

`bazel test //tools/rebuild-drill:drill` loses the whole Cloudflare account and gets it back. It runs every app's
production bundle in one workerd, bound to one another as their `wrangler.toml` files say, over a clock the drill moves:

1. **The old account** lives a day. Each app gets invented data through its own interfaces, backs itself up, and Storage
   puts the second copies into a fake Dropbox.
2. **The account ends.** Its databases, buckets and objects are deleted. The code and Dropbox are left.
3. **The new account** starts empty: the releases first, three hours later the owner connects Dropbox. From then on the
   drill does what [the runbook](../../docs/rebuild.md) tells a person, each step once, until every app serves again.
4. **The comparison.** Every row of every D1 database and Durable Object and every R2 object of the old account must be in
   the new one. What does not come back is named in the app's file with the reason; anything else fails the drill, and so
   does a name on that list that did come back.

The parts that are no Worker live beside the account: the KV store and Newsletter with the platform's backup job as their
real programs on an empty disk, and the two code repositories in a folder that stands for GitHub. They reach the
account's Storage over HTTP, with keys derived from a report key that the new account gets anew. Their jobs run when the
data is put in and take this machine's clock, so the report's age of their copies is only how far the account's clock
moved on since; in production a copy of the KV store is at most an hour old and the others a day.

Nothing leaves the machine: a request to a host that no fake answers is refused and logged. All data is invented.

`report.json` in the test's outputs says for each app which copy it came back from, how old that was, how long the owner
and the app needed (in the account's time) and what was gone; `new-account.log` is what the Workers logged.

## Files

- `src/drill.test.ts`: the phases and the comparison. `REBUILD_ONLY=money,links` (`--test_env`) looks at these apps only;
  `REBUILD_WORKERS=storage,home,money` also leaves the other Workers out of the account, for a quick look on a small
  machine. Storage is always needed, and so is Home for an app that is a Worker: its round every half hour is what wakes
  a new app for the first time.
- `src/cloud.ts`: the account; `src/dropbox.ts`: Dropbox; `src/state.ts`: what an account holds; `src/vps.ts`: a
  program on the VPS.
- `apps/<app>.ts`: one app (`AppRebuild` in `src/account.ts`): how its data gets in, the owner's step, what shows that it
  works, and what may be lost.

A new app with data adds its file in `apps/` and its Worker, or its program on the VPS, in `BUILD.bazel`.
