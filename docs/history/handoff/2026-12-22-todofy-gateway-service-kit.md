# Todofy's two Workers on the service kit

Branch: claude/project-thread-dhdwco
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Todofy's Workers, `todofy-core` and the gateway `todofy`, are built, checked and released by the kit's macros. An app
  can now have a second Worker: `worker_app(parts = [...])` and `worker_part`; `worker_faults(beside = ...)` runs the two
  together. No Worker is left outside the kit, so `test_service_kit.py` has no list of old apps any more.
- The gateway's login, its owner API, its status and its answers to errors come from the kit and its plugins; the core's
  status, its operation runs' answers and its second copy use the plugins too. Every call to another service has a time limit.
- `todofy/gateway/faults` runs both released Workers: the database, the newsletter or Home is silent or refuses, a login
  key is wrong or unreachable. It found that a silent database held Mail Hero's webhook and Home's status until the
  caller gave up; both now end in time.
- Deleted with it: the gateway's own router, login and error answers, the hand-written build files of the web UI, the two
  release wrappers in Python with their tests, Todofy's special cases in the shared release code, and the tests of a
  processor limit that no longer applies.
- What reads different from outside: the owner host answers `/health` without a login, a host the gateway does not know
  gets a plain 404, and an operation run's times are written with milliseconds, as in every other app.

## Left as it is

- The run ledger and the backup format of the core stay their own: moving them changes stored data.
- Two Workers stay two. One Worker would need the Durable Object moved.

## Checks after the merge

- Deploy releases both Workers in one job, the core first; Home shows Todofy as before, without a new item.
- The next mail is summarized, the owner page opens, and the next daily backup and its copy finish.
