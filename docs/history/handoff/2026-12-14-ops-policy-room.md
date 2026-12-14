# Home reads the ops policy from 24 parts

Branch: claude/project-thread-y237pj
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- The compiled ops policy had reached 59,491 bytes of Home's 60 KiB bound (15 secrets of 4 KiB), so the next prompt or
  rule would have failed the release.
- `dashboard/worker/src/ops-policy.ts`: `OPS_POLICY_CHUNK_NAMES` runs to `OPS_POLICY_23` (24 parts, 96 KiB).
  `dashboard/app.toml` declares the new names in its manual, release-written and optional lists; the secret manifests
  (`tools/cloud-config/secrets/*.json`) and `drift-desired.json` are regenerated. Home now has 54 Worker variables;
  `.github/scripts/test_drift_desired.py` holds every Worker to the 64 that Workers Free allows.
- The private generator's bound follows (the private pull request on the same branch name), and its tests fail once the
  committed policy passes three quarters of the bound, so it asks for room before a release runs out.
- The same private change lets Home's own items be fixed like any app's (owner decision 2026-12-14): the policy names
  Home's sensitive files instead of guarding the directory whole, so `fix_scope` for an item of app `dashboard` lists
  the rest. No public code changes for that.

## After release

- Home's release writes all 24 parts (the new ones a single space) and the policy stays valid: the ops brief and
  `ops_item_get` answer as before, and no `ops_policy_invalid` item opens.
- After Home's next layout read, `ops_item_get` of an item of app `dashboard` carries a `fix_scope` with paths.
