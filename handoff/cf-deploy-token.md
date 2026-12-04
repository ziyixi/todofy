# Releases use a deploy-only Cloudflare token

Branch: claude/cf-deploy-token-1796376993
Status: blocked
Updated: 2026-12-04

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

- Owner: create the account-owned token with the README table's permissions (account and zone limited to the
  production ones) and save it as the `production` environment secret `CF_DEPLOY_TOKEN`.
- Merge only after that secret exists; a release without it stops at preflight with `PROVIDER_CREDENTIAL_MISSING`.

## Merge order

Independent of other branches. Merge on a weekday after the secret is set.

## Evidence

- Local: the four workflow test modules pass, except one subtest that reads a checked-out private Worker config,
  which CI's public checks do not have.

## After release

- Run Personal cloud reconcile with `check`: every Worker's check-only preflight and the inventory must pass with the
  new token.
- The next Worker release and the next website release must finish green; then archive this file.
