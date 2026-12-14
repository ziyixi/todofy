# Pin a private application's backup bucket cleanup

Branch: claude/project-thread-nkc80x
Status: in-progress
Updated: 2026-12-14

## Done

- The private gitlink moves to the private change in which one private application's own backup bucket retires old
  snapshots by the backup-retention-v1 rules (keep the newest 7 and the drill-proven one, only past the bucket's
  lock, through a trash that empties after 14 days). Details are in the private repository's handoff file.
- The contract's exported cases become public so the private repository's cleanup test can read them; a visibility
  list could name no private package without naming its applications.

## Remaining

- Merge after the private PR; repoint the gitlink to its squash merge commit first.

## Merge order

After the private PR; the gitlink is then the private squash merge commit.

## Evidence

- The contracts ceiling in `.github/scripts/visibility_baseline.json` goes from 4 to 5 for this label, which the
  private repository names (the rule's own fix for such a label).
- Local: the visibility test passes with the new ceiling. The private side's own evidence is in its handoff.
