# Weekly rules audit, 2026-12-21

Branch: claude/rules-2026-12-21
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

- Rule VISIBILITY: `tools/bazel` has one public target fewer than its ledger allowed; the ledger now says 32.
- Registered codes: Mailsort (12), Recall (8) and Personal MCP (3) reported codes that neither a flow stage nor their
  `app.toml` declared. They are in `app_only_signals`, and the registry is regenerated. The registry test read 9 apps'
  rows of the ops-v1 signal table; it now reads every app's row, so the next missing code fails there.
- Silencing comments added this week without a reason: six `RUF012`, six `attr-defined` and one `arg-type` are replaced by
  real types, in `tools/deploy-state`, the clean-host drill's daemon test and the Tasks parity test.

## Left for a later run

- Mailsort's six `openai_*` and `google_*` codes: Home has no label for them, and another pull request edits
  `dashboard/web/src/lib/labels.ts`. Add the labels, then the codes.
- `tools/vps-bootstrap/host-bundle/bundle_image.py` keeps one `arg-type` ignore without a reason: this run is at the limit of
  six non-test files.
- The Storage and Newsletter rows of the ops-v1 signal table lack 13 codes their `app.toml` declares.

## Evidence

The type check, visibility, service catalog and Home Worker checks, Home's labels test, and the tests of `tools/deploy-state`,
the drill and the Tasks parity check pass locally under Bazel.
After the merge, check that `main`'s newest run with this commit is green and that Home, Mailsort, Recall and Personal MCP are
released from it.
