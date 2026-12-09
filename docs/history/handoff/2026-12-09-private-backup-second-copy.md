# A private application's backup gets a second copy in Dropbox

Branch: claude/project-thread-z7oria
Status: merged
Archived: 2026-12-09

## Done

- Storage's `BACKUP_OBJECT_CALLERS` names one more pair, `private-backup` → `private-backup-copies`, for a private
  application's encrypted backup repository; its binding and copy code live in the private repository. The namespace
  starts at tier A like every other second copy. `test_wrangler_configs.py` holds the private pair to exactly that.
- `tools/bazel/ci/private_diagnostics.py` allows the private operation's new step `copy` and its backup jobs' fixed
  `copy_*` failure codes, so a failed run names why without its log.
- The `private` gitlink moves to the private commit that copies the backup and checks the copy in its release.

## Post-release checks

- After main's Storage release, the private operation's next release shows `copy` ok; Storage's console lists the
  new namespace.
