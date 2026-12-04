# Releases use a deploy-only Cloudflare token

Branch: claude/cf-deploy-token-1796376993
Status: merged
Archived: 2026-12-04

## Done

- Worker releases (`worker-release.yml`, including reconcile checks, repairs and receipts), the website release and
  the reconcile's account inventory read `CF_DEPLOY_TOKEN` instead of `CF_API_TOKEN`. No fallback: a job's runner
  receives every secret the job names.
- `CF_API_TOKEN` stays with Infra apply, the reconcile's infrastructure comparison and the private release.
- Bootstrap `secrets` writes the same initial token to `CF_DEPLOY_TOKEN` for a new environment.
- The permission table is in `tools/cloud-bootstrap/README.md`; `docs/ci-cd.md` describes the split.
- `test_worker_release_workflow.py` fails if a release workflow or release action names `CF_API_TOKEN`, or if a
  reconcile job other than the infrastructure comparison does.

## Remaining

- None in this branch. The owner created the account-owned token with the README table's permissions (account-wide
  for the four account permissions, `ziyixi.science` only for the three zone ones, no expiry) and saved it as the
  `production` environment secret `CF_DEPLOY_TOKEN` before the merge.

## Merge order

Independent of other branches. Merged on a weekday after the secret was set.

## Evidence

- Local: the four workflow test modules pass, except one subtest that reads a checked-out private Worker config,
  which CI's public checks do not have.
- Branch CI green before the merge with main; main merged in on 2026-12-04 (no conflicts).

## After release

- Run Personal cloud reconcile with `check`: every Worker's check-only preflight and the inventory must pass with the
  new token.
- The next Worker release and the next website release must finish green with the new token.
