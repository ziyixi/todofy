-- Private batches (model-router/worker/src/engine.ts createBatch): the provider's batch behind each batches/{UUID},
-- the private caller that owns it and its entry count. Its state, reservation and final usage are its request row's
-- (requests.id is the same UUID), and nothing of its content is stored. The daily cleanup deletes a mapping with its
-- request row's metadata. The daily backup copies only requests, so a restored Router cannot collect a batch that was
-- running at the loss: its request row keeps the reserved estimate.
CREATE TABLE IF NOT EXISTS batches (
 id TEXT PRIMARY KEY,
 app TEXT NOT NULL,
 provider_batch TEXT NOT NULL,
 entry_count INTEGER NOT NULL,
 created_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS batches_created ON batches(created_ms);
