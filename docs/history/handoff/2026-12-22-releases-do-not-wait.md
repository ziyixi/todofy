# Private releases no longer wait for a busy application

Branch: claude/train-4-1797927909
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner decided on 2026-12-22 that no release waits for what an application is doing; what a release interrupts is run
again afterwards. The pinned private commit deletes its check for that.

- Removed: the `force` input of `Private operations` and `Private release`, which only skipped that check.
- Kept: a `[[hold]]` with a deadline in `config/deploy.toml` still keeps one application on its running release, and the
  lane still releases it when the hold ends.

After the merge: the lane releases every private application, and its record says nothing was deferred.
