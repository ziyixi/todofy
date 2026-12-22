# Home on the service kit

Branch: claude/project-thread-tw6fjk
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Home was the last large Worker that wrote its own build files, login and request entry. The rules of its operations, agent
entry points and approvals did not change: no file of `guardrails/`, `items/`, `ops-agent.ts` or `ops-policy.ts` did.

## Done

- **Build files:** one macro call per directory; about 4,200 lines of target lists are gone. `web_sources`
  (`tools/service-kit/web.bzl`) is the macro for a web UI's sources, which the other apps still write by hand.
- **Login and requests:** `dashboard/worker/src/http.ts` is a call of `ownerService` with two proto services. The kit learnt
  three things for it: a list of services in one API, an API the Worker answers itself (an unknown path and a wrong method
  are refused before CSRF is asked for, and a body without a length is read up to its limit only), and the log line's
  `detail`, which names the check that refused a login. Home's tests of its answers changed only in how they call it.
- **Dependencies:** `dashboard/app.toml` names all 23 services Home calls with their limits. The 18 behind the status tiles
  are generated from the apps' entries (`catalog.py`, region `ops-dependencies`).
- **Limits:** a backup bucket or a settings database that never answered held every round of Home until the platform ended
  the call. Home now waits 30 s and 5 s (`dashboard/worker/src/dependencies.ts`).
- **Fault tests:** `dashboard/faults/` runs the released bundle while each app in turn is silent, slow, failing or wrong,
  while every one is silent, and while each store is; it counts at most 30 calls to other Workers and 60 in all in a round.
- The backup bucket's binding is `BACKUPS` as in every other app; the bucket itself is still `home-backups`.

## What other apps notice

- An app on `ownerService` answers a POST to a read-only path with 405 where it answered 403.
- Home answers its own host only, as those apps do; any other host gets 404 where it got 401.

## Not taken

- The `status` plugin: Home is the one that asks. `notifications`: Home's reminders are its own incident inbox.

## After release

- Home's pages, one round of checks and the next daily backup look as before.

## Next

- The other apps' `web/src/BUILD.bazel` move to `web_sources` in a pull request of their own.
