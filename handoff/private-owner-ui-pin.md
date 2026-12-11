# Pin a private application's owner UI

Branch: claude/project-thread-c83nyp
Status: in-progress
Updated: 2026-12-11

## Done

- `private` points at the private branch: a private batch application's gateway Worker now serves the owner a UI of
  its own (static assets) and owner-only reads over its query copy; its notes pages stay as a backup. The release
  passes the owner's sign-in emails to that Worker as secrets, as the other private Worker's release does, and checks
  that the new reads refuse anonymous calls. No public file changes.

## Remaining

- Merge the private PR, pin its squash commit here, archive this file, merge.
- Release with the application's next release run, after its long seeding run ends (a release during that run fails
  its replica step).
