# Pin a private application's single list of its checks

Branch: claude/project-thread-gg4yx2
Status: merged
Updated: 2026-12-17
Archived: 2026-12-17

## Done

- Points the private gitlink at the private squash merge commit of the change that stops a private batch
  application's README from repeating the list of its declarative checks (an automated loop adds and narrows them in
  one data file it alone may edit, so the README's copy kept falling behind), adds a test that fails when the
  application's documents name a check, and tells the loop's runbook to keep each check's own explanation current
  when it narrows one.

## Remaining

- None in this repository.

## Merge order

After the private PR.

## Evidence

- The new private test passes on the private branch and fails on the README it replaces; the private documents' link
  check and the private handoff check pass locally.
