# Root instructions and the remaining Home guide

Branch: codex/h48-agent-guide
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

Shorten the root instructions, keep the full application index and rule set, and put the detailed boundaries in the
linked handbooks. The public documentation audit now measures the actual UTF-8 file bytes. Home's design describes
the operation queue's use of the catalog client and both settings in D1.

## Evidence

The new check rejected the old 37,767 bytes. The new guide uses 21,536 bytes and keeps all 30 distinct rule IDs.
A mixed-language fixture including its final newline passes at 24,000 bytes and fails with one byte more.
Fresh local Bazel runs passed `//.github/scripts:docs_test`, all four `//.github/scripts:audit_test` shards,
`//tools/service-catalog/tests:test_catalog` and `//handoff:check`.

## After merge

Check the main documentation gate. There is no application behavior change.
