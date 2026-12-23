# Recover the storage service from an independent copy

Branch: codex/h38-storage-recovery
Status: in-progress
Updated: 2026-12-23
Area: storage, rebuild, backup

## Done

Started from the current protected cleanup, write queue and rebuild drill behavior.

## Remaining

Keep the second copy free of authentication material. Test a fresh account, delayed provider connection, existing
permissions, interrupted recovery and the unchanged trash and retention protections. Use only generated fixtures and
loopback services. Verify the application, SDK, retention gate and rebuild drill before handing off for integration.
