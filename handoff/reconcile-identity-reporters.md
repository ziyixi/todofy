# Leave other private services out of the reconcile's source identity check

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-08

## Done

- `.github/scripts/private_revision.py`: a `/healthz` JSON answer (200 or 503) that names neither `worker_sha` nor
  `collector_sha` comes from another private service, which is released on its own outside the private release, and
  yields no identity. At least one answer must report them, otherwise `PRIVATE_REVISION_PROBE_MISSING`. An answer that
  names either still needs both, and a service that does not answer with JSON is still `PRIVATE_REVISION_UNAVAILABLE`.
- Tests: three non-reporting answers (healthy, degraded 503, empty object) yield no identity without a retry; a
  catalogue with a reporting and a non-reporting service matches the pin, a second reporter that disagrees is a
  mismatch, and no reporter at all is `PRIVATE_REVISION_PROBE_MISSING` before any GitHub read.
- `docs/ci-cd.md` and `docs/dashboard-state.md` describe the rule.

## Why

The private catalogue registers a second private service's health probes since #302 (2026-12-08). Its `/healthz`
reports no source identity, so every reconcile after that pin failed `Verify complete account resource registration`
with `PRIVATE_REVISION_UNAVAILABLE`. The same job's account inventory also failed (`PROVIDER_HTTP_404`) while that
service's registered Worker was not deployed yet; that clears with its first deployment and is not changed here.

## Remaining

- Squash merge, then the checks under "After release".

## Evidence

- `test_private_revision` 38 OK; three mutations (no empty-set answer, no neither-named test, no reporter check) each
  fail a test.

## After release

- The next lane-triggered reconcile: `Verify complete account resource registration` passes, with the private
  revision check printing `PRIVATE_REVISION_MATCHES_PIN` once the other service is deployed.
- Rollback: revert the squash commit (no release follows; the script is not an input of any release).
