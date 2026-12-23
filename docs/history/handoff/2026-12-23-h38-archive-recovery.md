# Read an existing browsing archive into a new account

Branch: codex/h38-archive-recovery
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: recall, rebuild, backup

## Done

A new Recall store can adopt an earlier Dropbox archive, retaining its feed ID. Validate the folder version,
keeper, cursor and chronology before adoption. Move local changes above the archived head, replay daily files
newest first with their tombstones and rebuild the latest searchable text within the existing index budget.
An interrupted restore continues from its last completed step, only in the same folder. Local uploads can
continue between steps. An existing local backup and an overlapping feed prevent adoption.

The v1 folder retains its exact layout. The archive supplies history, including the device labels in v1 records.
The new account keeps its own site filters, retention and permissions. Existing devices report their type on
their next upload. The overview distinguishes a restore from a completed backup.

## Evidence

- With the new workerd cases on the previous code, nine failed and 133 passed. An old folder returned retry,
  the search returned nothing and no archive could be resumed. The additional UI case caught a false completed
  backup label. The tests also cover uploads and deletion during replay, folder changes, a provider outage,
  malformed records, an absent blob, same-length text conflicts and a subsequent monthly read-back.
- The first smoke run rejected an extra settings file in the v1 root. The implementation now reads only the
  existing v1 files. The smoke test, golden files, archive and retention tests are unchanged. A forged extra file
  cannot change a seven- or fourteen-day local window or authorize a device.
- A capture could make a provisional visit end 15 seconds too late. The first actual visit now supplies the
  range. Removing a site's first and last pages also left both old bounds, each off by 60 seconds in the
  regression case. Only a deleted boundary needs recomputing. Site rows compare without exceptions.
- In the rebuild drill Recall and Storage use their own simulated Dropbox folders on the same loopback origins.
  Compare all old feed changes by digest, including the deletion, read both text and screenshot, find English
  and Chinese text and retain the pre-connection upload. A token revoked after the archive gets HTTP 401.
  The restored account uploads and archives a new visit and text after the comparison. The report omits row
  samples for Recall while still checking each row in both directions.
- All Bazel runs used `--nocache_test_results --jobs=2 --local_test_jobs=1`. `//recall:check` passed all
  32 targets, including 146 workerd cases (14 restore, 16 scale), 184 web tests, the extension tests, CPU,
  fault injection, browser and unchanged smoke checks. `//proto/test:recall_archive_test` passed its four cases.
- `//tools/rebuild-drill:check` passed all three targets. The default run and `SERVICE_TEST_TIME` at 19:30
  and 02:30 UTC each passed all eight cases on the six-app test base. Both lists of unexpected differences
  were empty for every app. Recall reconnected at minute zero and served after 10.3 simulated minutes in all
  three runs. Its archive was 25.7 hours old. Two visits, two documents and a tombstone matched the original
  feed. Three files stayed in Dropbox. The early and subsequent uploads each added a visit and a document.
- `//handoff:check`, `//.github/scripts:docs_test` and `//.github/scripts:audit_test` passed. The four audit
  shards reported 659 tests, including two skips.

## Merge order and remaining work

The shared drill now includes #1219 and the corrected test clock. On this combined main, the uncached Recall,
rebuild, handoff, documentation and audit checks passed all 38 targets. All eleven participants returned and all
13 drill cases passed. The combined drill ran without a filter. The account-wide runbooks follow separately.

## After release

Check the matching release and normal service telemetry. A real rebuild needs a separate authorization.
Before authorizing extensions on a new account, review its website filters and retention window. These local
checks used synthetic records only and establish no live recovery or delivery time.
