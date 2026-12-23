# CI, release records and reconciliation

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: ci, private-lane, dashboard, reconcile, infra
Check: owner: verify a transient read, a sharded run, a no-release pin and a superseded comparison

- On the next transient GitHub read failure, check the bounded read retry and successful gate. Confirm a retried
  tool download still passes the checksum.
- On the next sharded check, verify the planned and executed counts agree, shard totals add up, and list digests
  are present. Count flakes and retries without recording labels. Passing logs must expose no private labels.
  Confirm failed checks retain sealed diagnostics and the expected index only.
- When a pin advances without a release, confirm Home and inventory use the newest successful release receipt.
  A pointer change alone should not move the observed version.
- If main advances during a lock wait, identify which comparisons actually ran. Check the infrastructure or
  VPS summary and the Worker source-selection log. A superseded job can succeed without comparing. Verify the
  newer infrastructure and VPS comparison, and a scheduled or explicit full check for Workers.
- Confirm unresolved drift still fails and an explicit resume or receipt operation refuses a changed main.
  A cleared alert alone is insufficient evidence. See [reconciliation](../docs/ci-cd.md#a-newer-main-under-the-lock).
