# Pin the private applications' traces of their jobs

Branch: claude/request-steps-1797962899
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Only the `private` pointer moves. Each run of a private application's scheduled job becomes one step in the trace store, as
every public service's does since [the job steps](2026-12-22-job-steps.md). The commit also carries two small private
changes that waited for a pin. Details and tests are in the private repository's own handoff.

## Merge order

The private pull request and this one together, with `tools/bazel/ci/merge_ready.py --private-pr … --pin-pr … --merge`.

## Checks after the release

- Home's page of requests shows one row for each run of a job, with its calls below it.
