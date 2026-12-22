# Newsletter console boundaries

Follow root `AGENTS.md`. The console is a read-only owner view of Newsletter, not a second engine or a control plane.

- Newsletter's SQLite database is the record. The owner's notes hold only an archive of it: never present them as a
  source, a pipeline stage or a place to edit, and call a copy stored only when `GetArchiveStatus` says so. The console never writes, runs, sends, retries or syncs anything.
- Owner HTTP uses root `proto/newsletter/ui/v1` through the shared transcoder and client, and shared edge-auth JWT
  verification before anything else. GET and HEAD only; add Origin + CSRF before introducing any mutation (none is
  planned).
- The Worker has no storage bindings and no credential of its own. Its owner identity is Home's, taken by the deploy
  wrapper as exactly `ACCESS_OWNER`/`ACCESS_OWNER_ALIASES`; never let another of Home's values reach it. Upstream it
  sends only the assertion it has just verified (`cf-access-token`, read by edge-auth's own token rule), never follows
  a redirect, never parses or echoes Newsletter's answer, and never logs the assertion. Keep answers within
  `MAX_ANSWER_BYTES`: each MiB costs up to about 1.5 ms of CPU (`worker/test/runtime/cpu.test.ts`).
- Its `Ops` entrypoint (contracts/ops-v1) answers Home's service binding only, never a public route: `status()`
  reports the console's own availability from its configuration and static assets, reads nothing from Newsletter
  (the engine's status is Fleet's), writes nothing and refuses `setGuard`.
- Model, feed and mail text is untrusted: render it as text, link only http and https URLs outside any frame, and
  show mail HTML only in a sandboxed frame with no scripts and no network. `dangerouslySetInnerHTML` is lint-banned.
- Logs carry request IDs, method names, status classes and durations only: never a path value, query, body or token.
- UI: Chinese text, the shared warm-paper tokens (no colours of its own), light only, every state a shape and a
  word; restrained and simple. The first screen is charts from `packages/ui-charts` that fit 1440×900; a detail
  opens in its one window, chart first, and clicking inside changes that window. No list of things to do: those are in Tasks.
- Synthetic data only in tests; no production inputs. Deploy only through the authorized main Actions release (the Deploy workflow).
