-- Breaches of contracts/model-budget-v1's named premises, recorded when they happen (model-router/worker/src/engine.ts):
-- `call` is a settled ordinary call whose estimate exceeded its caller's budget.json per_call_usd, `batch` a private
-- batch that settled above its reservation. One row per UTC month, caller and kind: how many, the largest estimate, the
-- bound it broke and when the last one came. The Ops status reports them (budget_premise_broken), and the daily cleanup
-- deletes rows older than the request metadata. Nothing here is backed up: it is evidence about the budget, not owner
-- data. (No semicolon in these comments: test/runtime-harness.ts splits a migration on them.)
CREATE TABLE IF NOT EXISTS budget_breaches (
 month TEXT NOT NULL,
 app TEXT NOT NULL,
 kind TEXT NOT NULL,
 count INTEGER NOT NULL,
 max_microusd INTEGER NOT NULL,
 bound_microusd INTEGER NOT NULL,
 last_ms INTEGER NOT NULL,
 PRIMARY KEY (month, app, kind)
);
