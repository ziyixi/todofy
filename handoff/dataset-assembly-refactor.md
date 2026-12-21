# Separate dataset assembly and valuation calculations

Branch: codex/simplify-dataset-assembly
Status: in-progress
Updated: 2026-12-21

## Work

Move the remaining large calculations and synthetic fixture setup into private functions within their original modules. Preserve the public calls, arithmetic, time policies and assertions. Remove the resolved entries from the Python lint ledger.
