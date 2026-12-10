# One Worker release call for releases outside the shared workflow

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `tools/cloud-release/worker_release.py` (`//tools/cloud-release:worker_release`): `release(run, wrangler, ...)` runs
  cf-guard on the built config, `wrangler deploy` of the built bundle (secrets only from a 0600 file, vars on the
  command line, BUILD_SHA required), and the read-back of `tools/deploy-probes/production.sh` (one version at 100 %,
  built from this source, read again after 5, 10 and 15 s). Fixed `WORKER_*` codes only. Not in the recipe facade.
- `tools/cloud-release/README.md` section "A Worker released outside the workflow".

## Evidence

- `tools/cloud-release/tests/test_worker_release.py`: the commands in order, the re-reads, every refusal before any
  command, and no value in the log.

## Next

- The private applications' release scripts call it instead of their own `wrangler deploy` (private repository's
  handoff), starting with the notes gateway, which gains the hostname guard and the version read-back.
