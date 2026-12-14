# Home's ops policy ships compressed; Home lists its own item codes

Branch: claude/project-thread-aztj91
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- `dashboard/worker/src/ops-policy.ts`: the release gzips the compiled policy, writes it in base64
  (`encodeOpsPolicy`) and splits that into the 24 existing `OPS_POLICY_*` secrets; Home joins and expands them
  (`decodeOpsPolicy`: strict padded base64, gzip, fatal UTF-8, expansion stopped past `OPS_POLICY_MAX_BYTES`).
  The text bound rose from 96 KiB to 256 KiB; the parts (96 KiB of base64) stay the tighter bound. A joined text
  starting with `{` is still read as the uncompressed JSON earlier releases wrote, so the first release after this
  needs no special order. No new Worker variable.
- `dashboard/deploy/ops-policy.mjs` checks and attaches the encoded parts, and reads carried parts either way.
- `dashboard/worker/src/item-codes.ts` lists the item codes Home raises itself by source (`*`, `cloudflare`,
  `dashboard`, and the apps whose backup Home verifies); `item-codes.json` is its golden copy
  (`//dashboard/worker/test:item-codes_test`, `UPDATE_GOLDEN=1` rewrites it). The digest test fails when Home
  raises a code the list lacks.
- Newsletter's and the Codex gateway's `app.toml` declare the workload codes Fleet adds to their status.
- The private pin carries the matching generator bound, the inventory check reading `item-codes.json` and new rules
  (tracked in the private repository's handoff).

## Remaining

- None on this branch; squash-merge once branch `CI gate` passes on the merged private commit.

## Merge order

1. Private PR merged to private `main` first; re-pin the gitlink to its merge commit.
2. Branch `CI gate` green, then squash-merge here.

## Evidence

- Local vitest: `ops-policy`, `digest`, `item-codes`, `items-store` tests pass; `tsc --noEmit`, ESLint and Prettier
  clean on the changed files.
- Local Bazel: `//dashboard/worker/test:digest_test`, `:item-codes_test`, `:ops-policy_test` and
  `//dashboard/deploy:ops-policy_test` pass.
- `tools/service-catalog/catalog.py --check` current, `completeness.py` 0 findings, catalog tests pass.

## After release

- Home's ops overview shows the agent mode and no `ops_policy_invalid` item after the first compressed release.
