# Declare owner access in the Worker template and check plugin requirements

Branch: codex/h40-scaffold-contract
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The Worker template includes an owner Access entry. The staged generator test checks the emitted access manifest
and validates all three plugin declarations with the same service checker used by a Worker.
The tracing guide now records the deployment order already given in the follow-up. Export remains unchanged.

The new test first failed on missing infrastructure output and missing owner access.
Both generator tests, the documentation and type checks, and handoff checks passed without cached results.
No real app was created. Follow main checks after merge.
