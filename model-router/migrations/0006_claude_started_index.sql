-- Partial index for Store.monthlyCost('anthropic') (model-router/worker/src/store.ts), the Anthropic twin of
-- 0005: SQLite's query planner selects requests_claude_started only because model GLOB 'claude-*' is a literal
-- predicate matching this WHERE clause.
CREATE INDEX IF NOT EXISTS requests_claude_started ON requests(started_ms) WHERE model GLOB 'claude-*';
