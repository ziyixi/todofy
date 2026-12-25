-- Store the pre-completion recurrence rule on each completion row so Undo and Reopen restore exact COUNT/UNTIL
-- rules after a recurring completion decrements COUNT or finishes a bounded series.
ALTER TABLE completions ADD COLUMN recurrence TEXT NOT NULL DEFAULT '';
