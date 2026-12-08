# Second private application uploads all of its gateway's modules

Branch: claude/project-thread-xh47t6
Status: merged
Archived: 2026-12-08

## Done

- The `private` gitlink moves to the private commit whose gateway Worker configuration tells Wrangler to upload the
  modules its entry imports beside it (`find_additional_modules`, `base_dir`, an ESModule rule). With `no_bundle`
  alone only the entry was uploaded and the deploy was refused.
- The gateway's configuration is a Home catalogue input, so the merge releases the private sources.

## Evidence

- A local `wrangler deploy --dry-run` attaches the two other modules; the private unit test that checks this fails
  without the change and passes with it, and runs through the pinned source on this branch's CI gate.
