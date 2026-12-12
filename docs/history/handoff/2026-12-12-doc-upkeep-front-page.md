# Doc upkeep watches the front page

Branch: claude/project-thread-047wnk
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- [docs/doc-upkeep.md](../../doc-upkeep.md) gains "The front page": the daily run checks `README.md` and
  `README.en.md` every time, leaves them alone until Antigravity's rewrite lands, then keeps them current in that
  rewrite's style. The state file records the rewrite's merge commit as `readme`.

## Remaining

- Observing it: [handoff/doc-upkeep-acceptance.md](../../../handoff/doc-upkeep-acceptance.md) item 4.

## Merge order

1. This pull request (documents only).

## Evidence

- `python3 -m unittest discover -s .github/scripts -p docs_audit.py` and the handoff checker pass locally.

## After release

- Nothing deploys.
