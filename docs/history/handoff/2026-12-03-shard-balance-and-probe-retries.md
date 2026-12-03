# Duration-balanced workerd shards and release probe retries

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-03

## Done

- Workerd shards are packed by recorded duration (`plan.pack`, `tools/bazel/ci/test_durations.json`, and
  `metrics.py durations` to refresh it). Equal or unknown weights reproduce the old round-robin.
- Personal MCP's Access probe backs off under one shared deadline, and `check-access.mjs` is declared in its release.
- Storage's two post-deploy probes retry on no answer or a 5xx while a new deploy settles.
- The shared Access probe (`tools/deploy-probes/access.sh`) treats an answer curl could not finish as no answer. This
  is what failed the first Storage release of the per-Worker secret manifests change: Access's 302 headers arrived,
  the body stalled until `--max-time`, and curl reported `302 ` with an empty location.
- A closure test checks that every script a release action runs is in that app's release; the relay's
  `retire-secrets.py` is now declared.

## Evidence

Bazel query over the changed files selects the 14 Worker releases (through the shared probe) and nothing else.

## After release

The 14 Worker releases and the same-SHA reconcile should pass. Shard timing continues as the `workerd-shard-balance`
follow-up.
