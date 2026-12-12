# Private jobs' cap $40, Newsletter cap $35

Branch: claude/project-thread-dp81qt
Status: merged
Archived: 2026-12-12

## Done

- Owner 2026-12-12: the private jobs' monthly cap rises from $30 to $40 for a private application's richer
  extraction; to keep the declared bounds within the $100 total, Newsletter's cap
  falls from $45 to $35 (its spend since its cap took effect runs at about $34 a month). The callers' bounds now add up
  to $98.60 (`model-router/worker/src/budget.json`; `//model-router:budget_gate_test` checks the sum).
- `runtime.test.ts`: the cap cases seed the new caps.

## Next

- The private application's own spend limit follows in its private change; until then it keeps stopping at its old
  limit, below either cap.
