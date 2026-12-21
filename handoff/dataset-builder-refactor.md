# Split dataset calculations into focused internal functions

Branch: codex/simplify-dataset-builders
Status: in-progress
Updated: 2026-12-21

## Work

Extract the statement, window, store and array calculations in six large modules of research-datasets. Keep the existing function signatures, formulas and clocks. Lower the Python lint ledger only for these files.
