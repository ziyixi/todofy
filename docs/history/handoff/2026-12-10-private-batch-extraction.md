# Pin a private batch application's extraction pass

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- The private gitlink moves to the private PR that adds the private batch application's extraction pass: after
  each collection run, new documents are cut into chunks and sent through the application's gateway to the shared
  model service for two extraction passes; quotes must be found in the source text, and a local spend ledger keeps
  the job below the caller's monthly cap and paces each day.

## Remaining

- None in this PR: the private PR merged first and the gitlink names its merge commit.

## Merge order

After the private PR.

## Evidence

- The private side's checks are listed in its PR; the full private suite runs here.

## After release

- The application's release (`graph-release` in `private-ops.yml`) ships the new engine modules in its ConfigMap;
  no new CronJob or secret.
