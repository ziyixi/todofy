# Tasks, the mail summaries, Books, Piano, Mail Hero and Home for programs

Branch: claude/project-thread-sq969o
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Six more apps have the plugin `programs`, all marked as private content. No program has a key for them.
- The Mail page of Tasks asks Todofy through Tasks' own Worker. `programs_api(only = …)` names the methods an app passes
  on, and Tasks' entrypoint answers them only for a binding that opens the whole API, not for the assistant's.
- An upload or a download is a method of a proto now (`common.file.v1.File`), in Books, Piano and Mail Hero. The entry
  passes a file on as it comes, 32 MiB at most, against the SHA-256 the program names; an app's own checks are the page's.
- Home's approvals, its passkeys and whatever opens more are `EFFECT_PAGE_ONLY`: no program can be given them.
- Every changing method of these apps says what it does. Push devices and the Mac app's release stay on the page: a
  program is neither. `PreviewDate` is a POST that only reads and says `EFFECT_READ`: buf refuses a new
  `idempotency_level` on a published method.

- The entry's own login application, its audience and its store are on record after its first release, and a deploy without
  the audience is refused.

## Verified on this machine

- Unit and fault tests of the six apps, of the entry, the worker kit and the service kit, and the plugin's compiler.

## After merging

[api-first-release.md](../../../handoff/api-first-release.md).
