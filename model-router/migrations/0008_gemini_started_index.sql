-- Partial index for Store.monthlyCost('gemini') (model-router/worker/src/store.ts), the Gemini twin of 0005 and 0006:
-- SQLite's query planner selects requests_gemini_started only because model GLOB 'gemini-*' is a literal predicate
-- matching this WHERE clause.
CREATE INDEX IF NOT EXISTS requests_gemini_started ON requests(started_ms) WHERE model GLOB 'gemini-*';
