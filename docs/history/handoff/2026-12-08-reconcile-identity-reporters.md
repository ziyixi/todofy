# Leave other private services out of the reconcile's source identity check

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-08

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

The private catalogue registers a second private service's Worker and health probes since #302 (2026-12-08). Every
reconcile after that pin failed `Verify complete account resource registration`: the account inventory with
`PROVIDER_HTTP_404` and the private revision check with `PRIVATE_REVISION_UNAVAILABLE` after its retries, because
that service's Worker was not deployed yet and its `/healthz` did not answer. Both clear only with its first
deployment, which this change does not do. Once deployed, its `/healthz` answers JSON with neither identity (200, or
503 when its runtime is unreachable), which the check refused before this change; it now leaves that answer out.

## Evidence

- `test_private_revision` 38 OK; three mutations (no empty-set answer, no neither-named test, no reporter check) each
  fail a test.

## After release

- The next lane-triggered reconcile: `Verify complete account resource registration` passes, with the private
  revision check printing `PRIVATE_REVISION_MATCHES_PIN` once the other service is deployed. Tracked as item 2 of
  `handoff/private-lane-reconcile-acceptance.md`.
- Rollback: revert the squash commit (no release follows; the script is not an input of any release).
