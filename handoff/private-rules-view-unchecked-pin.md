# Pin a private application's rules view fix

Branch: claude/project-thread-c83nyp
Status: in-progress
Updated: 2026-12-11

## Done

- `private` points at the private branch head whose owner UI shows the proof and conflict counts as not checked
  (instead of zero) until the application's first rules check has run. No public file changes besides this pin.

## Remaining

- Repoint `private` at the private merge commit once the private pull request merges, then archive this file.
- Release with the application's next release run.
