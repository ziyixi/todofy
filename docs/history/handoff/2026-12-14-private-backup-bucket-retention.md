# Pin a private application's backup bucket cleanup

Branch: claude/project-thread-nkc80x
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- The private gitlink moves to the private change in which one private application's own backup bucket retires old
  snapshots by the backup-retention-v1 rules (keep the newest 7 and the drill-proven one, only past the bucket's
  lock, through a trash that empties after 14 days). Details are in the private repository's handoff file.
- The contract's exported cases become public so the private repository's cleanup test can read them; a visibility
  list could name no private package without naming its applications.

## Remaining

- None here. The steps after its release are in the private repository's archived handoff.

## Merge order

After the private PR (merged); the gitlink is the private main commit that also archives its handoff.

## Evidence

- The contracts ceiling in `.github/scripts/visibility_baseline.json` goes from 4 to 5 for this label, which the
  private repository names (the rule's own fix for such a label).
- Local: the visibility test passes with the new ceiling. The private side's own evidence is in its handoff.
- The pin run on the branch head merged with main: private plan green and every private test target passed; only the
  check that needs the commit on private main failed, before the private PR merged and the gitlink was repointed.
