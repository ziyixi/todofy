# Pin a private application's rules view data

Branch: claude/project-thread-c83nyp
Status: in-progress
Updated: 2026-12-11

## Done

- `private` points at the private branch head that carries the private batch application's rules to its gateway:
  each scheduled run sends one read-only summary of the checks, proofs, conflicts and learned rules, and the query
  copy gains a sixth table with why each link holds. The owner's read API answers both, and the application's
  owner UI shows them read-only (a rules page, one page per learned rule and per check, and a "why" tab on each
  link). No public file changes besides this pin.

## Remaining

- Repoint `private` at the private merge commit once the private pull request merges, then archive this file.
- Release with the application's next release run.
