# Tasks and the mail summaries for programs

Branch: claude/project-thread-sq969o
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Tasks and Todofy have the plugin `programs`, both marked as private content. No program has a key for them.
- The Mail page of Tasks asks Todofy through Tasks' own Worker. `programs_api(only = …)` names the methods an app passes
  on, and Tasks' entrypoint answers them only for a binding that opens the whole API, not for the assistant's.
- Every changing method of the three services says what it does. Push devices and the Mac app's release stay on the page:
  a program is neither. `PreviewDate` is a POST that only reads and says `EFFECT_READ`: buf refuses a new
  `idempotency_level` on a published method.

## Verified on this machine

- Unit and fault tests of Tasks' Worker and Todofy's gateway, Tasks' page in a browser, the plugin's compiler, the entry.

## Not here yet

- Home, which joins once its entrypoint is released; Books, Piano and Mail Hero, whose files come next.

## After merging

[api-first-release.md](../../../handoff/api-first-release.md).
