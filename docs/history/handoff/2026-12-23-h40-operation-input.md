# Match inputs across release entry points

Branch: codex/h40-operation-input
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The requested release and the main lane supply the same report input. Other operations keep their existing
scope. A fixture compares the expression against the main caller and constrains the accepted operations.

The audit first failed at the entry-point comparison. Recheck the four audit shards and the workflow and
documentation checks. Watch the ordinary main run after merge. No manual workflow is needed.
