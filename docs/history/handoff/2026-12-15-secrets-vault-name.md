# The secrets' 1Password vault is named Todofy

Branch: claude/project-thread-7x7qei
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done on this branch

- The owner renamed the vault that holds the GitHub secrets' items from `Software` to `Todofy` (it holds Todofy's items
  only). `config/github-secrets.toml` names the new vault; the two tests that read the repository's manifest follow.
- The sync's service account keeps its access: 1Password grants it to the vault, not to its name.

## After merge

The Secrets sync run this merge starts (the manifest changed) must succeed: it lists the items under the new name.
