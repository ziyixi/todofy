# Separate dataset assembly and valuation calculations

Branch: codex/simplify-dataset-assembly
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Move the remaining large calculations and synthetic fixture setup into private functions within their original modules. Preserve the public calls, arithmetic, time policies and assertions. Remove the resolved entries from the Python lint ledger.

## Evidence

The Python lint ledger now contains an empty object, down from 18 findings. `bazel test --nocache_test_results //packages/research-datasets:check //.github/scripts:audit_test //handoff:check` passed, including the clock and type checks. An initial annotation mismatch was corrected to the existing Mapping contract. All 127 existing signatures and decorators, numeric constants, arithmetic expressions, assertions and raises in these seven files were retained. A replay of 81 synthetic cases across six test modules also matched all 1,310 returned frames against the original code, including values, columns, dtypes and indexes. Verify main CI and reconciliation after merge.
