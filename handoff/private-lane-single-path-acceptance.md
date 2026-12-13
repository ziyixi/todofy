# Accept the private lane as the only private release path

Branch: none
Status: follow-up
Updated: 2026-12-08
Area: private-lane, ci
Check: owner: delete unused GitHub repository variable PRIVATE_LANE

## Done

CI no longer releases the private application; the Private lane is the only path
(`docs/history/handoff/2026-12-08-private-lane-single-path.md`). Observed after the squash merge (6296313a):

- Main CI 48038187820 lists no `Private deploy`, `Build Home artifact for private publication` or `Private release
  in the private lane` job, and `CI gate` is green.
- Lane run 48038525892 at the merge commit settled (`PRIVATE_LANE_SETTLED release=false redeploy=false
  home=current`); no private release and no Home deploy ran.
- Its Personal cloud reconcile 48039003782 is green (`PRIVATE_LANE_RECONCILE result=success reason=settled`,
  `PRIVATE_REVISION_MATCHES_PIN`, infrastructure included), and the reconcile run the merge's CI push run triggered,
  48038526284, concluded `skipped`.

## Remaining

1. The owner deletes the repository variable `PRIVATE_LANE`, which nothing reads. GitHub asks the owner to confirm
   access (a passkey) before it deletes a variable.

Archive this file once item 1 is observed. Rollback: revert the squash commit.
