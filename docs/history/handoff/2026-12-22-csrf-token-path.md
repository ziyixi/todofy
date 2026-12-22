# Remove the last paths that gave out the old write token

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

Links, Mailsort, Recall, Tasks and Watch still answered a static token (`/api/csrf`, `/_/api/csrf`, `/api/tasks/csrf`) for web
pages from before the fixed header `X-CSRF-Token: 1`. The window for those pages closed with the others on 2026-12-11, when
the same reply of Mail Hero, Home and Todofy went. No page, native client, script or other service asks for it.

## Done

- The reply is gone from the shared front door (`packages/worker-kit`), with its switch `csrfToken`, and from Links' and
  Tasks' own routes. The paths answer each app's NOT_FOUND, after the login check like every other path.
- The tests send the fixed header instead of asking for a token first. The CPU tests of a fresh isolate's first request
  use an unknown `/api` path, which passes the same login check.
- The comments of the proto files, `packages/edge-auth/SPEC.md` and the design documents describe the fixed header.
- `packages/go-service` refuses a query on a method that reads a body, like the Worker kit. It used to ignore the query.

## After the release

A write in each of the five apps works as before; the old path answers 404 to a signed-in owner.
