# Check exact host changes and confirm uncertain release receipts

Branch: codex/h40-release-records
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

Only normal preflight uses the exact host changes declared for one Worker. Repair, verification and the last
name in each category still require a separate resolution. The recorder checks provider state before repeating
a missing write at most once. A 4xx, a rejected status or multiple matching records cannot authorize a retry.

Synthetic provider calls reproduced the blocked move and lost replies. The new cases include the wrong kind
of host transfer, an extra name, an unset response, a 5xx, a 403, duplicate receipts and an existing rejection.
All fifteen fresh checks passed, including the Worker and VPS receipt suites, audit, type and documentation checks.
Watch the normal canary, recipe checks and main release evidence. No hostname or deployed content changes here.
