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
   does a name on that list that did come back. The rows are read before `works()` uses the app, which may then change
   them.

Nothing leaves the machine: a request to a host that no fake answers is refused and logged. A service that outlives the
account besides Dropbox, such as a webhook's receiver, is the app's own (`outside` in its file). All data is invented.

`report.json` in the test's outputs says for each app which copy it came back from, how old that was, how long the owner
and the app needed (in the account's time) and what was gone; `old-account.log` and `new-account.log` are what the
Workers logged.

## Files

- `src/drill.test.ts`: the phases and the comparison. `REBUILD_ONLY=money,links` (`--test_env`) looks at these apps only;
  `REBUILD_WORKERS=storage,home,money` also runs only these Workers, which takes seconds while an app's file is written.
- `src/cloud.ts`: the account; `src/dropbox.ts`: Dropbox; `src/outside.ts`: the servers of the origins outside;
  `src/state.ts`: what an account holds.
- `apps/<app>.ts`: one app (`AppRebuild` in `src/account.ts`): how its data gets in, the owner's step, what shows that it
  works, and what may be lost.

A new app with data adds its file in `apps/` and its Worker in `BUILD.bazel`.
