# Pin a private application's rules view: last check's outcome

Branch: claude/project-thread-c83nyp
Status: in-progress
Updated: 2026-12-12

## Done

- `private` points at the private branch head whose owner UI says what the application's last rules check came to
  when it wrote nothing (failed with its error, parked, or out of time) instead of only "not checked yet". No public
  file changes besides this pin.

## Remaining

- Repoint `private` at the private merge commit once the private pull request merges, then archive this file.
- Release with the application's next release run.
