# Fresh-account Worker releases and the generated rebuild plan

Branch: claude/project-thread-x003io
Status: in-progress
Updated: 2026-12-10

## Done

- `rebuild_order.py --write` renders the deploy order (placeholders first, private Workers counted, not named) and one
  row per app from its `[platform]` block (state, backup, off-account copy, restore drill, credentials to redo) between
  `<!-- BEGIN rebuild-plan -->` and `<!-- END rebuild-plan -->`; `--check` refuses a stale region.
- `test_rebuild_order` (in `completeness_test`) compares the region with the doc (`//:rebuild_doc`).
- The hand-written restore table names Todofy, Storage and Recall too; the second-copy paragraph points at the table.
- Worker release recipe: step `Stand in for bound Workers the account does not have yet` (`control.py placeholders`,
  `placeholders.py`) uploads a 503 placeholder exporting the bound entrypoints for each missing service-bound Worker,
  before the upload of a normal release. Cloudflare refuses bindings to missing Workers, so a fresh account's CI
  otherwise fails at the first caller. On the current account it is one script list per release (counts logged).
- `Api.send` sends a raw body (the multipart script upload); `Api.call` goes through it unchanged.

## Remaining

- After merge: the canary release (recipe change) logs `worker_placeholders` with `created` 0; other Workers' next
  releases log the same.

## Evidence

- `//tools/service-catalog:completeness_test`, `//tools/service-catalog/tests:check`, `//tools/cloud-release/...`
  (new `test_placeholders_test`), docs, handoff and generated-config tests pass locally; `test_worker_release_workflow`
  checks the step's gate, token and place.
