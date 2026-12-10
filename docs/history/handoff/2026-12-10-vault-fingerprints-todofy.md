# Vault fingerprints: Todofy reports too, the website is exempt

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Done

- Todofy's gateway (`src/ops.ts`) adds the fingerprints of its vaulted Worker secrets to its Ops status with
  `@ziyixi/ops-kit`, now linked into the gateway package (package.json, the lock file and every Bazel target that
  bundles, checks or tests it).
- `catalog.py`'s `VAULT_REPORT_PENDING` became `VAULT_REPORT_EXEMPT`, with a reason per app: the website uses only proto/
  of the shared code (`test_shared_code.py`'s `SHARED_FOR`), so its relay does not take `@ziyixi/ops-kit` and its
  dispatch token stays unchecked.

## Evidence

- Local Bazel: `//todofy/gateway/...`, `//todofy/deploy/...` (bundle budget included), `//tools/service-catalog/...`.

## Remaining

- The first check after release: [the follow-up](../../../handoff/vault-fingerprints-followup.md).
