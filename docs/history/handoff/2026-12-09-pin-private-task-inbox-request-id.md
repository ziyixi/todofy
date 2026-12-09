# Pin the private fix for the Tasks error rate

Branch: claude/project-thread-e4pe1l
Status: merged
Archived: 2026-12-09

## Done

- Home raised a critical `error_rate` item on the Tasks Worker (2026-12-09 UTC day: 15 of 42 invocations were script
  exceptions). The private application's notice push called `TaskInbox.createInboxTask` with a `request_id` that is not
  the lower-case UUIDv4/UUIDv5 that `proto/tasks/inbox/v1/task_inbox.proto` requires, so every call threw
  `invalid_input` inside Tasks and the caller retried it every few minutes. Tasks itself behaved as its contract says.
- Pinned the `private` gitlink to the private commit that sends the name-based UUIDv5 of its notice ID instead, and logs
  TaskInbox refusals by their code. Details stay in the private repository's archived handoff.

## Verification

- The private shards of this PR's `CI and deploy` run build and test the pinned private sources.
- After the release, the task arrives in Tasks once, and the Tasks row on Home's Cloudflare view stops adding
  script exceptions.
