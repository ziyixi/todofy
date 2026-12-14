# Fix what the 2026-12-14 doc upkeep run found in code

Branch: claude/project-thread-h0w3as
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Private lane `admit` defers a needed release while a CI run on `main` has reached either job that takes the
  `private-production` lock (`private_lane.LOCK_JOBS`: Observer workload access and Data-plane tunnel secret sync), not
  only the observer. CI's tunnel secret sync now needs Observer workload access, so the two never compete for the
  group's one pending entry while a release or Private operations run holds the lock (a third arrival cancels the
  waiting one). A test holds `LOCK_JOBS` to ci.yml's private-release.yml callers.
- Rule DOCS: `doc_links.py` also checks repository paths written as code in living Markdown (a single path token whose
  first part is a top-level directory), from the root or from the document's directory or one above it; globs,
  placeholders, commands, ignored paths, paragraphs that name a commit, docs/history.md and handoff/ are left out, and
  so is a mounted checkout. One stale path fixed (docs/README.md).
- Service catalog: a `by = "storage"` copy maps its VPS backup job to Storage's fixed client (`STORAGE_JOB_COPIES`:
  platform-backup → `vps-copies`/`vps`, kv-store-backup → `kv-copies`/`kv`). The rebuild plan names `kv-copies/` for
  the KV store, Home's capability reports read `kv_backup_age_hours`, `kv_copy_age_hours` and `drill_kv_age_hours`
  for it, and completeness refuses a Storage copy of any other job. Stale comments about Todofy's Python core fixed.
- Private repository (merged separately, not pinned): its HANDOFF.md links the parent's file format instead of copying
  a template without `Area:`/`Check:`.

## Remaining

- None.

## Evidence

- Local: `test_private_lane`, the lane cases of `test_private_release_workflow`, `docs_audit`, and the service catalog's
  `test_catalog`, `test_completeness` and `test_rebuild_order` pass; `catalog.py --check`, `rebuild_order.py --check`,
  `completeness.py` (0 findings) and `doc_links.py` (0 problems, public and private) pass; ruff clean, mypy adds no
  finding.
- Branch CI: `CI gate` green on the first push (Bazel shards, private verification, the new-account rebuild test).

## After release

- Home: the KV store's capability rows read Storage's `kv_*` counters. Storage reports them once its KV backup key saw a
  backup; a missing one shows as `capability_unreported` for the KV store after the deadline, which is real evidence.
