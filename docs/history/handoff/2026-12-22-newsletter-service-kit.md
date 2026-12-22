# The Newsletter on the service kit

Branch: claude/project-thread-2i38zi
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `python_service_image` makes the images of both Python services, on the kit's `service_image`. The identity, health
  check and entry point files each had are gone, one identity tool serves the Go services too, and the Newsletter's lists
  of single files in BUILD are gone with them (3,050 lines to under 600).
- `[deployment]` and `[[jobs]]` in `newsletter/app.toml` say how the engine, its configuration sync and the daily job
  run; the five hand-written manifests and the hand-written release job are deleted. The generator learned a stop
  command, a start limit, several volumes, further programs, whole Secrets and `once_per = "day"`.
- `[[dependencies]]` names the Model Router and Todofy with the limits the code has, and a test compares the two.
  `no_proto` and `host` are new, for an address that no proto service describes.
- `newsletter/faults/` runs the real engine while the Router, the mail service, Todofy, a feed, Notion or the login keys
  are silent or fail, or the engine is killed: 13 tests.

## Faults found

- While the Router was silent the engine did not start, so an edition that was ready could not be sent either. It starts
  now, and the drain that a release left behind is reopened when the Router answers. The new test fails on the old code.
- `vps_service` sorted the ports of a service, so its first one was not its main one.
- A test of the Codex gateway's looked at a moment too early on a busy machine.

A call that waits for a model holds up nobody else here (the gateway's fault): all of them are asynchronous.

## Differences of the generated manifests

All fields were compared with the hand-written ones, and the Flux objects are the same, so nothing has to be applied by hand. Meant: the root file system is read-only for every program, the
engine has no host port any more (8765), and some names changed (volumes, the init container, the job's container).

## After the release

In [newsletter-live-checks](../../../handoff/newsletter-live-checks.md).
