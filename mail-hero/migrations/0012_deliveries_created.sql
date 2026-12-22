-- 投递 › 记录 lists the deliveries of a stretch of time newest first, of every state or of one (ListDeliveries), and
-- counts them by the hour (SummarizeDeliveries). Both keys end in the list's order: a page reads its own rows only and
-- sorts nothing.
CREATE INDEX deliveries_created_idx ON deliveries(created_at,event_id);
CREATE INDEX deliveries_state_created_idx ON deliveries(state,created_at,event_id);
