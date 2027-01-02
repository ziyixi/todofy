-- The next weekly reset of Committed, when the owner moved it. Commitments return to weekly on Sunday by a read rule
-- (worker/src/planning.ts); this row, absent until the first move, holds one reset on another day. Until reset_on the
-- week held_week goes on; from reset_on commitments count in next_week, then in the calendar's weeks again.
CREATE TABLE commitment_reset (
  id TEXT PRIMARY KEY CHECK(id='reset'),
  held_week TEXT NOT NULL CHECK(length(held_week)=10), reset_on TEXT NOT NULL CHECK(length(reset_on)=10),
  next_week TEXT NOT NULL CHECK(length(next_week)=10 AND next_week>held_week),
  revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
