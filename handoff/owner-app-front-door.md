# Owner-app auth preset and shared front door

Branch: claude/project-thread-b2kqyz
Status: in-progress
Updated: 2026-12-10

Step 3 of the shared-components plan (S3 rule: a second user moves code into `packages/`).

## Done

- edge-auth owner-app preset (`packages/edge-auth/src/owner-app.ts`, SPEC.md §5.4): `ownerAppPolicy`,
  `ownerAppOrigins` and `createOwnerAppAuth` (one verifier per isolate; readonly arrow properties so they can be
  passed around unbound). Mailsort, Watch and Recall build their checks from it; Links, Tasks and Home take the policy
  and Origin list and keep their own extra checks. Same values as before (case-insensitive owner, nbf 60 s, header
  then last cookie, 10-minute key cache with a 60-second refresh cooldown, loopback-only development bypass).
- edge-auth machine-only policy: no owner, no aliases and at least one listed service token accepts only those
  tokens (`owner: ''`, `serviceToken` set). For a hostname only machines reach; it lets a private application's
  gateway drop its own JWT code (next item).
- `packages/worker-kit` (`@ziyixi/worker-kit`): `createFrontDoor`, the front door of an owner-app Worker whose API is
  answered by one Durable Object: health, login and re-login, `/api/csrf`, CSRF and body limit before the body is read,
  forwarding with the request ID (and dropped headers), `/api` NOT_FOUND, the development clock, static files with
  cacheable hashed assets, private headers and one log line per refusal. Hooks keep the app-specific paths: Recall's
  machine routes (before the login) and Dropbox callback, Mailsort's retired v1 API (410 RELOAD_REQUIRED).
- Mailsort, Watch and Recall `http.ts` now configure the kit; route order and answers are unchanged (the apps' core,
  runtime and smoke tests pass unchanged).
- Copy baseline: source lines in copies 4,499 → 4,134 (Mailsort, Watch and Recall front doors and auth adapters).
- Runtime tests get the kit links through each app's `runtime_helpers` (the harness bundles `src/index.ts`).

## Next

- A private application's gateway verifies the Access JWT with its own code: move it to edge-auth (private
  repository change, then the pin).
- Later steps of the plan: `tools/worker-test` (runtime harness), ui-shell owner client, Python Access + jobkit,
  backup kit.
